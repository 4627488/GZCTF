//! Generic CTF attachment & PNG metadata/chunk inspector WASM tool.
//! Compile with: `cargo build --target wasm32-wasip1 --release`

use std::fs;
use std::path::Path;
use std::slice;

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
        "name": "inspect_attachment",
        "description": "List files in /attachments and inspect a file: shows file size, magic header, PNG chunks (including tEXt/iTXt/zTXt metadata and trailing bytes after IEND), and printable ASCII strings.",
        "parameters": {
            "type": "object",
            "properties": {
                "filename": {
                    "type": "string",
                    "description": "Optional filename inside /attachments (if omitted, lists and inspects the first file in /attachments)"
                }
            }
        }
    }"#;
    pack_bytes(schema.as_bytes().to_vec())
}

fn extract_json_string_field(json: &str, key: &str) -> Option<String> {
    let pattern = format!("\"{}\"", key);
    let idx = json.find(&pattern)?;
    let rest = &json[idx + pattern.len()..];
    let colon = rest.find(':')?;
    let after_colon = rest[colon + 1..].trim_start();
    if !after_colon.starts_with('"') {
        return None;
    }
    let inner = &after_colon[1..];
    let end = inner.find('"')?;
    Some(inner[..end].to_string())
}

fn inspect_file(path: &Path) -> String {
    let data = match fs::read(path) {
        Ok(d) => d,
        Err(e) => return format!("Failed to read {:?}: {}", path, e),
    };

    let mut out = String::new();
    out.push_str(&format!("File: {:?}\nSize: {} bytes\n", path, data.len()));

    let header_len = data.len().min(16);
    out.push_str("Header hex: ");
    for b in &data[..header_len] {
        out.push_str(&format!("{:02x} ", b));
    }
    out.push('\n');

    // Parse PNG chunks if PNG magic matches
    if data.len() >= 8 && &data[..8] == b"\x89PNG\r\n\x1a\n" {
        out.push_str("\n--- PNG Chunks ---\n");
        let mut pos = 8usize;
        while pos + 12 <= data.len() {
            let chunk_len = u32::from_be_bytes([
                data[pos],
                data[pos + 1],
                data[pos + 2],
                data[pos + 3],
            ]) as usize;
            let ctype = String::from_utf8_lossy(&data[pos + 4..pos + 8]).to_string();
            let data_start = pos + 8;
            let data_end = data_start.saturating_add(chunk_len);
            if data_end + 4 > data.len() {
                out.push_str(&format!("Chunk {} truncated (len={})\n", ctype, chunk_len));
                break;
            }
            out.push_str(&format!("Chunk {} ({} bytes)\n", ctype, chunk_len));
            if matches!(ctype.as_str(), "tEXt" | "iTXt" | "zTXt") {
                let text = String::from_utf8_lossy(&data[data_start..data_end]).replace('\0', " => ");
                out.push_str(&format!("  Content: {}\n", text));
            }
            pos = data_end + 4;
            if ctype == "IEND" {
                if pos < data.len() {
                    let trailing = &data[pos..];
                    out.push_str(&format!(
                        "Trailing bytes after IEND ({} bytes): {}\n",
                        trailing.len(),
                        String::from_utf8_lossy(trailing)
                    ));
                }
                break;
            }
        }
    } else {
        // Generic printable ASCII strings preview
        out.push_str("\n--- Printable Strings ---\n");
        let mut cur = String::new();
        let mut count = 0;
        for &b in &data {
            if (0x20..=0x7e).contains(&b) {
                cur.push(b as char);
            } else {
                if cur.len() >= 6 {
                    out.push_str(&cur);
                    out.push('\n');
                    count += 1;
                    if count >= 40 {
                        break;
                    }
                }
                cur.clear();
            }
        }
        if cur.len() >= 6 && count < 40 {
            out.push_str(&cur);
            out.push('\n');
        }
    }

    out
}

#[no_mangle]
pub extern "C" fn invoke(ptr: i32, len: i32) -> i64 {
    let args_bytes = unsafe { slice::from_raw_parts(ptr as *const u8, len.max(0) as usize) };
    let args_str = String::from_utf8_lossy(args_bytes);

    let att_dir = Path::new("/attachments");
    let mut files: Vec<String> = Vec::new();
    if let Ok(entries) = fs::read_dir(att_dir) {
        for entry in entries.flatten() {
            if let Some(name) = entry.file_name().to_str() {
                files.push(name.to_string());
            }
        }
    }
    files.sort();

    if files.is_empty() {
        return pack_bytes(b"No files found in /attachments.".to_vec());
    }

    let requested = extract_json_string_field(&args_str, "filename")
        .filter(|s| !s.is_empty())
        .map(|s| s.trim_start_matches("/attachments/").trim_start_matches('/').to_string());

    let target = requested.unwrap_or_else(|| files[0].clone());
    let mut result = format!("Files in /attachments: {:?}\n\n", files);
    result.push_str(&inspect_file(&att_dir.join(&target)));

    pack_bytes(result.into_bytes())
}
