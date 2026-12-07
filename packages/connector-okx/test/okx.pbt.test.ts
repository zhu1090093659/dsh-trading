/**
 * Property-based tests for @dshtrading/connector-okx.
 * Covers: CE-10 (INV-FIN-03), CE-26 (INV-FIN-08), BUG-151, BUG-218.
 */
import { Context as CordisContext } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  Config,
  OkxTradeService,
  resolveCredentials,
  type CredentialsContext,
  type OkxCredentials,
} from '../src/index.js'
import {
  OkxRestClient,
  TradingServiceError,
  coinsToContracts,
  contractsToCoins,
  normalizeSize,
  type OkxInstrument,
} from '../src/rest.js'

const BASE_CONFIG: Config = (Config as unknown as (v: unknown) => Config)({ enabled: true, env: 'demo' })

describe('connector-okx PBT invariants (CE-10, CE-26, BUG-151, BUG-218)', () => {
  it('operator: coinsToContracts and normalizeSize never round up above requested quantity and always enforce post-step minSz (CE-10 / INV-FIN-03)', () => {
    // Given arbitrary positive ctVal, lotSz, minSz, and quantities including adversarial near-step boundaries
    const stepArb = gen.constantFrom(0.001, 0.01, 0.1, 0.25, 0.5, 1, 5, 10)
    const ctValArb = gen.constantFrom(0.001, 0.01, 0.1, 0.3, 1, 10, 100)
    const caseArb = gen.record({
      ctVal: ctValArb,
      lotSz: stepArb,
      minFactor: gen.float(0.25, 4.5),
      rawMultiplier: gen.oneOf(
        gen.float(0.1, 50),
        gen.map(gen.int(1, 20), (k) => k - 1e-12),
        gen.map(gen.int(1, 20), (k) => k - 5e-13),
        gen.map(gen.int(1, 20), (k) => k - 1e-14),
      ),
    })

    // When quantizing both SWAP contracts and SPOT base sizes
    assertProperty(
      caseArb,
      ({ ctVal, lotSz, minFactor, rawMultiplier }) => {
        const minSz = lotSz * minFactor
        const swapInst: OkxInstrument = {
          instId: 'BTC-USDT-SWAP',
          instType: 'SWAP',
          lotSz,
          minSz,
          tickSz: 0.1,
          ctVal,
        }
        const quantityCoins = rawMultiplier * lotSz * ctVal
        // Then any accepted contract count satisfies 0 < c <= rawContracts, c >= minSz, and integer lotSz multiple
        try {
          const contracts = coinsToContracts(swapInst.instId, swapInst, quantityCoins)
          expect(contracts).toBeGreaterThan(0)
          expect(contracts).toBeLessThanOrEqual(quantityCoins / ctVal)
          expect(contracts).toBeGreaterThanOrEqual(minSz)
          expect(contracts * ctVal).toBeLessThanOrEqual(quantityCoins)
          const stepRatio = contracts / lotSz
          expect(Math.abs(stepRatio - Math.round(stepRatio))).toBeLessThan(1e-7)
        } catch (err) {
          expect(err).toBeInstanceOf(TradingServiceError)
          expect((err as TradingServiceError).code).toBe('TRADING_EXCHANGE_ERROR')
        }

        // And SPOT normalizeSize enforces the exact same downward and post-step minSz invariants
        const spotInst: OkxInstrument = {
          instId: 'BTC-USDT',
          instType: 'SPOT',
          lotSz,
          minSz,
          tickSz: 0.1,
        }
        const spotQty = rawMultiplier * lotSz
        try {
          const res = normalizeSize(spotInst.instId, spotInst, spotQty)
          const parsed = Number(res.sz)
          expect(parsed).toBeGreaterThan(0)
          expect(parsed).toBeLessThanOrEqual(spotQty)
          expect(parsed).toBeGreaterThanOrEqual(minSz)
          expect(res.tgtCcy).toBe('base_ccy')
        } catch (err) {
          expect(err).toBeInstanceOf(TradingServiceError)
          expect((err as TradingServiceError).code).toBe('TRADING_EXCHANGE_ERROR')
        }
      },
      { seed: 0xce10ce10, runs: 300, label: 'CE-10-okx-no-roundup-and-post-step-minSz' },
    )

    // Explicit CE-10 witness regression checks
    const unitSwap: OkxInstrument = { instId: 'X-USDT-SWAP', instType: 'SWAP', lotSz: 1, minSz: 1, tickSz: 0.1, ctVal: 1 }
    expect(coinsToContracts('X-USDT-SWAP', unitSwap, 1.9999999999995)).toBe(1)
    const minSzGapSwap: OkxInstrument = { instId: 'X-USDT-SWAP', instType: 'SWAP', lotSz: 1, minSz: 1.5, tickSz: 0.1, ctVal: 1 }
    expect(() => coinsToContracts('X-USDT-SWAP', minSzGapSwap, 1.8)).toThrow(/minSz/)
    const minSzGapSpot: OkxInstrument = { instId: 'X-USDT', instType: 'SPOT', lotSz: 1, minSz: 1.5, tickSz: 0.1 }
    expect(() => normalizeSize('X-USDT', minSzGapSpot, 1.8)).toThrow(/minSz/)
  })

  it('operator: swap round-trip contractsToCoins(coinsToContracts(q)) never exceeds requested coins q (CE-26 / INV-FIN-08)', () => {
    // Given arbitrary positive swap instrument parameters and coin quantities (including CE-26 witness band)
    const caseArb = gen.record({
      ctVal: gen.constantFrom(0.001, 0.01, 0.05, 0.1, 0.3, 1, 2.5, 10, 100),
      lotSz: gen.constantFrom(0.001, 0.01, 0.1, 1, 10),
      minSz: gen.constantFrom(0.01, 0.1, 1, 1.5),
      q: gen.oneOf(
        gen.float(1e-4, 500),
        gen.constantFrom(0.19999999999995, 0.29999999999995, 0.3, 0.029, 1.99, 0.07),
      ),
    })

    // When converting coins -> contracts -> coins
    assertProperty(
      caseArb,
      ({ ctVal, lotSz, minSz, q }) => {
        const inst: OkxInstrument = {
          instId: 'ETH-USDT-SWAP',
          instType: 'SWAP',
          lotSz,
          minSz,
          tickSz: 0.01,
          ctVal,
        }
        // Then whenever conversion succeeds, round-trip coin exposure is strictly <= q
        try {
          const contracts = coinsToContracts(inst.instId, inst, q)
          const roundTrip = contractsToCoins(inst.instId, inst, contracts)
          expect(roundTrip).toBeLessThanOrEqual(q)
          expect(contracts).toBeGreaterThanOrEqual(minSz)
        } catch (err) {
          expect(err).toBeInstanceOf(TradingServiceError)
          expect((err as TradingServiceError).code).toBe('TRADING_EXCHANGE_ERROR')
        }
      },
      { seed: 0xce26ce26, runs: 300, label: 'CE-26-okx-roundtrip-never-exceeds-requested' },
    )

    // Explicit CE-26 witness check
    const witnessInst: OkxInstrument = { instId: 'X-USDT-SWAP', instType: 'SWAP', lotSz: 1, minSz: 1, tickSz: 0.1, ctVal: 0.1 }
    const contracts = coinsToContracts('X-USDT-SWAP', witnessInst, 0.19999999999995)
    expect(contracts).toBe(1)
    expect(contractsToCoins('X-USDT-SWAP', witnessInst, contracts)).toBeLessThanOrEqual(0.19999999999995)
  })

  it('operator: account-read instrument prefetch bounds concurrency to <= 8, deduplicates instIds, and falls back to raw size on failure (BUG-151)', async () => {
    // Given batches of 0..30 distinct SWAP instIds with duplicates and arbitrary failing subset
    const batchArb = gen.record({
      distinctCount: gen.int(0, 28),
      duplicateCount: gen.int(0, 8),
      failMask: gen.int(0, 255),
    })

    // When calling OkxTradeService.getPositions on cold cache
    await assertAsyncProperty(
      batchArb,
      async ({ distinctCount, duplicateCount, failMask }) => {
        const distinctIds = Array.from({ length: distinctCount }, (_, i) => `TOK${i}-USDT-SWAP`)
        const positionRows = distinctIds.map((instId, i) => ({
          instId,
          pos: String(i + 2),
          posSide: 'net',
          avgPx: '10',
          uTime: '1700000000000',
        }))
        for (let d = 0; d < duplicateCount && distinctIds.length > 0; d++) {
          const dupId = distinctIds[d % distinctIds.length]!
          positionRows.push({ instId: dupId, pos: '5', posSide: 'net', avgPx: '10', uTime: '1700000000000' })
        }

        const failingIds = new Set(distinctIds.filter((_, idx) => ((failMask >> (idx % 8)) & 1) === 1))
        let inFlight = 0
        let peakInFlight = 0
        const fetchCounts = new Map<string, number>()

        const fetchImpl: typeof fetch = async (input) => {
          const url = new URL(String(input))
          if (url.pathname === '/api/v5/account/positions') {
            return new Response(JSON.stringify({ code: '0', data: positionRows }), { status: 200 })
          }
          if (url.pathname === '/api/v5/public/instruments') {
            const instId = url.searchParams.get('instId') ?? ''
            inFlight += 1
            if (inFlight > peakInFlight) peakInFlight = inFlight
            fetchCounts.set(instId, (fetchCounts.get(instId) ?? 0) + 1)
            // Yield microtasks deterministically to expose concurrent batching without timers
            await Promise.resolve()
            await Promise.resolve()
            inFlight -= 1
            if (failingIds.has(instId)) {
              return new Response(JSON.stringify({ code: '51001', msg: 'Instrument ID does not exist', data: [] }), { status: 200 })
            }
            return new Response(
              JSON.stringify({
                code: '0',
                data: [{ instId, instType: 'SWAP', lotSz: '1', minSz: '1', tickSz: '0.1', ctVal: '0.1' }],
              }),
              { status: 200 },
            )
          }
          throw new Error(`unexpected OKX path: ${url.pathname}`)
        }

        const creds: OkxCredentials = { key: 'k', secret: 's', passphrase: 'p' }
        const trade = new OkxTradeService(new CordisContext() as never, {
          client: new OkxRestClient({ baseUrl: 'https://okx.test', fetchImpl, clockSync: false, clockOffsetMs: 0 }),
          config: BASE_CONFIG,
          getCredentials: async () => creds,
        })

        const positions = await trade.getPositions()

        // Then peak concurrency never exceeds 8, each distinct instId is fetched once, and failed rows fall back to raw size
        expect(peakInFlight).toBeLessThanOrEqual(8)
        expect(fetchCounts.size).toBe(distinctIds.length)
        for (const [, count] of fetchCounts) {
          expect(count).toBe(1)
        }
        expect(positions).toHaveLength(positionRows.length)
        for (let i = 0; i < positionRows.length; i++) {
          const row = positionRows[i]!
          const rawPos = Number(row.pos)
          const expectedSize = failingIds.has(row.instId) ? rawPos : rawPos * 0.1
          expect(positions[i]!.size).toBeCloseTo(expectedSize, 10)
        }
      },
      { seed: 0x151b151, runs: 40, label: 'BUG-151-okx-prefetch-concurrency-and-dedup' },
    )
  })

  it('operator: non-null credentials seam missing any slot fails closed without consulting process.env or leaking secrets (BUG-218)', async () => {
    // Given arbitrary non-empty secret values in process.env and a mounted seam missing at least one slot
    const envKeys = {
      apiKeyRef: 'OKX_PBT_TEST_API_KEY',
      secretRef: 'OKX_PBT_TEST_SECRET_KEY',
      passphraseRef: 'OKX_PBT_TEST_PASSPHRASE',
    }
    const caseArb = gen.record({
      missingMask: gen.int(1, 7),
      envSuffix: gen.int(1000, 9999),
      seamSuffix: gen.int(1000, 9999),
    })

    // When resolving credentials through the mounted seam
    await assertAsyncProperty(
      caseArb,
      async ({ missingMask, envSuffix, seamSuffix }) => {
        const envValues = {
          apiKeyRef: `ENV_SECRET_KEY_${envSuffix}`,
          secretRef: `ENV_SECRET_VAL_${envSuffix}`,
          passphraseRef: `ENV_SECRET_PASS_${envSuffix}`,
        }
        const seamValues = {
          apiKeyRef: (missingMask & 1) === 0 ? `SEAM_SECRET_KEY_${seamSuffix}` : undefined,
          secretRef: (missingMask & 2) === 0 ? `SEAM_SECRET_VAL_${seamSuffix}` : undefined,
          passphraseRef: (missingMask & 4) === 0 ? `SEAM_SECRET_PASS_${seamSuffix}` : undefined,
        }
        const prev = {
          k: process.env[envKeys.apiKeyRef],
          s: process.env[envKeys.secretRef],
          p: process.env[envKeys.passphraseRef],
        }
        process.env[envKeys.apiKeyRef] = envValues.apiKeyRef
        process.env[envKeys.secretRef] = envValues.secretRef
        process.env[envKeys.passphraseRef] = envValues.passphraseRef
        try {
          const cfg: Config = {
            ...BASE_CONFIG,
            env: 'demo',
            demoApiKeyRef: envKeys.apiKeyRef,
            demoSecretRef: envKeys.secretRef,
            demoPassphraseRef: envKeys.passphraseRef,
          }
          const ctx: CredentialsContext = {
            get(name: string) {
              if (name !== 'credentials') return undefined
              return {
                async resolve(ref: string) {
                  if (ref === envKeys.apiKeyRef && seamValues.apiKeyRef) return { value: seamValues.apiKeyRef }
                  if (ref === envKeys.secretRef && seamValues.secretRef) return { value: seamValues.secretRef }
                  if (ref === envKeys.passphraseRef && seamValues.passphraseRef) return { value: seamValues.passphraseRef }
                  return undefined
                },
              }
            },
          }
          let caught: unknown
          try {
            await resolveCredentials(ctx, cfg)
          } catch (err) {
            caught = err
          }
          // Then resolveCredentials fails closed naming missing refs and never leaks any secret value
          expect(caught).toBeInstanceOf(TradingServiceError)
          const error = caught as TradingServiceError
          expect(error.code).toBe('TRADING_CREDENTIALS_MISSING')
          if (missingMask & 1) expect(error.message).toContain(envKeys.apiKeyRef)
          if (missingMask & 2) expect(error.message).toContain(envKeys.secretRef)
          if (missingMask & 4) expect(error.message).toContain(envKeys.passphraseRef)
          for (const secret of [...Object.values(envValues), ...Object.values(seamValues)]) {
            if (secret !== undefined) expect(error.message).not.toContain(secret)
          }
        } finally {
          if (prev.k === undefined) delete process.env[envKeys.apiKeyRef]
          else process.env[envKeys.apiKeyRef] = prev.k
          if (prev.s === undefined) delete process.env[envKeys.secretRef]
          else process.env[envKeys.secretRef] = prev.s
          if (prev.p === undefined) delete process.env[envKeys.passphraseRef]
          else process.env[envKeys.passphraseRef] = prev.p
        }
      },
      { seed: 0x218b218, runs: 50, label: 'BUG-218-okx-credentials-seam-fail-closed' },
    )
  })
})
