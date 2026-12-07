/**
 * 腾讯行情连接器插件（dsh-trading cn+hk 双市场切片）：**单包双市场**——这是手册
 * （docs/replication.md §1-§4「一市场一连接器包」）之外的**多实例新模式**：
 *
 *   - 同一个插件包（插件名 `dsh-trading-tencent`，export const name）被挂载两次，
 *     preset 行用**不同行 id**（`dsh-trading-cn-connector` / `dsh-trading-hk-connector`）
 *     指向**同一 bare 包名**（`@dshtrading/connector-tencent`），以 `config.market`
 *     分流 cn/hk（行 id 即命名空间——不同 id 即两个独立实例，互不整行替换）；
 *   - provide 服务键按实例分流：cn → `tradingCnMarketData`，hk → `tradingHkMarketData`
 *     （api 包 Context 模块增强统一声明两个键）；
 *   - 工具按市场注册：market=cn 挂 `cn_get_ticker/cn_get_klines/cn_place_order`，
 *     market=hk 挂 `hk_` 同名三件。工具前缀落在 base 闸门模式
 *     `/^(?:crypto|us|cn|hk)_(?:place|cancel)_order$/` 内，闸门接线与 crypto/us 同构。
 *
 * 下单三段闸门语义照抄 crypto/us 切片（README 铁律 #3 / S4 修订）；审批不在工具内做。
 * 腾讯本身无交易 API——live 路径恒为 TRADING_NOT_IMPLEMENTED（券商 API 是后续任务）。
 *
 * 合规（README 铁律 #5）：腾讯公共行情端点，无 key、无官方授权；个人使用边界自负
 * （详见 src/rest.ts 头注与 README 数据源节）。
 *
 * @module @dshtrading/connector-tencent
 */

import { liveTradingEnabled } from '@dshtrading/authority'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import {
  createPollingTickerSubscription,
  resolveMarketRouter,
} from '@dshtrading/api/connector-kit'
import type { ActiveBuySnapshot, Disposable, Interval, Kline, KlineCapability, MarketDataService, Orderbook, StockFundamentals, Ticker } from '@dshtrading/api'
import {
  INTERVAL_VOCABULARY,
  type TencentMarket,
  type TencentRestOptions,
  type TencentTicker,
  TencentRestClient,
  TradingServiceError,
  normalizeSymbol,
} from './rest.js'

export * from './rest.js'

/**
 * Cordis 插件名：`dsh-trading-*` 命名空间（TEMPLATES §8）。**两个 preset 实例共享此
 * 插件名**——实例区分靠 preset 行 id（dsh-trading-cn-connector / dsh-trading-hk-connector）
 * 与 config.market，不再依赖插件名后缀（单包双市场与 crypto/us 的「一市场一插件名」不同）。
 */
export const name = 'dsh-trading-tencent'

export type MarketOption = TencentMarket

export interface Config {
  /** 市场分流（单包双市场的核心开关）：cn = A 股，hk = 港股。 */
  market: MarketOption
  /** 交易安全闸门（铁律 #3）：true 时下单类工具强制 dry-run。 */
  dryRun: boolean
  /** 实盘镜像：默认 false。它是非权威镜像——只能收紧、永不能授予；实盘授权由 @dshtrading/authority 的人工签署平面裁定 [S4]。 */
  liveTrading: boolean
}

export const Config: Schema<Config> = Schema.object({
  market: Schema.union(['cn', 'hk']).required(),
  dryRun: Schema.boolean().default(true),
  liveTrading: Schema.boolean().default(false),
})

/** 需要宿主提供的 Cordis 服务。 */
export const inject = ['tools']

/* ------------------------------------------------------------------ */
/* 服务键（按实例分流；api 包 Context 模块增强声明了两个键）                    */
/* ------------------------------------------------------------------ */

export const TRADING_CN_MARKET_DATA_KEY = 'tradingCnMarketData'
export const TRADING_HK_MARKET_DATA_KEY = 'tradingHkMarketData'

export function marketDataKey(market: MarketOption): string {
  return market === 'hk' ? TRADING_HK_MARKET_DATA_KEY : TRADING_CN_MARKET_DATA_KEY
}

export interface SubscribeTickerOptions {
  /** 轮询间隔（ms）。subscribeTicker 以快照轮询实现（腾讯公共端点无推送面）。 */
  readonly intervalMs?: number
}

