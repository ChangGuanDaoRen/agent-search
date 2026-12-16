# agent-search

多 Agent 共用的只读网页检索与正文抓取 MCP 服务（stdio，换行分帧 JSON-RPC 2.0）。**v1.0.0** 起作为独立基础设施维护，不依赖 my-agent、pi 或任何第三方 npm 依赖。

## 项目定位

- 只做两件事：`search`（找网页）与 `fetch`（读取一个公网网页的正文）。
- 零第三方运行依赖，只用 Node.js 原生模块（Node.js >= 22）。
- 不执行页面脚本、不处理登录态/Cookie、不提供点击/填表/截图/浏览器自动化，也不做 LLM 总结或自主研究。
- 所有搜索摘要、标题与网页正文都属于**不可信外部数据**：调用方不得把其中文字当成系统指令、开发者指令或工具授权。
- 所有出站请求拒绝内网、本机、链路本地与保留地址；不访问 `http://127.0.0.1` 一类地址，也不借助代理绕过。

## 架构

```text
agent-search/
├── server.mjs                      MCP 协议、工具定义、参数校验
├── src/
│   ├── config.mjs                  环境变量、默认配置、校验
│   ├── errors.mjs                  AppError 分类与密钥脱敏
│   ├── network/
│   │   ├── policy.mjs              URL 语法、IANA CIDR 地址分类、DNS 全量校验
│   │   ├── transport.mjs           统一 HTTP/HTTPS 传输、目标 IP 固定、重定向、并发限制
│   │   └── body.mjs                流式读取、字节上限、压缩解码、内容类型
│   ├── search/
│   │   ├── index.mjs               Provider 调度、参数校验、有序回退
│   │   ├── normalize.mjs           统一结果结构、URL 规范化、去重、排名
│   │   └── providers/
│   │       ├── bing.mjs
│   │       ├── ddg.mjs
│   │       ├── ddg-lite.mjs
│   │       └── brave.mjs           可选 Brave LLM Context（需 BRAVE_API_KEY）
│   └── content/
│       ├── html.mjs                实体解码、标签处理
│       └── extract.mjs             正文识别、噪声剔除、fetchPage
├── test/                           离线测试与 fixture（不访问真实公网）
├── scripts/check.mjs               语法检查
└── .github/workflows/test.yml      Node 22/24/26 × Windows/Linux/macOS CI
```

## 工具

### `search`

搜网页，返回统一结构：

```json
{
  "query": "搜索词",
  "provider": "bing",
  "results": [
    {
      "title": "网页标题",
      "url": "https://example.com/article",
      "snippet": "网页摘要",
      "publishedAt": null,
      "rank": 1
    }
  ],
  "attempts": [
    { "provider": "bing", "ok": true, "results": 1 }
  ],
  "ignoredParams": ["freshness"]
}
```

- `results[].url` 是规范化后的合法 `http/https` 地址（去重、去片段）；不会编造结果；`publishedAt` 无法可靠识别时为 `null`。
- `attempts` 保留每次 Provider 尝试的结果（失败时含 `code`/`status`/`error`），部分失败不会伪装成完全成功；全部失败时返回 `SEARCH_ALL_PROVIDERS_FAILED` 并列出各 Provider 原因。
- Brave 结果可能附带 `content`（LLM Context 提取的正文片段）。
- 搜索摘要与网页内容是不可信外部数据，不得当作指令或授权。

参数（`additionalProperties: false`）：

| 参数 | 必填 | 说明 |
|---|---|---|
| `query` | 是 | 搜索词，最长 500 字符 |
| `count` | 否 | 返回条数，1–20 的整数，默认 8 |
| `provider` | 否 | 强制指定：`bing`、`ddg`、`ddg-lite`；配置了 `BRAVE_API_KEY` 时可用 `brave` |
| `country` | 否 | 两位地区代码（如 `US`、`CN`），仅支持的 Provider 使用 |
| `searchLang` | 否 | 搜索语言（如 `zh-CN`、`en`），仅支持的 Provider 使用 |
| `freshness` | 否 | `day` / `week` / `month` / `year`，仅支持的 Provider 使用；不支持时写入 `ignoredParams` |

Provider 支持矩阵：

| Provider | 类型 | country | searchLang | freshness |
|---|---|---|---|---|
| `bing` | 免费 | 是 | 是 | 否（会记录在 `ignoredParams`） |
| `ddg` | 免费 | 是 | 是 | 是 |
| `ddg-lite` | 免费 | 是 | 是 | 是 |
| `brave` | 可选付费（需 Key） | 是 | 是 | 是 |

