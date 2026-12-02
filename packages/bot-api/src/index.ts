/**
 * Trading GUI shell, node half：`/dshtrading/api` 行情 HTTP 桥（web 宿主专用）。
 *
 * 浏览器半（exports["./client"]）通过同源 fetch 拉行情，本半把请求透传给
 * 对应市场的 MarketDataService（connector-binance/yahoo/tencent 提供）。
 *
 * 双宿主策略：webServer/connection 只在 web 宿主存在，这里用 ctx.inject 子插件
 * 声明依赖——web 宿主等服务就绪后注册路由；headless 宿主永不解析，子 fiber 挂起
 * （无副作用，不崩 profile），与 client-ui-settings 的「空 apply 双宿主安全」同效力。
 *
 * 双宿主挂载：GUI 宿主给官方 webServer + connection 栅栏（webServer 对 `auth: 'required'`
 * 路由先经 `webserver/authorize` 校验 Host/Origin 与 cookie 并将已准入的 Peer 作为第三参数
 * 传入 handler，避免 Cordis 4.2 下未 inject `connection.authentication` 时直调
 * `connection.admit` 抛错）；bot/headless 宿主（`@dshtrading/bot/http` 等不传 peer 的旧调用）
 * 回退 `connectionRejection`（`connection.admit` / `requestRejection`），缺能力一律 fail-closed 401/403。
 */
// cordis 的 Context 增强（ctx.inject / ctx.effect）由 @deepseek-ai/cordis-plugin-loader
// 提供。本包只经结构面用宿主服务，从不直接 import 宿主实现——旧位置（client-ui-trading）
// 是靠传递依赖偶然把这份 declare module 带进类型程序的；2026-10-01 搬包把它暴露成 6 个
// TS2339/TS2576，所以在这里**显式**引入类型（type-only，零运行期影响，零打包产物变化）。

import type { Context } from '@deepseek-ai/cordis'
import type { MarketDataService } from '@dshtrading/api'
import type { TradingEventsService } from '@dshtrading/eventbus'
import { createFileChartActivationStore, createFileCustomIndicatorStore, seedDefaultChartActivations } from '@dshtrading/indicators/plugin'
import { createFileKnowledgeCardStore } from '@dshtrading/knowledge/plugin'
import { createFileCustomStrategyStore, createFileBuiltinTombstonesStore, createFileCustomScreenerStore } from '@dshtrading/strategies/plugin'
import { createFileSelectionStore, createFileWatchlistGroupsStore, createFileWatchlistStore } from '@dshtrading/watchlist/plugin'
import { dshHomeDir } from '@dshtrading/dsh-home'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import {
  BridgeProtocolError,
  MARKET_SERVICE_KEYS,
  TradingBridge,
  createBridgeHost,
  dispatchBridgeRequest,
  errorPayload,
  type BridgeInvalidateStore,
  type MarketDataRegistryLike,
  type TradeRegistryLike,
} from './bridge.ts'
import { createGuiApprovalSeat, type GuiAgentRegistryLike, type GuiApprovalEventsLike, type GuiApprovalHost, type GuiApprovalSeat } from './gui-approval.ts'
import { createFileMultiQuoteStore, type MultiQuoteStore } from './multi-quote-store.ts'
import { attachEventStream } from './sse.ts'
import { TaskActionError } from './tasks/ledger.ts'
import { registerTasksTools } from './tasks/tools.ts'
import { TASKS_ACTION_BYTES_LIMIT, TASKS_API_SUBPATH, parseTasksEnvelope } from '@dshtrading/api'
import { TradingTasksService } from './tasks/service.ts'
import { GatewayPeerSeat, type PeerLike, type SessionCommandDispatcher, type SessionGateway } from './tasks/runner.ts'
import {
  resolveToolGatewayConfig,
  startToolGatewayServer,
  type GatewayAgentPresetsLike,
  type GatewayToolsServiceLike,
  type ResolvedToolGatewayConfig,
  type ToolGatewayHandle,
} from './tool-gateway.ts'

export * from './tool-gateway.ts'

