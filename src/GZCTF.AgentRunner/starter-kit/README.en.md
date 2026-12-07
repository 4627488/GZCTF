# GZCTF Agent Custom WASM Tool Developer Guide (English)

In GZCTF **Autonomous Agent Mode**, the platform automatically injects two built-in tools for every run:
- `challenge_control`: Read the challenge description, list attachments, and start / renew / stop the dynamic challenge container.
- `submit_flag`: Submit a candidate flag directly to the judge (a correct flag immediately records an AI solve).

To extend your Agent's capabilities (e.g., steganography/binary inspection, web exploitation, TCP/Pwn/Crypto interaction, automated decoding), teams can build and upload custom **WASI Preview 1 (`wasm32-wasip1`)** `.wasm` modules.

---

## 1. Sandbox Runtime & Security Limits

Each tool invocation runs inside an isolated Wasmtime sandbox with strict limits:

| Capability | Limit / Rule |
| :--- | :--- |
| Target Triple | `wasm32-wasip1` (Rust recommended; C/C++/TinyGo/Zig also work if they export the ABI) |
| Linear Memory | Max **64 MB** per invocation |
| Fuel Quota | `describe()`: 50,000,000 fuel; `invoke()`: 500,000,000 fuel |
| Wall-clock Timeout | ~**20 seconds** per call |
| Return Payload Limit | Max **32 KB** returned from `invoke()` (truncated if larger) |
| Filesystem Access | Current challenge attachments mounted **read-only** at `/attachments` (no writes, no host filesystem access) |
| Network Access | **No arbitrary sockets**; only whitelisted host functions that talk strictly to the **current challenge's running dynamic container** |

---

## 2. Required Exported ABI Functions

Your `.wasm` module must export linear memory (`memory`) and the following three `extern "C"` functions:

### 2.1 `alloc(len: i32) -> i32`
Allocates `len` bytes in WASM linear memory so the host can write JSON arguments or host-function responses into guest memory. Returns the starting pointer `ptr`.

### 2.2 `describe() -> i64`
Called immediately upon upload to validate the module and extract its OpenAI-compatible tool schema.

Return a packed 64-bit integer:
```text
packed_i64 = ((ptr as u64) << 32) | (len as u64)
```
pointing to a UTF-8 JSON object:
```json
{
  "name": "my_tool_name",
  "description": "Clear description telling the LLM when and how to use this tool",
  "parameters": {
    "type": "object",
    "properties": {
      "filename": {
        "type": "string",
        "description": "Attachment filename to inspect"
      }
    },
    "required": []
  }
}
```
> Note: `name` must match `[a-zA-Z0-9_-]+` and cannot collide with built-in tools (`challenge_control`, `submit_flag`).

### 2.3 `invoke(ptr: i32, len: i32) -> i64`
When the LLM calls your tool, the host allocates a buffer with `alloc(len)`, writes the UTF-8 JSON arguments to `[ptr .. ptr+len]`, and invokes `invoke(ptr, len)`.

Read the JSON arguments, run your logic, and return the output string (plain text or JSON) packed as `((out_ptr << 32) | out_len) as i64`.

---

## 3. Reading Challenge Attachments (`/attachments`)

When a challenge has attachments, the Runner downloads and mounts them **read-only** at `/attachments/`:
- Use standard WASI filesystem APIs (e.g., `std::fs::read_dir("/attachments")`, `std::fs::read("/attachments/file.png")`).
- Full working example: `examples/attachment_inspector/src/lib.rs`.

---

## 4. Whitelisted Target Network Host Functions (`env`)

For dynamic container challenges, the Agent first calls `challenge_control(action="start_container")`. Once running, your WASM tool can communicate with the target container via two host imports (the target IP/port is bound internally by the Runner; you never need to pass an IP or hostname):

