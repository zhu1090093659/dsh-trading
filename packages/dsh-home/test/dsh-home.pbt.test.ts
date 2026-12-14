/**
 * Property-Based Tests for @dshtrading/dsh-home (A-BATCH-01-AUTHORITY-HOME-BASE).
 *
 * Covers historical bugs:
 * - BUG-068: Atomic JSON write converges cleanly with zero leftover .tmp files and bounded EPERM/EBUSY retry policy.
 * - BUG-250: Concurrent disjoint key updates via transactStore preserve the exact union with zero lost writes.
 * - BUG-259: Cross-process lock enforces owner-token identity on assertOwned/release and store cache detects disk changes.
 * - BUG-265: Kernel SQLite writer lease enforces strict mutual exclusion and restores availability on dispose.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  createStoreCache,
  HomeFileLockLostError,
  HomeFileLockTimeoutError,
  SKIP_WRITE,
  transactStore,
  tryAcquireHomeFileLeaseSync,
  withHomeFileLock,
  writeJsonAtomic,
} from '../src/index.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { chmodSync(dir, 0o700) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('dsh-home property invariants (BUG-068, BUG-250, BUG-259, BUG-265)', () => {
  it('operator verifies atomic JSON writes converge cleanly with zero leftover tmp files and bounded busy-retry logic (BUG-068)', async () => {
    // Given generated nested JSON payloads written sequentially to the same target file
    const payloadArb = gen.array(
      gen.record({
        version: gen.int(1, 50),
        entries: gen.dictionary(
          gen.string({ minLength: 1, maxLength: 8, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_' }),
          gen.oneOf(gen.int(-500, 500), gen.string({ minLength: 0, maxLength: 16 }), gen.bool()),
          { minKeys: 0, maxKeys: 6 },
        ),
      }),
      { minLength: 1, maxLength: 5 },
    )

    // Verify fs-atomic source preserves EPERM/EBUSY bounded retry handling
    const fsAtomicSource = readFileSync(fileURLToPath(new URL('../src/fs-atomic.ts', import.meta.url)), 'utf8')
    expect(fsAtomicSource).toContain("'EPERM'")
    expect(fsAtomicSource).toContain("'EBUSY'")
    expect(fsAtomicSource).toContain('handle.sync()')

    // When executing repeated writeJsonAtomic cycles and error-path writes
    // Then every write persists exact formatted JSON with zero residual .tmp files and failures preserve prior state
    await assertAsyncProperty(payloadArb, async (payloads) => {
      const root = makeTempDir('dsh-home-pbt-068-')
      const subDir = join(root, 'nested')
      const target = join(subDir, 'store.json')

      for (const payload of payloads) {
        await writeJsonAtomic(target, payload, '[pbt-068]')
        const raw = readFileSync(target, 'utf8')
        expect(JSON.parse(raw)).toEqual(payload)
        const leftoverTmp = readdirSync(subDir).filter((name) => name.includes('.tmp.'))
        expect(leftoverTmp).toEqual([])
      }

      // Failure path: parent path blocked by a regular file must reject without leaving tmp files
      const blocker = join(root, 'file-as-dir')
      writeFileSync(blocker, 'keep-me', 'utf8')
      let failed = false
      try {
        await writeJsonAtomic(join(blocker, 'x.json'), { bad: true }, '[pbt-068-fail]')
      } catch {
        failed = true
      }
      expect(failed).toBe(true)
      expect(readFileSync(blocker, 'utf8')).toBe('keep-me')
      expect(readdirSync(root).filter((name) => name.includes('.tmp.'))).toEqual([])
    }, { seed: 0x068a0001, runs: 25, label: 'BUG-068-atomic-json' })
  }, 30_000)

  it('operator verifies concurrent disjoint key transactions preserve exact union with zero lost writes (BUG-250)', async () => {
    // Given batches of concurrent writers each inserting a distinct key into the same JSON store file
    const keyUpdatesArb = gen.array(
      gen.record({
        val: gen.int(-10_000, 10_000),
        tag: gen.string({ minLength: 1, maxLength: 12, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
        noop: gen.bool(0.2),
      }),
      { minLength: 2, maxLength: 8 },
    )

    // When all writers run transactStore concurrently against the same file path
    // Then final on-disk JSON contains every non-noop key with exact value and zero JSON corruption
    await assertAsyncProperty(keyUpdatesArb, async (updates) => {
      const root = makeTempDir('dsh-home-pbt-250-')
      const file = join(root, 'shared-store.json')

      const readTable = async (): Promise<Record<string, { val: number; tag: string }>> => {
        if (!existsSync(file)) return {}
        return JSON.parse(readFileSync(file, 'utf8')) as Record<string, { val: number; tag: string }>
      }

      await Promise.all(
        updates.map((item, idx) => {
          const key = `k_${idx}`
          return transactStore(
            file,
            readTable,
            (onDisk) => {
              if (item.noop) return SKIP_WRITE
              return { ...onDisk, [key]: { val: item.val, tag: item.tag } }
            },
            (v) => v,
            '[pbt-250]',
            { timeoutMs: 8_000 },
          )
        }),
      )

      const expected: Record<string, { val: number; tag: string }> = {}
      updates.forEach((item, idx) => {
        if (!item.noop) expected[`k_${idx}`] = { val: item.val, tag: item.tag }
      })
      const finalOnDisk = await readTable()
      expect(finalOnDisk).toEqual(expected)
    }, { seed: 0x250a0001, runs: 20, label: 'BUG-250-concurrent-disjoint-union' })
  }, 30_000)

  it('operator verifies lock owner-token protection prevents removing a replaced lock and store cache detects disk mutations (BUG-259)', async () => {
    // Given arbitrary owner token payloads and store mutation values
    const caseArb = gen.record({
      replacementToken: gen.string({ minLength: 6, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
      initialVal: gen.int(1, 500),
      externalVal: gen.int(501, 1000),
    })

    // When a held lock file is replaced by another owner token during work, and when disk state changes between cache loads
    // Then assertOwned rejects with HomeFileLockLostError, release leaves the replacement lock intact, and cache observes external writes
    await assertAsyncProperty(caseArb, async ({ replacementToken, initialVal, externalVal }) => {
      const root = makeTempDir('dsh-home-pbt-259-')
      const dataFile = join(root, 'table.json')
      const lockFile = `${dataFile}.lock`
      const replacementOwner = { pid: process.pid, host: 'other-host', token: `other-${replacementToken}`, at: Date.now() }

      let caughtLost = false
      await withHomeFileLock(dataFile, async (lock) => {
        expect(lock.owner.token.length).toBeGreaterThan(0)
        // Simulate another holder replacing the lock file with a distinct owner token
        writeFileSync(lockFile, JSON.stringify(replacementOwner), 'utf8')
        try {
          await lock.assertOwned()
        } catch (err) {
          if (err instanceof HomeFileLockLostError) caughtLost = true
        }
      })

      expect(caughtLost).toBe(true)
      // Mismatched token release MUST NOT remove the replacement holder's lock file
      expect(existsSync(lockFile)).toBe(true)
      expect(JSON.parse(readFileSync(lockFile, 'utf8'))).toEqual(replacementOwner)
      rmSync(lockFile, { force: true })

      // Freshness cache must detect sibling write immediately via stat signature
      let readCount = 0
      const cache = createStoreCache(dataFile, async () => {
        readCount += 1
        return existsSync(dataFile) ? (JSON.parse(readFileSync(dataFile, 'utf8')) as { n: number }) : { n: 0 }
      })
      await writeJsonAtomic(dataFile, { n: initialVal }, '[pbt-259-a]')
      expect(await cache.load()).toEqual({ n: initialVal })
      const countAfterFirst = readCount
      expect(await cache.load()).toEqual({ n: initialVal })
      expect(readCount).toBe(countAfterFirst)

      // External atomic write replaces inode/mtime -> cache must reload fresh value
      await writeJsonAtomic(dataFile, { n: externalVal }, '[pbt-259-b]')
      expect(await cache.load()).toEqual({ n: externalVal })
      expect(readCount).toBe(countAfterFirst + 1)
    }, { seed: 0x259a0001, runs: 20, label: 'BUG-259-owner-token-and-cache' })
  }, 30_000)

  it('operator verifies kernel writer lease enforces mutual exclusion and timeout fail-closed semantics (BUG-265)', async () => {
    // Given arbitrary sequences of lease acquire/contend/dispose rounds across distinct paths
    const roundsArb = gen.record({
      rounds: gen.int(1, 5),
      extraDisposes: gen.int(0, 3),
      contenders: gen.int(1, 4),
    })

    // When acquiring a lease, contending while held, disposing, and re-acquiring
    // Then at most one active lease succeeds at a time, dispose is idempotent, and locked work times out cleanly
    await assertAsyncProperty(roundsArb, async ({ rounds, extraDisposes, contenders }) => {
      const root = makeTempDir('dsh-home-pbt-265-')
      const file = join(root, 'ledger.json')

      for (let r = 0; r < rounds; r++) {
        const first = tryAcquireHomeFileLeaseSync(file)
        expect(first).toBeDefined()

        for (let c = 0; c < contenders; c++) {
          const second = tryAcquireHomeFileLeaseSync(file)
          expect(second).toBeUndefined()
        }

        // withHomeFileLock must fail closed with HomeFileLockTimeoutError while lease is held
        let timedOut = false
        try {
          await withHomeFileLock(file, async () => 'should-not-run', { timeoutMs: 30 })
        } catch (err) {
          if (err instanceof HomeFileLockTimeoutError) timedOut = true
        }
        expect(timedOut).toBe(true)

        first!.dispose()
        for (let d = 0; d < extraDisposes; d++) {
          first!.dispose()
        }
      }

      // After final dispose, normal lock acquisition succeeds cleanly
      const result = await withHomeFileLock(file, async () => 'acquired', { timeoutMs: 1_000 })
      expect(result).toBe('acquired')
    }, { seed: 0x265a0001, runs: 15, label: 'BUG-265-writer-lease-mutex' })
  }, 30_000)
})
