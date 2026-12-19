# ofm-proxy

**为 [Our Free Model (OFM)](https://github.com/Ebony-Vinyl/dsh-our-free-model) 打造的零依赖超轻量前置代理：零改动 OFM 源码，直接解锁 Claude Code / Codex CLI 原生 `WebSearch` 与全量模型可用性探测。**

![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-2f6f4f?style=flat-square)
![Zero Dependencies](https://img.shields.io/badge/dependencies-zero-4b6fff?style=flat-square)
![Memory ~31MB](https://img.shields.io/badge/memory-~31MB-1f6feb?style=flat-square)
![License MIT](https://img.shields.io/badge/license-MIT-263146?style=flat-square)

---

## 项目亮点

[dsh-our-free-model (OFM)](https://github.com/Ebony-Vinyl/dsh-our-free-model) 非常优秀，但在搭配 **Claude Code**、**Codex CLI** 等 AI Coding Agent 长期使用时有几个典型痛点：

| OFM 原生痛点 | `ofm-proxy` 的解决方案 |
| :--- | :--- |
| **原生 `WebSearch` 不可用**：OFM 只做模型推理转发，不接管服务端 `web_search` 工具 | 透明拦截 **Anthropic `/v1/messages`**、**OpenAI `/v1/chat/completions`** 与 **OpenAI `/v1/responses`** 三套协议的 `web_search` 调用，客户端零插件直接用原生搜索 |
| **商业搜索 Key 门槛高 / 单源质量差** | 默认**免 Key 并行聚合 `Bing + 百度 + Exa`** + RRF 融合与关键词相关性重排 + **Top 3 网页并发正文深读**；同时支持按需扩展 Tavily / Brave / SearXNG |
| **前端「探测可用性」只探 1 个模型** | 透明接管「探测可用性」按钮，并发实测清单中的全部模型，原生写入 OFM 状态库展示「实测可用 / 实测失败」与首字延迟（TTFT） |
| **模型太多不知谁快谁强、怎么分级用** | 内置零依赖自动化评测脚本（`npm run bench`）：实测 **TTFT / TPS / Agent 工具调用 / 沙箱单测编程 / 多步逻辑推理**，客观打分排序，直接指导按任务复杂度分配模型 |
| **控制台资源未压缩、远程打开慢** | 内置零依赖 HTTP **`Brotli / Gzip`** 透明压缩（自动跳过 SSE 流式推理零缓冲延迟）：实测前端核心资源 **`1.68 MB → 515 KB`（`-70%`）**、`/v1/models` JSON **`25 KB → 2 KB`（`-92%`）**，不依赖 Nginx 或 SSH `-C` |
| **套 LiteLLM 太重（400+ MB）/ 魔改 OFM 难升级** | 纯 Node.js 内置模块实现（**0 `node_modules`**，常驻仅 **~31 MB**），**不修改 OFM 一行源码**，OFM 随时无痛升级 |

---

## 工作原理

```mermaid
flowchart LR
    Agent["Claude Code / Codex CLI / 浏览器\nhttp://127.0.0.1:18900"]
    Proxy["ofm-proxy (127.0.0.1:18900)\n~31 MB · 零依赖"]
    Search["聚合搜索 + 正文深读\nBing + 百度 + Exa (+可选Key)"]
    OFM["OFM 原版上游 (127.0.0.1:18901)\n--no-lan · 零源码改动"]

    Agent -->|SSH -CN 隧道 / 本地回环| Proxy
    Proxy -->|仅 web_search 请求| Search
    Proxy -->|普通对话 / UI / 模型清单原样流式透传| OFM
    Search -->|结果回填 / 上游综合| OFM
```

---

## 目录结构

```text
ofm/
├── proxy/                # ofm-proxy 核心（零依赖纯 Node ESM）
│   ├── server.mjs        # 回环反向代理 + Anthropic WebSearch 拦截入口
│   ├── openai.mjs        # OpenAI Chat Completions & Responses 多轮搜索拦截
│   ├── search.mjs        # 多源聚合搜索（RRF 重排 + 并发深读正文 + SSRF 防护）
│   ├── probe.mjs         # 前端「探测可用性」全量并发探测编排器
│   └── bench.mjs         # 零依赖模型性能与能力自动化评测（TTFT/TPS/工具/代码/推理）
├── deploy/               # systemd --user 服务配置模板
├── .env.example          # 中文注释环境变量模板（复制为 .env 使用）
├── app/                  # (gitignored) OFM 原版源码（推荐 >= v3.0.3）
├── bun/                  # (gitignored) 可选独立 Bun 二进制
└── data/                 # (gitignored) OFM 独立数据目录（settings.json 等）
```

---

## 快速部署

> 环境要求：Node.js `>= 22.19` 或 `>= 24`（零 `npm install`）。

### Linux / 服务器部署（+ SSH 隧道）

**1. 拉取项目与 OFM 原版**

```bash
git clone https://github.com/minionszyw/ofm-proxy.git ~/ofm
cd ~/ofm
mkdir -p data && chmod 700 ~/ofm data
cp .env.example .env && chmod 600 .env

# 浅克隆最新稳定版 OFM（内置前端产物，无需 npm ci）
git clone --depth 1 --branch v3.0.3 https://github.com/Ebony-Vinyl/dsh-our-free-model.git app
```

**2. 启动服务（前台或 `systemd --user` 常驻）**

```bash
# 方式 A：快速前台体验
# 终端 1：启动 OFM 内部上游（仅监听 127.0.0.1:18901，禁 LAN）
node --env-file=.env app/packages/standalone/cli.mjs --port 18901 --data-dir ./data --no-lan
# 终端 2：启动前置拦截器（对外统一入口 127.0.0.1:18900）
NODE_USE_ENV_PROXY=1 node --env-file=.env proxy/server.mjs
```

```bash
# 方式 B：生产常驻（推荐 systemd --user）
mkdir -p ~/.config/systemd/user
cp deploy/ofm.service.example ~/.config/systemd/user/ofm.service
cp deploy/ofm-proxy.service.example ~/.config/systemd/user/ofm-proxy.service
# 将两个 service 中的 /usr/bin/node 替换为 `which node` 实际路径，然后启动：
systemctl --user daemon-reload
systemctl --user enable --now ofm.service ofm-proxy.service
```

验证健康状态：`curl --noproxy '*' http://127.0.0.1:18900/_proxy/health`

**3. 本地通过 SSH 隧道访问**

```bash
ssh -CN \
  -o ServerAliveInterval=30 \
  -o ServerAliveCountMax=3 \
  -o ExitOnForwardFailure=yes \
  -L 18900:127.0.0.1:18900 \
  <user>@<server>
```

- **OFM 控制台**：`http://127.0.0.1:18900/` ｜ **API Base URL**：`http://127.0.0.1:18900/v1`
- **查看密钥**（服务器上执行）：
  ```bash
  # managementKey（管理登录）/ forwardKey（API Key）
  python3 -c "import json; d=json.load(open('data/settings.json')); print('mgmt:', d['managementKey']); print('api:', d['forwardKey'])"
  ```

### Windows 本地部署（PowerShell）

本地直接运行无需 SSH 隧道：

```powershell
git clone https://github.com/minionszyw/ofm-proxy.git ofm
cd ofm
mkdir data
Copy-Item .env.example .env
git clone --depth 1 --branch v3.0.3 https://github.com/Ebony-Vinyl/dsh-our-free-model.git app

# 窗口 1：启动 OFM 内部上游（127.0.0.1:18901，禁 LAN）
node --env-file=.env app\packages\standalone\cli.mjs --port 18901 --data-dir .\data --no-lan

# 窗口 2：启动前置拦截器（127.0.0.1:18900）
$env:NODE_USE_ENV_PROXY = "1"
node --env-file=.env proxy\server.mjs
```

- 直接打开 `http://127.0.0.1:18900/` 访问控制台；查看密钥：
  ```powershell
  $s = Get-Content .\data\settings.json | ConvertFrom-Json
  $s.managementKey; $s.forwardKey
  ```

---

## 接入 AGENT

先确保 `127.0.0.1:18900` 可达（服务器部署需先建立 SSH 隧道，Windows 本地部署可直接访问），并将 `<forwardKey>` 替换为 `data/settings.json` 中的 `forwardKey`，`<model-id>` 替换为 `/v1/models` 中的可用模型 ID。

### Claude Code

编辑 `~/.claude/settings.json`（Windows：`C:\Users\<用户名>\.claude\settings.json`）：

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:18900",
    "ANTHROPIC_AUTH_TOKEN": "<forwardKey>",
    "ANTHROPIC_DEFAULT_MODEL": "<model-id>",
    "ANTHROPIC_DEFAULT_SONNET_MODEL": "<model-id>",
    "ANTHROPIC_DEFAULT_FABLE_MODEL": "<model-id>",
    "ANTHROPIC_DEFAULT_OPUS_MODEL": "<model-id>",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL": "<model-id>",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
    "DISABLE_AUTOUPDATER": "1"
  },
  "permissions": {},
  "disableClaudeAiConnectors": true,
  "skipWebFetchPreflight": true,
  "skipDangerousModePermissionPrompt": true,
  "theme": "dark",
  "editorMode": "vim"
}
```

> `ANTHROPIC_BASE_URL` 不带 `/v1`；`skipWebFetchPreflight` 跳过 `claude.ai` 域名预检；内置 `WebSearch` 自动由 `ofm-proxy` 接管。

### Codex CLI

编辑 `~/.codex/config.toml`（Windows：`C:\Users\<用户名>\.codex\config.toml`）：

```toml
model = "<model-id>"
model_provider = "ofm"
model_context_window = 100000
model_reasoning_effort = "high"
approval_policy = "never"
sandbox_mode = "danger-full-access"

[features]
respect_system_proxy = true

[model_providers.ofm]
name = "OFM"
base_url = "http://127.0.0.1:18900/v1"
wire_api = "responses"
requires_openai_auth = false
experimental_bearer_token = "<forwardKey>"

[tui]
screen_reader_detection_done = true
```

> `base_url` 带 `/v1`，走 OpenAI `responses` 协议；`approval_policy` 与 `sandbox_mode` 可按个人安全偏好调整；Codex 发起的 `web_search` 同样由 `ofm-proxy` 自动拦截聚合。

---

## 核心配置（`.env`）

完整中文说明见 [.env.example](.env.example)，修改后重启 `ofm-proxy.service` 生效：

- `WEBSEARCH_ENABLED=1`：WebSearch 拦截总开关（设为 `0` 变为纯透传）。
- `PROXY_COMPRESS=1`：内置 HTTP `Brotli / Gzip` 响应压缩开关（默认开启，自动跳过 SSE 流）。
- `WEBSEARCH_PROXY=http://127.0.0.1:7890`：仅作用于搜索出网的独立代理（自动绕过 `127.0.0.1`）。
- `WEBSEARCH_ENGINES=bing,baidu,exa`：默认聚合顺序；填入 `TAVILY_API_KEY` / `BRAVE_API_KEY` / `EXA_API_KEY` / `SEARXNG_URL` 后自动接入更高质搜索源。
- `WEBSEARCH_DEEP_FETCH=1`：并发深读 Top 3 网页正文（`WEBSEARCH_DEEP_FETCH_COUNT` 可调）。
- `PROBE_ALL_MODELS=1`：全量探测开关（支持 `PROBE_ALL_CONCURRENCY`、`PROBE_ALL_TIMEOUT_MS`、`PROBE_ALL_EXCLUDE_CHANNELS=combo`）。

---

## 部署优化项（迁移/复用参考）

1. **零依赖极简目录**：OFM 使用 `git clone --depth 1`（无需 `npm ci`）；Bun 可单文件解压至 `bun/bin/bun` 并通过 `OUR_FREE_MODEL_BUN` 注入，不污染 `~/.bashrc`。
2. **传输压缩与隧道保活**：`ofm-proxy` 已原生提供 HTTP `Brotli / Gzip` 压缩（省去 Nginx/Caddy，适用于普通 SSH / Tailscale / FRP 等任意转发方式）；SSH 隧道建议配 `ServerAliveInterval=30` + `ServerAliveCountMax=3` + `ExitOnForwardFailure=yes` 防僵死。
3. **最小权限安全隔离**：仅监听 `127.0.0.1` + `--no-lan`；目录 `700`、`.env` `600`；systemd 启用 `NoNewPrivileges=true` 与 `UMask=0077`。
4. **常驻稳定**：开启 `loginctl enable-linger <user>` 保证注销不掉线；配置 `TimeoutStopSec=15/10`、`SyslogIdentifier` 与 `NODE_USE_ENV_PROXY=1`。

## 常用运维

```bash
systemctl --user status ofm.service ofm-proxy.service     # 查看状态
systemctl --user restart ofm.service ofm-proxy.service    # 重启（修改 .env 后生效）
journalctl --user -u ofm-proxy.service -f                 # 查看搜索与全量探测日志

# 对当前可用模型跑自动化性能与能力评测排名（自动对 trae 限单并发防 4011）
npm run bench
# 按渠道或指定模型评测并导出 JSON 报告
npm run bench -- --channels=anonymous,trae --out=bench.json
npm run bench -- --models=deepseek-v4.1-flash-free,mimo-v2.6-flash-free
```

## License

MIT
