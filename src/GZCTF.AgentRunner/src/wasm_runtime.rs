use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

use anyhow::{anyhow, Context, Result};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use wasmtime::{Caller, Config, Engine, Linker, Module, Store, StoreLimits, StoreLimitsBuilder};
use wasmtime_wasi::preview1::{self, WasiP1Ctx};
use wasmtime_wasi::{DirPerms, FilePerms, WasiCtxBuilder};

use crate::models::WasmDescribeResponse;

const MAX_MEMORY_BYTES: usize = 64 * 1024 * 1024; // 64 MB
const DESCRIBE_FUEL: u64 = 50_000_000;
const INVOKE_FUEL: u64 = 500_000_000;
const MAX_OUTPUT_BYTES: usize = 32 * 1024; // 32 KB
const MAX_HTTP_BODY_BYTES: usize = 64 * 1024; // 64 KB
const MAX_TCP_SESSIONS: usize = 4;

struct WasmState {
    wasi: WasiP1Ctx,
    limits: StoreLimits,
    allowed_target: Option<(String, u16)>,
    rt_handle: tokio::runtime::Handle,
    http_client: reqwest::Client,
    tcp_sessions: HashMap<u32, TcpStream>,
    next_tcp_handle: u32,
}

#[derive(Debug, Deserialize)]
struct HostHttpRequest {
    #[serde(default = "default_method")]
    method: String,
    #[serde(default = "default_path")]
    path: String,
    #[serde(default)]
    headers: HashMap<String, String>,
    #[serde(default)]
    body: Option<String>,
}

fn default_method() -> String {
    "GET".to_string()
}

fn default_path() -> String {
    "/".to_string()
}

#[derive(Debug, Serialize)]
struct HostHttpResponse {
    ok: bool,
    status: u16,
    headers: HashMap<String, String>,
    body: String,
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HostTcpRequest {
    #[serde(default)]
    send_utf8: Option<String>,
    #[serde(default)]
    send_hex: Option<String>,
    #[serde(default = "default_tcp_timeout")]
    read_timeout_ms: u64,
    #[serde(default = "default_tcp_max_bytes")]
    max_bytes: usize,
}

fn default_tcp_timeout() -> u64 {
    2000
}

fn default_tcp_max_bytes() -> usize {
    16384
}

#[derive(Debug, Serialize)]
struct HostTcpResponse {
    ok: bool,
    recv_utf8: String,
    recv_hex: String,
    error: Option<String>,
}

#[derive(Debug, Serialize)]
struct HostTcpOpenResponse {
    ok: bool,
    handle: u32,
    error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct HostTcpSendRecvRequest {
    handle: u32,
    #[serde(default)]
    send_utf8: Option<String>,
    #[serde(default)]
    send_hex: Option<String>,
    #[serde(default = "default_tcp_timeout")]
    read_timeout_ms: u64,
    #[serde(default = "default_tcp_max_bytes")]
    max_bytes: usize,
    #[serde(default)]
    read_until: Option<String>,
}

#[derive(Debug, Serialize)]
struct HostTcpSendRecvResponse {
    ok: bool,
    recv_utf8: String,
    recv_hex: String,
    eof: bool,
    error: Option<String>,
}

fn create_engine() -> Result<Engine> {
    let mut cfg = Config::new();
    cfg.consume_fuel(true);
    Engine::new(&cfg)
}

fn unpack_ptr_len(packed: u64) -> (usize, usize) {
    let ptr = (packed >> 32) as usize;
    let len = (packed & 0xFFFF_FFFF) as usize;
    (ptr, len)
}

fn pack_ptr_len(ptr: u32, len: u32) -> i64 {
    (((ptr as u64) << 32) | (len as u64)) as i64
}

fn read_guest_str(caller: &mut Caller<'_, WasmState>, ptr: i32, len: i32) -> Result<String> {
    if ptr < 0 || len < 0 || (len as usize) > MAX_HTTP_BODY_BYTES {
        return Err(anyhow!("Invalid guest buffer pointer or length"));
    }
    let mem = caller
        .get_export("memory")
        .and_then(|e| e.into_memory())
        .ok_or_else(|| anyhow!("WASM module must export 'memory'"))?;
    let mut buf = vec![0u8; len as usize];
    mem.read(&caller, ptr as usize, &mut buf)?;
    Ok(String::from_utf8(buf)?)
}

fn write_guest_bytes(caller: &mut Caller<'_, WasmState>, bytes: &[u8]) -> Result<i64> {
    let alloc = caller
        .get_export("alloc")
        .and_then(|e| e.into_func())
        .ok_or_else(|| anyhow!("WASM module must export 'alloc(len: i32) -> i32'"))?
        .typed::<i32, i32>(&caller)?;

    let len = bytes.len() as i32;
    let ptr = alloc.call(&mut *caller, len)?;
    if ptr < 0 {
        return Err(anyhow!("WASM alloc returned negative pointer"));
    }
    let mem = caller
        .get_export("memory")
        .and_then(|e| e.into_memory())
        .ok_or_else(|| anyhow!("WASM module must export 'memory'"))?;
    mem.write(&mut *caller, ptr as usize, bytes)?;
    Ok(pack_ptr_len(ptr as u32, bytes.len() as u32))
}

fn register_host_functions(linker: &mut Linker<WasmState>) -> Result<()> {
    linker.func_wrap(
        "env",
        "host_http_request",
        |mut caller: Caller<'_, WasmState>, req_ptr: i32, req_len: i32| -> i64 {
            let resp = match execute_host_http(&mut caller, req_ptr, req_len) {
                Ok(r) => r,
                Err(e) => HostHttpResponse {
                    ok: false,
                    status: 0,
                    headers: HashMap::new(),
                    body: String::new(),
                    error: Some(e.to_string()),
                },
            };
            let json = serde_json::to_vec(&resp).unwrap_or_default();
            write_guest_bytes(&mut caller, &json).unwrap_or(0)
        },
    )?;

