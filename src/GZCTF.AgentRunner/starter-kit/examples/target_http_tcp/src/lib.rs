//! Example GZCTF Agent WASM Tool: HTTP & TCP Client for Dynamic Challenge Targets
//!
//! Demonstrates calling the Runner's whitelisted host functions:
//! - `env.host_http_request(ptr, len) -> i64`
//! - `env.host_tcp_exchange(ptr, len) -> i64`
//!
//! Build with: `cargo build --target wasm32-wasip1 --release`

use std::slice;

#[link(wasm_import_module = "env")]
extern "C" {
    fn host_http_request(req_ptr: i32, req_len: i32) -> i64;
    fn host_tcp_exchange(req_ptr: i32, req_len: i32) -> i64;
}

fn pack_bytes(bytes: Vec<u8>) -> i64 {
    let boxed = bytes.into_boxed_slice();
    let len = boxed.len() as u32;
    let ptr = Box::into_raw(boxed) as *mut u8 as u32;
    (((ptr as u64) << 32) | (len as u64)) as i64
}

fn unpack_bytes(packed: i64) -> String {
    let raw = packed as u64;
    let ptr = (raw >> 32) as usize;
    let len = (raw & 0xFFFF_FFFF) as usize;
    if ptr == 0 || len == 0 {
        return r#"{"ok":false,"error":"Empty host response"}"#.to_string();
    }
    let bytes = unsafe { slice::from_raw_parts(ptr as *const u8, len) };
    String::from_utf8_lossy(bytes).to_string()
}

#[no_mangle]
pub extern "C" fn alloc(len: i32) -> i32 {
    let mut buf = Vec::<u8>::with_capacity(len.max(0) as usize);
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr as i32
}

#[no_mangle]
pub extern "C" fn describe() -> i64 {
    let schema = r#"{
        "name": "target_request",
        "description": "Send an HTTP/HTTPS request or raw TCP payload to the current challenge's running dynamic container or allowed external origins (from challenge_control get_info).",
        "parameters": {
            "type": "object",
            "properties": {
                "protocol": {
                    "type": "string",
                    "enum": ["http", "tcp"],
                    "description": "Transport protocol to use: 'http' (default) or 'tcp'"
                },
                "method": {
                    "type": "string",
                    "description": "HTTP method (GET, POST, PUT, etc.), used when protocol='http'"
                },
                "url": {
                    "type": "string",
                    "description": "Optional full http(s):// URL matching the challenge's allowed_origins"
                },
                "path": {
                    "type": "string",
                    "description": "Relative HTTP path starting with '/', e.g. '/index.php?id=1' (defaults to dynamic container or single allowed origin)"
                },
                "headers": {
                    "type": "object",
                    "description": "Optional HTTP headers map (string -> string)"
                },
                "body": {
                    "type": "string",
                    "description": "Optional HTTP request body"
                },
                "send_utf8": {
                    "type": "string",
                    "description": "UTF-8 payload to send over TCP (when protocol='tcp')"
                },
                "send_hex": {
                    "type": "string",
                    "description": "Hex-encoded binary payload to send over TCP (when protocol='tcp')"
                },
                "read_timeout_ms": {
                    "type": "integer",
                    "description": "TCP read timeout in ms (100-10000, default 2000)"
                }
            }
        }
    }"#;
    pack_bytes(schema.as_bytes().to_vec())
}

#[no_mangle]
pub extern "C" fn invoke(ptr: i32, len: i32) -> i64 {
    let args_bytes = unsafe { slice::from_raw_parts(ptr as *const u8, len.max(0) as usize) };
    let args_str = String::from_utf8_lossy(args_bytes);

    // The host functions accept the exact JSON fields directly (unknown fields are ignored by serde).
    let is_tcp = args_str.contains(r#""protocol":"tcp""#)
        || args_str.contains(r#""protocol": "tcp""#)
        || (args_str.contains(r#""send_utf8""#) || args_str.contains(r#""send_hex""#));

    let packed_resp = unsafe {
        if is_tcp {
            host_tcp_exchange(args_bytes.as_ptr() as i32, args_bytes.len() as i32)
        } else {
            host_http_request(args_bytes.as_ptr() as i32, args_bytes.len() as i32)
        }
    };

    let response = unpack_bytes(packed_resp);
    pack_bytes(response.into_bytes())
}
