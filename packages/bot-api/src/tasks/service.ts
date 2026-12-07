/**
 * 右侧栏定时任务——Host 编排服务：cron tick、执行轮询、重启对账、动作应用。
 */
import type { TaskPermission, TaskRecord, TasksActionEnvelope, TaskSkipReason, TasksSnapshot } from '@dshtrading/api'
import { TaskActionError, TasksLedger, type AppliedAction } from './ledger.ts'
import {
  isServiceUnavailable, SessionLaunchError, TasksRunner,
  type AgentRegistryLike, type PeerLike, type SessionCommandDispatcher, type SessionGateway,
} from './runner.ts'

export interface WorkspaceDirectoryLike { list(): readonly { id: string; name?: string; title?: string }[] }
export interface TasksMeta { sessionDefaultPermission: TaskPermission; workspaces: Array<{ id: string; name?: string }>; agentPresets: Array<{ id: string }> }
export interface TradingTasksServiceOptions {
  ledgerPath: string
  gateway: () => SessionGateway | undefined
  commands?: () => SessionCommandDispatcher | undefined
  agents?: () => AgentRegistryLike | undefined
  workspaces?: () => WorkspaceDirectoryLike | undefined
  peer?: () => PeerLike | undefined
  warn?: (message: string, detail: string) => void
  onEvent?: () => void
  sessionDefaultPermission?: TaskPermission
  maxInflightExecutions?: number
  staleExecutionMs?: number
  now?: () => number
  tickMs?: number
  pollMs?: number
}

export const DEFAULT_STALE_EXECUTION_MS = 60 * 60_000
export const MAX_CATCHUP_ATTEMPTS = 3

interface CatchupState { triggerPoint: number; attempts: number; executionId: string; reason?: TaskSkipReason }

const SKIP_BY_CODE: Record<string, TaskSkipReason> = {
  TASKS_PERMISSION_PENDING: 'permission-pending',
  TASKS_CAPACITY_EXCEEDED: 'capacity',
  TASKS_ALREADY_RUNNING: 'already-running',
}
const errorMessage = (e: unknown): string => e instanceof Error ? e.message : String(e)

export class TradingTasksService {
  private readonly ledger: TasksLedger
  private readonly runner: TasksRunner
  private readonly options: TradingTasksServiceOptions
  private readonly tickMs: number
  private readonly pollMs: number
  private readonly staleExecutionMs: number
  private readonly launching = new Set<string>()
  private readonly catchups = new Map<string, CatchupState>()
  private timers: Array<ReturnType<typeof setInterval>> = []
  private tickInFlight = false
  private pollInFlight = false
  private disposed = false
  private readonly warn: (message: string, detail: string) => void
  private presetRosterWarned = false

  constructor(options: TradingTasksServiceOptions) {
    this.options = options
    this.tickMs = options.tickMs ?? 30_000
    this.pollMs = options.pollMs ?? 5_000
    this.staleExecutionMs = options.staleExecutionMs ?? DEFAULT_STALE_EXECUTION_MS
    this.warn = options.warn ?? ((m, d) => { console.warn(m, d) })
    this.ledger = new TasksLedger(options.ledgerPath, {
      ...(options.sessionDefaultPermission === undefined ? {} : { sessionDefaultPermission: options.sessionDefaultPermission }),
      ...(options.maxInflightExecutions === undefined ? {} : { maxInflightExecutions: options.maxInflightExecutions }),
      ...(options.now === undefined ? {} : { now: options.now }),
    })
    this.ledger.subscribe(() => { options.onEvent?.() })
    this.runner = new TasksRunner(
      options.gateway,
      options.commands ?? (() => undefined),
      (options.workspaces as (() => WorkspaceDirectoryLike | undefined) | undefined) ?? (() => undefined),
      options.agents ?? (() => undefined),
      options.peer ?? (() => undefined),
    )
  }

  private now(): number { return this.options.now?.() ?? Date.now() }

