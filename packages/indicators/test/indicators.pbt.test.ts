/**
 * Property-Based Tests for @dshtrading/indicators (A-BATCH-03-STORES-DOMAINS).
 *
 * Covers historical bugs (8):
 * - BUG-035: Node VM execution timeout halts infinite loops and throwing custom indicators cleanly with ok:false.
 * - BUG-092: indicator_activate, indicator_deactivate, and indicator_author(activate:true) fire chart change callbacks consistently.
 * - BUG-118: Re-authoring preserves surviving symbolParams overrides re-clamped to updated [min,max] bounds; half-specified market/symbol rejected.
 * - BUG-139: trialTimeoutMs is injectable through validateCustomIndicatorNode/Async and headless base patch gates conditional rows.
 * - BUG-269: cn-active-buy sub-chart uses exact bar coverage range matching and NEVER forward-fills missing dates.
 * - BUG-306: Library packages keep bare @deepseek-ai/* and @dshtrading/* specifiers in built lib/ (zero lib/node_modules/.pnpm rewrites).
 * - BUG-314: Zero tracked repository files use Windows reserved device basenames (CON/PRN/AUX/NUL/COM1..9/LPT1..9); aux-series.ts exists.
 * - BUG-337: workerComputeRunner starts compute timeout strictly upon receiving phase='start' so slow worker boot never causes false timeout.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { createMemoryChartActivationStore } from '../src/chart-activations.ts'
import { createChartActivationTools } from '../src/chart-tools.ts'
import { createMemoryCustomIndicatorStore } from '../src/custom.ts'
import { presetDefinitions } from '../src/presets.ts'
import { createAuthorIndicatorTool } from '../src/tool.ts'
import { validateCustomIndicatorNode } from '../src/validate-node.ts'
import { validateCustomIndicator, validateCustomIndicatorAsync, workerComputeRunner } from '../src/validate.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const MS_PER_DAY = 86_400_000
const WINDOWS_RESERVED_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i

const VALID_CLOSE_SOURCE = `return [{ key: 'c', kind: 'line', color: '#3b82f6', values: bars.map(b => b.close) }]`

describe('indicators validation, activation, and active-buy invariants (BUG-035, BUG-092, BUG-118, BUG-139, BUG-269, BUG-306, BUG-314, BUG-337)', () => {
  it('operator verifies VM timeout halts infinite loops and honors injectable trialTimeoutMs (BUG-035, BUG-139)', async () => {
    // Given non-terminating loops, throwing indicator scripts, and arbitrary positive injectable trialTimeoutMs values
    const badSources = [
      'while (true) {}',
      'for (;;) {}',
      'throw new Error("boom")',
      'return bars.map(() => { while (true) {} })',
    ] as const

    // When running validateCustomIndicatorNode with a tight timeoutMs on every pathological source
    // Then every pathological script terminates cleanly and returns ok:false with diagnostic reason
    for (const computeSource of badSources) {
      const res = validateCustomIndicatorNode(
        { id: 'bad_ind', title: 'Bad', pane: 'sub', params: [], computeSource },
        { trialTimeoutMs: 25 },
      )
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.reason.length).toBeGreaterThan(0)
    }

    // BUG-139: trialTimeoutMs is forwarded faithfully to custom sync & async runners and honored by validateCustomIndicatorNode
    await assertAsyncProperty(gen.int(50, 5_000), async (customTimeout) => {
      const seenSync: number[] = []
      const syncRes = validateCustomIndicator(
        { id: 'ok_sync', title: 'OkSync', pane: 'main', params: [], computeSource: VALID_CLOSE_SOURCE },
        {
          trialTimeoutMs: customTimeout,
          runner: (_src, bars, _params, timeoutMs) => {
            seenSync.push(timeoutMs)
            return [{ key: 'c', kind: 'line', color: '#3b82f6', values: bars.map((b) => b.close) }]
          },
        },
      )
      expect(syncRes.ok).toBe(true)
      expect(seenSync.every((t) => t === customTimeout)).toBe(true)

      const seenAsync: number[] = []
      const asyncRes = await validateCustomIndicatorAsync(
        { id: 'ok_async', title: 'OkAsync', pane: 'main', params: [], computeSource: VALID_CLOSE_SOURCE },
        {
          trialTimeoutMs: customTimeout,
          runner: async (_src, bars, _params, timeoutMs) => {
            seenAsync.push(timeoutMs)
            return [{ key: 'c', kind: 'line', color: '#3b82f6', values: bars.map((b) => b.close) }]
          },
        },
      )
      expect(asyncRes.ok).toBe(true)
      expect(seenAsync.every((t) => t === customTimeout)).toBe(true)
    }, { seed: 0x139a0001, runs: 25, label: 'BUG-139-injectable-timeout' })

    // Verify real node:vm execution honors generous injectable timeout without busy-runner flakes.
    const nodeRes = validateCustomIndicatorNode(
      { id: 'ok_node', title: 'OkNode', pane: 'main', params: [], computeSource: VALID_CLOSE_SOURCE },
      { trialTimeoutMs: 2_000 },
    )
    expect(nodeRes).toMatchObject({ ok: true })
  })

  it('operator verifies indicator_activate, indicator_deactivate, and indicator_author(activate:true) fire chart callbacks cleanly (BUG-092)', async () => {
    // Given arbitrary sequences of activate, author(activate:true), and deactivate calls
    const seqArb = gen.array(
      gen.constantFrom('activate_ma' as const, 'author_activate' as const, 'deactivate_ma' as const, 'deactivate_custom' as const),
      { minLength: 1, maxLength: 12 },
    )

    // When executing each mutation through the tool factories wired with chart callbacks
    // Then every state-changing operation invokes the chart callback exactly once
    await assertAsyncProperty(seqArb, async (ops) => {
      const customStore = createMemoryCustomIndicatorStore()
      const chartStore = createMemoryChartActivationStore()
      let chartEmits = 0
      let indicatorEmits = 0

      const chartTools = createChartActivationTools({
        customStore,
        chartStore,
        onWritten: () => { chartEmits += 1 },
        onDeleted: () => { chartEmits += 1 },
      })
      const authorTool = createAuthorIndicatorTool({
        store: customStore,
        chartStore,
        onWritten: () => { indicatorEmits += 1 },
        onActivated: () => { chartEmits += 1 },
        trialTimeoutMs: 2_000,
      })

      let expectedChartEmits = 0
      let expectedIndicatorEmits = 0
      for (const op of ops) {
        if (op === 'activate_ma') {
          await chartTools.activate.execute({ id: 'ma' } as never, {} as never)
          expectedChartEmits += 1
        } else if (op === 'author_activate') {
          await authorTool.execute({
            id: 'pbt_ind',
            title: 'PBT Ind',
            pane: 'sub',
            computeSource: VALID_CLOSE_SOURCE,
            activate: true,
          } as never, {} as never)
          expectedIndicatorEmits += 1
          expectedChartEmits += 1
        } else if (op === 'deactivate_ma') {
          await chartTools.deactivate.execute({ id: 'ma' } as never, {} as never)
          expectedChartEmits += 1
        } else {
          await chartTools.deactivate.execute({ id: 'pbt_ind' } as never, {} as never)
          expectedChartEmits += 1
        }
        expect(chartEmits).toBe(expectedChartEmits)
        expect(indicatorEmits).toBe(expectedIndicatorEmits)
      }
    }, { seed: 0x092a0001, runs: 20, label: 'BUG-092-chart-emit-wiring' })
  })

  it('operator verifies re-authoring preserves and re-clamps symbolParams overrides and rejects half-specified scopes (BUG-118)', async () => {
    // Given existing per-symbol overrides and updated [min, max] parameter bounds
    const caseArb = gen.record({
      oldOverrideVal: gen.int(1, 200),
      newMin: gen.int(10, 40),
      newSpan: gen.int(10, 60),
      halfSide: gen.constantFrom('market-only' as const, 'symbol-only' as const),
    })

    // When authoring with activate=true, setting a per-symbol override, and re-authoring with narrowed bounds
    // Then surviving symbolParams keys are retained and clamped strictly inside [newMin, newMax], and half-specified scopes are rejected
    await assertAsyncProperty(caseArb, async ({ oldOverrideVal, newMin, newSpan, halfSide }) => {
      const newMax = newMin + newSpan
      const newDef = Math.floor((newMin + newMax) / 2)
      const customStore = createMemoryCustomIndicatorStore()
      const chartStore = createMemoryChartActivationStore()

      const authorTool = createAuthorIndicatorTool({ store: customStore, chartStore, trialTimeoutMs: 2_000 })
      const chartTools = createChartActivationTools({ customStore, chartStore })

      // 1. Author v1 with wide bounds [1, 200] and activate
      await authorTool.execute({
        id: 'sym_clamp_ind',
        title: 'SymClamp',
        pane: 'sub',
        computeSource: VALID_CLOSE_SOURCE,
        paramsJson: JSON.stringify([{ key: 'period', label: 'P', default: 20, min: 1, max: 200 }]),
        activate: true,
      } as never, {} as never)

      // 2. Write per-symbol override for us:AAPL
      await chartTools.activate.execute({
        id: 'sym_clamp_ind',
        market: 'us',
        symbol: 'AAPL',
        paramsJson: JSON.stringify({ period: oldOverrideVal }),
      } as never, {} as never)

      // 3. Half-specified market or symbol must be rejected cleanly
      const halfResult = await chartTools.activate.execute(
        (halfSide === 'market-only' ? { id: 'sym_clamp_ind', market: 'us' } : { id: 'sym_clamp_ind', symbol: 'AAPL' }) as never,
        {} as never,
      ) as string
      expect(halfResult).toContain('must be supplied together')

      // 4. Re-author v2 with tighter bounds [newMin, newMax] and an added param 'smooth'
      await authorTool.execute({
        id: 'sym_clamp_ind',
        title: 'SymClamp v2',
        pane: 'sub',
        computeSource: VALID_CLOSE_SOURCE,
        paramsJson: JSON.stringify([
          { key: 'period', label: 'P', default: newDef, min: newMin, max: newMax },
          { key: 'smooth', label: 'S', default: 5, min: 2, max: 10 },
        ]),
        activate: true,
      } as never, {} as never)

      const active = (await chartStore.list()).find((i) => i.id === 'sym_clamp_ind')!
      expect(active).toBeDefined()
      const aaplParams = active.symbolParams?.['us:AAPL']
      expect(aaplParams).toBeDefined()
      const expectedClamped = Math.min(newMax, Math.max(newMin, oldOverrideVal))
      expect(aaplParams!.period).toBe(expectedClamped)
      expect(aaplParams!.smooth).toBe(5)
    }, { seed: 0x118a0001, runs: 25, label: 'BUG-118-symbolParams-reclamp' })
  })

  it('operator verifies cn-active-buy matches bar coverage range strictly and never forward-fills missing dates (BUG-269)', () => {
    // Given sorted daily bars and sparse aux-series date subsets with arbitrary missing dates
    const activeBuy = presetDefinitions().find((d) => d.id === 'active-buy')!
    expect(activeBuy).toBeDefined()
    expect(typeof activeBuy.computeAux).toBe('function')

    const caseArb = gen.record({
      numDays: gen.int(2, 30),
      presentMask: gen.array(gen.bool(), { minLength: 30, maxLength: 30 }),
      values: gen.array(gen.float(-50, 50), { minLength: 30, maxLength: 30 }),
    })

    // When invoking activeBuy.computeAux(bars, {}, { 'cn-active-buy': auxPoints })
    // Then present dates output exact values and missing dates output strictly undefined (zero forward-fill)
    assertProperty(caseArb, ({ numDays, presentMask, values }) => {
      const startDay = Date.UTC(2026, 0, 1)
      const bars = Array.from({ length: numDays }, (_, i) => {
        const openTime = startDay + i * MS_PER_DAY
        return { openTime, closeTime: openTime + MS_PER_DAY - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 100 }
      })
      const auxPoints: Array<{ date: number; value: number }> = []
      const expectedByIdx: Array<number | undefined> = []
      for (let i = 0; i < numDays; i++) {
        if (presentMask[i]) {
          const val = values[i]!
          auxPoints.push({ date: startDay + i * MS_PER_DAY, value: val })
          expectedByIdx.push(val)
        } else {
          expectedByIdx.push(undefined)
        }
      }
      if (auxPoints.length === 0) return

      const outputs = activeBuy.computeAux!(bars, {}, { 'cn-active-buy': auxPoints })
      const netSeries = outputs.find((o) => o.key === '净买')!
      const buyShareSeries = outputs.find((o) => o.key === '买占')!
      expect(netSeries.values.length).toBe(numDays)
      expect(buyShareSeries.values.length).toBe(numDays)

      for (let i = 0; i < numDays; i++) {
        const exp = expectedByIdx[i]
        expect(netSeries.values[i]).toBe(exp)
        expect(buyShareSeries.values[i]).toBe(exp === undefined ? undefined : (100 + exp) / 2)
      }
    }, { seed: 0x269a0001, runs: 80, label: 'BUG-269-active-buy-no-forward-fill' })
  })

  it('operator verifies library builds preserve bare specifiers and repository contains zero Windows reserved filenames (BUG-306, BUG-314)', () => {
    // Given built lib/ artifacts of core library packages and all git-tracked paths across the repository
    const libPackages = ['indicators', 'router', 'api', 'dsh-home', 'knowledge', 'holdings', 'watchlist', 'strategies'] as const

    // When checking built artifacts for bare specifiers and scanning tracked files for reserved Windows device names
    // Then zero built files reference node_modules/.pnpm, aux-series.ts exists (aux.ts does not), and zero tracked files match reserved Windows names
    for (const pkg of libPackages) {
      const libDir = join(REPO_ROOT, 'packages', pkg, 'lib')
      expect(existsSync(libDir)).toBe(true)
      const files = readdirSync(libDir).filter((f) => f.endsWith('.js') || f.endsWith('.d.ts'))
      expect(files.length).toBeGreaterThan(0)
      for (const f of files) {
        const content = readFileSync(join(libDir, f), 'utf8')
        expect(content).not.toMatch(/node_modules\/\.pnpm\//)
      }
    }

    // BUG-314: aux-series.ts exists, aux.ts absent, and no tracked file uses Windows reserved device basenames
    expect(existsSync(join(REPO_ROOT, 'packages', 'indicators', 'src', 'aux-series.ts'))).toBe(true)
    expect(existsSync(join(REPO_ROOT, 'packages', 'indicators', 'src', 'aux.ts'))).toBe(false)

    const tracked = execFileSync('git', ['ls-files'], { cwd: REPO_ROOT, encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
    expect(tracked.length).toBeGreaterThan(100)
    const offenders = tracked.filter((relPath) =>
      relPath.split('/').some((seg) => {
        const stem = basename(seg, extname(seg))
        return WINDOWS_RESERVED_RE.test(stem)
      }),
    )
    expect(offenders).toEqual([])
  })

  it('operator verifies workerComputeRunner starts compute timeout strictly after Worker phase=start (BUG-337)', async () => {
    // Given arbitrary worker startup latencies (up to 4000ms) and compute durations (below vs above timeoutMs)
    const caseArb = gen.record({
      startupMs: gen.int(50, 4_000),
      timeoutMs: gen.int(50, 300),
      overrun: gen.bool(),
    })

    // When driving workerComputeRunner with a deterministic fake Worker under fake timers
    // Then slow startup (< 10s boot limit) never triggers false compute timeout, while compute overrun after phase='start' times out
    vi.useFakeTimers()
    const origWorker = (globalThis as Record<string, unknown>).Worker
    const origCreateObjectURL = URL.createObjectURL
    const origRevokeObjectURL = URL.revokeObjectURL
    URL.createObjectURL = () => 'blob:pbt-337'
    URL.revokeObjectURL = () => {}

    try {
      await assertAsyncProperty(caseArb, async ({ startupMs, timeoutMs, overrun }) => {
        let terminated = false
        let activeWorker: {
          emitStart(): void
          emitResult(): void
        } | undefined
        class FakeWorker {
          onmessage: ((e: MessageEvent) => void) | null = null
          onerror: ((e: ErrorEvent) => void) | null = null
          postMessage(): void {
            activeWorker = {
              emitStart: () => {
                if (terminated) return
                this.onmessage?.({ data: { phase: 'start' } } as MessageEvent)
              },
              emitResult: () => {
                if (terminated) return
                this.onmessage?.({ data: { ok: true, result: [{ key: 'ok', kind: 'line', color: '#000', values: [] }] } } as MessageEvent)
              },
            }
          }
          terminate(): void { terminated = true }
        }
        ;(globalThis as Record<string, unknown>).Worker = FakeWorker

        let isSettled = false
        const promise = workerComputeRunner(VALID_CLOSE_SOURCE, [], {}, timeoutMs)
        // Attach rejection handler before advancing timers so Node never emits unhandledRejection
        const settled = promise.then(
          (val) => { isSettled = true; return { ok: true as const, val } },
          (err: unknown) => { isSettled = true; return { ok: false as const, err } },
        )

        // Advance through slow worker boot before phase='start': compute timer MUST NOT fire during boot
        await vi.advanceTimersByTimeAsync(startupMs)
        expect(isSettled).toBe(false)
        expect(terminated).toBe(false)
        activeWorker!.emitStart()

        if (overrun) {
          await vi.advanceTimersByTimeAsync(timeoutMs + 1)
        } else {
          await vi.advanceTimersByTimeAsync(Math.max(1, Math.floor(timeoutMs / 2)))
          activeWorker!.emitResult()
        }
        const outcome = await settled

        expect(terminated).toBe(true)
        if (overrun) {
          expect(outcome.ok).toBe(false)
          if (!outcome.ok) expect(String(outcome.err)).toContain('超时')
        } else {
          expect(outcome.ok).toBe(true)
        }
      }, { seed: 0x337a0001, runs: 25, label: 'BUG-337-worker-start-phase-timeout' })
    } finally {
      ;(globalThis as Record<string, unknown>).Worker = origWorker
      URL.createObjectURL = origCreateObjectURL
      URL.revokeObjectURL = origRevokeObjectURL
      vi.useRealTimers()
    }
  })
})
