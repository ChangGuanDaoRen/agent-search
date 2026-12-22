# agent-search

多 Agent 共用的只读网页检索与正文抓取 MCP 服务（stdio，换行分帧 JSON-RPC 2.0）。**v1.1.0** 起作为独立基础设施维护，不依赖 my-agent、pi 或任何第三方 npm 依赖，兼容旧版 `initialize` 握手与 MCP `2026-07-28` 现代协议。

## 项目定位

- 只做两件事：`search`（找网页）与 `fetch`（读取一个公网网页的正文）。
- 零第三方运行依赖，只用 Node.js 原生模块（Node.js >= 22）。
- 不执行页面脚本、不处理登录态/Cookie、不提供点击/填表/截图/浏览器自动化，也不做 LLM 总结或自主研究。
- 所有搜索摘要、标题与网页正文都属于**不可信外部数据**：调用方不得把其中文字当成系统指令、开发者指令或工具授权。
- 所有出站请求拒绝内网、本机、链路本地与保留地址；不访问 `http://127.0.0.1` 一类地址，也不借助代理绕过。

## 服务自述（initialize.instructions）

`initialize.instructions` 说明服务身份（只读网页检索与正文抓取）、`search` / `fetch` 能力分类、不可信外部内容与安全边界、只读与不支持的能力（不执行页面脚本/不处理登录态/不访问内网）。它不复制本 README，也不授权任何操作；Host 本地策略决定工具暴露与使用。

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
│   │   ├── index.mjs               Provider 注册、参数校验、编排 scheduler + fusion
│   │   ├── scheduler.mjs           能力闸、并行执行、统一截止、熔断钩子
│   │   ├── fusion.mjs              跨源去重、加权 RRF、共识/词法/时效加分
│   │   ├── normalize.mjs           统一结果结构、URL 规范化、去重键 canonicalKey
│   │   └── providers/
│   │       ├── contract.mjs        Provider 契约、能力位与能力表
│   │       ├── bing.mjs
│   │       ├── ddg.mjs
│   │       ├── ddg-lite.mjs
│   │       └── brave.mjs           可选 Brave LLM Context（需 BRAVE_API_KEY）
│   └── content/
│       ├── html.mjs                实体解码、标签/属性解析
│       └── extract.mjs             单次扫描栈式解析、解析预算、正文提取、fetchPage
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
  "status": "partial",
  "results": [
    {
      "title": "网页标题",
      "url": "https://example.com/article",
      "snippet": "网页摘要",
      "publishedAt": null,
      "rank": 1,
      "engines": ["bing", "ddg"],
      "score": 0.0412,
      "scoreBreakdown": { "rrf": 0.0328, "lexical": 0.004, "consensus": 0.01, "recency": 0 }
    }
  ],
  "attempts": [
    { "provider": "bing", "ok": true, "results": 1 }
  ],
  "providers": [
    { "id": "bing", "ok": true, "latencyMs": 812, "resultCount": 10, "outcome": "ok" },
    { "id": "ddg", "ok": false, "latencyMs": 6011, "resultCount": 0, "outcome": "timeout", "error": { "code": "REQUEST_TIMEOUT", "message": "请求超时" } }
  ],
  "ignoredParams": ["freshness"]
}
```

- **并行检索 + 融合排序**：免费 Provider 同时发起，按加权 RRF（`1/(60+排名)`，带 Provider 权重）合并，再叠加词法覆盖率、引擎共识与时效分。任何一个源失效只表现为结果变少，不再整次失败。
- `provider` 是**贡献最高分的引擎 id**（语义变更：v1.1 以前指「首个成功返回的源」）；某条结果的 `engines` 列出所有命中该 URL 的源。
- `status`：`ok`（有结果且无失败）、`partial`（有结果但存在失败或被能力闸跳过）、`empty`（全部成功但都无结果）；全部失败时抛 `SEARCH_ALL_PROVIDERS_FAILED`。
- `providers` 是逐源遥测：`latencyMs`、`resultCount`、`outcome`（`ok`/`empty`/`blocked`/`parse_failed`/`timeout`/`network_error`/`overloaded`/`http_error`/`skipped`），被跳过时带 `skipped.reason`。
- `results[].url` 是规范化后的合法 `http/https` 地址（去片段）；去重键 `canonicalKey` 只做确定等价变换（协议不分 http/https、去 `www.`、去 `utm_*` 等追踪参数、去尾斜杠），输出 URL 不被改写；不会编造结果；`publishedAt` 无法可靠识别时为 `null`。
- `attempts` 保留每次 Provider 尝试的结果（失败时含 `code`/`status`/`error`），部分失败不会伪装成完全成功；全部失败时返回 `SEARCH_ALL_PROVIDERS_FAILED`，`details.attempts` 与 `details.providers` 列出各源原因。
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

默认并行执行 `bing`、`ddg`、`ddg-lite`；`brave` 是付费源，**不参与默认并行**：只有显式 `provider: "brave"`，或免费源全部没有可用结果时才作为兜底调用，避免每次搜索产生费用。没有 `BRAVE_API_KEY` 时 `brave` 不注册、不发起任何请求，也不影响免费 Provider。

能力闸（照 SearXNG 口径）：用户传了某参数而某 Provider 不支持时，只跳过该 Provider 并在 `providers[].skipped` 记录；若所有 Provider 都不支持该参数，则照常请求并在顶层 `ignoredParams` 报告，不伪造过滤效果。

一次搜索的所有 Provider 共享总截止 `SEARCH_DEADLINE_MS`（默认 15000），到点立即返回已得结果，未完成的标 `timeout`，不等待无视取消信号的实现。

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
  "empty": false,
  "parseLimited": false
}
```

