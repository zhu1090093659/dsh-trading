/**
 * 文件持久化版图表策略信号绑定存储（Node.js 宿主侧使用）。
 *
 * 读写骨架经 @dshtrading/dsh-home 的 createRecordStoreAdapter（跨进程排他锁 +
 * 锁内新鲜读盘 + 原子写 + 落盘成功后才发布缓存），与 chart-activations-fs.ts 同构。
 */
import { createRecordStoreAdapter, readStoreText } from '@dshtrading/dsh-home'
import {
  EMPTY_CHART_SIGNAL_CONFIG,
  sanitizeChartSignalConfig,
  type ChartSignalConfig,
  type ChartSignalStore,
} from './chart-signals.ts'

const LOG_PREFIX = '[dsh-trading/strategies] failed to atomic flush chart signals to'

export function createFileChartSignalStore(filePath: string): ChartSignalStore {
  const READ_FAILED = `[dsh-trading/strategies] failed to read chart signals from ${filePath}:`

  function decode(text: string | undefined): ChartSignalConfig {
    if (text === undefined) return sanitizeChartSignalConfig(EMPTY_CHART_SIGNAL_CONFIG)
    try {
      const parsed: unknown = JSON.parse(text)
      return sanitizeChartSignalConfig(parsed)
    } catch (err) {
      console.error(READ_FAILED, err)
      return sanitizeChartSignalConfig(EMPTY_CHART_SIGNAL_CONFIG)
    }
  }

  const store = createRecordStoreAdapter<ChartSignalConfig>({
    filePath,
    logPrefix: LOG_PREFIX,
    readFromDisk: () => readStoreText(filePath, READ_FAILED),
    decode,
    encode: config => sanitizeChartSignalConfig(config),
  })

  return {
    async get() {
      return sanitizeChartSignalConfig(await store.load())
    },
    async set(config) {
      const clean = sanitizeChartSignalConfig(config)
      await store.commit(() => clean)
    },
    async update(mutate) {
      let next: ChartSignalConfig = sanitizeChartSignalConfig(EMPTY_CHART_SIGNAL_CONFIG)
      await store.commit((onDisk) => {
        next = sanitizeChartSignalConfig(mutate(sanitizeChartSignalConfig(onDisk)))
        return next
      })
      return sanitizeChartSignalConfig(next)
    },
  }
}
