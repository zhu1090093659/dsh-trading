/**
 * Property-Based Tests for @dshtrading/bot-api scheduled tasks (A-BATCH-02-BOT-API-TASKS).
 *
 * Covers historical bugs (8):
 * - BUG-097: Workspace dropdown projection preserves human-readable `title` instead of falling back to UUID.
 * - BUG-141: Idle scheduler heartbeat advances in-memory lastTickAt monotonically with zero disk writes or SSE fanout.
 * - BUG-146: TasksRunner.pruneScanMemos reconciles against active/unsettled session roster, leaving zero deleted keys.
 * - BUG-161: TasksRunner /permission dispatch passes Agent object (not bare sessionId string) per dsh-commands contract.
 * - BUG-261: retainRecentExecutions enforces bounded history preserving open runs; atomic writer lease blocks dual hosts;
 *            ledger commits to disk before publishing subscriber notifications.
 * - BUG-279: Downtime catchup defers when workspaceRegistry.list() throws transient init error without consuming triggerPoint.
 * - BUG-324: TasksRunner gateway calls carry a live in-process owner Peer and GatewayPeerSeat recycles aborted peers.
 * - BUG-348: Calendar-impossible cron expressions (e.g. Feb 31, Apr 31) are rejected at schedule time (TASKS_CRON_INVALID).
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  EXECUTION_HISTORY_LIMIT,
  nextRunAtMs,
  retainRecentExecutions,
  TASK_PERMISSIONS,
  type ExecutionRecord,
} from '@dshtrading/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '@dshtrading/test-support/pbt'
import { LedgerLockedError, TaskActionError, TasksLedger } from '../src/tasks/ledger.ts'
import { GatewayPeerSeat, TasksRunner, type GatewayRequest, type PeerLike, type SessionGateway } from '../src/tasks/runner.ts'
import { TradingTasksService } from '../src/tasks/service.ts'

const tempDirs: string[] = []
const openLedgers: Array<{ dispose(): void }> = []

function makeLedgerPath(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return join(dir, 'ledger-v1.json')
}

afterEach(() => {
  while (openLedgers.length > 0) {
    try { openLedgers.pop()!.dispose() } catch { /* ignore */ }
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('bot-api scheduled tasks property invariants (BUG-097, BUG-141, BUG-146, BUG-161, BUG-261, BUG-279, BUG-324, BUG-348)', () => {
  it('operator verifies tasks metadata preserves workspace title instead of dropping to raw UUID (BUG-097)', async () => {
    // Given arbitrary workspace descriptors with title, name, both, or neither
    const wsArb = gen.array(
      gen.record({
        id: gen.map(gen.string({ minLength: 4, maxLength: 12, alphabet: '0123456789abcdef-' }), (s) => `ws-${s}`),
        title: gen.option(gen.string({ minLength: 1, maxLength: 18, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 -_' }), 0.25),
        name: gen.option(gen.string({ minLength: 1, maxLength: 18, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 -_' }), 0.6),
      }),
      { minLength: 1, maxLength: 10 },
    )

    // When calling TradingTasksService.meta()
    // Then every workspace with title (and no name) surfaces its title as display name rather than undefined/UUID
    const ledgerPath = makeLedgerPath('tasks-pbt-097-')
    let currentWorkspaces: Array<{ id: string; title: string | undefined; name: string | undefined }> = []
    const svc = new TradingTasksService({
      ledgerPath,
      gateway: () => undefined,
      workspaces: () => ({ list: () => currentWorkspaces }),
    })
    openLedgers.push(svc)
    try {
      await assertAsyncProperty(wsArb, async (workspaces) => {
        currentWorkspaces = workspaces
        const meta = await svc.meta()
        expect(meta.workspaces.length).toBe(workspaces.length)
        for (let i = 0; i < workspaces.length; i++) {
          const src = workspaces[i]!
          const out = meta.workspaces[i]!
          expect(out.id).toBe(src.id)
          const expectedName = src.name ?? src.title
          expect(out.name).toBe(expectedName)
        }
      }, { seed: 0x097a0001, runs: 30, label: 'BUG-097-workspace-title' })
    } finally {
      svc.dispose()
    }
  })

  it('operator verifies idle scheduler heartbeats advance in-memory without disk writes or SSE fanout (BUG-141)', () => {
    // Given sequences of monotonically increasing idle heartbeat timestamps
    const ticksArb = gen.array(gen.int(1_000, 120_000), { minLength: 2, maxLength: 20 })

    // When invoking ledger.updateScheduler({ lastTickAt }) repeatedly with no error transition
    // Then in-memory lastTickAt advances monotonically while disk revision, listener count, and file writes remain 0
    const ledgerPath = makeLedgerPath('tasks-pbt-141-')
    const ledger = new TasksLedger(ledgerPath)
    openLedgers.push(ledger)
    try {
      // Seed initial persisted state so file exists on disk
      ledger.apply({
        requestId: 'req-init',
        action: { kind: 'create', id: 'task-idle', input: { title: 'Idle check', prompt: 'noop' } },
      })
      const baselineRev = ledger.snapshot().revision
      const baselineMtime = statSync(ledgerPath).mtimeMs
      let notifyCount = 0
      ledger.subscribe(() => { notifyCount += 1 })

      let ts = Date.UTC(2026, 9, 1, 9, 0, 0)
      assertProperty(ticksArb, (deltas) => {
        for (const d of deltas) {
          ts += d
          ledger.updateScheduler({ lastTickAt: ts, error: undefined })
          expect(ledger.snapshot().scheduler.lastTickAt).toBe(ts)
        }

        expect(ledger.snapshot().revision).toBe(baselineRev)
        expect(notifyCount).toBe(0)
        expect(statSync(ledgerPath).mtimeMs).toBe(baselineMtime)
      }, { seed: 0x141a0001, runs: 25, label: 'BUG-141-idle-heartbeat-no-fsync' })
    } finally {
      ledger.dispose()
    }
  })

  it('operator verifies TasksRunner pruneScanMemos removes memos for deleted settled sessions (BUG-146)', async () => {
    // Given arbitrary sets of session ids scanned while idle (no turn/end) followed by subset deletion
    const caseArb = gen.record({
      total: gen.int(2, 10),
      keepFlags: gen.array(gen.bool(), { minLength: 10, maxLength: 10 }),
    })

    // When populating scanMemos via inspect(), pruning to active subset, and re-inspecting deleted vs kept sessions
    // Then kept sessions stay memoized (zero extra page calls) while pruned sessions re-scan cleanly (memo deleted)
    await assertAsyncProperty(caseArb, async ({ total, keepFlags }) => {
      const sessionIds = Array.from({ length: total }, (_, i) => `sess-${i}`)
      const pageCalls = new Map<string, number>()

      const gateway: SessionGateway = {
        async invoke(req: GatewayRequest) {
          if (req.namespace === 'session' && req.method === 'list') {
            return { items: sessionIds.map((sessionId) => ({ sessionId, running: false })) }
          }
          if (req.namespace === 'session' && req.method === 'page') {
            const addr = (req.args.request as { address: { sessionId: string } }).address.sessionId
            pageCalls.set(addr, (pageCalls.get(addr) ?? 0) + 1)
            return { records: [], hasMore: false }
          }
          return {}
        },
        async stream() {
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'snapshot', cursor: 10, records: [], hasMore: true }
            },
          }
        },
      }

      const runner = new TasksRunner(() => gateway)
      // Populate memo for every session
      for (const sid of sessionIds) {
        const res = await runner.inspect(sid, 100)
        expect(res.outcome).toBe('pending')
        expect(pageCalls.get(sid)).toBe(1)
      }

      // Prune memos against active subset
      const active = new Set(sessionIds.filter((_, idx) => keepFlags[idx]))
      runner.pruneScanMemos(active)

      // Re-inspect every session at same cursor=10: active hits memo (still 1 page call), pruned misses memo (2 page calls)
      for (const sid of sessionIds) {
        await runner.inspect(sid, 100)
        expect(pageCalls.get(sid)).toBe(active.has(sid) ? 1 : 2)
      }
    }, { seed: 0x146a0001, runs: 30, label: 'BUG-146-prune-scan-memos' })
  })

  it('operator verifies TasksRunner dispatches /permission with Agent object matching dsh-commands contract (BUG-161)', async () => {
    // Given all task permission levels and generated task ids/titles/prompts
    const caseArb = gen.record({
      permission: gen.constantFrom(...TASK_PERMISSIONS),
      execId: gen.string({ minLength: 3, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
      title: gen.string({ minLength: 1, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 ' }),
    })

    // When TasksRunner.launch executes with a pinned permission
    // Then commands.execute receives the live Agent object (never a bare string sessionId) and exact `/permission <perm>` line
    await assertAsyncProperty(caseArb, async ({ permission, execId, title }) => {
      const fakeAgent = { id: `agent-session-${execId}`, kind: 'live-agent' }
      const commandCalls: Array<{ agent: unknown; line: string; attachments: readonly unknown[]; signal: AbortSignal }> = []
      const gateway: SessionGateway = {
        async invoke(req) {
          if (req.namespace === 'session' && req.method === 'create') {
            return { sessionId: `session-${execId}` }
          }
          return {}
        },
      }
      const runner = new TasksRunner(
        () => gateway,
        () => ({
          async execute(agent, line, attachments, signal) {
            commandCalls.push({ agent, line, attachments, signal })
            return { result: { kind: 'success' } }
          },
        }),
        undefined,
        () => ({ get: (sid) => (sid === `session-${execId}` ? fakeAgent : undefined) }),
      )

      const sid = await runner.launch(
        { id: `t-${execId}`, title, prompt: 'run check', permission },
        execId,
      )
      expect(sid).toBe(`session-${execId}`)
      expect(commandCalls.length).toBe(1)
      expect(commandCalls[0]!.agent).toBe(fakeAgent)
      expect(typeof commandCalls[0]!.agent).toBe('object')
      expect(commandCalls[0]!.line).toBe(`/permission ${permission}`)
      expect(commandCalls[0]!.attachments).toEqual([])
      expect(commandCalls[0]!.signal).toBeInstanceOf(AbortSignal)
    }, { seed: 0x161a0001, runs: 40, label: 'BUG-161-permission-agent-contract' })
  })

  it('operator verifies execution history cap, atomic writer lock exclusion, and post-commit publish ordering (BUG-261)', () => {
    // Given arbitrary execution history arrays mixing settled and open runs
    const historyArb = gen.array(
      gen.record({
        isOpen: gen.bool(0.15),
        trigger: gen.constantFrom('cron' as const, 'manual' as const),
      }),
      { minLength: 0, maxLength: 60 },
    )

    // When pruning via retainRecentExecutions and committing ledger updates
    // Then open runs are never dropped, total length stays bounded by max(EXECUTION_HISTORY_LIMIT, openCount),
    // dual live ledgers fail with LedgerLockedError, and subscribers observe already-persisted disk bytes
    assertProperty(historyArb, (items) => {
      const records: ExecutionRecord[] = items.map((item, idx) => ({
        id: `exec-${idx}`,
        sessionId: `sess-${idx}`,
        startedAt: 1_000 + idx * 10,
        endedAt: item.isOpen ? undefined : 1_005 + idx * 10,
        result: item.isOpen ? undefined : 'succeeded',
        error: undefined,
        trigger: item.trigger,
      }))
      const openIds = records.filter((r) => r.endedAt === undefined).map((r) => r.id)
      const retained = retainRecentExecutions(records)

      expect(retained.length).toBeLessThanOrEqual(Math.max(EXECUTION_HISTORY_LIMIT, openIds.length))
      for (const openId of openIds) {
        expect(retained.some((r) => r.id === openId)).toBe(true)
      }
      if (records.length <= EXECUTION_HISTORY_LIMIT) {
        expect(retained.map((r) => r.id)).toEqual(records.map((r) => r.id))
      }
    }, { seed: 0x261a0001, runs: 80, label: 'BUG-261-execution-history-cap' })

    // Verify dual-holder exclusion and commit-before-notify invariant
    const ledgerPath = makeLedgerPath('tasks-pbt-261-')
    const primary = new TasksLedger(ledgerPath)
    openLedgers.push(primary)
    try {
      expect(() => new TasksLedger(ledgerPath)).toThrow(LedgerLockedError)

      let diskRevisionSeenInListener = -1
      primary.subscribe(() => {
        const disk = JSON.parse(readFileSync(ledgerPath, 'utf8')) as { revision: number }
        diskRevisionSeenInListener = disk.revision
      })
      primary.apply({
        requestId: 'req-publish-order',
        action: { kind: 'create', id: 'task-pub', input: { title: 'Pub order', prompt: 'check' } },
      })
      expect(diskRevisionSeenInListener).toBe(primary.snapshot().revision)
    } finally {
      primary.dispose()
    }
  })

  it('operator verifies downtime catchup defers on transient workspace registry errors without silently consuming trigger (BUG-279)', async () => {
    // Given a scheduled task whose triggerPoint is already due while workspaceRegistry.list() throws transient init errors
    const caseArb = gen.record({
      wsId: gen.map(gen.string({ minLength: 3, maxLength: 8, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }), (s) => `ws-${s}`),
      title: gen.string({ minLength: 2, maxLength: 14, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 ' }),
    })

    // When ticking while workspaceRegistry is unavailable (throwing), then recovering workspaceRegistry and ticking again
    // Then the due triggerPoint is NOT consumed during outage and launches cleanly once workspaceRegistry recovers
    vi.useFakeTimers()
    try {
      await assertAsyncProperty(caseArb, async ({ wsId, title }) => {
        const ledgerPath = makeLedgerPath('tasks-pbt-279-')
        let clock = Date.UTC(2026, 9, 1, 9, 0, 0)
        let registryHealthy = false
        let gatewayHealthy = false
        const createdSessions: string[] = []

        const svc = new TradingTasksService({
          ledgerPath,
          now: () => clock,
          tickMs: 60_000,
          pollMs: 60_000,
          warn: () => {},
          workspaces: () => ({
            list() {
              if (!registryHealthy) throw new Error('workspace registry still initializing')
              return [{ id: wsId, title: 'Main WS' }]
            },
          }),
          gateway: () => ({
            async invoke(req) {
              if (!gatewayHealthy) {
                throw Object.assign(new Error('gateway booting'), { code: 'service-unavailable' })
              }
              if (req.namespace === 'agentPresets' && req.method === 'list') {
                return { presets: [{ id: 'master' }] }
              }
              if (req.namespace === 'session' && req.method === 'create') {
                const sid = `sess-${createdSessions.length + 1}`
                createdSessions.push(sid)
                return { sessionId: sid }
              }
              return {}
            },
          }),
          commands: () => ({
            async execute() { return { result: { kind: 'success' } } },
          }),
          agents: () => ({ get: () => ({ id: 'agent-ok' }) }),
        })
        openLedgers.push(svc)

        try {
          svc.apply({
            requestId: 'create-279',
            action: {
              kind: 'create',
              id: 'task-279',
              input: {
                title,
                prompt: 'catchup check',
                workspaceId: wsId,
                schedule: { enabled: true, cron: '*/5 * * * *' },
              },
            },
          })
          const initialNextRun = svc.snapshot().tasks[0]!.schedule!.nextRunAt!
          // Advance past triggerPoint while registry & gateway are still booting
          clock = initialNextRun + 1_000

          // Drive private tick() and advance fake timers past probeWorkspace's 5x2s backoff
          await (svc as unknown as { tick(): Promise<void> }).tick()
          await vi.advanceTimersByTimeAsync(15_000)

          // Trigger point must NOT be silently consumed or marked skipped yet
          const midSchedule = svc.snapshot().tasks[0]!.schedule!
          expect(midSchedule.nextRunAt).toBe(initialNextRun)
          expect(midSchedule.lastSkip).toBeUndefined()

          // Recover workspace registry & gateway -> next tick launches and advances schedule
          registryHealthy = true
          gatewayHealthy = true
          await (svc as unknown as { tick(): Promise<void> }).tick()
          await vi.advanceTimersByTimeAsync(1_000)

          expect(createdSessions.length).toBe(1)
          const finalSchedule = svc.snapshot().tasks[0]!.schedule!
          expect(finalSchedule.lastTriggeredAt).toBe(initialNextRun)
          expect(finalSchedule.nextRunAt!).toBeGreaterThan(initialNextRun)
        } finally {
          svc.dispose()
        }
      }, { seed: 0x279a0001, runs: 10, label: 'BUG-279-downtime-catchup-defer' })
    } finally {
      vi.useRealTimers()
    }
  })

  it('operator verifies gateway calls carry live in-process owner Peer and GatewayPeerSeat recycles aborted peers (BUG-324)', async () => {
    // Given sequences of peer aborts and gateway invocations
    const seqArb = gen.array(gen.bool(), { minLength: 1, maxLength: 10 })

    // When invoking TasksRunner through GatewayPeerSeat across peer abort events
    // Then every gateway request carries a non-aborted PeerLike and disposing aborts/releases the active peer
    await assertAsyncProperty(seqArb, async (abortAfterCall) => {
      let createdCount = 0
      let disposedCount = 0
      const controllers: AbortController[] = []

      const seat = new GatewayPeerSeat(() => ({
        createPeer({ principal }) {
          expect(principal.kind).toBe('owner')
          createdCount += 1
          const ac = new AbortController()
          controllers.push(ac)
          return {
            signal: ac.signal,
            dispose() {
              disposedCount += 1
              ac.abort()
            },
          }
        },
      }))

      const seenPeers: Array<PeerLike | undefined> = []
      const gateway: SessionGateway = {
        async invoke(req) {
          seenPeers.push(req.peer)
          expect(req.peer).toBeDefined()
          expect(req.peer!.signal.aborted).toBe(false)
          return { presets: [] }
        },
      }
      const runner = new TasksRunner(() => gateway, undefined, undefined, undefined, () => seat.current())

      let expectedCreates = 0
      let needNew = true
      for (const shouldAbort of abortAfterCall) {
        if (needNew) expectedCreates += 1
        await runner.listAgentPresets()
        expect(createdCount).toBe(expectedCreates)
        if (shouldAbort) {
          controllers.at(-1)!.abort()
          needNew = true
        } else {
          needNew = false
        }
      }

      seat.dispose()
      expect(disposedCount).toBeGreaterThanOrEqual(1)
      expect(controllers.at(-1)!.signal.aborted).toBe(true)
    }, { seed: 0x324a0001, runs: 30, label: 'BUG-324-gateway-owner-peer' })
  })

  it('operator verifies calendar-impossible cron expressions are rejected at schedule time (BUG-348)', () => {
    // Given generated 5-field cron expressions combining impossible calendar dates and valid expressions
    const impossibleCrons = [
      '0 0 30 2 *',
      '0 9 31 2 *',
      '30 14 31 4 *',
      '15 8 31 6 *',
      '0 12 31 9 *',
      '45 23 31 11 *',
    ]
    const cronArb = gen.oneOf(
      gen.constantFrom(...impossibleCrons),
      gen.cronExpr({ includeImpossibleDates: true }),
    )
    const baseNow = Date.UTC(2026, 9, 1, 10, 0, 0)

    // When attempting to create or arm a scheduled task with each cron expression
    // Then whenever nextRunAtMs(expr, now) is undefined, TasksLedger rejects with 400 TASKS_CRON_INVALID and stores no dead enabled task
    const ledgerPath = makeLedgerPath('tasks-pbt-348-')
    const ledger = new TasksLedger(ledgerPath, { now: () => baseNow })
    openLedgers.push(ledger)
    let runSeq = 0
    try {
      assertProperty(cronArb, (expr) => {
        runSeq += 1
        const beforeCount = ledger.snapshot().tasks.length
        const expectedNext = nextRunAtMs(expr, baseNow)
        if (expectedNext === undefined) {
          let errCode: string | undefined
          let errStatus: number | undefined
          try {
            ledger.apply({
              requestId: `req-bad-cron-${runSeq}`,
              action: {
                kind: 'create',
                id: `dead-task-${runSeq}`,
                input: { title: 'Dead cron', prompt: 'never', schedule: { enabled: true, cron: expr } },
              },
            })
          } catch (err) {
            if (err instanceof TaskActionError) {
              errCode = err.code
              errStatus = err.status
            }
          }
          expect(errStatus).toBe(400)
          expect(errCode).toBe('TASKS_CRON_INVALID')
          expect(ledger.snapshot().tasks.length).toBe(beforeCount)
        } else {
          const taskId = `live-task-${runSeq}`
          const applied = ledger.apply({
            requestId: `req-good-cron-${runSeq}`,
            action: {
              kind: 'create',
              id: taskId,
              input: { title: 'Live cron', prompt: 'fires', schedule: { enabled: true, cron: expr } },
            },
          })
          const task = applied.snapshot.tasks.find((t) => t.id === taskId)!
          expect(task.schedule?.enabled).toBe(true)
          expect(task.schedule?.nextRunAt).toBe(expectedNext)
          expect(task.schedule!.nextRunAt!).toBeGreaterThan(baseNow)
        }
      }, { seed: 0x348a0001, runs: 45, label: 'BUG-348-impossible-cron-rejected' })
    } finally {
      ledger.dispose()
    }
  })
})