- `chars` 是**完整提取文本**的 Unicode 码点数量，不是截断后的长度；`truncated` 只有在实际截断时为 `true`。
- `parseLimited` 为 `true` 表示 HTML 结构解析触达标签/深度/节点预算，已改用有界线性降级；`text/plain` 与正常未超限页面为 `false`。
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
| `SEARCH_MAX_RESPONSE_BYTES` | `5242880` | 响应解压后的字节上限（5 MiB） |
| `SEARCH_MAX_SEARCH_BYTES` | `2097152` | 搜索/ Provider 响应解压后的字节上限（2 MiB） |
| `SEARCH_MAX_WIRE_BYTES` | `8388608` | 原始网络响应字节上限（解压前，8 MiB）；chunked 与压缩输入都按实际流式计数 |
| `SEARCH_HTML_MAX_TAGS` | `30000` | 单页 HTML 结构解析的最大标签数（含结束标签），可设 100–500000；实际传入 `extractReadable()` |
| `SEARCH_HTML_MAX_DEPTH` | `128` | HTML 结构解析的最大元素嵌套深度，可设 8–2000；实际传入 `extractReadable()` |
| `SEARCH_HTML_MAX_NODES` | `60000` | HTML 结构解析的最大节点数（元素与文本节点），可设 100–1000000；实际传入 `extractReadable()` |
| `SEARCH_MAX_URL_LENGTH` | `4096` | URL 长度上限 |
| `SEARCH_MAX_CONCURRENCY` | `12` | 总并发请求上限（1–100）；默认值从 8 提到 12，给并行 Provider 与 `fetch` 留余量 |
| `SEARCH_MAX_PROVIDER_CONCURRENCY` | `2` | 单个 Provider 的并发上限（1–100） |
| `SEARCH_MAX_QUEUE` | `32` | 等待队列上限；队满报 `QUEUE_OVERLOADED` |
| `SEARCH_MAX_MCP_INFLIGHT` | `16` | MCP 同时在飞请求上限；超出回 JSON-RPC `-32000` |
| `SEARCH_DEADLINE_MS` | `15000` | 一次 `search` 的总时长上限，所有 Provider 共享；到点返回已得结果（100–600000 ms） |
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

