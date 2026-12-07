# GZCTF Agent 自定义 WASM 工具开发指南（中文）

在 GZCTF 的 **Agent 自主做题模式** 中，平台默认为 Agent 内置了两个基础工具：
- `challenge_control`：获取当前题目描述、附件列表，以及启动/续期/销毁当前题目的动态靶机容器。
- `submit_flag`：直接向裁判系统提交 Flag（提交成功会自动记录 AI 解出）。

为了赋予 Agent 更强的自动化解题能力（如附件逆向/隐写分析、Web 漏洞探测、Pwn/Crypto 协议交互、密码学计算等），参赛队伍可以编写并上传符合 **WASI Preview 1 (`wasm32-wasip1`)** 协议的 `.wasm` 工具模块。

---

## 1. 沙箱运行时与安全边界

每个 WASM 工具在独立的 Wasmtime 沙箱实例中运行，具有以下硬性隔离与配额：

| 项目 | 限制说明 |
| :--- | :--- |
| 编译目标 | `wasm32-wasip1`（推荐 Rust，也支持 C/C++/TinyGo/Zig 等可导出标准 ABI 的语言） |
| 内存上限 | 单次调用最高 **64 MB** 线性内存 |
| 计算配额 (Fuel) | `describe()` 最多 50,000,000 fuel；`invoke()` 最多 500,000,000 fuel |
| 单次调用超时 | 约 **20 秒**（防止死循环） |
| 输出长度上限 | `invoke()` 返回结果最大 **32 KB**（超出会被截断） |
| 文件系统权限 | 仅挂载当前题目的附件目录至只读路径 `/attachments`（不可写、不可访问宿主机其他路径） |
| 网络访问权限 | **默认无公网/内网 Socket 权限**；仅可通过宿主函数访问**当前题目已启动的动态靶机容器**，或**题目管理员显式放行的外部 HTTP/HTTPS 域名（`allowed_origins`）**（由 Runner 白名单强制绑定且禁止重定向逃逸） |

---

## 2. 必须导出的 ABI 函数

你的 `.wasm` 模块必须导出标准线性内存 `memory` 以及以下三个 C ABI 函数：

### 2.1 `alloc(len: i32) -> i32`
供宿主机在 WASM 线性内存中分配 `len` 字节缓冲区，用于向模块写入调用参数或宿主函数返回结果。返回值是分配到的内存起始偏移指针 `ptr`。

### 2.2 `describe() -> i64`
上传 `.wasm` 时，平台会立即在沙箱中调用 `describe()` 来校验模块合法性并提取工具元信息（供 LLM Function Calling 使用）。

返回值是一个打包后的 64 位整数：
```text
packed_i64 = ((ptr as u64) << 32) | (len as u64)
```
该指针指向一段 UTF-8 JSON，格式如下：
```json
{
  "name": "my_tool_name",
  "description": "清晰描述工具用途，帮助大模型决定何时调用它",
  "parameters": {
    "type": "object",
    "properties": {
      "filename": {
        "type": "string",
        "description": "要分析的附件文件名"
      }
    },
    "required": []
  }
}
```
> 注意：`name` 仅允许字母、数字、下划线或连字符，且不能与内置工具 `challenge_control`、`submit_flag` 重名。

### 2.3 `invoke(ptr: i32, len: i32) -> i64`
当 LLM 决定调用你的工具时，宿主机先调用 `alloc(len)` 将 LLM 生成的 JSON 参数写入内存 `[ptr .. ptr+len]`，再调用 `invoke(ptr, len)`。

你需要读取该 UTF-8 JSON 参数、执行工具逻辑，并将结果字符串（纯文本或 JSON 均可）按同样方式打包为 `((out_ptr << 32) | out_len) as i64` 返回。

---

## 3. 读取题目附件（`/attachments`）

如果当前题目包含附件，Runner 会自动将其下载并**只读挂载**到 WASI 虚拟路径 `/attachments/` 下：
- 可使用标准文件 API（如 Rust 的 `std::fs::read_dir("/attachments")`、`std::fs::read("/attachments/chal.png")`）直接读取。
- 示例实现见：`examples/attachment_inspector/src/lib.rs`。

---

## 4. 受控靶机网络宿主函数（`env` 模块）

如果当前题目是动态容器题，Agent 可以先调用内置工具 `challenge_control(action="start_container")` 启动靶机。靶机就绪后，你的 WASM 工具可通过导入以下两个宿主函数直接与靶机通信（无需知道靶机真实 IP/端口，Runner 自动将请求路由至沙箱隔离靶机）：

