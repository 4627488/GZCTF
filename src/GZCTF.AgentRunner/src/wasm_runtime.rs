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

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowedOrigin {
    pub scheme: Option<String>,
    pub host: String,
    pub port: Option<u16>,
}

impl AllowedOrigin {
    pub fn parse(raw: &str) -> Option<Self> {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            return None;
        }

        if trimmed.contains("://") {
            let url = reqwest::Url::parse(trimmed).ok()?;
            let scheme = url.scheme().to_ascii_lowercase();
            if scheme != "http" && scheme != "https" {
                return None;
            }
            if !url.username().is_empty() || url.password().is_some() {
                return None;
            }
            let host = url.host_str()?.to_ascii_lowercase();
            let port = url.port_or_known_default();
            Some(Self {
                scheme: Some(scheme),
                host,
                port,
            })
        } else {
            let probe = format!("https://{}", trimmed);
            let url = reqwest::Url::parse(&probe).ok()?;
            if !url.username().is_empty()
                || url.password().is_some()
                || url.path() != "/"
                || url.query().is_some()
                || url.fragment().is_some()
            {
                return None;
            }
            let host = url.host_str()?.to_ascii_lowercase();
            Some(Self {
                scheme: None,
                host,
                port: url.port(),
            })
        }
    }

    pub fn matches(&self, url: &reqwest::Url) -> bool {
        let scheme = url.scheme();
        if scheme != "http" && scheme != "https" {
            return false;
        }
        if !url.username().is_empty() || url.password().is_some() {
            return false;
        }
        let Some(host) = url.host_str() else {
            return false;
        };
        if !host.eq_ignore_ascii_case(&self.host) {
            return false;
        }
        if let Some(ref allowed_scheme) = self.scheme {
            if !scheme.eq_ignore_ascii_case(allowed_scheme) {
                return false;
            }
        }
        match self.port {
            Some(p) => url.port_or_known_default() == Some(p),
            None => url.port().is_none() || url.port() == url.port_or_known_default(),
        }
    }

    pub fn default_base_url(&self) -> String {
        let scheme = self.scheme.as_deref().unwrap_or("https");
        let default_port = if scheme == "http" { 80 } else { 443 };
        match self.port {
            Some(p) if p != default_port => format!("{}://{}:{}", scheme, self.host, p),
            _ => format!("{}://{}", scheme, self.host),
        }
    }
}

pub fn parse_allowed_origins(raw: &[String]) -> Vec<AllowedOrigin> {
    raw.iter()
        .filter_map(|s| AllowedOrigin::parse(s))
        .collect()
}

fn build_sandbox_http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(10))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
}

struct WasmState {
    wasi: WasiP1Ctx,
    limits: StoreLimits,
    allowed_target: Option<(String, u16)>,
    allowed_origins: Vec<AllowedOrigin>,
    rt_handle: tokio::runtime::Handle,
    http_client: reqwest::Client,
    tcp_sessions: HashMap<u32, TcpStream>,
    next_tcp_handle: u32,
}