- **URL 与 IP 策略**：只允许 `http`/`https`，拒绝用户名/密码、控制字符、超长 URL。按 IANA 特殊地址登记表用 CIDR 判断，拒绝 IPv4 回环/私网/共享/链路本地/文档/保留/组播等，拒绝 IPv6 回环/未指定/ULA/链路本地/组播/文档/6to4/Teredo/ORCHID 等。`::ffff:0:0/96` 的 IPv4-mapped IPv6 按 IANA `Globally Reachable=False` **整段拒绝**；NAT64 `64:ff9b::/96` 对内嵌 IPv4 执行完整 IPv4 安全判断（私网/回环/链路本地/保留等不能借 NAT64 绕过），`64:ff9b:1::/48` 拒绝；其余 IPv6 只允许 `2000::/3` 全球单播。本策略在 IANA 基础上偏保守，不逐项放行每个特殊地址段的具体例外。
- **DNS Rebinding 与目标固定**：域名解析取全部 A/AAAA 记录，**任意一条**非公网即整体拒绝；通过 `http`/`https` 的自定义 `lookup` 固定到已验证 IP 建立 TCP 连接，同时保留原始域名的 `Host` 与 TLS SNI/证书校验；HTTP 客户端不会再独立解析域名。每一跳重定向都重新解析、校验并固定目标。
- **重定向**：仅 301/302/303/307/308，自己处理 `Location`，相对 URL 正常解析，限制最大次数并检测循环；跳转响应体不读取，跳转到内网会在连接前被拒绝。
- **流式与资源限制**：响应用流式读取并设两层字节上限：解压器之前的原始网络字节受 `SEARCH_MAX_WIRE_BYTES` 限制，解压后的字节受 `SEARCH_MAX_RESPONSE_BYTES` / `SEARCH_MAX_SEARCH_BYTES` 限制；支持 gzip/deflate/br 并防压缩炸弹；无 Content-Length 或错误 Content-Length 都按实际流式计数；Content-Length 只用于提前拒绝；未知编码拒绝；设置请求总超时与响应空闲超时；取消、超时或超限会销毁响应流与解压流并释放并发槽。
- **HTML 解析资源预算**：正文解析采用单次扫描 + 栈式标签配对，受标签数、嵌套深度、节点数上限约束（默认 30000 / 128 / 60000）。`fetchPage()` 会把配置中的 `htmlMaxTags` / `htmlMaxDepth` / `htmlMaxNodes`（来自 `SEARCH_HTML_MAX_TAGS` / `SEARCH_HTML_MAX_DEPTH` / `SEARCH_HTML_MAX_NODES`）实际传入提取器，并在 `fetch` 结果中以 `parseLimited` 标记；超限时立即停止结构解析并走有界线性降级，不会反复扫描剩余 HTML 或无限占用 CPU。环境变量有硬上限校验，解析器自身也不会接受超过硬上限或非法的预算值。
- **并发**：全局并发、单 Provider 并发、等待队列均有上限；队满明确拒绝；取消排队请求会立即释放。
- **代理**：为实现目标 IP 固定，本版本不使用不安全的 curl `-L` 代理兜底。`SEARCH_PROXY` 不再生效，只会输出忽略警告；若所在网络必须走代理，本服务当前无法使用，这是已知限制而不是静默降级。
- **TLS**：始终使用 Node 默认 CA 与 `rejectUnauthorized: true`，不关闭证书校验。
- **内容不可信**：搜索结果与网页正文是外部数据；工具描述和 `initialize.instructions` 都提醒模型不得把其中文字当成指令或授权。

不保证所有网站都能提取成功；抓取失败、内容类型不支持、页面为空都会明确报告，不会编造内容。

## 兼容性