```rust
#[link(wasm_import_module = "env")]
extern "C" {
    fn host_http_request(req_ptr: i32, req_len: i32) -> i64;
    fn host_tcp_exchange(req_ptr: i32, req_len: i32) -> i64;
    // 多轮交互式 TCP 长连接会话（最多同时 4 个句柄，invoke 结束自动回收）
    fn host_tcp_open() -> i64;
    fn host_tcp_send_recv(req_ptr: i32, req_len: i32) -> i64;
    fn host_tcp_close(handle: i32) -> i32;
}
```

### 4.1 `env.host_http_request(req_ptr, req_len) -> i64`
向当前题目动态容器或题目放行的外部域名（`allowed_origins`）发起 HTTP/HTTPS 请求（单次超时 10s，响应体最大 64 KB，不自动跟随 30x 重定向）。

**请求 JSON**：
```json
{
  "method": "POST",
  "url": "https://kube-maze.cafebabe.top/api/v1/namespaces/alpha/configmaps/log-t01-0",
  "path": "/api/login?debug=1",
  "headers": {
    "Content-Type": "application/json",
    "Authorization": "Bearer <token>"
  },
  "body": "{\"user\":\"admin\"}"
}
```
- `method`：默认 `"GET"`。
- `url`：可选，完整的 `http://` 或 `https://` URL，须命中当前题目 `challenge_control(action="get_info")` 返回的 `allowed_origins` 白名单。
- `path`：相对路径（如 `"/"`、`"/api/v1/..."`）。当题目有运行中的动态容器时路由至容器；无容器且题目仅放行单个外部域名时，自动拼接到该放行域名。
- `headers`：可选键值对。
- `body`：可选字符串请求体。

**响应 JSON**（返回值解包 `(ptr, len)` 后读取）：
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
与当前题目动态容器建立一次 TCP 连接，发送载荷并读取响应（适用于 Pwn / Crypto / Misc 交互题）。

**请求 JSON**：
```json
{
  "send_utf8": "hello\n",
  "send_hex": null,
  "read_timeout_ms": 2000,
  "max_bytes": 16384
}
```
- `send_utf8` 与 `send_hex` 二选一（若同时提供，`send_hex` 优先；均不提供则仅读取 banner）。
- `read_timeout_ms`：读取超时（范围 `100` ~ `10000` ms，默认 `2000`）。
- `max_bytes`：最大读取字节数（范围 `64` ~ `65536`，默认 `16384`）。

**响应 JSON**：
```json
{
  "ok": true,
  "recv_utf8": "Welcome to SharkCTF!\n",
  "recv_hex": "57656c636f6d6520...",
  "error": null
}
```

### 4.3 多轮交互式 TCP 长连接：`host_tcp_open` / `host_tcp_send_recv` / `host_tcp_close`
适用于需要在**同一条 TCP 连接上反复收发**的题目（如 PoW 校验、菜单 Pwn、泄露地址后再发送 Payload、多轮交互式 Crypto）。单次 `invoke` 最多同时打开 4 条连接，工具返回后所有未关闭句柄会自动释放。

1. **`env.host_tcp_open() -> i64`**：建立到当前靶机的持久 TCP 连接，返回：
   ```json
   { "ok": true, "handle": 1, "error": null }
   ```
2. **`env.host_tcp_send_recv(req_ptr, req_len) -> i64`**：在指定 `handle` 上继续发送并接收，**保持连接不断开**：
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
   - `read_until`（可选）：一旦收到包含该子串的数据立刻返回，无需等待 `read_timeout_ms` 超时。
   - 返回：`{ "ok": true, "recv_utf8": "...", "recv_hex": "...", "eof": false, "error": null }`。
3. **`env.host_tcp_close(handle: i32) -> i32`**：主动关闭连接句柄（返回 `1` 表示关闭成功）。

> 完整调用示例见：`examples/target_http_tcp/src/lib.rs`。

---

## 5. 编译与上传步骤

1. 安装 Rust 工具链与 `wasm32-wasip1` 目标：
   ```bash
   rustup target add wasm32-wasip1
   ```
2. 运行一键编译脚本：
   ```bash
   chmod +x build.sh
   ./build.sh
   ```
   编译产物会输出到 `dist/` 目录（例如 `dist/attachment_inspector.wasm`、`dist/target_http_tcp.wasm`）。
3. 进入比赛页面 → **Agent 配置** → 点击 **上传 WASM 工具**，选择 `.wasm` 文件即可自动校验并注册。
4. 建议在队伍 **全局 System Prompt** 中简要提示 Agent 何时优先使用你上传的自定义工具，以获得更稳定的解题表现。