#[derive(Debug, Deserialize)]
struct HostHttpRequest {
    #[serde(default = "default_method")]
    method: String,
    #[serde(default)]
    url: Option<String>,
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

fn resolve_http_url(
    req: &HostHttpRequest,
    allowed_target: &Option<(String, u16)>,
    allowed_origins: &[AllowedOrigin],
) -> Result<String> {
    let explicit_url = req
        .url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            let p = req.path.trim();
            if p.starts_with("http://") || p.starts_with("https://") {
                Some(p)
            } else {
                None
            }
        });

    if let Some(raw_url) = explicit_url {
        let parsed = reqwest::Url::parse(raw_url).context("Invalid HTTP URL")?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(anyhow!("Only http:// and https:// URLs are allowed"));
        }
        if !parsed.username().is_empty() || parsed.password().is_some() {
            return Err(anyhow!("URLs with embedded credentials are not allowed"));
        }
        let origin_allowed = allowed_origins.iter().any(|o| o.matches(&parsed));
        let container_allowed = allowed_target.as_ref().is_some_and(|(h, p)| {
            parsed.scheme() == "http"
                && parsed.host_str().is_some_and(|uh| uh.eq_ignore_ascii_case(h))
                && parsed.port_or_known_default() == Some(*p)
        });
        if !origin_allowed && !container_allowed {
            return Err(anyhow!(
                "Target URL '{}' is not in this challenge's allowed origins list",
                parsed
            ));
        }
        return Ok(parsed.to_string());
    }

    let path = if req.path.starts_with('/') {
        req.path.clone()
    } else {
        format!("/{}", req.path)
    };
    if path.contains("://") || path.starts_with("//") {
        return Err(anyhow!(
            "Path must be a relative path (or pass an allowed full http(s):// URL in 'url')"
        ));
    }

    if let Some((host, port)) = allowed_target {
        return Ok(format!("http://{}:{}{}", host, port, path));
    }

    if allowed_origins.len() == 1 {
        return Ok(format!("{}{}", allowed_origins[0].default_base_url(), path));
    }

    if allowed_origins.len() > 1 {
        return Err(anyhow!(
            "Multiple allowed origins are configured for this challenge; specify the full 'url' field."
        ));
    }

    Err(anyhow!(
        "No running challenge container target or allowed external origin available. Call challenge_control(start_container) first."
    ))
}

