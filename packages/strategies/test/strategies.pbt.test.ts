/**
 * Property-Based Tests for @dshtrading/strategies (A-BATCH-03-STORES-DOMAINS).
 *
 * Covers historical bugs (4):
 * - BUG-071: Built-in screeners (above-ma, ma-bull-align, near-high, volume-breakout, rsi-oversold)
 *            handle arbitrary OHLCV bar arrays (0..600 bars, empty, length 1, flat prices, zero volume)
 *            with strict bounds checks, returning null or finite metrics without ever throwing TypeError.
 * - BUG-072: above-ma and near-high evaluate up to their declared max lookback windows on >= 500 bar
 *            uptrend series without false-negative truncation.
 * - BUG-119: Destructive custom strategy removal archives prior record content to .archive.jsonl
 *            and readArchivedStrategyRecords recovers archived records cleanly.
 * - BUG-120: validateCustomScreenerNode rejects always-null screeners across all 6 scenarios (including 300-bar long series)
 *            and custom screener store archives deleted/overwritten records to .archive.jsonl.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '@dshtrading/test-support/pbt'
import { createFileCustomStrategyStore, readArchivedStrategyRecords } from '../src/custom-fs.ts'
import { createFileCustomScreenerStore } from '../src/custom-screener-fs.ts'
import {
  aboveMaScreener,
  maBullAlignScreener,
  nearHighScreener,
  rsiOversoldScreener,
  screenerParadigms,
  volumeBreakoutScreener,
} from '../src/screeners/index.ts'
import { validateCustomScreenerNode } from '../src/validate-node.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

function defaultParamsOf(params: ReadonlyArray<{ key: string; default: number }>): Record<string, number> {
  return Object.fromEntries(params.map((p) => [p.key, p.default]))
}

describe('strategies screeners and archive property invariants (BUG-071, BUG-072, BUG-119, BUG-120)', () => {
  it('operator verifies all built-in screeners never throw TypeError and always return null or finite metrics across 0..600 bars (BUG-071)', () => {
    // Given arbitrary OHLCV bar arrays of length 0..600 including empty, length-1, flat prices, and zero volume
    const barsCaseArb = gen.oneOf(
      gen.ohlcvBars({ minBars: 0, maxBars: 40 }),
      gen.map(gen.record({ len: gen.int(0, 600), flatPrice: gen.float(1, 500), zeroVol: gen.bool() }), ({ len, flatPrice, zeroVol }) => {
        const base = Date.UTC(2024, 0, 1)
        return Array.from({ length: len }, (_, i) => ({
          openTime: base + i * 86_400_000,
          open: flatPrice,
          high: flatPrice,
          low: flatPrice,
          close: flatPrice,
          volume: zeroVol ? 0 : 1000,
          closeTime: base + (i + 1) * 86_400_000 - 1,
        }))
      }),
    )

    const allScreeners = [
      aboveMaScreener,
      maBullAlignScreener,
      nearHighScreener,
      volumeBreakoutScreener,
      rsiOversoldScreener,
    ]
    expect(screenerParadigms.length).toBeGreaterThanOrEqual(4)

    // When evaluating every screener with default parameters over every generated bar series
    // Then no screener ever throws and every non-null match has strictly finite metrics and non-empty reason
    assertProperty(barsCaseArb, (bars) => {
      for (const scr of allScreeners) {
        const params = defaultParamsOf(scr.params)
        const match = scr.evaluate(bars, params)
        if (match !== null) {
          expect(typeof match.reason).toBe('string')
          expect(match.reason.trim().length).toBeGreaterThan(0)
          for (const [, val] of Object.entries(match.metrics)) {
            expect(typeof val).toBe('number')
            expect(Number.isFinite(val)).toBe(true)
          }
        }
      }
    }, { seed: 0x071a0001, runs: 80, label: 'BUG-071-screener-bounds-safety' })
  })

  it('operator verifies above-ma and near-high evaluate up to max lookback windows on >= 500-bar uptrends without truncation (BUG-072)', () => {
    // Given valid lookback parameters up to each screener's declared max on steady uptrend series >= 500 bars
    const aboveMaPeriodSpec = aboveMaScreener.params.find((p) => p.key === 'period') ?? aboveMaScreener.params[0]!
    const nearHighWindowSpec = nearHighScreener.params.find((p) => p.key === 'window') ?? nearHighScreener.params[0]!

    const caseArb = gen.record({
      maPeriod: gen.int(aboveMaPeriodSpec.min, aboveMaPeriodSpec.max),
      nearHighWindow: gen.int(nearHighWindowSpec.min, nearHighWindowSpec.max),
      extraBars: gen.int(0, 120),
      step: gen.float(0.05, 0.5),
    })

    // When evaluating above-ma and near-high on monotonically rising >= 520-bar series
    // Then both screeners match cleanly without false-negative truncation and output finite positive metrics
    assertProperty(caseArb, ({ maPeriod, nearHighWindow, extraBars, step }) => {
      const length = Math.max(520, maPeriod + 20, nearHighWindow + 20) + extraBars
      const baseTime = Date.UTC(2023, 0, 1)
      const bars = Array.from({ length }, (_, i) => {
        const close = 10 + i * step
        return {
          openTime: baseTime + i * 86_400_000,
          open: close - step * 0.4,
          high: close + step * 0.2,
          low: Math.max(0.01, close - step * 0.6),
          close,
          volume: 10_000 + i * 10,
          closeTime: baseTime + (i + 1) * 86_400_000 - 1,
        }
      })

      const aboveMatch = aboveMaScreener.evaluate(bars, {
        ...defaultParamsOf(aboveMaScreener.params),
        [aboveMaPeriodSpec.key]: maPeriod,
      })
      expect(aboveMatch).not.toBeNull()
      for (const v of Object.values(aboveMatch!.metrics)) expect(Number.isFinite(v)).toBe(true)

      const nearMatch = nearHighScreener.evaluate(bars, {
        ...defaultParamsOf(nearHighScreener.params),
        [nearHighWindowSpec.key]: nearHighWindow,
      })
      expect(nearMatch).not.toBeNull()
      for (const v of Object.values(nearMatch!.metrics)) expect(Number.isFinite(v)).toBe(true)
    }, { seed: 0x072a0001, runs: 50, label: 'BUG-072-screener-long-window' })
  })

  it('operator verifies destructive custom strategy removal archives prior record verbatim to .archive.jsonl (BUG-119)', async () => {
    // Given arbitrary sequences of custom strategy saves followed by archive-enabled removals
    const recordsArb = gen.array(
      gen.record({
        slug: gen.string({ minLength: 2, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
        title: gen.string({ minLength: 1, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 ' }),
        horizon: gen.constantFrom('short' as const, 'swing' as const, 'long' as const),
      }),
      { minLength: 1, maxLength: 6 },
    )

    // When saving custom strategies and calling remove(id, true)
    // Then each removed record is appended to .archive.jsonl and recoverable via readArchivedStrategyRecords
    await assertAsyncProperty(recordsArb, async (specs) => {
      const dir = makeTempDir('strategies-pbt-119-')
      const file = join(dir, 'custom.json')
      const store = createFileCustomStrategyStore(file)

      const saved = specs.map((s, idx) => ({
        id: `strat_${idx}_${s.slug}`,
        title: s.title,
        horizon: s.horizon,
        summary: `Summary ${idx}`,
        paramsJson: '[]',
        computeSource: 'return []',
        createdAt: 1_700_000_000_000 + idx,
      }))

      for (const rec of saved) await store.save(rec)
      expect((await store.list()).length).toBe(saved.length)

      for (const rec of saved) {
        expect(await store.remove(rec.id, true)).toBe(true)
      }
      expect(await store.list()).toEqual([])

      const archived = await readArchivedStrategyRecords(`${file}.archive.jsonl`)
      expect(archived).toEqual(saved)
    }, { seed: 0x119a0001, runs: 20, label: 'BUG-119-strategy-archive' })
  }, 30_000)

  it('operator verifies always-null custom screeners are rejected and destructive screener removals archive to .archive.jsonl (BUG-120)', async () => {
    // Given always-null screener sources and valid screener records for archival
    const alwaysNullArb = gen.constantFrom(
      'return null',
      '(bars) => null',
      'function(bars, params) { return null; }',
      'if (bars.length > 99999) return { metrics: { score: 1 }, reason: "never" }; return null',
    )

    // When validating always-null screeners via validateCustomScreenerNode
    // Then validation ALWAYS returns ok:false rejecting all-null screeners
    await assertAsyncProperty(alwaysNullArb, async (evaluateSource) => {
      const res = await validateCustomScreenerNode({
        id: 'scr.always_null_pbt',
        title: 'Always Null',
        summary: 'Returns null on every bar scenario',
        paramsJson: '[]',
        columnsJson: JSON.stringify([{ key: 'score', label: 'Score', unit: '%' }]),
        evaluateSource,
      })
      expect(res.ok).toBe(false)
      if (!res.ok) expect(res.reason).toContain('null')
    }, { seed: 0x120a0001, runs: 16, label: 'BUG-120-always-null-screener-gate' })

    // Verify custom screener file store archives removed records cleanly to .archive.jsonl
    const dir = makeTempDir('screeners-pbt-120-')
    const file = join(dir, 'custom-screeners.json')
    const screenerStore = createFileCustomScreenerStore(file)
    const rec = {
      id: 'scr.archive_pbt',
      title: 'Archive Test',
      horizon: 'swing' as const,
      summary: 'Archive test screener',
      paramsJson: '[]',
      columnsJson: JSON.stringify([{ key: 'score', label: 'Score' }]),
      evaluateSource: 'return { metrics: { score: 1 }, reason: "hit" }',
      createdAt: 1_700_000_000_000,
    }
    await screenerStore.save(rec)
    expect(await screenerStore.remove(rec.id, true)).toBe(true)
    const archiveLines = readFileSync(`${file}.archive.jsonl`, 'utf8').trim().split('\n')
    expect(archiveLines.length).toBe(1)
    expect(JSON.parse(archiveLines[0]!)).toEqual(rec)
  }, 20_000)
})