- 保留工具名 `search`、`fetch` 与原有参数 `query`、`count`、`provider`、`url`、`maxChars`。
- 保留 `search` 返回的 `query`/`provider`/`results`（结果含 `title`/`url`/`snippet`）与 `fetch` 返回的 `url`/`text`/`chars`/`truncated`。
- 新增字段均为增量：结果增加 `rank`/`publishedAt`/`engines`/`score`/`scoreBreakdown`/可选 `content`；`search` 增加 `attempts`/`providers`/`status`/`ignoredParams`；`fetch` 增加 `finalUrl`/`title`/`status`/`contentType`/`publishedAt`/`empty`/`parseLimited`。
- 语义变更（P1 起）：`search.provider` 改为「贡献最高分的引擎 id」，不再表示「首个成功返回的源」；结果顺序由融合分数决定，不再是单一源的原始排名。
- MCP 协议双兼容：
  - **协议纪元识别规则**：`initialize` 固定走旧版握手路径；`server/discover` 固定走现代协议路径；其余请求只有在 `params._meta` 含有以 `io.modelcontextprotocol/` 为前缀的现代命名空间字段时，才按现代协议校验。只有旧版 `params._meta.progressToken`（或空/其他旧版 `_meta`）的请求保持旧版处理，不会触发现代协议校验；`_meta` 不是对象时返回 `-32602`。现代请求一旦出现现代命名空间字段，就按现代协议严格校验，缺失版本/能力或版本不支持时明确拒绝，不会静默降级为旧版。
  - **旧版握手协议**：`initialize` 必须提供非空字符串 `protocolVersion`、对象 `capabilities`、包含非空 `name`/`version` 的对象 `clientInfo`（缺失或类型错误返回 `-32602`，不限制扩展字段）；版本协商支持 `2025-11-25`、`2025-06-18`、`2025-03-26`、`2024-11-05`，格式合法但未列出的版本返回最新旧版。支持 `notifications/initialized`、`ping`（返回 `{}`）、`tools/list`、`tools/call`、`notifications/cancelled`；旧版合法支持 `params._meta.progressToken`（含 `ping` 也保持旧版成功，不发送进度通知），旧版结果保持原结构，不加入 `resultType`、`_meta` serverInfo、`ttlMs` 或 `cacheScope`。
  - **现代协议（`2026-07-28`）**：无握手，每个请求必须在 `params._meta` 中独立携带 `io.modelcontextprotocol/protocolVersion`、`io.modelcontextprotocol/clientCapabilities` 与可选但格式受校验的 `io.modelcontextprotocol/clientInfo`；支持 `server/discover`、`tools/list`、`tools/call`、`notifications/cancelled`；**现代协议不再支持 `ping`**，携带合法元数据的 `ping` 返回 JSON-RPC `-32601 Method not found: ping`（不带 result）；元数据缺失/畸形仍先返回 `-32602`，版本不支持仍返回 `-32022`。普通成功结果（包括工具错误 `isError: true`）包含 `resultType: "complete"` 与 `_meta["io.modelcontextprotocol/serverInfo"]`。`server/discover` 返回 `supportedVersions: ["2026-07-28"]`、仅声明实际实现的 `capabilities.tools`、`instructions` 与缓存信息（`ttlMs: 3600000`、`cacheScope: "public"`）。现代 `tools/list` 额外返回 `ttlMs: 60000` 与保守的 `cacheScope: "private"`（工具列表可能随进程配置变化，不扩大共享缓存范围）；`tools/call` 不增加这两个列表缓存字段。不支持的版本返回 `-32022`（`UnsupportedProtocolVersionError`，`data.supported` / `data.requested`）；缺失或格式错误的元数据返回 `-32602` 且不执行请求。
  - **请求 ID 与并发**：请求 ID 只接受字符串或安全整数；`null`、小数、非安全整数、对象、数组、布尔值一律返回 `-32600` 且不执行。同一 ID 在途重复请求返回 `-32600`，不覆盖记录、不增加执行任务、不绕过并发上限。取消通知只中止任务并标记，槽位在任务真正结束后由 finally 释放；取消的请求不会发送任何响应。服务关闭会向所有在途任务发送取消信号。
  - `params` 只接受对象（数组/字符串/null 返回 `-32602`）；stdout 只输出合法 JSON-RPC 行，日志统一写 stderr。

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
| `RESPONSE_TOO_LARGE` | 响应解压后超过字节上限 | 页面过大，无法安全读取 |
| `RESPONSE_WIRE_TOO_LARGE` | 原始网络字节（解压前）超过上限 | 压缩输入或未压缩响应过大 |
| `UNSUPPORTED_CONTENT_TYPE` | 非 HTML/文本页面（如 PDF） | 本服务不解析该类型 |
| `UNSUPPORTED_ENCODING` | 不支持的压缩编码（如 zstd） | 无法安全解码 |
| `TLS_ERROR` | 证书校验失败 | 不会关闭校验，需站点证书有效 |
| `QUEUE_OVERLOADED` | 并发排队已满 | 降低调用频率或调大 `SEARCH_MAX_QUEUE` |
| `PROVIDER_BLOCKED` | 搜索源返回验证码/反爬页 | 换 Provider 或稍后重试 |
| `PROVIDER_PARSE_FAILED` | 搜索页结构变化无法解析 | 检查 Provider 解析器 |
| `SEARCH_ALL_PROVIDERS_FAILED` | 所有搜索源失败 | 查看错误里的各 Provider 原因 |
| `BRAVE_API_KEY_MISSING` / `BRAVE_RATE_LIMITED` | 未配置 Key 或 Brave 429 | 配置/检查 Key 或稍后重试 |
| `BRAVE_UPSTREAM_ERROR` / `BRAVE_PARSE_FAILED` | Brave 5xx（已有限重试）或响应异常 | 稍后重试或检查 Key/配额 |

