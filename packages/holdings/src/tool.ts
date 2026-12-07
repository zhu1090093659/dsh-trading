import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Holding, HoldingCurrency, HoldingKind, HoldingMarket, HoldingsStore, NewHoldingInput } from './types.ts'
import { HoldingValidationError, validateNewHoldingInput } from './normalize.ts'
import { FX_BASES, type FxService } from './fx.ts'

export { createFileHoldingsStore } from './store-fs.ts'

export interface HoldingsWriteToolOptions { onWritten?: (ids: string[]) => void }
export type HoldingsStageToolOptions = HoldingsWriteToolOptions

function renderHoldingLine(h: Holding): string {
  const parts: string[] = [`- [${h.id}] ${h.market} ${h.symbol}`]
  if (h.name) parts.push(`（${h.name}）`)
  parts.push(`×${h.size}`)
  if (h.entryPrice !== undefined) parts.push(`@${h.entryPrice}`)
  if (h.currency) parts.push(h.currency)
  parts.push(`· ${h.account} · ${h.kind}`)
  if (h.note) parts.push(`· 备注: ${h.note}`)
  return parts.join('')
}

const readString = (value: unknown): string | undefined => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined)

function readNumber(value: unknown, field: string, label: string, problems: string[]): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Number(value))) return Number(value.trim())
  problems.push(`${label}.${field} 必须是有限数字（收到 ${JSON.stringify(value)}）`)
  return undefined
}

function readHoldingInput(raw: Record<string, unknown>, label: string, problems: string[]): NewHoldingInput {
  const size = readNumber(raw.size, 'size', label, problems)
  const entryPrice = readNumber(raw.entryPrice, 'entryPrice', label, problems)
  const strFields = { name: readString(raw.name), currency: readString(raw.currency) as HoldingCurrency | undefined, account: readString(raw.account), kind: readString(raw.kind) as HoldingKind | undefined, note: readString(raw.note) }
  return {
    market: (typeof raw.market === 'string' ? raw.market.trim() : '') as HoldingMarket,
    symbol: readString(raw.symbol) ?? '',
    size: size ?? Number.NaN,
    ...(entryPrice !== undefined ? { entryPrice } : {}),
    ...Object.fromEntries(Object.entries(strFields).filter(([, v]) => v !== undefined)),
  }
}

function readHoldingPatch(raw: Record<string, unknown>, label: string, problems: string[]): Partial<NewHoldingInput> {
  const patch: Partial<NewHoldingInput> = {}
  if ('market' in raw) patch.market = (typeof raw.market === 'string' ? raw.market.trim() : raw.market) as HoldingMarket
  if ('symbol' in raw) patch.symbol = (typeof raw.symbol === 'string' ? raw.symbol.trim() : raw.symbol) as string
  if ('side' in raw) patch.side = (raw.side === 'long' ? 'long' : raw.side) as 'long'
  if ('size' in raw) patch.size = readNumber(raw.size, 'size', label, problems) ?? Number.NaN
  if ('entryPrice' in raw) { const v = readNumber(raw.entryPrice, 'entryPrice', label, problems); if (v !== undefined) patch.entryPrice = v }
  for (const key of ['name', 'account', 'note', 'currency', 'kind'] as const) {
    if (key in raw) { const v = readString(raw[key]); if (v !== undefined) (patch as Record<string, unknown>)[key] = v }
  }
  return patch
}

function readIdList(value: unknown, tool: string): { ids: string[] } | { error: string } {
  let raw: unknown = value
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return { error: `[${tool}] 参数校验失败：idsJson 不能为空` }
    if (text.startsWith('[')) {
      try { raw = JSON.parse(text) } catch { return { error: `[${tool}] 参数解析失败：idsJson 不是合法的 JSON 数组` } }
    } else {
      raw = [text]
    }
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: `[${tool}] 参数校验失败：idsJson 必须是非空 id 数组（如 ["hd-..."]；单个 id 字符串也接受）` }
  }
  const ids: string[] = []
  for (const [index, entry] of raw.entries()) {
    if (typeof entry !== 'string' || entry.trim().length === 0) return { error: `[${tool}] 参数校验失败：idsJson[${index}] 必须是非空字符串 id` }
    ids.push(entry.trim())
  }
  return { ids }
}