/** webServer / connection 的最小结构面（避免对本仓未安装的宿主包产生类型依赖）。 */
interface WebServerLike {
  /** 宿主 rc.1+/0.2.3 语义：register 返回路由注销器（ctx.effect 挂接，插件停止时注销）。 */
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    auth?: 'required' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
  }): () => void
}

interface ConnectionLike {
  /** 0.2.3-alpha.3 官方连接准入：{ peer } 放行，{ rejection: 401|403|503 } 拒绝。 */
  admit?(req: IncomingMessage): { readonly peer: unknown } | { readonly rejection: 401 | 403 | 503 }
  /** 旧版及 botFence 兼容栅栏：返回拒绝状态码，undefined = 放行。 */
  requestRejection?(req: IncomingMessage): number | undefined
  /** 铸造 in-process Peer（Peer 归读取该服务的 ctx 所有）；老宿主与 botFence 没有这个面。 */
  createPeer?(options: { principal: { kind: 'owner' } }): PeerLike
}

/** 校验 WebServer 0.2.3 预准入的第三参数 Peer；未传 peer 返回 null 交由连接栅栏兜底。 */
function admittedPeerRejection(peer: unknown): 401 | 403 | undefined | null {
  if (peer === undefined) return null
  if (typeof peer !== 'object' || peer === null) return 401
  const record = peer as { principal?: { kind?: unknown }; signal?: { aborted?: unknown } }
  if (record.signal?.aborted === true) return 401
  if (record.principal?.kind !== 'owner') return 403
  return undefined
}

function connectionRejection(connection: ConnectionLike, req: IncomingMessage): number | undefined {
  if (typeof connection.admit === 'function') {
    const admission = connection.admit(req)
    return 'rejection' in admission ? admission.rejection : undefined
  }
  if (typeof connection.requestRejection === 'function') {
    return connection.requestRejection(req)
  }
  return 401
}

/** 本插件不硬依赖任何服务（headless 宿主零要求）；web 面依赖在 apply 内声明。 */
export const inject: readonly string[] = []

/** 发送 JSON 响应（禁缓存：行情是易变数据，代理层也不许中间层缓存）。 */
function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  // 客户端已经断开时不再写（审批被取消/超时后回包无意义，且写死 socket 会抛）。
  if (res.writableEnded || res.destroyed) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

/**
 * Host plugin body：注册 /dshtrading/api 路由（web/bot 宿主）并按需启动外部工具网关。
 * @param ctx - Host cordis context（bundle loader entry）。
 * @param rawConfig - Cordis 行配置（可包含网关灵活配置项或 `toolGateway` 子对象）。
 */
