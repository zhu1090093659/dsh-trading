/**
 * 右侧栏定时任务——Host 权威文件账本。
 */
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname } from 'node:path'
import { tryAcquireHomeFileLeaseSync, type HomeFileLease } from '@dshtrading/dsh-home'
import {
  countOpenExecutions, DEFAULT_MAX_INFLIGHT_EXECUTIONS, DEFAULT_SESSION_PERMISSION, DEFAULT_TASK_AGENT_PRESET,
  DEFAULT_TASK_PERMISSION, hasOpenExecution, isTaskSkipReason, isValidCron, nextRunAtMs, permissionPending,
  retainRecentExecutions, TASKS_SCHEMA_VERSION,
  type ExecutionRecord, type NewTaskInput, type ScheduleRule, type ScheduleSkipRecord, type TaskPermission,
  type TaskRecord, type TasksAction, type TasksActionEnvelope, type TasksSchedulerSnapshot,
  type TaskSkipReason, type TasksSnapshot, type TaskUpdatePatch,
} from '@dshtrading/api'

interface LedgerDocument {
  schemaVersion: typeof TASKS_SCHEMA_VERSION
  revision: number
  tasks: TaskRecord[]
  scheduler: TasksSchedulerSnapshot
  recentRequests: Array<{ requestId: string; fingerprint: string }>
}

const MAX_REQUEST_CACHE = 256

export class TaskActionError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); this.name = 'TaskActionError' }
}

export class LedgerLockedError extends Error {
  constructor(readonly holderPid: number, lockPath: string) {
    super(`task ledger is locked by another live host process (pid ${holderPid}): ${lockPath}`)
    this.name = 'LedgerLockedError'
  }
}

const timeZone = (): string => Intl.DateTimeFormat().resolvedOptions().timeZone || 'local'
const deepClone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T
const fingerprintOf = (action: TasksAction): string => createHash('sha256').update(JSON.stringify(action), 'utf8').digest('hex')

export function interpretProcessProbe(probe: { error?: unknown; stdout: string | Buffer; status: number | null }): boolean {
  if (probe.error !== undefined && probe.error !== null) return true
  const state = probe.stdout.toString('utf8').trim()
  return state.length > 0 && state !== 'Z' && state !== 'X'
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0) }
  catch (e) { return (e as NodeJS.ErrnoException).code !== 'ESRCH' }
  if (process.platform === 'win32') return true
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      const end = stat.lastIndexOf(')')
      const state = end === -1 ? '' : (stat.slice(end + 2).split(' ')[0] ?? '')
      return state !== 'Z' && state !== 'X'
    } catch { return false }
  }
  try { return interpretProcessProbe(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { timeout: 2_000 })) }
  catch { return true }
}

