import type { Context } from '@deepseek-ai/cordis'
import type { MarketDataService, NewsAggregator } from '@dshtrading/api'
import { describe, expect, it } from 'vitest'
import {
  clampNumber,
  createKitToolRegistrar,
  createMarketSkillKit,
  decodeXmlText,
  dedupeNewsItems,
  extractXmlTag,
  fetchNewsText,
  formatNewsToolResult,
  inNewsWindow,
  matchesNewsSymbol,
  parseAtomEntries,
  parseRssItems,
  readKitNewsSources,
  registerKitNewsAggregator,
  renderNewsItem,
  resolveKitMarketData,
  runNewsAggregation,
} from '../src/kit-helpers.ts'

describe('base kit-helpers skill kit and context wiring', () => {
  it('operator builds market skill kit with market-only specs, whitelist view, and custom reader', async () => {
    // Given two market skill specs and an in-memory file reader
    const readPaths: string[] = []
    const kit = createMarketSkillKit({
      providerName: 'dsh-trading-crypto',
      skillsDirUrl: new URL('../assets/skills/', import.meta.url),
      marketSkills: [
        { name: 'alpha-skill', description: 'Alpha skill', file: 'alpha-skill/SKILL.md' },
        { name: 'beta-skill', description: 'Beta skill', file: 'beta-skill/SKILL.md' },
      ],
      readSkillFile: async (locator) => {
        readPaths.push(locator.pathname)
        return `---\nname: alpha-skill\ndescription: Alpha\n---\n\n# body for ${locator.pathname.split('/').slice(-2).join('/')}`
      },
    })

    // When listing candidates, loading one skill, testing fallback, and filtering with whitelist view
    const all = await kit.provider.list()
    const loaded = await kit.provider.get(all[0]!)
    const fallback = await kit.provider.get({ ...all[0]!, name: 'missing-fallback' })
    const restricted = kit.providerForSkills(['alpha-skill'])
    const restrictedList = await restricted.list()

    const emptyKit = createMarketSkillKit({
      providerName: 'dsh-trading-empty',
      skillsDirUrl: new URL('../assets/skills/', import.meta.url),
      marketSkills: [],
    })

    // Then kit exposes only its declared market skills, strips frontmatter, enforces whitelist, and empty kit rejects get
    expect(all.map((s) => s.name)).toEqual(['alpha-skill', 'beta-skill'])
    expect(loaded.content).toBe('# body for alpha-skill/SKILL.md')
    expect(loaded.path?.endsWith('alpha-skill/SKILL.md') || loaded.path?.endsWith('alpha-skill\\SKILL.md')).toBe(true)
    expect(fallback.name).toBe('alpha-skill')
    expect(restrictedList.map((s) => s.name)).toEqual(['alpha-skill'])
    expect(() => kit.providerForSkills(['does-not-exist'])).toThrow(/unknown skills/)
    await expect(restricted.get(all[1]!)).rejects.toThrow(/not in whitelist/)
    await expect(emptyKit.provider.get(all[0]!)).rejects.toThrow(/no bundled skill candidates/)
    expect(readPaths.length).toBe(2)
  })

  it('operator wires market data lookup, router news sources, news registry, and tool registration', () => {
    // Given fake contexts with registry-first, legacy fallback, news registry, and tool registrar
    const regMarket: MarketDataService = {
      getTicker: async (symbol) => ({ symbol, price: 10, timestamp: 1 }),
      getKlines: async () => [],
      subscribeTicker: () => ({ dispose() {} }),
    }
    const legacyMarket: MarketDataService = {
      getTicker: async (symbol) => ({ symbol, price: 20, timestamp: 1 }),
      getKlines: async () => [],
      subscribeTicker: () => ({ dispose() {} }),
    }

    const registeredTools = new Map<string, { name: string }>()
    const infoLogs: string[] = []
    const registeredNews: Array<{ market: string; agg: NewsAggregator }> = []
    let effectDisposed = 0

    const ctx = {
      get(key: string) {
        if (key === 'tradingMarketDataRegistry') return { active: (m: string) => (m === 'us' ? { service: regMarket } : undefined) }
        if (key === 'tradingHkMarketData') return legacyMarket
        if (key === 'tradingMarketRouter') return { newsSources: (m: string) => (m === 'us' ? ['yahoo'] : undefined) }
        return undefined
      },
      inject(_deps: string[], cb: (scope: unknown) => void) {
        cb({
          tradingNewsRegistry: {
            register(market: string, agg: NewsAggregator) {
              registeredNews.push({ market, agg })
              return () => { effectDisposed += 1 }
            },
          },
        })
      },
      effect(fn: () => (() => void) | void) {
        const d = fn()
        if (typeof d === 'function') d()
      },
      logger: () => ({
        info(msg: string) { infoLogs.push(msg) },
      }),
      tools: {
        get: (name: string) => registeredTools.get(name),
        register(tool: { name: string }) {
          registeredTools.set(tool.name, tool)
          return () => registeredTools.delete(tool.name)
        },
      },
    } as unknown as Context

    // When invoking context wiring helpers
    const usData = resolveKitMarketData(ctx, 'us', 'tradingUsMarketData')
    const hkData = resolveKitMarketData(ctx, 'hk', 'tradingHkMarketData')
    const usSources = readKitNewsSources(ctx, 'us')
    const hkSources = readKitNewsSources(ctx, 'hk')
    const agg: NewsAggregator = async () => ({ items: [], unavailable: [] })
    registerKitNewsAggregator(ctx, 'us', agg)

    const registerOnce = createKitToolRegistrar(ctx, 'dsh-trading-us-kit')
    const dispose1 = registerOnce({ name: 'us_get_news' })
    const dispose2 = registerOnce({ name: 'us_get_news' })
    const noToolsRegister = createKitToolRegistrar({} as unknown as Context, 'empty-kit')

    // Then registry-first wins, fallback works, duplicate tool logs and skips, and news effect registers
    expect(usData).toBe(regMarket)
    expect(hkData).toBe(legacyMarket)
    expect(usSources).toEqual(['yahoo'])
    expect(hkSources).toBeUndefined()
    expect(registeredNews.length).toBe(1)
    expect(effectDisposed).toBe(1)
    expect(typeof dispose1).toBe('function')
    expect(dispose2).toBeUndefined()
    expect(infoLogs.length).toBe(1)
    expect(noToolsRegister({ name: 'x' })).toBeUndefined()
  })
})

