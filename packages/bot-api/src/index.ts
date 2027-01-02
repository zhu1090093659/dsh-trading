/**
 * Trading GUI shell, node half：`/dshtrading/api` 行情 HTTP 桥 + 定时任务 + 外部工具网关。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { MarketDataService } from '@dshtrading/api'
import { TASKS_ACTION_BYTES_LIMIT, TASKS_API_SUBPATH, parseTasksEnvelope } from '@dshtrading/api'
import { dshHomeDir } from '@dshtrading/dsh-home'
import type { TradingEventsService } from '@dshtrading/eventbus'
import { createFileChartActivationStore, createFileCustomIndicatorStore, seedDefaultChartActivations } from '@dshtrading/indicators/plugin'
import { createFileKnowledgeCardStore } from '@dshtrading/knowledge/plugin'
import { createFileBuiltinTombstonesStore, createFileChartSignalStore, createFileCustomScreenerStore, createFileCustomStrategyStore } from '@dshtrading/strategies/plugin'
import { createFileSelectionStore, createFileWatchlistGroupsStore, createFileWatchlistStore } from '@dshtrading/watchlist/plugin'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import {
  BridgeProtocolError, MARKET_SERVICE_KEYS, TradingBridge, createBridgeHost, dispatchBridgeRequest, errorPayload,
  type BridgeInvalidateStore, type MarketDataRegistryLike, type TradeRegistryLike,
} from './bridge.ts'
import { createGuiApprovalSeat, type GuiAgentRegistryLike, type GuiApprovalEventsLike, type GuiApprovalSeat } from './gui-approval.ts'
import { createFileMultiQuoteStore, type MultiQuoteStore } from './multi-quote-store.ts'
import { attachEventStream } from './sse.ts'
import { TaskActionError } from './tasks/ledger.ts'
import { GatewayPeerSeat, type PeerLike, type SessionCommandDispatcher, type SessionGateway } from './tasks/runner.ts'
import { TradingTasksService } from './tasks/service.ts'
import { registerTasksTools } from './tasks/tools.ts'
import {
  resolveToolGatewayConfig, startToolGatewayServer,
  type GatewayAgentPresetsLike, type GatewayToolsServiceLike, type ResolvedToolGatewayConfig, type ToolGatewayHandle,
} from './tool-gateway.ts'

export * from './tool-gateway.ts'

interface WebServerLike {
  register(route: { kind: 'exact' | 'prefix'; path: string; auth?: 'required' | 'anonymous' | 'deny'; handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void> }): () => void
}
interface ConnectionLike {
  admit?(req: IncomingMessage): { readonly peer: unknown } | { readonly rejection: 401 | 403 | 503 }
  requestRejection?(req: IncomingMessage): number | undefined
  createPeer?(options: { principal: { kind: 'owner' } }): PeerLike
}

export const inject: readonly string[] = []

function admittedPeerRejection(peer: unknown): 401 | 403 | undefined | null {
  if (peer === undefined) return null
  if (typeof peer !== 'object' || peer === null) return 401
  const rec = peer as { principal?: { kind?: unknown }; signal?: { aborted?: unknown } }
  if (rec.signal?.aborted === true) return 401
  return rec.principal?.kind !== 'owner' ? 403 : undefined
}

function connectionRejection(connection: ConnectionLike, req: IncomingMessage): number | undefined {
  if (typeof connection.admit === 'function') {
    const admission = connection.admit(req)
    return 'rejection' in admission ? admission.rejection : undefined
  }
  return typeof connection.requestRejection === 'function' ? connection.requestRejection(req) : 401
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

const getCtx = (c: Context | undefined, key: string): unknown =>
  (c as unknown as { get?: (k: string, strict?: boolean) => unknown } | undefined)?.get?.(key, false)

export function apply(ctx: Context, rawConfig?: unknown): void {
  const serviceGet = <T = unknown>(key: string): T | undefined => getCtx(ctx, key) as T | undefined
  const homePath = (...parts: string[]) => path.join(dshHomeDir(), ...parts)

  const customIndicatorsStore = serviceGet<{ store?: import('@dshtrading/indicators').CustomIndicatorStore }>('tradingCustomIndicators')?.store
    ?? createFileCustomIndicatorStore(homePath('indicators', 'custom.json'))
  const chartSvc = serviceGet<{ store?: import('@dshtrading/indicators').ChartActivationStore }>('tradingChartActivations')
  const chartActivationsStore = chartSvc?.store ?? createFileChartActivationStore(homePath('indicators', 'chart.json'))
  if (chartSvc?.store === undefined) {
    const seedPromise = seedDefaultChartActivations(chartActivationsStore).catch((err: unknown) => {
      console.error('[dsh-trading/bot-api] failed to seed default chart indicators:', err)
    })
    ctx.effect(() => () => seedPromise, 'dsh-trading-bot-api: default chart indicator seeding')
  }
  const knowledgeStore = serviceGet<{ store?: import('@dshtrading/knowledge').KnowledgeCardStore }>('tradingKnowledgeCards')?.store
    ?? createFileKnowledgeCardStore(homePath('knowledge', 'cards.json'))

  const holdingsSvc = serviceGet<{ store?: import('./bridge.ts').HoldingsStoreLike; fx?: { getRates(base: string): Promise<import('./bridge.ts').FxRatesSnapshot> } }>('tradingHoldings')
  const holdingsStore = holdingsSvc?.store
  const fetchFxRates: import('./bridge.ts').FxRatesFetcher | undefined = holdingsSvc?.fx ? (base: string) => holdingsSvc.fx!.getRates(base) : undefined

  const strategiesSvc = serviceGet<{ store?: import('@dshtrading/strategies').CustomStrategyStore; tombstones?: import('@dshtrading/strategies').BuiltinTombstonesStore; screenerStore?: import('@dshtrading/strategies').CustomScreenerStore; chartSignals?: import('@dshtrading/strategies').ChartSignalStore }>('tradingStrategies')
  const strategyStore = strategiesSvc?.store ?? createFileCustomStrategyStore(homePath('strategies', 'custom.json'))
  const strategyTombstones = strategiesSvc?.tombstones ?? createFileBuiltinTombstonesStore(homePath('strategies', 'builtin-tombstones.json'))
  const screenerStore = strategiesSvc?.screenerStore ?? createFileCustomScreenerStore(homePath('strategies', 'custom-screeners.json'))
  const chartSignalsStore = strategiesSvc?.chartSignals ?? createFileChartSignalStore(homePath('strategies', 'chart-signals.json'))

  const watchlistSvc = serviceGet<{ store?: import('@dshtrading/watchlist').WatchlistStore; selection?: import('@dshtrading/watchlist').SelectionStore; groups?: import('@dshtrading/watchlist').WatchlistGroupsStore }>('tradingWatchlist')
  const watchlistStore = watchlistSvc?.store ?? createFileWatchlistStore(homePath('watchlists.json'))
  const selectionStore = watchlistSvc?.selection ?? createFileSelectionStore(homePath('selection.json'))
  const groupsStore = watchlistSvc?.groups ?? createFileWatchlistGroupsStore(homePath('watchlist-groups.json'))
  const multiQuoteStore = serviceGet<{ store?: MultiQuoteStore }>('tradingMultiQuote')?.store ?? createFileMultiQuoteStore(homePath('multi-quote.json'))
  const eventsOf = () => serviceGet<TradingEventsService>('tradingEvents')

  let bridgeMounted = false
  const mountOn = (webCtx: Context, webServer: WebServerLike, connection: ConnectionLike): void => {
    if (bridgeMounted) return
    bridgeMounted = true
    const resolveHost = <T = unknown>(name: string): T | undefined => (getCtx(webCtx, name) ?? getCtx(ctx, name)) as T | undefined

    const eventSeam = ctx as unknown as { on?: (event: string, listener: (...args: never[]) => unknown) => () => void }
    const guiApprovalEvents: GuiApprovalEventsLike | undefined = typeof eventSeam.on === 'function'
      ? { onPreStep: l => ctx.on('agent/pre-step', l), onSessionEvent: l => ctx.on('session/event', l), onAgentStatus: l => ctx.on('agent/status', l) }
      : undefined
    const guiApproval: GuiApprovalSeat = createGuiApprovalSeat({
      approval: () => resolveHost<import('./gui-approval.ts').ApprovalServiceLike>('approval'),
      agent: sessionId => resolveHost<GuiAgentRegistryLike>('agents')?.get(sessionId),
      ...(guiApprovalEvents === undefined ? {} : { events: guiApprovalEvents }),
    })
    ctx.effect(() => () => { guiApproval.dispose() }, 'dsh-trading-client-ui-trading: GUI live-action approval listeners')

    const bridge = new TradingBridge(createBridgeHost({
      registry: webCtx.get('tradingMarketDataRegistry', false) as MarketDataRegistryLike | undefined,
      tradeRegistry: webCtx.get('tradingTradeRegistry', false) as TradeRegistryLike | undefined,
      router: webCtx.get('tradingMarketRouter', false) as { activeProvider(m: string): string | undefined } | undefined,
      legacy: market => webCtx.get(MARKET_SERVICE_KEYS[market]) as MarketDataService | undefined,
      customIndicatorsStore, chartActivationsStore, knowledgeStore, strategyStore, tombstonesStore: strategyTombstones,
      screenerStore, chartSignalsStore, watchlistStore, groupsStore, selectionStore, multiQuoteStore, holdingsStore, fetchFxRates,
      newsRegistry: webCtx.get('tradingNewsRegistry', false) as import('./bridge.ts').TradingNewsRegistryLike | undefined,
      newsKey: () => (webCtx.get('tradingMarketRouter', false) as { newsKey?: () => string | undefined } | undefined)?.newsKey?.(),
      newsSources: market => (webCtx.get('tradingMarketRouter', false) as { newsSources?: (m: string) => readonly string[] | undefined } | undefined)?.newsSources?.(market),
      flashFeed: webCtx.get('tradingFlashFeed', false) as import('./bridge.ts').FlashFeedLike | undefined,
      macroFeed: webCtx.get('tradingMacroFeed', false) as import('./bridge.ts').MacroFeedLike | undefined,
      predictionFeed: webCtx.get('tradingPredictionFeed', false) as import('./bridge.ts').PredictionFeedLike | undefined,
      guiApproval,
    }))

    const taskPeers = new GatewayPeerSeat(() => connection)
    ctx.effect(() => () => { taskPeers.dispose() }, 'dsh-trading-client-ui-trading: tasks gateway peer')
    let tasks: TradingTasksService | undefined
    try {
      tasks = new TradingTasksService({
        ledgerPath: process.env.DSH_TRADING_TASKS_LEDGER ?? homePath('trading-tasks', 'ledger-v1.json'),
        gateway: () => resolveHost<SessionGateway>('typertGateway'),
        commands: () => resolveHost<SessionCommandDispatcher>('commands'),
        agents: () => resolveHost<import('./tasks/runner.ts').AgentRegistryLike>('agents'),
        workspaces: () => resolveHost<import('./tasks/service.ts').WorkspaceDirectoryLike>('workspaceRegistry'),
        peer: () => taskPeers.current(),
        onEvent: () => eventsOf()?.emit('tasks'),
      })
    } catch (error) {
      console.error('[dsh-trading/tasks] task ledger unavailable (locked by another live host?):', error)
    }
    if (tasks !== undefined) {
      registerTasksTools(ctx, tasks)
      ctx.effect(() => { tasks.start(); return () => { tasks.dispose() } }, 'dsh-trading-client-ui-trading: scheduled-tasks service')
    }

    const mount = '/dshtrading/api'
    const route = {
      kind: 'prefix' as const, path: mount, auth: 'required' as const,
      handler: async (req: IncomingMessage, res: ServerResponse, peer?: unknown) => {
        const peerDecision = admittedPeerRejection(peer)
        const rejection = peerDecision !== null ? peerDecision : connectionRejection(connection, req)
        if (rejection !== undefined) {
          res.writeHead(rejection)
          res.end(rejection === 401 ? 'unauthorized' : rejection === 503 ? 'authentication unavailable' : 'forbidden')
          return
        }
        try {
          const url = new URL(req.url ?? '/', 'http://dsh.local')
          const raw = url.pathname
          const sub = raw === mount || raw.startsWith(`${mount}/`) ? raw.slice(mount.length) || '/' : raw
          if (req.method === 'GET' && sub === '/events') {
            const events = eventsOf()
            if (events === undefined) { sendJson(res, 503, { ok: false, code: 'TRADING_EVENTS_UNAVAILABLE', message: 'tradingEvents service is not mounted' }); return }
            attachEventStream(res, events)
            return
          }
          const body = req.method === 'PUT' || req.method === 'POST' ? await readJsonBody(req) : undefined
          if (sub === TASKS_API_SUBPATH || sub.startsWith(TASKS_API_SUBPATH + '/')) {
            await handleTasksRoute(tasks, req, res, sub, body)
            return
          }
          const disconnect = new AbortController()
          const hasSocketEvents = typeof res.on === 'function' && typeof res.off === 'function'
          const onClientGone = (): void => { if (!res.writableEnded) disconnect.abort() }
          if (hasSocketEvents) res.on('close', onClientGone)
          let result: Awaited<ReturnType<typeof dispatchBridgeRequest>>
          try { result = await dispatchBridgeRequest(bridge, req.method ?? 'GET', sub, url.searchParams, body, disconnect.signal) }
          finally { if (hasSocketEvents) res.off('close', onClientGone) }
          const invalidates: readonly BridgeInvalidateStore[] = 'invalidates' in result ? result.invalidates : []
          if (result.status === 200 && (result.payload as { ok?: unknown } | undefined)?.ok === true && invalidates.length > 0) {
            const events = eventsOf()
            for (const store of invalidates) events?.emit(store)
          }
          sendJson(res, result.status, result.payload)
        } catch (error) {
          if (error instanceof BridgeProtocolError) {
            sendJson(res, error.status, { ok: false, code: (error as { code?: string }).code ?? 'TRADING_PROTOCOL', message: error.message })
            return
          }
          sendJson(res, 200, { ok: false, ...errorPayload(error) })
        }
      },
    }
    ctx.effect(() => webServer.register(route), 'dsh-trading-client-ui-trading: /dshtrading/api route')
  }

  for (const [serverKey, fenceKey] of [['webServer', 'connection'], ['botHttp', 'botFence']] as const) {
    ctx.inject([serverKey, fenceKey] as never, (c) => {
      const server = c.get(serverKey as never) as unknown as WebServerLike | undefined
      const fence = c.get(fenceKey as never) as unknown as ConnectionLike | undefined
      if (server !== undefined && fence !== undefined) mountOn(c, server, fence)
    })
  }

  if (process.env.VITEST === undefined && process.env.NODE_ENV !== 'test') {
    const home = dshHomeDir()
    let gatewayConfig: ResolvedToolGatewayConfig | undefined
    try { gatewayConfig = resolveToolGatewayConfig({ dshHome: home, rowConfig: rawConfig }) }
    catch (error) { console.error('[dsh-trading/tool-gateway] invalid configuration (gateway disabled fail-closed):', error) }
    if (gatewayConfig?.enabled) {
      let gatewayDisposed = false
      let gatewayHandle: ToolGatewayHandle | undefined
      let activeToolsCtx: Context | undefined
      const resolveGw = <T>(key: string) => (getCtx(activeToolsCtx, key) ?? serviceGet(key)) as T | undefined
      ctx.inject(['tools'], (toolsCtx) => {
        activeToolsCtx = toolsCtx
        toolsCtx.effect(() => () => { if (activeToolsCtx === toolsCtx) activeToolsCtx = undefined }, 'dsh-trading-bot-api: tool gateway tools context')
      })
      ctx.effect(() => () => {
        gatewayDisposed = true
        void gatewayHandle?.dispose().catch((e: unknown) => { console.error('[dsh-trading/tool-gateway] failed to dispose external tool gateway:', e) })
      }, 'dsh-trading-bot-api: external tool gateway')
      void startToolGatewayServer({
        ctx: () => activeToolsCtx,
        tools: () => resolveGw<GatewayToolsServiceLike>('tools'),
        agentPresets: () => resolveGw<GatewayAgentPresetsLike>('agentPresets'),
        config: gatewayConfig, dshHome: home,
      }).then((handle) => {
        if (gatewayDisposed) void handle.dispose().catch((e: unknown) => { console.error('[dsh-trading/tool-gateway] failed to dispose late external tool gateway:', e) })
        else gatewayHandle = handle
      }).catch((e: unknown) => { console.error('[dsh-trading/tool-gateway] failed to start external tool gateway:', e) })
    }
  }
}

async function handleTasksRoute(service: TradingTasksService | undefined, req: IncomingMessage, res: ServerResponse, sub: string, body: unknown): Promise<void> {
  if (service === undefined) { sendJson(res, 503, { ok: false, code: 'TASKS_UNAVAILABLE', message: 'task ledger is unavailable (locked by another live host?)' }); return }
  if (req.method === 'GET' && sub === TASKS_API_SUBPATH) { sendJson(res, 200, service.snapshot()); return }
  if (req.method === 'GET' && sub === TASKS_API_SUBPATH + '/meta') { sendJson(res, 200, await service.meta()); return }
  if (req.method === 'POST' && sub === TASKS_API_SUBPATH + '/action') {
    if (Buffer.byteLength(JSON.stringify(body ?? {}), 'utf8') > TASKS_ACTION_BYTES_LIMIT) {
      sendJson(res, 413, { ok: false, code: 'TASKS_ACTION_TOO_LARGE', message: 'action payload exceeds 64KiB' }); return
    }
    const envelope = parseTasksEnvelope(body)
    if (envelope === undefined) { sendJson(res, 400, { ok: false, code: 'TASKS_ACTION_INVALID', message: 'invalid action envelope' }); return }
    try { sendJson(res, 200, service.apply(envelope)) }
    catch (error) {
      if (error instanceof TaskActionError) { sendJson(res, error.status, { ok: false, code: error.code, message: error.message }); return }
      throw error
    }
    return
  }
  sendJson(res, 404, { ok: false, code: 'TASKS_ROUTE_NOT_FOUND', message: 'unknown tasks route: ' + sub })
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    if ((total += (chunk as Buffer).length) > 1024 * 1024) throw new BridgeProtocolError(413, 'request body too large (1MB cap)')
    chunks.push(chunk as Buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try { return JSON.parse(text) } catch { throw new BridgeProtocolError(400, 'request body must be valid JSON') }
}