fn execute_host_http(
    caller: &mut Caller<'_, WasmState>,
    req_ptr: i32,
    req_len: i32,
) -> Result<HostHttpResponse> {
    let req_str = read_guest_str(caller, req_ptr, req_len)?;
    let req: HostHttpRequest = serde_json::from_str(&req_str)?;

    let url = resolve_http_url(
        &req,
        &caller.data().allowed_target,
        &caller.data().allowed_origins,
    )?;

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

async fn read_tcp_with_limits(
    stream: &mut TcpStream,
    max_bytes: usize,
    timeout_ms: u64,
    until_bytes: Option<&[u8]>,
) -> Result<(Vec<u8>, bool)> {
    let mut received = Vec::new();
    let mut buf = [0u8; 4096];
    let mut eof = false;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);

    while received.len() < max_bytes {
        if let Some(needle) = until_bytes {
            if received.windows(needle.len()).any(|w| w == needle) {
                break;
            }
        }
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            break;
        }
        let to_read = (max_bytes - received.len()).min(buf.len());
        match tokio::time::timeout(remaining, stream.read(&mut buf[..to_read])).await {
            Ok(Ok(0)) => {
                eof = true;
                break;
            }
            Ok(Ok(n)) => {
                received.extend_from_slice(&buf[..n]);
            }
            Ok(Err(e)) => return Err(anyhow!("TCP read error: {}", e)),
            Err(_) => break,
        }
    }

    Ok((received, eof))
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

        let (received, _) = read_tcp_with_limits(&mut stream, max_bytes, timeout_ms, None).await?;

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

        let (received, eof) =
            read_tcp_with_limits(&mut stream, max_bytes, timeout_ms, until_bytes.as_deref()).await?;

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
            allowed_origins: Vec::new(),
            rt_handle,
            http_client: build_sandbox_http_client(),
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
    allowed_origins: Vec<AllowedOrigin>,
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
            allowed_origins,
            rt_handle,
            http_client: build_sandbox_http_client(),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn mk_req(url: Option<&str>, path: &str) -> HostHttpRequest {
        HostHttpRequest {
            method: "GET".to_string(),
            url: url.map(str::to_string),
            path: path.to_string(),
            headers: HashMap::new(),
            body: None,
        }
    }

    #[test]
    fn explicit_https_origin_matching() {
        let origins = parse_allowed_origins(&["https://kube-maze.cafebabe.top/".to_string()]);
        assert_eq!(origins.len(), 1);

        let ok = resolve_http_url(
            &mk_req(
                Some("https://kube-maze.cafebabe.top/api/v1/namespaces/alpha/configmaps/log-t01-0"),
                "/",
            ),
            &None,
            &origins,
        );
        assert!(ok.is_ok());

        // Scheme mismatch rejected
        assert!(resolve_http_url(
            &mk_req(Some("http://kube-maze.cafebabe.top/api/v1"), "/"),
            &None,
            &origins,
        )
        .is_err());

        // Sibling subdomain rejected
        assert!(resolve_http_url(
            &mk_req(Some("https://ctf.cafebabe.top/"), "/"),
            &None,
            &origins,
        )
        .is_err());

        // Custom port rejected
        assert!(resolve_http_url(
            &mk_req(Some("https://kube-maze.cafebabe.top:8443/"), "/"),
            &None,
            &origins,
        )
        .is_err());

        // Embedded credentials rejected
        assert!(resolve_http_url(
            &mk_req(Some("https://user@kube-maze.cafebabe.top/"), "/"),
            &None,
            &origins,
        )
        .is_err());
    }

    #[test]
    fn bare_domain_and_relative_path_fallback() {
        let origins = parse_allowed_origins(&["kube-maze.cafebabe.top".to_string()]);
        assert_eq!(origins.len(), 1);

        // Relative path automatically targets the single allowed origin over HTTPS
        let resolved = resolve_http_url(
            &mk_req(None, "/api/v1/namespaces/alpha/configmaps/log-t01-0"),
            &None,
            &origins,
        )
        .unwrap();
        assert_eq!(
            resolved,
            "https://kube-maze.cafebabe.top/api/v1/namespaces/alpha/configmaps/log-t01-0"
        );

        // Full URL in path also works if allowed
        let resolved_in_path = resolve_http_url(
            &mk_req(None, "https://kube-maze.cafebabe.top/api/v1"),
            &None,
            &origins,
        )
        .unwrap();
        assert_eq!(resolved_in_path, "https://kube-maze.cafebabe.top/api/v1");

        // Dynamic container takes priority for relative path when running
        let target = Some(("10.42.0.15".to_string(), 8080));
        let container_url = resolve_http_url(&mk_req(None, "/index"), &target, &origins).unwrap();
        assert_eq!(container_url, "http://10.42.0.15:8080/index");
    }

    #[test]
    fn multiple_origins_require_explicit_url() {
        let origins = parse_allowed_origins(&[
            "https://a.example.com".to_string(),
            "https://b.example.com".to_string(),
        ]);
        assert!(resolve_http_url(&mk_req(None, "/test"), &None, &origins).is_err());
        assert!(resolve_http_url(
            &mk_req(Some("https://b.example.com/test"), "/"),
            &None,
            &origins
        )
        .is_ok());
    }

    #[tokio::test]
    async fn persistent_tcp_read_does_not_drop_excess_bytes() {
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let header = b"HTTP/1.1 200 OK\r\nContent-Length: 100\r\n\r\n"; // 40 bytes
        let body: Vec<u8> = (0u8..100u8).collect();
        let mut expected = Vec::new();
        expected.extend_from_slice(header);
        expected.extend_from_slice(&body);
        let expected_clone = expected.clone();

        let server = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.unwrap();
            sock.write_all(&expected_clone).await.unwrap();
            sock.shutdown().await.unwrap();
        });

        let mut client = TcpStream::connect(addr).await.unwrap();
        // First read: max_bytes = 64 (header 40 bytes + first 24 bytes of body)
        let (chunk1, eof1) = read_tcp_with_limits(&mut client, 64, 1000, None).await.unwrap();
        assert_eq!(chunk1.len(), 64);
        assert!(!eof1);

        // Second read: max_bytes = 50 (next 50 bytes of body)
        let (chunk2, eof2) = read_tcp_with_limits(&mut client, 50, 1000, None).await.unwrap();
        assert_eq!(chunk2.len(), 50);
        assert!(!eof2);

        // Third read: remaining 26 bytes + EOF
        let (chunk3, eof3) = read_tcp_with_limits(&mut client, 64, 1000, None).await.unwrap();
        assert_eq!(chunk3.len(), 26);
        assert!(eof3);

        let mut combined = Vec::new();
        combined.extend_from_slice(&chunk1);
        combined.extend_from_slice(&chunk2);
        combined.extend_from_slice(&chunk3);
        assert_eq!(combined, expected);

        server.await.unwrap();
    }
}
