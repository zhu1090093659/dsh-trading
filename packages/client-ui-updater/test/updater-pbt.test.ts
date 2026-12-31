/**
 * Deterministic property-based regression tests for client-ui-updater.
 * Covers A-BATCH-07 historical bugs: BUG-301, BUG-345, BUG-354.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { manifestAssetName, parseUpdateManifest, payloadAssetName } from '../src/github.ts'
import { compareVersions, parseVersion } from '../src/semver.ts'
import { UpdaterService } from '../src/updater-service.ts'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const semverGen = gen.map(
  gen.tuple(gen.int(0, 9), gen.int(0, 20), gen.int(0, 30)),
  ([major, minor, patch]) => `${major}.${minor}.${patch}`,
)

describe('client-ui-updater property invariants', () => {
  it('operator facing GitHub 403 rate limit persists cooldown across restarts and skips network probes until reset (BUG-301)', async () => {
    // Given arbitrary current timestamps and future X-RateLimit-Reset epochs
    const caseGen = gen.record({
      baseSec: gen.int(1_750_000_000, 1_850_000_000),
      cooldownDeltaSec: gen.int(60, 3600),
      probeFraction: gen.int(1, 99),
    })

    // When a 403 rate-limit response occurs and a fresh UpdaterService instance starts after restart
    // Then cooldownUntil >= resetEpoch is persisted and non-forced checks skip GitHub until clock >= cooldownUntil
    await assertAsyncProperty(
      caseGen,
      async (sample) => {
        const dir = makeTempDir('dsh-upd-pbt-301-')
        const statePath = path.join(dir, 'state.json')
        const nowMs = sample.baseSec * 1000
        const resetSec = sample.baseSec + sample.cooldownDeltaSec
        const resetMs = resetSec * 1000

        let calls = 0
        const fetchImpl = (async () => {
          calls += 1
          return new Response(JSON.stringify({ message: 'API rate limit exceeded' }), {
            status: 403,
            headers: {
              'content-type': 'application/json',
              'x-ratelimit-remaining': '0',
              'x-ratelimit-reset': String(resetSec),
            },
          })
        }) as typeof fetch

        const env = {
          familyVersion: '0.10.0',
          hostVersion: '0.4.1-alpha.1',
          profileRoot: undefined,
          desktopMarker: undefined,
          packagesRoot: undefined,
          supported: false,
        }

        const svc1 = new UpdaterService({
          env, repo: 'org/repo', statePath, now: () => nowMs, github: { fetchImpl }, logger: () => {},
        })
        const snap1 = await svc1.check(false)
        expect(calls).toBe(1)
        expect(snap1.check.status).toBe('error')
        expect(snap1.check.error).toContain('rate limit')
        const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { rateLimitedUntil?: number }
        expect(persisted.rateLimitedUntil).toBeGreaterThanOrEqual(resetMs)
        svc1.dispose()

        const beforeResetMs = nowMs + Math.floor(((resetMs - nowMs) * sample.probeFraction) / 100)
        const svc2 = new UpdaterService({
          env, repo: 'org/repo', statePath, now: () => beforeResetMs, github: { fetchImpl }, logger: () => {},
        })
        await svc2.check(false)
        expect(calls).toBe(1)
        svc2.dispose()

        const svc3 = new UpdaterService({
          env, repo: 'org/repo', statePath, now: () => resetMs + 1000, github: { fetchImpl }, logger: () => {},
        })
        await svc3.check(false)
        expect(calls).toBe(2)
        svc3.dispose()
      },
      { seed: 3011, runs: 15 },
    )
  })

  it('user sees update availability strictly computed from on-disk version vs latest release (BUG-345)', () => {
    // Given arbitrary (startupVersion, diskVersion, latestVersion) semver triples
    const tripleGen = gen.tuple(semverGen, semverGen, semverGen)

    // When UpdaterService computes snapshot() after disk package.json is updated
    // Then check.available === true iff compareVersions(latest, diskVersion) > 0
    assertProperty(
      tripleGen,
      ([startupVersion, diskVersion, latestVersion]) => {
        const dir = makeTempDir('dsh-upd-pbt-345-')
        const pkgDir = path.join(dir, 'node_modules', '@dshtrading', 'client-ui-updater')
        mkdirSync(pkgDir, { recursive: true })
        writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: '@dshtrading/client-ui-updater', version: diskVersion }))
        const statePath = path.join(dir, 'state.json')
        writeFileSync(statePath, JSON.stringify({
          version: 1,
          lastCheck: {
            at: '2026-11-08T12:00:00.000Z',
            status: 'ok',
            error: undefined,
            available: true,
            latest: {
              version: latestVersion,
              tagName: `v${latestVersion}`,
              name: `v${latestVersion}`,
              notes: '',
              url: 'https://example.com/releases',
              publishedAt: undefined,
              payloadAvailable: true,
            },
          },
        }))

        const svc = new UpdaterService({
          env: {
            familyVersion: startupVersion,
            hostVersion: '0.4.1-alpha.1',
            profileRoot: dir,
            desktopMarker: undefined,
            packagesRoot: path.join(dir, 'node_modules', '@dshtrading'),
            supported: true,
          },
          repo: 'org/repo',
          statePath,
          logger: () => {},
        })
        const snap = svc.snapshot()
        const expectedAvailable = compareVersions(parseVersion(latestVersion)!, parseVersion(diskVersion)!) > 0
        expect(snap.check.available).toBe(expectedAvailable)
        svc.dispose()
      },
      { seed: 3451, runs: 35 },
    )
  })

  it('operator rejects non-v2 manifests and mismatched host cohorts fail-closed for incremental updates (BUG-354)', async () => {
    // Given arbitrary non-2 schema versions and mismatched host cohorts
    const badSchemaGen = gen.oneOf(gen.constant(0), gen.constant(1), gen.int(3, 99), gen.constant('2'))
    assertProperty(
      badSchemaGen,
      (badSchema) => {
        const raw = JSON.stringify({
          schema: badSchema,
          version: '0.12.0',
          tag: 'v0.12.0',
          host: '@deepseek-ai/dsh@0.4.1-alpha.1',
          payload: { file: 'trading-update-v0.12.0.zip', sha256: 'abc', bytes: 10 },
          packages: [],
        })
        expect(() => parseUpdateManifest(raw)).toThrow(/schema/)
      },
      { seed: 3541, runs: 40 },
    )

    // When checking a release whose v2 manifest declares a different host cohort than currentEnv.hostVersion
    // Then incremental payloadAvailable is false and hostUpgradeRequired is true fail-closed
    const cohortPairGen = gen.filter(
      gen.tuple(semverGen, semverGen),
      ([currentHost, manifestHost]) => currentHost !== manifestHost,
    )
    await assertAsyncProperty(
      cohortPairGen,
      async ([currentHost, manifestHost]) => {
        const dir = makeTempDir('dsh-upd-pbt-354-')
        const statePath = path.join(dir, 'state.json')
        const tag = 'v9.9.9'
        const manifestUrl = `https://example.invalid/${manifestAssetName(tag)}`
        const fetchImpl = (async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url.includes('/releases?')) {
            return new Response(JSON.stringify([{
              tag_name: tag,
              name: tag,
              body: '- change',
              html_url: 'https://example.invalid/r',
              draft: false,
              prerelease: false,
              assets: [
                { name: manifestAssetName(tag), browser_download_url: manifestUrl, size: 100 },
                { name: payloadAssetName(tag), browser_download_url: 'https://example.invalid/p.zip', size: 100 },
              ],
            }]), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({
            schema: 2,
            version: '9.9.9',
            tag,
            host: `@deepseek-ai/dsh@${manifestHost}`,
            generatedAt: '2026-12-01T00:00:00.000Z',
            payload: { file: payloadAssetName(tag), sha256: '00', bytes: 10 },
            packages: [],
          }), { status: 200 })
        }) as typeof fetch

        const svc = new UpdaterService({
          env: {
            familyVersion: '0.10.0',
            hostVersion: currentHost,
            profileRoot: dir,
            desktopMarker: undefined,
            packagesRoot: dir,
            supported: true,
          },
          repo: 'org/repo',
          statePath,
          autoInstall: false,
          github: { fetchImpl },
          logger: () => {},
        })
        const snap = await svc.check(true)
        expect(snap.check.latest?.payloadAvailable).toBe(false)
        expect(snap.check.latest?.hostUpgradeRequired).toBe(true)
        expect(snap.check.latest?.requiredHostVersion).toBe(manifestHost)
        svc.dispose()
      },
      { seed: 3542, runs: 15 },
    )
  })

  it('operator never uses lightweight plugins mode when runtimeCompat differs on the same host', async () => {
    // Given arbitrary (host, compatA, compatB) triples with compatA !== compatB
    const hexByteGen = gen.map(gen.int(0, 255), (n) => n.toString(16).padStart(2, '0'))
    const compatGen = gen.map(hexByteGen, (b) => b.repeat(32))
    const sampleGen = gen.filter(
      gen.tuple(semverGen, compatGen, compatGen),
      ([, compatA, compatB]) => compatA !== compatB,
    )

    // When checking a same-host release without a runtime overlay asset
    // Then UpdaterService never selects plugins mode and fails closed with runtimeUpgradeRequired
    await assertAsyncProperty(
      sampleGen,
      async ([host, compatA, compatB]) => {
        const dir = makeTempDir('dsh-upd-pbt-compat-')
        const statePath = path.join(dir, 'state.json')
        const tag = 'v9.9.9'
        const manifestUrl = `https://example.invalid/${manifestAssetName(tag)}`
        const fetchImpl = (async (input: RequestInfo | URL) => {
          const url = String(input)
          if (url.includes('/releases?')) {
            return new Response(JSON.stringify([{
              tag_name: tag,
              name: tag,
              body: '- runtime change',
              html_url: 'https://example.invalid/r',
              draft: false,
              prerelease: false,
              assets: [
                { name: manifestAssetName(tag), browser_download_url: manifestUrl, size: 100 },
                { name: payloadAssetName(tag), browser_download_url: 'https://example.invalid/p.zip', size: 100 },
              ],
            }]), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({
            schema: 2,
            version: '9.9.9',
            tag,
            host: `@deepseek-ai/dsh@${host}`,
            runtimeCompat: compatB,
            generatedAt: '2026-12-31T00:00:00.000Z',
            payload: { file: payloadAssetName(tag), sha256: '0'.repeat(64), bytes: 10 },
            packages: [],
          }), { status: 200 })
        }) as typeof fetch

        const svc = new UpdaterService({
          env: {
            familyVersion: '0.13.5',
            hostVersion: host,
            runtimeCompat: compatA,
            profileRoot: dir,
            desktopMarker: undefined,
            packagesRoot: dir,
            supported: true,
            runtimeOverlayDir: undefined,
            runtimeOverlaySupported: false,
            platformKey: 'darwin-arm64',
            nodeVersion: '24.22.3',
            shellKind: 'mygo',
          },
          repo: 'org/repo',
          statePath,
          autoInstall: false,
          github: { fetchImpl },
          logger: () => {},
        })
        const snap = await svc.check(true)
        expect(snap.check.latest?.updateMode).not.toBe('plugins')
        expect(snap.check.latest?.payloadAvailable).toBe(false)
        expect(snap.check.latest?.hostUpgradeRequired).toBe(false)
        expect(snap.check.latest?.runtimeUpgradeRequired).toBe(true)
        expect(snap.check.latest?.manualReason).toBe('runtime_upgrade')
        svc.dispose()
      },
      { seed: 3543, runs: 15 },
    )
  })
})