  start(): void {
    if (this.disposed || this.timers.length > 0) return
    this.ledger.reconcileStartup()
    const t1 = setInterval(() => { void this.tick() }, this.tickMs)
    const t2 = setInterval(() => { void this.poll() }, this.pollMs)
    t1.unref?.(); t2.unref?.()
    this.timers.push(t1, t2)
    void this.tick()
    void this.poll()
  }

  stop(): void { for (const t of this.timers.splice(0)) clearInterval(t) }
  dispose(): void { this.disposed = true; this.stop(); this.catchups.clear(); this.ledger.dispose() }
  snapshot(): TasksSnapshot { return this.ledger.snapshot() }

  async meta(): Promise<TasksMeta> {
    const snapshot = this.ledger.snapshot()
    let workspaces: Array<{ id: string; name?: string }> = []
    const directory = this.options.workspaces?.()
    if (directory !== undefined) {
      try {
        workspaces = directory.list().map(i => { const n = i.name ?? i.title; return { id: i.id, ...(n === undefined ? {} : { name: n }) } })
      } catch { /* startup window */ }
    }
    const agentPresets: Array<{ id: string }> = []
    if (this.options.gateway() !== undefined) {
      try {
        for (const p of await this.runner.listAgentPresets()) agentPresets.push({ id: p.id })
        this.presetRosterWarned = false
      } catch (error) {
        if (!this.presetRosterWarned) {
          this.presetRosterWarned = true
          this.warn('[trading-tasks] agent preset roster unavailable; the preset dropdown falls back to the deployment default:', errorMessage(error))
        }
      }
    }
    return { sessionDefaultPermission: snapshot.sessionDefaultPermission, workspaces, agentPresets }
  }

  apply(envelope: TasksActionEnvelope): AppliedAction['snapshot'] {
    const applied = this.ledger.apply(envelope)
    if (envelope.action.kind === 'delete') this.catchups.delete(envelope.action.taskId)
    if (applied.openedRun !== undefined) void this.launchTask(applied.openedRun.taskId, applied.openedRun.executionId)
    return applied.snapshot
  }

  private async launchTask(taskId: string, executionId: string, catchup?: { triggerPoint: number; attempts: number }): Promise<void> {
    if (this.launching.has(executionId)) return
    const existing = this.ledger.execution(taskId, executionId)
    if (existing === undefined || existing.endedAt !== undefined || existing.sessionId !== undefined) return
    const task = this.ledger.task(taskId)
    if (task === undefined) return
    this.launching.add(executionId)
    try {
      const sessionId = await this.runner.launch({
        id: task.id, title: task.title, prompt: task.prompt,
        ...(task.workspaceId === undefined ? {} : { workspaceId: task.workspaceId }),
        ...(task.agentPreset === undefined ? {} : { agentPreset: task.agentPreset }),
        ...(task.permission === undefined ? {} : { permission: task.permission }),
      }, executionId)
      this.ledger.attachSession(taskId, executionId, sessionId)
      if (catchup !== undefined) this.consumeTriggerPoint(taskId, catchup.triggerPoint, undefined, this.now())
    } catch (error) {
      if (error instanceof SessionLaunchError) this.ledger.attachSession(taskId, executionId, error.sessionId)
      this.ledger.settleRun(taskId, executionId, 'failed', errorMessage(error))
      if (catchup !== undefined) this.recordCatchupFailure(taskId, executionId, catchup, task, error)
    } finally { this.launching.delete(executionId) }
  }

  private recordCatchupFailure(taskId: string, executionId: string, catchup: { triggerPoint: number; attempts: number }, task: TaskRecord, error: unknown): void {
    const cause = error instanceof SessionLaunchError ? (error as { cause?: unknown }).cause : error
    const reason: TaskSkipReason | undefined = isServiceUnavailable(cause)
      ? 'gateway-unavailable'
      : task.workspaceId !== undefined && this.runner.workspaceRosterUnavailable() ? 'registry-unavailable' : undefined
    if (reason === undefined) { this.consumeTriggerPoint(taskId, catchup.triggerPoint, undefined, this.now()); return }
    const entry = this.catchups.get(taskId)
    if (entry !== undefined && entry.executionId === executionId) this.catchups.set(taskId, { ...entry, reason })
  }