function readJsonObject(value: unknown, field: string, tool: string): { object: Record<string, unknown> } | { error: string } {
  if (value === undefined || value === null) return { object: {} }
  let parsed: unknown = value
  if (typeof parsed === 'string') {
    const text = parsed.trim()
    if (!text) return { object: {} }
    try { parsed = JSON.parse(text) } catch { return { error: `[${tool}] 参数解析失败：${field} 不是合法的 JSON 对象` } }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { error: `[${tool}] 参数校验失败：${field} 必须是 JSON 对象` }
  return { object: parsed as Record<string, unknown> }
}

function parseItemsArray(rawVal: unknown, tool: string, verb: string, hint: string): { items: NewHoldingInput[] } | { error: string } {
  let rawItems: unknown = rawVal
  if (typeof rawItems === 'string' && rawItems.trim()) {
    try { rawItems = JSON.parse(rawItems) } catch { return { error: `[${tool}] 参数解析失败：itemsJson 不是合法的 JSON 数组` } }
  }
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: `[${tool}] 参数校验失败：itemsJson 必须是非空 JSON 数组（每项 {market, symbol, size, ...}）` }
  }
  const problems: string[] = []
  const items: NewHoldingInput[] = []
  rawItems.forEach((rawItem, index) => {
    const label = `items[${index}]`
    if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) { problems.push(`${label} 必须是对象`); return }
    const item = readHoldingInput(rawItem as Record<string, unknown>, label, problems)
    for (const p of validateNewHoldingInput(item)) problems.push(`${label}（${item.symbol || '?'}）: ${p}`)
    items.push(item)
  })
  if (problems.length > 0) {
    return { error: [`[${tool}] 参数校验失败，未${verb}任何条目（共 ${problems.length} 个问题）：`, ...problems.map(p => `- ${p}`), hint].join('\n') }
  }
  return { items }
}

const textOutput = {
  schema: { type: 'string' as const },
  render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
}

export function createHoldingsStageTool(store: HoldingsStore, options: HoldingsWriteToolOptions = {}) {
  return defineTool({
    name: 'holdings_stage',
    description:
      'Stage screenshot-parsed positions into the staged area for the user to confirm in the asset panel — stage only, never confirm, and '
      + 'mention the pending confirmation in the reply. Copy size/entryPrice verbatim from the screenshot; omit unreadable or absent '
      + 'values and never invent them. One screenshot gives one account name. See the itemsJson parameter for the field vocabulary, the '
      + 'account/kind/currency defaults and the cash-row convention.',
    parameters: {
      itemsJson: {
        type: 'json',
        required: true,
        description:
          'JSON array of position items (also accepted as a JSON string), e.g. '
          + '[{"market":"us","symbol":"AAPL","size":10,"entryPrice":178.5,"name":"苹果","account":"富途"},...]. '
          + 'Required market/symbol/size; optional name/entryPrice/currency/account/kind/note. '
          + 'market is crypto|us|cn|hk; symbol uses connector vocabulary (AAPL / 002714.SZ / BTCUSDT / 00700.HK) with the screenshot '
          + 'display name in name; account defaults to the broker shown; simulated accounts set kind="sim" (otherwise real); currency is '
          + 'omitted and derived from market (crypto→USDT, us→USD, cn→CNY, hk→HKD); a cash balance is a row with the currency code as '
          + 'symbol and no entryPrice. Numbers come verbatim from the screenshot; omit any uncertain field.',
      },
    },
    output: textOutput,
    async execute(raw) {
      const parsed = parseItemsArray(((raw ?? {}) as Record<string, unknown>).itemsJson, 'holdings_stage', '暂存', '请按提示修正后重试；看不清/不确定的字段整个缺省，不要编造。')
      if ('error' in parsed) return parsed.error
      const { revision, ids } = await store.stage(parsed.items)
      const snapshot = await store.snapshot()
      options.onWritten?.(ids)
      return [
        `[holdings_stage] 已暂存 ${ids.length} 条持仓到待确认区（revision ${revision}，待确认区现共 ${snapshot.staged.length} 条）：`,
        ...snapshot.staged.filter(h => ids.includes(h.id)).map(renderHoldingLine),
        '请提醒用户：持仓已放入待确认区，请到资产面板确认入账（确认前不计入正式持仓）。',
      ].join('\n')
    },
  })
}

