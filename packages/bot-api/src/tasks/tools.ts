/**
 * 右侧栏定时任务——Agent 工具面：host 平面注册的 6 个动词薄工具。
 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { parseTasksEnvelope, registerToolIfAbsent, TASK_PERMISSIONS, type TasksAction, type TasksActionEnvelope, type TaskUpdatePatch } from '@dshtrading/api'
import { TaskActionError } from './ledger.ts'
import type { TradingTasksService } from './service.ts'

function textOutput() {
  return { schema: { type: 'string' } as const, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }
}

function applyAction(service: TradingTasksService, action: TasksAction, requestId: string | undefined): string {
  let rid: string
  if (requestId === undefined) rid = `tool-${crypto.randomUUID()}`
  else {
    rid = requestId.trim()
    if (rid === '' || rid.length > 64) return JSON.stringify({ ok: false, code: 'TASKS_REQUEST_ID_INVALID', message: 'requestId must be a non-empty string of at most 64 characters' })
  }
  const validated = parseTasksEnvelope({ requestId: rid, action } satisfies TasksActionEnvelope)
  if (validated === undefined) {
    return JSON.stringify({ ok: false, code: 'TASKS_ACTION_INVALID', message: 'invalid task arguments (check bounds: title ≤200 non-empty, prompt ≤64KiB, cron ≤100 chars, ids ≤64 chars, permission vocabulary)' })
  }
  try { return JSON.stringify({ ok: true, snapshot: service.apply(validated) }) }
  catch (error) {
    if (error instanceof TaskActionError) return JSON.stringify({ ok: false, code: error.code, message: error.message })
    throw error
  }
}

export function createTasksListTool(service: TradingTasksService) {
  return defineTool({
    name: 'tasks_list',
    description: '列出定时任务（右侧栏「定时任务」功能的 Host 权威快照）：全部任务的标题/prompt/cron/钉住的工作区·agent 预设·权限/执行历史，加调度器状态与会话默认权限。巡检任务、检查某任务是否待人工权限确认（钉住权限高于会话默认且无 permissionConfirmedAt）时先调本工具。',
    parameters: {},
    output: textOutput(),
    async execute() { return JSON.stringify({ ok: true, snapshot: service.snapshot() }) },
  })
}

export function createTasksMetaTool(service: TradingTasksService) {
  return defineTool({
    name: 'tasks_meta',
    description: '定时任务元数据：可钉住的工作区名册与 agent 预设名册（tasks_create 前先查，取合法 id），加部署的会话默认权限（确认门比较基准）。',
    parameters: {},
    output: textOutput(),
    async execute() { return JSON.stringify({ ok: true, meta: await service.meta() }) },
  })
}

export function createTasksCreateTool(service: TradingTasksService) {
  return defineTool({
    name: 'tasks_create',
    description: '新建定时任务：到点由宿主自动开新 dsh 会话执行 prompt（关闭浏览器照跑）。给 cron = 定时任务（如「0 9 * * *」每日 09:00）；不给 cron = 仅手动运行（配 tasks_run）。缺省落插件默认：agentPreset=master（大师）、permission=workspace-write（有写入权限，启动时应用）。钉住 workspaceId/其他 agentPreset 前先 tasks_meta 查名册。钉住权限高于会话默认（workspace-write）的任务（如 danger-full-access）需人工在右侧栏 UI 确认后才会运行。勿创建分钟级高频任务：每轮都是真实会话，持续消耗 API 额度。',
    parameters: {
      title: { type: 'string', required: true, description: '任务短标题（≤200 字符；会话重命名同款文案）' },
      prompt: { type: 'string', required: true, description: '到点发给新会话的完整任务 prompt（≤64KiB）' },
      cron: { type: 'string', description: '5 段 cron：分 时 日 月 周（宿主本地时区，如「30 8 * * 1-5」= 工作日 08:30）；缺省 = 不排期仅手动运行' },
      workspaceId: { type: 'string', description: '执行工作区 id（tasks_meta 查名册）；缺省 = 执行时最近工作区回退' },
      agentPreset: { type: 'string', description: '执行会话的 agent 预设 id（tasks_meta 查名册）；缺省 = master（大师）' },
      permission: { type: 'string', enum: TASK_PERMISSIONS, description: '执行会话权限预设（/permission 词汇）。缺省 = workspace-write（插件默认，启动时应用）；钉住更高权限（danger-full-access）需人工在右侧栏 UI 确认后才会运行' },
      taskId: { type: 'string', description: '可选自定义任务 id（重试安全：同 id 重复创建返回 TASKS_ID_EXISTS 而非重复建）；缺省自动生成' },
      requestId: { type: 'string', description: '可选幂等键（非空 ≤64 字符）；缺省自动生成' },
    },
    output: textOutput(),
    async execute(args) {
      return applyAction(service, {
        kind: 'create', id: args.taskId ?? crypto.randomUUID(),
        input: {
          title: args.title, prompt: args.prompt,
          ...(args.cron === undefined ? {} : { schedule: { enabled: true, cron: args.cron } }),
          ...(args.workspaceId === undefined ? {} : { workspaceId: args.workspaceId }),
          ...(args.agentPreset === undefined ? {} : { agentPreset: args.agentPreset }),
          ...(args.permission === undefined ? {} : { permission: args.permission }),
        },
      }, args.requestId)
    },
  })
}

export function createTasksUpdateTool(service: TradingTasksService) {
  return defineTool({
    name: 'tasks_update',
    description: '更新定时任务：patch 里出现的键才更新。可改 title/prompt/schedule{enabled,cron}；workspaceId/agentPreset/permission 传 null 显式清除钉住（变更 permission 会重新武装确认门——旧确认作废，需重新人工确认）。',
    parameters: {
      taskId: { type: 'string', required: true, description: '目标任务 id（tasks_list 获取）' },
      patchJson: { type: 'string', required: true, description: 'JSON 对象串（TaskUpdatePatch 形状）。例：{"title":"新标题"}、{"cron" 无效——schedule 要写 {"schedule":{"enabled":true,"cron":"0 9 * * *"}}}、{"permission":null} 清除权限钉住' },
      requestId: { type: 'string', description: '可选幂等键（非空 ≤64 字符）；缺省自动生成' },
    },
    output: textOutput(),
    async execute(args) {
      let patch: unknown
      try { patch = JSON.parse(args.patchJson) }
      catch { return JSON.stringify({ ok: false, code: 'TASKS_PATCH_INVALID', message: 'patchJson is not valid JSON' }) }
      if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
        return JSON.stringify({ ok: false, code: 'TASKS_PATCH_INVALID', message: 'patchJson must be a JSON object' })
      }
      return applyAction(service, { kind: 'update', taskId: args.taskId, patch: patch as TaskUpdatePatch }, args.requestId)
    },
  })
}

export function createTasksDeleteTool(service: TradingTasksService) {
  return defineTool({
    name: 'tasks_delete',
    description: '删除定时任务。运行中的执行就地结算为 cancelled（已创建的会话本身不杀）；任务不存在返回 TASKS_NOT_FOUND。',
    parameters: {
      taskId: { type: 'string', required: true, description: '目标任务 id（tasks_list 获取）' },
      requestId: { type: 'string', description: '可选幂等键（非空 ≤64 字符）；缺省自动生成' },
    },
    output: textOutput(),
    async execute(args) { return applyAction(service, { kind: 'delete', taskId: args.taskId }, args.requestId) },
  })
}

export function createTasksRunTool(service: TradingTasksService) {
  return defineTool({
    name: 'tasks_run',
    description: '立即手动运行一次定时任务（开新 dsh 会话执行任务 prompt，等同右侧栏「立即运行」）。拒绝情形：已有执行在跑（TASKS_ALREADY_RUNNING，同任务不并发）、权限待人工确认（TASKS_PERMISSION_PENDING——请用户在右侧栏 UI 确认后重试）、任务不存在（TASKS_NOT_FOUND）。',
    parameters: {
      taskId: { type: 'string', required: true, description: '目标任务 id（tasks_list 获取）' },
      requestId: { type: 'string', description: '可选幂等键（非空 ≤64 字符）；缺省自动生成' },
    },
    output: textOutput(),
    async execute(args) { return applyAction(service, { kind: 'run', taskId: args.taskId }, args.requestId) },
  })
}

export function createTasksTools(service: TradingTasksService): Array<ReturnType<typeof createTasksListTool>> {
  return [createTasksListTool(service), createTasksMetaTool(service), createTasksCreateTool(service), createTasksUpdateTool(service), createTasksDeleteTool(service), createTasksRunTool(service)]
}

export function registerTasksTools(ctx: Context, service: TradingTasksService): void {
  ctx.inject(['tools'] as never, (toolCtx) => {
    const tools = (toolCtx as unknown as { tools?: { register(tool: unknown): void; get(name: string): unknown } }).tools
    if (tools === undefined || typeof tools.register !== 'function') return
    for (const tool of createTasksTools(service)) registerToolIfAbsent(tools, tool)
  })
}
