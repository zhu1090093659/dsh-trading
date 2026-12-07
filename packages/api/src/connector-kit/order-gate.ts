/**
 * Shared connector order-gate, dry-run receipt, and credential resolution helpers.
 *
 * Safety & Gate Compliance:
 * - Never wraps `defineTool({ ... })` so `tool-contract:check` static discovery stays 100% intact.
 * - Never reads raw config liveTrading flags directly (accepts `isLiveAllowed` computed by the connector
 *   via `liveTradingEnabled(config.liveTrading)` from `@dshtrading/authority`, honoring LG2/LG3).
 * - Accepts `submitLive` callback from each connector's inline `defineTool` body so
 *   `client.placeOrder(` / `trade.placeOrder(` remains visibly present in `tool.file` (`live-order:check` L1).
 * - Preserves Invariant #4 (fail-closed credentials seam: if a credentials resolver is mounted,
 *   never silently falls back to ambient `process.env`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Order, OrderRequest, OrderSide, OrderType } from '../index.ts'
import { resolveContextService, resolveMarketRouter } from './dataplane.ts'
import { TradingServiceError } from './error.ts'
import { normalizeUsSymbol, toFiniteNumber } from './http.ts'

export interface NormalizedOrderArgs {
  readonly symbol: string
  readonly side: OrderSide
  readonly type: OrderType
  readonly quantity: number
  readonly price?: number | undefined
  readonly dryRun: boolean
  readonly intentId?: string | undefined
}

export function normalizePlaceOrderArgs(
  raw: {
    readonly symbol: string
    readonly side: string
    readonly type: string
    readonly quantity: number
    readonly price?: number | undefined
    readonly dryRun?: boolean | undefined
    readonly intentId?: string | undefined
  },
  options: {
    readonly provider?: string | undefined
    readonly normalizeSymbol?: ((symbol: string) => string) | undefined
  } = {},
): NormalizedOrderArgs {
  const provider = options.provider ?? 'connector'
  const symbol = options.normalizeSymbol !== undefined
    ? options.normalizeSymbol(raw.symbol)
    : normalizeUsSymbol(raw.symbol, provider)

  const sideLower = typeof raw.side === 'string' ? raw.side.trim().toLowerCase() : ''
  if (sideLower !== 'buy' && sideLower !== 'sell') {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${provider}: invalid order side ${JSON.stringify(raw.side)}`)
  }
  const typeLower = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : ''
  if (typeLower !== 'market' && typeLower !== 'limit') {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${provider}: invalid order type ${JSON.stringify(raw.type)}`)
  }
  const quantity = toFiniteNumber(raw.quantity)
  if (quantity === undefined || quantity <= 0) {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${provider}: order quantity must be a finite positive number`)
  }

  let price: number | undefined
  if (raw.price !== undefined) {
    const parsedPrice = toFiniteNumber(raw.price)
    if (parsedPrice === undefined || parsedPrice <= 0) {
      throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${provider}: order price must be a finite positive number`)
    }
    price = parsedPrice
  }
  if (typeLower === 'limit' && price === undefined) {
    throw new TradingServiceError('TRADING_EXCHANGE_ERROR', `${provider}: limit order requires a positive price`)
  }

  const intentId = typeof raw.intentId === 'string' && raw.intentId.trim() !== ''
    ? raw.intentId.trim()
    : undefined

  return {
    symbol,
    side: sideLower,
    type: typeLower,
    quantity,
    ...(price !== undefined ? { price } : {}),
    dryRun: raw.dryRun !== false,
    ...(intentId !== undefined ? { intentId } : {}),
  }
}

export type OrderGateOutcome = { readonly mode: 'dry-run' } | { readonly mode: 'live' }

/**
 * Service-seam 3-state order gate:
 * 1. Explicit live request (`order.dryRun === false`) without signed authority (`!isLiveAllowed`) -> throw.
 * 2. Default/requested dry-run (`order.dryRun !== false`) OR config forces dry-run (`configDryRun`) -> dry-run.
 * 3. Otherwise -> live.
 */