export function createHoldingsListTool(store: HoldingsStore) {
  return defineTool({
    name: 'holdings_list',
    description:
      'Read-only view of the holdings ledger: a summary of the staged area and the confirmed holdings with their ids, for answering '
      + 'what the user recorded and for taking ids for confirm/discard/update/remove. Market value, FX conversion and aggregation live in '
      + 'the asset panel; never restate positions from memory beyond this list.',
    parameters: {},
    output: textOutput,
    async execute() {
      const snap = await store.snapshot()
      const section = (title: string, empty: string, rows: Holding[]) => rows.length > 0 ? [title, ...rows.map(renderHoldingLine)] : [empty]
      return [
        `[holdings_list] revision ${snap.revision}：待确认区 ${snap.staged.length} 条 / 正式持仓 ${snap.holdings.length} 条`,
        ...section('待确认区（staged，等待确认入账）：', '待确认区：空', snap.staged),
        ...section('正式持仓（holdings）：', '正式持仓：空', snap.holdings),
      ].join('\n')
    },
  })
}

export function createHoldingsConfirmTool(store: HoldingsStore, options: HoldingsWriteToolOptions = {}) {
  return defineTool({
    name: 'holdings_confirm',
    description:
      'Confirm staged entries into the confirmed holdings ledger. Use it when the user says an entry is correct, or after you verified the '
      + 'screenshot. editsJson optionally carries per-id field revisions applied only at confirmation; the staged original is untouched. '
      + 'Discipline: list what was confirmed (id and key fields) and point the user to the asset panel for review; leave entries you are '
      + 'unsure about staged, or discard them with holdings_discard.',
    parameters: {
      idsJson: { type: 'json', required: true, description: 'Staged entry ids, e.g. ["hd-1788..."]. Also accepts a JSON string or a single id string. Get ids from holdings_list.' },
      editsJson: { type: 'json', description: 'Optional per-id field revisions, e.g. { "hd-...": { "size": 5000, "entryPrice": 1.023, "account": "国金证券" } }. Include only the fields to change.' },
    },
    output: textOutput,
    async execute(raw) {
      const args = (raw ?? {}) as Record<string, unknown>
      const parsedIds = readIdList(args.idsJson, 'holdings_confirm')
      if ('error' in parsedIds) return parsedIds.error
      const parsedEdits = readJsonObject(args.editsJson, 'editsJson', 'holdings_confirm')
      if ('error' in parsedEdits) return parsedEdits.error

      const before = await store.snapshot()
      const stagedIds = new Set(before.staged.map(h => h.id))
      const unknown = parsedIds.ids.filter(id => !stagedIds.has(id))
      if (unknown.length === parsedIds.ids.length) {
        return [`[holdings_confirm] 待确认区没有这些 id：${unknown.join(', ')}`, '用 holdings_list 查看两区当前 id；正式持仓的修订用 holdings_update，删除用 holdings_remove。'].join('\n')
      }
      let result: { revision: number; confirmed: string[] }
      try {
        result = await store.confirm(parsedIds.ids, parsedEdits.object as Record<string, Partial<NewHoldingInput>>)
      } catch (err) {
        if (err instanceof HoldingValidationError) return `[holdings_confirm] 修订校验失败，未确认任何条目：${err.message}\n请修正 editsJson 后重试。`
        throw err
      }
      const after = await store.snapshot()
      options.onWritten?.(result.confirmed)
      return [
        `[holdings_confirm] 已确认入账 ${result.confirmed.length} 条（revision ${result.revision}，待确认区剩 ${after.staged.length} 条 / 正式持仓 ${after.holdings.length} 条）：`,
        ...after.holdings.filter(h => result.confirmed.includes(h.id)).map(renderHoldingLine),
        ...(unknown.length > 0 ? [`未找到（已跳过）：${unknown.join(', ')}`] : []),
        '请提醒用户：条目已转入正式持仓，可在资产面板复核或编辑。',
      ].join('\n')
    },
  })
}

