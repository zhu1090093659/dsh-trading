/**
 * OKX 连接器插件（dsh-trading okx 切片 R1-R3）：真实 MarketDataService + crypto 市场
 * 第一个真实 TradeService。
 *
 * 与 connector-binance 的关系（主 agent 裁决 2026-08-29，方案 B+C）：
 * - **互斥激活**：Config.enabled（默认 false）。false 时整个 apply() 静默退出——不
 *   provide 服务、不注册任何工具，`tradingCryptoMarketData` 与同名 `crypto_*` 工具
 *   归 connector-binance（binance 不动）；true 时由本插件独占。两连接器并存于同一
 *   组合时必须恰好激活一个。为防御误配置，工具注册走 duplicate-safe 路径：名字已被
 *   占用时跳过并 log（dsh-tools 对重复名直接抛错会炸 boot）。
 * - **交易服务分离**：okx 额外 provide `tradingCryptoTrade`（api 包 TradeService 的
 *   第一个真实实现；类型增强声明在 @dshtrading/api）。
 *
 * 三态环境语义（主 agent 裁决，映射铁律 #3 三段闸门）：
 * - dryRun=true（缺省）→ 本地模拟回执，不发任何请求；
 * - dryRun=false + 未获实盘授权 → 结构化拒绝（headless 唯一防线）；
 * - dryRun=false + 实盘已获授权 + env='demo'（缺省）→ 真实签名下单 +
 *   `x-simulated-trading: 1`，成交在 OKX 模拟盘（获得实盘授权后的第一默认目标
 *   是 demo 而非真钱）；
 * - env='live' → 真实实盘（无模拟盘头；base 统一审批闸门照旧 ask，headless fail-closed）。
 *
 * 合约交易语义（P7，2026-10-08）：永续可下单（tdMode 缺省 cross，isolated 需先
 * crypto_set_leverage 设好该标的的逐仓杠杆）、杠杆/保证金模式设置工具
 * crypto_set_leverage（与下单同一套三态闸门 + base 审批闸门），持仓回带
 * 强平价/维持保证金率/名义价值；张↔币换算的唯一实现在 rest.ts 的
 * coinsToContracts（向下取整，绝不上取放大敞口）。
 *
 * 凭证（调研 §6 建议 4）：三 ref（apiKeyRef/secretRef/passphraseRef）= 环境变量名；
 * demo/live 用不同 ref 组（demo 默认 OKX_DEMO_*，live 默认 OKX_*），每次操作经
 * ctx.credentials.resolve() 解析（换 key 无需重启）；有 seam 时未命中即
 * TRADING_CREDENTIALS_MISSING 带 ref 名（不回退启动环境变量），无 seam 才回落。
 *
 * @module @dshtrading/connector-okx
 */

import { liveTradingEnabled } from '@dshtrading/authority'
import {
  OrderIntentLedger,
  deriveVenueClientKey,
  orderFromReceipt,
  receiptFromOrder,
  type OrderIntentPayload,
} from '@dshtrading/authority/order-intents'
import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { instrumentFormOf, registerToolIfAbsent } from '@dshtrading/api'
import type {
  AccountBalance,
  DerivativesData,
  DerivativesHistory,
  Disposable,
  InstrumentRef,
  Interval,
  Kline,
  LeverageSetting,
  MarginMode,
  MarketDataService,
  Order,
  OrderRequest,
  OrderStatus,
  Orderbook,
  Position,
  SetLeverageRequest,
  Ticker,
  TradeService,
  TradeFill,
  TradeTick,
} from '@dshtrading/api'
import { createGetIndicatorsTool } from '@dshtrading/indicators/tool'
import {
  BAR_MAP,
  type OkxCredentials,
  type OkxInstrument,
  type OkxRestOptions,
  type OkxSetLeverageParams,
  OKX_INTERVAL_VOCABULARY,
  OkxRestClient,
  TradingServiceError,
  normalizeOkxSymbol,
  normalizeSize,
  toCanonicalOkxSymbol,
  toOkxSwapInstId,
} from './rest.js'

export * from './rest.js'

/**
 * Cordis 插件名 = preset 行 id（TEMPLATES §8）：`dsh-trading-crypto-*` 市场命名空间，
 * 全仓唯一，绝不使用 `base` 等官方保留 id（insert-only 铁律 #1）。
 */
export const name = 'dsh-trading-crypto-connector-okx'

/* ------------------------------------------------------------------ */
/* 配置                                                                    */
/* ------------------------------------------------------------------ */

export interface Config {
  /** 互斥激活总开关（默认 false）：false 时本插件不注册任何服务/工具。 */
  enabled: boolean
  /** 三态环境：'demo'（默认，模拟盘 x-simulated-trading:1）| 'live'（实盘）。 */
  env: 'demo' | 'live'
  /** 交易安全闸门（铁律 #3）：true 时下单类工具强制 dry-run。 */
  dryRun: boolean
  /** 实盘总闸门（默认 false）：false 时 dryRun=false 的请求被结构化拒绝。
   *  true 的第一默认目标是 demo（env='demo'），改 env='live' 是第二次显式解锁。 */
  liveTrading: boolean
  /** 实盘凭证 ref（环境变量名，credentialRef 语义）。 */
  apiKeyRef: string
  secretRef: string
  passphraseRef: string
  /** 模拟盘凭证 ref 组（demo/live key 不通用，调研 §2——按环境取不同 ref 组）。 */
  demoApiKeyRef: string
  demoSecretRef: string
  demoPassphraseRef: string
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(false),
  env: Schema.union(['demo', 'live']).default('demo'),
  dryRun: Schema.boolean().default(true),
  liveTrading: Schema.boolean().default(false),
  apiKeyRef: Schema.string().default('OKX_API_KEY'),
  secretRef: Schema.string().default('OKX_SECRET_KEY'),
  passphraseRef: Schema.string().default('OKX_PASSPHRASE'),
  demoApiKeyRef: Schema.string().default('OKX_DEMO_API_KEY'),
  demoSecretRef: Schema.string().default('OKX_DEMO_SECRET_KEY'),
  demoPassphraseRef: Schema.string().default('OKX_DEMO_PASSPHRASE'),
})

/** 需要宿主提供的 Cordis 服务。 */
export const inject = ['tools']

/* ------------------------------------------------------------------ */
/* 凭证解析（三 ref，BYOK）                                                 */
/* ------------------------------------------------------------------ */

/** ctx 服务键（与 @dshtrading/api 的 Context 模块增强一致）。 */
export const TRADING_CRYPTO_MARKET_DATA_KEY = 'tradingCryptoMarketData'
export const TRADING_CRYPTO_TRADE_KEY = 'tradingCryptoTrade'

/**
 * DSH credentials seam 的结构化最小契约（resolve 每次 {value}|undefined）。
 * 本仓不引 @deepseek-ai/dsh-credentials 依赖；形状以其 CredentialProvider 为准。
 */
export interface CredentialResolverLike {
  resolve(ref: string): Promise<{ value: string } | undefined>
}

/** credentialRef 语义（DSH credentials 包校验 ^[A-Za-z_][A-Za-z0-9_]*$，镜像镜像）。 */
const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

/** 凭证解析所需的最小 ctx 面（单测可直接给 { get } 假 ctx）。 */
export interface CredentialsContext {
  get(name: string): unknown
}

export interface ResolvedCredentialRefs {
  readonly apiKeyRef: string
  readonly secretRef: string
  readonly passphraseRef: string
}

/** env → ref 组：demo 用 demo*Ref（默认 OKX_DEMO_*），live 用 live 组（默认 OKX_*）。 */
export function credentialRefsFor(config: Config, env: 'demo' | 'live' = config.env): ResolvedCredentialRefs {
  return env === 'live'
    ? { apiKeyRef: config.apiKeyRef, secretRef: config.secretRef, passphraseRef: config.passphraseRef }
    : { apiKeyRef: config.demoApiKeyRef, secretRef: config.demoSecretRef, passphraseRef: config.demoPassphraseRef }
}

/**
 * 三 ref 凭证解析：每次操作调用（ctx.credentials 的设计意图——换 key 无需重启插件）。
 * **有 credentials seam 即 fail-closed**：seam 存在时只认 seam，某 slot 未命中不再回退
 * 启动环境变量——显式配置与 ambient 凭据混用会让 demo 路径拿到 live key（反之亦然）；
 * 仅当 seam 完全缺席时才回落启动环境变量（llm-deepseek 同款降级）。
 * 任何一处未命中/无效 → TRADING_CREDENTIALS_MISSING，消息只带 ref 名（绝不带值）。
 */
