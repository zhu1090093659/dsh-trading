/**
 * Property-Based Tests for @dshtrading/holdings (A-BATCH-03-STORES-DOMAINS).
 *
 * Covers historical bugs:
 * - BUG-144: FX getRates deduplicates concurrent in-flight requests per base on TTL expiry and clears failed in-flight entries so retries work.
 * - BUG-260: Whole-table file stores detect on-disk stat signature changes so sibling-instance committed writes are visible immediately.
 * - BUG-263 (holdings_stage half): itemsJson schema declares type:'json' and accepts both JSON string and native array identically.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, gen } from '../../test-support/src/pbt.ts'
import { createFxService, FX_BASES } from '../src/fx.ts'
import { createMemoryHoldingsStore } from '../src/index.ts'
import { createFileHoldingsStore } from '../src/store-fs.ts'
import { createHoldingsStageTool } from '../src/tool.ts'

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

describe('holdings property invariants (BUG-144, BUG-260, BUG-263)', () => {
  it('operator verifies concurrent FX getRates calls deduplicate in-flight upstream requests per base and clear failed promises (BUG-144)', async () => {
    // Given N concurrent callers per base currency with TTL expiry and transient upstream failure recovery
    const caseArb = gen.record({
      base: gen.constantFrom(...FX_BASES),
      concurrency: gen.int(2, 10),
      rateCny: gen.float(0.1, 10),
      rateHkd: gen.float(0.1, 10),
      rateUsd: gen.float(0.1, 10),
    })

    // When firing N concurrent getRates calls on cold/expired cache, then failing once and retrying
    // Then upstream fetchImpl runs exactly once per concurrent wave, all callers get identical rates, and failed wave clears inflight
    await assertAsyncProperty(caseArb, async ({ base, concurrency, rateCny, rateHkd, rateUsd }) => {
      let nowMs = 1_000_000
      let fetchCount = 0
      let shouldFail = false
      let releaseFirst = Promise.withResolvers<void>()

      const fx = createFxService({
        ttlMs: 60_000,
        now: () => nowMs,
        fetchImpl: async () => {
          fetchCount += 1
          await releaseFirst.promise
          if (shouldFail) return { ok: false, status: 503, json: async () => ({}) }
          return {
            ok: true,
            status: 200,
            json: async () => ({ rates: { USD: rateUsd, CNY: rateCny, HKD: rateHkd } }),
          }
        },
      })

      // Wave 1: N concurrent calls on cold cache -> single upstream fetch
      const wave1 = Array.from({ length: concurrency }, () => fx.getRates(base))
      releaseFirst.resolve()
      const results1 = await Promise.all(wave1)
      expect(fetchCount).toBe(1)
      for (const r of results1) {
        expect(r.base).toBe(base)
        expect(r.stale).toBe(false)
        expect(r.rates[base]).toBe(1)
        expect(r.rates).toEqual(results1[0]!.rates)
      }

      // Wave 2: Expire TTL and fail upstream -> falls back to stale cache, clears inflight
      nowMs += 120_000
      shouldFail = true
      releaseFirst = Promise.withResolvers<void>()
      const wave2 = Array.from({ length: concurrency }, () => fx.getRates(base))
      releaseFirst.resolve()
      const results2 = await Promise.all(wave2)
      expect(fetchCount).toBe(2)
      expect(results2.every((r) => r.stale === true)).toBe(true)

      // Wave 3: Upstream recovers -> retry succeeds immediately (proving failed inflight was cleared)
      shouldFail = false
      releaseFirst = Promise.withResolvers<void>()
      const p3 = fx.getRates(base)
      releaseFirst.resolve()
      const res3 = await p3
      expect(fetchCount).toBe(3)
      expect(res3.stale).toBe(false)
    }, { seed: 0x144a0001, runs: 30, label: 'BUG-144-fx-inflight-dedup' })
  })

  it('operator verifies sibling file holdings store writes are immediately visible via disk stat signature check (BUG-260)', async () => {
    // Given two independent file store instances A and B pointed at the same book.json
    const batchArb = gen.array(
      gen.record({
        market: gen.constantFrom('us' as const, 'cn' as const, 'hk' as const, 'crypto' as const),
        symbol: gen.constantFrom('AAPL', '600519.SH', '00700.HK', 'BTCUSDT'),
        size: gen.int(1, 500),
        entryPrice: gen.int(10, 1000),
      }),
      { minLength: 1, maxLength: 5 },
    )

    // When instance A reads, instance B commits new holdings, and instance A reads again
    // Then instance A immediately detects the disk signature change and returns B's exact committed state
    await assertAsyncProperty(batchArb, async (items) => {
      const dir = makeTempDir('holdings-pbt-260-')
      const bookPath = join(dir, 'book.json')
      const storeA = createFileHoldingsStore(bookPath)
      const storeB = createFileHoldingsStore(bookPath)

      // Prime A's in-memory cache
      expect((await storeA.snapshot()).holdings).toEqual([])

      // Sibling instance B commits records
      for (const item of items) {
        await storeB.add(item)
      }
      const expected = await storeB.snapshot()

      // Instance A must see B's writes on its very next read without restart
      const observedByA = await storeA.snapshot()
      expect(observedByA.revision).toBe(expected.revision)
      expect(observedByA.holdings).toEqual(expected.holdings)
    }, { seed: 0x260a0001, runs: 20, label: 'BUG-260-cross-instance-freshness' })
  }, 20_000)

  it('operator verifies holdings_stage accepts both JSON string and native array itemsJson identically (BUG-263)', async () => {
    // Given generated valid holding items passed as either native JS array or serialized JSON string
    const itemsArb = gen.array(
      gen.record({
        market: gen.constantFrom('us' as const, 'cn' as const, 'hk' as const, 'crypto' as const),
        symbol: gen.constantFrom('AAPL', '600519.SH', '00700.HK', 'BTCUSDT'),
        size: gen.int(1, 1000),
        entryPrice: gen.int(5, 500),
      }),
      { minLength: 1, maxLength: 5 },
    )

    // When invoking holdings_stage with raw array vs JSON.stringify(array)
    // Then parameter schema declares type:'json' and both calls stage identical normalized records
    await assertAsyncProperty(itemsArb, async (items) => {
      const storeStr = createMemoryHoldingsStore()
      const storeObj = createMemoryHoldingsStore()
      const toolStr = createHoldingsStageTool(storeStr)
      const toolObj = createHoldingsStageTool(storeObj)

      const props = (toolStr.parameters as { properties?: Record<string, { type?: string }> }).properties ?? {}
      expect(props.itemsJson).toBeDefined()
      // type:'json' compiles to unconstrained JSON Schema (not type:'string'), accepting both arrays and strings
      expect(props.itemsJson!.type).not.toBe('string')

      await toolStr.execute({ itemsJson: JSON.stringify(items) } as never, {} as never)
      await toolObj.execute({ itemsJson: items } as never, {} as never)

      const stagedStr = (await storeStr.snapshot()).staged.map(({ id: _id, importedAt: _imp, updatedAt: _upd, ...rest }) => rest)
      const stagedObj = (await storeObj.snapshot()).staged.map(({ id: _id, importedAt: _imp, updatedAt: _upd, ...rest }) => rest)
      expect(stagedObj).toEqual(stagedStr)
      expect(stagedObj.length).toBe(items.length)
    }, { seed: 0x263a0001, runs: 40, label: 'BUG-263-holdings-itemsJson-dual' })
  })
})
