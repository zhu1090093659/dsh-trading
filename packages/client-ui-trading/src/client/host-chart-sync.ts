/**
 * 图表激活名册 host SSOT 同步（issue #63，wireHostWatchlistSync 同款模式）：
 *
 * - 启动同步：GET /chart/indicators → host 有行则以 host 为准覆盖本地 observable；
 *   host 为空且本地 localStorage 有存量 → 一次性迁移导入（POST /chart/indicators/import，
 *   host 非空时服务端拒绝，幂等）→ 重拉 host。
 * - 变更 host-first：togglePreset / setParams / setSymbolVisibility / setMarketScope / removeInstance
 *   先写 host，成功后才更新本地 observable（localStorage 由原 store 持久化，降级为缓存镜像）。
 * - SSE：'chart' 失效信号 → 重拉 host 覆盖本地（indicator_activate/deactivate 工具
 *   写入、indicators/plugin emit 或其它标签页变更）。
 *
 * 语义保持：host 行不过 sanitize（与 chart-state 创建不 sanitize 同裁决）——未知 id
 * 实例对 UI 天然不可见（选择器按 definition 名册渲染），注册表就位后自动生效。
 * host 写入边界的 clamp 已在桥与工具层完成，客户端照单全收。
 */
import type { IndicatorMarketScope } from '@dshtrading/indicators'
import { withMarketScope } from '@dshtrading/indicators'
import type { ChartStateStore } from './chart-state.ts'
import { indicators } from './indicator-registry.ts'
import {
  fetchChartActivations,
  importChartActivations,
  putChartActivation,
  removeChartActivation,
  subscribeTradingEvents,
} from './api.ts'

export interface HostChartSyncOptions {
  chart: ChartStateStore
}

/** 启动 host 同步 + 变更接管 + SSE 订阅；返回清理函数（插件卸载语义）。 */
export function wireHostChartSync(options: HostChartSyncOptions): () => void {
  const { chart } = options

  const syncFromHost = async (): Promise<void> => {
    try {
      const instances = await fetchChartActivations()
      chart.applyHost(instances)
    } catch {
      /* 桥不可用 → 本地镜像维持现状（不劣于升级前） */
    }
  }

  const boot = async (): Promise<void> => {
    try {
      const host = await fetchChartActivations()
      if (host.length > 0) {
        // host 已有激活行 → host 为准（可能来自工具写入或另一标签页）。
        chart.applyHost(host)
        return
      }
      // host 为空 → 一次性迁移本地 localStorage 存量激活名册（幂等，服务端拒绝即跳过）。
      const local = chart.getSnapshot().instances
      if (local.length > 0) {
        const imported = await importChartActivations(local)
        if (imported) {
          chart.applyHost(await fetchChartActivations())
        }
        // 导入被拒（host 非空竞态）→ 拉一次 host 兜底对齐。
        else {
          await syncFromHost()
        }
      }
    } catch {
      /* 迁移/同步失败不阻断启动 */
    }
  }
  void boot()

  // 变更接管：host-first（串行队列保序，成功后才更新本地 observable；localStorage 由原方法持久化为镜像）。
  let pending: Promise<void> = Promise.resolve()
  const enqueue = (task: () => Promise<void>): void => {
    pending = pending.then(task, task)
  }

  const originalToggle = chart.togglePreset.bind(chart)
  chart.togglePreset = (id: string): void => {
    enqueue(async () => {
      // 目标状态在本地翻转前判定：未激活 → 挂载（schema 默认参数）；已激活 → 摘除。
      const willActivate = !chart.isActive(id)
      const ok = willActivate
        ? await putChartActivation(id, defaultParamsFor(id))
        : await removeChartActivation(id)
      if (ok) originalToggle(id)
      else console.warn('[dsh-trading] chart toggle failed on host — local state unchanged')
    })
  }
  const originalSetParams = chart.setParams.bind(chart)
  chart.setParams = (id: string, params: Record<string, number>, scopeKey?: string): void => {
    enqueue(async () => {
      // scopeKey = "<market>:<symbol>"（issue #72）：写该标的覆盖；缺省写全局。
      const split = scopeKey !== undefined ? scopeKey.indexOf(':') : -1
      const scope = split > 0 && scopeKey !== undefined
        ? { market: scopeKey.slice(0, split), symbol: scopeKey.slice(split + 1) }
        : undefined
      const ok = await putChartActivation(id, params, scope)
      if (ok) originalSetParams(id, params, scopeKey)
      else console.warn('[dsh-trading] chart param update failed on host — local state unchanged')
    })
  }
  const originalClearSymbol = chart.clearSymbolParams.bind(chart)
  chart.clearSymbolParams = (id: string, scopeKey: string): void => {
    const split = scopeKey.indexOf(':')
    if (split <= 0) return
    const scope = { market: scopeKey.slice(0, split), symbol: scopeKey.slice(split + 1), clearSymbol: true }
    enqueue(async () => {
      const ok = await putChartActivation(id, undefined, scope)
      if (ok) originalClearSymbol(id, scopeKey)
      else console.warn('[dsh-trading] chart clear-symbol failed on host — local state unchanged')
    })
  }
  const originalSetSymbolVisibility = chart.setSymbolVisibility.bind(chart)
  chart.setSymbolVisibility = (id: string, market: string, symbol: string, visible: boolean): void => {
    enqueue(async () => {
      // symbol visibility：GUI 只写 symbol 级（整市场隐藏走工具/桥）。
      const ok = await putChartActivation(id, undefined, { market, symbol, visible })
      if (ok) originalSetSymbolVisibility(id, market, symbol, visible)
      else console.warn('[dsh-trading] chart visibility update failed on host — local state unchanged')
    })
  }
  const originalSetMarketScope = chart.setMarketScope.bind(chart)
  chart.setMarketScope = (id: string, market: string, scope: IndicatorMarketScope | undefined): void => {
    enqueue(async () => {
      // 适用范围：host 侧是整表写（PUT applyScope），故先按本次变更算出候选整表
      // 再送 host；成功后落地本地（失败保持本地现状，与其它 host-first 写同语义，
      // 下一次 SSE 'chart' 重拉会回 host 权威值）。
      const existing = chart.instanceFor(id)
      if (existing === undefined) return
      const applyScope = withMarketScope(existing, market, scope).applyScope ?? {}
      const ok = await putChartActivation(id, undefined, undefined, applyScope)
      if (ok) originalSetMarketScope(id, market, scope)
      else console.warn('[dsh-trading] chart apply-scope update failed on host — local state unchanged')
    })
  }
  const originalRemove = chart.removeInstance.bind(chart)
  chart.removeInstance = (id: string): void => {
    enqueue(async () => {
      const ok = await removeChartActivation(id)
      if (ok) originalRemove(id)
      else console.warn('[dsh-trading] chart instance removal failed on host — local state unchanged')
    })
  }

  // SSE 失效信号：工具写入（indicator_activate 等）或其它标签页变更 → 重拉覆盖。
  return subscribeTradingEvents({
    chart: () => { void syncFromHost() },
  })
}

/** schema 默认参数（与 togglePreset 的 registry.defaultParams 同源；未知 id → 空）。 */
function defaultParamsFor(id: string): Record<string, number> | undefined {
  const definition = indicators.get(id)
  return definition !== undefined ? indicators.defaultParams(definition) : {}
}
