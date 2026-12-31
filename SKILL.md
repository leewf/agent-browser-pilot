---
name: agent-browser-pilot
version: 1.0.0
description: This skill should be used when the user asks to "Agent Browser Pilot", "AI 浏览器中继", "连接我的 Chrome", "控制 Chrome", "打开浏览器", "浏览器自动化", or types "/agent-browser-pilot". Controls the user's Chrome browser via the Agent Browser Pilot extension and unified CLI.
argument-hint: "[command or options]"
triggers:
  - user
  - model
---

# Agent Browser Pilot — Agent 浏览器控制技能

通过统一 CLI（`cli/pilot-cli.mjs`）控制用户本地 Chrome 浏览器。本机连接服务已内嵌至 CLI 内部自动按需拉起，无需业务层手工启动或感知任何桥接进程。

## 组件结构

- **核心组件 1 — 扩展目录**：`extension/`（MV3，`1.0.0`，标签组 `AI Pilot`，控制端口默认 `9234`）
- **核心组件 2 — 统一 CLI**：`cli/pilot-cli.mjs`（默认地址 `http://127.0.0.1:9236`，内置自动拉起与 `start` / `stop` / `status` / `instances` / `wait-event` / `subscribe-events` / `screencast` / `mcp` / `workflow` 子命令）
- **可选扩展 — MCP 服务**：`node cli/pilot-cli.mjs mcp`（底层 `addons/mcp/pilot-mcp.mjs`，Server 名 `agent-browser-pilot`，含 `browser_instances` / `browser_wait_event` / `browser_screencast_start` / `browser_screencast_stop` / `browser_workflows` / `browser_run_workflow`）
- **可选扩展 — 本地工作流**：`node cli/pilot-cli.mjs workflow list` 与 `node cli/pilot-cli.mjs workflow <name> [--input key=value]`（默认目录 `./workflows/`，已 `.gitignore` 忽略，可通过 `PILOT_WORKFLOW_DIR` 覆盖；规范见 [examples/workflows/README.md](examples/workflows/README.md)）

## 环境变量（主用 `PILOT_*`，兼容旧 `BRIDGE_*` / `BROWSER_BRIDGE_*`）

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PILOT_HOST` | `127.0.0.1` | 本机监听地址（仅回环） |
| `PILOT_PORT` | `9236` | 本机服务端口（扩展控制端口 + 2） |
| `PILOT_BASE` | `http://127.0.0.1:9236` | CLI / MCP 完整地址 |
| `PILOT_TOKEN` | — | 可选 HTTP 认证令牌 |
| `PILOT_WORKFLOW_DIR` | `./workflows` | 本地工作流 JSON 目录 |
| `PILOT_MULTI_INSTANCE` | `0` | 可选：设为 `1` 启用多浏览器实例路由 |
| `PILOT_SCREENCAST` | `0` | 可选：设为 `1` 启用实时画面流预览 |

## 标准执行流程

1. **直接健康检查（自动拉起）**：执行 `node cli/pilot-cli.mjs --health`（或 `status`）。若本机后台服务未运行，CLI 将自动在后台幂等启动。
2. **确认扩展已连接**：确认输出中 `extensionConnected === true`；否则提示用户在 Chrome 工具栏点击「Agent Browser Pilot」启用开关。
3. **注册任务与建立受控目标**：
   - 调用 `Task.register` 获取独立任务；
   - 调用 `Target.createTarget`（携带 `taskId`，按策略 `exact` / `hostname` / `never` 复用或新建）；
   - 若返回 `REQUIRES_AUTH`，调用 `Extension.requestTabPermission` 触发**页内右上角授权卡片**，交由用户手动点击「允许控制」，严禁擅自绕过授权。
4. **推荐低 Token 交互策略**：
   - 优先使用 `Extension.axSnapshot`（`ax*` 引用）或 `Extension.snapshot` / `snapshotDiff`（文档级 `ref`），配合 `Extension.extractContent` 与 `Extension.waitForNetworkIdle`；
   - `Extension.click` / `Extension.input` 支持 `axRef`、`ref` 及 `native: true`；
   - 连续独立命令使用 `--batchFile` 减少往返。
5. **Windows PowerShell 5.1 注意事项**：
   - 发送中文 JSON 参数优先使用 `--paramsFile`、`node` 脚本或 `Invoke-RestMethod`（UTF-8 bytes），避免 PowerShell 5.1 引号与编码问题；
   - 任务结束后调用 `Task.release` 释放控制权（保留页面打开供用户核对）；如需停服执行 `node cli/pilot-cli.mjs stop`。
