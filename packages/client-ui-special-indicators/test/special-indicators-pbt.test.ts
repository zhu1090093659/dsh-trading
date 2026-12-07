/**
 * Deterministic property-based regression tests for client-ui-special-indicators.
 * Covers A-BATCH-07 historical bugs: BUG-180, BUG-246, BUG-247.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { createFileCachePersistence } from '../src/cache-file.ts'
import { FinanceClient } from '../src/finance-client.ts'
import { isDataBehind, sectorsDataStale, sentimentDataStale, type SectorsSnapshot, type SentimentSnapshot } from '../src/client/wire.ts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

const dateGen = gen.map(
  gen.tuple(gen.int(2024, 2027), gen.int(1, 12), gen.int(1, 28)),
  ([y, m, d]) => `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
)

describe('client-ui-special-indicators property invariants', () => {
  it('user requesting expired cached indicators gets immediate stale snapshot with single background refresh and survives refresh failure (BUG-180)', async () => {
    // Given arbitrary initial payloads, TTLs, and post-TTL elapsed times
    const swrGen = gen.record({
      score: gen.int(0, 100),
      ttlMs: gen.int(1_000, 120_000),
      overrunMs: gen.int(1, 60_000),
      concurrentReaders: gen.int(2, 5),
    })

    // When multiple readers hit FinanceClient past TTL while background refresh rejects
    // Then cached snapshot serves immediately with stale=true, at most one background fetch fires, and cached value stays intact
    await assertAsyncProperty(
      swrGen,
      async (sample) => {
        let clock = 1_760_000_000_000
        let upstreamCalls = 0
        let shouldFail = false
        let pendingResolve: (() => void) | undefined

        const fetchImpl = (async () => {
          upstreamCalls += 1
          if (shouldFail) {
            await new Promise<void>((resolve) => { pendingResolve = resolve })
            return new Response('upstream error', { status: 502 })
          }
          return new Response(JSON.stringify({ score: sample.score }), { status: 200, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch

        const client = new FinanceClient({
          baseUrl: 'https://finance.invalid',
          username: () => 'api',
          password: () => 'secret',
          fetchImpl,
          now: () => clock,
        })

        const cold = await client.getWithMeta('/api/sentiment/snapshot', sample.ttlMs)
        expect(cold.meta.stale).toBe(false)
        expect(cold.payload).toEqual({ score: sample.score })
        expect(upstreamCalls).toBe(1)

        clock += sample.ttlMs + sample.overrunMs
        shouldFail = true

        const staleResults = await Promise.all(
          Array.from({ length: sample.concurrentReaders }, () => client.getWithMeta('/api/sentiment/snapshot', sample.ttlMs)),
        )
        expect(upstreamCalls).toBe(2)
        for (const r of staleResults) {
          expect(r.meta.stale).toBe(true)
          expect(r.payload).toEqual({ score: sample.score })
        }

        pendingResolve?.()
        await Promise.all(staleResults.map((r) => r.meta.revalidated))

        const afterFailure = await client.getWithMeta('/api/sentiment/snapshot', sample.ttlMs)
        expect(afterFailure.payload).toEqual({ score: sample.score })
      },
      { seed: 1801, runs: 25 },
    )
  })

  it('user sees stale badge driven strictly by data date lag independent of upstream stale flags (BUG-246)', () => {
    // Given arbitrary (dataDate, expectedDate) pairs and arbitrary boolean stale flags
    const pairGen = gen.record({
      dataDate: dateGen,
      expectedDate: dateGen,
      rawFlag: gen.bool(),
    })

    // When evaluating sentimentDataStale and sectorsDataStale
    // Then staleness equals strictly dataDate < expectedDate regardless of rawFlag
    assertProperty(
      pairGen,
      (sample) => {
        const expectedLag = sample.dataDate < sample.expectedDate
        expect(isDataBehind(sample.dataDate, sample.expectedDate)).toBe(expectedLag)

        const sentiment = {
          market: 'cn', score: 50, label: 'neutral', label_text: 'neutral',
          date: sample.dataDate, expected_data_date: sample.expectedDate,
          stale: sample.rawFlag, missing_components: [], components: [],
          coverage: { valid: 8, total: 8, partial: false }, methodology_version: 3,
        } as SentimentSnapshot
        expect(sentimentDataStale(sentiment)).toBe(expectedLag)

        const sectors = {
          sectors: [], data_date: sample.dataDate, expected_data_date: sample.expectedDate,
          n_ready: 10, n_total: 10,
        } as SectorsSnapshot
        expect(sectorsDataStale(sectors)).toBe(expectedLag)
      },
      { seed: 2461, runs: 100 },
    )
  })

  it('operator restarting host preserves persisted indicator snapshots across instances and degrades cleanly on corrupt files (BUG-247)', async () => {
    // Given arbitrary snapshot payloads persisted through createFileCachePersistence
    const entryGen = gen.record({
      key: gen.constantFrom('/api/snapshot', '/api/sentiment/snapshot', '/api/hk-short/snapshot'),
      value: gen.int(-1000, 1000),
      tag: gen.string({ minLength: 1, maxLength: 12, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
    })

    // When saving via instance 1 and loading in fresh instance 2 (plus corrupt file checks)
    // Then fresh instance loads deep-equal snapshot and corrupt JSON degrades cleanly to empty map
    await assertAsyncProperty(
      entryGen,
      async (sample) => {
        const dir = mkdtempSync(path.join(tmpdir(), 'dsh-si-pbt-247-'))
        tempDirs.push(dir)
        const filePath = path.join(dir, 'cache.json')
        const baseUrl = 'https://finance.invalid'
        const payload = { value: sample.value, tag: sample.tag }

        const p1 = createFileCachePersistence({ baseUrl, filePath })
        p1.save({ [sample.key]: { at: 1_760_000_000_000, payload } })
        await p1.flush()

        const p2 = createFileCachePersistence({ baseUrl, filePath })
        expect(p2.load()[sample.key]?.payload).toEqual(payload)

        const pOtherBase = createFileCachePersistence({ baseUrl: 'https://other.invalid', filePath })
        expect(pOtherBase.load()).toEqual({})

        writeFileSync(filePath, '{corrupted-json')
        expect(p2.load()).toEqual({})
      },
      { seed: 2471, runs: 25 },
    )
  })
})
