# agent-search

多 agent 共用的只读网页检索与正文抓取 MCP 服务（stdio，换行分帧 JSON-RPC 2.0）。

## 来源与维护

| 项 | 值 |
|---|---|
| 来源 | 自研；从 `C:\tools\my-agent\mcp\search.mjs` 外置独立项目 |
| 版本 | 0.1.0（Node.js >= 18，零第三方依赖） |
| 许可证 | 未声明许可证；对外复用前先加明确许可证 |
| 更新 | 改完 `server.mjs` 或测试后在本目录跑 `npm test`；已连接的 agent 需重连 MCP |
| 卸载 | 从各 agent 的 MCP 配置里删掉 `search` 条目并关闭对应进程；再删本目录 |

## 工具

| 工具 | 作用 | 只读 |
|---|---|---|
| `search` | 搜网页，返回标题、URL 与摘要；按 Bing → DuckDuckGo HTML → DuckDuckGo Lite 顺序尝试，结果为空就报失败 | 是 |
| `fetch` | 把 URL 正文去标签、压空白成纯文本 | 是 |

协议：`initialize` / `ping` / `tools/list` / `tools/call`。服务端 `serverInfo.name` 保持 `search`，工具前缀由客户端配置的服务器名决定（my-agent 用 `search` 时为 `mcp__search__*`）。

## 环境变量

| 变量 | 默认 | 说明 |
|---|---|---|
| `SEARCH_PROXY` | `http://127.0.0.1:17890` | 直连失败后走 curl 的代理地址 |
| `SEARCH_TIMEOUT_MS` | `12000` | 单次抓取超时（毫秒） |

## 接入多个 agent

任何支持 stdio MCP 的客户端都可用，每个 agent 各起一个进程；服务无状态，依赖本机 `curl` 的代理兜底路径需要对应代理在跑。

```json
{
  "command": "node",
  "args": ["C:/tools/agent-search/server.mjs"]
}
```

- pi：写进 `~/.pi/agent/mcp.json` 的 `mcpServers.search`。
- my-agent：`C:/tools/my-agent/data/mcp.json` 的 `search` 条目照上面填写 `transport: "stdio"`、`command` 与 `args`。
- 其它 agent：按它自己的 stdio MCP 配置格式填 `command` / `args` 即可。

## 安全边界

- 只放行公网 `http` / `https`；域名先解析，落在回环、内网、链路本地就拒绝，地址带用户名密码也拒绝。
- 重定向由本服务自己逐跳处理并重新校验，不让 `fetch` 自动跟随；直连路径最多 5 跳。
- 走代理的 curl 兜底路径只校验首跳，这是已知残留风险。
- 不执行页面脚本，不处理登录态，不提供写操作。

## 测试

```bash
cd C:/tools/agent-search
npm test
```

测试不访问真实公网：覆盖内网地址判定、URL 拒绝规则，以及真实子进程的 `initialize` / `tools/list` / 失败工具调用。
