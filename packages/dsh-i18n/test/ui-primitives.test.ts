import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  BridgeError,
  asyncResourceReducer,
  buildMetricMatrixRows,
  buildQueryString,
  changePercent,
  compactLocaleOf,
  createBridgeClient,
  createRequestGuard,
  createUiClassResolver,
  cx,
  fetchTradeRows,
  filterTableRows,
  fmtAxis,
  fmtChange,
  fmtClock,
  fmtCompact,
  fmtCountdown,
  fmtFundingRate,
  fmtPercent,
  fmtPriceAuto,
  initialAsyncResourceState,
  modalProps,
  resolveTabKeyIndex,
  shouldCloseModalOnKey,
  sortTableRows,
  tabButtonProps,
  tabPanelProps,
  tabsProps,
  toggleSortState,
  tradeRowsReasonOf,
  trimTrailingZeros,
} from '../src/ui/index.ts'

describe('dsh-i18n shared UI bridge-client', () => {
  it('operator builds clean query strings and executes GET/POST/PUT/PATCH/DELETE and getOptional cleanly', async () => {
    // Given an in-memory fetch stub handling JSON responses and error envelopes
    const seen: Array<{ url: string; method: string; body?: string }> = []
    const fetchImpl = (async (url: string, init?: RequestInit) => {
      seen.push({ url, method: init?.method ?? 'GET', ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      if (url.includes('/401')) return new Response('', { status: 401 })
      if (url.includes('/403')) return new Response('', { status: 403 })
      if (url.includes('/400')) return new Response(JSON.stringify({ code: 'TRADING_NO_TRADE_SERVICE', message: 'unmounted' }), { status: 400 })
      if (url.includes('/500')) return new Response('plain error', { status: 500 })
      if (url.includes('/biz-err')) return new Response(JSON.stringify({ ok: false, code: 'TRADING_CREDENTIALS_MISSING', message: 'no key' }), { status: 200 })
      if (url.includes('/biz-bare')) return new Response(JSON.stringify({ ok: false }), { status: 200 })
      if (url.includes('/positions-bad')) return new Response(JSON.stringify({ ok: true, positions: null }), { status: 200 })
      if (url.includes('/positions')) return new Response(JSON.stringify({ ok: true, positions: [{ symbol: 'AAPL', size: 10 }] }), { status: 200 })
      return new Response(JSON.stringify({ ok: true, echo: url }), { status: 200 })
    }) as unknown as typeof fetch

    const client = createBridgeClient({ basePath: '/dshtrading/api/', fetchImpl })
    const rawClient = createBridgeClient({ basePath: '', fetchImpl })

    // When calling all HTTP verbs, optional gets, error paths, and trade row helpers
    expect(buildQueryString({ market: 'us', symbols: ['AAPL', 'MSFT'], emptyArr: [], blank: '', undef: undefined, nul: null, limit: 10 }))
      .toBe('?market=us&symbols=AAPL%2CMSFT&limit=10')
    expect(buildQueryString({ a: undefined })).toBe('')

    const controller = new AbortController()
    const getRes = await client.get<{ ok: boolean }>('/markets', { market: 'us' }, controller.signal)
    const absRes = await rawClient.request<{ ok: boolean }>('https://direct.test/ping', { headers: { 'x-t': '1' } })
    const postRes = await client.post<{ ok: boolean }>('orders', { symbol: 'AAPL' })
    const putRes = await client.put<{ ok: boolean }>('/item', { v: 1 })
    const patchRes = await client.patch<{ ok: boolean }>('/item', { v: 2 })
    const delRes = await client.del<{ ok: boolean }>('/item', { id: '1' })
    const optOk = await client.getOptional<{ ok: boolean }>('/markets')
    const optFail = await client.getOptional<{ ok: boolean }>('/500')

    await expect(client.get('/401')).rejects.toMatchObject({ status: 401 })
    await expect(client.get('/403')).rejects.toMatchObject({ status: 403 })
    await expect(client.get('/400')).rejects.toMatchObject({ status: 400, code: 'TRADING_NO_TRADE_SERVICE' })
    await expect(client.get('/500')).rejects.toMatchObject({ status: 500 })
    await expect(client.get('/biz-err')).rejects.toMatchObject({ status: 200, code: 'TRADING_CREDENTIALS_MISSING' })
    await expect(client.get('/biz-bare')).rejects.toMatchObject({ status: 200 })

    const okRows = await fetchTradeRows<{ symbol: string }, { positions: Array<{ symbol: string }> }>(client, '/positions', 'positions')
    const emptyBadRows = await fetchTradeRows<{ symbol: string }, { positions: unknown }>(client, '/positions-bad', 'positions')
    const noSvcRows = await fetchTradeRows(client, '/400', 'positions')
    const credRows = await fetchTradeRows(client, '/biz-err', 'positions')
    const unavailRows = await fetchTradeRows(client, '/500', 'positions')

    // Then responses, error codes, and trade row reasons match contract
    expect(getRes.ok && absRes.ok && postRes.ok && putRes.ok && patchRes.ok && delRes.ok).toBe(true)
    expect(optOk?.ok).toBe(true)
    expect(optFail).toBeNull()
    expect(okRows).toEqual({ rows: [{ symbol: 'AAPL', size: 10 }], reason: 'ok' })
    expect(emptyBadRows).toEqual({ rows: [], reason: 'ok' })
    expect(noSvcRows).toEqual({ rows: null, reason: 'no-trade-service' })
    expect(credRows).toEqual({ rows: null, reason: 'credentials-missing' })
    expect(unavailRows).toEqual({ rows: null, reason: 'unavailable' })
    expect(tradeRowsReasonOf(new BridgeError(400, 'bad'))).toBe('no-trade-service')
    expect(tradeRowsReasonOf(new Error('other'))).toBe('unavailable')
    expect(seen.some((s) => s.method === 'POST' && s.body === '{"symbol":"AAPL"}')).toBe(true)
  })
})

describe('dsh-i18n shared UI formatters', () => {
  it('operator formats prices, percents, changes, compact volumes, clocks, countdowns, and funding rates', () => {
    // Given edge, finite, and non-finite numeric inputs
    const sampleMs = new Date(2026, 4, 9, 8, 5, 7).getTime()

    // When invoking every formatter helper
    expect(cx('a', false, null, undefined, '', 'b')).toBe('a b')
    expect(trimTrailingZeros('12.3400')).toBe('12.34')
    expect(trimTrailingZeros('100')).toBe('100')

    expect(fmtPriceAuto(undefined)).toBe('\u2014')
    expect(fmtPriceAuto(0)).toBe('0.00')
    expect(fmtPriceAuto(123.456)).toBe('123.46')
    expect(fmtPriceAuto(0.12345)).toBe('0.1235')
    expect(fmtPriceAuto(0.0001234)).toBe('0.000123')

    expect(fmtPercent(1.745)).toBe('+1.75%')
    expect(fmtPercent(-0.83)).toBe('-0.83%')
    expect(fmtPercent(0)).toBe('0.00%')
    expect(fmtPercent(Number.NaN)).toBe('\u2014')

    expect(fmtChange(2.5)).toBe('+2.50')
    expect(fmtChange(-2.5)).toBe('-2.50')
    expect(fmtChange(0)).toBe('0.00')
    expect(fmtChange(undefined)).toBe('\u2014')

    expect(compactLocaleOf('zh-CN')).toBe('zh')
    expect(compactLocaleOf('en-US')).toBe('en')
    expect(fmtCompact(2.5e8, 'zh')).toBe('2.5\u4ebf')
    expect(fmtCompact(3.2e4, 'zh')).toBe('3.2\u4e07')
    expect(fmtCompact(1500, 'zh')).toBe('1.5K')
    expect(fmtCompact(99.5, 'zh')).toBe('99.5')
    expect(fmtCompact(3.4e9, 'en')).toBe('3.4B')
    expect(fmtCompact(1.25e6, 'en')).toBe('1.25M')
    expect(fmtCompact(4200, 'en')).toBe('4.2K')
    expect(fmtCompact(42, 'en')).toBe('42')
    expect(fmtCompact(undefined, 'en')).toBe('\u2014')

    expect(fmtClock(sampleMs)).toBe('08:05:07')
    expect(fmtAxis(sampleMs, true)).toBe('08:05')
    expect(fmtAxis(sampleMs, false)).toBe('05-09')

    expect(fmtCountdown(undefined, 1000)).toBeUndefined()
    expect(fmtCountdown(1000, 1000)).toBeUndefined()
    expect(fmtCountdown(1000 + 3_720_000, 1000)).toBe('1h 02m')
    expect(fmtCountdown(1000 + 125_000, 1000)).toBe('02m 05s')

    expect(fmtFundingRate(0.0001)).toBe('0.0100%')
    expect(fmtFundingRate(undefined)).toBe('\u2014')
    expect(changePercent(110, 100)).toBeCloseTo(10)
    expect(changePercent(110, 0)).toBeUndefined()
    expect(changePercent(undefined, 100)).toBeUndefined()

    // Then all formatted outputs are deterministic and clean
    expect(true).toBe(true)
  })
})

describe('dsh-i18n shared UI headless primitives and CSS Floor contract', () => {
  it('operator drives async resource states, request guards, WAI-ARIA tabs/modals, tables, and class resolvers', () => {
    // Given request guard, async resource reducer, tab/modal events, table rows, and CSS class map
    const guard = createRequestGuard()
    const t1 = guard.next()
    const t2 = guard.next()
    expect(guard.isCurrent(t1)).toBe(false)
    expect(guard.isCurrent(t2)).toBe(true)
    guard.invalidate()
    expect(guard.isCurrent(t2)).toBe(false)

    // When stepping async resource reducer through all transitions
    let state = initialAsyncResourceState<number>()
    expect(state).toEqual({ status: 'idle', data: undefined, error: undefined })
    state = asyncResourceReducer(state, { type: 'start' })
    expect(state.status).toBe('loading')
    state = asyncResourceReducer(state, { type: 'resolve', data: 7 })
    expect(state).toEqual({ status: 'ready', data: 7, error: undefined })
    state = asyncResourceReducer(state, { type: 'start', keepData: true })
    expect(state).toEqual({ status: 'refreshing', data: 7, error: undefined })
    state = asyncResourceReducer(state, { type: 'reject', error: 'timeout' })
    expect(state).toEqual({ status: 'error', data: 7, error: 'timeout' })
    state = asyncResourceReducer(state, { type: 'reset' })
    expect(state.status).toBe('idle')
    expect(initialAsyncResourceState(9).status).toBe('ready')

    // WAI-ARIA tabs & modal helpers
    let prevented = 0
    const mkKey = (key: string) => ({ key, preventDefault() { prevented += 1 } })
    expect(tabsProps('Sections')).toEqual({ role: 'tablist', 'aria-label': 'Sections' })
    expect(tabButtonProps('st', 'a', true)).toMatchObject({ role: 'tab', 'aria-selected': true, tabIndex: 0, 'data-active': 'true' })
    expect(tabButtonProps('st', 'b', false)).toMatchObject({ role: 'tab', 'aria-selected': false, tabIndex: -1, 'data-active': 'false' })
    expect(tabPanelProps('st', 'a')).toMatchObject({ role: 'tabpanel', 'aria-labelledby': 'st-tab-a' })
    expect(resolveTabKeyIndex(mkKey('ArrowRight'), 2, 3)).toBe(0)
    expect(resolveTabKeyIndex(mkKey('ArrowLeft'), 0, 3)).toBe(2)
    expect(resolveTabKeyIndex(mkKey('Home'), 2, 3)).toBe(0)
    expect(resolveTabKeyIndex(mkKey('End'), 0, 3)).toBe(2)
    expect(resolveTabKeyIndex(mkKey('Enter'), 0, 3)).toBeUndefined()
    expect(resolveTabKeyIndex(mkKey('ArrowRight'), 0, 0)).toBeUndefined()
    expect(modalProps('dlg-title')).toEqual({ role: 'dialog', 'aria-modal': true, 'aria-labelledby': 'dlg-title' })
    expect(shouldCloseModalOnKey(mkKey('Escape'))).toBe(true)
    expect(shouldCloseModalOnKey(mkKey('Tab'))).toBe(false)
    expect(prevented).toBe(5)

    // Declarative sorting, filtering, matrix rows, and CSS class resolver
    const rows = [
      { sym: 'MSFT', pe: 30 },
      { sym: 'AAPL', pe: undefined as number | undefined },
      { sym: 'NVDA', pe: 45 },
      { sym: 'AMD', pe: Number.NaN },
    ]
    const s1 = toggleSortState(undefined, 'pe', 'desc')
    const s2 = toggleSortState(s1, 'pe')
    const s3 = toggleSortState(s2, 'sym', 'asc')
    const sortedNum = sortTableRows(rows, s1, { pe: (r) => r.pe, sym: (r) => r.sym })
    const sortedStr = sortTableRows(rows, s3, { pe: (r) => r.pe, sym: (r) => r.sym })
    const unsorted = sortTableRows(rows, undefined, { pe: (r) => r.pe, sym: (r) => r.sym })
    const filtered = filterTableRows(rows, 'nv', (r) => r.sym)
    const unfiltered = filterTableRows(rows, '   ', (r) => r.sym)
    const matrix = buildMetricMatrixRows(filtered, [
      { key: 'sym', label: 'Symbol', format: (r) => r.sym },
      { key: 'pe', label: 'PE', align: 'right', format: (r) => String(r.pe ?? '-') },
    ], (r) => r.sym)

    const ui = createUiClassResolver({
      btn: 'b',
      btnPrimary: 'bp',
      btnGhost: 'bg',
      btnDanger: 'bd',
      btnSm: 'bs',
      badge: 'k',
      badgeAccent: 'ka',
      badgeUp: 'ku',
      badgeDown: 'kd',
      badgeWarn: 'kw',
      banner: 'n',
      bannerError: 'ne',
      bannerWarn: 'nw',
    })

    // Then sorting puts undefined/NaN last, filtering matches case-insensitively, and class resolver composes cleanly
    expect(s1).toEqual({ key: 'pe', direction: 'desc' })
    expect(s2).toEqual({ key: 'pe', direction: 'asc' })
    expect(sortedNum.map((r) => r.sym).slice(0, 2)).toEqual(['NVDA', 'MSFT'])
    expect(sortedStr[0]?.sym).toBe('AAPL')
    expect(unsorted.length).toBe(4)
    expect(filtered.map((r) => r.sym)).toEqual(['NVDA'])
    expect(unfiltered.length).toBe(4)
    expect(matrix).toEqual([{ key: 'NVDA', cells: ['NVDA', '45'] }])
    expect(ui.button('primary', 'sm', 'extra')).toBe('b bp bs extra')
    expect(ui.button('ghost')).toBe('b bg')
    expect(ui.button('danger')).toBe('b bd')
    expect(ui.badge('accent')).toBe('k ka')
    expect(ui.badge('up')).toBe('k ku')
    expect(ui.badge('down')).toBe('k kd')
    expect(ui.badge('warn')).toBe('k kw')
    expect(ui.banner('error')).toBe('n ne')
    expect(ui.banner('warn')).toBe('n nw')
  })

  it('operator verifies shared primitives.module.css upholds KFL Floor rules (M6, C8, C9, R6, L3)', () => {
    // Given the shared primitives CSS module and tokens stylesheet
    const primitivesCss = readFileSync(fileURLToPath(new URL('../src/ui/primitives.module.css', import.meta.url)), 'utf8')
    const tokensCss = readFileSync(fileURLToPath(new URL('../src/ui/tokens.css', import.meta.url)), 'utf8')
    const withoutComments = primitivesCss.replace(/\/\*[\s\S]*?\*\//g, '')

    // When checking KFL Floor invariants statically across primitives.module.css
    const fontFamilies = [...withoutComments.matchAll(/font-family\s*:\s*([^;]+);/gi)].map((m) => m[1]!.trim())

    // Then zero transition:all (M6), zero raw hex colors (C9), zero raw font-family literals (R6), explicit focus-visible (C8), reduced-motion (L3)
    expect(withoutComments).not.toMatch(/transition\s*:\s*all\b/i)
    expect(withoutComments).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(fontFamilies.every((val) => val === 'inherit' || val === 'var(--dsw-futu-font-mono)')).toBe(true)
    expect(withoutComments).toContain(':focus-visible')
    expect(withoutComments).toContain('prefers-reduced-motion: reduce')
    expect(tokensCss).toContain('--dsw-futu-bg-base')
    expect(tokensCss).toContain("body[data-ds-dark-theme]")
  })
})