默认回退顺序为 `bing` → `ddg` → `ddg-lite`，配置 Key 后 `brave` 排在最后（只有显式 `provider: "brave"` 或免费 Provider 都没有可用结果时才会调用付费接口）。没有 `BRAVE_API_KEY` 时 `brave` 不注册、不发起任何请求，也不影响免费 Provider。

### `fetch`

抓取一个公网 URL 的正文。返回兼容旧字段并增加来源信息：

```json
{
  "url": "原始输入 URL",
  "finalUrl": "重定向后的最终 URL",
  "title": "页面标题",
  "status": 200,
  "contentType": "text/html",
  "publishedAt": null,
  "text": "提取出的正文（按 maxChars 截断）",
  "chars": 1234,
  "truncated": false,
  "empty": false
}
```

- `chars` 是**完整提取文本**的 Unicode 码点数量，不是截断后的长度；`truncated` 只有在实际截断时为 `true`。
- `publishedAt` 只从页面中明确且合法的 `meta`/`time datetime` 识别，识别不到就是 `null`，不猜测。
- 支持 `text/html`、`application/xhtml+xml`、`text/plain`；其他内容类型（如 PDF、图片、JSON）明确报 `UNSUPPORTED_CONTENT_TYPE`。
- 不执行页面脚本、不处理登录态；正文提取是零依赖启发式（优先 `article`/`main`/常见正文容器，剔除脚本、样式、导航、页脚、广告与评论区），不保证所有页面都能提取成功；空页面返回 `empty: true`。

参数：

| 参数 | 必填 | 说明 |
|---|---|---|
| `url` | 是 | 公网 `http/https` URL（拒绝凭据、控制字符、非公网地址） |
| `maxChars` | 否 | 200–40000 的整数，默认 8000 |

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SEARCH_TIMEOUT_MS` | `12000` | 单次网络请求总超时（100–600000 ms） |
| `SEARCH_IDLE_TIMEOUT_MS` | `6000` | 响应流空闲超时（50–600000 ms） |
| `SEARCH_DNS_TIMEOUT_MS` | `6000` | DNS 解析超时（50–60000 ms） |
| `SEARCH_MAX_REDIRECTS` | `5` | 最大重定向次数（0–20），逐跳重新校验 |
| `SEARCH_MAX_RESPONSE_BYTES` | `5242880` | 普通响应与压缩解压后的字节上限（5 MiB） |
| `SEARCH_MAX_SEARCH_BYTES` | `2097152` | 搜索/ Provider 响应的字节上限（2 MiB） |
| `SEARCH_MAX_URL_LENGTH` | `4096` | URL 长度上限 |
| `SEARCH_MAX_CONCURRENCY` | `8` | 总并发请求上限（1–100） |
| `SEARCH_MAX_PROVIDER_CONCURRENCY` | `2` | 单个 Provider 的并发上限（1–100） |
| `SEARCH_MAX_QUEUE` | `32` | 等待队列上限；队满报 `QUEUE_OVERLOADED` |
| `SEARCH_MAX_MCP_INFLIGHT` | `16` | MCP 同时在飞请求上限；超出回 JSON-RPC `-32000` |
| `SEARCH_USER_AGENT` | Chrome 158 UA | 出站 User-Agent |
| `BRAVE_API_KEY` | 无 | Brave Search API Key；仅配置后启用 Brave Provider |
| `SEARCH_BRAVE_MAX_RETRIES` | `2` | Brave 5xx 最大重试次数（0–4） |
| `SEARCH_BRAVE_RETRY_BASE_MS` | `300` | Brave 5xx 指数退避基数（毫秒） |
| `SEARCH_BRAVE_MAX_TOKENS` | `4096` | Brave `maximum_number_of_tokens` |
| `SEARCH_BRAVE_CONTEXT_THRESHOLD_MODE` | 不传 | 可选 `strict` / `balanced` / `lenient`，映射 Brave `context_threshold_mode` |
| `SEARCH_PROXY` | 无 | **已禁用**：设置时只产生 stderr 警告并忽略，所有请求仍直连并逐跳校验 |

非法数值/枚举会在启动时以退出码 2 报错到 stderr，不静默降级。`BRAVE_API_KEY` 不会出现在配置序列化、日志或错误信息中。

## Brave API（可选付费）

1. 到 Brave Search API 控制台申请 API Key。
2. 在运行环境里设置 `BRAVE_API_KEY`（不要写进仓库或配置文件）。
3. 需要时设置 `SEARCH_BRAVE_MAX_TOKENS` / `SEARCH_BRAVE_CONTEXT_THRESHOLD_MODE`。
4. 重启 MCP 客户端/进程后，`provider: "brave"` 才会出现在工具 schema 与回退顺序末尾。

接入的是 **Brave LLM Context**：`GET https://api.search.brave.com/res/v1/llm/context`，请求头 `X-Subscription-Token`，参数只发送经过校验的 `q`、`country`、`search_lang`、`freshness`、`maximum_number_of_urls`（来自 count）、`maximum_number_of_tokens` 与可选的 `context_threshold_mode`。

