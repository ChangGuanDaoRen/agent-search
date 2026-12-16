# AGENTS.md — agent-search

独立的只读网页检索与抓取 MCP 项目，给多个 agent 共用；不依赖 my-agent。

## 硬约束

- 零第三方依赖，只用 Node 原生模块，ES Modules（`.mjs`）。
- 只允许公网 `http` / `https`：拒绝回环、内网、链路本地地址，重定向每一跳都要重新校验；不要为了“能抓到”放宽 `assertPublicUrl`。
- 不执行页面脚本、不处理登录态、不提供点击/填表/截图类工具；那类操作属于 agent-browser 或车间。
- 失败就返回失败，不编造搜索结果。
- 改动必须跑 `npm test`，新增行为配回归测试；不访问真实公网做必过测试。

## 布局

| 文件 | 职责 |
|---|---|
| `server.mjs` | MCP stdio 服务与导出函数（`isPrivateAddress`、`assertPublicUrl`） |
| `test/` | 纯函数与 stdio 协议测试 |
| `README.md` | 多 agent 接入、环境变量、边界、更新与卸载 |