export async function resolveCredentials(ctx: CredentialsContext, config: Config): Promise<OkxCredentials> {
  const router = (ctx.get('tradingMarketRouter') as { getCredential?(p: string): Record<string, string> | undefined } | undefined) ?? undefined
  const routerCreds = router?.getCredential?.('okx')
  if (routerCreds?.apiKey && (routerCreds?.secretKey || routerCreds?.secret) && routerCreds?.passphrase) {
    return {
      key: routerCreds.apiKey,
      secret: routerCreds.secretKey || routerCreds.secret,
      passphrase: routerCreds.passphrase,
    }
  }

  const refs = credentialRefsFor(config)
  for (const ref of [refs.apiKeyRef, refs.secretRef, refs.passphraseRef]) {
    if (!CREDENTIAL_REF_PATTERN.test(ref)) {
      throw new TradingServiceError(
        'TRADING_CREDENTIALS_MISSING',
        `connector-okx: credential ref ${JSON.stringify(ref)} is not a valid environment-variable name (env=${config.env})`,
      )
    }
  }

  const resolver = (ctx.get('credentials') as CredentialResolverLike | undefined) ?? undefined
  const entries: ReadonlyArray<[slot: string, ref: string]> = [
    ['apiKeyRef', refs.apiKeyRef],
    ['secretRef', refs.secretRef],
    ['passphraseRef', refs.passphraseRef],
  ]
  const resolved = await Promise.all(entries.map(async ([slot, ref]) => {
    // 有 seam 时只认 seam：process.env 绝不作为 seam 未命中的兜底（否则显式配置与
    // ambient 凭据混用，demo 路径可能拿到 live key，反之亦然）。无 seam 才读启动环境变量。
    const value = resolver === undefined ? process.env[ref] : (await resolver.resolve(ref))?.value
    return { slot, ref, value }
  }))
  const missing = resolved.filter((part) => part.value === undefined || part.value === '')
  if (missing.length > 0) {
    const sourceHint = resolver === undefined
      ? 'through the launching environment (no credentials seam is configured)'
      : 'through the credentials service (a credentials seam is configured; the launching environment is not consulted)'
    throw new TradingServiceError(
      'TRADING_CREDENTIALS_MISSING',
      `connector-okx: missing OKX ${config.env} credentials — provide `
        + missing.map((part) => `${part.slot}=${part.ref}`).join(', ')
        + ` ${sourceHint} (env=${config.env}; `
        + 'demo and live API keys are separate and not interchangeable)',
    )
  }
  const [apiKey, secret, passphrase] = resolved.map((part) => part.value as string)
  return { key: apiKey, secret, passphrase }
}

/* ------------------------------------------------------------------ */
/* MarketDataService（provide 到 tradingCryptoMarketData）                  */
/* ------------------------------------------------------------------ */

export interface SubscribeTickerOptions {
  /** 轮询间隔（ms）。切片阶段 subscribeTicker 以 REST 轮询实现，WS 在后续任务。 */
  readonly intervalMs?: number
}

const SUBSCRIBE_MIN_MS = 250
const SUBSCRIBE_DEFAULT_MS = 5_000

export class OkxMarketDataService extends Service implements MarketDataService {
  // TS 编译期 private 而非 ECMAScript # 私有字段：cordis 跨 realm 代理按类身份校验会炸
  // （connector-binance 同款纪律，replication 坑清单）。
  private readonly client: OkxRestClient

  constructor(ctx: Context, options: OkxRestOptions = {}, client?: OkxRestClient, serviceName: string = TRADING_CRYPTO_MARKET_DATA_KEY) {
    super(ctx, serviceName)
    this.client = client ?? new OkxRestClient(options)
  }

  getTicker(instId: string): Promise<Ticker> {
    return this.client.getTicker(instId)
  }

  getKlines(instId: string, interval: Interval, limit?: number): Promise<Kline[]> {
    return this.client.getKlines(instId, interval, limit)
  }

  listInstruments(): Promise<InstrumentRef[]> {
    return this.client.listInstruments()
  }

  /** OKX 专属扩展（MarketDataService 契约之外）：SWAP 资金费率。 */
  getFundingRate(instId: string) {
    return this.client.getFundingRate(instId)
  }

  /** 盘口快照（api 可选契约 getOrderbook，issue #39）：books 20 档透传。 */
  getOrderbook(symbol: string): Promise<Orderbook> {
    return this.client.getOrderbook(symbol)
  }

  /** 最近逐笔成交（api 可选契约 getRecentTrades，issue #39），时间升序。 */
  getRecentTrades(symbol: string, limit = 50): Promise<TradeTick[]> {
    return this.client.getRecentTrades(symbol, limit)
  }

