/**
 * `@dshtrading/api/connector-kit` — Pure backend shared foundation for all 24 connectors.
 *
 * Zero external runtime dependencies, zero UI imports.
 */
export {
  TradingServiceError,
  isTradingServiceError,
  httpStatusToTradingErrorCode,
  createHttpStatusError,
} from './connector-kit/error.ts'

export {
  DEFAULT_CONNECTOR_TIMEOUT_MS,
  ALL_INTERVALS,
  isRecord,
  toFiniteNumber,
  parseIntervalSeconds,
  parseIntervalMs,
  assertSupportedInterval,
  normalizeUsSymbol,
  fetchTextWithTimeout,
  fetchJsonWithTimeout,
  createPollingTickerSubscription,
  type ConnectorFetchOptions,
  type PollingSubscriptionOptions,
} from './connector-kit/http.ts'

export {
  resolveContextService,
  resolveMarketDataRegistry,
  resolveTradeRegistry,
  resolveMarketRouter,
  withConfigDefaults,
  routeAllows,
  createDataplaneApply,
  type MarketDataRegistryLike,
  type MarketRouterLike,
  type DataplaneSpec,
} from './connector-kit/dataplane.ts'

export {
  CREDENTIAL_REF_PATTERN,
  normalizePlaceOrderArgs,
  evaluateOrderGate,
  assertLiveCancelAllowed,
  buildDryRunOrder,
  executePlaceOrderTool,
  createApiKeyProvider,
  resolveCredentialEntries,
  type NormalizedOrderArgs,
  type OrderGateOutcome,
  type ExecutePlaceOrderToolParams,
  type CredentialResolverLike,
} from './connector-kit/order-gate.ts'