    linker.func_wrap(
        "env",
        "host_tcp_exchange",
        |mut caller: Caller<'_, WasmState>, req_ptr: i32, req_len: i32| -> i64 {
            let resp = match execute_host_tcp(&mut caller, req_ptr, req_len) {
                Ok(r) => r,
                Err(e) => HostTcpResponse {
                    ok: false,
                    recv_utf8: String::new(),
                    recv_hex: String::new(),
                    error: Some(e.to_string()),
                },
            };
            let json = serde_json::to_vec(&resp).unwrap_or_default();
            write_guest_bytes(&mut caller, &json).unwrap_or(0)
        },
    )?;

    linker.func_wrap(
        "env",
        "host_tcp_open",
        |mut caller: Caller<'_, WasmState>| -> i64 {
            let resp = match execute_host_tcp_open(&mut caller) {
                Ok(handle) => HostTcpOpenResponse {
                    ok: true,
                    handle,
                    error: None,
                },
                Err(e) => HostTcpOpenResponse {
                    ok: false,
                    handle: 0,
                    error: Some(e.to_string()),
                },
            };
            let json = serde_json::to_vec(&resp).unwrap_or_default();
            write_guest_bytes(&mut caller, &json).unwrap_or(0)
        },
    )?;

    linker.func_wrap(
        "env",
        "host_tcp_send_recv",
        |mut caller: Caller<'_, WasmState>, req_ptr: i32, req_len: i32| -> i64 {
            let resp = match execute_host_tcp_send_recv(&mut caller, req_ptr, req_len) {
                Ok(r) => r,
                Err(e) => HostTcpSendRecvResponse {
                    ok: false,
                    recv_utf8: String::new(),
                    recv_hex: String::new(),
                    eof: false,
                    error: Some(e.to_string()),
                },
            };
            let json = serde_json::to_vec(&resp).unwrap_or_default();
            write_guest_bytes(&mut caller, &json).unwrap_or(0)
        },
    )?;

    linker.func_wrap(
        "env",
        "host_tcp_close",
        |mut caller: Caller<'_, WasmState>, handle: i32| -> i32 {
            if handle <= 0 {
                return 0;
            }
            if caller.data_mut().tcp_sessions.remove(&(handle as u32)).is_some() {
                1
            } else {
                0
            }
        },
    )?;

    Ok(())
}

