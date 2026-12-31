# Agent Browser Pilot

**Agent Browser Pilot** (`v1.0.0`) 是一套面向 AI Agent 的本地 Chrome 浏览器控制方案，包含 **MV3 Chrome 扩展**、**HTTP/WebSocket 桥接服务**、**Stdio MCP Server**、**Node CLI** 与 **本地工作流引擎**。

所有通信仅限本机回环地址（默认 `127.0.0.1:9236`），扩展端按 `tabId + origin` 持久化授权，并内置 **常驻三态 Control HUD** 与 **右上角 Muse 风格授权/接管卡片**。

## 目录结构

```text
agent-browser-pilot/
  ├── package.json              # 统一根包、脚本与版本号 (1.0.0)
  ├── extension/                # Chrome MV3 扩展（Agent Browser Pilot）
  ├── bridge/                   # HTTP/WS 桥接 (pilot-bridge.mjs) + MCP (pilot-mcp.mjs)
  ├── cli/                      # Node CLI 客户端 (pilot-cli.mjs)
  ├── examples/workflows/       # 工作流示例与规范文档（受控入仓）
  ├── workflows/                # 本地私有/录制工作流默认目录（已 .gitignore 忽略）
  ├── tests/                    # 单元与 E2E 测试套件
  ├── SKILL.md                  # Agent Skill 使用说明
  └── .env.example              # 环境变量配置示例
```

## 核心特性

- **双引擎快照与零冲突引用**：
  - `Extension.snapshot` / `snapshotDiff`：文档级 `ref` + 增量差分；
  - `Extension.axSnapshot`：基于 CDP Accessibility Tree 的轻量语义快照，使用独立 `ax1..axN` 引用。
- **原生 CDP 交互与智能等待**：`click`/`input` 支持 `ref`、`axRef` 及 `native: true`，内置 `waitForNetworkIdle`、`waitForSelector`、`uploadFile`、`getFrames`、`actAndObserve`、`batch`。
- **常驻三态 Control HUD（纯业务文案 + 耗时监控）**：
  - **操作中 (`active`)**：`4px` 翡翠绿边框 + `28–42px` 向内蔓延呼吸光晕 + 顶部刘海纯业务描述与 `ms` 耗时 + 平滑虚拟光标与点击涟漪；
  - **常驻待命 (`standby`)**：`3px` 纯翡翠绿边框（无光晕、无闪烁），顶部刘海常驻显示 `AI 控制中`；
  - **已暂停接管 (`paused`)**：`3px` 纯琥珀色边框 + 顶部刘海 + 右上角「将控制权交还给 AI？」卡片。
- **右上角 Muse 风格授权卡片**：未授权标签优先在目标页与当前活跃页右上角弹出 Shadow DOM 纯白圆角授权卡片（仅在 `chrome://` 等受限页回退系统通知）。
- **多任务隔离与观测**：`Task.register/bind/list/release` + `epoch` 乐观锁 + 同源保护；支持 `/cdp/batch`（最多 50 条）、`/events`（500 条环形缓冲）、`/events/subscribe`、`/events/wait`、`/instances` 与按需 `/screencast/*`。
- **桥接幂等启动**：重复启动 `pilot-bridge.mjs` 时若端口已有健康实例，自动探活并以退出码 `0` 幂等退出。

## 快速开始

1. **安装依赖**：
   ```bash
   npm install
   ```
2. **加载 Chrome 扩展**：打开 `chrome://extensions` → 开启「开发者模式」→「加载已解压的扩展程序」→ 选择 `extension/` 目录。
3. **启动桥接服务**：
   ```bash
   npm run bridge
   ```
4. **健康检查与列表探测**：
   ```bash
   node cli/pilot-cli.mjs --health
   node cli/pilot-cli.mjs --list-tabs
   ```

## MCP 配置示例

```json
{
  "mcpServers": {
    "agent-browser-pilot": {
      "command": "node",
      "args": ["/absolute/path/agent-browser-pilot/bridge/pilot-mcp.mjs"],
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
