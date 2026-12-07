export type HoldingMarket = 'crypto' | 'us' | 'cn' | 'hk'
export type HoldingCurrency = 'USD' | 'CNY' | 'HKD' | 'USDT'
export type HoldingKind = 'real' | 'sim'

export interface Holding {
  id: string; market: HoldingMarket; symbol: string; name?: string; side: 'long'; size: number
  entryPrice?: number; currency?: HoldingCurrency; account: string; kind: HoldingKind; note?: string
  source: 'imported'; importedAt: number; updatedAt: number
}

export type NewHolding = Omit<Holding, 'id' | 'source' | 'importedAt' | 'updatedAt'>
export interface NewHoldingInput {
  market: HoldingMarket; symbol: string; size: number; side?: 'long'; name?: string
  entryPrice?: number; currency?: HoldingCurrency; account?: string; kind?: HoldingKind; note?: string
}

export interface HoldingsBook { revision: number; staged: Holding[]; holdings: Holding[] }
export type HoldingsBookSnapshot = HoldingsBook
export interface HoldingsStageResult { revision: number; ids: string[] }
export interface HoldingsConfirmResult { revision: number; confirmed: string[] }
export interface HoldingsDiscardResult { revision: number; discarded: string[] }
export interface HoldingsAddResult { revision: number; id: string }
export interface HoldingsUpdateResult { revision: number; updated: boolean }
export interface HoldingsRemoveResult { revision: number; removed: boolean }

export interface HoldingsStore {
  snapshot(): Promise<HoldingsBookSnapshot>
  stage(items: readonly NewHoldingInput[]): Promise<HoldingsStageResult>
  confirm(ids: readonly string[], edits?: Record<string, Partial<NewHolding>>): Promise<HoldingsConfirmResult>
  discard(ids: readonly string[]): Promise<HoldingsDiscardResult>
  add(item: NewHoldingInput): Promise<HoldingsAddResult>
  update(id: string, patch: Partial<NewHolding>): Promise<HoldingsUpdateResult>
  remove(id: string): Promise<HoldingsRemoveResult>
}
