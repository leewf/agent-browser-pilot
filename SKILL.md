---
name: agent-browser-pilot
version: 1.0.0
description: This skill should be used when the user asks to "Agent Browser Pilot", "AI 浏览器中继", "连接我的 Chrome", "控制 Chrome", "打开浏览器", "浏览器自动化", or types "/agent-browser-pilot". Controls the user's Chrome browser via the Agent Browser Pilot extension and local pilot-bridge HTTP/WebSocket server.
argument-hint: "[command or options]"
triggers:
  - user
  - model
---

# Agent Browser Pilot — Agent 浏览器控制技能

通过本机 HTTP/WebSocket 桥接（`bridge/pilot-bridge.mjs`）、Stdio MCP（`bridge/pilot-mcp.mjs`）或 CLI（`cli/pilot-cli.mjs`）低成本、安全、可视化地控制用户本地 Chrome 浏览器。

## 入口与默认配置

- **扩展目录**：`extension/`（MV3，`1.0.0`，标签组 `AI Pilot`，控制端口默认 `9234`）
- **桥接服务**：`bridge/pilot-bridge.mjs`（默认监听 `http://127.0.0.1:9236`，支持幂等启动）
- **MCP 服务**：`bridge/pilot-mcp.mjs`（Server 名 `agent-browser-pilot`）
- **CLI 客户端**：`cli/pilot-cli.mjs`（支持 `--health`、`--verify`、`--list-tabs`、`--timeout`、`--batchFile`、`--events`、`--since`、`--limit`、`--clear-events`）
- **本地工作流目录**：默认 `./workflows/`（被 `.gitignore` 忽略），可通过 `PILOT_WORKFLOW_DIR` 覆盖；示例与规范见 [examples/workflows/README.md](examples/workflows/README.md)。

## 环境变量（主用 `PILOT_*`，兼容旧 `BRIDGE_*` / `BROWSER_BRIDGE_*`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PILOT_HOST` | `127.0.0.1` | 桥接监听地址（仅回环） |
| `PILOT_PORT` | `9236` | 桥接端口（扩展控制端口 + 2） |
| `PILOT_BASE` | `http://127.0.0.1:9236` | CLI / MCP 完整地址 |
| `PILOT_TOKEN` | — | 可选 HTTP 认证令牌 |
| `PILOT_WORKFLOW_DIR` | `./workflows` | 本地工作流 JSON 目录 |

## 标准执行流程

1. **健康检查**：执行 `GET http://127.0.0.1:9236/health` 或 `node cli/pilot-cli.mjs --health`；若未监听则后台守护启动 `node bridge/pilot-bridge.mjs` 并复检。
2. **确认扩展已连接**：确认 `extensionConnected === true`；否则提示用户在 Chrome 工具栏点击「Agent Browser Pilot」启用中继。
3. **注册任务与建立受控目标**：
   - 调用 `Task.register` 获取独立任务；
   - 调用 `Target.createTarget`（携带 `taskId`，按策略 `exact` / `hostname` / `never` 复用或新建）；
   - 若返回 `REQUIRES_AUTH`，调用 `Extension.requestTabPermission` 触发**页内右上角授权卡片**，交由用户手动点击「允许控制」，严禁擅自绕过授权。
4. **推荐低 Token 交互策略**：
   - 优先使用 `Extension.axSnapshot`（`ax*` 引用）或 `Extension.snapshot` / `snapshotDiff`（文档级 `ref`），配合 `Extension.extractContent` 与 `Extension.waitForNetworkIdle`；
   - `Extension.click` / `Extension.input` 支持 `axRef`、`ref` 及 `native: true`；
   - 连续独立命令使用 `POST /cdp/batch` 减少往返。
5. **Windows PowerShell 5.1 注意事项**：
   - 发送中文 JSON 参数优先使用 `Invoke-RestMethod`（UTF-8 bytes）、`node` 脚本或 `--paramsFile`，避免 PowerShell 5.1 引号与编码问题；
   - 任务结束后调用 `Task.release` 释放控制权（保留页面打开供用户核对）。
