# Agent Browser Pilot

**Agent Browser Pilot** (`v1.0.0`) 是一套面向 AI Agent 的本地 Chrome 浏览器控制方案。

对外只暴露 **2 个精简核心组件**（**Chrome 扩展** + **统一 CLI**）以及清晰隔离的 **可选扩展层（`addons/`）**。本机连接服务已封装进 CLI 内部（`cli/internal/`），执行命令时按需自动在后台拉起，业务层无需手工启动或感知任何桥接服务。

## 目录结构

```text
agent-browser-pilot/
  ├── package.json              # 统一根包、脚本与版本号 (1.0.0)
  ├── extension/                # 核心组件 1：Chrome MV3 扩展（Agent Browser Pilot）
  ├── cli/                      # 核心组件 2：统一 CLI 入口 (pilot-cli.mjs)
  │   └── internal/             # CLI 内部托管的本机连接与协议引擎（不对外暴露）
  ├── addons/                   # 可选扩展（按需启用）
  │   ├── mcp/                  # 可选扩展：Stdio MCP Server (pilot-mcp.mjs)
  │   └── workflow/             # 可选扩展：本地工作流模板引擎 (pilot-workflow.mjs)
  ├── examples/workflows/       # 工作流示例与规范文档（受控入仓）
  ├── workflows/                # 本地私有/录制工作流默认目录（已 .gitignore 忽略）
  ├── tests/                    # 单元与 E2E 测试套件
  ├── SKILL.md                  # Agent Skill 使用说明
  └── .env.example              # 环境变量配置示例
```

## 核心特性

- **零桥接感知（CLI 自动托管）**：执行 `--health` / `--list-tabs` / `--method` / `workflow` 等命令时，若本机服务未运行，CLI 自动在后台按需拉起；支持 `start` / `stop` / `status` 生命周期管理与幂等运行。
- **双引擎快照与零冲突引用**：
  - `Extension.snapshot` / `snapshotDiff`：文档级 `ref` + 增量差分；
  - `Extension.axSnapshot`：基于 CDP Accessibility Tree 的轻量语义快照，使用独立 `ax1..axN` 引用。
- **原生 CDP 交互与智能等待**：`click`/`input` 支持 `ref`、`axRef` 及 `native: true`，内置 `waitForNetworkIdle`、`waitForSelector`、`uploadFile`、`getFrames`、`actAndObserve`、`batch`。
- **常驻三态 Control HUD（纯业务文案 + 耗时监控）**：
  - **操作中 (`active`)**：`4px` 翡翠绿边框 + `28–42px` 向内蔓延呼吸光晕 + 顶部刘海纯业务描述与 `ms` 耗时 + 平滑虚拟光标与点击涟漪；
  - **常驻待命 (`standby`)**：`3px` 纯翡翠绿边框（无光晕、无闪烁），顶部刘海常驻显示 `AI 控制中`；
  - **已暂停接管 (`paused`)**：`3px` 纯琥珀色边框 + 顶部刘海 + 右上角「将控制权交还给 AI？」卡片。
- **右上角授权卡片**：未授权标签优先在目标页与当前活跃页右上角弹出 Shadow DOM 纯白圆角授权卡片（仅在 `chrome://` 等受限页回退系统通知）。
- **可选扩展隔离**：按需启用 Stdio MCP（`pilot-cli.mjs mcp`）、本地工作流（`pilot-cli.mjs workflow <name>`）、多实例路由（`PILOT_MULTI_INSTANCE=1`）与实时画面流（`PILOT_SCREENCAST=1`）。

## 快速开始

1. **安装依赖**：
   ```bash
   npm install
   ```
2. **加载 Chrome 扩展**：打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `extension/` 目录，开启扩展连接开关。
3. **直接运行 CLI（自动托管本机后台服务，无需手工启动）**：
   ```bash
   node cli/pilot-cli.mjs --health
   node cli/pilot-cli.mjs --list-tabs
   ```
4. **常用生命周期与可选扩展命令（全链路闭环）**：
   ```bash
   node cli/pilot-cli.mjs start
   node cli/pilot-cli.mjs status
   node cli/pilot-cli.mjs stop

   # 多浏览器实例（按需传 --multi-instance 或 PILOT_MULTI_INSTANCE=1）
   node cli/pilot-cli.mjs instances

   # 长连接事件等待与有界订阅
   node cli/pilot-cli.mjs wait-event --taskId my-task --methods Relay.taskResumed --timeout 10000
   node cli/pilot-cli.mjs subscribe-events --taskId my-task --limit 5 --timeout 15000

   # 实时画面流（按需传 --screencast 或 PILOT_SCREENCAST=1）
   node cli/pilot-cli.mjs screencast start --taskId my-task --sessionId <sid> --epoch 1 --maxFps 2
   node cli/pilot-cli.mjs screencast stream --taskId my-task --previewId <pid> --limit 3
   node cli/pilot-cli.mjs screencast stop --taskId my-task --previewId <pid>

   # 本地工作流模板
   node cli/pilot-cli.mjs workflow list
   node cli/pilot-cli.mjs workflow search --input keyword=hello --taskId my-task --targetId <tid>
   ```

## 可选扩展：MCP 配置示例

```json
{
  "mcpServers": {
    "agent-browser-pilot": {
      "command": "node",
      "args": ["/absolute/path/agent-browser-pilot/cli/pilot-cli.mjs", "mcp"],
      "env": {
        "PILOT_BASE": "http://127.0.0.1:9236"
      }
    }
  }
}
```

## 工作流目录约定

- **仓库内仅保留示例与规范**：见 [examples/workflows/README.md](examples/workflows/README.md)。
- **本地录制/私有工作流**：默认读取仓库根目录下的 `workflows/`（已 `.gitignore` 忽略），也可通过 `PILOT_WORKFLOW_DIR` 指定任意本机目录。

## 环境变量

复制 `.env.example` 为 `.env` 按需配置。主用 `PILOT_*` 前缀，过渡期向下兼容 `BRIDGE_*`、`BROWSER_BRIDGE_*` 与 `BROWSER_RELAY_WORKFLOW_DIR`。

## 测试

```bash
npm test
# Chrome E2E（需先安装 Playwright Chromium）
npx playwright install chromium
npm run test:chrome
```

## License

MIT
