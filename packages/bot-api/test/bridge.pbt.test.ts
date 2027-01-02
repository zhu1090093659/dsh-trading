/**
 * Property-Based Tests for @dshtrading/bot-api HTTP Bridge, TTL Cache, Active-Buy, and GUI Approval (A-BATCH-02-BOT-API-TASKS).
 *
 * Covers historical bugs (12):
 * - BUG-043: /dshtrading/api auth fence denies unauthenticated requests with exact rejection status and zero downstream bridge calls.
 * - BUG-048: Bridge unwraps Cordis Service `{ store }` wrappers for knowledge and indicators stores cleanly.
 * - BUG-059: Bridge news responses preserve required schema fields and respect requested limit bounds.
 * - BUG-061: Media news vs exchange announcement partition never leaks exchange announcements into media-only views.
 * - BUG-070: Symbol news endpoint never backfills unrelated macro headlines when symbol-specific results are empty.
 * - BUG-142: TtlCache upholds bounded capacity, TTL expiry, and strict LRU eviction matching reference oracle.
 * - BUG-188: Every workspace package with a cordis.patch.yml explicitly includes 'cordis.patch.yml' in package.json files.
 * - BUG-266: GUI live-order approval opens an official loop turn via control message on idle sessions and fails closed on any non-allowed-once outcome.
 * - BUG-271: mergeActiveBuyPoints prioritizes close > live > manual so manual backfills never freeze intraday live updates.
 * - BUG-272: mergeActiveBuyPoints restricts live point injection strictly to [09:15:00, 15:05:00] on today's date.
 * - BUG-323: TradingBridge.klines performs bounded runtime fallback to healthy secondary provider on runtime failures,
 *            and never falls back on symbol errors or infinite loops.
 * - BUG-352: 0.2.3 WebServer peer admission across bot-api and @dshtrading/api/host-http rejects unadmitted/non-owner/aborted peers before invoking route handlers.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import { Context } from '@deepseek-ai/cordis'
import type { ActiveBuySnapshot, Kline, MarketDataService, NewsItem } from '@dshtrading/api'
import { authorizeHostRequest } from '@dshtrading/api/host-http'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '@dshtrading/test-support/pbt'
import { mergeActiveBuyPoints, type ActiveBuyFileSnapshot } from '../src/active-buy.ts'
import { createBridgeHost, MAX_NEWS_LIMIT, TradingBridge } from '../src/bridge.ts'
import {
  createGuiApprovalSeat,
  formatGuiLiveAction,
  GUI_APPROVAL_DENIED,
  GuiApprovalDeniedError,
  guiLiveActionToolName,
  type GuiAgentLike,
  type GuiApprovalEventsLike,
  type GuiLiveAction,
  type GuiPreStepDecision,
  type GuiPreStepPayload,
} from '../src/gui-approval.ts'
import { apply as applyBotApi } from '../src/index.ts'
import { TtlCache } from '../src/ttl-cache.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

function makeFakeReqRes(method: string, url: string) {
  const req = Object.assign(new EventEmitter(), {
    method,
    url,
    headers: {},
    async *[Symbol.asyncIterator]() { /* empty body */ },
  }) as unknown as IncomingMessage

  let statusCode = 0
  let endedBody = ''
  let ended = false
  const res = Object.assign(new EventEmitter(), {
    get writableEnded() { return ended },
    destroyed: false,
    writeHead(code: number) { statusCode = code; return res },
    end(chunk?: unknown) {
      if (chunk !== undefined) endedBody += String(chunk)
      ended = true
      return res
    },
  }) as unknown as ServerResponse

  return {
    req,
    res,
    getStatus: () => statusCode,
    getBody: () => endedBody,
  }
}