  private consumeTriggerPoint(taskId: string, triggerPoint: number, reason: TaskSkipReason | undefined, now: number): void {
    this.catchups.delete(taskId)
    this.ledger.advanceSchedule(taskId, triggerPoint, now)
    if (reason !== undefined) this.ledger.recordScheduleSkip(taskId, triggerPoint, reason, now)
  }

  private async tick(): Promise<void> {
    if (this.disposed || this.tickInFlight) return
    this.tickInFlight = true
    try {
      const now = this.now()
      for (const due of this.ledger.dueTasks(now)) {
        if (this.ledger.task(due.taskId) === undefined) continue
        let carried = this.catchups.get(due.taskId)
        if (carried !== undefined && carried.triggerPoint !== due.nextRunAt) { this.catchups.delete(due.taskId); carried = undefined }
        if (carried !== undefined) {
          if (this.launching.has(carried.executionId)) continue
          if (carried.attempts >= MAX_CATCHUP_ATTEMPTS) { this.consumeTriggerPoint(due.taskId, due.nextRunAt, carried.reason, now); continue }
        }
        const attempts = (carried?.attempts ?? 0) + 1
        try {
          const opened = this.ledger.openRun(due.taskId, 'cron')
          this.catchups.set(due.taskId, { triggerPoint: due.nextRunAt, attempts, executionId: opened.executionId })
          void this.launchTask(opened.taskId, opened.executionId, { triggerPoint: due.nextRunAt, attempts })
        } catch (error) {
          if (!(error instanceof TaskActionError)) throw error
          this.consumeTriggerPoint(due.taskId, due.nextRunAt, SKIP_BY_CODE[error.code], now)
        }
      }
      this.ledger.updateScheduler({ lastTickAt: this.now(), error: undefined })
    } catch (error) {
      console.error('[dsh-trading/tasks] schedule tick failed:', error)
      try { this.ledger.updateScheduler({ error: errorMessage(error) }) } catch { /* lock lost */ }
    } finally { this.tickInFlight = false }
  }

  private async poll(): Promise<void> {
    if (this.disposed || this.pollInFlight) return
    this.pollInFlight = true
    try {
      const opens = this.ledger.openExecutions()
      const now = this.now()
      const staleSeconds = String(Math.round(this.staleExecutionMs / 1000))
      for (const open of opens) {
        if (open.sessionId === undefined) {
          if (!this.launching.has(open.executionId) && now - open.startedAt >= this.staleExecutionMs) {
            this.ledger.settleRun(open.taskId, open.executionId, 'cancelled', `execution launch never attached a session within ${staleSeconds}s; converged as cancelled (prompt not resent)`)
          }
          continue
        }
        try {
          const inspection = await this.runner.inspect(open.sessionId, open.startedAt)
          if (inspection.outcome !== 'pending') {
            this.ledger.settleRun(open.taskId, open.executionId, inspection.outcome, inspection.outcome === 'succeeded' ? undefined : inspection.error)
          } else if (inspection.historyExhausted === true && now - open.startedAt >= this.staleExecutionMs) {
            this.ledger.settleRun(open.taskId, open.executionId, 'cancelled', `execution session is idle and its complete history records no turn/end; converged as cancelled after ${staleSeconds}s (prompt not resent)`)
          } else {
            this.ledger.noteInspection(open.taskId, open.executionId, inspection.diagnostic)
          }
        } catch (error) {
          this.ledger.noteInspection(open.taskId, open.executionId, 'inspection failed: ' + errorMessage(error))
        }
      }
      this.runner.pruneScanMemos(new Set(opens.map(o => o.sessionId).filter((id): id is string => id !== undefined)))
    } finally { this.pollInFlight = false }
  }
}