  /**
   * 衍生品指标快照（api 可选契约 getDerivatives，issue #38）：聚合 OKX 公共端点
   * （funding-rate / open-interest / rubik 多空账户比 / rubik taker 买卖量）。
   * 现货输入经 toOkxSwapInstId 升到对应永续（GUI 选中 BTCUSDT 也能看合约指标）。
   * 任一子查询失败只降级该字段（undefined，面板按缺格隐藏）；全部失败才抛
   * 结构化错误（桥层转 ok:false，前端不弹横幅）。
   */
  async getDerivatives(symbol: string): Promise<DerivativesData> {
    const swapId = toOkxSwapInstId(symbol)
    // 现货指数 instId（HYPE-USDT-SWAP → HYPE-USDT）：基差卡的指数价来源（issue #54）。
    const spotId = swapId.replace(/-SWAP$/, '')
    const ccy = swapId.split('-')[0] ?? ''
    const unavailable: string[] = []
    const collect = <T>(label: string, task: Promise<T>): Promise<T | undefined> =>
      task.catch((error) => {
        unavailable.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      })

    const [funding, interest, ratio, taker, mark, index] = await Promise.all([
      collect('funding', this.client.getFundingRate(swapId)),
      collect('open-interest', this.client.getOpenInterest(swapId)),
      ccy === '' ? Promise.resolve(undefined) : collect('long-short-ratio', this.client.getLongShortAccountRatio(ccy)),
      ccy === '' ? Promise.resolve(undefined) : collect('taker-volume', this.client.getContractTakerVolume(ccy)),
      collect('mark-price', this.client.getMarkPrice(swapId)),
      collect('index-price', this.client.getIndexPrice(spotId)),
    ])

    const fundingRate = funding?.fundingRate
    const nextFundingRate = funding?.nextFundingRate
    const nextFundingTime = funding?.nextFundingTime
    // 契约语义（DerivativesData.openInterest）：base 币数或张数——优先币数（oiCcy），
    // 上游没回填时退张数（oi）；价值面单独走 openInterestValue（oiUsd）。
    const openInterest = interest?.oiCcy ?? interest?.oi
    const openInterestValue = interest?.oiUsd
    const longShortRatio = ratio?.ratio
    const takerBuySellRatio = taker !== undefined && taker.sellVol > 0 ? taker.buyVol / taker.sellVol : undefined
    const markPrice = mark?.markPrice
    const indexPrice = index?.indexPrice

    // 全失败守卫计入全部产出字段（评审 L1）：旧五项全挂但 mark/index 成功时
    // 仍应返回基差数据，而不是误抛把已到手的字段一起丢掉。
    if (fundingRate === undefined && openInterest === undefined && openInterestValue === undefined
      && longShortRatio === undefined && takerBuySellRatio === undefined
      && markPrice === undefined && indexPrice === undefined) {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `OKX derivatives for ${swapId}: all sub-queries failed`
          + (unavailable.length > 0 ? ` (${unavailable.join('; ')})` : ''),
      )
    }
    return {
      symbol: toCanonicalOkxSymbol(swapId),
      source: 'okx',
      ...(openInterest !== undefined ? { openInterest } : {}),
      ...(openInterestValue !== undefined ? { openInterestValue } : {}),
      ...(longShortRatio !== undefined ? { longShortRatio } : {}),
      ...(takerBuySellRatio !== undefined ? { takerBuySellRatio } : {}),
      ...(fundingRate !== undefined ? { fundingRate } : {}),
      ...(nextFundingRate !== undefined ? { nextFundingRate } : {}),
      ...(nextFundingTime !== undefined ? { nextFundingTime } : {}),
      ...(markPrice !== undefined ? { markPrice } : {}),
      ...(indexPrice !== undefined ? { indexPrice } : {}),
      timestamp: interest?.ts ?? funding?.fundingTime ?? Date.now(),
    }
  }

  /**
   * 衍生品历史序列（api 可选契约 getDerivativesHistory，issue #54）：
   * funding-rate-history + rubik open-interest-history 双端点聚合并发拉取，
   * 任一失败只降级该序列（字段缺省 → 对应趋势卡隐藏），全部失败才抛结构化错误。
   */
  async getDerivativesHistory(symbol: string): Promise<DerivativesHistory> {
    const swapId = toOkxSwapInstId(symbol)
    const unavailable: string[] = []
    const collect = <T>(label: string, task: Promise<T>): Promise<T | undefined> =>
      task.catch((error) => {
        unavailable.push(`${label}: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      })

    const [fundingRates, openInterest] = await Promise.all([
      collect('funding-history', this.client.getFundingRateHistory(swapId, 30)),
      collect('oi-history', this.client.getOpenInterestHistory(swapId, 30)),
    ])

    if (fundingRates === undefined && openInterest === undefined) {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `OKX derivatives history for ${swapId}: all sub-queries failed`
          + (unavailable.length > 0 ? ` (${unavailable.join('; ')})` : ''),
      )
    }
    return {
      symbol: toCanonicalOkxSymbol(swapId),
      source: 'okx',
      ...(fundingRates !== undefined && fundingRates.length > 0 ? { fundingRates } : {}),
      ...(openInterest !== undefined && openInterest.length > 0 ? { openInterest } : {}),
    }
  }

  subscribeTicker(instId: string, cb: (ticker: Ticker) => void, options?: SubscribeTickerOptions): Disposable {
    const ms = Math.max(options?.intervalMs ?? SUBSCRIBE_DEFAULT_MS, SUBSCRIBE_MIN_MS)
    const tick = (): void => {
      // 轮询失败静默跳过（下一 tick 重试）；不产生未处理 rejection。
      void this.client.getTicker(instId).then(cb, () => {})
    }
    tick()
    const timer = setInterval(tick, ms)
    return { dispose: () => clearInterval(timer) }
  }
}

/* ------------------------------------------------------------------ */
/* TradeService（provide 到 tradingCryptoTrade）                            */
/* ------------------------------------------------------------------ */

export interface OkxTradeServiceOptions {
  readonly client: OkxRestClient
  readonly config: Config
  /** 每次操作取三值凭证（内部走 resolveCredentials，未命中抛结构化错误）。 */
  readonly getCredentials: () => Promise<OkxCredentials>
}

const INSTRUMENT_TTL_MS = 60 * 60 * 1000
/** 规格并发预取上限：账户只读面冷缓存时最多同时打这么多 /public/instruments（公共面有限频，取保守并发）。 */
const INSTRUMENT_PREFETCH_CONCURRENCY = 8

/**
 * OKX 官方契约的 `clOrdId` 规则：大小写字母数字、**至多 32 字符**，且在未成交挂单
 * 之间必须唯一（okx.com/docs-v5：`clOrdId` / "clOrdId must be unique among the
 * clOrdIds of all pending orders"）。派生值 = `dsht` + sha256 前缀，纯十六进制，
 * 天然落在该字符集内。**注意它是第二层防护而不是 exactly-once**：订单成交/撤销后
 * 该 clOrdId 即释放，跨时间重复提交只靠本地意图台账拦下。
 */
export const OKX_CLIENT_ORDER_ID_RULE = { prefix: 'dsht', maxLength: 32 } as const

/**
 * 台账账户定位：OKX 插件配置里**没有**非密账户字段（账户由 API key 决定），
 * 因此这里用稳定占位 `default`，环境（demo/live）承担账户区分。
 *
 * 边界（如实记录）：把同一个 DSH 实例的 OKX 凭据换到**另一个账户**而 env 不变时，
 * 台账无法区分——此时未知意图必须由人工/读对账推进（台账本身仍然拒绝自动重发，
 * 所以最坏结果是「保守地不重发」，不是重复下单）。凭据**轮换**（同一账户换 key）
 * 不进指纹，因此不会让未知意图看起来是新意图。
 */
const OKX_INTENT_ACCOUNT = 'default'

export class OkxTradeService extends Service implements TradeService {
  private readonly client: OkxRestClient
  private readonly config: Config
  private readonly getCredentials: () => Promise<OkxCredentials>
  /** instId → 规格 缓存；key 前缀 demo:/live: —— demo 与实盘 ctVal 是否一致未实证（调研待验证 #5），按环境分桶。 */
  private readonly instruments = new Map<string, { instrument: OkxInstrument; at: number }>()
  /**
   * 订单意图台账（实盘路径的幂等前提；写 agent 自己的 trading home，不写授权平面）。
   * 环境进作用域：模拟盘与实盘是两套账户，同一 intentId 跨环境必须冲突而不是重发。
   */
  private readonly intents: OrderIntentLedger

  constructor(ctx: Context, options: OkxTradeServiceOptions, serviceName: string = TRADING_CRYPTO_TRADE_KEY) {
    super(ctx, serviceName)
    this.client = options.client
    this.config = options.config
    this.getCredentials = options.getCredentials
    this.intents = new OrderIntentLedger({
      provider: 'okx',
      environment: options.config.env,
      account: OKX_INTENT_ACCOUNT,
    })
  }

  private get simulated(): boolean {
    // 三态环境：env='demo' → 模拟盘头；env='live' → 实盘（见模块头注）。
    return this.config.env === 'demo'
  }

  /**
   * 运行环境自述（issue #86 / G1）：host 平面只读账户工具（base/market-tools）
   * 鸭式读取本方法，把 demo/live 安全信号带进工具输出。api TradeService 契约
   * 不声明它——可选扩展，缺席即省略该字段。
   */
  environment(): { env: string; simulated: boolean } {
    return { env: String(this.config.env), simulated: this.simulated }
  }

  private auth(credentials: OkxCredentials) {
    return { credentials, simulated: this.simulated }
  }

  /** 规格（带 TTL 缓存；demo/live 分桶）。查不到 → TRADING_UNSUPPORTED_SYMBOL。 */
  private async getInstrument(instId: string): Promise<OkxInstrument> {
    const bucket = `${this.simulated ? 'demo' : 'live'}:${instId}`
    const cached = this.instruments.get(bucket)
    if (cached !== undefined && Date.now() - cached.at < INSTRUMENT_TTL_MS) return cached.instrument
    // 形态判据走 api 的唯一实现（instrumentFormOf），不在这里另写 endsWith。
    const instType = instrumentFormOf(instId) === 'perp' ? 'SWAP' as const : 'SPOT' as const
    const rows = await this.client.getInstruments(instType, instId)
    const row = rows[0]
    if (row === undefined) {
      throw new TradingServiceError('TRADING_UNSUPPORTED_SYMBOL', `OKX: unknown instId ${instId} (instType=${instType})`)
    }
    this.instruments.set(bucket, { instrument: row, at: Date.now() })
    return row
  }

  /** 从上游行集收集 instId（只读账户面三个入口共用的预取键；非 SWAP 由 prefetch 内部过滤）。 */
  private instIdsOf(rows: readonly unknown[]): string[] {
    const ids: string[] = []
    for (const row of rows) {
      const instId = (row as Record<string, unknown>).instId
      if (typeof instId === 'string') ids.push(instId)
    }
    return ids
  }

  /**
   * 规格并发预取（只读账户面冷启动热路径）：getPositions/listOpenOrders/listTradeFills 每个
   * 不同 SWAP instId 都要一次 /public/instruments 解析 ctVal；逐行 await 会把 N 个不同标的
   * 放大成 N 次串行往返。这里先按上限并发解析并把成功结果回传，逐行同步取用。
   * 返回 Map 只含成功项：查不到的 instId 缺席，调用点按原语义保留张数原值（不再逐行重试）。
   */
  private async prefetchInstruments(instIds: Iterable<string>): Promise<Map<string, OkxInstrument>> {
    const distinct = [...new Set([...instIds].filter(id => instrumentFormOf(id) === 'perp'))]
    const resolved = new Map<string, OkxInstrument>()
    for (let i = 0; i < distinct.length; i += INSTRUMENT_PREFETCH_CONCURRENCY) {
      await Promise.all(distinct.slice(i, i + INSTRUMENT_PREFETCH_CONCURRENCY).map(async (id) => {
        try {
          resolved.set(id, await this.getInstrument(id))
        } catch {
          // 规格查不到：缺席即回退原值。
        }
      }))
    }
    return resolved
  }

  /**
   * 下单（api TradeService 契约）。
   *
   * **服务缝闸门（P0 · 铁律 #3 修订版 [S4]）**：三态检查以 evaluateOrderGate 同源语义
   * 下推到服务实现内第一步——绕过工具层直调本服务（dsh-tool-cordis 动态包宿主半、
   * 未来任何新消费面）同样 fail-closed；工具层 evaluateOrderGate + base 审批闸门保留
   * （双保险），工具层只做参数预检与富回执。
   *
   * - 闸门 ① reject（dryRun=false 请求实盘而未获实盘授权）→ 结构化错误抛出
   *   （TRADING_LIVE_TRADING_DISABLED，api TradingError 契约）；
   * - 闸门 ② simulate（dryRun 缺省/true，或 config.dryRun 强制模拟）→ 本地模拟回执
   *   （Order.dryRun=true，不触网；工具层另有带市价参照的富回执）；
   * - 闸门 ③ live（dryRun=false 且实盘已获授权）→ 真实签名下单（env=demo 加模拟盘头）。
   *
   * **sz 单位纪律（调研 §4，实现期最重要的换算）**：
   * - api `OrderRequest.quantity` 语义恒为 base 币数；
   * - SPOT：market 单显式 `tgtCcy: 'base_ccy'` —— OKX 现货市价 buy 缺省按计价币
   *   （USDT）金额，若不显式指定，想买 0.01 BTC 却传 0.01 会被当成 0.01 USDT，
   *   这是两所词汇最大的坑；limit 单恒为 base 币数；
   * - SWAP：`sz` 单位是「张」，币数 = sz × ctVal —— 服务层按 instruments 的
   *   ctVal/lotSz/minSz 换算并本地校验（向下取整，省一次 51000 往返）。
   */
  async placeOrder(req: OrderRequest): Promise<Order> {
    // 保证金模式只对永续有意义（P7）：现货（cash）不做杠杆/逐仓，这是另一个产品面。
    // 放在闸门之前判定——参数非法不因 dryRun=true 而被模拟回执掩盖。
    if (req.marginMode !== undefined) {
      if (req.marginMode !== 'cross' && req.marginMode !== 'isolated') {
        throw new TradingServiceError(
          'TRADING_NOT_IMPLEMENTED',
          `OKX place order: unknown marginMode ${JSON.stringify(req.marginMode)} — only 'cross' and 'isolated' are implemented`,
        )
      }
      if (instrumentFormOf(req.symbol) !== 'perp') {
        throw new TradingServiceError(
          'TRADING_UNSUPPORTED_SYMBOL',
          `OKX place order: marginMode=${req.marginMode} is only valid for perpetual (${req.symbol}-SWAP shaped) symbols; spot orders must stay cash (spot margin trading is not implemented)`,
        )
      }
    }
    // 服务缝闸门（P0）：与工具层 evaluateOrderGate 同源的三态判定（单点语义，双保险）。
    const verdict = evaluateOrderGate(this.config, {
      instId: req.symbol,
      side: req.side,
      type: req.type,
      quantity: req.quantity,
      ...(req.price !== undefined ? { price: req.price } : {}),
      dryRun: req.dryRun,
    })
    if (verdict.action === 'reject') {
      // 闸门 ①：服务级 fail-closed——绕过工具层的直调也拿不到实盘路径。
      throw new TradingServiceError(verdict.code, verdict.message)
    }
    if (verdict.action === 'simulate') {
      // 闸门 ②：契约缺省面——本地模拟回执（工具层另有带市价参照的富回执）。
      const instId = normalizeOkxSymbol(req.symbol)
      return {
        id: `dry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        symbol: toCanonicalOkxSymbol(instId),
        side: req.side,
        type: req.type,
        status: 'filled',
        ...(req.price !== undefined ? { price: req.price } : {}),
        quantity: req.quantity,
        dryRun: true,
        timestamp: Date.now(),
      }
    }
    // 闸门 ③：live（dryRun=false 且实盘已获授权）→ 真实签名下单。
    //
    // 归一化（规格读取 + sz 换算）先于台账：这些是**参数验证**，失败时不该把 intentId
    // 烧成一条「未知」记录。归一化只打 OKX 公共只读面，不构成任何订单风险。
    const instId = normalizeOkxSymbol(req.symbol)
    const instrument = await this.getInstrument(instId)
    const normalized = normalizeSize(instId, instrument, req.quantity)
    // tdMode（调研 §3.1 + P7）：现货=cash（非杠杆）；永续按 marginMode 分流，
    // 缺省 cross（全仓）。isolated 需先在交易所侧对该标的设好逐仓杠杆
    // （crypto_set_leverage），否则交易所按 51000/51012 拒绝——本仓不猜、不代设。
    const marginMode: MarginMode = req.marginMode ?? 'cross'
    const canonicalSymbol = toCanonicalOkxSymbol(instId)
    const payload: OrderIntentPayload = {
      symbol: canonicalSymbol,
      side: req.side,
      type: req.type,
      quantity: req.quantity,
      ...(req.price !== undefined ? { price: req.price } : {}),
      extra: { tdMode: instrument.instType === 'SWAP' ? marginMode : 'cash' },
    }
    // 持久意图台账（铁律：**先落盘，后触网**）。三种结果：
    //   submit  → 本次已落下 unknown 记录，可以调用交易所；
    //   replay  → 同 ID 已有 venue 回执：原样回带，**不重发**；
    //   抛错    → 缺 intentId / 载荷冲突 / 结局未知 / 写盘失败，一律不触网。
    const decision = await this.intents.begin({ intentId: req.intentId, payload })
    if (decision.action === 'replay') {
      // 回执里的 status 是 venue 原样串（连接器自己的映射口径），这里按 api 词汇收窄。
      return { ...orderFromReceipt(decision.receipt), status: decision.receipt.status as Order['status'] }
    }
    // venue client order key：由 intentId 确定性派生（OKX 官方 clOrdId 契约 ≤32 字母数字）。
    // 它只是第二层防护（仅约束未成交挂单），永不进回执/DTO。
    const clOrdId = deriveVenueClientKey(decision.intentId, OKX_CLIENT_ORDER_ID_RULE)
    const params = {
      instId,
      tdMode: instrument.instType === 'SWAP' ? marginMode : ('cash' as const),
      side: req.side,
      ordType: req.type,
      sz: normalized.sz,
      clOrdId,
      ...(req.type === 'limit' ? { px: String(req.price) } : {}),
      // tgtCcy 是现货市价单专用参数（limit 恒为 base 币数，不带 tgtCcy）。
      ...(req.type === 'market' && normalized.tgtCcy !== undefined ? { tgtCcy: normalized.tgtCcy } : {}),
    }
    const credentials = await this.getCredentials()
    // 从这里开始任何失败都停在「未知/在飞」：同 ID 重试只会得到 TRADING_INTENT_UNKNOWN。
    const rows = await this.client.placeOrder(params, this.auth(credentials))
    const first = rows[0] as Record<string, unknown>
    const ordId = typeof first.ordId === 'string' && first.ordId !== '' ? first.ordId : undefined
    if (ordId === undefined) {
      // venue 没给句柄：这不算成功，也不造 id——记录停在 unknown，人工/读对账推进。
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `OKX place order for ${instId}: response carries no real ordId — the order is not confirmed `
          + `(intent ${decision.intentId} stays unresolved and will not be resubmitted automatically)`,
      )
    }
    const order: Order = {
      id: ordId,
      symbol: canonicalSymbol,
      side: req.side,
      type: req.type,
      status: 'new',
      ...(req.price !== undefined ? { price: req.price } : {}),
      quantity: req.quantity,
      dryRun: false,
      timestamp: Date.now(),
    }
    // 只有真实非空 venue orderId 才写 confirmed（回执即幂等锚）。
    await this.intents.confirm({ intentId: decision.intentId, payload, receipt: receiptFromOrder(order) })
    return order
  }

  /**
   * 设置合约杠杆与保证金模式（P7；api TradeService.setLeverage）。
   *
   * 与 placeOrder 共用同一套三态闸门（服务缝第一步——绕过工具层的直调同样 fail-closed）：
   * - ① dryRun=false 而未获实盘授权 → TRADING_LIVE_TRADING_DISABLED；
   * - ② dryRun 缺省/true（或被 config.dryRun 强制）→ 本地模拟回执，不触网；
   * - ③ dryRun=false 且已获授权 → 真实签名 POST /api/v5/account/set-leverage
   *   （env=demo 带 x-simulated-trading:1）。
   *
   * 本地判据（先于上游往返，给出可读原因、不静默改写调用方意图）：
   * - 仅永续（form=perp）：现货传 setLeverage 报 TRADING_UNSUPPORTED_SYMBOL；
   * - leverage > 交易所规格 lever（InstrumentContract.maxLeverage）→ 结构化拒绝，
   *   **不做上限截断**（静默改小杠杆会让调用方以为自己设定的数字已生效）；
   * - mgnMode 只认 cross/isolated；isolated + 双向持仓模式的 posSide 由调用方传，
   *   本仓不猜账户持仓模式（缺席即原样透传，交交易所裁定）。
   */
  async setLeverage(req: SetLeverageRequest): Promise<LeverageSetting> {
    const marginMode = req.marginMode
    if (marginMode !== 'cross' && marginMode !== 'isolated') {
      throw new TradingServiceError(
        'TRADING_NOT_IMPLEMENTED',
        `OKX set leverage: unknown marginMode ${JSON.stringify(marginMode)} — only 'cross' and 'isolated' are implemented`,
      )
    }
    if (!Number.isFinite(req.leverage) || req.leverage <= 0) {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `OKX set leverage: leverage ${String(req.leverage)} must be a positive number`,
      )
    }
    if (instrumentFormOf(req.symbol) !== 'perp') {
      throw new TradingServiceError(
        'TRADING_UNSUPPORTED_SYMBOL',
        `OKX set leverage: ${req.symbol} is not a perpetual — leverage/margin mode only applies to -SWAP symbols`,
      )
    }
    const requestedDryRun = req.dryRun ?? true
    if (!requestedDryRun && !liveTradingEnabled(this.config.liveTrading)) {
      throw new TradingServiceError(
        'TRADING_LIVE_TRADING_DISABLED',
        `crypto_set_leverage rejected: the call requests real execution (dryRun=${String(req.dryRun)}) `
          + 'but live trading is disabled (no signed live-trading grant from the authority plane). Ask the operator to sign a live-trading grant '
          + 'after confirmation, or keep dryRun=true for a simulated receipt.',
      )
    }
    const canonical = toCanonicalOkxSymbol(normalizeOkxSymbol(req.symbol))
    const optional = {
      ...(req.posSide !== undefined ? { posSide: req.posSide } : {}),
      ...(req.ccy !== undefined ? { ccy: req.ccy } : {}),
    }
    if (requestedDryRun || this.config.dryRun) {
      // 闸门 ②：本地模拟回执。不触网 ⇒ 也不校验交易所上限（工具层文案会说明这一点）。
      return { symbol: canonical, leverage: req.leverage, marginMode, ...optional, dryRun: true, timestamp: Date.now() }
    }
    // 闸门 ③：真实签名设置（env 决定是否带模拟盘头）。
    const instId = normalizeOkxSymbol(req.symbol)
    const instrument = await this.getInstrument(instId)
    const max = instrument.maxLeverage
    if (max !== undefined && Number.isFinite(max) && req.leverage > max) {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        `OKX set leverage for ${instId}: requested ${req.leverage}x exceeds the exchange maximum lever ${max}x — refusing (no silent clamp)`,
      )
    }
    const params: OkxSetLeverageParams = { instId, lever: String(req.leverage), mgnMode: marginMode, ...optional }
    const credentials = await this.getCredentials()
    await this.client.setLeverage(params, this.auth(credentials))
    return { symbol: canonical, leverage: req.leverage, marginMode, ...optional, dryRun: false, timestamp: Date.now() }
  }

  /**
   * 撤单。OKX 按 instId + ordId 双键定位，symbol（instId）必填——api 契约的
   * cancelOrder(id) 单参形态对 OKX 不够，扩展第二可选参数（api 包 R3 修订）。
   *
   * 撤单幂等化（调研 §5「实现期定」）：51400（订单已成交/已撤/不存在）/51603（订单
   * 不存在）视作终态成功——撤单语义是「确保不再成交」，订单已终态即达成。
   */
  async cancelOrder(id: string, symbol?: string): Promise<void> {
    // 服务缝闸门（P0）：撤单是会改变交易所真实状态的实盘动作，与真实下单同门槛
    // （授权平面已授予且未强制模拟）。未获实盘授权时 fail-closed，
    // 防「经撤单接口绕过下单闸门影响真实/模拟盘订单」。
    if (!liveTradingEnabled(this.config.liveTrading) || this.config.dryRun) {
      throw new TradingServiceError(
        'TRADING_LIVE_TRADING_DISABLED',
        'OKX cancelOrder rejected at the service seam: cancel is a live action and requires a signed live-trading grant (see @dshtrading/authority) with dryRun=false '
          + '(leave the live-trading authority ungranted if the order was not placed through this service).',
      )
    }
    if (symbol === undefined || symbol === '') {
      throw new TradingServiceError(
        'TRADING_EXCHANGE_ERROR',
        'OKX cancelOrder requires the instId (symbol) together with the order id — OKX locates orders by (instId, ordId)',
      )
    }
    const instId = normalizeOkxSymbol(symbol)
    const credentials = await this.getCredentials()
    try {
      await this.client.cancelOrder(instId, id, this.auth(credentials))
    } catch (error) {
      if (error instanceof TradingServiceError && error.code === 'TRADING_EXCHANGE_ERROR'
        && /\bsCode=(51400|51603)\b/.test(error.message)) {
        return
      }
      throw error
    }
  }

  /** 查单（api TradeService R3 新增成员）：state → OrderStatus 映射见 ORDER_STATE_MAP。 */
  async getOrder(symbol: string, id: string): Promise<Order> {
    const instId = normalizeOkxSymbol(symbol)
    const credentials = await this.getCredentials()
    const rows = await this.client.getOrder(instId, id, this.auth(credentials))
    const d = rows[0] as Record<string, unknown>
    const ordId = typeof d.ordId === 'string' ? d.ordId : id
    const side = d.side === 'sell' ? 'sell' as const : 'buy' as const
    const ordType = d.ordType === 'market' ? 'market' as const : 'limit' as const
    const state = typeof d.state === 'string' ? d.state : ''
    const instrument = await this.getInstrument(instId)
    const toCoins = (exchangeAmount: unknown): number | undefined => {
      const n = typeof exchangeAmount === 'string' || typeof exchangeAmount === 'number' ? Number(exchangeAmount) : Number.NaN
      if (!Number.isFinite(n)) return undefined
      return instrument.instType === 'SWAP' && instrument.ctVal !== undefined ? n * instrument.ctVal : n
    }
    const quantity = toCoins(d.sz)
    if (quantity === undefined) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `OKX order ${ordId}: missing/invalid sz`)
    }
    const filledQuantity = toCoins(d.accFillSz)
    const price = typeof d.px === 'string' && d.px !== '' ? Number(d.px) : typeof d.avgPx === 'string' && d.avgPx !== '' ? Number(d.avgPx) : undefined
    const timestamp = typeof d.uTime === 'string' ? Number(d.uTime) : typeof d.cTime === 'string' ? Number(d.cTime) : Date.now()
    return {
      id: ordId,
      symbol: toCanonicalOkxSymbol(instId),
      side,
      type: ordType,
      status: mapOrderState(state),
      ...(price !== undefined && Number.isFinite(price) ? { price } : {}),
      quantity,
      ...(filledQuantity !== undefined ? { filledQuantity } : {}),
      dryRun: false,
      timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    }
  }

  /**
   * 只读持仓（SWAP 的 pos 单位是张 → 经 ctVal 换算成币；net 模式负 pos = short）。
   * 合约仓位附带交易所回传的强平价（liqPx）、维持保证金率（mgnRatio）、保证金模式
   * （mgnMode）与名义价值（notionalUsd）——风控清单的「强平距离」判据读这些字段，
   * 每条都是交易所口径，缺席即不展示（不本地补算）。
   */
  async getPositions(): Promise<Position[]> {
    const credentials = await this.getCredentials()
    const rows = await this.client.getPositions(this.auth(credentials))
    const instruments = await this.prefetchInstruments(this.instIdsOf(rows))
    const positions: Position[] = []
    for (const row of rows) {
      const d = row as Record<string, unknown>
      const instId = typeof d.instId === 'string' ? d.instId : undefined
      const pos = typeof d.pos === 'string' || typeof d.pos === 'number' ? Number(d.pos) : Number.NaN
      if (instId === undefined || !Number.isFinite(pos)) continue
      let size = Math.abs(pos)
      // 张 → 币（预取命中才换算；规格查不到保留原值——不虚构换算）。
      if (instrumentFormOf(instId) === 'perp') {
        const instrument = instruments.get(instId)
        if (instrument?.ctVal !== undefined) size = size * instrument.ctVal
      }
      const posSide = d.posSide === 'long' || d.posSide === 'short' ? d.posSide : 'net'
      const side = posSide === 'net' ? (pos >= 0 ? 'long' as const : 'short' as const) : posSide
      const entryPrice = typeof d.avgPx === 'string' ? Number(d.avgPx) : undefined
      const markPrice = typeof d.markPx === 'string' ? Number(d.markPx) : undefined
      const unrealizedPnl = typeof d.upl === 'string' ? Number(d.upl) : undefined
      const leverage = typeof d.lever === 'string' ? Number(d.lever) : undefined
      // 强平/保证金语义（P7）：交易所回传原样透传，本地不推算强平价、不换算保证金率
      // （口径依赖保证金模式与账户级参数，本地公式只会给出错误的安全感）。
      const liquidationPrice = pickNumber(d.liqPx)
      const marginRatio = pickNumber(d.mgnRatio)
      const marginMode = d.mgnMode === 'isolated' ? 'isolated' as const : d.mgnMode === 'cross' ? 'cross' as const : undefined
      const notionalUsd = pickNumber(d.notionalUsd)
      const timestamp = typeof d.uTime === 'string' ? Number(d.uTime) : Date.now()
      positions.push({
        symbol: toCanonicalOkxSymbol(instId),
        side,
        size,
        ...(entryPrice !== undefined && Number.isFinite(entryPrice) ? { entryPrice } : {}),
        ...(markPrice !== undefined && Number.isFinite(markPrice) ? { markPrice } : {}),
        ...(unrealizedPnl !== undefined && Number.isFinite(unrealizedPnl) ? { unrealizedPnl } : {}),
        ...(leverage !== undefined && Number.isFinite(leverage) ? { leverage } : {}),
        ...(liquidationPrice !== undefined ? { liquidationPrice } : {}),
        ...(marginRatio !== undefined ? { marginRatio } : {}),
        ...(marginMode !== undefined ? { marginMode } : {}),
        ...(notionalUsd !== undefined ? { notionalUsd } : {}),
        timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
      })
    }
    return positions
  }

  /** 只读余额（TradeService 契约外扩展，crypto_get_balance 工具消费）。 */
  async getBalances(): Promise<AccountBalance[]> {
    const credentials = await this.getCredentials()
    const rows = await this.client.getBalance(this.auth(credentials))
    const balances: AccountBalance[] = []
    for (const row of rows) {
      const account = row as Record<string, unknown>
      const details = Array.isArray(account.details) ? account.details : []
      for (const detail of details) {
        const d = detail as Record<string, unknown>
        const asset = typeof d.ccy === 'string' ? d.ccy : undefined
        if (asset === undefined) continue
        const free = pickNumber(d.availEq, d.availBal, d.eq)
        const locked = pickNumber(d.frozenBal)
        balances.push({ asset, free: free ?? 0, locked: locked ?? 0 })
      }
    }
    return balances
  }

  /**
   * SWAP 的 sz/accFillSz/fillSz（张）→ base 币数（非 SWAP 原值）。传入已预取的规格 Map
   * 时纯内存查表（缺席即回退原值，不触网）；未传时回退单条 getInstrument（带缓存）。
   */
  private async toCoins(instId: string, exchangeAmount: unknown, instruments?: ReadonlyMap<string, OkxInstrument>): Promise<number | undefined> {
    const n = typeof exchangeAmount === 'string' || typeof exchangeAmount === 'number'
      ? Number(exchangeAmount)
      : Number.NaN
    if (!Number.isFinite(n)) return undefined
    if (instrumentFormOf(instId) !== 'perp') return n
    if (instruments !== undefined) {
      const instrument = instruments.get(instId)
      return instrument?.ctVal !== undefined ? n * instrument.ctVal : n
    }
    try {
      const instrument = await this.getInstrument(instId)
      return instrument.ctVal !== undefined ? n * instrument.ctVal : n
    } catch {
      return n
    }
  }

  /** 当前挂单（TradeService 可选契约，issue #40；只读、需凭证）。 */
  async listOpenOrders(symbol?: string): Promise<Order[]> {
    const instId = symbol !== undefined && symbol !== '' ? normalizeOkxSymbol(symbol) : undefined
    const credentials = await this.getCredentials()
    const rows = await this.client.listPendingOrders(instId, this.auth(credentials))
    const instruments = await this.prefetchInstruments(this.instIdsOf(rows))
    const orders: Order[] = []
    for (const row of rows) {
      const d = row as Record<string, unknown>
      const ordId = typeof d.ordId === 'string' ? d.ordId : undefined
      const rawInstId = typeof d.instId === 'string' ? d.instId : undefined
      if (ordId === undefined || rawInstId === undefined) continue
      const quantity = await this.toCoins(rawInstId, d.sz, instruments)
      if (quantity === undefined) continue
      const filledQuantity = await this.toCoins(rawInstId, d.accFillSz, instruments)
      const price = typeof d.px === 'string' && d.px !== '' ? Number(d.px) : typeof d.avgPx === 'string' && d.avgPx !== '' ? Number(d.avgPx) : undefined
      const state = typeof d.state === 'string' ? d.state : ''
      const timestamp = typeof d.uTime === 'string' ? Number(d.uTime) : typeof d.cTime === 'string' ? Number(d.cTime) : Date.now()
      orders.push({
        id: ordId,
        symbol: toCanonicalOkxSymbol(rawInstId),
        side: d.side === 'sell' ? 'sell' as const : 'buy' as const,
        type: d.ordType === 'market' ? 'market' as const : 'limit' as const,
        status: state === 'partially_filled' ? 'partially_filled' as const : 'new' as const,
        ...(price !== undefined && Number.isFinite(price) ? { price } : {}),
        quantity,
        ...(filledQuantity !== undefined ? { filledQuantity } : {}),
        dryRun: false,
        timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
      })
    }
    return orders
  }

  /** 最近成交流水（TradeService 可选契约，issue #40；只读、需凭证，时间升序）。 */
  async listTradeFills(symbol?: string, limit = 50): Promise<TradeFill[]> {
    const instId = symbol !== undefined && symbol !== '' ? normalizeOkxSymbol(symbol) : undefined
    const capped = Math.max(1, Math.min(Math.floor(limit) || 50, 100))
    const credentials = await this.getCredentials()
    const rows = await this.client.listFillsHistory(instId, capped, this.auth(credentials))
    const instruments = await this.prefetchInstruments(this.instIdsOf(rows))
    const fills: TradeFill[] = []
    for (const row of rows) {
      const d = row as Record<string, unknown>
      const rawInstId = typeof d.instId === 'string' ? d.instId : undefined
      const price = pickNumber(d.fillPx)
      if (rawInstId === undefined || price === undefined) continue
      const amount = await this.toCoins(rawInstId, d.fillSz, instruments)
      if (amount === undefined) continue
      const fee = pickNumber(d.fee)
      const feeAsset = typeof d.feeCcy === 'string' && d.feeCcy !== '' ? d.feeCcy : undefined
      fills.push({
        id: typeof d.billId === 'string' ? d.billId : String(d.billId ?? ''),
        symbol: toCanonicalOkxSymbol(rawInstId),
        side: d.side === 'sell' ? 'sell' as const : 'buy' as const,
        price,
        amount,
        ...(fee !== undefined ? { fee: Math.abs(fee) } : {}),
        ...(feeAsset !== undefined ? { feeAsset } : {}),
        timestamp: pickNumber(d.ts) ?? Date.now(),
      })
    }
    // OKX 响应新→旧 → 契约升序（旧→新）。
    return fills.reverse()
  }
}

function pickNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const n = typeof value === 'string' && value !== '' ? Number(value) : typeof value === 'number' ? value : Number.NaN
    if (Number.isFinite(n)) return n
  }
  return undefined
}

/** OKX state → api OrderStatus（本切片 vocab：live/partially_filled/filled/canceled）。 */
export function mapOrderState(state: string): OrderStatus {
  switch (state) {
    case 'live': return 'new'
    case 'partially_filled': return 'partially_filled'
    case 'filled': return 'filled'
    case 'canceled':
    case 'mmp_canceled': return 'canceled'
    default:
      // 未识别状态保守映射 rejected（OKX 其余 state 如 canceled_* 变体极少见；
      // 保守面宁可标失败让调用方复查，不冒充成交）。
      return 'rejected'
  }
}

// 符号校验/互译统一走 rest.js 的 normalizeOkxSymbol / toCanonicalOkxSymbol
//（docs/symbol-vocabulary.md：输入宽容接受规范形与原生形，输出一律规范形）。

/* ------------------------------------------------------------------ */
/* 下单工具（三态闸门）                                                     */
/* ------------------------------------------------------------------ */

/** crypto_place_order 参数契约（OKX 词汇：instId 带连字符、side/ordType 小写）。 */
export interface PlaceOrderArgs {
  /** 交易对符号：市场规范形（BTCUSDT / BTCUSDT-SWAP）或 OKX 原生形（BTC-USDT）皆收（docs/symbol-vocabulary.md）。 */
  readonly instId: string
  /** 方向（OKX 词汇小写）。 */
  readonly side: 'buy' | 'sell'
  /** 订单类型（OKX ordType 词汇小写）。 */
  readonly type: 'market' | 'limit'
  /** **base 币数量**（SPOT 与 SWAP 同语义；SWAP 由连接器按 ctVal 换算成张）。必须 > 0。 */
  readonly quantity: number
  /** LIMIT 单必填（schema 无法条件必填，execute 内校验），必须 > 0。 */
  readonly price?: number
  /**
   * 合约订单的保证金模式（缺省 cross 全仓）；仅永续有效，现货传该字段报
   * TRADING_UNSUPPORTED_SYMBOL。isolated 需先用 crypto_set_leverage 设好该标的的逐仓杠杆。
   */
  readonly marginMode?: MarginMode
  /** 缺省视为 true：仅模拟。显式 false 即实盘意图，进入三态闸门 ②/③。 */
  readonly dryRun?: boolean
  /**
   * Stable idempotency id for a live order (required when dryRun=false, optional for
   * simulations). Retrying with the same id and the same normalized request returns the
   * recorded venue receipt instead of placing a second order; a different payload,
   * provider, environment or account under the same id is rejected as a conflict.
   */
  readonly intentId?: string
}