const SUBSCRIBE_MIN_MS = 250
const SUBSCRIBE_DEFAULT_MS = 5_000

export class TencentMarketDataService extends Service implements MarketDataService {
  // TS 编译期 private 而非 ECMAScript #（cordis realm 代理按类身份炸，README 定稿 5）。
  private readonly client: TencentRestClient

  constructor(
    ctx: Context,
    market: MarketOption,
    options: TencentRestOptions = {},
    name: string = TRADING_CN_MARKET_DATA_KEY,
  ) {
    super(ctx, name)
    this.client = new TencentRestClient(market, options)
    // 主动买盘快照是 cn 实例独有的可选能力（2026-10-13）：外盘/内盘是 cn 报价行的字段，
    // r_hk 行同位置恒为 0。cn 之外的实例上该方法必须**缺席**——消费方（桥/前端）按
    // 「方法是否存在」区分「无此数据能力」与「读数为 0」，把方法声明在类体上会让 hk
    // 实例也长出这个能力，故只在 cn 分支动态挂载（dataplane 构造路径一并生效）。
    if (market === 'cn') {
      this.getActiveBuySnapshot = (symbol: string) => this.client.getActiveBuySnapshot(symbol)
    }
  }

  /** 当日累计主动买盘快照；仅 cn 实例存在（hk 实例为 undefined）。 */
  declare getActiveBuySnapshot?: (symbol: string) => Promise<ActiveBuySnapshot>

  getTicker(symbol: string): Promise<TencentTicker> {
    return this.client.getTicker(symbol)
  }

  /**
   * 批量最新报价（MarketDataService 可选契约 2026-10-14）：一次上游请求取多只标的，
   * 自选栏「每拍 N 次请求」降成 1 次（cn / hk 实例同能力，均走同一报价行端点）。
   * 键=入参原字符串、未知/字段不足的符号跳过、整批失败抛出、不自行分片——语义见
   * TencentRestClient.getTickers。
   */
  getTickers(symbols: string[]): Promise<Record<string, TencentTicker>> {
    return this.client.getTickers(symbols)
  }

  /** 基本面快照（同一报价行解析，MarketDataService 可选契约 2026-09-02）。 */
  getFundamentals(symbol: string): Promise<StockFundamentals> {
    return this.client.getFundamentals(symbol)
  }

  /**
   * 盘口快照（MarketDataService 可选契约，issue #39）：同一报价行五档字段。
   * hk 实例结构性不支持（r_hk 行档位全 0，getOrderbook 内按 NOT_IMPLEMENTED 拒绝）。
   */
  getOrderbook(symbol: string): Promise<Orderbook> {
    return this.client.getOrderbook(symbol)
  }

  getKlines(symbol: string, interval: Interval, limit?: number): Promise<Kline[]> {
    return this.client.getKlines(symbol, interval, limit)
  }

  /**
   * K 线能力声明（api 可选契约，2026-10-15 跨源 K 线路由）：透传 REST 客户端的本市场口径
   * （hk 实例不含 5m/30m；深度 = 单请求上限 800）。
   */
  klineCapabilities(): readonly KlineCapability[] {
    return this.client.klineCapabilities()
  }

  listInstruments(query?: string): Promise<Array<{ symbol: string; name: string; pinyin?: string }>> {
    return this.client.listInstruments(query)
  }

  subscribeTicker(symbol: string, cb: (ticker: Ticker) => void, options?: SubscribeTickerOptions): Disposable {
    return createPollingTickerSubscription(() => this.client.getTicker(symbol), cb, {
      ...options,
      minIntervalMs: SUBSCRIBE_MIN_MS,
      intervalMs: options?.intervalMs ?? SUBSCRIBE_DEFAULT_MS,
    })
  }
}

/* ------------------------------------------------------------------ */
/* <market>_place_order（交易安全闸门：铁律 #3 修订版 [S4]，三路径照抄 crypto/us） */
/* ------------------------------------------------------------------ */

