import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createBridgeClient } from '../../cli/internal/client.mjs'
import { loadWorkflow, listWorkflows, interpolateWorkflow } from '../workflow/pilot-workflow.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_WORKFLOW_DIR = join(__dirname, '..', '..', 'workflows')

export async function runMcpServer({ base, token, workflowDir } = {}) {
  const bridge = createBridgeClient({
    base: base ?? (process.env.PILOT_BASE || process.env.BROWSER_BRIDGE_BASE),
    token: token ?? (process.env.PILOT_TOKEN || process.env.BROWSER_BRIDGE_TOKEN),
  })
  const server = new McpServer({ name: 'agent-browser-pilot', version: '1.0.0' })
  const route = {
    instanceId: z.string().min(1).optional(),
    taskId: z.string().min(1).optional(),
    epoch: z.number().int().nonnegative().optional(),
    sessionId: z.string().min(1).optional(),
    targetId: z.string().min(1).optional(),
  }
  const params = z.record(z.unknown()).optional()
  const textResult = value => ({ content: [{ type: 'text', text: JSON.stringify(value ?? null) }] })

  function tool(name, description, inputSchema, handler) {
    server.registerTool(name, { description, inputSchema }, async (args, { signal }) => {
      try {
        return await handler(args, signal)
      } catch (error) {
        return { ...textResult({ code: error.code || 'RELAY_ERROR', error: error.message }), isError: true }
      }
    })
  }

  function command(name, description, method, fields = {}) {
    tool(name, description, { ...route, params, ...fields }, async (args, signal) => {
      const { targetId, epoch, params: options, instanceId, taskId, sessionId, ...values } = args
      const result = await bridge.cdp(method, {
        ...options, ...values, ...(targetId ? { targetId } : {}), ...(epoch == null ? {} : { epoch }),
      }, { instanceId, taskId, sessionId }, { signal })
      if (result?.data && ['Extension.captureViewport', 'Extension.captureRegion'].includes(method)) {
        const { data, ...metadata } = result
        const mimeType = (options?.format || 'png') === 'jpeg' ? 'image/jpeg' : 'image/png'
        return { content: [{ type: 'image', data, mimeType }, ...textResult(metadata).content] }
      }
      const response = textResult(result)
      return result?.success === false ? { ...response, isError: true } : response
    })
  }

  tool('browser_status', '查看本机浏览器连接状态', {}, async (_, signal) => textResult(await bridge.call('/health', { signal })))
  tool('browser_instances', '列出可连接的浏览器实例', {}, async (_, signal) => textResult(await bridge.call('/instances', { signal })))
  command('browser_task_register', '注册用于隔离标签与人工接管的任务', 'Task.register', { taskId: z.string().min(1), title: z.string().max(160).optional() })
  command('browser_tasks', '获取任务、标签归属和当前控制版本', 'Task.list')
  command('browser_tabs', '列出任务内或当前可操作的未绑定标签', 'Extension.listTabs')
  command('browser_task_bind', '将已有授权的标签绑定到任务', 'Task.bind')
  command('browser_task_release', '释放任务或所选标签', 'Task.release')
  command('browser_open', '打开网页，并返回标签及控制信息', 'Target.createTarget', { url: z.string().url() })
  command('browser_close', '关闭调用方控制的指定标签', 'Target.closeTarget')
  command('browser_snapshot', '读取精简的可交互元素及语义引用', 'Extension.snapshot')
  command('browser_ax_snapshot', '通过 CDP Accessibility 树跨 iframe 读取无障碍语义快照与 axRef', 'Extension.axSnapshot')
  command('browser_frames', '枚举当前标签主框架与子 iframe 列表', 'Extension.getFrames')
  command('browser_diff', '读取指定快照之后的变化', 'Extension.snapshotDiff', { snapshotId: z.string().min(1) })
  command('browser_extract', '提取页面 Markdown 正文', 'Extension.extractContent')
  command('browser_click', '点击由快照返回的元素（支持 ref 或 axRef）', 'Extension.click', { ref: z.string().min(1).optional(), axRef: z.string().min(1).optional() })
  command('browser_fill', '填写由快照返回的元素（支持 ref 或 axRef）', 'Extension.input', { ref: z.string().min(1).optional(), axRef: z.string().min(1).optional(), text: z.string() })
  command('browser_upload', '通过 DOM.setFileInputFiles 向文件输入框上传本地文件', 'Extension.uploadFile', { files: z.array(z.string().min(1)).min(1), axRef: z.string().min(1).optional(), selector: z.string().min(1).optional() })
  command('browser_press', '对所选标签发送按键', 'Extension.pressKey', { key: z.string().min(1) })
  command('browser_scroll', '滚动所选标签', 'Extension.scroll')
  command('browser_wait', '在浏览器本地等待页面条件', 'Extension.waitFor')
  command('browser_wait_network_idle', '等待当前标签 HTTP 请求进入空闲状态', 'Extension.waitForNetworkIdle', { idleMs: z.number().int().min(50).max(10_000).optional(), timeoutMs: z.number().int().min(200).max(60_000).optional() })
  command('browser_screenshot', '获取当前视口截图', 'Extension.captureViewport')
  command('browser_capture_region', '获取指定区域或元素截图', 'Extension.captureRegion')
  command('browser_batch', '执行同一标签上的有界操作序列', 'Extension.batch', { actions: z.array(z.object({ method: z.string(), params })).min(1).max(20) })
  command('browser_act_and_observe', '执行操作，并等待或观察页面结果', 'Extension.actAndObserve', { action: z.object({ method: z.string(), params }) })

  tool('browser_wait_event', '按浏览器、标签和任务等待一个事件', {
    ...route,
    methods: z.array(z.string()).min(1).max(20).optional(),
    since: z.string().min(1).optional(),
    timeoutMs: z.number().int().min(1).max(30_000).optional(),
  }, async (body, signal) => textResult(await bridge.call('/events/wait', { body, signal })))

  tool('browser_workflows', '列出本机工作流目录中可用的具名网页操作模板', {}, async () => {
    const dir = workflowDir || process.env.PILOT_WORKFLOW_DIR || process.env.BROWSER_RELAY_WORKFLOW_DIR || DEFAULT_WORKFLOW_DIR
    const workflows = await listWorkflows(dir)
    return textResult({ dir, workflows })
  })

  tool('browser_screencast_start', '开启指定标签的实时画面流租约（需服务启用 PILOT_SCREENCAST=1）', {
    ...route,
    format: z.enum(['jpeg', 'png']).optional(),
    quality: z.number().int().min(1).max(100).optional(),
    maxWidth: z.number().int().min(32).max(1280).optional(),
    maxHeight: z.number().int().min(32).max(960).optional(),
    maxFps: z.number().int().min(1).max(10).optional(),
    ttlMs: z.number().int().min(1000).max(120_000).optional(),
  }, async (body, signal) => textResult(await bridge.call('/screencast/start', { body, signal })))

  tool('browser_screencast_stop', '停止并释放实时画面流租约', {
    instanceId: z.string().min(1).optional(),
    taskId: z.string().min(1).optional(),
    previewId: z.string().min(1),
  }, async (body, signal) => textResult(await bridge.call('/screencast/stop', { body, signal })))

  tool('browser_run_workflow', '执行本机预先配置的具名网页操作模板', {
    ...route,
    name: z.string().min(1),
    inputs: z.record(z.string()).optional(),
  }, async ({ name, inputs, targetId, epoch, ...destination }, signal) => {
    const dir = workflowDir || process.env.PILOT_WORKFLOW_DIR || process.env.BROWSER_RELAY_WORKFLOW_DIR || DEFAULT_WORKFLOW_DIR
    const flow = await loadWorkflow(dir, name)
    const batch = interpolateWorkflow(flow, inputs)
    const result = await bridge.cdp('Extension.batch', { ...batch, targetId, epoch }, destination, { signal })
    const response = textResult(result)
    return result?.success === false ? { ...response, isError: true } : response
  })

  await server.connect(new StdioServerTransport())
}

const isDirectRun = process.argv[1] && resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1])
if (isDirectRun) {
  await runMcpServer()
}
