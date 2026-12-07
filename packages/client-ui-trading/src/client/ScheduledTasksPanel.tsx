/**
 * Scheduled tasks right-rail panel (host-authoritative actions via /tasks/action + SSE + 15s poll).
 */
import { useCallback, useEffect, useState } from 'react'
import {
  DEFAULT_SESSION_PERMISSION, DEFAULT_TASK_AGENT_PRESET, DEFAULT_TASK_PERMISSION, TASK_PERMISSIONS,
  isValidCron, nextRunAtMs, permissionPending,
  type NewTaskInput, type TaskPermission, type TaskRecord, type TasksAction, type TasksSnapshot,
} from '@dshtrading/api'
import { subscribeTradingEvents } from './api.ts'
import type { MarketLocaleKey } from './contract.ts'
import { fetchTasksMeta, fetchTasksSnapshot, postTaskAction, type TasksMeta } from './tasks-api.ts'
import { cx } from './ui-kit.tsx'
import css from './session-rail.module.css'

type Translate = (key: MarketLocaleKey) => string

export interface ScheduledTasksPanelProps {
  t: Translate
  openSession(sessionId: string): void
  close(): void
}

const SKIP_REASON_KEY = {
  'permission-pending': 'tasks.skip.permission-pending',
  capacity: 'tasks.skip.capacity',
  'already-running': 'tasks.skip.already-running',
  'registry-unavailable': 'tasks.skip.registry-unavailable',
  'gateway-unavailable': 'tasks.skip.gateway-unavailable',
} as const satisfies Record<string, MarketLocaleKey>

const CRON_PRESETS: ReadonlyArray<readonly [string, MarketLocaleKey]> = [
  ['0 9 * * *', 'tasks.preset.daily9'], ['0 * * * *', 'tasks.preset.hourly'],
  ['*/10 * * * *', 'tasks.preset.tenMin'], ['0 9 * * 1', 'tasks.preset.weeklyMon9'],
]