/**
 * 三态闸门判定（顺序即铁律 #3 修订版的裁决顺序；主 agent 裁决的三态环境映射）：
 *  - `reject`   —— ① 请求实盘（dryRun!==true）而未获实盘授权：结构化拒绝；
 *  - `simulate` —— ② dryRun=true（显式/缺省/被 config.dryRun 强制）：本地模拟回执；
 *  - `live`     —— ③ dryRun=false 且实盘已获授权：真实签名下单，environment
 *                 决定是否带模拟盘头（demo=第一默认目标；live=实盘，base 闸门照旧 ask）。
 */
export type OrderGateVerdict =
  | { action: 'reject'; code: 'TRADING_LIVE_TRADING_DISABLED'; message: string }
  | { action: 'simulate' }
  | { action: 'live'; environment: 'demo' | 'live' }

export function evaluateOrderGate(config: Config, args: PlaceOrderArgs): OrderGateVerdict {
  const requestedDryRun = args.dryRun ?? true
  if (!requestedDryRun && !liveTradingEnabled(config.liveTrading)) {
    return {
      action: 'reject',
      code: 'TRADING_LIVE_TRADING_DISABLED',
      message:
        `crypto_place_order rejected: the call requests real execution (dryRun=${String(args.dryRun)}) `
        + 'but live trading is disabled (no signed live-trading grant from the authority plane). Ask the operator to sign a live-trading grant (packages/authority/bin/sign-live-trading.mjs) '
        + 'after confirmation, or keep dryRun=true for a simulated fill.',
    }
  }
  if (requestedDryRun || config.dryRun) return { action: 'simulate' }
  return { action: 'live', environment: config.env }
}