fn execute_host_http(
    caller: &mut Caller<'_, WasmState>,
    req_ptr: i32,
    req_len: i32,
) -> Result<HostHttpResponse> {
    let req_str = read_guest_str(caller, req_ptr, req_len)?;
    let req: HostHttpRequest = serde_json::from_str(&req_str)?;

    let (host, port) = caller
        .data()
        .allowed_target
        .clone()
        .ok_or_else(|| anyhow!("No running challenge container target available. Call challenge_control(start_container) first."))?;

    let path = if req.path.starts_with('/') {
        req.path
    } else {
        format!("/{}", req.path)
    };
    if path.contains("://") || path.starts_with("//") {
        return Err(anyhow!("Path must be a relative path on the challenge container"));
    }

    let url = format!("http://{}:{}{}", host, port, path);
    let method = reqwest::Method::from_bytes(req.method.to_uppercase().as_bytes())
        .context("Invalid HTTP method")?;

    let client = caller.data().http_client.clone();
    let rt = caller.data().rt_handle.clone();

    let result = rt.block_on(async move {
        let mut builder = client.request(method, &url).timeout(Duration::from_secs(10));
        for (k, v) in req.headers {
            builder = builder.header(&k, &v);
        }
        if let Some(body) = req.body {
            builder = builder.body(body);
        }
        let resp = builder.send().await?;
        let status = resp.status().as_u16();
        let mut headers = HashMap::new();
        for (k, v) in resp.headers() {
            if let Ok(vs) = v.to_str() {
                headers.insert(k.to_string(), vs.to_string());
            }
        }
        let bytes = resp.bytes().await?;
        let slice = if bytes.len() > MAX_HTTP_BODY_BYTES {
            &bytes[..MAX_HTTP_BODY_BYTES]
        } else {
            &bytes[..]
        };
        let body = String::from_utf8_lossy(slice).to_string();
        Ok::<HostHttpResponse, anyhow::Error>(HostHttpResponse {
            ok: true,
            status,
            headers,
            body,
            error: None,
        })
    })?;

    Ok(result)
}

fn execute_host_tcp(
    caller: &mut Caller<'_, WasmState>,
    req_ptr: i32,
    req_len: i32,
) -> Result<HostTcpResponse> {
    let req_str = read_guest_str(caller, req_ptr, req_len)?;
    let req: HostTcpRequest = serde_json::from_str(&req_str)?;

    let (host, port) = caller
        .data()
        .allowed_target
        .clone()
        .ok_or_else(|| anyhow!("No running challenge container target available. Call challenge_control(start_container) first."))?;

    let payload: Vec<u8> = if let Some(h) = req.send_hex {
        hex::decode(h.trim()).context("Invalid send_hex")?
    } else if let Some(s) = req.send_utf8 {
        s.into_bytes()
    } else {
        Vec::new()
    };

    let timeout_ms = req.read_timeout_ms.clamp(100, 10_000);
    let max_bytes = req.max_bytes.clamp(64, MAX_HTTP_BODY_BYTES);
    let rt = caller.data().rt_handle.clone();

    let result = rt.block_on(async move {
        let mut stream = tokio::time::timeout(
            Duration::from_secs(5),
            TcpStream::connect((host.as_str(), port)),
        )
        .await
        .context("TCP connect timeout")??;

        if !payload.is_empty() {
            stream.write_all(&payload).await?;
            stream.flush().await?;
        }

        let mut received = Vec::new();
        let mut buf = [0u8; 4096];
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

        while received.len() < max_bytes {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match tokio::time::timeout(remaining, stream.read(&mut buf)).await {
                Ok(Ok(0)) => break,
                Ok(Ok(n)) => {
                    let take = (max_bytes - received.len()).min(n);
                    received.extend_from_slice(&buf[..take]);
                }
                Ok(Err(e)) => return Err(anyhow!("TCP read error: {}", e)),
                Err(_) => break,
            }
        }

        Ok::<HostTcpResponse, anyhow::Error>(HostTcpResponse {
            ok: true,
            recv_utf8: String::from_utf8_lossy(&received).to_string(),
            recv_hex: hex::encode(&received),
            error: None,
        })
    })?;

    Ok(result)
}

