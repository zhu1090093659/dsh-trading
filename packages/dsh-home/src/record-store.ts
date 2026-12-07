/**
 * 「记录 store 适配器」：把各包文件版 store 各自复制的同一段骨架收敛成一处——
 * **锁内新鲜读盘 → 事务写 → 落盘成功后才发布缓存**（{@link transactStore} 与
 * {@link createStoreCache} 的组合形态，2026-10-09 跨进程覆盖事故 + 2026-10-12
 * 读新鲜度两次修复的共享入口）。
 *
 * 损坏防护（CE-19 收口）：当磁盘文件存在且 JSON 损坏（解析抛错）时，
 * 事务在落盘前核对编码快照——无变化（no-op）变更自动转成 {@link SKIP_WRITE}，
 * 绝不把用户损坏待恢复的原始文件静默抹成空表；若调用方选 `corruptPolicy: 'fail-closed'`，
 * 则连覆写也直接拒绝并抛 {@link CorruptStoreError}。
 *
 * 分工（本模块刻意不认识任何领域类型，也不 import 任何业务包）：
 * - dsh-home 只拥有「怎么读、怎么写、什么时候发布缓存、何时保护损坏文件」的骨架；
 * - 领域解码/编码回调由各 store 提供；
 * - {@link createFileRecordStore} 进一步收敛各 store 重复的进程内串行队列与 JSON 解析骨架。
 */
import { readFile } from 'node:fs/promises'
import { createStoreCache, SKIP_WRITE, transactStore, type SkipWrite, type TransactStoreOptions } from './store-transaction.ts'

/** mutate 的返回形态，与 {@link transactStore} 的 mutate 完全一致。 */
export type RecordStoreMutate<T> = (onDisk: T) => T | SkipWrite | Promise<T | SkipWrite>

/**
 * 磁盘文件损坏（非空且 JSON 解析失败）时的写策略：
 * - `'preserve-on-noop'`（默认）：no-op 变更自动转 {@link SKIP_WRITE} 保留原盘坏文件，
 *   有真实内容变化的写操作仍可原子覆盖恢复；
 * - `'fail-closed'`：任何非 {@link SKIP_WRITE} 写入均拒绝并抛 {@link CorruptStoreError}。
 */
export type CorruptStorePolicy = 'preserve-on-noop' | 'fail-closed'

export class CorruptStoreError extends Error {
  readonly code = 'DSH_HOME_STORE_CORRUPT' as const

  constructor(readonly filePath: string, message?: string) {
    super(message ?? `[dsh-home] refusing to overwrite corrupt JSON store at ${filePath}`)
    this.name = 'CorruptStoreError'
  }
}

export type ParsedStoreJson =
  | { readonly status: 'missing' }
  | { readonly status: 'ok'; readonly value: unknown }
  | { readonly status: 'corrupt'; readonly raw: string; readonly error: unknown }

/** 判断纯读得到的文本是否为非空且无法 JSON.parse 的损坏内容。 */
export function isCorruptJsonText(text: string | undefined): boolean {
  if (text === undefined || text.trim() === '') return false
  try {
    JSON.parse(text)
    return false
  } catch {
    return true
  }
}

/** 区分「缺失 / 正常解析 / 损坏 JSON」三态的共享解析器。 */
export function tryParseStoreJson(text: string | undefined, errorMessage?: string): ParsedStoreJson {
  if (text === undefined) return { status: 'missing' }
  try {
    return { status: 'ok', value: JSON.parse(text) as unknown }
  } catch (error) {
    if (errorMessage !== undefined) console.error(errorMessage, error)
    return { status: 'corrupt', raw: text, error }
  }
}

/** 进程内异步串行队列：保证同进程内读-改-写按入队顺序依次进入跨进程锁。 */
export interface SerializedQueue {
  enqueue<R>(fn: () => Promise<R>): Promise<R>
}

export function createSerializedQueue(): SerializedQueue {
  let tail: Promise<void> = Promise.resolve()
  return {
    enqueue<R>(fn: () => Promise<R>): Promise<R> {
      const next = tail.then(fn, fn)
      tail = next.then(() => {}, () => {})
      return next
    },
  }
}