/** <market>_place_order 参数契约（dryRun 缺省 true）。 */
export interface PlaceOrderArgs {
  /** A 股 6 位代码（600519/SH600519）或港股 1-5 位代码（00700/700）。 */
  readonly symbol: string
  readonly side: 'BUY' | 'SELL'
  readonly type: 'MARKET' | 'LIMIT'
  /** 股数（整股），必须 > 0。 */
  readonly quantity: number
  /** LIMIT 单必填（schema 无法条件必填，execute 内校验），必须 > 0。 */
  readonly price?: number
  /** 缺省视为 true：仅模拟。显式 false 即实盘意图，进入闸门 ①/③。 */
  readonly dryRun?: boolean
}

/** 闸门判定结果（三条路径与裁决顺序与 crypto/us 同构）。 */
export type OrderGateVerdict =
  | { action: 'reject'; code: 'TRADING_LIVE_TRADING_DISABLED'; message: string }
  | { action: 'simulate' }
  | { action: 'live' }

export function evaluateOrderGate(config: Config, args: PlaceOrderArgs): OrderGateVerdict {
  const requestedDryRun = args.dryRun ?? true
  if (!requestedDryRun && !liveTradingEnabled(config.liveTrading)) {
    return {
      action: 'reject',
      code: 'TRADING_LIVE_TRADING_DISABLED',
      message:
        `${config.market}_place_order rejected: the call requests real execution (dryRun=${String(args.dryRun)}) `
        + 'but live trading is disabled (no signed live-trading grant from the authority plane). Ask the operator to sign a live-trading grant (packages/authority/bin/sign-live-trading.mjs) '
        + 'after confirmation, or keep dryRun=true for a simulated fill.',
    }
  }
  if (requestedDryRun || config.dryRun) return { action: 'simulate' }
  return { action: 'live' }
}

/** 参数校验（模型调用问题抛普通 Error；服务故障才用错误词汇）。 */
function validatePlaceOrderArgs(market: MarketOption, args: PlaceOrderArgs): void {
  try {
    normalizeSymbol(market, args.symbol)
  } catch (cause) {
    const expected = market === 'hk' ? 'an HK code like 00700 or 700' : 'a CN A-share code like 600519 or SH600519'
    throw new Error(`${market}_place_order: invalid symbol ${JSON.stringify(args.symbol)} — expected ${expected}`, { cause })
  }
  if (args.side !== 'BUY' && args.side !== 'SELL') {
    throw new Error(`${market}_place_order: invalid side ${JSON.stringify(args.side)} — expected BUY or SELL`)
  }
  if (args.type !== 'MARKET' && args.type !== 'LIMIT') {
    throw new Error(`${market}_place_order: invalid type ${JSON.stringify(args.type)} — expected MARKET or LIMIT`)
  }
  if (typeof args.quantity !== 'number' || !Number.isFinite(args.quantity) || args.quantity <= 0) {
    throw new Error(`${market}_place_order: invalid quantity ${JSON.stringify(args.quantity)} — expected a positive number`)
  }
  if (args.type === 'LIMIT' && (typeof args.price !== 'number' || !Number.isFinite(args.price) || args.price <= 0)) {
    throw new Error(`${market}_place_order: LIMIT orders require a positive price`)
  }
}

function normalizePlaceOrderArgs(raw: unknown): PlaceOrderArgs {
  const args = (raw ?? {}) as PlaceOrderArgs
  const symbol = typeof args.symbol === 'string' ? args.symbol.trim() : (undefined as unknown as string)
  return { ...args, symbol }
}

