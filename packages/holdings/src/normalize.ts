import type { Holding, HoldingCurrency, HoldingKind, HoldingMarket, NewHolding, NewHoldingInput } from './types.ts'

export const HOLDING_MARKETS: readonly HoldingMarket[] = ['crypto', 'us', 'cn', 'hk']
export const HOLDING_CURRENCIES: readonly HoldingCurrency[] = ['USD', 'CNY', 'HKD', 'USDT']
export const HOLDING_KINDS: readonly HoldingKind[] = ['real', 'sim']
export const DEFAULT_ACCOUNT = '默认账户'

const MARKET_CURRENCY: Record<HoldingMarket, HoldingCurrency> = { crypto: 'USDT', us: 'USD', cn: 'CNY', hk: 'HKD' }

export class HoldingValidationError extends Error {
  readonly code = 'TRADING_HOLDINGS_INVALID'
  constructor(message: string) { super(message); this.name = 'HoldingValidationError' }
}

export const defaultCurrencyForMarket = (market: HoldingMarket): HoldingCurrency => MARKET_CURRENCY[market]
export const generateHoldingId = (now: number = Date.now()): string => `hd-${now}-${Math.random().toString(36).slice(2, 8)}`
const trimOrUndef = (v: string | undefined): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

export function validateNewHoldingInput(input: NewHoldingInput): string[] {
  const problems: string[] = []
  if (!HOLDING_MARKETS.includes(input.market)) problems.push(`market 必须是 ${HOLDING_MARKETS.join('|')} 之一（收到 ${JSON.stringify(input.market)}）`)
  if (typeof input.symbol !== 'string' || !input.symbol.trim()) problems.push('symbol 必填（连接器词汇，如 AAPL / 002714.SZ / BTCUSDT）')
  if (typeof input.size !== 'number' || !Number.isFinite(input.size) || input.size <= 0) problems.push(`size 必须是 > 0 的有限数字（收到 ${JSON.stringify(input.size)}）`)
  if (input.side !== undefined && input.side !== 'long') problems.push(`side 一期仅支持 'long'（收到 ${JSON.stringify(input.side)}）`)
  if (input.entryPrice !== undefined && (typeof input.entryPrice !== 'number' || !Number.isFinite(input.entryPrice) || input.entryPrice < 0)) {
    problems.push(`entryPrice 必须是 >= 0 的有限数字，截图没有就缺省（收到 ${JSON.stringify(input.entryPrice)}）`)
  }
  if (input.currency !== undefined && !HOLDING_CURRENCIES.includes(input.currency)) problems.push(`currency 必须是 ${HOLDING_CURRENCIES.join('|')} 之一（收到 ${JSON.stringify(input.currency)}）`)
  if (input.account !== undefined && typeof input.account !== 'string') problems.push('account 必须是字符串')
  if (input.kind !== undefined && !HOLDING_KINDS.includes(input.kind)) problems.push(`kind 必须是 real|sim 之一（收到 ${JSON.stringify(input.kind)}）`)
  return problems
}

export interface NormalizeOptions { now?: number; id?: string }

export function normalizeNewHolding(input: NewHoldingInput, options: NormalizeOptions = {}): Holding {
  const problems = validateNewHoldingInput(input)
  if (problems.length > 0) throw new HoldingValidationError(problems.join('；'))
  const now = options.now ?? Date.now()
  const name = trimOrUndef(input.name)
  const note = trimOrUndef(input.note)
  return {
    id: options.id ?? generateHoldingId(now),
    market: input.market,
    symbol: input.symbol.trim(),
    ...(name !== undefined ? { name } : {}),
    side: 'long',
    size: input.size,
    ...(input.entryPrice !== undefined ? { entryPrice: input.entryPrice } : {}),
    currency: input.currency ?? MARKET_CURRENCY[input.market],
    account: trimOrUndef(input.account) ?? DEFAULT_ACCOUNT,
    kind: input.kind ?? 'real',
    ...(note !== undefined ? { note } : {}),
    source: 'imported',
    importedAt: now,
    updatedAt: now,
  }
}

export function applyHoldingEdits(base: Holding, edits: Partial<NewHolding>, options: { now?: number } = {}): Holding {
  const marketChanged = edits.market !== undefined && edits.market !== base.market
  const name = edits.name ?? base.name
  const entryPrice = edits.entryPrice ?? base.entryPrice
  const currency = edits.currency ?? (marketChanged ? undefined : base.currency)
  const account = edits.account ?? base.account
  const note = edits.note ?? base.note
  const normalized = normalizeNewHolding({
    market: edits.market ?? base.market,
    symbol: edits.symbol ?? base.symbol,
    size: edits.size ?? base.size,
    side: edits.side ?? base.side,
    kind: edits.kind ?? base.kind,
    ...(name !== undefined ? { name } : {}),
    ...(entryPrice !== undefined ? { entryPrice } : {}),
    ...(currency !== undefined ? { currency } : {}),
    ...(account !== undefined ? { account } : {}),
    ...(note !== undefined ? { note } : {}),
  }, { now: options.now ?? Date.now(), id: base.id })
  return { ...normalized, importedAt: base.importedAt }
}