export function evaluateOrderGate(params: {
  readonly orderDryRun: boolean | undefined
  readonly configDryRun: boolean
  readonly isLiveAllowed: boolean
  readonly providerName: string
}): OrderGateOutcome {
  const requestedDryRun = params.orderDryRun ?? true
  if (!requestedDryRun && !params.isLiveAllowed) {
    throw new TradingServiceError(
      'TRADING_LIVE_TRADING_DISABLED',
      `${params.providerName} TradeService.placeOrder rejected: the request asks for real execution (dryRun=${String(params.orderDryRun)}) `
        + 'but the signed live-trading authority does not grant real execution (see @dshtrading/authority) — keep dryRun=true for a simulated fill.',
    )
  }
  if (requestedDryRun || params.configDryRun) return { mode: 'dry-run' }
  return { mode: 'live' }
}

/** Service-seam live cancel gate: cancel mutates real venue state and requires live authority + dryRun=false. */
export function assertLiveCancelAllowed(params: {
  readonly configDryRun: boolean
  readonly isLiveAllowed: boolean
  readonly providerName: string
}): void {
  if (!params.isLiveAllowed || params.configDryRun) {
    throw new TradingServiceError(
      'TRADING_LIVE_TRADING_DISABLED',
      `${params.providerName} TradeService.cancelOrder rejected at the service seam: cancel is a live action and requires a signed live-trading grant (see @dshtrading/authority) with dryRun=false.`,
    )
  }
}

export function buildDryRunOrder(
  order: Pick<OrderRequest, 'symbol' | 'side' | 'type' | 'quantity' | 'price'>,
  options: {
    readonly idPrefix?: string | undefined
    readonly refPrice?: number | undefined
    readonly now?: number | undefined
    readonly randomSuffix?: string | undefined
  } = {},
): Order {
  const ts = options.now ?? Date.now()
  const prefix = options.idPrefix ?? 'dry'
  const suffix = options.randomSuffix ?? Math.random().toString(36).slice(2, 8)
  const effectivePrice = order.price ?? options.refPrice
  return {
    id: `${prefix}-${ts}-${suffix}`,
    symbol: order.symbol,
    side: order.side,
    type: order.type,
    status: 'filled',
    ...(effectivePrice !== undefined ? { price: effectivePrice } : {}),
    quantity: order.quantity,
    dryRun: true,
    timestamp: ts,
  }
}

export interface ExecutePlaceOrderToolParams {
  readonly args: {
    readonly symbol: string
    readonly side: string
    readonly type: string
    readonly quantity: number
    readonly price?: number | undefined
    readonly dryRun?: boolean | undefined
    readonly intentId?: string | undefined
  }
  readonly providerSlug: string
  readonly providerName: string
  readonly isLiveAllowed: boolean
  readonly normalizeSymbol?: ((symbol: string) => string) | undefined
  readonly getRefPrice?: ((symbol: string) => Promise<number | undefined>) | undefined
  readonly submitLive: (req: OrderRequest) => Promise<Order>
  readonly now?: (() => number) | undefined
}

/**
 * Shared execution body called INSIDE each connector's inline `defineTool({ name: '*_place_order', ... })`.
 * Preserves dry-run default, live-trading rejection payload, and delegates live execution to `submitLive`.
 */