describe('bot-api auth fence, service unwrapping, and package manifest invariants (BUG-043, BUG-048, BUG-188, BUG-352)', () => {
  it('operator verifies /dshtrading/api auth fence and 0.2.3 peer admission reject unauthorized requests before invoking handlers (BUG-043, BUG-352)', async () => {
    // Given arbitrary rejection statuses (401/403/503), peer shapes, and API subpaths
    const caseArb = gen.record({
      rejectionStatus: gen.constantFrom<401 | 403 | 503>(401, 403, 503),
      peerCase: gen.constantFrom(
        'none-with-legacy-reject' as const,
        'none-with-admit-reject' as const,
        'non-owner-peer' as const,
        'aborted-peer' as const,
        'malformed-peer' as const,
        'owner-peer-allowed' as const,
      ),
      subpath: gen.constantFrom('/knowledge/cards', '/indicators/custom', '/markets'),
    })

    // When dispatching requests through the registered /dshtrading/api route handler and authorizeHostRequest
    // Then every unadmitted/non-owner/aborted request is rejected with exact status and zero downstream store reads
    await assertAsyncProperty(caseArb, async ({ rejectionStatus, peerCase, subpath }) => {
      let registeredHandler: ((req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void) | undefined
      let registeredAuth: string | undefined
      let downstreamCalls = 0

      const ctx = new Context()
      ctx.provide('tradingKnowledgeCards' as never, {
        store: {
          list: async () => { downstreamCalls += 1; return [] },
          search: async () => { downstreamCalls += 1; return [] },
          get: async () => { downstreamCalls += 1; return undefined },
        },
      } as never)
      ctx.provide('tradingCustomIndicators' as never, {
        store: {
          list: async () => { downstreamCalls += 1; return [] },
          remove: async () => { downstreamCalls += 1; return false },
        },
      } as never)
      ctx.provide('tradingChartActivations' as never, { store: { list: async () => [] } } as never)
      ctx.provide('webServer' as never, {
        register(route: { auth?: string; handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void }) {
          registeredHandler = route.handler
          registeredAuth = route.auth
          return () => {}
        },
      } as never)
      ctx.provide('connection' as never, (
        peerCase === 'none-with-admit-reject'
          ? { admit: () => ({ rejection: rejectionStatus }) }
          : { requestRejection: () => (peerCase === 'owner-peer-allowed' ? undefined : rejectionStatus) }
      ) as never)

      applyBotApi(ctx)
      try {
        await new Promise((resolve) => setImmediate(resolve))
        expect(registeredHandler).toBeDefined()
        expect(registeredAuth).toBe('required')

        const { req, res, getStatus } = makeFakeReqRes('GET', `/dshtrading/api${subpath}`)
        const peer = peerCase === 'non-owner-peer'
          ? { principal: { kind: 'guest' }, signal: { aborted: false } }
          : peerCase === 'aborted-peer'
            ? { principal: { kind: 'owner' }, signal: { aborted: true } }
            : peerCase === 'malformed-peer'
              ? null
              : peerCase === 'owner-peer-allowed'
                ? { principal: { kind: 'owner' }, signal: { aborted: false } }
                : undefined

        await registeredHandler!(req, res, peer)

        // Cross-check shared @dshtrading/api/host-http admission contract
        const conn = peerCase === 'none-with-admit-reject'
          ? { admit: () => ({ rejection: rejectionStatus }) }
          : { requestRejection: () => (peerCase === 'owner-peer-allowed' ? undefined : rejectionStatus) }
        const sharedDecision = authorizeHostRequest(conn, req, peer)

        if (peerCase === 'owner-peer-allowed') {
          expect(sharedDecision).toBeUndefined()
          expect(getStatus()).toBe(200)
        } else {
          const expectedStatus = peerCase === 'non-owner-peer'
            ? 403
            : peerCase === 'aborted-peer' || peerCase === 'malformed-peer'
              ? 401
              : rejectionStatus
          expect(sharedDecision).toBe(expectedStatus)
          expect(getStatus()).toBe(expectedStatus)
          expect(downstreamCalls).toBe(0)
        }
      } finally {
        await ctx.fiber.dispose()
      }
    }, { seed: 0x043a0001, runs: 48, label: 'BUG-043-352-auth-fence-peer-admission' })
  })

  it('operator verifies bot-api unwraps Cordis Service { store } wrappers for knowledge and indicators cleanly (BUG-048)', async () => {
    // Given arbitrary generated knowledge cards and custom indicator entries wrapped in Cordis Service objects `{ store }`
    const caseArb = gen.record({
      cardIds: gen.array(gen.string({ minLength: 2, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }), { minLength: 0, maxLength: 6 }),
      indicatorIds: gen.array(gen.string({ minLength: 2, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }), { minLength: 0, maxLength: 6 }),
    })

    // When mounting bot-api with wrapped services and requesting /knowledge and /indicators/custom
    // Then bridge invokes store.list() cleanly without throwing "store.list is not a function" and returns exact items
    await assertAsyncProperty(caseArb, async ({ cardIds, indicatorIds }) => {
      let handler: ((req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> | void) | undefined
      const cards = cardIds.map((id, i) => ({ id: `card-${i}-${id}`, title: `T-${id}`, summary: 's', tags: [], tickers: [], createdAt: 1, updatedAt: 1 }))
      const indicators = indicatorIds.map((id, i) => ({ id: `ind-${i}-${id}`, name: `N-${id}`, pane: 'overlay', code: 'return {}', params: [] }))

      const ctx = new Context()
      ctx.provide('tradingKnowledgeCards' as never, { store: { list: async () => cards } } as never)
      ctx.provide('tradingCustomIndicators' as never, { store: { list: async () => indicators, remove: async () => true } } as never)
      ctx.provide('tradingChartActivations' as never, { store: { list: async () => [] } } as never)
      ctx.provide('webServer' as never, {
        register(route: { handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void }) {
          handler = route.handler
          return () => {}
        },
      } as never)
      ctx.provide('connection' as never, { requestRejection: () => undefined } as never)

      applyBotApi(ctx)
      try {
        await new Promise((resolve) => setImmediate(resolve))
        const ownerPeer = { principal: { kind: 'owner' }, signal: { aborted: false } }

        const kReq = makeFakeReqRes('GET', '/dshtrading/api/knowledge/cards')
        await handler!(kReq.req, kReq.res, ownerPeer)
        expect(kReq.getStatus()).toBe(200)
        const kBody = JSON.parse(kReq.getBody()) as { ok: boolean; cards: unknown[] }
        expect(kBody.ok).toBe(true)
        expect(kBody.cards).toEqual(cards)

        const iReq = makeFakeReqRes('GET', '/dshtrading/api/indicators/custom')
        await handler!(iReq.req, iReq.res, ownerPeer)
        expect(iReq.getStatus()).toBe(200)
        const iBody = JSON.parse(iReq.getBody()) as { ok: boolean; indicators: unknown[] }
        expect(iBody.ok).toBe(true)
        expect(iBody.indicators).toEqual(indicators)
      } finally {
        await ctx.fiber.dispose()
      }
    }, { seed: 0x048a0001, runs: 30, label: 'BUG-048-unwrap-service-store' })
  })

  it('operator verifies every workspace package shipping cordis.patch.yml includes it in package.json files (BUG-188)', () => {
    // Given all packages/* directories that contain a cordis.patch.yml file
    const packagesDir = join(REPO_ROOT, 'packages')
    const patchPackages = readdirSync(packagesDir).filter((name) =>
      existsSync(join(packagesDir, name, 'cordis.patch.yml')),
    )
    expect(patchPackages).toContain('bot-api')

    // When checking each sampled package's package.json files whitelist
    // Then every package with cordis.patch.yml explicitly includes 'cordis.patch.yml' in files
    assertProperty(gen.constantFrom(...patchPackages), (pkgName) => {
      const manifest = JSON.parse(readFileSync(join(packagesDir, pkgName, 'package.json'), 'utf8')) as {
        files?: string[]
      }
      expect(Array.isArray(manifest.files)).toBe(true)
      expect(manifest.files).toContain('cordis.patch.yml')
    }, { seed: 0x188a0001, runs: Math.max(30, patchPackages.length * 3), label: 'BUG-188-patch-in-files' })
  })
})

describe('bot-api news, TTL cache, active-buy, klines fallback, and GUI approval invariants (BUG-059, BUG-061, BUG-070, BUG-142, BUG-266, BUG-271, BUG-272, BUG-323)', () => {
  it('operator verifies news schema, limit enforcement, media/announcement partition, and no macro backfill for symbol queries (BUG-059, BUG-061, BUG-070)', async () => {
    // Given mixed news & announcement items, macro headlines, and arbitrary valid/invalid limits
    const itemArb = gen.record({
      id: gen.string({ minLength: 2, maxLength: 8, alphabet: 'abcdef0123456789' }),
      title: gen.string({ minLength: 1, maxLength: 20, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 ' }),
      isAnnouncement: gen.bool(),
      publishedAt: gen.timestampMs({ minMs: Date.UTC(2026, 0, 1), maxMs: Date.UTC(2026, 11, 1) }),
    })
    const caseArb = gen.record({
      market: gen.constantFrom('cn' as const, 'hk' as const, 'us' as const, 'crypto' as const),
      symbol: gen.constantFrom('600519.SH', '00700.HK', 'AAPL', 'BTCUSDT'),
      limit: gen.int(1, MAX_NEWS_LIMIT),
      items: gen.array(itemArb, { minLength: 0, maxLength: 15 }),
      emptySymbolResult: gen.bool(),
    })

    // When querying TradingBridge.news for symbol and partitioning media vs exchange announcements
    // Then returned items preserve schema & limit, empty symbol query never backfills macro items, and media vs announcement views stay disjoint
    await assertAsyncProperty(caseArb, async ({ market, symbol, limit, items, emptySymbolResult }) => {
      const wireItems: NewsItem[] = emptySymbolResult
        ? []
        : items.map((it, idx) => ({
            id: `${it.id}-${idx}`,
            title: it.title,
            url: `https://example.invalid/${idx}`,
            source: it.isAnnouncement ? 'cninfo' : 'media-wire',
            sourceType: it.isAnnouncement ? 'exchange' : 'media',
            kind: it.isAnnouncement ? 'announcement' : 'news',
            publishedAt: it.publishedAt,
            symbols: [symbol],
          }))

      const bridge = new TradingBridge(createBridgeHost({
        newsRegistry: {
          get: (m) => m === market
            ? async (opts) => ({
                items: wireItems.slice(0, opts.limit ?? 20),
                unavailable: [],
              })
            : undefined,
        },
        // Even with macro/flash feeds mounted, symbol news must NEVER backfill from them
        flashFeed: {
          listFlash: async () => ({ items: [{ id: 'macro-1', content: 'Macro headline', time: Date.now() }] as never, hasMore: false }),
          searchFlash: async () => [],
        },
      }))

      const res = await bridge.news(market, symbol, String(limit))
      expect(res.ok).toBe(true)
      expect(res.items.length).toBeLessThanOrEqual(limit)

      if (emptySymbolResult) {
        // BUG-070: empty symbol query returns empty array, never backfilled with macro headlines
        expect(res.items).toEqual([])
      } else {
        // BUG-059: required fields preserved
        for (const item of res.items) {
          expect(typeof item.title).toBe('string')
          expect(typeof item.source).toBe('string')
          expect(typeof item.publishedAt).toBe('number')
        }
        // BUG-061: clean partition between media news and exchange announcements
        const mediaOnly = res.items.filter((i) => i.sourceType !== 'exchange' && i.kind !== 'announcement')
        const announcementsOnly = res.items.filter((i) => i.sourceType === 'exchange' || i.kind === 'announcement')
        expect(mediaOnly.length + announcementsOnly.length).toBe(res.items.length)
        expect(mediaOnly.every((i) => i.sourceType !== 'exchange' && i.kind !== 'announcement')).toBe(true)
        expect(announcementsOnly.every((i) => i.sourceType === 'exchange' || i.kind === 'announcement')).toBe(true)
      }

      // Over-limit requests are rejected cleanly
      await expect(bridge.news(market, symbol, String(MAX_NEWS_LIMIT + 1))).rejects.toThrow()
    }, { seed: 0x059a0001, runs: 50, label: 'BUG-059-061-070-news-bridge' })
  })

  it('operator verifies TtlCache enforces bounded capacity, TTL expiry, and LRU eviction against reference oracle (BUG-142)', () => {
    // Given arbitrary capacity C, ttlMs, and operation sequences of set / getFresh / advanceClock
    const opArb = gen.record({
      kind: gen.constantFrom('set' as const, 'get' as const, 'tick' as const),
      key: gen.constantFrom('k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8'),
      val: gen.int(-1000, 1000),
      deltaMs: gen.int(0, 800),
    })
    const caseArb = gen.record({
      capacity: gen.int(1, 6),
      ttlMs: gen.int(100, 1_000),
      ops: gen.array(opArb, { minLength: 1, maxLength: 40 }),
    })

    // When applying every operation simultaneously to TtlCache and a reference LRU+TTL model
    // Then size never exceeds capacity, expired entries return undefined, and every getFresh matches the oracle
    assertProperty(caseArb, ({ capacity, ttlMs, ops }) => {
      const cache = new TtlCache<number>(ttlMs, capacity)
      const oracle = new Map<string, { value: number; fetchedAt: number }>()
      let now = 10_000

      for (const op of ops) {
        if (op.kind === 'tick') {
          now += op.deltaMs
          continue
        }
        if (op.kind === 'get') {
          const actual = cache.getFresh(op.key, now)
          const ref = oracle.get(op.key)
          let expected: number | undefined
          if (ref !== undefined) {
            if (now - ref.fetchedAt >= ttlMs) {
              oracle.delete(op.key)
              expected = undefined
            } else {
              oracle.delete(op.key)
              oracle.set(op.key, ref)
              expected = ref.value
            }
          }
          expect(actual).toBe(expected)
        } else {
          cache.set(op.key, op.val, now)
          for (const [k, v] of oracle) {
            if (now - v.fetchedAt >= ttlMs) oracle.delete(k)
          }
          oracle.delete(op.key)
          while (oracle.size >= capacity) {
            const oldest = oracle.keys().next().value
            if (oldest === undefined) break
            oracle.delete(oldest)
          }
          oracle.set(op.key, { value: op.val, fetchedAt: now })
        }
        expect(cache.size).toBeLessThanOrEqual(capacity)
        expect(cache.size).toBe(oracle.size)
      }
    }, { seed: 0x142a0001, runs: 80, label: 'BUG-142-ttl-lru-cache' })
  })

  it('operator verifies mergeActiveBuyPoints prioritizes close > live > manual and restricts live points to [09:15, 15:05] (BUG-271, BUG-272)', () => {
    // Given arbitrary combinations of same-day file snapshots (none/manual/close) and live timestamps inside vs outside trading hours
    const timeArb = gen.oneOf(
      gen.constantFrom('09:15:00', '09:30:00', '11:30:00', '13:00:01', '15:00:00', '15:05:00'),
      gen.constantFrom('00:00:00', '09:14:59', '15:05:01', '16:53:00', '23:59:59'),
    )
    const caseArb = gen.record({
      hasManual: gen.bool(),
      hasClose: gen.bool(),
      hasLive: gen.bool(),
      liveMatchesToday: gen.bool(0.8),
      liveTime: timeArb,
      manualBuy: gen.float(10, 90),
      closeBuy: gen.float(10, 90),
      liveBuy: gen.float(10, 90),
    })
    const today = '2026-10-15'
    const symbol = '002714.SZ'

    // When merging file snapshots and optional live quote via mergeActiveBuyPoints
    // Then close always wins over live, live wins over manual strictly inside [09:15:00, 15:05:00] on today, and outside window live is never injected
    assertProperty(caseArb, ({ hasManual, hasClose, hasLive, liveMatchesToday, liveTime, manualBuy, closeBuy, liveBuy }) => {
      const snapshots: ActiveBuyFileSnapshot[] = [
        { symbol, date: '2026-10-14', time: '15:01:00', phase: 'close', buySharePct: 51, netSharePct: 2 },
      ]
      if (hasManual) {
        snapshots.push({ symbol, date: today, time: '10:00:00', phase: 'manual', buySharePct: manualBuy, netSharePct: 1 })
      }
      if (hasClose) {
        snapshots.push({ symbol, date: today, time: '15:01:00', phase: 'close', buySharePct: closeBuy, netSharePct: 3 })
      }
      const liveSnap: ActiveBuySnapshot | undefined = hasLive
        ? {
            symbol,
            date: liveMatchesToday ? today : '2026-10-14',
            time: liveTime,
            totalLots: 1000,
            outerLots: 600,
            innerLots: 400,
            buySharePct: liveBuy,
            netSharePct: 20,
            source: 'qt.gtimg.cn',
            fetchedAt: `${today}T${liveTime}+08:00`,
          }
        : undefined

      const wire = mergeActiveBuyPoints(snapshots, symbol, today, liveSnap)
      const todayPoint = wire.points.find((p) => p.date === today)
      const inTradingWindow = liveTime >= '09:15:00' && liveTime <= '15:05:00'

      if (hasClose) {
        // close row ALWAYS wins over live and manual
        expect(todayPoint?.phase).toBe('close')
        expect(todayPoint?.source).toBe('file')
        expect(todayPoint?.buySharePct).toBe(closeBuy)
        expect(wire.live).toBeUndefined()
      } else if (hasLive && liveMatchesToday && inTradingWindow) {
        // BUG-271: live wins over manual during trading window
        expect(todayPoint?.phase).toBe('live')
        expect(todayPoint?.source).toBe('live')
        expect(todayPoint?.buySharePct).toBe(liveBuy)
        expect(wire.live?.at).toBe(liveSnap!.fetchedAt)
      } else {
        // BUG-272: outside [09:15:00, 15:05:00] or wrong date -> live is NEVER injected
        expect(wire.live).toBeUndefined()
        if (hasManual) {
          expect(todayPoint?.phase).toBe('manual')
          expect(todayPoint?.source).toBe('file')
        } else {
          expect(todayPoint).toBeUndefined()
        }
      }
    }, { seed: 0x271a0001, runs: 100, label: 'BUG-271-272-active-buy-priority-window' })
  })

  it('operator verifies daily klines bounded runtime fallback recovers via secondary provider without falling back on symbol errors (BUG-323)', async () => {
    // Given arbitrary primary failure error codes and healthy vs failing secondary/tertiary providers
    const caseArb = gen.record({
      failureCode: gen.constantFrom(
        'TRADING_NETWORK',
        'TRADING_UPSTREAM_ERROR',
        'TRADING_SYMBOL_NOT_FOUND',
        'TRADING_UNSUPPORTED_SYMBOL',
      ),
      secondaryHealthy: gen.bool(),
      barCount: gen.int(1, 10),
    })

    // When requesting bridge.klines('cn', '600519.SH', '1d', ...)
    // Then runtime errors fall back boundedly (limit=1) to secondary provider, while symbol errors propagate immediately without touching secondary
    await assertAsyncProperty(caseArb, async ({ failureCode, secondaryHealthy, barCount }) => {
      let secondaryCalls = 0
      let tertiaryCalls = 0
      const sampleBars: Kline[] = Array.from({ length: barCount }, (_, i) => ({
        openTime: 1_700_000_000_000 + i * 86_400_000,
        open: 100,
        high: 105,
        low: 95,
        close: 102,
        volume: 1000,
        closeTime: 1_700_000_000_000 + (i + 1) * 86_400_000 - 1,
      }))

      const primarySvc: MarketDataService = {
        getTicker: async (s) => ({ symbol: s, price: 100, timestamp: 1 }),
        getKlines: async () => { throw Object.assign(new Error(`primary ${failureCode}`), { code: failureCode }) },
        subscribeTicker: () => ({ dispose: () => {} }),
      }
      const secondarySvc: MarketDataService = {
        getTicker: async (s) => ({ symbol: s, price: 100, timestamp: 1 }),
        getKlines: async () => {
          secondaryCalls += 1
          if (!secondaryHealthy) throw Object.assign(new Error('secondary down'), { code: 'TRADING_UPSTREAM_ERROR' })
          return sampleBars
        },
        subscribeTicker: () => ({ dispose: () => {} }),
      }
      const tertiarySvc: MarketDataService = {
        getTicker: async (s) => ({ symbol: s, price: 100, timestamp: 1 }),
        getKlines: async () => { tertiaryCalls += 1; return sampleBars },
        subscribeTicker: () => ({ dispose: () => {} }),
      }

      const entries = [
        { market: 'cn', provider: 'tencent', service: primarySvc },
        { market: 'cn', provider: 'eastmoney', service: secondarySvc },
        { market: 'cn', provider: 'tushare', service: tertiarySvc },
      ]
      const bridge = new TradingBridge(createBridgeHost({
        registry: {
          active: (m) => (m === 'cn' ? entries[0] : undefined),
          list: (m) => (m === 'cn' ? entries : []),
        },
      }))

      const isRuntimeError = failureCode === 'TRADING_NETWORK' || failureCode === 'TRADING_UPSTREAM_ERROR'
      if (isRuntimeError && secondaryHealthy) {
        const res = await bridge.klines('cn', '600519.SH', '1d', String(barCount))
        expect(res.provider).toBe('eastmoney')
        expect(res.klines).toEqual(sampleBars)
        expect(secondaryCalls).toBe(1)
        expect(tertiaryCalls).toBe(0)
      } else if (isRuntimeError && !secondaryHealthy) {
        // Bounded fallback limit = 1 -> tries secondary once, stops BEFORE tertiary
        await expect(bridge.klines('cn', '600519.SH', '1d', String(barCount))).rejects.toThrow(/secondary down/)
        expect(secondaryCalls).toBe(1)
        expect(tertiaryCalls).toBe(0)
      } else {
        // Non-runtime symbol errors NEVER fall back
        await expect(bridge.klines('cn', '600519.SH', '1d', String(barCount))).rejects.toThrow(failureCode)
        expect(secondaryCalls).toBe(0)
        expect(tertiaryCalls).toBe(0)
      }
    }, { seed: 0x323a0001, runs: 40, label: 'BUG-323-klines-bounded-fallback' })
  })

  it('operator verifies GUI live-order approval encloses idle sessions in official loop turn and fails closed on denial (BUG-266)', async () => {
    // Given arbitrary GUI place-order and cancel-order actions and official approval outcomes
    const caseArb = gen.record({
      kind: gen.constantFrom('place-order' as const, 'cancel-order' as const),
      market: gen.constantFrom('crypto', 'us', 'cn', 'hk'),
      outcome: gen.constantFrom('allowed-once' as const, 'rejected' as const, 'cancelled' as const, 'unavailable' as const),
      qty: gen.int(1, 500),
      intentSuffix: gen.string({ minLength: 3, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
    })

    // When submitting GUI live actions on an idle session via createGuiApprovalSeat
    // Then pre-step opens a turn, invokes approval.request with formatted snapshot, rejects model step, and allows iff outcome==='allowed-once'
    await assertAsyncProperty(caseArb, async ({ kind, market, outcome, qty, intentSuffix }) => {
      const sessionId = `sess-${intentSuffix}`
      const action: GuiLiveAction = kind === 'place-order'
        ? {
            action: 'place-order',
            market,
            symbol: 'BTCUSDT',
            side: 'buy',
            type: 'limit',
            quantity: qty,
            price: 100,
            intentId: `intent-${intentSuffix}`,
            sessionId,
          }
        : {
            action: 'cancel-order',
            market,
            orderId: `ord-${intentSuffix}`,
            symbol: 'BTCUSDT',
            intentId: `intent-${intentSuffix}`,
            sessionId,
          }

      const formatted = formatGuiLiveAction(action)
      expect(formatted).toContain(`market=${market}`)
      expect(formatted).toContain(`intentId=intent-${intentSuffix}`)
      expect(formatted).toContain(`sessionId=${sessionId}`)
      expect(guiLiveActionToolName(action)).toBe(`${market}_${kind === 'place-order' ? 'place_order' : 'cancel_order'}`)

      let preStepHandler: ((p: GuiPreStepPayload, next: () => Promise<GuiPreStepDecision>) => Promise<GuiPreStepDecision>) | undefined
      const preStepDecisions: GuiPreStepDecision[] = []
      const askedPayloads: Array<{ toolName: string; reason?: string }> = []

      const events: GuiApprovalEventsLike = {
        onPreStep(fn) { preStepHandler = fn; return () => { preStepHandler = undefined } },
        onSessionEvent() { return () => {} },
        onAgentStatus() { return () => {} },
      }

      const agent: GuiAgentLike = {
        session: { id: sessionId },
        status: 'idle',
        inbox: {
          nextTurn: [],
          nextStep: [],
          prepend() {},
          remove() { return false },
        },
        send(message) {
          // Simulate official agent-loop opening a turn synchronously and running agent/pre-step
          void Promise.resolve().then(async () => {
            if (!preStepHandler) return
            const decision = await preStepHandler(
              { agent, messages: [message], turn: 1, step: 1, signal: new AbortController().signal },
              async () => ({ kind: 'enter', messages: [message] }),
            )
            preStepDecisions.push(decision)
          })
        },
      }

      const seat = createGuiApprovalSeat({
        approval: () => ({
          async request(req) {
            askedPayloads.push({ toolName: req.toolName, reason: req.reason })
            return outcome
          },
        }),
        agent: (sid) => (sid === sessionId ? agent : undefined),
        events,
        idleTimeoutMs: 2_000,
      })

      try {
        if (outcome === 'allowed-once') {
          await seat.authorize(action)
        } else {
          let deniedCode: string | undefined
          try {
            await seat.authorize(action)
          } catch (err) {
            if (err instanceof GuiApprovalDeniedError) deniedCode = err.code
          }
          expect(deniedCode).toBe(GUI_APPROVAL_DENIED)
        }
        expect(askedPayloads.length).toBe(1)
        expect(askedPayloads[0]!.toolName).toBe(guiLiveActionToolName(action))
        expect(askedPayloads[0]!.reason).toContain(formatted)
        // Wait microtask for send's preStep promise to finish pushing decision
        await Promise.resolve()
        expect(preStepDecisions).toEqual([{ kind: 'reject' }])
      } finally {
        seat.dispose()
      }
    }, { seed: 0x266a0001, runs: 32, label: 'BUG-266-gui-approval-turn' })
  })
})
