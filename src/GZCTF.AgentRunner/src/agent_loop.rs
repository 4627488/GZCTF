use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio_util::sync::CancellationToken;
use tracing::{error, info, warn};

use crate::models::{
    ChallengeActionRequest, ChallengeActionResponse, StartRunRequest, StatusCallbackRequest,
    SubmitFlagRequest, SubmitFlagResponse, TraceCallbackRequest,
};
use crate::wasm_runtime;

struct LoadedTool {
    name: String,
    description: String,
    parameters: Value,
    wasm_bytes: Vec<u8>,
}

#[derive(Default)]
struct StreamedToolCall {
    id: String,
    name: String,
    arguments: String,
}

fn is_retryable_status(status: reqwest::StatusCode) -> bool {
    matches!(
        status.as_u16(),
        429 | 500 | 502 | 503 | 504 | 529
    )
}

pub async fn execute_run(req: StartRunRequest, runner_secret: String, cancel: CancellationToken) {
    // DeepSeek best practice:
    // - Do NOT set a short whole-request timeout for streaming (reasoning + keep-alive queue can exceed 2 min).
    // - Use connect_timeout + per-chunk read_timeout, bounded overall by the run's wall-clock deadline.
    let llm_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(180))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let cb_client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new());

    let run_id = req.run_id;
    let cb_base = req.callback_base_url.trim_end_matches('/').to_string();
    let deadline = Instant::now() + Duration::from_secs(req.timeout_seconds.max(30));

    let mut seq = 0i32;
    let mut turns = 0i32;
    let mut prompt_tokens = 0i32;
    let mut completion_tokens = 0i32;

    let post_status = |status: &str, turns: i32, pt: i32, ct: i32, err: Option<String>| {
        let client = cb_client.clone();
        let url = format!("{}/api/internal/agent/runs/{}/status", cb_base, run_id);
        let secret = runner_secret.clone();
        let body = StatusCallbackRequest {
            status: status.to_string(),
            turns,
            prompt_tokens: pt,
            completion_tokens: ct,
            error_message: err,
        };
        async move {
            let _ = client
                .post(&url)
                .header("X-Runner-Secret", &secret)
                .json(&body)
                .send()
                .await;
        }
    };

    let post_event = |seq: i32,
                      event_type: &str,
                      content: String,
                      tool_name: Option<String>,
                      tool_call_id: Option<String>,
                      tool_args_json: Option<String>,
                      persist: bool| {
        let client = cb_client.clone();
        let url = format!("{}/api/internal/agent/runs/{}/events", cb_base, run_id);
        let secret = runner_secret.clone();
        let body = TraceCallbackRequest {
            seq,
            event_type: event_type.to_string(),
            content,
            tool_name,
            tool_call_id,
            tool_args_json,
            persist,
        };
        async move {
            let _ = client
                .post(&url)
                .header("X-Runner-Secret", &secret)
                .json(&body)
                .send()
                .await;
        }
    };

    post_status("Running", 0, 0, 0, None).await;

    // 1. Prepare attachments temp dir (if challenge has local attachment)
    let temp_dir = match tempfile::tempdir() {
        Ok(d) => Some(d),
        Err(e) => {
            post_status("Failed", 0, 0, 0, Some(format!("Tempdir error: {}", e))).await;
            return;
        }
    };
    let attachments_path: Option<PathBuf> = temp_dir.as_ref().map(|d| d.path().to_path_buf());

    if req.has_attachment {
        if let (Some(att_url), Some(att_dir)) = (&req.attachment_url, &attachments_path) {
            match cb_client
                .get(att_url)
                .header("X-Runner-Secret", &runner_secret)
                .send()
                .await
            {
                Ok(resp) if resp.status().is_success() => {
                    if let Ok(bytes) = resp.bytes().await {
                        let fname = req
                            .attachment_file_name
                            .as_deref()
                            .unwrap_or("attachment")
                            .replace(['/', '\\'], "_");
                        let _ = tokio::fs::write(att_dir.join(fname), &bytes).await;
                    }
                }
                Ok(resp) => warn!("Attachment download returned {}", resp.status()),
                Err(e) => warn!("Attachment download failed: {}", e),
            }
        }
    }

    // 2. Download team's enabled WASM tools into a deterministic BTreeMap
    //    (stable tool ordering maximizes DeepSeek automatic KV Context Caching hits)
    let mut loaded_tools: BTreeMap<String, LoadedTool> = BTreeMap::new();
    for spec in &req.tools {
        match cb_client
            .get(&spec.wasm_url)
            .header("X-Runner-Secret", &runner_secret)
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                if let Ok(bytes) = resp.bytes().await {
                    let params: Value = serde_json::from_str(&spec.parameters_schema_json)
                        .unwrap_or_else(|_| json!({"type": "object", "properties": {}}));
                    loaded_tools.insert(
                        spec.name.clone(),
                        LoadedTool {
                            name: spec.name.clone(),
                            description: spec.description.clone(),
                            parameters: params,
                            wasm_bytes: bytes.to_vec(),
                        },
                    );
                }
            }
            Err(e) => warn!("Failed to fetch WASM tool {}: {}", spec.name, e),
            Ok(resp) => warn!("WASM tool {} fetch HTTP {}", spec.name, resp.status()),
        }
    }

    // 3. Build deterministic OpenAI/DeepSeek tool definitions (2 built-ins + sorted user WASM tools)
    let mut openai_tools: Vec<Value> = vec![
        json!({
            "type": "function",
            "function": {
                "name": "challenge_control",
                "description": "Inspect challenge metadata (title, description, hints, attachment filename in /attachments) and manage the dynamic challenge container (get_info, start_container, stop_container, renew_container).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "action": {
                            "type": "string",
                            "enum": ["get_info", "start_container", "stop_container", "renew_container"],
                            "description": "Action to perform on the challenge"
                        }
                    },
                    "required": ["action"]
                }
            }
        }),
        json!({
            "type": "function",
            "function": {
                "name": "submit_flag",
                "description": "Submit the discovered flag to the CTF platform for verification.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "flag": {
                            "type": "string",
                            "description": "The exact flag string to submit"
                        }
                    },
                    "required": ["flag"]
                }
            }
        }),
    ];

    for tool in loaded_tools.values() {
        openai_tools.push(json!({
            "type": "function",
            "function": {
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.parameters
            }
        }));
    }

    let mut messages: Vec<Value> = vec![
        json!({
            "role": "system",
            "content": req.system_prompt
        }),
        json!({
            "role": "user",
            "content": "Start solving this CTF challenge now. First call challenge_control with action 'get_info' to inspect the challenge details, attachments, and container status."
        }),
    ];

    let mut allowed_target: Option<(String, u16)> = None;
    let mut allowed_origins = wasm_runtime::parse_allowed_origins(&req.allowed_origins);
    let llm_url = format!("{}/chat/completions", req.llm_base_url.trim_end_matches('/'));
    let model_lower = req.llm_model.to_lowercase();
    // Both deepseek-flash (default thinking enabled) and deepseek-v4-pro run in Thinking Mode
    let is_thinking_model = model_lower.contains("flash")
        || model_lower.contains("v4-pro")
        || model_lower.contains("reasoner");

    seq += 1;
    post_event(
        seq,
        "system",
        format!(
            "Agent started with model '{}' and {} custom WASM tool(s).",
            req.llm_model,
            loaded_tools.len()
        ),
        None,
        None,
        None,
        true,
    )
    .await;

    // 4. Tiny Agent Loop (DeepSeek best practices: reasoning_content pass-back, keep-alive SSE,
    //    429/5xx exponential backoff, user_id traffic isolation, deterministic prefix caching)
    for turn in 1..=req.max_turns {
        if cancel.is_cancelled() {
            post_status("Cancelled", turns, prompt_tokens, completion_tokens, None).await;
            return;
        }
        if Instant::now() >= deadline {
            seq += 1;
            post_event(seq, "error", "Run timed out.".to_string(), None, None, None, true).await;
            post_status(
                "Timeout",
                turns,
                prompt_tokens,
                completion_tokens,
                Some("Run timed out.".to_string()),
            )
            .await;
            return;
        }
        if req.max_total_tokens > 0 && (prompt_tokens + completion_tokens) >= req.max_total_tokens {
            let msg = format!(
                "Token limit exceeded ({} / {} tokens).",
                prompt_tokens + completion_tokens,
                req.max_total_tokens
            );
            seq += 1;
            post_event(seq, "error", msg.clone(), None, None, None, true).await;
            post_status("Failed", turns, prompt_tokens, completion_tokens, Some(msg)).await;
            return;
        }

        turns = turn as i32;
        let max_completion_tokens = if req.max_total_tokens > 0 {
            let rem = (req.max_total_tokens - (prompt_tokens + completion_tokens)).max(256);
            rem.min(8192)
        } else {
            8192
        };
        let mut payload = json!({
            "model": req.llm_model,
            "messages": messages,
            "tools": openai_tools,
            "max_tokens": max_completion_tokens,
            "stream": true,
            "stream_options": { "include_usage": true }
        });

        // DeepSeek recommended parameters:
        // - Top-level `reasoning_effort` ("none", "low", "high", "max") for thinking-capable models
        // - `user_id` for per-team concurrency isolation (ASCII, no PII)
        // - No deprecated `frequency_penalty` / `presence_penalty`
        if is_thinking_model {
            let effort = req
                .llm_reasoning_effort
                .as_deref()
                .filter(|s| !s.is_empty())
                .unwrap_or("low");
            payload["reasoning_effort"] = Value::String(effort.to_string());
        }
        if let Some(uid) = &req.user_id {
            if !uid.is_empty() {
                payload["user_id"] = Value::String(uid.clone());
            }
        }

        // Send LLM request with exponential backoff on 429 / 5xx / transient network errors
        let mut resp_opt = None;
        let mut last_err = String::new();
        const MAX_RETRIES: u32 = 3;

        for attempt in 0..=MAX_RETRIES {
            if cancel.is_cancelled() {
                post_status("Cancelled", turns, prompt_tokens, completion_tokens, None).await;
                return;
            }
            if Instant::now() >= deadline {
                seq += 1;
                post_event(seq, "error", "Run timed out.".to_string(), None, None, None, true).await;
                post_status(
                    "Timeout",
                    turns,
                    prompt_tokens,
                    completion_tokens,
                    Some("Run timed out.".to_string()),
                )
                .await;
                return;
            }

            let remaining = deadline.saturating_duration_since(Instant::now());
            let send_fut = llm_client
                .post(&llm_url)
                .bearer_auth(&req.llm_api_key)
                .json(&payload)
                .send();

            let llm_resp = tokio::select! {
                _ = cancel.cancelled() => {
                    post_status("Cancelled", turns, prompt_tokens, completion_tokens, None).await;
                    return;
                }
                res = tokio::time::timeout(remaining, send_fut) => res,
            };

            match llm_resp {
                Ok(Ok(r)) if r.status().is_success() => {
                    resp_opt = Some(r);
                    break;
                }
                Ok(Ok(r)) if is_retryable_status(r.status()) && attempt < MAX_RETRIES => {
                    let status = r.status();
                    let retry_after = r
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|s| s.parse::<u64>().ok())
                        .unwrap_or(1u64 << (attempt + 1))
                        .min(15);
                    let body = r.text().await.unwrap_or_default();
                    warn!(
                        "DeepSeek API returned {} (attempt {}/{}), retrying in {}s: {}",
                        status,
                        attempt + 1,
                        MAX_RETRIES + 1,
                        retry_after,
                        body
                    );
                    last_err = format!("LLM API error ({}): {}", status, body);
                    tokio::select! {
                        _ = cancel.cancelled() => {
                            post_status("Cancelled", turns, prompt_tokens, completion_tokens, None).await;
                            return;
                        }
                        _ = tokio::time::sleep(Duration::from_secs(retry_after)) => {}
                    }
                }
                Ok(Ok(r)) => {
                    let status = r.status();
                    let body = r.text().await.unwrap_or_default();
                    last_err = format!("LLM API error ({}): {}", status, body);
                    break;
                }
                Ok(Err(e)) if attempt < MAX_RETRIES => {
                    let backoff = (1u64 << (attempt + 1)).min(15);
                    warn!(
                        "LLM network error (attempt {}/{}), retrying in {}s: {}",
                        attempt + 1,
                        MAX_RETRIES + 1,
                        backoff,
                        e
                    );
                    last_err = format!("LLM request failed: {}", e);
                    tokio::select! {
                        _ = cancel.cancelled() => {
                            post_status("Cancelled", turns, prompt_tokens, completion_tokens, None).await;
                            return;
                        }
                        _ = tokio::time::sleep(Duration::from_secs(backoff)) => {}
                    }
                }
                Ok(Err(e)) => {
                    last_err = format!("LLM request failed: {}", e);
                    break;
                }
                Err(_) => {
                    last_err = "Run timed out waiting for LLM response.".to_string();
                    seq += 1;
                    post_event(seq, "error", last_err.clone(), None, None, None, true).await;
                    post_status("Timeout", turns, prompt_tokens, completion_tokens, Some(last_err)).await;
                    return;
                }
            }
        }

        let resp = match resp_opt {
            Some(r) => r,
            None => {
                seq += 1;
                post_event(seq, "error", last_err.clone(), None, None, None, true).await;
                post_status("Failed", turns, prompt_tokens, completion_tokens, Some(last_err)).await;
                return;
            }
        };

        // Stream SSE chunks (safely ignoring DeepSeek `: keep-alive` comment lines)
        let mut thinking_acc = String::new();
        let mut content_acc = String::new();
        let mut tool_calls_map: HashMap<usize, StreamedToolCall> = HashMap::new();
        let mut finish_reason: Option<String> = None;
        let mut sse_buf = String::new();
        let mut last_thinking_len = 0usize;
        let mut last_content_len = 0usize;
        let mut stream = resp.bytes_stream();

        // Dedicated ordered async sender for live incremental chunks (merges backlogged chunks of the same type)
        let (delta_tx, mut delta_rx) = tokio::sync::mpsc::unbounded_channel::<TraceCallbackRequest>();
        let delta_client = cb_client.clone();
        let delta_url = format!("{}/api/internal/agent/runs/{}/events", cb_base, run_id);
        let delta_secret = runner_secret.clone();
        let delta_task = tokio::spawn(async move {
            while let Some(mut body) = delta_rx.recv().await {
                // Lightweight 40ms frame coalescing: concatenate incremental chunks without blocking SSE
                tokio::time::sleep(Duration::from_millis(40)).await;
                while let Ok(next) = delta_rx.try_recv() {
                    if next.event_type == body.event_type {
                        body.content.push_str(&next.content);
                    } else {
                        let _ = delta_client
                            .post(&delta_url)
                            .header("X-Runner-Secret", &delta_secret)
                            .json(&body)
                            .send()
                            .await;
                        body = next;
                    }
                }
                let _ = delta_client
                    .post(&delta_url)
                    .header("X-Runner-Secret", &delta_secret)
                    .json(&body)
                    .send()
                    .await;
            }
        });

        while let Some(chunk_res) = tokio::select! {
            _ = cancel.cancelled() => None,
            _ = tokio::time::sleep_until(tokio::time::Instant::from_std(deadline)) => {
                seq += 1;
                post_event(seq, "error", "Run timed out during LLM stream.".to_string(), None, None, None, true).await;
                post_status("Timeout", turns, prompt_tokens, completion_tokens, Some("Run timed out.".to_string())).await;
                return;
            }
            item = stream.next() => item,
        } {
            let chunk = match chunk_res {
                Ok(c) => c,
                Err(e) => {
                    error!("LLM stream error: {}", e);
                    break;
                }
            };
            sse_buf.push_str(&String::from_utf8_lossy(&chunk));

            while let Some(pos) = sse_buf.find('\n') {
                let line = sse_buf[..pos].trim().to_string();
                sse_buf.drain(..=pos);

                // Explicitly ignore empty lines and SSE comment lines such as DeepSeek `: keep-alive`
                if line.is_empty() || line.starts_with(':') {
                    continue;
                }
                if !line.starts_with("data:") {
                    continue;
                }
                let data = line.trim_start_matches("data:").trim();
                if data == "[DONE]" || data.is_empty() {
                    continue;
                }

                if let Ok(v) = serde_json::from_str::<Value>(data) {
                    if let Some(usage) = v.get("usage") {
                        if let Some(pt) = usage.get("prompt_tokens").and_then(|x| x.as_i64()) {
                            prompt_tokens += pt as i32;
                        }
                        if let Some(ct) = usage.get("completion_tokens").and_then(|x| x.as_i64()) {
                            completion_tokens += ct as i32;
                        }
                    }

                    if let Some(choice) = v.get("choices").and_then(|c| c.get(0)) {
                        if let Some(fr) = choice.get("finish_reason").and_then(|x| x.as_str()) {
                            finish_reason = Some(fr.to_string());
                        }
                        if let Some(delta) = choice.get("delta") {
                            if let Some(r) = delta.get("reasoning_content").and_then(|x| x.as_str()) {
                                thinking_acc.push_str(r);
                            }
                            if let Some(c) = delta.get("content").and_then(|x| x.as_str()) {
                                content_acc.push_str(c);
                            }
                            if let Some(tcs) = delta.get("tool_calls").and_then(|x| x.as_array()) {
                                for tc in tcs {
                                    let idx =
                                        tc.get("index").and_then(|x| x.as_u64()).unwrap_or(0) as usize;
                                    let entry = tool_calls_map.entry(idx).or_default();
                                    if let Some(id) = tc.get("id").and_then(|x| x.as_str()) {
                                        entry.id.push_str(id);
                                    }
                                    if let Some(f) = tc.get("function") {
                                        if let Some(name) = f.get("name").and_then(|x| x.as_str()) {
                                            entry.name.push_str(name);
                                        }
                                        if let Some(args) =
                                            f.get("arguments").and_then(|x| x.as_str())
                                        {
                                            entry.arguments.push_str(args);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Pure incremental chunk pass-through (only sends newly arrived characters, coalesced every ~40ms)
            if thinking_acc.len() > last_thinking_len {
                let chunk = thinking_acc[last_thinking_len..].to_string();
                last_thinking_len = thinking_acc.len();
                let _ = delta_tx.send(TraceCallbackRequest {
                    seq: seq + 1,
                    event_type: "thinking_chunk".to_string(),
                    content: chunk,
                    tool_name: None,
                    tool_call_id: None,
                    tool_args_json: None,
                    persist: false,
                });
            }
            if content_acc.len() > last_content_len {
                let chunk = content_acc[last_content_len..].to_string();
                last_content_len = content_acc.len();
                let _ = delta_tx.send(TraceCallbackRequest {
                    seq: seq + 2,
                    event_type: "assistant_chunk".to_string(),
                    content: chunk,
                    tool_name: None,
                    tool_call_id: None,
                    tool_args_json: None,
                    persist: false,
                });
            }
        }

        // Drain any in-flight delta frames before emitting the persisted final turn events
        drop(delta_tx);
        let _ = delta_task.await;

        if cancel.is_cancelled() {
            post_status("Cancelled", turns, prompt_tokens, completion_tokens, None).await;
            return;
        }

        if !thinking_acc.is_empty() {
            seq += 1;
            post_event(seq, "thinking", thinking_acc.clone(), None, None, None, true).await;
        }
        if !content_acc.is_empty() {
            seq += 1;
            post_event(seq, "assistant", content_acc.clone(), None, None, None, true).await;
        }

        if finish_reason.as_deref() == Some("length") {
            seq += 1;
            post_event(
                seq,
                "status",
                "Warning: LLM response hit max_tokens length limit.".to_string(),
                None,
                None,
                None,
                true,
            )
            .await;
        }

        // Sort tool calls by index (DeepSeek supports parallel tool calls by default)
        let mut indices: Vec<usize> = tool_calls_map.keys().copied().collect();
        indices.sort_unstable();
        let tool_calls: Vec<StreamedToolCall> = indices
            .into_iter()
            .filter_map(|i| tool_calls_map.remove(&i))
            .collect();

        // Append assistant message to conversation history
        if tool_calls.is_empty() {
            let mut assistant_msg = json!({
                "role": "assistant",
                "content": content_acc
            });
            if !thinking_acc.is_empty() || is_thinking_model {
                assistant_msg["reasoning_content"] = Value::String(thinking_acc.clone());
            }
            messages.push(assistant_msg);
            post_status("Running", turns, prompt_tokens, completion_tokens, None).await;
            seq += 1;
            post_event(
                seq,
                "status",
                "Agent finished without calling submit_flag.".to_string(),
                None,
                None,
                None,
                true,
            )
            .await;
            post_status(
                "Failed",
                turns,
                prompt_tokens,
                completion_tokens,
                Some("Agent stopped without solving.".to_string()),
            )
            .await;
            return;
        }

        let tc_json: Vec<Value> = tool_calls
            .iter()
            .map(|tc| {
                json!({
                    "id": tc.id,
                    "type": "function",
                    "function": {
                        "name": tc.name,
                        "arguments": tc.arguments
                    }
                })
            })
            .collect();

        // DeepSeek Thinking Mode requirement: MUST pass back `reasoning_content` on assistant
        // messages in multi-turn tool-call loops (otherwise DeepSeek returns HTTP 400).
        let mut assistant_msg = json!({
            "role": "assistant",
            "content": content_acc,
            "tool_calls": tc_json
        });
        if !thinking_acc.is_empty() || is_thinking_model {
            assistant_msg["reasoning_content"] = Value::String(thinking_acc.clone());
        }
        messages.push(assistant_msg);

        // Execute tool calls (supports parallel tool calls emitted in one turn)
        for tc in tool_calls {
            seq += 1;
            post_event(
                seq,
                "tool_call",
                format!("Calling {}", tc.name),
                Some(tc.name.clone()),
                Some(tc.id.clone()),
                Some(tc.arguments.clone()),
                true,
            )
            .await;

            let tool_result_str = match tc.name.as_str() {
                "challenge_control" => {
                    let parsed: Value =
                        serde_json::from_str(&tc.arguments).unwrap_or_else(|_| json!({}));
                    let action = parsed
                        .get("action")
                        .and_then(|v| v.as_str())
                        .unwrap_or("get_info")
                        .to_string();

                    let url = format!("{}/api/internal/agent/runs/{}/challenge", cb_base, run_id);
                    match cb_client
                        .post(&url)
                        .header("X-Runner-Secret", &runner_secret)
                        .json(&ChallengeActionRequest { action })
                        .send()
                        .await
                    {
                        Ok(resp) if resp.status().is_success() => {
                            match resp.json::<ChallengeActionResponse>().await {
                                Ok(mut info) => {
                                    if info.container_running {
                                        if let (Some(h), Some(p)) =
                                            (&info.target_host, info.target_port)
                                        {
                                            allowed_target = Some((h.clone(), p));
                                        }
                                        // Redact internal cluster IP/port before feeding back to LLM & trace logs
                                        info.target_host = None;
                                        info.target_port = None;
                                        info.container_entry = Some("sandbox://target".to_string());
                                    } else {
                                        allowed_target = None;
                                    }
                                    if !info.allowed_origins.is_empty() {
                                        allowed_origins =
                                            wasm_runtime::parse_allowed_origins(&info.allowed_origins);
                                    }
                                    serde_json::to_string_pretty(&info).unwrap_or_default()
                                }
                                Err(e) => format!(
                                    "{{\"error\":\"Failed to parse challenge response: {}\"}}",
                                    e
                                ),
                            }
                        }
                        Ok(resp) => {
                            format!("{{\"error\":\"Challenge control HTTP {}\"}}", resp.status())
                        }
                        Err(e) => format!("{{\"error\":\"Challenge control failed: {}\"}}", e),
                    }
                }
                "submit_flag" => {
                    let parsed: Value =
                        serde_json::from_str(&tc.arguments).unwrap_or_else(|_| json!({}));
                    let flag = parsed
                        .get("flag")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();

                    let url = format!("{}/api/internal/agent/runs/{}/submit", cb_base, run_id);
                    match cb_client
                        .post(&url)
                        .header("X-Runner-Secret", &runner_secret)
                        .json(&SubmitFlagRequest { flag })
                        .send()
                        .await
                    {
                        Ok(resp) if resp.status().is_success() => {
                            match resp.json::<SubmitFlagResponse>().await {
                                Ok(sub) => {
                                    let res_str = serde_json::to_string(&sub).unwrap_or_default();
                                    if sub.accepted {
                                        seq += 1;
                                        post_event(
                                            seq,
                                            "tool_result",
                                            res_str.clone(),
                                            Some(tc.name.clone()),
                                            Some(tc.id.clone()),
                                            None,
                                            true,
                                        )
                                        .await;
                                        info!("AgentRun {} SOLVED in {} turns", run_id, turns);
                                        post_status(
                                            "Solved",
                                            turns,
                                            prompt_tokens,
                                            completion_tokens,
                                            None,
                                        )
                                        .await;
                                        return;
                                    }
                                    res_str
                                }
                                Err(e) => format!(
                                    "{{\"error\":\"Failed to parse submit response: {}\"}}",
                                    e
                                ),
                            }
                        }
                        Ok(resp) => format!("{{\"error\":\"Submit flag HTTP {}\"}}", resp.status()),
                        Err(e) => format!("{{\"error\":\"Submit flag failed: {}\"}}", e),
                    }
                }
                custom_name => {
                    if let Some(tool) = loaded_tools.get(custom_name) {
                        let wasm_bytes = tool.wasm_bytes.clone();
                        let args_str = tc.arguments.clone();
                        let att_dir = attachments_path.clone();
                        let target = allowed_target.clone();
                        let origins = allowed_origins.clone();
                        let rt_handle = tokio::runtime::Handle::current();

                        let wasm_fuel_limit = if req.wasm_fuel_millions > 0 {
                            (req.wasm_fuel_millions as u64).saturating_mul(1_000_000)
                        } else {
                            0
                        };

                        let exec = tokio::time::timeout(
                            Duration::from_secs(20),
                            tokio::task::spawn_blocking(move || {
                                wasm_runtime::invoke_wasm(
                                    &wasm_bytes,
                                    &args_str,
                                    att_dir.as_deref(),
                                    target,
                                    origins,
                                    rt_handle,
                                    wasm_fuel_limit,
                                )
                            }),
                        )
                        .await;

                        match exec {
                            Ok(Ok(Ok(output))) => output,
                            Ok(Ok(Err(e))) => format!("{{\"error\":\"WASM tool error: {}\"}}", e),
                            Ok(Err(e)) => format!("{{\"error\":\"WASM task panicked: {}\"}}", e),
                            Err(_) => {
                                "{\"error\":\"WASM tool execution timed out (20s limit)\"}"
                                    .to_string()
                            }
                        }
                    } else {
                        format!("{{\"error\":\"Unknown tool '{}'\"}}", custom_name)
                    }
                }
            };

            seq += 1;
            post_event(
                seq,
                "tool_result",
                tool_result_str.clone(),
                Some(tc.name.clone()),
                Some(tc.id.clone()),
                None,
                true,
            )
            .await;

            messages.push(json!({
                "role": "tool",
                "tool_call_id": tc.id,
                "content": tool_result_str
            }));
        }

        post_status("Running", turns, prompt_tokens, completion_tokens, None).await;
    }

    seq += 1;
    post_event(
        seq,
        "status",
        format!("Reached maximum turns ({}) without solving.", req.max_turns),
        None,
        None,
        None,
        true,
    )
    .await;
    post_status(
        "Failed",
        turns,
        prompt_tokens,
        completion_tokens,
        Some(format!(
            "Reached maximum turns ({}) without solving.",
            req.max_turns
        )),
    )
    .await;
}
