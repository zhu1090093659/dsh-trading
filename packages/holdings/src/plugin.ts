import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import path from 'node:path'
import { dshHomeDir } from '@dshtrading/dsh-home'
import { registerToolIfAbsent } from '@dshtrading/api'
import type { HoldingsStore } from './types.ts'
import { createFxService, type FxService } from './fx.ts'
import { createFileHoldingsStore } from './store-fs.ts'
import {
  createFxGetTool, createHoldingsAddTool, createHoldingsConfirmTool, createHoldingsDiscardTool,
  createHoldingsListTool, createHoldingsRemoveTool, createHoldingsStageTool, createHoldingsUpdateTool,
} from './tool.ts'

export { createFileHoldingsStore, createFxService }
export const name = 'dsh-trading-holdings'
export const inject: string[] = []
export const TRADING_HOLDINGS_KEY = 'tradingHoldings'
export interface TradingEventsPublisher { emit(store: 'holdings'): void }
export interface HoldingsPluginDeps { store: HoldingsStore; fx?: FxService }

export const defaultHoldingsStorePath = (): string => path.join(dshHomeDir(), 'holdings', 'book.json')
export const defaultFxCachePath = (): string => path.join(dshHomeDir(), 'holdings', 'fx-cache.json')

export function registerHoldingsTools(ctx: Context, deps: HoldingsPluginDeps): void {
  ctx.inject(['tools'] as never, (toolCtx) => {
    const tools = (toolCtx as unknown as { tools?: { register(t: unknown): void; get(name: string): unknown } }).tools
    if (!tools || typeof tools.register !== 'function') return
    const onWritten = () => ((ctx as unknown as { get?: (k: string, s?: boolean) => TradingEventsPublisher | undefined }).get?.('tradingEvents', false))?.emit('holdings')
    const writeOpts = { onWritten }
    const list = [
      createHoldingsStageTool(deps.store, writeOpts), createHoldingsConfirmTool(deps.store, writeOpts),
      createHoldingsDiscardTool(deps.store, writeOpts), createHoldingsAddTool(deps.store, writeOpts),
      createHoldingsUpdateTool(deps.store, writeOpts), createHoldingsRemoveTool(deps.store, writeOpts),
      createHoldingsListTool(deps.store), ...(deps.fx !== undefined ? [createFxGetTool({ fx: deps.fx })] : []),
    ]
    for (const tool of list) registerToolIfAbsent(tools, tool)
  })
}

export class HoldingsService extends Service {
  readonly store: HoldingsStore
  readonly fx: FxService
  constructor(ctx: Context, store: HoldingsStore, fx: FxService, serviceName: string = TRADING_HOLDINGS_KEY) {
    super(ctx, serviceName)
    this.store = store
    this.fx = fx
  }
}

export function apply(ctx: Context): void {
  const store = createFileHoldingsStore(defaultHoldingsStorePath())
  const fx = createFxService({ cacheFilePath: defaultFxCachePath() })
  new HoldingsService(ctx, store, fx)
  registerHoldingsTools(ctx, { store, fx })
}