```rust
#[link(wasm_import_module = "env")]
extern "C" {
    fn host_http_request(req_ptr: i32, req_len: i32) -> i64;
    fn host_tcp_exchange(req_ptr: i32, req_len: i32) -> i64;
    // Persistent multi-round TCP sessions (up to 4 handles per invoke, auto-closed on exit)
    fn host_tcp_open() -> i64;
    fn host_tcp_send_recv(req_ptr: i32, req_len: i32) -> i64;
    fn host_tcp_close(handle: i32) -> i32;
}
```

### 4.1 `env.host_http_request(req_ptr, req_len) -> i64`
Sends an HTTP request to the active challenge container (10s timeout, 64 KB response body cap).

**Request JSON**:
```json
{
  "method": "POST",
  "path": "/api/login?debug=1",
  "headers": {
    "Content-Type": "application/json",
    "Cookie": "session=abc"
  },
  "body": "{\"user\":\"admin\"}"
}
```
- `method`: Defaults to `"GET"`.
- `path`: Must be a relative path (e.g., `"/"`, `"/upload"`). Absolute URLs (`http://...`) are rejected.
- `headers`: Optional string map.
- `body`: Optional UTF-8 request body.

**Response JSON** (unpack returned `i64` into `(ptr, len)`):
```json
{
  "ok": true,
  "status": 200,
  "headers": { "content-type": "text/html" },
  "body": "<html>...</html>",
  "error": null
}
```

### 4.2 `env.host_tcp_exchange(req_ptr, req_len) -> i64`
Opens a raw TCP connection to the active challenge container, writes an optional payload, and reads the response (ideal for Pwn / Crypto / Misc services).

**Request JSON**:
```json
{
  "send_utf8": "hello\n",
  "send_hex": null,
  "read_timeout_ms": 2000,
  "max_bytes": 16384
}
```
- Provide `send_utf8` or `send_hex` (`send_hex` takes precedence; omit both to read the banner only).
- `read_timeout_ms`: Clamped to `100`..`10000` ms (default `2000`).
- `max_bytes`: Clamped to `64`..`65536` bytes (default `16384`).

**Response JSON**:
```json
{
  "ok": true,
  "recv_utf8": "Welcome to SharkCTF!\n",
  "recv_hex": "57656c636f6d6520...",
  "error": null
}
```

### 4.3 Persistent Interactive TCP Sessions: `host_tcp_open` / `host_tcp_send_recv` / `host_tcp_close`
For challenges requiring **multiple round-trips on the same TCP connection** (PoW, menu-driven Pwn, leak-then-exploit, interactive Crypto). Up to 4 concurrent handles per `invoke()`; any open handles are automatically closed when `invoke()` returns.

1. **`env.host_tcp_open() -> i64`**: Opens a persistent TCP connection to the active challenge container:
   ```json
   { "ok": true, "handle": 1, "error": null }
   ```
2. **`env.host_tcp_send_recv(req_ptr, req_len) -> i64`**: Sends/receives on an open `handle` **without closing the socket**:
   ```json
   {
     "handle": 1,
     "send_utf8": "1\n",
     "send_hex": null,
     "read_until": ">>> ",
     "read_timeout_ms": 2000,
     "max_bytes": 16384
   }
   ```
   - `read_until` (optional): Returns immediately as soon as the delimiter substring appears, avoiding unnecessary timeout waits.
   - Response: `{ "ok": true, "recv_utf8": "...", "recv_hex": "...", "eof": false, "error": null }`.
3. **`env.host_tcp_close(handle: i32) -> i32`**: Explicitly closes a handle (returns `1` if closed).

> Full working example: `examples/target_http_tcp/src/lib.rs`.

---

## 5. Build & Upload

1. Add the `wasm32-wasip1` Rust target:
   ```bash
   rustup target add wasm32-wasip1
   ```
2. Run the build script:
   ```bash
   chmod +x build.sh
   ./build.sh
   ```
   Compiled `.wasm` binaries will be placed in `dist/`.
3. Open your Game page → **Agent Config** → click **Upload WASM Tool** and select your `.wasm` file.
4. Tip: Mention your custom tool names and when to prefer them in your team's **System Prompt** for higher solve reliability.