export function createHoldingsDiscardTool(store: HoldingsStore, options: HoldingsWriteToolOptions = {}) {
  return defineTool({
    name: 'holdings_discard',
    description:
      'Discard staged entries, when the user says an entry is wrong or the screenshot parse was incorrect. It acts on the staged area only '
      + 'and never touches confirmed holdings, which are removed with holdings_remove. Discipline: state which entries are dropped '
      + '(id, instrument, size) before dropping, then report the remaining count.',
    parameters: {
      idsJson: { type: 'json', required: true, description: 'Staged entry ids. Also accepts a JSON string or a single id string. Get ids from holdings_list.' },
    },
    output: textOutput,
    async execute(raw) {
      const parsedIds = readIdList(((raw ?? {}) as Record<string, unknown>).idsJson, 'holdings_discard')
      if ('error' in parsedIds) return parsedIds.error
      const before = await store.snapshot()
      const stagedById = new Map(before.staged.map(h => [h.id, h]))
      const unknown = parsedIds.ids.filter(id => !stagedById.has(id))
      if (unknown.length === parsedIds.ids.length) {
        return [`[holdings_discard] 待确认区没有这些 id：${unknown.join(', ')}`, '正式持仓的删除用 holdings_remove；用 holdings_list 查看两区当前 id。'].join('\n')
      }
      const { revision, discarded } = await store.discard(parsedIds.ids)
      const after = await store.snapshot()
      options.onWritten?.(discarded)
      return [
        `[holdings_discard] 已丢弃 ${discarded.length} 条（revision ${revision}，待确认区剩 ${after.staged.length} 条）：`,
        ...discarded.map(id => renderHoldingLine(stagedById.get(id) as Holding)),
        ...(unknown.length > 0 ? [`未找到（已跳过）：${unknown.join(', ')}`] : []),
      ].join('\n')
    },
  })
}

export function createHoldingsAddTool(store: HoldingsStore, options: HoldingsWriteToolOptions = {}) {
  return defineTool({
    name: 'holdings_add',
    description:
      'Record positions directly into the confirmed holdings ledger, for positions the user dictates or manually backfills; screenshot '
      + 'imports still go through holdings_stage for review first. Numbers come verbatim from the user — never invented or rounded. '
      + 'Echo the id and key fields afterwards and point the user to the asset panel for review.',
    parameters: {
      itemsJson: {
        type: 'json',
        required: true,
        description:
          'Item array, e.g. [{"market":"cn","symbol":"159869.SZ","name":"游戏ETF华夏","size":5000,"entryPrice":1.023,"account":"国金证券"},...]. '
          + 'Required market/symbol/size; optional name/entryPrice/currency/account/kind/note. Copy numbers verbatim and omit uncertain '
          + 'fields. symbol uses connector vocabulary (AAPL / 002714.SZ / BTCUSDT / 00700.HK) with the display name in name; cash balances '
          + 'use the currency code as symbol and no entryPrice. Also accepts a JSON string.',
      },
    },
    output: textOutput,
    async execute(raw) {
      const parsed = parseItemsArray(((raw ?? {}) as Record<string, unknown>).itemsJson, 'holdings_add', '录入', '请按提示修正后重试；不确定的字段整个缺省，不要编造。')
      if ('error' in parsed) return parsed.error
      const ids: string[] = []
      let revision = (await store.snapshot()).revision
      for (const item of parsed.items) {
        const res = await store.add(item)
        ids.push(res.id)
        revision = res.revision
      }
      const after = await store.snapshot()
      options.onWritten?.(ids)
      return [
        `[holdings_add] 已录入 ${ids.length} 条正式持仓（revision ${revision}，正式持仓现共 ${after.holdings.length} 条）：`,
        ...after.holdings.filter(h => ids.includes(h.id)).map(renderHoldingLine),
        '请提醒用户：已直接进正式持仓（参与盯市/汇总），可在资产面板复核或编辑；若需先复核，下次用 holdings_stage。',
      ].join('\n')
    },
  })
}

