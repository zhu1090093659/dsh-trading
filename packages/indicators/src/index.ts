/**
 * @dshtrading/indicators — 技术指标核心库（纯库，非 dsh bundle）：
 * math 纯函数内核 + definition 契约类型 + 注册表工厂 + 预置指标数据 + 自定义指标纯函数校验器
 * + 外部日频序列注入缝与逐根序列注入缝（见 aux-series.ts）。
 *
 * 消费方：client-ui-trading（宿主行情视图 + 本地注册表）与
 * client-ui-indicators（预置指标提供插件，经 cordis tradingIndicators
 * 服务暴露注册表）。纯净无 Node.js 运行时依赖，支持浏览器打包。
 *
 * Node 端专用工具（如 createAuthorIndicatorTool, createFileCustomIndicatorStore）
 * 请经由子路径 `@dshtrading/indicators/tool` 引用。
 */
export type {
  IndicatorApplyScope, IndicatorComputeContext, IndicatorDefinition, IndicatorInstance, IndicatorMarker,
  IndicatorMarketScope, IndicatorOutput, IndicatorPane, IndicatorParamSpec,
  IndicatorThemeColor, Kline,
} from './types.ts'
export {
  DV_ZSCORE_DEFAULTS,
  DV_ZSCORE_ID,
  DV_ZSCORE_WARMUP_BARS,
  formatCompactAmount,
  resolveDvZScoreBaseUnits,
  resolveDvZScoreLotRule,
  simulateDvZScore,
  type DvZScoreBuyEvent,
  type DvZScoreFillBasis,
  type DvZScoreLotRule,
  type DvZScoreMetrics,
  type DvZScoreRegime,
  type DvZScoreRejectCounts,
  type DvZScoreSide,
  type DvZScoreSimulateOptions,
  type DvZScoreSimulationResult,
  type DvZScoreStatus,
  type DvZScoreTriggerMode,
} from './dv-zscore.ts'
export { alignAuxToBars, type AuxPoint, type AuxSeriesKey, type AuxSeriesMap } from './aux-series.ts'
export {
  DEFAULT_FLOAT_CHIP_SHORT_WINDOW,
  DEFAULT_FLOAT_CHIP_SMOOTH,
  DEFAULT_FLOAT_CHIP_WINDOW,
  FLOAT_CHIP_AUX_KEYS,
  FLOAT_CHIP_MAIN_AUX_KEY,
  FLOAT_CHIP_R0_AUX_KEY,
  MAX_FLOAT_CHIP_SMOOTH,
  MAX_FLOAT_CHIP_WINDOW,
  MIN_FLOAT_CHIP_SHORT_WINDOW,
  MIN_FLOAT_CHIP_WINDOW,
  alignDailyRatiosToBars,
  computeFloatChipDailyRatios,
  floatChipConcentrationIndicatorDefinition,
  floatChipDiffIndicatorDefinition,
  rollingWindowSum,
  rollingWindowMean,
  smoothAverage,
  type DailyFloatBarInput,
  type DailyFlowInput,
} from './float-chip-concentration.ts'
export {
  FIVE_DAY_VOLUME_TIER_AUX_KEY,
  FIVE_DAY_VOLUME_TIER_CODES,
  type AuxBarSeriesKey,
  type AuxBarSeriesMap,
  type FiveDayVolumeTierCode,
} from './aux-series.ts'
export { createIndicatorRegistry, type IndicatorRegistry } from './registry.ts'
export { presetDefinitions, MA_COLORS, EMA_COLORS } from './presets.ts'
export {
  bollinger, ema, kdj, macd, rsi, sma, stdev,
  type Series,
} from './math.ts'
export {
  validateCustomIndicator,
  validateCustomIndicatorAsync,
  workerComputeRunner,
  compileComputeSource,
  createSampleBars,
  DEFAULT_TRIAL_TIMEOUT_MS,
  type ValidationResult,
  type AsyncComputeRunner,
} from './validate.ts'
export {
  createMemoryCustomIndicatorStore,
  type CustomIndicatorRecord,
  type CustomIndicatorStore,
} from './custom.ts'
export {
  carryInstanceExtras,
  clampActivationParams,
  createMemoryChartActivationStore,
  defaultActivationInstance,
  effectiveInstanceParams,
  effectiveMarketScope,
  isDefinitionAvailableOn,
  isInstanceApplicableOn,
  isInstanceVisibleOn,
  resolveIndicatorSpec,
  sanitizeApplyScope,
  sanitizeInstance,
  symbolScopeKey,
  withHiddenScopes,
  withMarketScope,
  type ChartActivationStore,
  type IndicatorSpecLike,
} from './chart-activations.ts'
