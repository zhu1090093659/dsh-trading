/**
 * 文件持久化版自定义选股器存储（Node.js 宿主侧使用，
 * 落 ~/.dsh/strategies/custom-screeners.json）。
 *
 * 复用 custom-fs.ts 的通用排他锁/原子写/JSONL 归档骨架。
 */
import { createArchiveFileStore } from './custom-fs.ts'
import type { CustomScreenerRecord, CustomScreenerStore } from './custom-screener.ts'

export function createFileCustomScreenerStore(filePath: string): CustomScreenerStore {
  return createArchiveFileStore<CustomScreenerRecord>(filePath, { plural: 'screeners', singular: 'screener' })
}