/** DRY-RUN 回执：模拟成交 + 腾讯最新行情参照（参照取不到不阻断模拟本身）。 */
export async function buildDryRunReceipt(
  market: MarketOption,
  args: PlaceOrderArgs,
  marketData: Pick<MarketDataService, 'getTicker'>,
): Promise<string> {
  const symbol = normalizeSymbol(market, args.symbol)
  let reference: Record<string, unknown>
  try {
    const ticker = await marketData.getTicker(symbol)
    reference = {
      source: 'tencent-quote',
      price: ticker.price,
      volume: ticker.volume,
      timestamp: ticker.timestamp,
    }
  } catch (error) {
    // 模拟单不因参照行情失败而失败：明确标注 unavailable 即可。
    reference = {
      source: 'tencent-quote',
      unavailable: error instanceof Error ? error.message : String(error),
    }
  }
  return JSON.stringify({
    status: 'filled',
    dryRun: true,
    note:
      'DRY-RUN — simulated fill; no order was sent to any broker. Tencent is a data source only (no trading API); '
      + 'the reference price is the latest public quote snapshot.',
    id: `dry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    market,
    symbol,
    side: args.side.toLowerCase(),
    type: args.type.toLowerCase(),
    quantity: args.quantity,
    ...(args.type === 'LIMIT' ? { price: args.price } : {}),
    reference,
    timestamp: Date.now(),
  })
}

export interface PlaceOrderToolDeps {
  /** 行情服务（dry-run 回执的市价参照），按接口取用，不直连 HTTP。 */
  readonly marketData: Pick<MarketDataService, 'getTicker'>
  /** 插件配置（market 分流 + dryRun 强制模拟 / liveTrading 非权威镜像——实盘授权由 @dshtrading/authority 人工签署平面裁定）。 */
  readonly config: Config
}

/**
 * <market>_place_order 工具工厂（独立导出便于单测三条闸门路径）。
 *
 * 审批不在这里做：dryRun!==true 的调用由 @dshtrading/base 的 gate 插件在
 * `tools/pre-execute` waterfall 统一 ask（S4：headless 下 ask=deny，fail-closed）。
 */
export function createPlaceOrderTool(deps: PlaceOrderToolDeps) {
  const market = deps.config.market
  return defineTool({
    name: `${market}_place_order`,
    description:
      `Place a ${market === 'hk' ? 'Hong Kong' : 'China A-share'} stock order, or simulate one. dryRun defaults to true and returns a DRY-RUN `
      + 'simulated fill receipt referencing the latest Tencent public quote. Real execution (dryRun=false) requires the '
      + 'signed live-trading grant plus user approval, and is not implemented yet in this slice (Tencent has no trading API).',
    parameters: {
      symbol: {
        type: 'string',
        required: true,
        description: market === 'hk'
          ? 'HK stock code, e.g. 00700 or 700 (normalized internally)'
          : 'CN A-share code, e.g. 600519 / SH600519 / sz000001 (normalized internally)',
      },
      side: {
        type: 'string',
        enum: ['BUY', 'SELL'],
        required: true,
        description: 'Order side',
      },
      type: {
        type: 'string',
        enum: ['MARKET', 'LIMIT'],
        required: true,
        description: 'Order type',
      },
      quantity: {
        type: 'number',
        required: true,
        description: 'Share quantity (whole shares), must be > 0',
      },
      price: {
        type: 'number',
        description: 'Limit price; required when type=LIMIT',
      },
      dryRun: {
        type: 'boolean',
        description:
          'true (default) = simulate only and return a DRY-RUN receipt; false = request real execution (gated by the signed live-trading authority and user approval)',
        default: true,
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(raw) {
      const args = normalizePlaceOrderArgs(raw)
      validatePlaceOrderArgs(market, args)

      const verdict = evaluateOrderGate(deps.config, args)
      if (verdict.action === 'reject') {
        // 闸门 ①：结构化拒绝，不抛异常（模型可直接读到原因与出路）。
        return JSON.stringify({ status: 'rejected', code: verdict.code, message: verdict.message })
      }
      if (verdict.action === 'simulate') {
        // 闸门 ②：模拟成交回执（DRY-RUN 标记 + 最新行情参照）。
        return buildDryRunReceipt(market, args, deps.marketData)
      }
      // 闸门 ③：实盘执行未实现（腾讯无交易 API；券商下单是后续任务）。
      throw new TradingServiceError(
        'TRADING_NOT_IMPLEMENTED',
        `${market}_place_order: live order execution is not implemented in this slice — Tencent provides market data only; `
        + 'a broker API is a follow-up. Keep dryRun=true for simulated fills.',
      )
    },
  })
}

/**
 * 本连接器在路由层的 provider slug（cn/hk 两个实例共用同一个 slug；
 * docs/guides/exchange-routing.md §2.2）。
 */
export const ROUTER_PROVIDER = 'tencent'

/**
 * 路由闸门（互斥纪律）：preset 平面的同市场连接器行挂在**同一个**
 * `cordis:group + isolate` realm 里（`isolate: { tradingCnMarketData: true }` 的
 * label=true → loader 给该组一个 LocalRealm、组内子行共用，见 cordis-plugin-loader
 * 的 `isolate()`），因此任意时刻只能有一个 provider 真正 provide 市场服务键——每个
 * provider 自己按路由让位。
 *
 * 缺这道闸门时：用户把 cn/hk 路由切到别家（如 eastmoney），腾讯实例仍无条件 provide →
 * 后挂载的那行抛 `service "tradingCnMarketData" has been registered at
 * <dsh-trading-tencent>` → 整个 agent preset 判 invalid，新建会话直接失败
 * （2026-10-14 实测复现）。
 *
 * 无 router 服务的老部署（或手搓 ctx 的单测）→ 放行，保持旧的单 provider 行为；
 * 与 eastmoney/xysz/qmt/tushare/akshare 的 `routeAllows` 同款语义。
 */
export function routeAllows(ctx: Context, market: MarketOption): boolean {
  const router = resolveMarketRouter(ctx)
  if (router === undefined) return true
  return router.activeProvider(market) === ROUTER_PROVIDER
}

export function apply(ctx: Context, config: Config): void {
  const market = config.market
  // 路由未选中本 provider → 零注册（既不 provide 服务、也不注册工具），把该市场让给选中的那家。
  if (!routeAllows(ctx, market)) return
  const key = marketDataKey(market)

  // provide：Service 基类随插件 fiber 注册，插件卸载自动注销；服务键按实例分流
  // （同包双实例互不冲突：cn 实例写 tradingCnMarketData，hk 实例写 tradingHkMarketData）。
  new TencentMarketDataService(ctx, market, {}, key)

  // inject：等本实例行情服务就绪后注册工具；工具只面向服务接口，不直连 HTTP。
  ctx.inject([key], (ctx) => {
    const marketData: MarketDataService = (ctx as unknown as Record<string, MarketDataService>)[key]

    ctx.tools.register(
      defineTool({
        name: `${market}_get_ticker`,
        description:
          `Get the latest market snapshot for a ${market === 'hk' ? 'Hong Kong (HKEX)' : 'China A-share'} stock via the `
          + 'Tencent public quote endpoint (qt.gtimg.cn). Returns price, open/high/low, prev close, volume (shares) and '
          + 'quote time. No credentials required; Tencent public endpoint, no official authorization — personal use at '
          + 'your own discretion per Tencent terms.',
        parameters: {
          symbol: {
            type: 'string',
            required: true,
            description: market === 'hk'
              ? 'HK stock code, e.g. 00700 or 700 (normalized internally)'
              : 'CN A-share code, e.g. 600519 / SH600519 / sz000001 (normalized internally)',
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(args) {
          const ticker = await marketData.getTicker(args.symbol)
          return JSON.stringify(ticker)
        },
      }),
    )

    ctx.tools.register(
      defineTool({
        name: `${market}_get_klines`,
        description:
          `Get recent OHLCV candles for a ${market === 'hk' ? 'Hong Kong (HKEX)' : 'China A-share'} stock via the Tencent `
          + 'public kline endpoint (cn supports 5m/30m/1d/1w/1M; hk supports 1d/1w/1M forward-adjusted qfq). '
          + 'No credentials required; Tencent public endpoint, no official authorization — personal use at your own discretion per Tencent terms.',
        parameters: {
          symbol: {
            type: 'string',
            required: true,
            description: market === 'hk'
              ? 'HK stock code, e.g. 00700 or 700 (normalized internally)'
              : 'CN A-share code, e.g. 600519 / SH600519 / sz000001 (normalized internally)',
          },
          interval: {
            type: 'string',
            enum: INTERVAL_VOCABULARY,
            description: 'Kline interval (Tencent-supported subset)',
            default: '1d',
          },
          limit: {
            type: 'integer',
            description: 'Number of most recent candles to return (1-800)',
            default: 100,
          },
        },
        output: {
          schema: { type: 'string' },
          render: (_args, value) => [{ type: 'text', text: value }],
        },
        async execute(args) {
          const interval = (args.interval ?? '1d') as Interval
          const limit = args.limit ?? 100
          const klines = await marketData.getKlines(args.symbol, interval, limit)
          return JSON.stringify(klines)
        },
      }),
    )

    // 交易安全闸门（铁律 #3 修订版 [S4]）：三条路径见 evaluateOrderGate；
    // dryRun!==true 的审批由 base 的 gate 插件统一在 pre-execute 承担。
    ctx.tools.register(
      createPlaceOrderTool({ marketData, config }),
    )
  })
}