export async function executePlaceOrderTool(params: ExecutePlaceOrderToolParams): Promise<string> {
  const normalized = normalizePlaceOrderArgs(params.args, {
    provider: params.providerName,
    normalizeSymbol: params.normalizeSymbol,
  })
  if (normalized.dryRun) {
    let refPrice = normalized.price
    if (refPrice === undefined && params.getRefPrice !== undefined) {
      try {
        refPrice = await params.getRefPrice(normalized.symbol)
      } catch {
        refPrice = undefined
      }
    }
    const now = params.now?.() ?? Date.now()
    const receipt = buildDryRunOrder(
      {
        symbol: normalized.symbol,
        side: normalized.side,
        type: normalized.type,
        quantity: normalized.quantity,
        ...(refPrice !== undefined ? { price: refPrice } : {}),
      },
      { idPrefix: `sim-${params.providerSlug}`, now },
    )
    return JSON.stringify(receipt)
  }

  if (!params.isLiveAllowed) {
    return JSON.stringify({
      status: 'rejected',
      code: 'TRADING_LIVE_TRADING_DISABLED',
      message: `Live trading is disabled on ${params.providerName} plugin.`,
    })
  }

  const order = await params.submitLive({
    symbol: params.args.symbol,
    side: normalized.side,
    type: normalized.type,
    quantity: normalized.quantity,
    ...(normalized.price !== undefined ? { price: normalized.price } : {}),
    ...(normalized.intentId !== undefined ? { intentId: normalized.intentId } : {}),
    dryRun: false,
  })
  return JSON.stringify(order)
}

/* ------------------------------------------------------------------ */
/* Fail-closed credential helpers (Invariant #4)                       */
/* ------------------------------------------------------------------ */

export const CREDENTIAL_REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

export interface CredentialResolverLike {
  resolve(ref: string): Promise<{ value: string } | undefined>
}

/**
 * Lazy single-API-key provider (router settings first, then configured env var ref).
 * Evaluated on every request so settings loaded after plugin apply are observed immediately.
 */
export function createApiKeyProvider(
  ctx: Context,
  config: { readonly apiKey?: string | undefined; readonly apiKeyRef?: string | undefined },
  providerSlug: string,
  env: Record<string, string | undefined> = process.env,
): () => string | undefined {
  return () => {
    const router = resolveMarketRouter(ctx)
    const fromRouter = router?.getCredential?.(providerSlug)?.apiKey
    if (typeof fromRouter === 'string' && fromRouter.trim() !== '') return fromRouter.trim()
    if (typeof config.apiKey === 'string' && config.apiKey.trim() !== '') return config.apiKey.trim()
    const ref = config.apiKeyRef?.trim()
    if (ref !== undefined && ref !== '' && CREDENTIAL_REF_PATTERN.test(ref)) {
      const fromEnv = env[ref]
      if (typeof fromEnv === 'string' && fromEnv.trim() !== '') return fromEnv.trim()
    }
    return undefined
  }
}

/**
 * Fail-closed multi-field credential resolver (Invariant #4):
 * - Validates every env/credential ref against `CREDENTIAL_REF_PATTERN`.
 * - When `ctx.credentials` seam is mounted, ONLY resolves from that seam (never silently
 *   falls back to ambient `process.env`).
 * - Falls back to `env` only when no `credentials` seam is mounted on `ctx`.
 */
export async function resolveCredentialEntries<K extends string>(
  ctx: Context,
  refs: Readonly<Record<K, string>>,
  options: {
    readonly providerName: string
    readonly envLabel: string
    readonly env?: Record<string, string | undefined> | undefined
  },
): Promise<Record<K, string> | undefined> {
  const entries = Object.entries(refs) as Array<[K, string]>
  for (const [field, ref] of entries) {
    if (!CREDENTIAL_REF_PATTERN.test(ref)) {
      throw new TradingServiceError(
        'TRADING_CREDENTIALS_MISSING',
        `${options.providerName} ${options.envLabel} credentials invalid: ${field} ref ${JSON.stringify(ref)} must match ${CREDENTIAL_REF_PATTERN.source}`,
      )
    }
  }

  const resolver = resolveContextService<CredentialResolverLike>(ctx, 'credentials')
  const envMap = options.env ?? process.env
  const out = {} as Record<K, string>

  for (const [field, ref] of entries) {
    let resolved: string | undefined
    if (resolver !== undefined) {
      try {
        const record = await resolver.resolve(ref)
        resolved = record?.value
      } catch {
        resolved = undefined
      }
    } else {
      resolved = envMap[ref]
    }
    if (typeof resolved !== 'string' || resolved.trim() === '') return undefined
    out[field] = resolved.trim()
  }
  return out
}