export function createHoldingsUpdateTool(store: HoldingsStore, options: HoldingsWriteToolOptions = {}) {
  return defineTool({
    name: 'holdings_update',
    description:
      'Revise one confirmed holdings entry: id is required and patchJson carries only the fields to change '
      + '(size / entryPrice / account / name / symbol / market / currency / kind / note). Changing market re-derives currency unless given '
      + 'explicitly (cn→CNY, hk→HKD, us→USD, crypto→USDT). Staged entries cannot be revised here — use editsJson on holdings_confirm or '
      + 'confirm first. Echo the old → new values and tell the user to verify; never guess numbers.',
    parameters: {
      id: { type: 'string', required: true, description: 'Confirmed holdings entry id (hd-...). Get it from holdings_list.' },
      patchJson: { type: 'json', required: true, description: 'Object of fields to change, e.g. {"size":5000,"entryPrice":1.023,"account":"国金证券"}. Include only the keys to change. Also accepts a JSON string.' },
    },
    output: textOutput,
    async execute(raw) {
      const args = (raw ?? {}) as Record<string, unknown>
      const id = readString(args.id)
      if (id === undefined) return '[holdings_update] 参数校验失败：id 必填（正式持仓条目 id）'
      const parsedPatch = readJsonObject(args.patchJson, 'patchJson', 'holdings_update')
      if ('error' in parsedPatch) return parsedPatch.error
      if (Object.keys(parsedPatch.object).length === 0) return '[holdings_update] 参数校验失败：patchJson 不能为空对象（至少给一个要改的字段）'

      const problems: string[] = []
      const patch = readHoldingPatch(parsedPatch.object, 'patch', problems)
      if (problems.length > 0) return [`[holdings_update] 参数校验失败，未做任何修改（共 ${problems.length} 个问题）：`, ...problems.map(p => `- ${p}`)].join('\n')

      const before = await store.snapshot()
      const base = before.holdings.find(h => h.id === id)
      if (base === undefined) {
        return before.staged.some(h => h.id === id)
          ? `[holdings_update] ${id} 在待确认区（staged），不能直接修订：请用 holdings_confirm 的 editsJson 在确认时修订，或先 holdings_confirm 再用本工具。`
          : `[holdings_update] 正式持仓里没有 id ${id}。用 holdings_list 查看当前 id。`
      }
      let result: { revision: number; updated: boolean }
      try { result = await store.update(id, patch) } catch (err) {
        if (err instanceof HoldingValidationError) return `[holdings_update] 修订校验失败，台账未改动：${err.message}`
        throw err
      }
      if (!result.updated) return `[holdings_update] 未更新（id ${id} 不存在或已被删除，revision ${result.revision}）`
      const next = (await store.snapshot()).holdings.find(h => h.id === id) as Holding
      options.onWritten?.([id])
      return [
        `[holdings_update] 已更新 1 条（revision ${result.revision}）：`,
        `- 旧: ${renderHoldingLine(base).replace(/^- /, '')}`,
        `- 新: ${renderHoldingLine(next).replace(/^- /, '')}`,
        '请提醒用户核对新值；改动只影响本地台账记录。',
      ].join('\n')
    },
  })
}

