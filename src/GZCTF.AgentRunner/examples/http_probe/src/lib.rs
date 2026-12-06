//! Example GZCTF Agent WASM tool (compile with: `cargo build --target wasm32-wasip1 --release`).
//!
//! Demonstrates:
//! - Exporting `alloc`, `describe`, and `invoke`
//! - Calling the host-provided `env.host_http_request` (strictly whitelisted to the challenge container)

use std::slice;

extern "C" {
    fn host_http_request(ptr: i32, len: i32) -> i64;
}

fn pack_bytes(bytes: Vec<u8>) -> i64 {
    let boxed = bytes.into_boxed_slice();
    let len = boxed.len() as u32;
    let ptr = Box::into_raw(boxed) as *mut u8 as u32;
    (((ptr as u64) << 32) | (len as u64)) as i64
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
        "name": "http_probe",
        "description": "Send an HTTP request (GET/POST/etc.) to the active challenge container and return status, headers, and body.",
        "parameters": {
            "type": "object",
            "properties": {
                "method": { "type": "string", "description": "HTTP method, e.g. GET or POST" },
                "path": { "type": "string", "description": "Relative URL path, e.g. / or /login" },
                "body": { "type": "string", "description": "Optional request body" }
            },
            "required": ["path"]
        }
    }"#;
    pack_bytes(schema.as_bytes().to_vec())
}

#[no_mangle]
pub extern "C" fn invoke(ptr: i32, len: i32) -> i64 {
    // Forward the JSON arguments directly to host_http_request
    let _args = unsafe { slice::from_raw_parts(ptr as *const u8, len.max(0) as usize) };
    unsafe { host_http_request(ptr, len) }
}
