/**
 * 图表状态 store：当前激活的指标实例列表（每 preset id 至多一个实例）。
 * 仿 selection/watchlist store 模式：无依赖可观测 + localStorage 持久化。
 *
 * 3.2 插件化后注册表异步就位（指标插件经 ctx.inject 桥接），创建时对
 * 「还空的注册表」sanitize 会把持久化激活态清掉——因此创建只读原始实例
 * 列表不清洗：未知 id 实例对 UI 天然不可见（选择器按 definition 名册渲染、
 * 指标调度按 indicators.get 跳过），插件就位后自动生效。default/clamp
 * 收敛在 toggle/setParams 写入边界（定义未知时原样落盘：桥接前选择器没有
 * 该 id 的可点行，此分支 UI 不可达，防御手改 localStorage）。
 */
import type { IndicatorInstance, IndicatorMarketScope, IndicatorRegistry } from '@dshtrading/indicators'
import { symbolScopeKey, withHiddenScopes, withMarketScope } from '@dshtrading/indicators'
import { createObservable, readJson, writeJson } from './store.ts'
import type { WritableObservable } from './store.ts'

const CHART_KEY = 'dshtrading.chart.v1'

export interface ChartState {
  instances: IndicatorInstance[]
}

export interface ChartStateStore extends WritableObservable<ChartState> {
  /** 切换某 preset：无实例 → 加默认实例；有 → 全部移除。 */
  togglePreset(id: string): void
  /**
   * 更新（或补建）某 preset 的唯一实例参数。
   * issue #72：带 scopeKey（`${market}:${symbol}`）时写该标的的参数覆盖，
   * 全局 params 与其它标的覆盖保持不变；不带 scopeKey 写全局 params 并保留覆盖表。
   */
  setParams(id: string, params: Record<string, number>, scopeKey?: string): void
  /** 删除某标的的参数覆盖（清空后自动移除 symbolParams 字段，回退全局 params）。 */
  clearSymbolParams(id: string, scopeKey: string): void
  /**
   * 按标的可见性（GUI 复选框，symbol 级）：visible=false 记隐藏、true 清隐藏；
   * 实例缺席静默（挂载走 togglePreset）。隐藏 ≠ 取消激活，其它标的不受影响。
   */
  setSymbolVisibility(id: string, market: string, symbol: string, visible: boolean): void
  /**
   * 设置某市场的适用范围（GUI 适用范围面板）：`scope === undefined` 删除该市场
   * 条目（落回「全部级别应用」）。实例缺席静默（挂载走 togglePreset）。不适用
   * ≠ 取消激活：实例、参数与其它市场选择全部保留。
   */
  setMarketScope(id: string, market: string, scope: IndicatorMarketScope | undefined): void
  /** 移除某 preset 的激活实例（自定义指标删除用；无实例时静默）。 */
  removeInstance(id: string): void
  /**
   * host 权威激活名册落地（启动同步 / SSE 'chart' 重拉）：原样写入并持久化 localStorage
   * ——host 行不过 sanitize（与创建同裁决），否则桥降级重载回落旧名册。
   */
  applyHost(instances: IndicatorInstance[]): void
  instanceFor(id: string): IndicatorInstance | undefined
  isActive(id: string): boolean
}

/** 默认激活：MA(5/10/20/30/60/120)，与富途 6 均线既视感一致。注册表未就位时
    留作未知实例（UI 不可见），插件桥接后自动点亮。 */
function initialState(): ChartState {
  return { instances: [{ id: 'ma', params: { n1: 5, n2: 10, n3: 20, n4: 30, n5: 60, n6: 120 } }] }
}

export function createChartStateStore(registry: IndicatorRegistry): ChartStateStore {
  const store = createObservable<ChartState>({
    instances: readJson<IndicatorInstance[]>(CHART_KEY, initialState().instances),
  })

  const persist = (): void => { writeJson(CHART_KEY, store.getSnapshot().instances) }

  return {
    ...store,
    applyHost(instances) {
      store.set({ instances })
      persist()
    },
    togglePreset(id) {
      const definition = registry.get(id)
      store.update((current) => {
        const rest = current.instances.filter(instance => instance.id !== id)
        if (rest.length !== current.instances.length) return { instances: rest }
        return { instances: [...current.instances, { id, params: definition !== undefined ? registry.defaultParams(definition) : {} }] }
      })
      persist()
    },
    setParams(id, params, scopeKey) {
      const definition = registry.get(id)
      const clamped = definition !== undefined ? registry.clampParams(definition, params) : params
      store.update((current) => {
        const existing = current.instances.find(instance => instance.id === id)
        if (scopeKey !== undefined) {
          if (existing === undefined) {
            const baseParams = definition !== undefined ? registry.defaultParams(definition) : {}
            return { instances: [...current.instances, { id, params: baseParams, symbolParams: { [scopeKey]: clamped } }] }
          }
          return { instances: current.instances.map(instance => instance.id === id
            ? { ...instance, symbolParams: { ...(instance.symbolParams ?? {}), [scopeKey]: clamped } }
            : instance) }
        }
        return { instances: existing !== undefined
          ? current.instances.map(instance => instance.id === id ? { ...instance, params: clamped } : instance)
          : [...current.instances, { id, params: clamped }] }
      })
      persist()
    },
    clearSymbolParams(id, scopeKey) {
      let changed = false
      store.update((current) => {
        const existing = current.instances.find(instance => instance.id === id)
        if (existing?.symbolParams === undefined || !(scopeKey in existing.symbolParams)) return current
        changed = true
        const nextSymbolParams = { ...existing.symbolParams }
        delete nextSymbolParams[scopeKey]
        const hasRemaining = Object.keys(nextSymbolParams).length > 0
        return {
          instances: current.instances.map((instance) => {
            if (instance.id !== id) return instance
            if (hasRemaining) return { ...instance, symbolParams: nextSymbolParams }
            const rest = { ...instance }
            delete rest.symbolParams
            return rest
          }),
        }
      })
      if (changed) persist()
    },
    removeInstance(id) {
      store.update((current) => ({ instances: current.instances.filter(instance => instance.id !== id) }))
      persist()
    },
    setSymbolVisibility(id, market, symbol, visible) {
      store.update((current) => {
        const existing = current.instances.find(instance => instance.id === id)
        if (existing === undefined) return current
        const next = withHiddenScopes(existing, symbolScopeKey(market, symbol), visible)
        if (next === existing) return current
        return { instances: current.instances.map(instance => instance.id === id ? next : instance) }
      })
      persist()
    },
    setMarketScope(id, market, scope) {
      store.update((current) => {
        const existing = current.instances.find(instance => instance.id === id)
        if (existing === undefined) return current
        const next = withMarketScope(existing, market, scope)
        if (next === existing) return current
        return { instances: current.instances.map(instance => instance.id === id ? next : instance) }
      })
      persist()
    },
    instanceFor(id) {
      return store.getSnapshot().instances.find(instance => instance.id === id)
    },
    isActive(id) {
      return store.getSnapshot().instances.some(instance => instance.id === id)
    },
  }
}