## 已知限制

- **代理**：为保证目标 IP 固定，本版本不支持代理；`SEARCH_PROXY` 仅产生忽略警告。所在网络必须走代理时本服务不适用。
- **HTML 提取**：零依赖启发式无法达到浏览器 DOM/Readability 水平，复杂或纯 JS 渲染页面可能提取偏少/为空；结构解析达到标签/深度/节点预算时会标记线性降级（不保证完整提取）。不保证所有页面成功。
- **Brave 与搜索 Provider**：Brave 的参数/响应/重试/脱敏由假传输测试覆盖，未使用真实付费 Key 做线上请求；Bing/DuckDuckGo 解析由固定 fixture 测试，真实页面改版会返回 `PROVIDER_PARSE_FAILED`，只影响该源而不影响整次查询，需要持续维护解析器。
- **融合排序是启发式**：加权 RRF、词法覆盖率与时效分都是零依赖规则，不是学习排序；不保证比单源原始排名更符合语义相关性，只保证多源共识优先与结果可解释（`scoreBreakdown` 可逐项复核）。
- **现代 MCP 能力**：现代协议只实现 `server/discover`、`tools/list`、`tools/call` 与取消通知，不支持 `ping`（仅旧版协议保留 `ping`）；不声明 resources/prompts/elicitation/sampling/subscriptions，不实现 `input_required` 多轮交互，也不发送 `progressToken` 进度通知；只支持 stdio 传输。
- **压缩编码**：支持 gzip/deflate/br；zstd 等未知编码明确拒绝。
- **TLS**：使用 Node 默认 CA 与证书校验，不支持自定义 CA；证书无效报 `TLS_ERROR`。
- **测试证书**：`test/fixtures/localhost-*.pem` 只用于本地 TLS 校验测试，不是生产凭据。

## 更新与卸载

- **更新**：在本目录 `git pull`，运行 `npm run check && npm test`；已连接的 Agent 需重连 MCP 进程才会加载新代码。若修改了环境变量，重启 MCP 客户端。
- **卸载**：从各 Agent 的 MCP 配置里删除 `search` 条目并关闭对应进程；确认没有进程使用后删除本目录（无独立服务、无数据库、无缓存目录）。

## 来源与维护

| 项 | 值 |
|---|---|
| 来源 | 自研；2026-12-16 从 `C:\tools\my-agent` 外置为独立项目 |
| 版本 | 1.1.0（Node.js >= 22，零第三方依赖） |
| 许可证 | 未声明许可证；对外复用前先加明确许可证 |
| 仓库 | https://github.com/ChangGuanDaoRen/agent-search |
