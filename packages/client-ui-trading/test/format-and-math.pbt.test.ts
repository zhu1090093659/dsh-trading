/**
 * Deterministic property-based regression tests for A-BATCH-06-CLIENT-UI-TRADING (Part 1/3: Format, Math, Coordinates & Catalog).
 * Covers 13 historical bugs: BUG-053, BUG-057, BUG-076, BUG-078, BUG-080, BUG-098, BUG-125,
 * BUG-132, BUG-166, BUG-167, BUG-168, BUG-275, BUG-329.
 *
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest'
import type { Coordinate } from 'lightweight-charts'
import { TASK_PERMISSIONS } from '@dshtrading/api'
import { assertProperty, gen } from '../../test-support/src/pbt.ts'
import { getMergedCatalog, searchAllMarkets, searchSymbols } from '../src/client/symbol-catalog.ts'
import { chartXToContainerX, containerXToChartX, visibleDayMarkXs } from '../src/client/chart-coordinate.ts'
import { formatScaled } from '../src/client/FundamentalsStage.tsx'
import { changePercent, directionColor, fmtAxis, fmtChange, fmtClock, fmtCompact, fmtCountdown, fmtFundingRate, fmtPercent, fmtPrice, priceDigits, scaleLocaleOf } from '../src/client/format.ts'
import { deriveFiveDaySlice, flattenWatchlists, resolveDisplayName } from '../src/client/chart-shared.ts'
import { calculateOrderRatioQuantity } from '../src/client/OrderPanel.tsx'
import { en, zh } from '../src/client/locales.ts'
import { inferInputMarket, normalizeSymbolInput } from '../src/client/market-vocab.ts'
import { axisMinimumWidth, percentAxisRef, percentLabel, percentLabelCandidates } from '../src/client/axis-width.ts'
import { aggregateHoldings, detailRowOf, isCashPosition } from '../src/client/holdings-aggregate.ts'
import type { TaggedPosition } from '../src/client/holdings-types.ts'
import { rightbarStore } from '../src/client/rightbar-store.ts'
import type { MarketId } from '../src/client/types.ts'

const ALL_CATALOG_MARKETS = ['cn', 'hk', 'us', 'crypto', 'futures', 'global'] as const

describe('A-BATCH-06 PBT: format, math, coordinates and catalog', () => {
  it('user searching symbols with pinyin, whitespace, or regex metacharacters gets deterministic unique results without throwing (BUG-053)', () => {
    // Given arbitrary query strings including regex metacharacters, mixed casing, and known pinyin prefixes
    const queryArb = gen.oneOf(
      gen.constantFrom('', '   ', 'maotai', 'TENGXUN', 'pingguo', 'btc', 'aapl', '.*+?^${}()|[]\\', '600519', '00700', '  NVDA  '),
      gen.utf16EdgeString(20),
    )
    const marketArb = gen.constantFrom(...ALL_CATALOG_MARKETS)
    const limitArb = gen.int(1, 20)

    // When searching within a market and across all markets
    // Then calls never throw, respect limit, return deduplicated entries, and are deterministic across repeated calls
    assertProperty(
      gen.tuple(marketArb, queryArb, limitArb),
      ([market, query, limit]) => {
        const first = searchSymbols(market, query, limit)
        const second = searchSymbols(market, query, limit)
        expect(first).toEqual(second)
        expect(first.length).toBeLessThanOrEqual(limit)
        const keys = new Set(first.map(item => `${item.market}:${item.symbol}`))
        expect(keys.size).toBe(first.length)

        const multi = searchAllMarkets(query, ALL_CATALOG_MARKETS, limit)
        expect(multi.length).toBeLessThanOrEqual(limit)
        const multiKeys = new Set(multi.map(item => `${item.market}:${item.symbol}`))
        expect(multiKeys.size).toBe(multi.length)
      },
      { seed: 0x6053, runs: 80, label: 'BUG-053 symbol search resilience' },
    )
  })

  it('user dragging chart range selection experiences exact inverse coordinate transforms between pane and container X (BUG-057)', () => {
    // Given finite container coordinates x and non-negative left price-axis widths w
    const inputArb = gen.tuple(
      gen.float(-500, 4000),
      gen.float(0, 300),
    )

    // When converting containerX -> chartX -> containerX
    // Then round-trip matches x exactly, containerXToChartX equals x - w, and null stays null
    assertProperty(
      inputArb,
      ([x, w]) => {
        const paneX = containerXToChartX(x, w)
        expect(paneX).toBeCloseTo(x - w, 9)
        const restored = chartXToContainerX(paneX as Coordinate, w)
        expect(restored).not.toBeNull()
        expect(restored!).toBeCloseTo(x, 9)
        expect(chartXToContainerX(null, w)).toBeNull()
      },
      { seed: 0x6057, runs: 100, label: 'BUG-057 pane/container X inverse' },
    )
  })

  it('user reading scaled financial metrics in zh or en sees locale-appropriate units with no NaN or Infinity leakage (BUG-076)', () => {
    // Given arbitrary finite values across orders of magnitude and both zh/en locale scales
    const localeArb = gen.constantFrom<'zh' | 'en'>('zh', 'en')
    const valArb = gen.oneOf(
      gen.constantFrom(0, -0, 1, -1, 9999, 1e4, 1e6, 1e8, 1e9, 1e11, 1e12, -1e12),
      gen.float(-1e13, 1e13),
    )

    // When formatting via formatScaled, fmtCompact, and scaleLocaleOf
    // Then outputs are finite-formatted without NaN/Infinity and preserve zh/en sentinel mapping
    expect(scaleLocaleOf(() => zh['fundamentals.scale'])).toBe('zh')
    expect(scaleLocaleOf(() => en['fundamentals.scale'])).toBe('en')
    assertProperty(
      gen.tuple(valArb, localeArb),
      ([value, locale]) => {
        const scaled = formatScaled(value, locale)
        const compact = fmtCompact(value, locale)
        expect(scaled.length).toBeGreaterThan(0)
        expect(compact.length).toBeGreaterThan(0)
        expect(scaled).not.toContain('NaN')
        expect(scaled).not.toContain('Infinity')
        expect(compact).not.toContain('NaN')
        expect(compact).not.toContain('Infinity')
        if (value < 0 && scaled !== '0' && scaled !== '-0') {
          expect(scaled.startsWith('-')).toBe(true)
        }
        const divYi = locale === 'zh' ? 1e8 : 1e6
        const divWan = locale === 'zh' ? 1e4 : 1e3
        expect(Number.isFinite(value / divYi)).toBe(true)
        expect(Number.isFinite(value / divWan)).toBe(true)
        expect(directionColor(value, 'red-up').length).toBeGreaterThan(0)
        expect(directionColor(value, 'green-up').length).toBeGreaterThan(0)
        expect(fmtChange(value)).not.toContain('NaN')
        expect(fmtPercent(value)).not.toContain('NaN')
        expect(fmtAxis(value)).not.toContain('NaN')
        expect(fmtFundingRate(value)).not.toContain('NaN')
      },
      { seed: 0x6076, runs: 100, label: 'BUG-076 locale financial scaling' },
    )
    expect(fmtClock(1_700_000_000_000).length).toBeGreaterThan(0)
    expect(fmtCountdown(1_700_000_060_000, 1_700_000_000_000).length).toBeGreaterThan(0)
    expect(resolveDisplayName({ market: 'cn', symbol: '600519.SH', name: '600519.SH (A股)' }, { symbol: '600519.SH', name: '贵州茅台', price: 1500, timestamp: 1 }, '600519.SH')).toBe('贵州茅台')
    expect(flattenWatchlists({ us: [{ market: 'us', symbol: 'AAPL', name: 'Apple' }] }, ['us'])).toHaveLength(1)
    expect(deriveFiveDaySlice(null, null, '5d', 'cn', 1).fiveDayBars).toBeNull()
  })

  it('user searching non-existent or garbage symbols never receives fabricated ghost stock entries (BUG-078)', () => {
    // Given arbitrary garbage, CJK, and synthetic non-existent query strings
    const garbageArb = gen.oneOf(
      gen.constantFrom('ZZZZZZ999', '不存在的股票XYZ', 'FAKE12345', '999999.XX', '@@@###$$$'),
      gen.string({ minLength: 1, maxLength: 16 }),
    )
    const marketArb = gen.constantFrom(...ALL_CATALOG_MARKETS)

    // When searching symbol catalog per market and across all markets
    // Then every returned item must exist verbatim in getMergedCatalog(item.market)
    assertProperty(
      gen.tuple(marketArb, garbageArb),
      ([market, query]) => {
        const knownForMarket = new Set(getMergedCatalog(market).map(e => e.symbol))
        for (const hit of searchSymbols(market, query, 20)) {
          expect(knownForMarket.has(hit.symbol)).toBe(true)
        }
        for (const hit of searchAllMarkets(query, ALL_CATALOG_MARKETS, 20)) {
          const marketSet = new Set(getMergedCatalog(hit.market).map(e => e.symbol))
          expect(marketSet.has(hit.symbol)).toBe(true)
        }
      },
      { seed: 0x6078, runs: 80, label: 'BUG-078 no fabricated ghost symbols' },
    )
  })

  it('user clicking quick-order position ratios gets board-lot floored buy quantities within cash and exact full-position sell clearance (BUG-080)', () => {
    // Given arbitrary cash, reference price, held position size (including odd lots), market, and ratio
    const specArb = gen.record({
      availableCash: gen.float(0, 2_000_000),
      referencePrice: gen.float(0.05, 50_000),
      currentPositionSize: gen.float(0, 50_000),
      ratio: gen.oneOf(gen.constantFrom(-0.5, 0, 0.25, 0.5, 0.75, 1, 1.5), gen.float(0.01, 1)),
      market: gen.constantFrom<MarketId>('cn', 'hk', 'us', 'crypto'),
    })

    // When calculating quick-order quantities for buy and sell sides
    // Then buy respects lotSize & cash budget, ratio<=0 yields '0', and sell ratio>=1 clears exact held size
    assertProperty(
      specArb,
      ({ availableCash, referencePrice, currentPositionSize, ratio, market }) => {
        const isSharesUnit = market !== 'crypto'
        const symbol = market === 'cn' ? '600519.SH' : market === 'hk' ? '00700.HK' : market === 'us' ? 'AAPL' : 'BTCUSDT'
        const lotSize = market === 'cn' || market === 'hk' ? 100 : 1

        const buyStr = calculateOrderRatioQuantity({
          side: 'buy', ratio, availableCash, currentPositionSize, referencePrice, isSharesUnit, market, symbol,
        })
        const buyQty = Number(buyStr)
        expect(Number.isFinite(buyQty)).toBe(true)
        expect(buyQty).toBeGreaterThanOrEqual(0)
        if (ratio <= 0) {
          expect(buyStr).toBe('0')
        } else {
          if (isSharesUnit) {
            expect(Number.isInteger(buyQty)).toBe(true)
            expect(buyQty % lotSize).toBe(0)
          }
          expect(buyQty * referencePrice).toBeLessThanOrEqual(availableCash * ratio + 1e-5)
        }

        const fullSellStr = calculateOrderRatioQuantity({
          side: 'sell', ratio: 1, availableCash, currentPositionSize, referencePrice, isSharesUnit, market, symbol,
        })
        if (currentPositionSize > 0) {
          expect(fullSellStr).toBe(String(currentPositionSize))
        } else {
          expect(fullSellStr).toBe('0')
        }
      },
      { seed: 0x6080, runs: 120, label: 'BUG-080 quick-order ratio math' },
    )
  })

  it('operator editing scheduled task permissions always sees a distinct follow-default label separate from every concrete permission (BUG-098)', () => {
    // Given every concrete permission in TASK_PERMISSIONS across both zh and en locales
    const caseArb = gen.tuple(
      gen.constantFrom(...TASK_PERMISSIONS),
      gen.constantFrom<'zh' | 'en'>('zh', 'en'),
    )

    // When constructing the default-permission option label matching ScheduledTasksPanel
    // Then the default option label never duplicates any concrete TASK_PERMISSIONS item label
    assertProperty(
      caseArb,
      ([sessionDefault, locale]) => {
        const dict = locale === 'zh' ? zh : en
        const defaultLabel = `${dict['tasks.permission.default']} (${sessionDefault})`
        expect(defaultLabel).toContain(sessionDefault)
        for (const concrete of TASK_PERMISSIONS) {
          expect(defaultLabel).not.toBe(concrete)
        }
      },
      { seed: 0x6098, runs: 40, label: 'BUG-098 distinct task permission labels' },
    )
  })

  it('user viewing prices >= 1 with non-zero third decimal keeps 0.001 tick precision without truncating to 2 digits (BUG-125)', () => {
    // Given positive prices p >= 1 with a guaranteed non-zero 3rd decimal digit (e.g. HK 0.001 ticks)
    const tickArb = gen.tuple(
      gen.int(1, 999),
      gen.int(0, 99),
      gen.int(1, 9),
    )

    // When computing priceDigits(p) and formatting with fmtPrice(p)
    // Then priceDigits(p) >= 3 and fmtPrice(p) preserves the exact 3rd decimal digit
    assertProperty(
      tickArb,
      ([whole, hundredths, thousandth]) => {
        const price = Number(`${whole}.${String(hundredths).padStart(2, '0')}${thousandth}`)
        expect(priceDigits(price)).toBeGreaterThanOrEqual(3)
        const formatted = fmtPrice(price)
        const parsed = Number(formatted.replace(/,/g, ''))
        expect(parsed).toBeCloseTo(price, 6)
        const dotIdx = formatted.indexOf('.')
        expect(dotIdx).toBeGreaterThan(-1)
        expect(formatted.length - dotIdx - 1).toBeGreaterThanOrEqual(3)
      },
      { seed: 0x6125, runs: 100, label: 'BUG-125 0.001 price tick precision' },
    )
  })

  it('user typing symbols in WatchlistManager gets consistent market classification and idempotent normalization (BUG-132)', () => {
    // Given canonical CN, HK, US, Crypto, and Futures inputs with arbitrary whitespace and casing
    const sampleArb = gen.oneOf(
      gen.map(gen.int(1, 99999), n => ({ raw: `  ${n}  `, expected: 'hk' as const })),
      gen.map(gen.int(1, 99999), n => ({ raw: `hk.${n}`, expected: 'hk' as const })),
      gen.map(gen.constantFrom('600519', '000001', '300750', '688981', '000300'), code => ({ raw: ` ${code} `, expected: 'cn' as const })),
      gen.map(gen.constantFrom('RB2610', 'IF2603', 'AU00', 'CU2605.SHF'), code => ({ raw: code.toLowerCase(), expected: 'futures' as const })),
      gen.map(gen.constantFrom('BTCUSDT', 'ethusdc', 'SOLUSDT'), code => ({ raw: ` ${code}`, expected: 'crypto' as const })),
      gen.map(gen.constantFrom('AAPL', 'msft', 'NVDA', 'TSLA'), code => ({ raw: code, expected: 'us' as const })),
    )

    // When inferring market and normalizing once vs twice
    // Then market matches expected, normalization is idempotent, and normalized form keeps the same inferred market
    assertProperty(
      sampleArb,
      ({ raw, expected }) => {
        const inferred = inferInputMarket(raw)
        expect(inferred).toBe(expected)
        const once = normalizeSymbolInput(inferred, raw)
        const twice = normalizeSymbolInput(inferred, once)
        expect(twice).toBe(once)
        expect(inferInputMarket(once)).toBe(expected)
      },
      { seed: 0x6132, runs: 100, label: 'BUG-132 market inference and normalization' },
    )
  })

  it('user viewing right percentage axis gets stable bounded label widths immune to viewport oscillation (BUG-166)', () => {
    // Given valid positive price envelopes and widening extremes
    const envelopeArb = gen.record({
      base: gen.float(1, 10_000),
      spread: gen.float(0, 500),
      extra: gen.float(0, 500),
    })

    // When computing percentLabelCandidates and axisMinimumWidth
    // Then candidates are 2 finite %-labels, width is finite >= 0, and widening extremes never shrinks max magnitude
    assertProperty(
      envelopeArb,
      ({ base, spread, extra }) => {
        const narrow = {
          minPrice: base,
          maxPrice: base + spread,
          minClose: base,
          maxClose: base + spread,
        }
        const wide = {
          minPrice: base,
          maxPrice: base + spread + extra,
          minClose: base,
          maxClose: base + spread + extra,
        }
        const cNarrow = percentLabelCandidates(narrow)
        const cWide = percentLabelCandidates(wide)
        expect(cNarrow).toHaveLength(2)
        expect(cWide).toHaveLength(2)
        for (const lbl of [...cNarrow, ...cWide]) {
          expect(lbl.endsWith('%')).toBe(true)
          expect(Number.isFinite(Number.parseFloat(lbl))).toBe(true)
        }
        const narrowMaxAbs = Math.max(...cNarrow.map(l => Math.abs(Number.parseFloat(l))))
        const wideMaxAbs = Math.max(...cWide.map(l => Math.abs(Number.parseFloat(l))))
        expect(wideMaxAbs).toBeGreaterThanOrEqual(narrowMaxAbs - 0.02)

        const width = axisMinimumWidth(cWide)
        expect(Number.isFinite(width)).toBe(true)
        expect(width).toBeGreaterThanOrEqual(0)
      },
      { seed: 0x6166, runs: 100, label: 'BUG-166 stable right-axis width bounds' },
    )
  })

  it('user viewing unified holdings always sees cash positions valued at par 1.0 even when equity quotes share the ticker name (BUG-167)', () => {
    // Given cash positions (USD/HKD/CNY/USDT) alongside poisoned equity price maps (e.g. us:USD = 78.43)
    const cashCaseArb = gen.record({
      currency: gen.constantFrom<'USD' | 'HKD' | 'CNY' | 'USDT'>('USD', 'HKD', 'CNY', 'USDT'),
      size: gen.float(0.01, 1_000_000),
      poisonedPrice: gen.float(2, 5000),
      equityPrice: gen.float(1, 1000),
      equitySize: gen.float(1, 500),
    })

    // When aggregating holdings with poisoned prices matching the currency code
    // Then cash row ALWAYS has markPrice === 1, marketValue === size, unrealizedPnl === undefined
    assertProperty(
      cashCaseArb,
      ({ currency, size, poisonedPrice, equityPrice, equitySize }) => {
        const market: MarketId = currency === 'USD' ? 'us' : currency === 'HKD' ? 'hk' : currency === 'CNY' ? 'cn' : 'crypto'
        const cashPos: TaggedPosition = {
          symbol: currency,
          side: 'long',
          size,
          markPrice: poisonedPrice,
          entryPrice: poisonedPrice,
          unrealizedPnl: 9999,
          timestamp: 1_700_000_000_000,
          origin: 'imported',
          account: 'broker-a',
          market,
          currency,
        }
        const stockPos: TaggedPosition = {
          symbol: 'AAPL',
          side: 'long',
          size: equitySize,
          entryPrice: equityPrice,
          timestamp: 1_700_000_000_000,
          origin: 'live',
          account: 'broker-a',
          market: 'us',
          currency: 'USD',
        }
        const prices = {
          [`${market}:${currency}`]: poisonedPrice,
          'us:USD': poisonedPrice,
          'us:AAPL': equityPrice,
        }
        expect(isCashPosition(cashPos)).toBe(true)
        expect(isCashPosition(stockPos)).toBe(false)

        const cashDetail = detailRowOf(cashPos, prices, undefined)
        expect(cashDetail.markPrice).toBe(1)
        expect(cashDetail.marketValue).toBeCloseTo(size, 6)
        expect(cashDetail.unrealizedPnl).toBeUndefined()

        const agg = aggregateHoldings([cashPos, stockPos], prices, undefined)
        const cashAggRow = agg.rows.find(r => r.position.symbol === currency)
        expect(cashAggRow?.markPrice).toBe(1)
        expect(cashAggRow?.marketValue).toBeCloseTo(size, 6)
      },
      { seed: 0x6167, runs: 80, label: 'BUG-167 cash holdings par valuation' },
    )
  })

  it('user sees scaleMargins padded axis bounds and faithful data-sidebar-right-open mirror in rightbarStore (BUG-168)', () => {
    // Given positive price envelopes and a DOM host panel toggling data-sidebar-right-open vs data-rightbar-collapsed
    const rangeArb = gen.record({
      low: gen.float(10, 500),
      span: gen.float(1, 200),
    })

    // When checking padded percentage bounds and mutating rightbar DOM attributes
    // Then padded rise/fall bounds strictly cover raw data extremes, and rightbarStore tracks only data-sidebar-right-open
    assertProperty(
      rangeArb,
      ({ low, span }) => {
        const high = low + span
        const ref = low + span * 0.5
        const [riseStr, fallStr] = percentLabelCandidates({ minPrice: low, maxPrice: high, minClose: low, maxClose: high, ref })
        const rawRise = ((high - ref) / ref) * 100
        const rawFall = ((low - ref) / ref) * 100
        expect(Number.parseFloat(riseStr!)).toBeGreaterThanOrEqual(rawRise - 0.01)
        expect(Number.parseFloat(fallStr!)).toBeLessThanOrEqual(rawFall + 0.01)
      },
      { seed: 0x6168, runs: 80, label: 'BUG-168 axis padding lower/upper coverage' },
    )

    const panel = document.createElement('div')
    panel.setAttribute('data-sidebar-right-panel', '')
    document.body.appendChild(panel)
    const store = rightbarStore()
    const unsub = store.subscribe(() => {})
    try {
      expect(store.getSnapshot()).toBe(false)
      // Setting only data-rightbar-collapsed must NOT flip rightbarStore
      document.body.setAttribute('data-rightbar-collapsed', 'true')
      expect(store.getSnapshot()).toBe(false)
      panel.setAttribute('data-sidebar-right-open', '')
      // Re-subscribe triggers synchronous read() on the panel attribute
      unsub()
      const unsub2 = store.subscribe(() => {})
      expect(store.getSnapshot()).toBe(true)
      panel.removeAttribute('data-sidebar-right-open')
      unsub2()
      const unsub3 = store.subscribe(() => {})
      expect(store.getSnapshot()).toBe(false)
      unsub3()
    } finally {
      panel.remove()
      document.body.removeAttribute('data-rightbar-collapsed')
    }
  })

  it('user viewing five-day boundary dividers sees pane X shifted by left price-axis width and clipped to container bounds (BUG-275)', () => {
    // Given arbitrary pane coordinates (including null off-screen values), dynamic axis widths, and container widths
    const caseArb = gen.record({
      coords: gen.array(gen.oneOf(gen.constant<Coordinate | null>(null), gen.map(gen.float(-200, 1500), n => n as Coordinate)), { minLength: 0, maxLength: 12 }),
      paneOffset: gen.float(0, 180),
      containerWidth: gen.float(100, 1400),
    })

    // When projecting coordinates through chartXToContainerX and visibleDayMarkXs
    // Then every visible divider equals Math.round(x + paneOffset) and lies strictly inside [0, containerWidth]
    assertProperty(
      caseArb,
      ({ coords, paneOffset, containerWidth }) => {
        const expected: number[] = []
        for (const c of coords) {
          const shifted = chartXToContainerX(c, paneOffset)
          if (c === null) {
            expect(shifted).toBeNull()
          } else {
            expect(shifted).toBeCloseTo(Number(c) + paneOffset, 9)
            if (shifted !== null && Number.isFinite(shifted) && shifted >= 0 && shifted <= containerWidth) {
              expected.push(Math.round(shifted))
            }
          }
        }
        const visible = visibleDayMarkXs(coords, paneOffset, containerWidth)
        expect(visible).toEqual(expected)
        for (const vx of visible) {
          expect(vx).toBeGreaterThanOrEqual(0)
          expect(vx).toBeLessThanOrEqual(Math.ceil(containerWidth))
        }
      },
      { seed: 0x6275, runs: 100, label: 'BUG-275 unified divider shift and clip' },
    )
  })

  it('user viewing five-day right-axis percentages sees values anchored identically to official prevClose header change% (BUG-329)', () => {
    // Given positive prices, positive official prevClose, and invalid non-positive/non-finite refs
    const pairArb = gen.tuple(
      gen.float(0.01, 100_000),
      gen.float(0.01, 100_000),
    )

    // When resolving percentAxisRef and formatting percentLabel vs changePercent
    // Then right-axis percentage matches header changePercent exactly, and non-positive refs return null/empty
    assertProperty(
      pairArb,
      ([price, prevClose]) => {
        expect(percentAxisRef(prevClose)).toBe(prevClose)
        const expectedPct = changePercent(price, prevClose)
        expect(expectedPct).not.toBeUndefined()
        expect(percentLabel(price, prevClose)).toBe(`${expectedPct!.toFixed(2)}%`)
      },
      { seed: 0x6329, runs: 100, label: 'BUG-329 five-day prevClose percent anchor' },
    )

    for (const bad of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(percentAxisRef(bad)).toBeNull()
      expect(percentLabel(100, bad ?? null)).toBe('')
    }
  })
})