/** 参数校验（模型调用问题抛普通 Error；服务故障才用错误词汇，connector-binance 先例）。 */
function validatePlaceOrderArgs(args: PlaceOrderArgs): void {
  // 规范词汇（2026-08-31）：接受市场规范形（BTCUSDT）与 OKX 原生形（BTC-USDT）。
  try {
    normalizeOkxSymbol(args.instId)
  } catch {
    throw new Error(`crypto_place_order: invalid instId ${JSON.stringify(args.instId)} — expected market-canonical (BTCUSDT / BTCUSDT-SWAP) or OKX native (BTC-USDT / BTC-USDT-SWAP)`)
  }
  if (args.side !== 'buy' && args.side !== 'sell') {
    throw new Error(`crypto_place_order: invalid side ${JSON.stringify(args.side)} — expected buy or sell`)
  }
  if (args.type !== 'market' && args.type !== 'limit') {
    throw new Error(`crypto_place_order: invalid type ${JSON.stringify(args.type)} — expected market or limit`)
  }
  if (typeof args.quantity !== 'number' || !Number.isFinite(args.quantity) || args.quantity <= 0) {
    throw new Error(`crypto_place_order: invalid quantity ${JSON.stringify(args.quantity)} — expected a positive base-asset quantity`)
  }
  if (args.type === 'limit' && (typeof args.price !== 'number' || !Number.isFinite(args.price) || args.price <= 0)) {
    throw new Error('crypto_place_order: LIMIT orders require a positive price')
  }
}

function normalizePlaceOrderArgs(raw: unknown): PlaceOrderArgs {
  const args = (raw ?? {}) as PlaceOrderArgs
  const instId = typeof args.instId === 'string' ? args.instId.trim().toUpperCase() : (undefined as unknown as string)
  return { ...args, instId }
}

/** DRY-RUN 回执（connector-binance 同款形状；参照行情来自 OKX 公共 ticker）。 */
export interface DryRunReference {
  source: 'okx-public-ticker'
  price?: number
  bid?: number
  ask?: number
  timestamp?: number
  unavailable?: string
}

