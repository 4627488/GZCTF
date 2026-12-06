# GZCTF Agent Runner (Rust + Wasmtime)

Lightweight sandboxed autonomous Agent runner for GZCTF.

## Features
- **Tiny OpenAI-compatible Agent Loop**: Pre-configured for DeepSeek (`https://api.deepseek.com/v1`, `deepseek-flash` / `deepseek-v4-pro` with streaming `reasoning_content` pass-back + `tool_calls`).
- **2 Built-in Tools**:
  - `challenge_control`: Inspect challenge metadata/hints/attachments and start/stop/renew dynamic target containers.
  - `submit_flag`: Submit discovered flags directly to GZCTF for immediate verification.
- **Sandboxed User WASM Tools (`wasmtime`)**:
  - Memory limit: 64 MB per invocation
  - Fuel limit: 500M instructions per invocation, 20s wall-clock timeout
  - WASI Preview 1 read-only mount: challenge attachments mounted at `/attachments`
  - Controlled Host Functions (strictly whitelisted to the current challenge's dynamic container):
    - `env.host_http_request(ptr, len) -> i64`
    - `env.host_tcp_exchange(ptr, len) -> i64`

## WASM Tool ABI

Compile for `wasm32-wasip1`. Your module must export:
- `memory`: linear memory
- `alloc(len: i32) -> i32`: allocate `len` bytes in linear memory
- `describe() -> i64`: return packed `(ptr << 32) | len` pointing to UTF-8 JSON:
  ```json
  {
    "name": "http_probe",
    "description": "Send an HTTP request to the challenge container",
    "parameters": {
      "type": "object",
      "properties": {
        "method": { "type": "string" },
        "path": { "type": "string" },
        "body": { "type": "string" }
      },
      "required": ["path"]
    }
  }
  ```
- `invoke(args_ptr: i32, args_len: i32) -> i64`: receive JSON arguments and return packed `(ptr << 32) | len` UTF-8 output.

## Running Locally
```bash
RUNNER_BIND=0.0.0.0:8081 RUNNER_SECRET=gzctf-agent-runner-secret cargo run --release
```