export function apply(ctx: Context, rawConfig?: unknown): void {
  // store 单实例解析（issue #33 收口）：能力包 ./plugin 以 Service 类 provide
  // 服务——ctx.get 取到的是 Service 实例（store 挂在 .store 属性，不是 store 本
  // 身；2026-09-01 实证 store.list is not a function 回归）→ 解包 .store 复用同
  // 一 file store 实例；服务缺席（老部署）→ 回退自建实例（旧行为）。
  const serviceGet = (key: string): unknown =>
    (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.(key, false)
  const customIndicatorsService = serviceGet('tradingCustomIndicators') as
    | { store?: import('@dshtrading/indicators').CustomIndicatorStore }
    | undefined
  const customIndicatorsStore = customIndicatorsService?.store
    ?? createFileCustomIndicatorStore(path.join(dshHomeDir(), 'indicators', 'custom.json'))
  // issue #63：图表激活名册 store 单实例（Service 解包同上；服务缺席 → 回退自建）。
  const chartActivationsService = serviceGet('tradingChartActivations') as
    | { store?: import('@dshtrading/indicators').ChartActivationStore }
    | undefined
  const chartActivationsStore = chartActivationsService?.store
    ?? createFileChartActivationStore(path.join(dshHomeDir(), 'indicators', 'chart.json'))
  // 服务缺席（老部署）= 上面这一支兜底自建：默认勾选的预置指标（definition.defaultActive）
  // 在这里补种一次——正常部署由 @dshtrading/indicators/plugin 的 apply() 补种，账本
  // （$DSH_HOME/indicators/chart-seed.json）保证同一个 id 只种一次。异步、失败只记日志：
  // 补种失败不该让桥起不来。
  if (chartActivationsService?.store === undefined) {
    void seedDefaultChartActivations(chartActivationsStore).catch((err: unknown) => {
      console.error('[dsh-trading/bot-api] failed to seed default chart indicators:', err)
    })
  }
  const knowledgeService = serviceGet('tradingKnowledgeCards') as
    | { store?: import('@dshtrading/knowledge').KnowledgeCardStore }
    | undefined
  const knowledgeStore = knowledgeService?.store
    ?? createFileKnowledgeCardStore(path.join(dshHomeDir(), 'knowledge', 'cards.json'))

  // 统一资产台账（issue #65）：@dshtrading/holdings/plugin 提供 tradingHoldings
  // 服务（HoldingsService 实例，.store = file store 单实例、.fx = 含文件缓存的
  // FX 服务）——.store/.fx 双双解包注入（knowledge 同款先例）。服务缺席（老
  // 部署）→ 两项皆 undefined：createBridgeHost 回退同包内存 store 与纯内存
  // 缓存 FX（刻意不自建 file store/文件缓存：$DSH_HOME/holdings/ 两个文件格式
  // 归 holdings 包所有，双写者互踩）。
  const holdingsService = serviceGet('tradingHoldings') as
    | {
        store?: import('./bridge.ts').HoldingsStoreLike
        fx?: { getRates(base: string): Promise<import('./bridge.ts').FxRatesSnapshot> }
      }
    | undefined
  const holdingsStore = holdingsService?.store
  const fetchFxRates: import('./bridge.ts').FxRatesFetcher | undefined =
    holdingsService?.fx !== undefined
      ? (base: string) => (holdingsService.fx as NonNullable<typeof holdingsService.fx>).getRates(base)
      : undefined

  // issue #33 收口（策略侧补齐）：@dshtrading/strategies/plugin provide
  // tradingStrategies 服务（Service 实例，.store = file store 单实例、.tombstones =
  // 内置墓碑表、.screenerStore = 自定义选股器）——桥与 strategy_*/screener_* 工具
  // 共享同一缓存；服务缺席（老部署）→ 回退自建同路径 file store（旧行为）。
  const strategiesService = serviceGet('tradingStrategies') as
    | {
        store?: import('@dshtrading/strategies').CustomStrategyStore
        tombstones?: import('@dshtrading/strategies').BuiltinTombstonesStore
        screenerStore?: import('@dshtrading/strategies').CustomScreenerStore
      }
    | undefined
  const strategyStore = strategiesService?.store
    ?? createFileCustomStrategyStore(path.join(dshHomeDir(), 'strategies', 'custom.json'))
  const strategyTombstones = strategiesService?.tombstones
    ?? createFileBuiltinTombstonesStore(path.join(dshHomeDir(), 'strategies', 'builtin-tombstones.json'))
  const screenerStore = strategiesService?.screenerStore
    ?? createFileCustomScreenerStore(path.join(dshHomeDir(), 'strategies', 'custom-screeners.json'))

  // 自选/选中 store 单实例（2026-09-08 审查 H1）：@dshtrading/watchlist/plugin
  // provide tradingWatchlist 服务（.store/.selection = 同一 file store 实例）——
  // 此前桥自建第二个实例，两侧各持整表缓存、各自整表回写，agent 工具写会覆盖
  // GUI 写入的行与分组归属。服务缺席（老部署）→ 回退自建同路径 file store。
  const watchlistService = serviceGet('tradingWatchlist') as
    | {
        store?: import('@dshtrading/watchlist').WatchlistStore
        selection?: import('@dshtrading/watchlist').SelectionStore
        groups?: import('@dshtrading/watchlist').WatchlistGroupsStore
      }
    | undefined
  const watchlistStore = watchlistService?.store
    ?? createFileWatchlistStore(path.join(dshHomeDir(), 'watchlists.json'))
  const selectionStore = watchlistService?.selection
    ?? createFileSelectionStore(path.join(dshHomeDir(), 'selection.json'))
  // 自定义分组注册表（issue #82）：成员关系存在 watchlists.json 行的 groups 字段，
  // 这里只挂注册表（名称等元数据）；删分组时桥先 stripGroup 再删注册表行。
  // issue #86 / G5：agent 工具面已暴露分组，注册表必须与工具侧共用同一实例
  // （服务缺席的老部署才回退自建，双 store 会互相覆盖整表缓存）。
  const groupsStore = watchlistService?.groups
    ?? createFileWatchlistGroupsStore(path.join(dshHomeDir(), 'watchlist-groups.json'))
  const multiQuoteService = serviceGet('tradingMultiQuote') as
    | { store?: MultiQuoteStore }
    | undefined
  const multiQuoteStore = multiQuoteService?.store
    ?? createFileMultiQuoteStore(path.join(dshHomeDir(), 'multi-quote.json'))

  // tradingEvents 失效信号源（issue #30）：base patch 行挂载 eventbus 时可用；
  // 缺席（老部署）→ 发布点静默降级为现状（一次性 fetch 客户端行为不变）。
  const eventsOf = (): TradingEventsService | undefined =>
    (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.('tradingEvents', false) as TradingEventsService | undefined

  // issue #33 收口：indicator_author / knowledge_ingest / knowledge_search 的注册
  // 已迁移至 @dshtrading/indicators/plugin 与 @dshtrading/knowledge/plugin
  // （base patch 行，host 平面），emit 接线随迁；本插件不再重复注册。

  let bridgeMounted = false
  // 双宿主挂载：GUI 宿主给官方 webServer + connection 栅栏，bot 宿主
  // （@dshtrading/bot/http）给自带 botHttp + botFence。两对名字刻意不同——官方
  // dsh-api-gateway 会 inject webServer 并要求 registerUpgrade（完整宿主传输契约），
  // bot 面只实现自己那半，冒充就会被官方行按完整契约要求。
  const mountOn = (webCtx: Context, webServer: WebServerLike, connection: ConnectionLike): void => {
    if (bridgeMounted) return
    bridgeMounted = true
    // 宿主服务惰性解析（激活时序不保证）：web 注入面优先，回退插件 ctx（tasks 同款）。
    const resolveHostService = (name: string): unknown =>
      (webCtx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.(name, false)
      ?? (ctx as unknown as { get?: (key: string, strict?: boolean) => unknown }).get?.(name, false)
    // GUI 实盘动作的逐动作审批座位（2026-10-12）：真实实现是宿主 ctx.approval
    // （@deepseek-ai/dsh-user-approval 的 ApprovalService）+ agents 注册表按会话解析
    // agent。apply 期不解析（服务可能尚未激活），每次动作惰性取。
    //
    // 事件面（2026-10-12 修复）：rc.2 的 `ApprovalService.request` 硬前置是会话日志
    // 处于打开的一轮（审计对必须 turn-enclosed），空闲会话直接抛错；而开轮的权力只在
    // dsh-agent-loop 手里。座位因此自己声明控制消息 source、经 `agent.send` 唤醒 loop，
    // 只认它打开的那一轮——这需要宿主事件面（agent/pre-step、session/event、
    // agent/status）。作用域上普通 ctx.on 收全部 agent 事件，过滤由座位自己做。
    // 能力探测（与上面 res.on/off 同款）：单测的 ctx 替身只实现 get/inject/effect，
    // 真实 cordis Context 恒有 on。事件面缺席 = 开不出官方轮次 → 座位对实盘 fail-closed
    // （老部署同款降级），构造期绝不在这里抛。
    const eventSeam = ctx as unknown as { on?: (event: string, listener: (...args: never[]) => unknown) => () => void }
    const guiApprovalEvents: GuiApprovalEventsLike | undefined = typeof eventSeam.on === 'function'
      ? {
          onPreStep: listener => ctx.on('agent/pre-step', listener),
          onSessionEvent: listener => ctx.on('session/event', listener),
          onAgentStatus: listener => ctx.on('agent/status', listener),
        }
      : undefined
    const guiApprovalHost: GuiApprovalHost = {
      approval: () => resolveHostService('approval') as import('./gui-approval.ts').ApprovalServiceLike | undefined,
      agent: sessionId => (resolveHostService('agents') as GuiAgentRegistryLike | undefined)?.get(sessionId),
      ...(guiApprovalEvents === undefined ? {} : { events: guiApprovalEvents }),
    }
    const guiApproval: GuiApprovalSeat = createGuiApprovalSeat(guiApprovalHost)
    ctx.effect(() => () => { guiApproval.dispose() }, 'dsh-trading-client-ui-trading: GUI live-action approval listeners')
    // registry-first（2026-08-30 注册表模式）：每请求经注册表按路由当前值解析——
    // settings 切换交易所 GUI 即刻生效（热切换）；注册表缺席回退旧市场键直读。
    const host = createBridgeHost({
      registry: webCtx.get('tradingMarketDataRegistry', false) as MarketDataRegistryLike | undefined,
      tradeRegistry: webCtx.get('tradingTradeRegistry', false) as TradeRegistryLike | undefined,
      router: webCtx.get('tradingMarketRouter', false) as { activeProvider(m: string): string | undefined } | undefined,
      legacy: market => webCtx.get(MARKET_SERVICE_KEYS[market]) as MarketDataService | undefined,
      customIndicatorsStore,
      chartActivationsStore,
      knowledgeStore,
      strategyStore,
      tombstonesStore: strategyTombstones,
      screenerStore,
      watchlistStore,
      groupsStore,
      selectionStore,
      multiQuoteStore,
      holdingsStore,
      fetchFxRates,
      // 新闻注册表（issue #37）：各 Kit 向 host 面注册表注册 aggregateNews 纯函数。
      newsRegistry: webCtx.get('tradingNewsRegistry', false) as import('./bridge.ts').TradingNewsRegistryLike | undefined,
      newsKey: () => {
        const router = webCtx.get('tradingMarketRouter', false) as { newsKey?: () => string | undefined } | undefined
        return router?.newsKey?.()
      },
      // 启用新闻源（issue #96 源配置化）：从 router settings 惰性读取，随设置即时生效。
      newsSources: (market: string) => {
        const router = webCtx.get('tradingMarketRouter', false) as { newsSources?: (market: string) => readonly string[] | undefined } | undefined
        return router?.newsSources?.(market)
      },
      // 跨市场快讯（金十接入）：host 面 tradingFlashFeed 服务（连接器未装即缺席）。
      flashFeed: webCtx.get('tradingFlashFeed', false) as import('./bridge.ts').FlashFeedLike | undefined,
      // 宏观/利率（金十接入，2026-09-15）：host 面 tradingMacroFeed 服务（连接器未装即缺席）。
      macroFeed: webCtx.get('tradingMacroFeed', false) as import('./bridge.ts').MacroFeedLike | undefined,
      // 预测市场（Polymarket 接入，2026-10-11）：host 面 tradingPredictionFeed 服务（连接器未装即缺席）。
      predictionFeed: webCtx.get('tradingPredictionFeed', false) as import('./bridge.ts').PredictionFeedLike | undefined,
      // GUI 实盘动作逐动作审批（2026-10-12）：缺席 = 无审批面 → 实盘 fail-closed。
      guiApproval,
    })
    const bridge = new TradingBridge(host)

    // 右缘竖栏「定时任务」Host 面：文件账本 + cron 调度 + 会话 runner（web 宿主
    // 专属；目录锁被另一个活宿主持有时降级为 503——特性不挂、宿主照跑）。宿主
    // 服务（typertGateway/commands/workspaceRegistry）全部惰性解析：激活时序
    // 不保证，调度/执行时才取（与 uiWorkspace 惰性纪律同款）。
    // 宿主 gateway 的 peer 契约（2026-10-22 实测）：每次 invoke/stream 都要带一个活的
    // in-process owner Peer（prepareInvocation 首行 assertPeerLive(request.peer)），
    // 官方铸造入口是 connection.createPeer。座位惰性铸造并缓存一次，Peer 被宿主释放
    // 后重建，插件 teardown 时释放；老宿主 / bot 宿主没有这个面 → 恒无 peer，请求
    // 形状与修改前逐字段一致。
    const taskPeers = new GatewayPeerSeat(() => connection)
    ctx.effect(() => () => { taskPeers.dispose() }, 'dsh-trading-client-ui-trading: tasks gateway peer')
    let tasksService: TradingTasksService | undefined
    try {
      tasksService = new TradingTasksService({
        ledgerPath: process.env.DSH_TRADING_TASKS_LEDGER ?? path.join(dshHomeDir(), 'trading-tasks', 'ledger-v1.json'),
        gateway: () => resolveHostService('typertGateway') as SessionGateway | undefined,
        commands: () => resolveHostService('commands') as SessionCommandDispatcher | undefined,
        agents: () => resolveHostService('agents') as import('./tasks/runner.ts').AgentRegistryLike | undefined,
        workspaces: () => resolveHostService('workspaceRegistry') as import('./tasks/service.ts').WorkspaceDirectoryLike | undefined,
        peer: () => taskPeers.current(),
        onEvent: () => eventsOf()?.emit('tasks'),
      })
    } catch (error) {
      console.error('[dsh-trading/tasks] task ledger unavailable (locked by another live host?):', error)
    }
    const tasks = tasksService
    if (tasks !== undefined) {
      // agent 工具面与 HTTP 面同源：服务存在 = 工具存在（headless 宿主两者皆无）。
      registerTasksTools(ctx, tasks)
      ctx.effect(() => {
        tasks.start()
        return () => { tasks.dispose() }
      }, 'dsh-trading-client-ui-trading: scheduled-tasks service')
    }
    const route = {
      kind: 'prefix' as const,
      path: '/dshtrading/api',
      auth: 'required' as const,
      handler: async (req: IncomingMessage, res: ServerResponse, peer?: unknown) => {
        // 0.2.3 WebServer `auth: 'required'` 已先走 webserver/authorize 并注入第三参数 peer；
        // botHttp/botFence 与旧调用未传 peer 时回退 connectionRejection，能力缺失一律 fail-closed 401/403/503。
        const peerDecision = admittedPeerRejection(peer)
        const rejection = peerDecision !== null ? peerDecision : connectionRejection(connection, req)
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : rejection === 503 ? 'authentication unavailable' : 'forbidden')
          return
        }
        try {
          const url = new URL(req.url ?? '/', 'http://dsh.local')
          // 路由是前缀挂载：剥掉挂载点后按子路径分发。
          const mount = '/dshtrading/api'
          const raw = url.pathname
          const sub = raw === mount || raw.startsWith(`${mount}/`) ? raw.slice(mount.length) || '/' : raw
          // SSE 失效信号通道（issue #30 / P1）：同一认证栅栏之后的唯一流式端点；
          // tradingEvents 缺席 → 503，客户端 EventSource 失败降级为一次性 fetch（不劣于现状）。
          if (req.method === 'GET' && sub === '/events') {
            const events = eventsOf()
            if (events === undefined) {
              sendJson(res, 503, { ok: false, code: 'TRADING_EVENTS_UNAVAILABLE', message: 'tradingEvents service is not mounted' })
              return
            }
            attachEventStream(res, events)
            return
          }
          // PUT/POST（issue #32 自选/选中写入面）：读 JSON body（1MB 封顶）后进桥。
          let body: unknown
          if (req.method === 'PUT' || req.method === 'POST') {
            body = await readJsonBody(req)
          }
          // 定时任务子面（右侧栏）：独立账本与调度，行情桥不感知。
          if (sub === TASKS_API_SUBPATH || sub.startsWith(TASKS_API_SUBPATH + '/')) {
            await handleTasksRoute(tasks, req, res, sub, body)
            return
          }
          // GUI 实盘动作的连接语义（2026-10-12）：客户端断连/超时 → AbortSignal
          // 取消审批，并且不再继续报单（审批座位在裁决后二次检查信号）。
          // 能力探测：宿主面最小结构面（单测的 res 替身只实现 writeHead/end，
          // 真实 ServerResponse 恒有 on/off）。
          const disconnect = new AbortController()
          const hasSocketEvents = typeof res.on === 'function' && typeof res.off === 'function'
          const onClientGone = (): void => {
            if (!res.writableEnded) disconnect.abort()
          }
          if (hasSocketEvents) res.on('close', onClientGone)
          let status: number
          let payload: unknown
          let invalidates: readonly BridgeInvalidateStore[] = []
          try {
            const result = await dispatchBridgeRequest(bridge, req.method ?? 'GET', sub, url.searchParams, body, disconnect.signal)
            status = result.status
            payload = result.payload
            // 读路由（GET）不带 invalidates：读面不失效任何 store。
            if ('invalidates' in result) invalidates = result.invalidates
          } finally {
            if (hasSocketEvents) res.off('close', onClientGone)
          }
          // 发布点接线（issue #30/#31/#32）：写成功 → 该路由声明的 store 失效信号。
          // 失效规则的单一真值是桥的写路由表（BRIDGE_WRITE_ROUTES，第 2 项）：本处不再
          // 持有第二份 (method, path) 知识，新增写端点漏声明失效即编译/守卫失败。
          if (status === 200 && (payload as { ok?: unknown } | undefined)?.ok === true) {
            if (invalidates.length > 0) {
              const events = eventsOf()
              for (const store of invalidates) events?.emit(store)
            }
          }
          sendJson(res, status, payload)
        } catch (error) {
          if (error instanceof BridgeProtocolError) {
            // error.code 可携带细分语义（如 TRADING_NO_TRADE_SERVICE，2026-09-04）；缺省回退协议错误。
            const code = (error as { code?: string }).code ?? 'TRADING_PROTOCOL'
            sendJson(res, error.status, { ok: false, code, message: error.message })
            return
          }
          sendJson(res, 200, { ok: false, ...errorPayload(error) })
        }
      },
    }
    ctx.effect(() => webServer.register(route), 'dsh-trading-client-ui-trading: /dshtrading/api route')
  }
  ctx.inject(['webServer', 'connection'], (c) => {
    const webServer = c.get('webServer') as unknown as WebServerLike | undefined
    const connection = c.get('connection') as unknown as ConnectionLike | undefined
    if (webServer !== undefined && connection !== undefined) mountOn(c, webServer, connection)
  })
  ctx.inject(['botHttp', 'botFence'], (c) => {
    const botHttp = c.get('botHttp') as unknown as WebServerLike | undefined
    const botFence = c.get('botFence') as unknown as ConnectionLike | undefined
    if (botHttp !== undefined && botFence !== undefined) mountOn(c, botHttp, botFence)
  })

  // 外部工具网关挂载在顶层 apply（独立于 webServer/botHttp），使 GUI、bot 与 headless
  // （trading-dev / trading-all）三类宿主均可通过一致配置对外提供安全可控的工具面。
  if (process.env.VITEST === undefined && process.env.NODE_ENV !== 'test') {
    const home = dshHomeDir()
    let gatewayConfig: ResolvedToolGatewayConfig | undefined
    try {
      gatewayConfig = resolveToolGatewayConfig({ dshHome: home, rowConfig: rawConfig })
    } catch (error) {
      console.error('[dsh-trading/tool-gateway] invalid configuration (gateway disabled fail-closed):', error)
    }
    if (gatewayConfig !== undefined && gatewayConfig.enabled) {
      let gatewayDisposed = false
      let gatewayHandle: ToolGatewayHandle | undefined
      let activeToolsCtx: Context | undefined
      const resolveGatewayService = (key: string): unknown =>
        (activeToolsCtx as unknown as { get?: (k: string, strict?: boolean) => unknown } | undefined)?.get?.(key, false)
        ?? serviceGet(key)

      // Cordis 严格要求访问 `c.tools` 的上下文自身声明 `inject: ['tools']`；
      // 单开非阻塞子 inject 既能给 `ToolExecutionPipeline` 提供合法 `toolsCtx`，又不在无 `tools` 宿主上卡死。
      ctx.inject(['tools'], (toolsCtx) => {
        activeToolsCtx = toolsCtx
        toolsCtx.effect(() => () => {
          if (activeToolsCtx === toolsCtx) activeToolsCtx = undefined
        }, 'dsh-trading-bot-api: tool gateway tools context')
      })
      ctx.effect(() => () => {
        gatewayDisposed = true
        if (gatewayHandle !== undefined) {
          void gatewayHandle.dispose().catch((error: unknown) => {
            console.error('[dsh-trading/tool-gateway] failed to dispose external tool gateway:', error)
          })
        }
      }, 'dsh-trading-bot-api: external tool gateway')
      void startToolGatewayServer({
        ctx: () => activeToolsCtx,
        tools: () => resolveGatewayService('tools') as GatewayToolsServiceLike | undefined,
        agentPresets: () => resolveGatewayService('agentPresets') as GatewayAgentPresetsLike | undefined,
        config: gatewayConfig,
        dshHome: home,
      }).then((handle) => {
        if (gatewayDisposed) {
          void handle.dispose().catch((error: unknown) => {
            console.error('[dsh-trading/tool-gateway] failed to dispose late external tool gateway:', error)
          })
          return
        }
        gatewayHandle = handle
      }).catch((error: unknown) => {
        console.error('[dsh-trading/tool-gateway] failed to start external tool gateway:', error)
      })
    }
  }
}

/**
 * 定时任务子面分发：GET /tasks（revision 快照）、GET /tasks/meta（确认门基准
 * + 工作区/预设名册）、POST /tasks/action（幂等动作信封，64KiB 封顶）。
 * 账本缺席（锁被夺/未挂）→ 503 降级，不影响行情桥。
 */
async function handleTasksRoute(
  service: TradingTasksService | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  sub: string,
  body: unknown,
): Promise<void> {
  if (service === undefined) {
    sendJson(res, 503, { ok: false, code: 'TASKS_UNAVAILABLE', message: 'task ledger is unavailable (locked by another live host?)' })
    return
  }
  if (req.method === 'GET' && sub === TASKS_API_SUBPATH) {
    sendJson(res, 200, service.snapshot())
    return
  }
  if (req.method === 'GET' && sub === TASKS_API_SUBPATH + '/meta') {
    sendJson(res, 200, await service.meta())
    return
  }
  if (req.method === 'POST' && sub === TASKS_API_SUBPATH + '/action') {
    if (Buffer.byteLength(JSON.stringify(body ?? {}), 'utf8') > TASKS_ACTION_BYTES_LIMIT) {
      sendJson(res, 413, { ok: false, code: 'TASKS_ACTION_TOO_LARGE', message: 'action payload exceeds 64KiB' })
      return
    }
    const envelope = parseTasksEnvelope(body)
    if (envelope === undefined) {
      sendJson(res, 400, { ok: false, code: 'TASKS_ACTION_INVALID', message: 'invalid action envelope' })
      return
    }
    try {
      sendJson(res, 200, service.apply(envelope))
    } catch (error) {
      if (error instanceof TaskActionError) {
        sendJson(res, error.status, { ok: false, code: error.code, message: error.message })
        return
      }
      throw error
    }
    return
  }
  sendJson(res, 404, { ok: false, code: 'TASKS_ROUTE_NOT_FOUND', message: 'unknown tasks route: ' + sub })
}

/** JSON body 读取（PUT/POST 用；1MB 封顶，非法 JSON → 400 协议错误）。 */
async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    total += (chunk as Buffer).length
    if (total > 1024 * 1024) {
      throw new BridgeProtocolError(413, 'request body too large (1MB cap)')
    }
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new BridgeProtocolError(400, 'request body must be valid JSON')
  }
}