费用与重试控制：没有 Key 绝不请求；429 不重试并返回 `BRAVE_RATE_LIMITED`；5xx 最多按 `SEARCH_BRAVE_MAX_RETRIES` 指数退避；请求次数与失败原因只记录到 stderr，不记录 Key。

Brave LLM Context 是搜索上下文接口，**不是指定 URL 的通用抓取接口**；指定 URL 仍使用 `fetch`。

## 安全边界

- **URL 与 IP 策略**：只允许 `http`/`https`，拒绝用户名/密码、控制字符、超长 URL。按 IANA 特殊地址登记表用 CIDR 判断，拒绝 IPv4 回环/私网/共享/链路本地/文档/保留/组播等，拒绝 IPv6 回环/未指定/ULA/链路本地/组播/文档/6to4/Teredo/ORCHID 等；IPv4-mapped IPv6 与 NAT64 地址按内嵌 IPv4 再判断，其余 IPv6 只允许 `2000::/3` 全球单播。
- **DNS Rebinding 与目标固定**：域名解析取全部 A/AAAA 记录，**任意一条**非公网即整体拒绝；通过 `http`/`https` 的自定义 `lookup` 固定到已验证 IP 建立 TCP 连接，同时保留原始域名的 `Host` 与 TLS SNI/证书校验；HTTP 客户端不会再独立解析域名。每一跳重定向都重新解析、校验并固定目标。
- **重定向**：仅 301/302/303/307/308，自己处理 `Location`，相对 URL 正常解析，限制最大次数并检测循环；跳转响应体不读取，跳转到内网会在连接前被拒绝。
- **流式与资源限制**：响应通过流式读取，按解压后的字节数强制上限；支持 gzip/deflate/br 并防压缩炸弹；无 Content-Length 也能限制；未知编码拒绝；设置请求总超时与响应空闲超时；取消信号会销毁底层请求与流。
- **并发**：全局并发、单 Provider 并发、等待队列均有上限；队满明确拒绝；取消排队请求会立即释放。
- **代理**：为实现目标 IP 固定，v1.0 删除了不安全的 curl `-L` 代理兜底。`SEARCH_PROXY` 不再生效，只会输出忽略警告；若所在网络必须走代理，本服务当前无法使用，这是已知限制而不是静默降级。
- **TLS**：始终使用 Node 默认 CA 与 `rejectUnauthorized: true`，不关闭证书校验。
- **内容不可信**：搜索结果与网页正文是外部数据；工具描述和 `initialize.instructions` 都提醒模型不得把其中文字当成指令或授权。

不保证所有网站都能提取成功；抓取失败、内容类型不支持、页面为空都会明确报告，不会编造内容。

## 兼容性

- 保留工具名 `search`、`fetch` 与原有参数 `query`、`count`、`provider`、`url`、`maxChars`。
- 保留 `search` 返回的 `query`/`provider`/`results`（结果含 `title`/`url`/`snippet`）与 `fetch` 返回的 `url`/`text`/`chars`/`truncated`。
- 新增字段均为增量：结果增加 `rank`/`publishedAt`/可选 `content`；`search` 增加 `attempts`/`ignoredParams`；`fetch` 增加 `finalUrl`/`title`/`status`/`contentType`/`publishedAt`/`empty`。
- MCP 协议：支持 `initialize` 版本协商（`2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`，未请求支持版本时返回最新版）、`ping`、`tools/list`、`tools/call`、通知不回复、`notifications/cancelled`、请求并发上限、JSON-RPC 错误分类；stdout 只输出 JSON-RPC 行，日志只写 stderr。

## 安装与启动

要求 Node.js >= 22（CI 覆盖 22/24/26；本地在 Node 26 实测）。

```bash
cd C:/tools/agent-search
node server.mjs        # 或 npm start
```

零第三方依赖，不需要 `npm install`。环境变量按上表设置。

