import { createEmptyBook, createHoldingsStore } from './store-core.ts'
import { createRecordStoreAdapter, readStoreText, SKIP_WRITE } from '@dshtrading/dsh-home'
import type { HoldingsBook, HoldingsStore } from './types.ts'

const LOG_TAG = '[dsh-trading/holdings]'

export function createFileHoldingsStore(filePath: string): HoldingsStore {
  const readFailed = `${LOG_TAG} failed to read holdings book from ${filePath}; falling back to an empty book:`

  function decode(text: string | undefined): HoldingsBook {
    if (text === undefined) return createEmptyBook()
    let parsed: unknown
    try { parsed = JSON.parse(text) } catch (err) { console.error(readFailed, err); return createEmptyBook() }
    const book = parsed as HoldingsBook
    if (typeof parsed !== 'object' || parsed === null || typeof book.revision !== 'number' || !Array.isArray(book.staged) || !Array.isArray(book.holdings)) {
      console.error(`${LOG_TAG} holdings book ${filePath} has unexpected shape; falling back to an empty book`)
      return createEmptyBook()
    }
    return book
  }

  const store = createRecordStoreAdapter<HoldingsBook>({
    filePath,
    logPrefix: `${LOG_TAG} failed to atomic flush to`,
    readFromDisk: () => readStoreText(filePath, readFailed),
    decode,
    encode: ({ revision, staged, holdings }) => ({ revision, staged, holdings }),
  })

  return createHoldingsStore({
    load: () => store.load(),
    async transact<T>(plan: (book: HoldingsBook) => T | Promise<T>): Promise<T> {
      let result: T | undefined
      await store.commit(async (fresh) => {
        const prevRev = fresh.revision
        result = await plan(fresh)
        return fresh.revision === prevRev ? SKIP_WRITE : fresh
      })
      return result as T
    },
  })
}
