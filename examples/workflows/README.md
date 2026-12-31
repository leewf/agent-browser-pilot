# 工作流示例与规范（Workflow Spec）

本仓库 **仅保留工作流示例与规范**，不提交任何日常录制或包含业务数据的私有工作流。

## 存放位置约定

- **默认本地目录**：仓库根目录下的 `workflows/`（已配置 `.gitignore` 忽略全部文件，仅保留 `.gitkeep`）。
- **自定义目录**：通过环境变量 `PILOT_WORKFLOW_DIR`（向下兼容 `BROWSER_RELAY_WORKFLOW_DIR`）指定任意本机目录，优先级高于默认 `workflows/`。
- **示例文件**：[search.json](search.json) 可复制到本地 `workflows/` 后按目标页面选择器修改使用。

## JSON Schema（Version 1）

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `version` | `number` | 是 | 固定为 `1` |
| `actions` | `Array<Action>` | 是 | 动作数组，长度限制 `1..20` |
| `timeoutMs` | `number` | 否 | 整批执行超时（毫秒整数） |

每个 `Action`：

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `method` | `string` | 是 | 仅允许 `Extension.<Method>` 或 `Page.<Method>` 白名单 |
| `params` | `object` | 否 | 动作参数，支持 `${var}` 字符串参数插值（仅用于参数值，禁止注入 `method`） |

## 安全与体积限制

- 单个工作流文件最大 **64 KiB**。
- 工作流名称仅允许 `^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$`（严禁路径穿越）。
- 参数嵌套深度上限为 **8** 层，缺失必填 `${var}` 时直接报错。
- 复用当前任务的 `taskId`、`epoch` 与同源安全护栏，禁止跨源越权执行。

## 调用方式

### CLI 调用

```bash
# 查看可用工作流列表
node cli/pilot-cli.mjs workflow list

# 执行指定工作流
node cli/pilot-cli.mjs workflow search --input keyword=example --taskId my-task --targetId <targetId> --epoch 1
```

### MCP 调用

通过 `browser_workflows` 查看列表，通过 `browser_run_workflow` 工具执行：

```json
{
  "name": "search",
  "inputs": { "keyword": "example" },
  "taskId": "my-task",
  "epoch": 1,
  "targetId": "<targetId>"
}
```