export interface RecordStoreAdapterOptions<T> {
  /** 目标 JSON 文件。 */
  readonly filePath: string
  /**
   * 写失败的日志前缀，逐字透传给 {@link transactStore}（各 store 文案不同，属可观察行为）。
   */
  readonly logPrefix: string
  /**
   * **纯读**：把文件读成文本。无文件（ENOENT）与读失败都以 `undefined` 上报，
   * 由 decode 决定降级成什么。不得回传内存缓存，也不得借它发布缓存。
   */
  readonly readFromDisk: () => Promise<string | undefined>
  /**
   * 文本 → 内存值：解析 + 校验 + 降级（坏 JSON / 形状不符 / 无文件的口径由各 store 决定，
   * 领域类型与降级纪律都不出包）。
   */
  readonly decode: (text: string | undefined) => T
  /** 内存值 → 落盘形状（数组、Set、容器包裹皆可）。 */
  readonly encode: (value: T) => unknown
  /** 磁盘文件为坏 JSON 时的写保护策略（缺省 `'preserve-on-noop'`）。 */
  readonly corruptPolicy?: CorruptStorePolicy | undefined
  /** 为 true 时即使文件未损坏，编码结果未变化也跳过写盘（缺省 false 保持既有行为）。 */
  readonly skipUnchanged?: boolean | undefined
  /** 等锁上限（毫秒），透传 {@link transactStore}。 */
  readonly timeoutMs?: number | undefined
  /** 陈旧锁回收阈值（毫秒），透传 {@link transactStore}。 */
  readonly staleMs?: number | undefined
}

export interface RecordStoreAdapter<T> {
  /** 取当前新鲜值：磁盘签名未变时用缓存，变了（或没发布过签名）则重新纯读 + decode。 */
  load(): Promise<T>
  /**
   * 跨进程锁内：新鲜纯读 + decode → mutate → encode + 原子写 → **落盘成功后才** replace
   * 缓存。落盘失败时抛出且缓存保持旧值（未确认的值绝不提前进入缓存）。
   */
  commit(mutate: RecordStoreMutate<T>): Promise<T>
}

/**
 * 纯读一个 store 文件为文本。
 *
 * - ENOENT（首启的正常路径）静默返回 `undefined`；
 * - 其他读失败按 `errorMessage` 记一条 error 后同样返回 `undefined`（降级值由 decode 决定，
 *   与各 store 原来的读盘口径逐字一致）；
 * - 不做任何解析，也不发布缓存——调用链上唯一的发布点是 {@link RecordStoreAdapter.commit}
 *   成功之后。
 */
export async function readStoreText(filePath: string, errorMessage: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as { code?: string }).code !== 'ENOENT') console.error(errorMessage, error)
    return undefined
  }
}

/**
 * 建一个文件版记录 store 的适配器：缓存 + 跨进程事务 + 损坏保护 + 「成功才发布」。
 *
 * @param options - 文件路径、写失败日志前缀与三个回调（纯读 / decode / encode）。
 * @returns {@link RecordStoreAdapter}：`load()` 供各 store 的 list/get 用，`commit()` 供写路径用。
 */
