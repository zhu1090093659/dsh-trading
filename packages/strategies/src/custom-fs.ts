/**
 * 文件持久化版自定义策略存储（Node.js 宿主侧使用，落 ~/.dsh/strategies/custom.json）。
 *
 * 读写骨架经 `@dshtrading/dsh-home` 的 {@link createRecordStoreAdapter}——跨进程排他锁 +
 * 锁内新鲜读盘 + 原子写 + 落盘成功后才发布缓存（2026-10-09 多进程互相覆盖事故修复；
 * issue #31 落盘形状不变）。
 * remove(archive=true) 会先把被删记录归档到 sidecar 文件（<path>.archive.jsonl，
 * JSONL 追加）——策略/选股器管理丢弃用户 override 时可找回（2026-09-07）。
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { createRecordStoreAdapter, readStoreText, SKIP_WRITE } from '@dshtrading/dsh-home'
import type { CustomStrategyRecord, CustomStrategyStore } from './custom.ts'

export interface ArchiveCapableStore extends CustomStrategyStore {
  /** 删除前把记录追加归档（archive=false 保持旧行为，无归档）。 */
  remove(id: string, archive?: boolean): Promise<boolean>
}

export interface GenericArchiveRecordStore<T extends { id: string }> {
  list(): Promise<T[]>
  get(id: string): Promise<T | undefined>
  save(record: T): Promise<void>
  remove(id: string, archive?: boolean): Promise<boolean>
}

/** 策略 / 选股器共用的可归档文件持久化存储工厂（跨进程排他锁 + 原子写 + JSONL 归档）。 */
export function createArchiveFileStore<T extends { id: string }>(
  filePath: string,
  labels: { plural: string; singular: string },
): GenericArchiveRecordStore<T> {
  const flushPrefix = `[dsh-trading/strategies] failed to atomic flush custom ${labels.plural} to`
  const readPrefix = `[dsh-trading/strategies] failed to read custom ${labels.plural} from ${filePath}:`

  function decode(text: string | undefined): Map<string, T> {
    if (text === undefined) return new Map<string, T>()
    try {
      const parsed: unknown = JSON.parse(text)
      const map = new Map<string, T>()
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (item && typeof item.id === 'string') map.set(item.id, item as T)
        }
      }
      return map
    } catch (err) {
      console.error(readPrefix, err)
      return new Map<string, T>()
    }
  }

  const store = createRecordStoreAdapter<Map<string, T>>({
    filePath,
    logPrefix: flushPrefix,
    readFromDisk: () => readStoreText(filePath, readPrefix),
    decode,
    encode: table => [...table.values()],
  })

  return {
    async list() {
      const map = await store.load()
      return [...map.values()]
    },
    async get(id) {
      const map = await store.load()
      return map.get(id)
    },
    async save(record) {
      await store.commit((onDisk) => {
        onDisk.set(record.id, { ...record })
        return onDisk
      })
    },
    async remove(id, archive = false) {
      let existed = false
      let removedRecord: T | undefined
      await store.commit((onDisk) => {
        removedRecord = onDisk.get(id)
        existed = onDisk.delete(id)
        return existed ? onDisk : SKIP_WRITE
      })
      if (existed && archive && removedRecord !== undefined) {
        try {
          await mkdir(dirname(filePath), { recursive: true })
          await appendFile(`${filePath}.archive.jsonl`, `${JSON.stringify(removedRecord)}\n`)
        } catch (error) {
          console.error(`[dsh-trading/strategies] failed to archive removed ${labels.singular} record:`, error)
        }
      }
      return existed
    },
  }
}

/** 归档读取（策略管理测试用）：同路径 .archive.jsonl 的记录行。 */
export async function readArchivedStrategyRecords(archivePath: string): Promise<CustomStrategyRecord[]> {
  const out: CustomStrategyRecord[] = []
  try {
    const content = await readFile(archivePath, 'utf8')
    for (const line of content.split('\n')) {
      const trimmed = line.trim()
      if (!trimmed) continue
      try {
        out.push(JSON.parse(trimmed) as CustomStrategyRecord)
      } catch {
        // 单行损坏不影响其余归档（JSONL 容错）。
      }
    }
  } catch {
    // 无归档文件 = 空归档。
  }
  return out
}

export function createFileCustomStrategyStore(filePath: string): CustomStrategyStore {
  return createArchiveFileStore<CustomStrategyRecord>(filePath, { plural: 'strategies', singular: 'strategy' })
}