function syncDirectory(dir: string): void {
  if (process.platform === 'win32') return
  const fd = openSync(dir, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

function armSchedule(rule: { enabled: boolean; cron: string }, now: number): ScheduleRule {
  if (!rule.enabled) return { enabled: false, cron: rule.cron, nextRunAt: undefined, lastTriggeredAt: undefined }
  if (!isValidCron(rule.cron)) throw new TaskActionError(400, 'TASKS_CRON_INVALID', `invalid cron expression: ${rule.cron}`)
  const nextRunAt = nextRunAtMs(rule.cron, now)
  if (nextRunAt === undefined) throw new TaskActionError(400, 'TASKS_CRON_INVALID', `cron expression never matches a calendar instant: ${rule.cron}`)
  return { enabled: true, cron: rule.cron, nextRunAt, lastTriggeredAt: undefined }
}

function taskFromInput(id: string, input: NewTaskInput, now: number): TaskRecord {
  return {
    id, title: input.title.trim(), prompt: input.prompt, createdAt: now, updatedAt: now, executions: [],
    ...(input.schedule?.enabled === true ? { schedule: armSchedule(input.schedule, now) } : {}),
    ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
    agentPreset: input.agentPreset || DEFAULT_TASK_AGENT_PRESET,
    permission: input.permission ?? DEFAULT_TASK_PERMISSION,
  }
}

function normalizeTask(value: unknown, warnings: string[]): TaskRecord | undefined {
  const row = value as Record<string, unknown>
  if (typeof row?.id !== 'string' || typeof row?.title !== 'string' || typeof row?.prompt !== 'string'
    || typeof row?.createdAt !== 'number' || typeof row?.updatedAt !== 'number' || !Array.isArray(row?.executions)) {
    warnings.push('dropped malformed task row')
    return undefined
  }
  let schedule: ScheduleRule | undefined
  const s = row.schedule as Record<string, unknown> | undefined
  if (s !== undefined && typeof s === 'object') {
    if (typeof s.enabled === 'boolean' && typeof s.cron === 'string' && isValidCron(s.cron)) {
      const sk = s.lastSkip as Record<string, unknown> | undefined
      const lastSkip: ScheduleSkipRecord | undefined = sk && typeof sk === 'object' && typeof sk.at === 'number' && typeof sk.triggerPoint === 'number' && isTaskSkipReason(sk.reason)
        ? { at: sk.at, triggerPoint: sk.triggerPoint, reason: sk.reason }
        : undefined
      schedule = {
        enabled: s.enabled, cron: s.cron,
        nextRunAt: typeof s.nextRunAt === 'number' ? s.nextRunAt : undefined,
        lastTriggeredAt: typeof s.lastTriggeredAt === 'number' ? s.lastTriggeredAt : undefined,
        ...(lastSkip === undefined ? {} : { lastSkip }),
      }
    } else warnings.push('dropped invalid schedule on task ' + String(row.id))
  }
  const executions = (row.executions as unknown[]).filter((item): item is ExecutionRecord => {
    const e = item as Record<string, unknown>
    return typeof e?.id === 'string' && typeof e?.startedAt === 'number'
  })
  return {
    id: row.id, title: row.title, prompt: row.prompt, createdAt: row.createdAt, updatedAt: row.updatedAt, executions,
    ...(schedule === undefined ? {} : { schedule }),
    ...(typeof row.workspaceId === 'string' ? { workspaceId: row.workspaceId } : {}),
    ...(typeof row.agentPreset === 'string' ? { agentPreset: row.agentPreset } : {}),
    ...(typeof row.permission === 'string' ? { permission: row.permission as TaskPermission } : {}),
    ...(typeof row.permissionConfirmedAt === 'number' ? { permissionConfirmedAt: row.permissionConfirmedAt } : {}),
  }
}

function applyPatch(task: TaskRecord, patch: TaskUpdatePatch, now: number): TaskRecord {
  const next: TaskRecord = { ...task, updatedAt: now }
  if (patch.title !== undefined) next.title = patch.title.trim()
  if (patch.prompt !== undefined) next.prompt = patch.prompt
  if (patch.workspaceId !== undefined) { if (!patch.workspaceId) delete next.workspaceId; else next.workspaceId = patch.workspaceId }
  if (patch.agentPreset !== undefined) { if (!patch.agentPreset) delete next.agentPreset; else next.agentPreset = patch.agentPreset }
  if (patch.permission !== undefined) {
    if (patch.permission === null) delete next.permission
    else next.permission = patch.permission
    if (patch.permission !== task.permission) delete next.permissionConfirmedAt
  }
  if (patch.schedule !== undefined) next.schedule = armSchedule(patch.schedule, now)
  return next
}

export interface AppliedAction { snapshot: TasksSnapshot; openedRun?: { taskId: string; executionId: string; trigger: 'cron' | 'manual' } }
export interface TasksLedgerOptions { sessionDefaultPermission?: TaskPermission; maxInflightExecutions?: number; now?: () => number }

export class TasksLedger {
  private document: LedgerDocument
  private readonly listeners = new Set<() => void>()
  private readonly lockPath: string
  private readonly now: () => number
  private readonly sessionDefaultPermission: TaskPermission
  private readonly maxInflightExecutions: number
  private disposed = false
  private lease: HomeFileLease | undefined
  private lockIdentity: string | undefined

  constructor(readonly filePath: string, options: TasksLedgerOptions = {}) {
    this.lockPath = `${filePath}.lock`
    this.now = options.now ?? Date.now
    this.sessionDefaultPermission = options.sessionDefaultPermission ?? DEFAULT_SESSION_PERMISSION
    this.maxInflightExecutions = options.maxInflightExecutions ?? DEFAULT_MAX_INFLIGHT_EXECUTIONS
    this.acquireLock()
    try { this.document = this.load() } catch (error) { this.dispose(); throw error }
  }

  private acquireLock(): void {
    mkdirSync(dirname(this.filePath), { recursive: true })
    const lease = tryAcquireHomeFileLeaseSync(this.filePath)
    if (lease === undefined) throw new LedgerLockedError(this.readLockHolder() ?? 0, this.lockPath)
    try {
      const prior = this.readLockText()
      if (prior !== undefined) {
        const holderPid = this.readLockHolder()
        let releasedSqliteOwner = false
        try {
          const metaText = prior.split('\n')[1]
          if (metaText !== undefined) {
            const meta = JSON.parse(metaText) as { host?: unknown; lease?: unknown; token?: unknown }
            if (meta.host !== hostname() || meta.lease !== 'sqlite-v1' || typeof meta.token !== 'string' || !/^[0-9a-f-]{36}$/.test(meta.token)) {
              throw new LedgerLockedError(holderPid ?? 0, this.lockPath)
            }
            releasedSqliteOwner = true
          }
        } catch { throw new LedgerLockedError(holderPid ?? 0, this.lockPath) }
        if (!releasedSqliteOwner && (holderPid === undefined || processAlive(holderPid))) throw new LedgerLockedError(holderPid ?? 0, this.lockPath)
        unlinkSync(this.lockPath)
      }
      const identity = `${process.pid}\n${JSON.stringify({ host: hostname(), token: randomUUID(), lease: 'sqlite-v1' })}`
      const fd = openSync(this.lockPath, 'wx', 0o600)
      try { writeFileSync(fd, identity, 'utf8') } finally { closeSync(fd) }
      this.lockIdentity = identity
      this.lease = lease
    } catch (error) { lease.dispose(); throw error }
  }

  private readLockText(): string | undefined {
    try { return readFileSync(this.lockPath, 'utf8') }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e }
  }

  private readLockHolder(): number | undefined {
    const first = this.readLockText()?.split('\n')[0]
    if (first === undefined || !/^[1-9][0-9]*$/.test(first)) return undefined
    const pid = Number(first)
    return Number.isSafeInteger(pid) ? pid : undefined
  }

  private assertOwned(): void {
    if (this.lease === undefined || this.lockIdentity !== this.readLockText()) {
      throw new TaskActionError(503, 'TASKS_LEDGER_LOCK_LOST', 'task ledger writer lease is no longer owned; restart after reconciling the owner')
    }
  }

  private quarantine(fresh: LedgerDocument, reason: string, logDetail?: unknown): LedgerDocument {
    const target = `${this.filePath}.corrupt-${this.now()}`
    try { renameSync(this.filePath, target) } catch { /* fall through to empty ledger */ }
    if (logDetail !== undefined) console.error(`[dsh-trading/tasks] ledger ${reason}, quarantined to ${target}:`, logDetail)
    else console.error(`[dsh-trading/tasks] ledger ${reason}, quarantined to ${target}`)
    fresh.scheduler.error = `ledger ${reason === 'corrupted' ? 'was corrupted' : reason}; quarantined and restarted empty`
    return fresh
  }

  private load(): LedgerDocument {
    const fresh: LedgerDocument = { schemaVersion: TASKS_SCHEMA_VERSION, revision: 0, tasks: [], scheduler: { timeZone: timeZone() }, recentRequests: [] }
    if (!existsSync(this.filePath)) return fresh
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) }
    catch (error) { return this.quarantine(fresh, 'corrupted', error) }
    const row = parsed as Record<string, unknown>
    if (row?.schemaVersion !== TASKS_SCHEMA_VERSION || !Array.isArray(row?.tasks)) return this.quarantine(fresh, 'schemaVersion unknown')
    const warnings: string[] = []
    const tasks = (row.tasks as unknown[]).map(item => normalizeTask(item, warnings)).filter((item): item is TaskRecord => item !== undefined)
    for (const message of warnings) console.warn('[dsh-trading/tasks] ledger load:', message)
    const lastTickAt = (row.scheduler as Record<string, unknown> | undefined)?.lastTickAt
    return {
      schemaVersion: TASKS_SCHEMA_VERSION,
      revision: typeof row.revision === 'number' ? row.revision : 0,
      tasks,
      scheduler: { timeZone: timeZone(), ...(typeof lastTickAt === 'number' ? { lastTickAt } : {}) },
      recentRequests: Array.isArray(row.recentRequests)
        ? (row.recentRequests as Array<{ requestId?: unknown; fingerprint?: unknown }>)
            .filter((i): i is { requestId: string; fingerprint: string } => typeof i?.requestId === 'string' && typeof i?.fingerprint === 'string')
            .map(({ requestId, fingerprint }) => ({ requestId, fingerprint }))
        : [],
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    try { if (this.lockIdentity !== undefined && this.readLockText() === this.lockIdentity) unlinkSync(this.lockPath) }
    catch { /* keep unreadable marker */ }
    finally { this.lease?.dispose(); this.lease = undefined }
  }

  snapshot(): TasksSnapshot {
    return { schemaVersion: TASKS_SCHEMA_VERSION, revision: this.document.revision, tasks: deepClone(this.document.tasks), scheduler: { ...this.document.scheduler }, sessionDefaultPermission: this.sessionDefaultPermission }
  }

  task(taskId: string): TaskRecord | undefined { return this.document.tasks.find(t => t.id === taskId) }

  execution(taskId: string, executionId: string): ExecutionRecord | undefined {
    return this.task(taskId)?.executions.find(e => e.id === executionId)
  }

  openExecutions(): Array<{ taskId: string; executionId: string; sessionId: string | undefined; startedAt: number }> {
    const open: Array<{ taskId: string; executionId: string; sessionId: string | undefined; startedAt: number }> = []
    for (const t of this.document.tasks) {
      for (const e of t.executions) if (e.endedAt === undefined) open.push({ taskId: t.id, executionId: e.id, sessionId: e.sessionId, startedAt: e.startedAt })
    }
    return open
  }

  dueTasks(now: number): Array<{ taskId: string; cron: string; nextRunAt: number }> {
    const due: Array<{ taskId: string; cron: string; nextRunAt: number }> = []
    for (const t of this.document.tasks) {
      const s = t.schedule
      if (s?.enabled && s.nextRunAt !== undefined && s.nextRunAt <= now) due.push({ taskId: t.id, cron: s.cron, nextRunAt: s.nextRunAt })
    }
    return due
  }

  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }

  private ensureOpen(): void {
    if (this.disposed) throw new TaskActionError(503, 'TASKS_LEDGER_DISPOSED', 'task ledger is disposed')
  }

  private commit(next: LedgerDocument): void {
    this.ensureOpen()
    this.assertOwned()
    next.revision += 1
    next.recentRequests = next.recentRequests.slice(-MAX_REQUEST_CACHE)
    const tmp = `${this.filePath}.tmp`
    mkdirSync(dirname(this.filePath), { recursive: true })
    const fd = openSync(tmp, 'w')
    try { writeFileSync(fd, JSON.stringify(next), 'utf8'); fsyncSync(fd) } finally { closeSync(fd) }
    renameSync(tmp, this.filePath)
    if (process.platform !== 'win32') { try { chmodSync(this.filePath, 0o600) } catch { /* ignore */ } }
    syncDirectory(dirname(this.filePath))
    this.document = next
    for (const listener of this.listeners) {
      try { listener() } catch (e) { console.error('[dsh-trading/tasks] ledger listener crashed:', e) }
    }
  }

  private mutate(fn: (doc: LedgerDocument) => void): void { const next = deepClone(this.document); fn(next); this.commit(next) }

  private mutateOpenExecution(taskId: string, executionId: string, fn: (exec: ExecutionRecord) => void): void {
    this.mutate(doc => {
      const exec = doc.tasks.find(t => t.id === taskId)?.executions.find(e => e.id === executionId)
      if (exec !== undefined && exec.endedAt === undefined) fn(exec)
    })
  }

  apply(envelope: TasksActionEnvelope): AppliedAction {
    this.ensureOpen()
    const fingerprint = fingerprintOf(envelope.action)
    const cached = this.document.recentRequests.find(i => i.requestId === envelope.requestId)
    if (cached !== undefined) {
      if (cached.fingerprint !== fingerprint) throw new TaskActionError(409, 'TASKS_REQUEST_CONFLICT', `requestId ${envelope.requestId} was already used with a different action`)
      return { snapshot: this.snapshot() }
    }
    const next = deepClone(this.document)
    next.recentRequests.push({ requestId: envelope.requestId, fingerprint })
    const openedRun = this.applyTo(next, envelope.action, this.now())
    this.commit(next)
    return { snapshot: this.snapshot(), ...(openedRun === undefined ? {} : { openedRun }) }
  }

  private applyTo(doc: LedgerDocument, action: TasksAction, now: number): AppliedAction['openedRun'] {
    const requireTask = (id: string): TaskRecord => {
      const t = doc.tasks.find(item => item.id === id)
      if (t === undefined) throw new TaskActionError(404, 'TASKS_NOT_FOUND', `task not found: ${id}`)
      return t
    }
    switch (action.kind) {
      case 'create':
        if (doc.tasks.some(t => t.id === action.id)) throw new TaskActionError(409, 'TASKS_ID_EXISTS', `task id already exists: ${action.id}`)
        doc.tasks.push(taskFromInput(action.id, action.input, now))
        return undefined
      case 'update': {
        const task = requireTask(action.taskId)
        doc.tasks.splice(doc.tasks.indexOf(task), 1, applyPatch(task, action.patch, now))
        return undefined
      }
      case 'delete': {
        const task = requireTask(action.taskId)
        for (const e of task.executions) if (e.endedAt === undefined) { e.endedAt = now; e.result = 'cancelled'; e.error = 'task deleted while running' }
        doc.tasks.splice(doc.tasks.indexOf(task), 1)
        return undefined
      }
      case 'set-schedule': {
        const task = requireTask(action.taskId)
        const current = task.schedule ? { enabled: task.schedule.enabled, cron: task.schedule.cron } : { enabled: false, cron: '' }
        const merged = { ...current, ...action.patch }
        task.schedule = armSchedule({ ...merged, enabled: merged.enabled && merged.cron !== '' }, now)
        task.updatedAt = now
        return undefined
      }
      case 'run': {
        const opened = this.openRunIn(doc, action.taskId, 'manual', now)
        return opened === undefined ? undefined : { ...opened, trigger: 'manual' }
      }
      case 'confirm-permission': {
        const task = requireTask(action.taskId)
        if (permissionPending(task, this.sessionDefaultPermission)) { task.permissionConfirmedAt = now; task.updatedAt = now }
        return undefined
      }
    }
  }

  openRun(taskId: string, trigger: 'cron' | 'manual'): { taskId: string; executionId: string } {
    this.ensureOpen()
    const next = deepClone(this.document)
    const opened = this.openRunIn(next, taskId, trigger, this.now())
    if (opened === undefined) throw new TaskActionError(404, 'TASKS_NOT_FOUND', `task not found: ${taskId}`)
    this.commit(next)
    return opened
  }

  private openRunIn(doc: LedgerDocument, taskId: string, trigger: 'cron' | 'manual', now: number): { taskId: string; executionId: string } | undefined {
    const task = doc.tasks.find(i => i.id === taskId)
    if (task === undefined) return undefined
    if (hasOpenExecution(task)) throw new TaskActionError(409, 'TASKS_ALREADY_RUNNING', `task ${task.title} already has a running execution`)
    if (permissionPending(task, this.sessionDefaultPermission)) throw new TaskActionError(403, 'TASKS_PERMISSION_PENDING', `task ${task.title} awaits permission confirmation; runs are refused`)
    const inflight = countOpenExecutions(doc.tasks)
    if (inflight >= this.maxInflightExecutions) {
      throw new TaskActionError(429, 'TASKS_CAPACITY_EXCEEDED', `global in-flight execution capacity is exhausted (${inflight}/${this.maxInflightExecutions})`)
    }
    const execution: ExecutionRecord = { id: crypto.randomUUID(), sessionId: undefined, startedAt: now, endedAt: undefined, result: undefined, error: undefined, trigger }
    task.executions = retainRecentExecutions([...task.executions, execution])
    task.updatedAt = now
    return { taskId, executionId: execution.id }
  }

  attachSession(taskId: string, executionId: string, sessionId: string): void {
    this.mutateOpenExecution(taskId, executionId, exec => { exec.sessionId = sessionId })
  }

  settleRun(taskId: string, executionId: string, result: 'succeeded' | 'failed' | 'cancelled', error: string | undefined): void {
    this.mutateOpenExecution(taskId, executionId, exec => { exec.endedAt = this.now(); exec.result = result; exec.error = error; delete exec.note })
  }

  noteInspection(taskId: string, executionId: string, note: string | undefined): void {
    if (this.disposed) return
    const current = this.execution(taskId, executionId)
    if (current === undefined || current.endedAt !== undefined || current.note === note) return
    this.mutateOpenExecution(taskId, executionId, exec => { if (note === undefined) delete exec.note; else exec.note = note })
  }

  recordScheduleSkip(taskId: string, triggerPoint: number, reason: TaskSkipReason, at: number): void {
    this.ensureOpen()
    this.mutate(doc => { const s = doc.tasks.find(t => t.id === taskId)?.schedule; if (s) s.lastSkip = { at, triggerPoint, reason } })
  }

  advanceSchedule(taskId: string, triggerPoint: number, now: number): void {
    this.mutate(doc => {
      const s = doc.tasks.find(t => t.id === taskId)?.schedule
      if (s?.enabled && isValidCron(s.cron)) { s.lastTriggeredAt = triggerPoint; s.nextRunAt = nextRunAtMs(s.cron, now) }
    })
  }

  updateScheduler(patch: { lastTickAt?: number; error?: string | undefined }): void {
    if (patch.error === undefined && patch.lastTickAt !== undefined && this.document.scheduler.error === undefined) {
      this.document.scheduler = { timeZone: this.document.scheduler.timeZone, lastTickAt: patch.lastTickAt }
      return
    }
    this.mutate(doc => {
      doc.scheduler = {
        timeZone: doc.scheduler.timeZone,
        ...(patch.lastTickAt === undefined ? {} : { lastTickAt: patch.lastTickAt }),
        ...(patch.error === undefined ? {} : { error: patch.error }),
      }
    })
  }

  reconcileStartup(): void {
    const now = this.now()
    this.mutate(doc => {
      for (const t of doc.tasks) {
        for (const e of t.executions) {
          if (e.endedAt === undefined && e.sessionId === undefined) {
            e.endedAt = now; e.result = 'cancelled'; e.error = 'host restarted before the execution session was created'
          }
        }
      }
    })
  }
}