export function createHoldingsRemoveTool(store: HoldingsStore, options: HoldingsWriteToolOptions = {}) {
  return defineTool({
    name: 'holdings_remove',
    description:
      'Delete confirmed holdings entries, after a close or to remove duplicate or wrong rows. This changes the local ledger only: it is not '
      + 'an order, triggers no trade, and never alters the real broker/exchange position. Staged entries are removed with holdings_discard. '
      + 'Discipline: verify the id and instrument with holdings_list first; afterwards echo the deleted rows and the remaining count, and tell '
      + 'the user the account itself must be checked separately.',
    parameters: {
      idsJson: { type: 'json', required: true, description: 'Confirmed holdings ids to delete, e.g. ["hd-1788..."]. Also accepts a JSON string or a single id string. Get ids from holdings_list.' },
    },
    output: textOutput,
    async execute(raw) {
      const parsedIds = readIdList(((raw ?? {}) as Record<string, unknown>).idsJson, 'holdings_remove')
      if ('error' in parsedIds) return parsedIds.error
      const before = await store.snapshot()
      const holdingsById = new Map(before.holdings.map(h => [h.id, h]))
      const stagedIds = new Set(before.staged.map(h => h.id))
      const targets = parsedIds.ids.filter(id => holdingsById.has(id))
      const inStaged = parsedIds.ids.filter(id => !holdingsById.has(id) && stagedIds.has(id))
      const unknown = parsedIds.ids.filter(id => !holdingsById.has(id) && !stagedIds.has(id))
      if (targets.length === 0) {
        return [
          `[holdings_remove] 正式持仓没有这些 id：${parsedIds.ids.join(', ')}`,
          ...(inStaged.length > 0 ? [`在待确认区（staged）：${inStaged.join(', ')} → 请用 holdings_discard。`] : []),
          '用 holdings_list 查看两区当前 id。',
        ].join('\n')
      }
      const removed: string[] = []
      let revision = before.revision
      for (const id of targets) {
        const res = await store.remove(id)
        if (res.removed) removed.push(id)
        revision = res.revision
      }
      const after = await store.snapshot()
      options.onWritten?.(removed)
      return [
        `[holdings_remove] 已删除 ${removed.length} 条（revision ${revision}，正式持仓剩 ${after.holdings.length} 条）：`,
        ...removed.map(id => renderHoldingLine(holdingsById.get(id) as Holding)),
        ...(inStaged.length > 0 ? [`在待确认区未删（请用 holdings_discard）：${inStaged.join(', ')}`] : []),
        ...(unknown.length > 0 ? [`未找到（已跳过）：${unknown.join(', ')}`] : []),
        '请提醒用户：台账记录已清理，不代表账户真实状态；请自行核对券商/交易所持仓。',
      ].join('\n')
    },
  })
}

export function createFxGetTool(deps: { fx: FxService }) {
  return defineTool({
    name: 'fx_get',
    description:
      'Read-only FX rate snapshot shared with the asset panel and the bridge GET /fx. rates[c] is how much base one unit of c is worth; '
      + 'rates[base] is always 1 and USDT is pegged to USD. base accepts USD | CNY | HKD (default USD). stale=true means an expired cache or '
      + 'the identity fallback — report it to the user as approximate or possibly stale, never as live; stale=false means fresh within the '
      + '1-hour TTL. Returns JSON { ok, base, rates, asOf, stale, note }.',
    parameters: {
      base: { type: 'string', description: 'Base currency, default USD; only USD | CNY | HKD (case-insensitive, so usd/cny/hkd work).' },
    },
    output: textOutput,
    async execute(raw) {
      const args = (raw ?? {}) as Record<string, unknown>
      if (args.base !== undefined && args.base !== null && typeof args.base !== 'string') {
        throw new Error(`[fx_get] base 必须是字符串（${FX_BASES.join(' | ')}，缺省 USD），收到 ${JSON.stringify(args.base)}`)
      }
      const requested = readString(args.base) ?? 'USD'
      const base = requested.toUpperCase()
      if (!(FX_BASES as readonly string[]).includes(base)) {
        throw new Error(`[fx_get] TRADING_FX_INVALID_BASE：base 仅支持 ${FX_BASES.join(' | ')}（收到 ${JSON.stringify(requested)}）`)
      }
      const quote = await deps.fx.getRates(base)
      const note = quote.stale
        ? `汇率走了过期缓存或恒等兜底（asOf=${quote.asOf}，0 表示无真实数据），是近似值；向用户汇报时必须标注「汇率为近似值、可能已过期」，并提示可稍后重试或到资产面板刷新。`
        : `数据口径：rates[c] = 1 单位 c 折合多少 ${quote.base}（如 rates.CNY = 1 元人民币折合多少 ${quote.base}）；来源 ECB 日频汇率，asOf=${quote.asOf}。`
      return JSON.stringify({ ok: true, base: quote.base, rates: quote.rates, asOf: quote.asOf, stale: quote.stale, note })
    },
  })
}
