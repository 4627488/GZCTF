use serde::{Deserialize, Serialize};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WasmDescribeResponse {
    pub name: String,
    pub description: String,
    #[serde(default)]
    pub parameters: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RunnerToolSpec {
    pub id: i32,
    pub name: String,
    pub description: String,
    pub parameters_schema_json: String,
    pub wasm_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StartRunRequest {
    pub run_id: Uuid,
    #[serde(default)]
    pub user_id: Option<String>,
    pub callback_base_url: String,
    pub llm_base_url: String,
    pub llm_api_key: String,
    pub llm_model: String,
    #[serde(default)]
    pub llm_reasoning_effort: Option<String>,
    pub system_prompt: String,
    pub max_turns: u32,
    pub timeout_seconds: u64,
    #[serde(default)]
    pub max_total_tokens: i32,
    #[serde(default)]
    pub wasm_fuel_millions: u32,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    pub has_attachment: bool,
    pub attachment_file_name: Option<String>,
    pub attachment_url: Option<String>,
    #[serde(default)]
    pub tools: Vec<RunnerToolSpec>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TraceCallbackRequest {
    pub seq: i32,
    pub event_type: String,
    pub content: String,
    pub tool_name: Option<String>,
    pub tool_call_id: Option<String>,
    pub tool_args_json: Option<String>,
    pub persist: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusCallbackRequest {
    pub status: String,
    pub turns: i32,
    pub prompt_tokens: i32,
    pub completion_tokens: i32,
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChallengeActionRequest {
    pub action: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChallengeActionResponse {
    pub ok: bool,
    pub message: String,
    pub title: String,
    pub category: String,
    #[serde(rename = "type")]
    pub challenge_type: String,
    pub content: String,
    #[serde(default)]
    pub hints: Vec<String>,
    pub is_container: bool,
    pub container_running: bool,
    pub target_host: Option<String>,
    pub target_port: Option<u16>,
    pub container_entry: Option<String>,
    #[serde(default)]
    pub allowed_origins: Vec<String>,
    pub attachment_file_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitFlagRequest {
    pub flag: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitFlagResponse {
    pub accepted: bool,
    pub status: String,
    pub message: String,
}
