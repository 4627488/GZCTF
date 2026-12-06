# GZCTF Agent WASM Tool Starter Kit / Agent WASM 工具开发样例包

- **中文完整开发指南**: [README.zh-CN.md](./README.zh-CN.md)
- **Complete English Developer Guide**: [README.en.md](./README.en.md)

## Quick Preview / 目录结构

```text
gzctf-agent-tool-starter/
├── README.md                         # 本索引页 / Index
├── README.zh-CN.md                   # 中文完整开发文档
├── README.en.md                      # Complete English documentation
├── build.sh                          # 一键编译脚本 / One-click build script
├── examples/
│   ├── attachment_inspector/         # 示例 1: 只读 /attachments 附件分析工具 (PNG / Strings / Magic)
│   └── target_http_tcp/              # 示例 2: 通过宿主白名单 API 与动态靶机进行 HTTP / TCP 交互
└── prebuilt/
    └── attachment_inspector.wasm     # 可直接上传到比赛 Agent 面板体验的预编译 .wasm
```

## Quick Start / 快速开始

```bash
# 1. Install wasm32-wasip1 target / 安装编译目标
rustup target add wasm32-wasip1

# 2. Build all example tools / 编译全部示例工具
chmod +x build.sh
./build.sh

# 3. Upload the generated *.wasm in dist/ to the GZCTF Agent Configuration page.
#    将 dist/ 目录中生成的 .wasm 文件上传到比赛页面的「Agent 配置」即可使用。
```