const TIME_FORMAT = new Intl.DateTimeFormat(undefined, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
const fmtTime = (ts: number | undefined): string => (ts === undefined ? '—' : TIME_FORMAT.format(new Date(ts)))

export function ScheduledTasksPanel({ t, openSession, close }: ScheduledTasksPanelProps) {
  const [snapshot, setSnapshot] = useState<TasksSnapshot | null>(null)
  const [meta, setMeta] = useState<TasksMeta | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [editing, setEditing] = useState<'new' | TaskRecord | null>(null)
  const [expanded, setExpanded] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const reload = useCallback(async (): Promise<void> => {
    try {
      const [snap, m] = await Promise.all([fetchTasksSnapshot(), fetchTasksMeta()])
      setSnapshot(snap); setMeta(m); setLoadError(false)
    } catch { setLoadError(true) }
  }, [])

  useEffect(() => {
    void reload()
    const unsub = subscribeTradingEvents({ tasks: () => { void reload() } })
    const timer = setInterval(() => { void reload() }, 15_000)
    return () => { unsub(); clearInterval(timer) }
  }, [reload])

  const act = useCallback(async (action: TasksAction): Promise<boolean> => {
    setBusy(true)
    try { setSnapshot(await postTaskAction(action)); setLoadError(false); return true }
    catch { setLoadError(true); return false }
    finally { setBusy(false) }
  }, [])

  const tasks = [...(snapshot?.tasks ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)
  const defaultPermission = snapshot?.sessionDefaultPermission ?? DEFAULT_SESSION_PERMISSION

  return (
    <div className={css.tasksPanel} data-dshtrading-tasks-panel="" role="panel" aria-label={t('tasks.open')}>
      <header className={css.tasksHead}>
        <strong className={css.tasksTitle}>{t('tasks.open')}</strong>
        <span className={css.tasksSpacer} />
        <button type="button" className={css.tasksNewBtn} onClick={() => setEditing('new')} disabled={busy}>{t('tasks.new')}</button>
        <button type="button" className={css.tasksCloseBtn} aria-label={t('tasks.close')} title={t('tasks.close')} onClick={close}>×</button>
      </header>
      <div className={css.tasksBody}>
        {loadError && <p className={css.tasksError}>{t('tasks.loadFailed')}</p>}
        {editing !== null ? (
          <TaskEditor t={t} meta={meta} task={editing === 'new' ? undefined : editing} onDone={() => { setEditing(null); void reload() }} onCancel={() => setEditing(null)} />
        ) : tasks.length === 0 ? (
          <div className={css.tasksEmpty}><p>{t('tasks.empty')}</p><p className={css.tasksEmptyHint}>{t('tasks.emptyHint')}</p></div>
        ) : (
          <ul className={css.taskList}>
            {tasks.map(task => {
              const pendingPerm = permissionPending(task, defaultPermission)
              const running = task.executions.some(e => e.endedAt === undefined)
              return (
                <li key={task.id} className={css.taskItem}>
                  <div className={css.taskRowTop}>
                    <span className={css.taskTitle} title={task.prompt}>{task.title}</span>
                    {task.schedule !== undefined && (
                      <button
                        type="button" className={css.taskToggle} data-on={task.schedule.enabled ? 'true' : undefined} disabled={busy}
                        onClick={() => { void act({ kind: 'set-schedule', taskId: task.id, patch: { enabled: !task.schedule?.enabled } }) }}
                      >
                        {t(task.schedule.enabled ? 'tasks.action.disable' : 'tasks.action.enable')}
                      </button>
                    )}
                  </div>
                  <div className={css.taskMeta}>
                    {task.schedule === undefined ? <span>{t('tasks.schedule.manualOnly')}</span> : (
                      <>
                        <span className={css.taskChip}>{task.schedule.cron}</span>
                        {task.schedule.enabled && task.schedule.nextRunAt !== undefined && <span>{t('tasks.schedule.nextRun')} {fmtTime(task.schedule.nextRunAt)}</span>}
                      </>
                    )}
                    {task.schedule?.lastSkip !== undefined && (
                      <span className={css.badgePending} title={`${fmtTime(task.schedule.lastSkip.triggerPoint)} ${t(SKIP_REASON_KEY[task.schedule.lastSkip.reason])}`}>
                        {`${t('tasks.skip.label')} ${t(SKIP_REASON_KEY[task.schedule.lastSkip.reason])}`}
                      </span>
                    )}
                    {pendingPerm && <span className={css.badgePending}>{t('tasks.permission.pending')}</span>}
                    {running && <span className={css.badgeRunning}>{t('tasks.action.running')}</span>}
                  </div>
                  {pendingPerm && (
                    <button type="button" className={css.confirmBtn} disabled={busy} onClick={() => { void act({ kind: 'confirm-permission', taskId: task.id }) }}>
                      {t('tasks.permission.confirm')}
                    </button>
                  )}
                  <div className={css.taskActions}>
                    <button type="button" className={css.miniBtn} disabled={busy || pendingPerm || running} onClick={() => { void act({ kind: 'run', taskId: task.id }) }}>{t('tasks.action.run')}</button>
                    <button type="button" className={css.miniBtn} disabled={busy} onClick={() => setEditing(task)}>{t('tasks.action.edit')}</button>
                    <button type="button" className={css.miniBtn} onClick={() => setExpanded(expanded === task.id ? null : task.id)}>{t('tasks.action.history')}</button>
                    <button type="button" className={css.miniBtnDanger} disabled={busy} onClick={() => { if (window.confirm(t('tasks.action.deleteConfirm'))) void act({ kind: 'delete', taskId: task.id }) }}>{t('tasks.action.delete')}</button>
                  </div>
                  {expanded === task.id && (
                    <ul className={css.execList}>
                      {task.executions.length === 0 ? <li className={css.execRow}>—</li> : [...task.executions].slice(-5).reverse().map(ex => (
                        <li key={ex.id} className={css.execRow}>
                          <span>{fmtTime(ex.startedAt)}</span>
                          <span>{t(ex.trigger === 'cron' ? 'tasks.exec.trigger.cron' : 'tasks.exec.trigger.manual')}</span>
                          <span className={ex.endedAt === undefined ? css.badgeRunning : ex.result === 'succeeded' ? css.badgeOk : css.badgeFail}>
                            {t(ex.endedAt === undefined ? 'tasks.exec.running' : ex.result === 'succeeded' ? 'tasks.exec.succeeded' : ex.result === 'failed' ? 'tasks.exec.failed' : 'tasks.exec.cancelled')}
                          </span>
                          {ex.error !== undefined && <span className={css.execError} title={ex.error}>{ex.error}</span>}
                          {ex.note !== undefined && <span className={css.execError} title={ex.note}>{ex.note}</span>}
                          {ex.sessionId !== undefined && ex.endedAt !== undefined && (
                            <button type="button" className={css.miniBtn} onClick={() => openSession(ex.sessionId ?? '')}>{t('tasks.exec.openSession')}</button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </div>
    </div>
  )
}

function TaskEditor({ t, meta, task, onDone, onCancel }: { t: Translate; meta: TasksMeta | null; task: TaskRecord | undefined; onDone(): void; onCancel(): void }) {
  const [title, setTitle] = useState(task?.title ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [scheduleEnabled, setScheduleEnabled] = useState(task?.schedule?.enabled ?? true)
  const [cron, setCron] = useState(task?.schedule?.cron ?? '0 9 * * *')
  const [workspaceId, setWorkspaceId] = useState(task?.workspaceId ?? '')
  const [agentPreset, setAgentPreset] = useState(task === undefined ? DEFAULT_TASK_AGENT_PRESET : task.agentPreset ?? '')
  const [permission, setPermission] = useState<string>(task === undefined ? DEFAULT_TASK_PERMISSION : task.permission ?? '')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)

  const cronValid = isValidCron(cron)
  const nextRun = scheduleEnabled && cronValid ? nextRunAtMs(cron, Date.now()) : undefined
  const titleValid = title.trim() !== ''

  const save = async (): Promise<void> => {
    if (!titleValid || !cronValid || busy) return
    setBusy(true); setError(undefined)
    const schedule = { enabled: scheduleEnabled, cron }
    try {
      if (task === undefined) {
        const input: NewTaskInput = {
          title: title.trim(), prompt, schedule,
          ...(workspaceId !== '' ? { workspaceId } : {}),
          ...(agentPreset !== '' ? { agentPreset } : {}),
          ...(permission !== '' ? { permission: permission as TaskPermission } : {}),
        }
        await postTaskAction({ kind: 'create', id: crypto.randomUUID(), input })
      } else {
        await postTaskAction({
          kind: 'update', taskId: task.id,
          patch: {
            title: title.trim(), prompt, schedule,
            workspaceId: workspaceId === '' ? null : workspaceId,
            agentPreset: agentPreset === '' ? null : agentPreset,
            permission: permission === '' ? null : permission as TaskPermission,
          },
        })
      }
      onDone()
    } catch { setError(t('tasks.saveFailed')) }
    finally { setBusy(false) }
  }

  return (
    <div className={css.taskForm}>
      <label className={css.formLabel}>
        {t('tasks.field.title')}
        <input type="text" className={css.formInput} value={title} placeholder={t('tasks.field.titlePlaceholder')} onChange={e => setTitle(e.target.value)} />
      </label>
      <label className={css.formLabel}>
        {t('tasks.field.prompt')}
        <textarea className={css.formTextarea} value={prompt} placeholder={t('tasks.field.promptPlaceholder')} rows={5} onChange={e => setPrompt(e.target.value)} />
      </label>
      <label className={css.formCheck}>
        <input type="checkbox" checked={scheduleEnabled} onChange={e => setScheduleEnabled(e.target.checked)} />
        <span>{t('tasks.schedule.enable')}</span>
      </label>
      {scheduleEnabled && (
        <>
          <label className={css.formLabel}>
            {t('tasks.schedule.cron')}
            <input type="text" className={cx(css.formInput, !cronValid && css.formInputInvalid)} value={cron} onChange={e => setCron(e.target.value)} />
          </label>
          {!cronValid && <p className={css.formError}>{t('tasks.schedule.cronInvalid')}</p>}
          <label className={css.formLabel}>
            {t('tasks.schedule.presets')}
            <select className={css.formSelect} value="" onChange={e => { if (e.target.value !== '') setCron(e.target.value) }}>
              <option value="">{t('tasks.schedule.presets')}…</option>
              {CRON_PRESETS.map(([expr, key]) => <option key={expr} value={expr}>{t(key)}</option>)}
            </select>
          </label>
          <p className={css.formHint}>{t('tasks.schedule.nextRun')} {nextRun === undefined ? '—' : fmtTime(nextRun)}</p>
        </>
      )}
      <label className={css.formLabel}>
        {t('tasks.field.workspace')}
        <select className={css.formSelect} value={workspaceId} onChange={e => setWorkspaceId(e.target.value)}>
          <option value="">{t('tasks.workspace.default')}</option>
          {(meta?.workspaces ?? []).map(w => <option key={w.id} value={w.id}>{w.name ?? w.id}</option>)}
        </select>
      </label>
      <label className={css.formLabel}>
        {t('tasks.field.agentPreset')}
        <select className={css.formSelect} value={agentPreset} onChange={e => setAgentPreset(e.target.value)}>
          <option value="">{t('tasks.preset.default')}</option>
          {(meta?.agentPresets ?? []).map(p => <option key={p.id} value={p.id}>{p.id}</option>)}
        </select>
      </label>
      <label className={css.formLabel}>
        {t('tasks.field.permission')}
        <select className={css.formSelect} value={permission} onChange={e => setPermission(e.target.value)}>
          <option value="">{`${t('tasks.permission.default')} (${meta === null ? DEFAULT_SESSION_PERMISSION : meta.sessionDefaultPermission})`}</option>
          {TASK_PERMISSIONS.map(item => <option key={item} value={item}>{item}</option>)}
        </select>
      </label>
      {error !== undefined && <p className={css.formError}>{error}</p>}
      <div className={css.formActions}>
        <button type="button" className={css.primaryBtn} disabled={busy || !titleValid || !cronValid} onClick={() => { void save() }}>{t('tasks.action.save')}</button>
        <button type="button" className={css.miniBtn} disabled={busy} onClick={onCancel}>{t('tasks.action.cancel')}</button>
      </div>
    </div>
  )
}
