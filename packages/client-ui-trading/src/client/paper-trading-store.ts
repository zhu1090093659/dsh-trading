// i18n-allow: paper trading local engine internal errors and comments
/**
 * Local paper trading ledger & matching engine (localStorage-backed, fail-safe on unavailable Storage).
 */
import type { AccountBalance, MarketId, Order, Position, TradeFill } from './types.js'

export type PaperPosition = Position & { market?: MarketId }
export type PaperFill = TradeFill & { market?: MarketId }
export interface PaperAccount { cash: number; initialCash: number; positions: PaperPosition[]; orders: Order[]; fills: PaperFill[] }
export interface PaperOrderRequest {
  symbol: string; side: 'buy' | 'sell'; type: 'market' | 'limit'; quantity: number; price?: number; currentPrice: number; market?: MarketId
}

const STORAGE_KEY = 'dshtrading:paper:account:v1'
const DEFAULT_INITIAL_CASH = 100_000
const emptyAccount = (cash = DEFAULT_INITIAL_CASH): PaperAccount => ({ cash, initialCash: cash, positions: [], orders: [], fills: [] })

function loadStoredAccount(): PaperAccount {
  try {
    if (typeof window === 'undefined' || typeof window.localStorage?.getItem !== 'function') return emptyAccount()
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (raw) {
      const p = JSON.parse(raw) as Partial<PaperAccount>
      if (typeof p.cash === 'number' && Array.isArray(p.positions)) {
        return {
          cash: p.cash,
          initialCash: typeof p.initialCash === 'number' ? p.initialCash : DEFAULT_INITIAL_CASH,
          positions: p.positions,
          orders: Array.isArray(p.orders) ? p.orders : [],
          fills: Array.isArray(p.fills) ? p.fills : [],
        }
      }
    }
  } catch { /* corrupt/throwing storage resets safely */ }
  return emptyAccount()
}

function saveStoredAccount(account: PaperAccount): void {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage?.setItem === 'function') {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(account))
    }
  } catch { /* ignore storage errors */ }
}

class PaperTradingStore {
  private account: PaperAccount = loadStoredAccount()
  private readonly listeners = new Set<() => void>()

  getAccount(): PaperAccount { return this.account }
  getBalances(): AccountBalance[] { return [{ asset: 'USDT (Demo)', free: this.account.cash, locked: 0 }] }
  getPositions(): PaperPosition[] { return this.account.positions }
  getOrders(): Order[] { return this.account.orders }
  getFills(): PaperFill[] { return this.account.fills }

  placeOrder(req: PaperOrderRequest): Order {
    const { symbol, side, type, quantity, currentPrice, market } = req
    if (quantity <= 0) throw new Error('委托数量必须大于 0')
    const execPrice = type === 'limit' && req.price !== undefined && req.price > 0 ? req.price : currentPrice
    if (!Number.isFinite(execPrice) || execPrice <= 0) throw new Error('未获取到有效成交价格，请稍后重试')

    const now = Date.now()
    const existing = this.account.positions.find(p => p.symbol === symbol && p.side === 'long')
    if (side === 'buy') {
      const cost = quantity * execPrice
      if (this.account.cash < cost) throw new Error(`模拟账户可用资金不足（需 ￥${cost.toFixed(2)}，当前可用 ￥${this.account.cash.toFixed(2)}）`)
      this.account.cash -= cost
      if (existing) {
        const size = existing.size + quantity
        const entryPrice = (existing.size * (existing.entryPrice ?? execPrice) + cost) / size
        this.account.positions = this.account.positions.map(p => (p === existing
          ? { ...p, size, entryPrice, ...(p.market === undefined && market !== undefined ? { market } : {}), timestamp: now }
          : p))
      } else {
        this.account.positions = [...this.account.positions, { symbol, side: 'long', size: quantity, entryPrice: execPrice, unrealizedPnl: 0, timestamp: now, ...(market !== undefined ? { market } : {}) }]
      }
    } else {
      if (!existing || existing.size < quantity) throw new Error(`模拟账户持仓不足（卖出需 ${quantity}，当前持仓 ${existing ? existing.size : 0}）`)
      this.account.cash += quantity * execPrice
      const rem = existing.size - quantity
      this.account.positions = rem <= 0
        ? this.account.positions.filter(p => p !== existing)
        : this.account.positions.map(p => (p === existing ? { ...p, size: rem, timestamp: now } : p))
    }

    const rand = Math.random().toString(36).slice(2, 7)
    const order: Order = { id: `paper-${now}-${rand}`, symbol, side, type, price: execPrice, quantity, filledQuantity: quantity, status: 'filled', timestamp: now, dryRun: true }
    const fill: PaperFill = { id: `fill-${now}-${rand}`, symbol, side, price: execPrice, amount: quantity, fee: 0, timestamp: now, ...(market !== undefined ? { market } : {}) }
    this.account.orders = [order, ...this.account.orders]
    this.account.fills = [fill, ...this.account.fills]
    saveStoredAccount(this.account)
    this.notify()
    return order
  }

  updatePrices(prices: Record<string, number>): void {
    let changed = false
    const next = this.account.positions.map(pos => {
      const p = prices[pos.symbol]
      if (p !== undefined && p > 0 && pos.entryPrice !== undefined && pos.entryPrice > 0) {
        const pnl = Number(((p - pos.entryPrice) * pos.size).toFixed(2))
        if (pos.unrealizedPnl !== pnl || pos.markPrice !== p) { changed = true; return { ...pos, markPrice: p, unrealizedPnl: pnl } }
      }
      return pos
    })
    if (changed) { this.account.positions = next; saveStoredAccount(this.account); this.notify() }
  }

  resetAccount(initialCash = DEFAULT_INITIAL_CASH): void {
    this.account = emptyAccount(initialCash)
    saveStoredAccount(this.account)
    this.notify()
  }

  subscribe(listener: () => void): () => void { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  private notify(): void { for (const l of this.listeners) { try { l() } catch { /* ignore */ } } }
}

export const paperTradingStore = new PaperTradingStore()