describe('base kit-helpers news parsing, aggregation, and formatting', () => {
  it('operator decodes XML entities and parses RSS and Atom feeds cleanly', () => {
    // Given RSS 2.0 and Atom XML payloads with CDATA, numeric entities, and invalid entries
    const rss = [
      '<rss><channel>',
      '<item><title><![CDATA[AAPL &amp; MSFT &#65; &#x42; &#99999999;]]></title><link>https://example.test/1</link><pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate><source>Reuters</source></item>',
      '<item><title>Fallback Src</title><link>https://example.test/fb</link><pubDate>Mon, 01 Dec 2026 09:00:00 GMT</pubDate></item>',
      '<item><title>No Link</title><pubDate>Mon, 01 Dec 2026 10:00:00 GMT</pubDate></item>',
      '<item><title>Bad Date</title><link>https://example.test/2</link><pubDate>not-a-date</pubDate></item>',
      '</channel></rss>',
    ].join('')
    const atom = [
      '<feed>',
      '<entry><title>Form   8-K &lt;Apple&gt;</title><link href="https://sec.test/8k?a=1&amp;b=2" /><updated>2026-12-01T11:00:00Z</updated></entry>',
      '<entry><title>Form 10-K</title><link>https://sec.test/10k</link><published>2026-12-01T10:00:00Z</published></entry>',
      '<entry><title>Invalid</title><link href="" /><updated>bad</updated></entry>',
      '<entry><title>No Date</title><link href="https://sec.test/nodate" /><updated>bad</updated></entry>',
      '</feed>',
    ].join('')

    // When decoding and parsing both feeds
    const rssItems = parseRssItems(rss, 'fallback')
    const atomItems = parseAtomEntries(atom, 'sec-edgar')

    // Then valid entries parse with decoded text and invalid entries are skipped
    expect(decodeXmlText('&quot;hi&apos;')).toBe('"hi\'')
    expect(extractXmlTag('<a/>', 'missing')).toBe('')
    expect(rssItems.length).toBe(2)
    expect(rssItems[0]).toEqual({
      source: 'Reuters',
      title: 'AAPL & MSFT A B &#99999999;',
      url: 'https://example.test/1',
      publishedAt: '2026-12-01T10:00:00.000Z',
    })
    expect(rssItems[1]?.source).toBe('fallback')
    expect(atomItems).toEqual([
      {
        source: 'sec-edgar',
        title: 'Form 8-K <Apple>',
        url: 'https://sec.test/8k?a=1&b=2',
        publishedAt: '2026-12-01T11:00:00.000Z',
      },
      {
        source: 'sec-edgar',
        title: 'Form 10-K',
        url: 'https://sec.test/10k',
        publishedAt: '2026-12-01T10:00:00.000Z',
      },
    ])
  })

  it('operator fetches news text, filters, deduplicates, aggregates fail-soft, and formats output', async () => {
    // Given fetch stubs and multi-source news fetchers including one failure and duplicates
    const okFetch = (async () => new Response('hello', { status: 200 })) as unknown as typeof fetch
    const errFetch = (async () => new Response('denied', { status: 502 })) as unknown as typeof fetch
    const now = Date.parse('2026-12-01T12:00:00Z')

    // When fetching text and running news aggregation
    const text = await fetchNewsText('https://news.test/feed', {
      sourceName: 'yahoo',
      userAgent: 'test-agent',
      fetchImpl: okFetch,
    })
    await expect(fetchNewsText('https://news.test/fail', {
      sourceName: 'yahoo',
      userAgent: 'test-agent',
      fetchImpl: errFetch,
      headers: { 'x-k': '1' },
    })).rejects.toThrow('yahoo: HTTP 502 — denied')
    await expect(fetchNewsText('https://news.test/fail-empty', {
      sourceName: 'yahoo',
      userAgent: 'test-agent',
      fetchImpl: (async () => new Response('', { status: 500 })) as unknown as typeof fetch,
    })).rejects.toThrow('yahoo: HTTP 500')

    const noDedupe = await runNewsAggregation([
      { id: 'raw-fail', run: async () => { throw 'string-err' } },
      { id: 'ok', run: async () => [{ source: 'ok', title: 'X', url: 'https://x', publishedAt: '2026-12-01T11:00:00Z' }] },
    ], { now })
    expect(noDedupe.items.length).toBe(1)
    expect(noDedupe.unavailable).toEqual(['string-err'])
    expect(matchesNewsSymbol({ source: 'a', title: 'any' }, undefined)).toBe(true)

    const diskKit = createMarketSkillKit({
      providerName: 'dsh-trading-disk',
      skillsDirUrl: new URL('../assets/skills/', import.meta.url),
      marketSkills: [{ name: 'trading-risk-checklist', description: 'risk', file: 'trading-risk-checklist/SKILL.md' }],
    })
    const diskSkill = await diskKit.provider.get((await diskKit.provider.list())[0]!)
    expect(diskSkill.content.startsWith('---')).toBe(false)
    expect(diskSkill.content.length).toBeGreaterThan(20)

    const aggregated = await runNewsAggregation([
      {
        id: 'yahoo',
        run: async () => [
          { source: 'yahoo', title: 'AAPL beats earnings', url: 'https://y/1', publishedAt: '2026-12-01T11:00:00Z' },
          { source: 'yahoo', title: 'Old AAPL story', url: 'https://y/old', publishedAt: '2026-11-20T00:00:00Z' },
          { source: 'yahoo', title: 'Unrelated TSLA', url: 'https://y/tsla', publishedAt: '2026-12-01T11:30:00Z' },
        ],
      },
      {
        id: 'googlenews',
        run: async () => [
          { source: 'googlenews', title: 'AAPL   beats earnings', url: 'https://g/1', publishedAt: '2026-12-01T10:30:00Z' },
          { source: 'googlenews', title: 'Related by code', url: 'https://g/2', publishedAt: '2026-12-01T11:45:00Z', relatedCodes: ['aapl'] },
        ],
      },
      {
        id: 'sec-edgar',
        maxAgeMs: 30 * 86_400_000,
        run: async () => [
          { source: 'sec-edgar', title: 'Form 8-K Filing', url: 'https://sec/1', publishedAt: '2026-11-25T10:00:00Z' },
        ],
      },
      {
        id: 'broken',
        run: async () => { throw new Error('broken: timeout') },
      },
      {
        id: 'disabled-src',
        run: async () => { throw new Error('should not run') },
      },
    ], {
      now,
      windowHours: 24,
      limit: 10,
      symbol: 'aapl',
      sources: ['yahoo', 'googlenews', 'sec-edgar', 'broken'],
      alwaysMatchSources: new Set(['sec-edgar']),
      dedupe: true,
    })

    const formatted = formatNewsToolResult('us_get_news', aggregated, { symbol: 'aapl', windowHours: 24 })
    const emptyFormatted = formatNewsToolResult('us_get_news', { items: [], unavailable: [] })

    // Then filtering, per-source window override, dedupe, fail-soft unavailable, and formatting match exact contract
    expect(text).toBe('hello')
    expect(clampNumber(undefined, 20, 1, 50)).toBe(20)
    expect(clampNumber(999, 20, 1, 50)).toBe(50)
    expect(clampNumber(-3, 20, 1, 50)).toBe(1)
    expect(inNewsWindow('invalid', now, 1000)).toBe(false)
    expect(matchesNewsSymbol({ source: 'a', title: 'any' }, '   ')).toBe(true)
    expect(dedupeNewsItems(aggregated.items).length).toBe(3)
    expect(aggregated.items.map((i) => i.url)).toEqual(['https://g/2', 'https://y/1', 'https://sec/1'])
    expect(aggregated.unavailable).toEqual(['broken: timeout'])
    expect(renderNewsItem(aggregated.items[0]!)).toContain('[googlenews]')
    expect(formatted).toContain('us_get_news — 3 item(s) symbol=AAPL, window=24h')
    expect(formatted).toContain('source(s) unavailable this call: broken: timeout')
    expect(emptyFormatted).toBe('us_get_news: no news items found within the requested window.')
  })
})
