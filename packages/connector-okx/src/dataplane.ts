/**
 * Host 面「数据面」行（2026-08-30 注册表模式定稿，架构评审整改 #1）：只提供行情
 * 服务，不 provide `tradingCryptoTrade`（交易面需要凭证与审批闸门，留在 preset
 * 平面）、不注册任何工具。注册表模式/老部署回退两态与 connector-binance 一致
 *（见其 dataplane.ts 头注）。OKX 模拟盘/实盘由 env 配置区分，行情面公共无凭证。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  resolveMarketDataRegistry,
  resolveMarketRouter,
  resolveTradeRegistry,
  withConfigDefaults,
} from '@dshtrading/api/connector-kit'
import {
  OkxMarketDataService,
  OkxRestClient,
  OkxTradeService,
  ROUTER_PROVIDER,
  resolveCredentials,
  TRADING_CRYPTO_MARKET_DATA_KEY,
  TRADING_CRYPTO_TRADE_KEY,
  Config,
} from './index.js'

export const inject: string[] = []

// 本行 patch 行只写 `enabled: true` 等少量键：loader 只认**本模块**导出的 Config 补默认值
// （cordis resolveConfig——模块无 Config 时行 config 原样传入，schema 默认值全部丢失）。
// 与主行共用同一份 schema，默认值不出现第二个家（docs/guides/connector-playbook.md §4.2）。
export { Config }

export function apply(ctx: Context, config: Config = withConfigDefaults<Config>(Config, undefined)): void {
  if (!config.enabled) return
  const registry = resolveMarketDataRegistry(ctx)
  if (registry === undefined) {
    const router = resolveMarketRouter(ctx)
    if (router !== undefined && router.activeProvider('crypto') !== ROUTER_PROVIDER) return
    new OkxMarketDataService(ctx)
    return
  }
  const client = new OkxRestClient()
  const inner = ctx.isolate(TRADING_CRYPTO_MARKET_DATA_KEY)
  const service = new OkxMarketDataService(inner, {}, client)
  ctx.effect(() => registry.register('crypto', ROUTER_PROVIDER, service))

  // 交易服务注册（issue #40）：host 面只读 + dry-run 面（GUI 交易台）。
  // 服务缝三态闸门随实例生效（dryRun 缺省 true、未获实盘授权时实盘拒绝）；
  // 凭证缺失不阻断注册——只读方法调用时 fail-closed 报 TRADING_CREDENTIALS_MISSING。
  const tradeRegistry = resolveTradeRegistry(ctx)
  if (tradeRegistry !== undefined) {
    const tradeInner = ctx.isolate(TRADING_CRYPTO_TRADE_KEY)
    const trade = new OkxTradeService(tradeInner, {
      client,
      config,
      getCredentials: () => resolveCredentials(ctx, config),
    })
    ctx.effect(() => tradeRegistry.register('crypto', ROUTER_PROVIDER, trade))
  }
}