fn execute_host_tcp_open(caller: &mut Caller<'_, WasmState>) -> Result<u32> {
    if caller.data().tcp_sessions.len() >= MAX_TCP_SESSIONS {
        return Err(anyhow!(
            "Too many open TCP sessions (max {}). Close an existing handle with host_tcp_close first.",
            MAX_TCP_SESSIONS
        ));
    }

    let (host, port) = caller
        .data()
        .allowed_target
        .clone()
        .ok_or_else(|| anyhow!("No running challenge container target available. Call challenge_control(start_container) first."))?;

    let rt = caller.data().rt_handle.clone();
    let stream = rt.block_on(async move {
        tokio::time::timeout(
            Duration::from_secs(5),
            TcpStream::connect((host.as_str(), port)),
        )
        .await
        .context("TCP connect timeout")?
        .context("TCP connect failed")
    })?;

    let state = caller.data_mut();
    let handle = state.next_tcp_handle;
    state.next_tcp_handle = state.next_tcp_handle.saturating_add(1).max(1);
    state.tcp_sessions.insert(handle, stream);
    Ok(handle)
}

fn execute_host_tcp_send_recv(
    caller: &mut Caller<'_, WasmState>,
    req_ptr: i32,
    req_len: i32,
) -> Result<HostTcpSendRecvResponse> {
    let req_str = read_guest_str(caller, req_ptr, req_len)?;
    let req: HostTcpSendRecvRequest = serde_json::from_str(&req_str)?;

    let payload: Vec<u8> = if let Some(h) = req.send_hex {
        hex::decode(h.trim()).context("Invalid send_hex")?
    } else if let Some(s) = req.send_utf8 {
        s.into_bytes()
    } else {
        Vec::new()
    };

    let timeout_ms = req.read_timeout_ms.clamp(50, 10_000);
    let max_bytes = req.max_bytes.clamp(1, MAX_HTTP_BODY_BYTES);
    let until_bytes = req
        .read_until
        .filter(|s| !s.is_empty())
        .map(|s| s.into_bytes());

    let rt = caller.data().rt_handle.clone();
    let mut stream = caller
        .data_mut()
        .tcp_sessions
        .remove(&req.handle)
        .ok_or_else(|| anyhow!("Invalid or closed TCP handle {}", req.handle))?;

    let io_res = rt.block_on(async move {
        if !payload.is_empty() {
            stream.write_all(&payload).await?;
            stream.flush().await?;
        }

        let mut received = Vec::new();
        let mut buf = [0u8; 4096];
        let mut eof = false;
        let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

        while received.len() < max_bytes {
            if let Some(ref needle) = until_bytes {
                if received.windows(needle.len()).any(|w| w == needle.as_slice()) {
                    break;
                }
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            match tokio::time::timeout(remaining, stream.read(&mut buf)).await {
                Ok(Ok(0)) => {
                    eof = true;
                    break;
                }
                Ok(Ok(n)) => {
                    let take = (max_bytes - received.len()).min(n);
                    received.extend_from_slice(&buf[..take]);
                }
                Ok(Err(e)) => return Err(anyhow!("TCP read error: {}", e)),
                Err(_) => break,
            }
        }

        Ok::<(TcpStream, Vec<u8>, bool), anyhow::Error>((stream, received, eof))
    })?;

    let (stream, received, eof) = io_res;
    if !eof {
        caller.data_mut().tcp_sessions.insert(req.handle, stream);
    }
    Ok(HostTcpSendRecvResponse {
        ok: true,
        recv_utf8: String::from_utf8_lossy(&received).to_string(),
        recv_hex: hex::encode(&received),
        eof,
        error: None,
    })
}

/// Validates a WASM tool binary and invokes its exported `describe() -> i64` (packed ptr<<32 | len).
pub fn describe_wasm(wasm_bytes: &[u8], rt_handle: tokio::runtime::Handle) -> Result<WasmDescribeResponse> {
    let engine = create_engine()?;
    let module = Module::new(&engine, wasm_bytes).context("Failed to compile WASM module")?;

    let wasi = WasiCtxBuilder::new().build_p1();
    let limits = StoreLimitsBuilder::new()
        .memory_size(MAX_MEMORY_BYTES)
        .build();

    let mut store = Store::new(
        &engine,
        WasmState {
            wasi,
            limits,
            allowed_target: None,
            rt_handle,
            http_client: reqwest::Client::new(),
            tcp_sessions: HashMap::new(),
            next_tcp_handle: 1,
        },
    );
    store.limiter(|s| &mut s.limits);
    store.set_fuel(DESCRIBE_FUEL)?;

    let mut linker: Linker<WasmState> = Linker::new(&engine);
    preview1::add_to_linker_sync(&mut linker, |s| &mut s.wasi)?;
    register_host_functions(&mut linker)?;

    let instance = linker
        .instantiate(&mut store, &module)
        .context("Failed to instantiate WASM module")?;

    // Verify required exports exist
    let _alloc = instance
        .get_typed_func::<i32, i32>(&mut store, "alloc")
        .context("WASM module must export 'alloc(len: i32) -> i32'")?;
    let _invoke = instance
        .get_typed_func::<(i32, i32), i64>(&mut store, "invoke")
        .context("WASM module must export 'invoke(ptr: i32, len: i32) -> i64'")?;
    let describe = instance
        .get_typed_func::<(), i64>(&mut store, "describe")
        .context("WASM module must export 'describe() -> i64'")?;

    let packed = describe
        .call(&mut store, ())
        .context("Error calling describe() in WASM")? as u64;
    let (ptr, len) = unpack_ptr_len(packed);
    if len == 0 || len > MAX_OUTPUT_BYTES {
        return Err(anyhow!("describe() returned invalid buffer length: {}", len));
    }

    let mem = instance
        .get_memory(&mut store, "memory")
        .ok_or_else(|| anyhow!("WASM module must export 'memory'"))?;
    let mut buf = vec![0u8; len];
    mem.read(&store, ptr, &mut buf)?;

    let desc: WasmDescribeResponse =
        serde_json::from_slice(&buf).context("describe() did not return valid JSON")?;
    Ok(desc)
}

/// Executes a user WASM tool's `invoke(args_ptr, args_len) -> i64` inside a Wasmtime sandbox.
pub fn invoke_wasm(
    wasm_bytes: &[u8],
    args_json: &str,
    attachments_dir: Option<&Path>,
    allowed_target: Option<(String, u16)>,
    rt_handle: tokio::runtime::Handle,
    fuel_limit: u64,
) -> Result<String> {
    let engine = create_engine()?;
    let module = Module::new(&engine, wasm_bytes).context("Failed to compile WASM module")?;

    let mut wasi_builder = WasiCtxBuilder::new();
    if let Some(dir) = attachments_dir {
        wasi_builder.preopened_dir(dir, "/attachments", DirPerms::READ, FilePerms::READ)?;
    }
    let wasi = wasi_builder.build_p1();

    let limits = StoreLimitsBuilder::new()
        .memory_size(MAX_MEMORY_BYTES)
        .build();

    let mut store = Store::new(
        &engine,
        WasmState {
            wasi,
            limits,
            allowed_target,
            rt_handle,
            http_client: reqwest::Client::new(),
            tcp_sessions: HashMap::new(),
            next_tcp_handle: 1,
        },
    );
    store.limiter(|s| &mut s.limits);
    store.set_fuel(if fuel_limit > 0 { fuel_limit } else { INVOKE_FUEL })?;

    let mut linker: Linker<WasmState> = Linker::new(&engine);
    preview1::add_to_linker_sync(&mut linker, |s| &mut s.wasi)?;
    register_host_functions(&mut linker)?;

    let instance = linker
        .instantiate(&mut store, &module)
        .context("Failed to instantiate WASM module")?;

    let alloc = instance.get_typed_func::<i32, i32>(&mut store, "alloc")?;
    let invoke = instance.get_typed_func::<(i32, i32), i64>(&mut store, "invoke")?;
    let mem = instance
        .get_memory(&mut store, "memory")
        .ok_or_else(|| anyhow!("WASM module must export 'memory'"))?;

    let arg_bytes = args_json.as_bytes();
    let arg_ptr = alloc.call(&mut store, arg_bytes.len() as i32)?;
    if arg_ptr < 0 {
        return Err(anyhow!("WASM alloc returned negative pointer"));
    }
    mem.write(&mut store, arg_ptr as usize, arg_bytes)?;

    let packed = invoke.call(&mut store, (arg_ptr, arg_bytes.len() as i32))? as u64;
    let (out_ptr, out_len) = unpack_ptr_len(packed);
    let clamped_len = out_len.min(MAX_OUTPUT_BYTES);
    let mut out_buf = vec![0u8; clamped_len];
    mem.read(&store, out_ptr, &mut out_buf)?;

    let mut output = String::from_utf8_lossy(&out_buf).to_string();
    if out_len > MAX_OUTPUT_BYTES {
        output.push_str("\n...[truncated]");
    }
    Ok(output)
}
