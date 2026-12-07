import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFileWatchlistStore } from '../src/file-store.ts'

const tempDirs: string[] = []

function makeTempFile(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-watchlist-inv-'))
  tempDirs.push(dir)
  return join(dir, name)
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('watchlist corrupt-file preservation invariants (CE-19)', () => {
  it('user: no-op mutations on corrupt watchlists.json preserve raw disk bytes via SKIP_WRITE', async () => {
    // Given a corrupt watchlists.json file on disk
    const file = makeTempFile('watchlists.json')
    const corruptRaw = '{BROKEN_JSON_WITH_USER_SYMBOLS'
    writeFileSync(file, corruptRaw, 'utf8')
    const store = createFileWatchlistStore(file)
    // When running no-op remove, assignGroup, and stripGroup mutations
    const removed = await store.remove('crypto', 'NONEXISTENT_SYMBOL')
    const assigned = await store.assignGroup('crypto', 'BTC/USDT', 'grp-1', true)
    const stripped = await store.stripGroup('grp-1')
    const afterRaw = readFileSync(file, 'utf8')
    // Then every no-op returns falsy/0 and the corrupt bytes remain completely untouched
    expect(removed).toBe(false)
    expect(assigned).toBe(false)
    expect(stripped).toBe(0)
    expect(afterRaw).toBe(corruptRaw)
  })

  it('user: duplicate add and no-op group toggle skip rewriting disk file', async () => {
    // Given a watchlists.json containing one crypto symbol with a group
    const file = makeTempFile('watchlists-valid.json')
    const store = createFileWatchlistStore(file)
    await store.add('crypto', { market: 'crypto', symbol: 'BTC/USDT', groups: ['g1'] })
    const rawBefore = readFileSync(file, 'utf8')
    // When repeating the same add and assigning the already-present group
    const dupAdded = await store.add('crypto', { market: 'crypto', symbol: 'BTC/USDT' })
    const noopAssign = await store.assignGroup('crypto', 'BTC/USDT', 'g1', true)
    const noopUnassign = await store.assignGroup('crypto', 'BTC/USDT', 'g-absent', false)
    // Then all no-op calls return false and disk content is unchanged
    expect(dupAdded).toBe(false)
    expect(noopAssign).toBe(false)
    expect(noopUnassign).toBe(false)
    expect(readFileSync(file, 'utf8')).toBe(rawBefore)
  })
})