export async function buildDryRunReceipt(
  args: PlaceOrderArgs,
  marketData: Pick<OkxMarketDataService, 'getTicker'>,
): Promise<string> {
  let reference: DryRunReference
  try {
    const ticker = await marketData.getTicker(args.instId)
    reference = {
      source: 'okx-public-ticker',
      price: ticker.price,
      bid: ticker.bid,
      ask: ticker.ask,
      timestamp: ticker.timestamp,
    }
  } catch (error) {
    // 模拟单不因参照行情失败而失败：明确标注 unavailable 即可。
    reference = {
      source: 'okx-public-ticker',
      unavailable: error instanceof Error ? error.message : String(error),
    }
  }
  return JSON.stringify({
    status: 'filled',
    dryRun: true,
    note: 'DRY-RUN — simulated fill; no order was sent to OKX. The reference price is market data only, not a fill price.',
    id: `dry-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    instId: args.instId,
    side: args.side,
    type: args.type,
    quantity: args.quantity,
    quantityUnit: 'base-asset coins (SWAP orders would be converted to contracts by ctVal)',
    ...(args.type === 'limit' ? { price: args.price } : {}),
    ...(args.marginMode !== undefined ? { marginMode: args.marginMode } : {}),
    reference,
    timestamp: Date.now(),
  })
}

export interface PlaceOrderToolDeps {
  /** 行情服务（dry-run 回执的市价参照），按接口取用，不直连 REST。 */
  readonly marketData: Pick<OkxMarketDataService, 'getTicker'>
  /** 交易服务（闸门 ③ 的真实签名下单路径）。 */
  readonly trade: TradeService
  /** 插件配置（dryRun 强制模拟 / liveTrading 非权威镜像——实盘授权由 @dshtrading/authority 的人工签署平面裁定 / env 三态）。 */
  readonly config: Config
}

/**
 * crypto_place_order 工具工厂（独立导出便于单测三态闸门矩阵）。
 *
 * 审批不在这里做：dryRun!==true 的调用由 @dshtrading/base 的 gate 插件在
 * `tools/pre-execute` waterfall 统一 ask（headless 下 ask=deny，fail-closed）；
 * 工具内不再重复调 ctx.approval。
 */
export function createPlaceOrderTool(deps: PlaceOrderToolDeps) {
  return defineTool({
    name: 'crypto_place_order',
    description:
      'Place an OKX spot or perpetual-swap order, or simulate one. instId accepts market-canonical (BTCUSDT, BTCUSDT-SWAP) or OKX native '
      + '(BTC-USDT). quantity is in BASE-ASSET coins: spot MARKET orders are sent with tgtCcy=base_ccy (the OKX buy default is a '
      + 'quote-currency amount — a known trap) and SWAP quantities convert via ctVal. Perpetual orders default to cross margin; pass '
      + 'marginMode=isolated only after crypto_set_leverage has set the per-instrument isolated leverage. dryRun defaults to true and returns a '
      + 'DRY-RUN receipt; dryRun=false needs a signed live-trading grant plus approval. env=live is real money.',
    parameters: {
      instId: {
        type: 'string',
        required: true,
        description: 'Instrument id — market-canonical (BTCUSDT spot / BTCUSDT-SWAP perpetual) or OKX native (BTC-USDT / BTC-USDT-SWAP)',
      },
      side: {
        type: 'string',
        enum: ['buy', 'sell'],
        required: true,
        description: 'Order side (OKX lowercase vocabulary)',
      },
      type: {
        type: 'string',
        enum: ['market', 'limit'],
        required: true,
        description: 'Order type (OKX ordType)',
      },
      quantity: {
        type: 'number',
        required: true,
        description: 'Base asset quantity in coins (e.g. 0.01 BTC); SWAP orders are converted to contracts internally',
      },
      price: {
        type: 'number',
        description: 'Limit price; required when type=limit',
      },
      marginMode: {
        type: 'string',
        enum: ['cross', 'isolated'],
        description: 'Perpetual margin mode (default cross). Isolated requires crypto_set_leverage for the instrument first; spot orders reject this field.',
      },
      dryRun: {
        type: 'boolean',
        description:
          'true (default) = simulate only and return a DRY-RUN receipt; false = request real execution (gated by the signed live-trading authority, env and user approval)',
        default: true,
      },
      intentId: {
        type: 'string',
        description:
          'Stable idempotency id, required when dryRun=false. Same id + same request returns the recorded receipt and never places a second order; a different payload/provider/environment/account under the same id is rejected (TRADING_INTENT_CONFLICT); an unresolved id stays blocked as unknown until reconciled.',
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(raw) {
      const args = normalizePlaceOrderArgs(raw)
      validatePlaceOrderArgs(args)

      const verdict = evaluateOrderGate(deps.config, args)
      if (verdict.action === 'reject') {
        // 闸门 ①：结构化拒绝，不抛异常（模型可直接读到原因与出路）。
        return JSON.stringify({ status: 'rejected', code: verdict.code, message: verdict.message })
      }
      if (verdict.action === 'simulate') {
        // 闸门 ②：模拟成交回执（DRY-RUN 标记 + 市价参照）。
        return buildDryRunReceipt(args, deps.marketData)
      }
      // 闸门 ③：真实签名下单（env=demo → x-simulated-trading:1；env=live → 实盘）。
      const order = await deps.trade.placeOrder({
        symbol: args.instId,
        side: args.side,
        type: args.type,
        quantity: args.quantity,
        ...(args.type === 'limit' ? { price: args.price } : {}),
        ...(args.marginMode !== undefined ? { marginMode: args.marginMode } : {}),
        ...(args.intentId !== undefined ? { intentId: args.intentId } : {}),
        dryRun: false,
      })
      return JSON.stringify(order)
    },
  })
}

/* ------------------------------------------------------------------ */
/* 杠杆/保证金模式工具（P7：与下单同一套闸门）                                  */
/* ------------------------------------------------------------------ */

/** crypto_set_leverage 参数契约（仅永续；dryRun 缺省 true）。 */
export interface SetLeverageArgs {
  /** 永续 instId：规范形（BTCUSDT-SWAP）或 OKX 原生形（BTC-USDT-SWAP）皆收。 */
  readonly instId: string
  /** 目标杠杆倍数（> 0；上限以交易所规格为准，超出即拒绝，不静默截断）。 */
  readonly leverage: number
  /** 保证金模式：'cross'（缺省，全仓）| 'isolated'（逐仓）。 */
  readonly marginMode?: MarginMode
  /** 双向持仓模式（long/short）下的方向；净持仓模式（net）缺席。 */
  readonly posSide?: 'long' | 'short'
  /** 全仓多币种保证金模式下按币种设置时的保证金币。 */
  readonly ccy?: string
  /** 缺省视为 true：仅模拟。显式 false 即实盘意图，进入与下单同门槛的闸门。 */
  readonly dryRun?: boolean
}

/** 参数校验（模型调用问题抛普通 Error，与 createPlaceOrderTool 先例一致）。 */
function validateSetLeverageArgs(args: SetLeverageArgs): void {
  try {
    normalizeOkxSymbol(args.instId)
  } catch {
    throw new Error(`crypto_set_leverage: invalid instId ${JSON.stringify(args.instId)} — expected a perpetual id (BTCUSDT-SWAP canonical or BTC-USDT-SWAP native)`)
  }
  if (instrumentFormOf(args.instId) !== 'perp') {
    throw new Error(`crypto_set_leverage: ${args.instId} is not a perpetual — leverage/margin mode only applies to -SWAP symbols`)
  }
  if (typeof args.leverage !== 'number' || !Number.isFinite(args.leverage) || args.leverage <= 0) {
    throw new Error(`crypto_set_leverage: invalid leverage ${JSON.stringify(args.leverage)} — expected a positive multiplier`)
  }
  if (args.marginMode !== undefined && args.marginMode !== 'cross' && args.marginMode !== 'isolated') {
    throw new Error(`crypto_set_leverage: invalid marginMode ${JSON.stringify(args.marginMode)} — expected cross or isolated`)
  }
  if (args.posSide !== undefined && args.posSide !== 'long' && args.posSide !== 'short') {
    throw new Error(`crypto_set_leverage: invalid posSide ${JSON.stringify(args.posSide)} — expected long or short`)
  }
}

export interface SetLeverageToolDeps {
  /** 交易服务（服务缝三态闸门在实现内第一步）。 */
  readonly trade: TradeService
}

/**
 * crypto_set_leverage 工具工厂（独立导出便于单测闸门与参数矩阵）。
 *
 * 审批不在这里做：dryRun!==true 的调用由 @dshtrading/base 的统一审批闸门在
 * `tools/pre-execute` waterfall ask（headless 下 ask=deny，fail-closed）；
 * 工具内不再重复调 ctx.approval。
 */
export function createSetLeverageTool(deps: SetLeverageToolDeps) {
  return defineTool({
    name: 'crypto_set_leverage',
    description:
      'Set the OKX perpetual leverage and margin mode for one instrument. This changes real account risk parameters, so it is gated exactly like an '
      + 'order: dryRun defaults to true and returns a DRY-RUN receipt without sending any request; dryRun=false needs a signed live-trading grant plus '
      + 'user approval (env=live is real money). The exchange maximum leverage is enforced on the real path; an out-of-range value is rejected, never '
      + 'silently clamped. Isolated margin also requires this call for the instrument before placing isolated orders.',
    parameters: {
      instId: {
        type: 'string',
        required: true,
        description: 'Perpetual instrument id — market-canonical (BTCUSDT-SWAP) or OKX native (BTC-USDT-SWAP); spot symbols are rejected',
      },
      leverage: {
        type: 'number',
        required: true,
        description: 'Target leverage multiplier (> 0). Must not exceed the exchange maximum (contract.maxLeverage); it is rejected, never clamped.',
      },
      marginMode: {
        type: 'string',
        enum: ['cross', 'isolated'],
        description: 'Margin mode: cross (default, whole-account) or isolated (per-position; OKX also needs posSide in long/short position mode)',
        default: 'cross',
      },
      posSide: {
        type: 'string',
        enum: ['long', 'short'],
        description: 'Position direction — required by OKX in long/short position mode, omit in net mode',
      },
      ccy: {
        type: 'string',
        description: 'Margin currency for cross mode under multi-currency margin; omit otherwise',
      },
      dryRun: {
        type: 'boolean',
        description:
          'true (default) = simulate only and return a DRY-RUN receipt; false = request real execution (gated by the signed live-trading authority, env and user approval)',
        default: true,
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: value }],
    },
    async execute(raw) {
      const args = normalizeSetLeverageArgs(raw)
      validateSetLeverageArgs(args)
      const setLeverage = deps.trade.setLeverage
      if (typeof setLeverage !== 'function') {
        throw new TradingServiceError('TRADING_NOT_IMPLEMENTED', 'crypto_set_leverage: the routed trade connector does not implement setLeverage')
      }
      const setting = await setLeverage.call(deps.trade, {
        symbol: args.instId,
        leverage: args.leverage,
        marginMode: args.marginMode ?? 'cross',
        ...(args.posSide !== undefined ? { posSide: args.posSide } : {}),
        ...(args.ccy !== undefined ? { ccy: args.ccy } : {}),
        ...(args.dryRun !== undefined ? { dryRun: args.dryRun } : {}),
      })
      return JSON.stringify(setting.dryRun
        ? {
            ...setting,
            note: 'DRY-RUN — simulated leverage change; no request was sent to OKX. The exchange maximum leverage is validated only on a real (dryRun=false) request.',
          }
        : setting)
    },
  })
}

function normalizeSetLeverageArgs(raw: unknown): SetLeverageArgs {
  const args = (raw ?? {}) as SetLeverageArgs
  const instId = typeof args.instId === 'string' ? args.instId.trim().toUpperCase() : (undefined as unknown as string)
  return { ...args, instId }
}

/* ------------------------------------------------------------------ */
/* 工具注册（duplicate-safe：同名工具已被占有时跳过 + log）                    */
/* ------------------------------------------------------------------ */

interface ToolsServiceLike {
  register(definition: { name: string }): unknown
  get(name: string): { name: string } | undefined
}

/**
 * 互斥激活的注册面：dsh-tools 对同名重复注册直接抛错（会炸 boot/preset 挂载），
 * 而互斥纪律下「同时至多一个连接器激活」只是配置约定。这里把冲突降级为
 * 「先到先得 + log」：已被占用的名字跳过。
 *
 * 占用方有两类（2026-09-08 审查 P2-3 修正文案，此前一律说成「另一 provider 互斥」）：
 * 1. host 平面能力包工具（如 @dshtrading/base/market-tools 的 <market>_get_positions
 *    等只读账户工具，boot 时先注册）——这类跳过是**预期**的，连接器版本不再生效；
 * 2. 同市场另一连接器/kit 先注册（真正的互斥冲突，需要用户检查配置）。
 */
function registerTool(ctx: Context, tool: ReturnType<typeof defineTool>, log: LogLike): void {
  const tools = ctx.tools as unknown as ToolsServiceLike
  registerToolIfAbsent(tools, tool, () => {
    log.warn(
      '[dsh-trading-crypto-connector-okx] tool %s already registered — skipped. If this name belongs to the host-plane '
      + '@dshtrading/base/market-tools read-only family (crypto_get_positions/_get_balance/_get_order) this is expected and the '
      + 'host version serves the tool; otherwise another crypto connector/toolset registered it first (mutual exclusion) — check '
      + 'dshtrading.markets.crypto.provider.',
      tool.name,
    )
  })
}

/* ------------------------------------------------------------------ */
/* 插件入口                                                                */
/* ------------------------------------------------------------------ */

/** 宿主 logger 的最小形状（ctx.logger(name) 不可用时回落 console，保证任何面可启动）。 */
interface LogLike {
  info: (...args: unknown[]) => void
  warn: (...args: unknown[]) => void
}

function logger(ctx: Context): LogLike {
  const service = (ctx as unknown as { logger?: (name: string) => LogLike }).logger
  return typeof service === 'function' ? service(name) : console
}

/** 本连接器的路由 provider slug（docs/exchange-routing.md §2.2）。 */
export const ROUTER_PROVIDER = 'okx'

/** 市场路由服务的最小消费面（api 包 MarketRouterService 同构；不定死接口）。 */
export interface MarketRouterLike {
  activeProvider(market: string): string | undefined
}

export function apply(ctx: Context, config: Config): void {
  const log = logger(ctx)

  // 互斥激活：默认 false——静默退出，不注册任何东西。
  if (!config.enabled) {
    log.info(
      '[dsh-trading-crypto-connector-okx] not activated (enabled=false) — tradingCryptoMarketData/tradingCryptoTrade and crypto_* tools stay unregistered',
    )
    return
  }

  // 市场路由裁决（2026-08-29 设置驱动重构）：router 存在且选了别人 → 静默退出。
  const router = (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingMarketRouter', false) as MarketRouterLike | undefined
  const active = router?.activeProvider('crypto')
  if (router !== undefined && active !== ROUTER_PROVIDER) {
    log.info(
      '[dsh-trading-crypto-connector-okx] market router selects %s for crypto — not activated; set dshtrading.markets.crypto.provider to okx to use this connector',
      String(active ?? '(unset)'),
    )
    return
  }

  const client = new OkxRestClient()
  const marketData = new OkxMarketDataService(ctx, {}, client)
  const trade = new OkxTradeService(ctx, {
    client,
    config,
    getCredentials: () => resolveCredentials(ctx, config),
  })

  // inject：等行情服务就绪后注册公共面工具；工具只面向服务接口，不直连 REST。
  ctx.inject(['tradingCryptoMarketData'], () => {
    // WS1b（docs/analysis-roadmap.md #2）：指标计算工具——共享工厂，K 线走本 connector
    // 行情服务（路由选中的数据源），计算走 @dshtrading/indicators。
    registerTool(ctx, createGetIndicatorsTool({ marketData, providerLabel: 'okx' }), log)
    registerTool(ctx, defineTool({
      name: 'crypto_get_ticker',
      description:
        'Get the latest public ticker (last price, bid/ask, 24h volume) for an OKX instrument via the OKX public REST API. '
        + 'instId accepts market-canonical (BTCUSDT spot, BTCUSDT-SWAP perpetual) or OKX native vocabulary. No credentials required.',
      parameters: {
        instId: {
          type: 'string',
          required: true,
          description: 'Instrument id — market-canonical (BTCUSDT / BTCUSDT-SWAP) or OKX native (BTC-USDT / BTC-USDT-SWAP)',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const ticker = await marketData.getTicker(args.instId)
        return JSON.stringify(ticker)
      },
    }), log)

    registerTool(ctx, defineTool({
      name: 'crypto_get_klines',
      description:
        'Get recent public klines (candles: open/high/low/close/volume) for an OKX instrument via the OKX public REST API. '
        + 'Intervals use the dsh-trading vocabulary (1m..1M); 1d maps to OKX 1Dutc (UTC day boundary, consistent with Binance daily bars). '
        + 'No credentials required.',
      parameters: {
        instId: {
          type: 'string',
          required: true,
          description: 'Instrument id — market-canonical (BTCUSDT / BTCUSDT-SWAP) or OKX native (BTC-USDT / BTC-USDT-SWAP)',
        },
        interval: {
          type: 'string',
          enum: [...OKX_INTERVAL_VOCABULARY],
          description: 'Kline interval (dsh-trading vocabulary; no 8h — OKX has no 8-hour bar)',
          default: '1h',
        },
        limit: {
          type: 'integer',
          description: 'Number of candles to return (1-300, OKX max 300)',
          default: 100,
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const interval = (args.interval ?? '1h') as Interval
        const limit = args.limit ?? 100
        const klines = await marketData.getKlines(args.instId, interval, limit)
        return JSON.stringify(klines)
      },
    }), log)

    registerTool(ctx, defineTool({
      name: 'crypto_funding_rate',
      description:
        'Get the current and next funding rate for an OKX perpetual swap (instId like BTCUSDT-SWAP or BTC-USDT-SWAP) via the OKX public REST API. '
        + 'No credentials required.',
      parameters: {
        instId: {
          type: 'string',
          required: true,
          description: 'OKX perpetual swap instrument id, e.g. BTCUSDT-SWAP (canonical) or BTC-USDT-SWAP (native)',
        },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const funding = await marketData.getFundingRate(args.instId)
        return JSON.stringify(funding)
      },
    }), log)
  })

  // 交易面工具（闸门与签名下单路径）。
  ctx.inject(['tradingCryptoTrade'], () => {
    registerTool(ctx, createPlaceOrderTool({ marketData, trade, config }), log)

    // 杠杆/保证金模式（P7）：与下单同门槛的实盘动作，base 审批闸门按同名模式覆盖。
    registerTool(ctx, createSetLeverageTool({ trade }), log)

    registerTool(ctx, defineTool({
      name: 'crypto_cancel_order',
      description: 'Cancel an OKX order by (instId, ordId). Cancelling an already-terminal order (filled/canceled) is reported as already-terminal, not an error.',
      parameters: {
        instId: { type: 'string', required: true, description: 'Instrument id the order belongs to — canonical (BTCUSDT) or native (BTC-USDT)' },
        ordId: { type: 'string', required: true, description: 'OKX order id (ordId from place/get order)' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        await trade.cancelOrder(args.ordId, args.instId)
        return JSON.stringify({ status: 'canceled', instId: args.instId, ordId: args.ordId, timestamp: Date.now() })
      },
    }), log)

    registerTool(ctx, defineTool({
      name: 'crypto_get_order',
      description: 'Query one OKX order by (instId, ordId): state, filled quantity, average price. Read-only.',
      parameters: {
        instId: { type: 'string', required: true, description: 'Instrument id — canonical (BTCUSDT / BTCUSDT-SWAP) or native (BTC-USDT)' },
        ordId: { type: 'string', required: true, description: 'OKX order id' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute(args) {
        const order = await trade.getOrder(args.instId, args.ordId)
        return JSON.stringify(order)
      },
    }), log)

    registerTool(ctx, defineTool({
      name: 'crypto_get_balance',
      description: 'Read the OKX account balances (available/frozen per currency) via the signed REST API. Requires the configured credential refs to resolve.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute() {
        const balances = await trade.getBalances()
        return JSON.stringify({ env: config.env, simulated: config.env === 'demo', balances })
      },
    }), log)

    registerTool(ctx, defineTool({
      name: 'crypto_get_positions',
      description:
        'Read the OKX account positions: size is converted from contracts to coins for swaps, with entry/mark price, unrealized PnL and leverage. '
        + 'Perpetual positions also carry the exchange-reported liquidation price, maintenance margin ratio, margin mode (cross/isolated) and USD notional '
        + 'when OKX returns them — these drive the pre-trade risk checklist; absent means the exchange did not report it, never a locally computed value. Read-only.',
      parameters: {},
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: value }],
      },
      async execute() {
        const positions = await trade.getPositions()
        return JSON.stringify({ env: config.env, simulated: config.env === 'demo', positions })
      },
    }), log)
  })
}

// BAR_MAP 导出转口：映射表归 rest.ts 所有，这里 re-export 保持单一事实来源。
export { BAR_MAP }