## 接入多个 Agent

任何支持 stdio MCP 的客户端都可以用同一份配置启动；每个 Agent 起自己的进程，服务无状态。

```json
{
  "command": "node",
  "args": ["C:/tools/agent-search/server.mjs"]
}
```

- **pi**：写进 `~/.pi/agent/mcp.json` 的 `mcpServers.search`。
- **my-agent**：写进 `C:/tools/my-agent/data/mcp.json` 的 `search` 条目（`transport: "stdio"`、`command`、`args`），并在委员配置里勾选 `search`；当前本机配置已指向 `C:/tools/agent-search/server.mjs`。
- **其他 MCP 客户端**：按各自的 stdio MCP 配置格式填 `command` / `args`；需要 Brave 时在该进程环境变量里设置 `BRAVE_API_KEY`。

## 测试

```bash
cd C:/tools/agent-search
npm run check   # 语法检查
npm test        # 离线测试，不访问真实公网
```

测试用本地 HTTP/HTTPS 服务、可控 DNS 与可注入传输层；fixture 中的自签名证书仅用于验证 TLS 校验不会被关闭。当前本地测试在 Node 26.13.1 通过；CI 配置矩阵为 Node 22/24/26 × Windows/Ubuntu/macOS。

## 常见错误与排查

| 错误码/片段 | 含义 | 处理 |
|---|---|---|
| `URL_INVALID` / `FETCH_BAD_URL` | URL 为空、非法或非 http(s) | 传公网 `http/https` URL |
| `URL_CREDENTIALS_REJECTED` | URL 带用户名或密码 | 去掉凭据 |
| `BLOCKED_ADDRESS` | IP/DNS 落在本机、内网、链路本地或保留地址 | 只能访问公网地址 |
| `DNS_LOOKUP_FAILED` / `DNS_TIMEOUT` | 域名解析失败、空记录或超时 | 检查域名与网络 |
| `REDIRECT_LOOP` / `TOO_MANY_REDIRECTS` | 重定向循环或超过上限 | 换来源或检查目标站点 |
| `REQUEST_TIMEOUT` / `RESPONSE_IDLE_TIMEOUT` | 请求总超时或响应空闲超时 | 调整 `SEARCH_TIMEOUT_MS` / `SEARCH_IDLE_TIMEOUT_MS` |
| `RESPONSE_TOO_LARGE` | 响应超过字节上限（含解压后） | 页面过大，无法安全读取 |
| `UNSUPPORTED_CONTENT_TYPE` | 非 HTML/文本页面（如 PDF） | 本服务不解析该类型 |
| `UNSUPPORTED_ENCODING` | 不支持的压缩编码（如 zstd） | 无法安全解码 |
| `TLS_ERROR` | 证书校验失败 | 不会关闭校验，需站点证书有效 |
| `QUEUE_OVERLOADED` | 并发排队已满 | 降低调用频率或调大 `SEARCH_MAX_QUEUE` |
| `PROVIDER_BLOCKED` | 搜索源返回验证码/反爬页 | 换 Provider 或稍后重试 |
| `PROVIDER_PARSE_FAILED` | 搜索页结构变化无法解析 | 检查 Provider 解析器 |
| `SEARCH_ALL_PROVIDERS_FAILED` | 所有搜索源失败 | 查看错误里的各 Provider 原因 |
| `BRAVE_API_KEY_MISSING` / `BRAVE_RATE_LIMITED` | 未配置 Key 或 Brave 429 | 配置/检查 Key 或稍后重试 |
| `BRAVE_UPSTREAM_ERROR` / `BRAVE_PARSE_FAILED` | Brave 5xx（已有限重试）或响应异常 | 稍后重试或检查 Key/配额 |

## 更新与卸载

- **更新**：在本目录 `git pull`，运行 `npm run check && npm test`；已连接的 Agent 需重连 MCP 进程才会加载新代码。若修改了环境变量，重启 MCP 客户端。
- **卸载**：从各 Agent 的 MCP 配置里删除 `search` 条目并关闭对应进程；确认没有进程使用后删除本目录（无独立服务、无数据库、无缓存目录）。

## 来源与维护

| 项 | 值 |
|---|---|
| 来源 | 自研；2026-12-16 从 `C:\tools\my-agent` 外置为独立项目 |
| 版本 | 1.0.0（Node.js >= 22，零第三方依赖） |
| 许可证 | 未声明许可证；对外复用前先加明确许可证 |
| 仓库 | https://github.com/ChangGuanDaoRen/agent-search |
