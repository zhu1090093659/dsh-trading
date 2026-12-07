/**
 * 特殊指标 agent 工具面（六只只读工具，保留字面量 defineTool 契约壳）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { FinanceError, type FinanceClient } from './finance-client.ts'
import { SECTOR_CODE_RE, buildUpstreamPath, tierOf, tierTtlMs, type CacheTierConfig, type RouteConfig } from './routes.ts'

export interface IndicatorToolConfig extends RouteConfig, CacheTierConfig { baseUrl: string }

export const INDICATOR_TOOL_NAMES = [
  'special_indicators_get_snapshot',
  'special_indicators_get_sentiment_history',
  'special_indicators_get_sector_ranking',
  'special_indicators_get_sector_series',
  'special_indicators_get_hk_short_top10',
  'special_indicators_get_all',
] as const

const SNAPSHOT_GROUPS = ['basis', 'sentiment', 'hk_short', 'sectors'] as const
type SnapshotGroup = (typeof SNAPSHOT_GROUPS)[number]

const MAX_PRODUCTS = 20
const MAX_SECTOR_ROWS = 60
const MAX_KEY_LIST = 20

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
}

interface ReadResult { payload: unknown; path: string; cacheStale: boolean }
interface GroupResult { value: Record<string, unknown>; stale: boolean; staleSource: string; cacheStale: boolean; notes: string[] }

const describe = (v: unknown): string => {
  const s = JSON.stringify(v)
  return s === undefined ? String(v) : s.length > 120 ? s.slice(0, 120) + '…' : s
}
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)
const asPlainRecord = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)
const rows = (v: unknown): Record<string, unknown>[] | undefined =>
  Array.isArray(v) ? v.filter((r): r is Record<string, unknown> => Boolean(r) && typeof r === 'object' && !Array.isArray(r)) : undefined
const fields = (row: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> => {
  const out: Record<string, unknown> = {}
  for (const k of keys) if (row[k] !== undefined) out[k] = row[k]
  return out
}
const datePart = (v: unknown): string | undefined => { const s = str(v); return s ? /^(\d{4}-\d{2}-\d{2})/.exec(s)?.[1] : undefined }
const maxDate = (vs: readonly (string | undefined)[]): string | undefined => vs.filter((v): v is string => v !== undefined).reduce<string | undefined>((m, v) => (!m || v > m ? v : m), undefined)
const dataBehind = (d: string | undefined, e: string | undefined): boolean => Boolean(d && e && d < e)
const clampArg = (v: unknown, fallback: number, min: number, max: number): number => {
  if (v === undefined || v === null) return fallback
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback
}
const noteIf = (cond: boolean, note: string): string[] => (cond ? [note] : [])
const sourceOf = (config: IndicatorToolConfig, paths: readonly string[]): string =>
  `自有 finance 服务（owner self-hosted，HTTP Basic，${config.baseUrl}）—上游 GET ${paths.join(' + ')}`

async function read(client: FinanceClient, config: IndicatorToolConfig, tool: string, label: string, sub: string, params: Record<string, string | number> = {}): Promise<ReadResult> {
  const tier = tierOf(sub)
  if (!tier) throw new Error(`${tool}: 内部错误：${sub} 不在白名单子路由表里`)
  const p = buildUpstreamPath(sub, params, config)
  if (p === null) throw new Error(`${tool}: ${label} 参数未通过白名单子路由校验（${sub}），未发出请求`)
  try {
    const { payload, meta } = await client.getWithMeta(p, tierTtlMs(tier, config))
    return { payload, path: p, cacheStale: meta.stale === true }
  } catch (error) {
    const detail = error instanceof FinanceError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : String(error)
    throw new Error(`${tool}: ${label} 没拿到数据（上游 GET ${p}）— ${detail}`)
  }
}

function asRecord(tool: string, label: string, result: ReadResult): Record<string, unknown> {
  const rec = asPlainRecord(result.payload)
  if (!rec) throw new Error(`${tool}: ${label} 没拿到数据（上游 GET ${result.path} 返回非对象载荷：${describe(result.payload)}）`)
  return rec
}

function asRows(tool: string, label: string, result: ReadResult): Record<string, unknown>[] {
  const list = rows(result.payload)
  if (!list) throw new Error(`${tool}: ${label} 没拿到数据（上游 GET ${result.path} 返回非数组载荷：${describe(result.payload)}）`)
  return list
}

function staleOf(input: { declared?: boolean | undefined; lag?: boolean | undefined; upstreamSource?: string | undefined; lagSource?: string | undefined; cacheStale: boolean }) {
  const parts = [
    input.declared !== undefined ? `upstream: ${input.upstreamSource ?? 'payload.stale'}`
      : input.lagSource !== undefined ? `derived: ${input.lagSource}` : 'no upstream stale/date signal',
    ...(input.cacheStale ? ['bridge cache served an expired entry (cache_stale)'] : []),
  ]
  return { stale: input.declared ?? input.lag ?? false, stale_source: parts.join('; '), cache_stale: input.cacheStale }
}

const HK_UNITS = {
  weight: '权重（%）',
  latest_pct: '该股卖空成交额占其成交额比例（%，与聚合占比同口径）',
  vs_5d_pct: '百分点（latest_pct 与 5 日均值之差）',
  latest_value: '亿港元',
  five_day_current_value: '亿港元',
  five_day_pct_difference: '百分点',
}
const SECTOR_UNITS = {
  latest_margin: '亿元', daily_change: '亿元', avg_5d_change: '亿元', vs_5d_change: '亿元',
  total_5d_flow: '亿元', chg_pct: '%', index_5d_pct: '%', latest_close: '板块指数点',
}
const RANKING_FIELDS = ['code', 'name', 'type', 'chg_pct', 'latest_margin', 'latest_close', 'daily_change', 'avg_5d_change', 'vs_5d_change', 'total_5d_flow', 'index_5d_pct'] as const
const GROUP_SUBS: Record<SnapshotGroup, string> = {
  basis: '/basis/snapshot', sentiment: '/sentiment/snapshot', hk_short: '/hk-short/snapshot', sectors: '/sectors/snapshot',
}

function mergeHkTop10(weightRows: readonly Record<string, unknown>[], chart: Record<string, unknown>): Record<string, unknown>[] {
  const byCode = new Map((rows(chart.top10) ?? []).filter((r) => str(r.code)).map((r) => [str(r.code)!, r]))
  return weightRows.map((row) => {
    const extra = str(row.code) ? byCode.get(str(row.code)!) : undefined
    return {
      ...fields(row, ['code', 'name', 'weight']),
      ...(extra ? fields(extra, ['latest_pct', 'vs_5d_pct', 'history_days', 'latest_value', 'previous_pct', 'pct_delta']) : {}),
    }
  })
}

function rankingRowsOf(tool: string, label: string, result: ReadResult, limit: number) {
  const ranking = asRows(tool, label, result)
  const list = ranking.slice(0, limit).map((row) => fields(row, RANKING_FIELDS))
  return { list, total: ranking.length, truncated: ranking.length > list.length }
}

async function basisGroup(client: FinanceClient, config: IndicatorToolConfig, tool: string): Promise<GroupResult> {
  const result = await read(client, config, tool, 'snapshot:group=basis', '/basis/snapshot')
  const payload = asRecord(tool, 'snapshot:group=basis', result)
  const products = rows(payload.products) ?? []
  const statsOut = Object.fromEntries(Object.entries(asPlainRecord(payload.stats) ?? {}).map(([k, v]) => {
    const r = asPlainRecord(v)
    return [k, r ? fields(r, ['min', 'max', 'mean', 'last', 'pct', 'p25', 'p75', 'n']) : v]
  }))
  const productsOut = products.slice(0, MAX_PRODUCTS).map((r) => fields(r, ['key', 'name', 'last_spot', 'last_fut', 'last_dt']))
  const expected = maxDate(products.map((r) => datePart(r.last_dt)))
  const stale = staleOf({ cacheStale: result.cacheStale })
  return {
    value: {
      ready: bool(payload.ready), stats: statsOut, products: productsOut, products_count: products.length,
      ...(products.length > productsOut.length ? { products_truncated: true } : {}),
      ...(expected ? { expected_data_date: expected, expected_data_date_source: 'derived: products[].last_dt 的最大日期（日内行情时间，非上游声明的应有数据日）' } : {}),
      ...stale,
    },
    stale: stale.stale, staleSource: stale.stale_source, cacheStale: result.cacheStale,
    notes: noteIf(!expected, 'products[].last_dt 推不出日期，expected_data_date 已省略（不编造）'),
  }
}

async function sentimentGroup(client: FinanceClient, config: IndicatorToolConfig, tool: string): Promise<GroupResult> {
  const result = await read(client, config, tool, 'snapshot:group=sentiment', '/sentiment/snapshot')
  const payload = asRecord(tool, 'snapshot:group=sentiment', result)
  const missing = Array.isArray(payload.missing_components) ? payload.missing_components : []
  const stale = staleOf({ declared: bool(payload.stale), upstreamSource: '/api/sentiment/snapshot.stale', cacheStale: result.cacheStale })
  return {
    value: {
      ...fields(payload, ['market', 'score', 'label', 'label_text', 'date', 'expected_data_date', 'average_5d', 'vs_5d', 'methodology_version', 'source_version', 'coverage']),
      components_count: (rows(payload.components) ?? []).length,
      missing_components: missing.slice(0, MAX_KEY_LIST),
      ...(missing.length > MAX_KEY_LIST ? { missing_components_truncated: true } : {}),
      ...stale,
    },
    stale: stale.stale, staleSource: stale.stale_source, cacheStale: result.cacheStale,
    notes: noteIf(missing.length > 0, 'missing_components 非空：上游有分项缺数据，分数按有效分项口径给出'),
  }
}

async function hkShortGroup(client: FinanceClient, config: IndicatorToolConfig, tool: string): Promise<GroupResult> {
  const result = await read(client, config, tool, 'snapshot:group=hk_short', '/hk-short/snapshot')
  const payload = asRecord(tool, 'snapshot:group=hk_short', result)
  const top10 = rows(payload.top10) ?? []
  const stale = staleOf({ cacheStale: result.cacheStale })
  return {
    value: {
      ...fields(payload, ['ready', 'data_date', 'index_data_date', 'short_data_date', 'last_update', 'data_version', 'updating', 'n_days', 'n_stocks', 'five_day']),
      top10: top10.slice(0, 10).map((r) => fields(r, ['code', 'name', 'weight'])),
      ...(top10.length > 10 ? { top10_truncated: true } : {}),
      ...stale,
    },
    stale: stale.stale, staleSource: stale.stale_source, cacheStale: result.cacheStale,
    notes: [
      ...noteIf(bool(payload.updating) === true, 'updating=true：上游仍在更新本轮数据，读数可能随后被改写'),
      '上游 /api/hk-short/snapshot 不提供 expected_data_date；滞后请比对 index_data_date 与 short_data_date 两条源尾日，或用 special_indicators_get_hk_short_top10（含 chart 声明的 stale）',
    ],
  }
}

async function sectorsGroup(client: FinanceClient, config: IndicatorToolConfig, tool: string): Promise<GroupResult> {
  const result = await read(client, config, tool, 'snapshot:group=sectors', '/sectors/snapshot')
  const payload = asRecord(tool, 'snapshot:group=sectors', result)
  const sectors = rows(payload.sectors) ?? []
  const missing = Array.isArray(payload.missing_margin) ? payload.missing_margin : []
  const expected = str(payload.expected_data_date)
  const dataDate = str(payload.data_date)
  const lagSource = expected && dataDate ? 'snapshot data_date < expected_data_date' : undefined
  const stale = staleOf({ lag: dataBehind(dataDate, expected), lagSource, cacheStale: result.cacheStale })
  return {
    value: {
      ...fields(payload, ['data_date', 'expected_data_date', 'index_data_date', 'last_update', 'data_version', 'updating', 'n_ready', 'n_total', 'n_loaded', 'five_day']),
      sectors: sectors.slice(0, MAX_SECTOR_ROWS).map((r) => fields(r, ['code', 'name', 'type'])),
      sectors_count: sectors.length,
      ...(sectors.length > MAX_SECTOR_ROWS ? { sectors_truncated: true } : {}),
      missing_margin: missing.slice(0, MAX_KEY_LIST),
      ...(missing.length > MAX_KEY_LIST ? { missing_margin_truncated: true } : {}),
      stale_sectors: (Array.isArray(payload.stale_sectors) ? payload.stale_sectors : []).slice(0, MAX_KEY_LIST),
      ...stale,
    },
    stale: stale.stale, staleSource: stale.stale_source, cacheStale: result.cacheStale,
    notes: [
      ...noteIf(!lagSource, 'data_date/expected_data_date 不同时具备，无法派生数据滞后（不猜）'),
      ...noteIf(missing.length > 0, 'missing_margin 非空：部分板块当日融资数据缺失（其 ranking 值可能是零占位）'),
    ],
  }
}

async function hkShortDigestGroup(client: FinanceClient, config: IndicatorToolConfig, tool: string): Promise<GroupResult> {
  const [agg, chartRes] = await Promise.all([hkShortGroup(client, config, tool), read(client, config, tool, 'hk-short chart', '/hk-short/chart')])
  const merged = mergeHkTop10(rows(agg.value.top10) ?? [], asRecord(tool, 'hk-short chart', chartRes))
  const declared = bool(asRecord(tool, 'hk-short chart', chartRes).stale)
  const cacheStale = agg.cacheStale || chartRes.cacheStale
  const stale = staleOf({ declared: declared ?? (agg.stale ? true : undefined), upstreamSource: declared === undefined ? undefined : '/api/hk-short/chart.stale', cacheStale })
  const missingDetail = merged.filter((r) => r.latest_pct === undefined).map((r) => str(r.code) ?? '?')
  return {
    value: { ...agg.value, top10: merged, top10_count: merged.length, units: HK_UNITS, ...stale },
    stale: stale.stale, staleSource: declared === undefined ? agg.staleSource : stale.stale_source, cacheStale,
    notes: [...agg.notes, ...noteIf(missingDetail.length > 0, `chart 缺 ${missingDetail.join(',')} 的逐股明细（对应 latest_pct/vs_5d_pct 已省略，不补零）`)],
  }
}

async function sectorsDigestGroup(client: FinanceClient, config: IndicatorToolConfig, tool: string, window: number, limit: number): Promise<GroupResult> {
  const [snap, rankRes] = await Promise.all([sectorsGroup(client, config, tool), read(client, config, tool, `sector ranking window=${window}`, '/sectors/ranking', { window })])
  const { list, total, truncated } = rankingRowsOf(tool, 'sector ranking', rankRes, limit)
  const cacheStale = snap.cacheStale || rankRes.cacheStale
  return {
    value: {
      ...snap.value, ranking: list, ranking_count: list.length, ranking_rows_upstream: total,
      ...(truncated ? { ranking_truncated: true } : {}), units: SECTOR_UNITS, ...(cacheStale ? { cache_stale: true } : {}),
    },
    stale: snap.stale, staleSource: snap.staleSource, cacheStale,
    notes: [...snap.notes, ...noteIf(total === 0, '上游返回空排行（此窗口没有可排板块）——空数据，不是取数失败')],
  }
}

function collectGroups(entries: readonly (readonly [SnapshotGroup, GroupResult])[]) {
  const groups: Record<string, unknown> = {}
  const notes: string[] = []
  const staleSources: string[] = []
  let stale = false
  let cacheStale = false
  for (const [group, r] of entries) {
    groups[group] = r.value
    stale ||= r.stale
    cacheStale ||= r.cacheStale
    staleSources.push(`${group}: ${r.staleSource}`)
    notes.push(...r.notes.map((n) => `${group}: ${n}`))
  }
  return { groups, notes, staleSources, stale, cacheStale }
}

const GROUP_BUILDERS: Record<SnapshotGroup, (client: FinanceClient, config: IndicatorToolConfig, tool: string) => Promise<GroupResult>> = {
  basis: basisGroup, sentiment: sentimentGroup, hk_short: hkShortGroup, sectors: sectorsGroup,
}

function readGroupArg(value: unknown): SnapshotGroup[] {
  if (value === undefined || value === null || value === '') return [...SNAPSHOT_GROUPS]
  const group = typeof value === 'string' ? value.trim() : String(value)
  if (!(SNAPSHOT_GROUPS as readonly string[]).includes(group)) {
    throw new Error(`special_indicators_get_snapshot: group ${describe(value)} 不是可选组（${SNAPSHOT_GROUPS.join(' | ')}），未发出请求`)
  }
  return [group as SnapshotGroup]
}

export function createSpecialIndicatorTools(client: FinanceClient, config: IndicatorToolConfig): Array<ReturnType<typeof defineTool>> {
  return [
    defineTool({
      name: 'special_indicators_get_snapshot',
      description: 'Special-indicator snapshots from the owner\'s self-hosted finance service, read through this plugin\'s local bridge (read-only GET, same client and cache as the UI tab). Four groups: `basis`, `sentiment`, `hk_short`, `sectors`. Omit `group` for all four. Prefer special_indicators_get_all when you also want the two detail tables.',
      parameters: {
        group: { type: 'string', enum: [...SNAPSHOT_GROUPS], description: 'Which indicator group to read (omit = all four): basis | sentiment | hk_short | sectors' },
      },
      output: textOutput,
      async execute(raw) {
        const requested = readGroupArg(((raw ?? {}) as Record<string, unknown>).group)
        const built = await Promise.all(requested.map(async (g) => [g, await GROUP_BUILDERS[g](client, config, 'special_indicators_get_snapshot')] as const))
        const { groups, notes, staleSources, stale, cacheStale } = collectGroups(built)
        const paths = requested.map((g) => buildUpstreamPath(GROUP_SUBS[g], {}, config) ?? GROUP_SUBS[g])
        return JSON.stringify({
          as_of: new Date().toISOString(), source: sourceOf(config, paths), groups, groups_read: requested,
          stale, stale_source: staleSources.join(' | '), cache_stale: cacheStale, ...(notes.length ? { notes } : {}),
        })
      },
    }),
    defineTool({
      name: 'special_indicators_get_sentiment_history',
      description: 'A-share fear & greed index history from the owner\'s self-hosted finance service (read-only GET through this plugin\'s bridge). Returns scored daily series metadata, first/last date, and latest element.',
      parameters: {
        days: { type: 'integer', description: 'Trading-day window to request (integer 30..800, default 750, out-of-range is clamped)' },
      },
      output: textOutput,
      async execute(raw) {
        const tool = 'special_indicators_get_sentiment_history'
        const days = clampArg(((raw ?? {}) as Record<string, unknown>).days, 750, 30, 800)
        const result = await read(client, config, tool, `sentiment history days=${days}`, '/sentiment/history', { days })
        const payload = asRecord(tool, 'sentiment history', result)
        const series = rows(payload.series)
        if (!series) throw new Error(`${tool}: sentiment history 没拿到数据（上游 GET ${result.path} 的 series 不是数组：${describe(payload.series)}）`)
        const last = series[series.length - 1]
        const lastDate = datePart(last?.date)
        const expected = str(payload.expected_data_date)
        const derivable = Boolean(expected && lastDate)
        const stale = staleOf({
          declared: bool(payload.stale), upstreamSource: '/api/sentiment/history.stale',
          lag: derivable ? dataBehind(lastDate, expected) : false, lagSource: derivable ? 'series[] 尾日 < expected_data_date' : undefined,
          cacheStale: result.cacheStale,
        })
        return JSON.stringify({
          as_of: new Date().toISOString(), source: sourceOf(config, [result.path]), days,
          ...fields(payload, ['market', 'methodology_version', 'formula_version', 'source_version', 'expected_data_date', 'overlay_name']),
          points: series.length, first_date: datePart(series[0]?.date), last_date: lastDate,
          latest: last ? fields(last, ['date', 'score', 'label', 'label_text', 'valid_components', 'total_components']) : undefined,
          ...stale,
          ...(series.length === 0 ? { notes: ['上游返回空 series（请求窗口内没有已评分点位）——这是空数据，不是取数失败'] } : {}),
        })
      },
    }),
    defineTool({
      name: 'special_indicators_get_sector_ranking',
      description: 'Sector margin-financing ranking from the owner\'s self-hosted finance service (read-only GET through this plugin\'s bridge), ranked by margin-balance change rate `chg_pct` over `window` trading days.',
      parameters: {
        window: { type: 'integer', description: 'Ranking window in trading days (integer 1..120, default 20, out-of-range is clamped)' },
        limit: { type: 'integer', description: 'Max rows to return (integer 1..60, default 20; fewer rows = `truncated: true`)' },
      },
      output: textOutput,
      async execute(raw) {
        const tool = 'special_indicators_get_sector_ranking'
        const args = (raw ?? {}) as Record<string, unknown>
        const window = clampArg(args.window, 20, 1, 120)
        const limit = clampArg(args.limit, 20, 1, 60)
        const [rankRes, snapRes] = await Promise.all([
          read(client, config, tool, `sector ranking window=${window}`, '/sectors/ranking', { window }),
          read(client, config, tool, 'sector snapshot', '/sectors/snapshot'),
        ])
        const { list, total, truncated } = rankingRowsOf(tool, 'sector ranking', rankRes, limit)
        const snap = asRecord(tool, 'sector snapshot', snapRes)
        const dataDate = str(snap.data_date)
        const expected = str(snap.expected_data_date)
        const derivable = Boolean(dataDate && expected)
        const stale = staleOf({
          lag: derivable ? dataBehind(dataDate, expected) : undefined,
          lagSource: derivable ? 'snapshot data_date < expected_data_date' : undefined,
          cacheStale: rankRes.cacheStale || snapRes.cacheStale,
        })
        return JSON.stringify({
          as_of: new Date().toISOString(), source: sourceOf(config, [rankRes.path, snapRes.path]),
          window, limit, list, list_count: list.length, ranking_rows_upstream: total,
          ...(truncated ? { truncated: true } : {}), units: SECTOR_UNITS,
          ...fields(snap, ['data_date', 'expected_data_date', 'index_data_date', 'last_update', 'data_version', 'n_ready', 'n_total', 'five_day']),
          missing_margin: (Array.isArray(snap.missing_margin) ? snap.missing_margin : []).slice(0, MAX_KEY_LIST),
          ...stale,
          ...(total === 0 ? { notes: ['上游返回空排行（此窗口没有可排板块）——空数据，不是取数失败'] } : {}),
        })
      },
    }),
    defineTool({
      name: 'special_indicators_get_sector_series',
      description: 'One sector\'s daily series from the owner\'s self-hosted finance service (read-only GET through this plugin\'s bridge): sector index close and margin balance `rzye` (raw CNY; divide by 1e8 for 亿元).',
      parameters: {
        code: { type: 'string', required: true as const, description: 'Sector code, e.g. 801737 (from the sectors snapshot; [0-9A-Za-z]{1,12})' },
        days: { type: 'integer', description: 'Trading-day window to request (integer 10..500, default 200, out-of-range is clamped)' },
      },
      output: textOutput,
      async execute(raw) {
        const tool = 'special_indicators_get_sector_series'
        const args = (raw ?? {}) as Record<string, unknown>
        const code = typeof args.code === 'string' ? args.code.trim() : ''
        if (!SECTOR_CODE_RE.test(code)) throw new Error(`${tool}: 板块代码 ${describe(args.code)} 不在白名单（[0-9A-Za-z]{1,12}）内，未发出请求`)
        const days = clampArg(args.days, 200, 10, 500)
        const result = await read(client, config, tool, `sector series code=${code} days=${days}`, '/sectors/detail', { code, days })
        const payload = asRecord(tool, 'sector series', result)
        const index = rows(payload.index) ?? []
        const margin = rows(payload.margin) ?? []
        const iLast = index[index.length - 1]
        const mLast = margin[margin.length - 1]
        const dataDate = maxDate([datePart(iLast?.date), datePart(mLast?.date)])
        const stale = staleOf({ declared: bool(payload.stale), upstreamSource: '/api/v2/sectors/{code}.stale', cacheStale: result.cacheStale })
        return JSON.stringify({
          as_of: new Date().toISOString(), source: sourceOf(config, [result.path]),
          code: str(payload.code) ?? code, ...fields(payload, ['name', 'type']), days,
          points: { index: index.length, margin: margin.length },
          index_first: index[0] ? fields(index[0], ['date', 'close']) : undefined,
          index_last: iLast ? fields(iLast, ['date', 'close']) : undefined,
          margin_first: margin[0] ? fields(margin[0], ['date', 'rzye']) : undefined,
          margin_last: mLast ? fields(mLast, ['date', 'rzye']) : undefined,
          ...(dataDate ? { data_date: dataDate, data_date_source: 'derived: index[]/margin[] 尾日取最大' } : {}),
          units: { index_close: '板块指数点', margin_rzye: '元（原始口径；除以 1e8 为亿元）' },
          expected_data_date_note: '上游 /api/v2/sectors/{code} 不提供 expected_data_date（只有自声明的 stale），派生不出，故该字段省略而非编造',
          ...stale,
          ...(index.length === 0 && margin.length === 0 ? { notes: ['上游返回空 index/margin（该板块此窗口没有数据）——空数据，不是取数失败'] } : {}),
        })
      },
    }),
    defineTool({
      name: 'special_indicators_get_hk_short_top10',
      description: 'HSTECH top-10 heavyweight short-selling from the owner\'s self-hosted finance service (read-only GET through this plugin\'s bridge), merging `/api/hk-short/snapshot` and `/api/hk-short/chart`.',
      parameters: {
        limit: { type: 'integer', description: 'Max constituents to return (integer 1..10, default 10 = the full top-10 set)' },
      },
      output: textOutput,
      async execute(raw) {
        const tool = 'special_indicators_get_hk_short_top10'
        const limit = clampArg(((raw ?? {}) as Record<string, unknown>).limit, 10, 1, 10)
        const [snapRes, chartRes] = await Promise.all([read(client, config, tool, 'hk-short snapshot', '/hk-short/snapshot'), read(client, config, tool, 'hk-short chart', '/hk-short/chart')])
        const snap = asRecord(tool, 'hk-short snapshot', snapRes)
        const chart = asRecord(tool, 'hk-short chart', chartRes)
        const merged = mergeHkTop10(rows(snap.top10) ?? [], chart)
        const top10 = merged.slice(0, limit)
        const stale = staleOf({ declared: bool(chart.stale), upstreamSource: '/api/hk-short/chart.stale', cacheStale: snapRes.cacheStale || chartRes.cacheStale })
        const missingDetail = merged.filter((r) => r.latest_pct === undefined).map((r) => str(r.code) ?? '?')
        return JSON.stringify({
          as_of: new Date().toISOString(), source: sourceOf(config, [snapRes.path, chartRes.path]),
          ...fields(snap, ['ready', 'data_date', 'short_data_date', 'index_data_date', 'last_update', 'data_version', 'updating', 'n_days', 'n_stocks', 'five_day']),
          limit, top10, top10_count: top10.length, ...(merged.length > top10.length ? { truncated: true } : {}),
          units: HK_UNITS,
          notes: [
            '上游契约：缺失个股的 latest_pct/latest_value 可能是 0 占位（须结合 history_days 与 short_ratio 判断，0 不证明存在真实观测）',
            '上游不提供 expected_data_date：滞后以下列 short_data_date/index_data_date 两条源尾日与 chart 的 stale 判定',
            ...noteIf(missingDetail.length > 0, `chart 缺 ${missingDetail.join(',')} 的逐股明细（对应 latest_pct/vs_5d_pct 已省略，不补零）`),
          ],
          ...stale,
        })
      },
    }),
    defineTool({
      name: 'special_indicators_get_all',
      description: 'ALL special indicators in one read-only call from the owner\'s self-hosted finance service: four snapshot groups (`basis`, `sentiment`, `hk_short`, `sectors`) plus HSTECH per-stock short ratios and sector ranking rows.',
      parameters: {
        window: { type: 'integer', description: 'Sector ranking window in trading days (integer 1..120, default 20, out-of-range is clamped)' },
        sector_limit: { type: 'integer', description: 'Max sector ranking rows to return (integer 1..60, default 60 = the whole roster; fewer rows set ranking_truncated)' },
      },
      output: textOutput,
      async execute(raw) {
        const tool = 'special_indicators_get_all'
        const args = (raw ?? {}) as Record<string, unknown>
        const window = clampArg(args.window, 20, 1, 120)
        const sectorLimit = clampArg(args.sector_limit, MAX_SECTOR_ROWS, 1, MAX_SECTOR_ROWS)
        const specs: ReadonlyArray<readonly [SnapshotGroup, () => Promise<GroupResult>]> = [
          ['basis', () => basisGroup(client, config, tool)],
          ['sentiment', () => sentimentGroup(client, config, tool)],
          ['hk_short', () => hkShortDigestGroup(client, config, tool)],
          ['sectors', () => sectorsDigestGroup(client, config, tool, window, sectorLimit)],
        ]
        const outcomes = await Promise.all(specs.map(async ([group, build]) => {
          try { return { group, result: await build() } }
          catch (err) { return { group, error: err instanceof Error ? err.message : String(err) } }
        }))
        const failed = outcomes.filter((o) => o.result === undefined)
        if (failed.length === outcomes.length) {
          throw new Error(`${tool}: 四组特殊指标全部没拿到数据 — ${failed.map((o) => `${o.group}: ${String(o.error)}`).join(' | ')}`)
        }
        const okEntries = outcomes.filter((o): o is { group: SnapshotGroup; result: GroupResult } => o.result !== undefined).map((o) => [o.group, o.result] as const)
        const { groups, notes, staleSources, stale, cacheStale } = collectGroups(okEntries)
        const paths = ['/basis/snapshot', '/sentiment/snapshot', '/hk-short/snapshot', '/hk-short/chart', '/sectors/snapshot']
          .map((s) => buildUpstreamPath(s, {}, config) ?? s)
          .concat(buildUpstreamPath('/sectors/ranking', { window }, config) ?? '/sectors/ranking')
        return JSON.stringify({
          as_of: new Date().toISOString(), source: sourceOf(config, paths), window, sector_limit: sectorLimit,
          groups, groups_read: okEntries.map(([g]) => g), groups_failed: failed.map((o) => o.group),
          ...(failed.length ? { errors: failed.map((o) => ({ group: o.group, error: o.error })) } : {}),
          stale, stale_source: staleSources.join(' | '), cache_stale: cacheStale, ...(notes.length ? { notes } : {}),
        })
      },
    }),
  ]
}