export function createRecordStoreAdapter<T>(options: RecordStoreAdapterOptions<T>): RecordStoreAdapter<T> {
  const { filePath, logPrefix, readFromDisk, decode, encode } = options
  const corruptPolicy: CorruptStorePolicy = options.corruptPolicy ?? 'preserve-on-noop'
  const skipUnchanged = options.skipUnchanged ?? false
  const lockOptions: TransactStoreOptions = {
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.staleMs !== undefined ? { staleMs: options.staleMs } : {}),
  }

  /** 新鲜读：纯读 + decode，不发布缓存；供 cache.load() 使用。 */
  const fresh = async (): Promise<T> => decode(await readFromDisk())
  const cache = createStoreCache(filePath, fresh)

  return {
    load: () => cache.load(),
    async commit(mutate: RecordStoreMutate<T>): Promise<T> {
      let corruptOnDisk = false
      let beforeEncoded: string | undefined
      const freshInLock = async (): Promise<T> => {
        const raw = await readFromDisk()
        corruptOnDisk = isCorruptJsonText(raw)
        const decoded = decode(raw)
        beforeEncoded = corruptOnDisk || skipUnchanged ? JSON.stringify(encode(decoded)) : undefined
        return decoded
      }

      const guardedMutate: RecordStoreMutate<T> = async (onDisk) => {
        const next = await mutate(onDisk)
        if (next === SKIP_WRITE) return SKIP_WRITE
        if (corruptOnDisk || skipUnchanged) {
          const afterEncoded = JSON.stringify(encode(next))
          if (afterEncoded === beforeEncoded) return SKIP_WRITE
        }
        if (corruptOnDisk && corruptPolicy === 'fail-closed') {
          throw new CorruptStoreError(filePath)
        }
        return next
      }

      const next = await transactStore(filePath, freshInLock, guardedMutate, encode, logPrefix, lockOptions)
      // 只有成功落盘（或明确 SKIP_WRITE）才发布：写失败时缓存保持旧值（不提前 publish 未确认的值）。
      cache.replace(next)
      return next
    },
  }
}

/* ------------------------------------------------------------------ */
/* High-level serialized JSON file record store                        */
/* ------------------------------------------------------------------ */

export interface FileRecordStoreOptions<T> {
  readonly filePath: string
  readonly readErrorMessage: string
  readonly writeErrorPrefix: string
  /** Fresh fallback value for ENOENT, invalid JSON, or invalid shape. */
  readonly empty: () => T
  /** Validate and project a parsed JSON value into memory state `T`. */
  readonly parseValue: (parsed: unknown) => T
  /** Project memory state `T` back to a JSON-serializable shape. */
  readonly encode: (value: T) => unknown
  readonly corruptPolicy?: CorruptStorePolicy | undefined
  /** Defaults to `true` so no-op mutations skip unnecessary atomic writes and preserve corrupt files. */
  readonly skipUnchanged?: boolean | undefined
  readonly timeoutMs?: number | undefined
  readonly staleMs?: number | undefined
}

export interface FileRecordStore<T> {
  load(): Promise<T>
  commit(mutate: RecordStoreMutate<T>): Promise<T>
  /**
   * Serialized read-modify-write returning both the persisted state and a caller-defined result
   * (eliminates the `let changed = false; await enqueue(() => store.commit(...)); return changed` boilerplate).
   */
  update<R>(
    fn: (onDisk: T) => { readonly next: T | SkipWrite; readonly result: R } | Promise<{ readonly next: T | SkipWrite; readonly result: R }>,
  ): Promise<R>
}

export function createFileRecordStore<T>(options: FileRecordStoreOptions<T>): FileRecordStore<T> {
  const queue = createSerializedQueue()
  const adapter = createRecordStoreAdapter<T>({
    filePath: options.filePath,
    logPrefix: options.writeErrorPrefix,
    readFromDisk: () => readStoreText(options.filePath, options.readErrorMessage),
    decode: (text) => {
      const parsed = tryParseStoreJson(text, options.readErrorMessage)
      if (parsed.status !== 'ok') return options.empty()
      return options.parseValue(parsed.value)
    },
    encode: options.encode,
    corruptPolicy: options.corruptPolicy ?? 'preserve-on-noop',
    skipUnchanged: options.skipUnchanged ?? true,
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.staleMs !== undefined ? { staleMs: options.staleMs } : {}),
  })

  return {
    load: () => adapter.load(),
    commit: (mutate) => queue.enqueue(() => adapter.commit(mutate)),
    update<R>(
      fn: (onDisk: T) => { readonly next: T | SkipWrite; readonly result: R } | Promise<{ readonly next: T | SkipWrite; readonly result: R }>,
    ): Promise<R> {
      return queue.enqueue(async () => {
        let out!: R
        await adapter.commit(async (onDisk) => {
          const step = await fn(onDisk)
          out = step.result
          return step.next
        })
        return out
      })
    },
  }
}
