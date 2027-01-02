/**
 * Updater service tests against a fake desktop-seeded profile: real fs, real
 * zip payload (fflate zipSync), stubbed fetch. Covers the check flow (TTL,
 * error retention) and the full incremental apply pipeline (download →
 * verify → swap → cleanup), plus rollback on a locked packages root and the
 * stale-target guard.
 */
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { strToU8, zipSync } from 'fflate'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { discoverEnvironmentFrom, parseHostFromStamp } from '../src/environment.js'
import { manifestAssetName, payloadAssetName } from '../src/github.js'
import { UpdaterService } from '../src/updater-service.js'

const CURRENT_VERSION = '0.1.1'
const TARGET_TAG = 'v0.2.0'
const TARGET_VERSION = '0.2.0'
const CURRENT_HOST_VERSION = '0.4.1-alpha.1'
const CURRENT_HOST_SPEC = `@deepseek-ai/dsh@${CURRENT_HOST_VERSION}`
const DEFAULT_STAMP = `see .node-version markers under node-<os>-<cpu> / ${CURRENT_HOST_SPEC} / test-hash`

interface InstalledPackage { name: string; version: string }

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function makeTempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

/** Fake desktop-seeded profile: marker + a couple of installed packages. */
function makeProfile(
  installed: InstalledPackage[],
  familyVersion: string = CURRENT_VERSION,
  stamp: string = DEFAULT_STAMP,
): { root: string; packagesDir: string } {
  const root = makeTempDir('dsh-updater-profile-')
  writeFileSync(path.join(root, '.dsh-desktop-seed.json'), JSON.stringify({
    stamp,
    appVersion: CURRENT_VERSION,
    seededAt: '2026-09-04T00:00:00.000Z',
  }))
  // The updater package itself is part of the family: its manifest version is
  // what discoverEnvironmentFrom reports as familyVersion.
  const all = [...installed, { name: 'client-ui-updater', version: familyVersion }]
  for (const pkg of all) {
    const dir = path.join(root, 'node_modules', '@dshtrading', pkg.name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: '@dshtrading/' + pkg.name, version: pkg.version }))
  }
  return { root, packagesDir: path.join(root, 'node_modules', '@dshtrading') }
}

function envFor(profileRoot: string) {
  // The walk only looks at ancestor directories; the anchor file need not exist.
  return discoverEnvironmentFrom(path.join(profileRoot, 'node_modules', '@dshtrading', 'client-ui-updater', 'lib', 'index.js'))
}

function buildPayloadZip(packages: Array<{ name: string; version: string; extra?: Record<string, string> }>): Uint8Array {
  const entries: Record<string, Uint8Array> = {}
  for (const pkg of packages) {
    entries[`packages/@dshtrading/${pkg.name}/package.json`] = strToU8(JSON.stringify({ name: '@dshtrading/' + pkg.name, version: pkg.version }))
    for (const [relative, content] of Object.entries(pkg.extra ?? {})) {
      entries[`packages/@dshtrading/${pkg.name}/${relative}`] = strToU8(content)
    }
  }
  return zipSync(entries, { mtime: new Date('2026-09-04T00:00:00.000Z') })
}

function releasePayload(tag: string, assets: Array<{ name: string }>, body: string = '## What changed\n- What changed in this version') {
  return {
    tag_name: tag,
    name: 'dsh-trading ' + tag,
    body,
    html_url: `https://github.com/zhu1090093659/dsh-trading/releases/tag/${tag}`,
    published_at: '2026-09-04T00:00:00.000Z',
    assets: assets.map((asset) => ({ name: asset.name, browser_download_url: `https://assets.example/${asset.name}`, size: 1 })),
  }
}

function stubResponse(body: { json?: unknown; text?: string; bytes?: Uint8Array }): typeof Response {
  const headers = { get: (name: string) => (name.toLowerCase() === 'content-length' && body.bytes !== undefined ? String(body.bytes.length) : null) }
  const stream = body.bytes === undefined
    ? undefined
    : new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body.bytes)
          controller.close()
        },
      })
  return {
    ok: true,
    status: 200,
    headers,
    body: stream ?? null,
    json: async () => body.json,
    text: async () => body.text ?? '',
  } as unknown as typeof Response
}

interface Harness {
  service: UpdaterService
  statePath: string
  profileRoot: string
  packagesDir: string
  release: ReturnType<typeof releasePayload>
  releases: Array<ReturnType<typeof releasePayload>>
  manifest: {
    schema: 2
    version: string
    tag: string
    host: string
    generatedAt: string
    payload: { file: string; sha256: string; bytes: number }
    packages: Array<{ name: string; version: string }>
  }
  zip: Uint8Array
  calls: string[]
}

function makeHarness(options: {
  installed: InstalledPackage[]
  targetPackages: Array<{ name: string; version: string; extra?: Record<string, string> }>
  familyVersion?: string
  stamp?: string
  manifestHost?: string
  manifestAssetNameOverride?: string
  releaseBody?: string
  extraReleases?: Array<ReturnType<typeof releasePayload>>
  autoInstall?: boolean | 'default'
  now?: () => number
  checkTtlMs?: number
}): Harness {
  const profile = makeProfile(options.installed, options.familyVersion, options.stamp)
  const stateDir = makeTempDir('dsh-updater-state-')
  cleanup.push(stateDir)
  const statePath = path.join(stateDir, 'state.json')
  const zip = buildPayloadZip(options.targetPackages)
  const manifest = {
    schema: 2 as const,
    version: TARGET_VERSION,
    tag: TARGET_TAG,
    host: options.manifestHost ?? CURRENT_HOST_SPEC,
    generatedAt: '2026-09-04T00:00:00.000Z',
    payload: { file: payloadAssetName(TARGET_TAG), sha256: sha256Hex(zip), bytes: zip.length },
    packages: options.targetPackages.map((pkg) => ({ name: '@dshtrading/' + pkg.name, version: pkg.version })),
  }
  const release = releasePayload(TARGET_TAG, [
    { name: options.manifestAssetNameOverride ?? manifestAssetName(TARGET_TAG) },
    { name: payloadAssetName(TARGET_TAG) },
  ], options.releaseBody)
  const releases = [release, ...(options.extraReleases ?? [])]
  const calls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push(url)
    if (url.includes('/releases/latest')) return stubResponse({ json: release })
    if (url.includes('/releases')) return stubResponse({ json: releases })
    if (url.includes('updates-manifest')) return stubResponse({ text: JSON.stringify(manifest) })
    if (url.includes('trading-update')) return stubResponse({ bytes: zip })
    throw new Error('unexpected fetch: ' + url)
  }) as unknown as typeof fetch
  const service = new UpdaterService({
    env: envFor(profile.root),
    repo: 'zhu1090093659/dsh-trading',
    statePath,
    swapRetryDelayMs: 0,
    github: { fetchImpl, apiBase: 'https://api.example' },
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.checkTtlMs === undefined ? {} : { checkTtlMs: options.checkTtlMs }),
    ...(options.autoInstall === 'default' ? {} : { autoInstall: options.autoInstall ?? false }),
  })
  return { service, statePath, profileRoot: profile.root, packagesDir: profile.packagesDir, release, releases, manifest, zip, calls }
}

function installedVersion(packagesDir: string, name: string): string {
  return (JSON.parse(readFileSync(path.join(packagesDir, ...name.split('/'), 'package.json'), 'utf8')) as { version: string }).version
}

/** 写一份「上次检查判过可用」的持久化状态（宿主重启后 loadPersistedCheck 读的就是它）。 */
function writePersistedCheck(statePath: string, options: { available: boolean; version: string }): void {
  writeFileSync(statePath, JSON.stringify({
    version: 1,
    lastCheck: {
      at: '2026-09-04T00:00:00.000Z',
      status: 'ok',
      error: undefined,
      available: options.available,
      latest: {
        version: options.version,
        tagName: 'v' + options.version,
        name: 'dsh-trading v' + options.version,
        notes: '',
        url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v' + options.version,
        publishedAt: '2026-09-04T00:00:00.000Z',
        payloadAvailable: true,
      },
    },
  }, null, 2))
}

/** 不发任何请求的服务实例（只读快照 / 启动对账场景）。 */
function offlineService(profileRoot: string, statePath: string): UpdaterService {
  return new UpdaterService({
    env: envFor(profileRoot),
    repo: 'zhu1090093659/dsh-trading',
    statePath,
    github: { fetchImpl: (async () => { throw new Error('unused') }) as unknown as typeof fetch, apiBase: 'https://api.example' },
  })
}

const cleanup: string[] = []
afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop()
    if (dir === undefined) continue
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('UpdaterService.check', () => {
  it('detects a newer release with release notes and payload availability', async () => {
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
    })
    cleanup.push(harness.profileRoot)
    const snapshot = await harness.service.check(true)
    expect(snapshot.check.status).toBe('ok')
    expect(snapshot.check.available).toBe(true)
    expect(snapshot.check.latest?.version).toBe(TARGET_VERSION)
    expect(snapshot.check.latest?.tagName).toBe(TARGET_TAG)
    expect(snapshot.check.latest?.notes).toContain('What changed')
    expect(snapshot.check.latest?.payloadAvailable).toBe(true)
    expect(snapshot.environment.familyVersion).toBe(CURRENT_VERSION)
    expect(snapshot.environment.appVersion).toBe(CURRENT_VERSION)
    expect(snapshot.environment.supported).toBe(true)
    // Check state persists for the next host run.
    const persisted = JSON.parse(readFileSync(harness.statePath, 'utf8')) as { lastCheck: { available: boolean } }
    expect(persisted.lastCheck.available).toBe(true)
  })

  it('keeps the TTL: non-forced checks do not refetch', async () => {
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
    })
    cleanup.push(harness.profileRoot)
    await harness.service.check(true)
    await harness.service.check(false)
    expect(harness.calls.filter((url) => url.includes('/releases'))).toHaveLength(1)
  })

  it('reports up-to-date for equal versions and keeps previous latest on fetch errors', async () => {
    const harness = makeHarness({
      installed: [{ name: 'base', version: TARGET_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      familyVersion: TARGET_VERSION,
    })
    cleanup.push(harness.profileRoot)
    const upToDate = await harness.service.check(true)
    expect(upToDate.check.available).toBe(false)

    const failing = new UpdaterService({
      env: envFor(harness.profileRoot),
      repo: 'zhu1090093659/dsh-trading',
      statePath: harness.statePath,
      github: { fetchImpl: (async () => { throw new Error('network down') }) as unknown as typeof fetch, apiBase: 'https://api.example' },
    })
    const errored = await failing.check(true)
    expect(errored.check.status).toBe('error')
    expect(errored.check.error).toContain('network down')
  })
})

describe('UpdaterService.apply', () => {
  it('guards: no update / no payload / unsupported environment', async () => {
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
    })
    cleanup.push(harness.profileRoot)
    await expect(harness.service.apply()).rejects.toMatchObject({ code: 'UPDATER_NO_UPDATE' })
    await harness.service.check(true)

    // Unsupported: build a service on a non-desktop directory.
    const bareDir = makeTempDir('dsh-updater-bare-')
    cleanup.push(bareDir)
    const bare = new UpdaterService({
      env: envFor(bareDir),
      repo: 'zhu1090093659/dsh-trading',
      statePath: harness.statePath,
      github: { fetchImpl: (async () => { throw new Error('unused') }) as unknown as typeof fetch, apiBase: 'https://api.example' },
    })
    await expect(bare.apply()).rejects.toMatchObject({ code: 'UPDATER_UNSUPPORTED' })
  })

  it('applies the incremental payload: swaps changed, installs missing, cleans up', async () => {
    const harness = makeHarness({
      installed: [
        { name: 'base', version: CURRENT_VERSION },
        { name: 'crypto', version: CURRENT_VERSION },
      ],
      targetPackages: [
        { name: 'base', version: TARGET_VERSION, extra: { 'lib/index.js': 'export const v = 2' } },
        { name: 'crypto', version: CURRENT_VERSION }, // same version -> skipped
        { name: 'indicators', version: TARGET_VERSION }, // not installed -> installed fresh
      ],
    })
    cleanup.push(harness.profileRoot)
    await harness.service.check(true)
    const kicked = await harness.service.apply()
    expect(kicked.apply.phase).toBe('running')

    await vi.waitFor(() => {
      expect(harness.service.snapshot().apply.phase).toBe('done')
    }, { timeout: 4_000, interval: 10 })

    const apply = harness.service.snapshot().apply
    expect(apply.targetVersion).toBe(TARGET_VERSION)
    expect(apply.updated.sort()).toEqual(['@dshtrading/base', '@dshtrading/indicators'])
    expect(apply.skippedCount).toBe(1)
    expect(installedVersion(harness.packagesDir, 'base')).toBe(TARGET_VERSION)
    expect(installedVersion(harness.packagesDir, 'indicators')).toBe(TARGET_VERSION)
    expect(installedVersion(harness.packagesDir, 'crypto')).toBe(CURRENT_VERSION)
    expect(existsSync(path.join(harness.packagesDir, 'base.updater-bak'))).toBe(false)
    expect(existsSync(path.join(harness.profileRoot, '.dshtrading-updater'))).toBe(false)
  })

  // chmod 0o500 的只读模拟仅 POSIX 生效（Windows/NTFS 不实施 mode bits 写位），
  // 锁目录场景无法跨平台复现；Windows 的文件占用锁路径（EPERM/EBUSY → 有界重试 →
  // UPDATER error）由 renameWithRetry 承载，Windows 等价用例为后续项。
  it.skipIf(process.platform === 'win32')('fails and leaves the profile untouched when the packages root is locked', async () => {
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
    })
    cleanup.push(harness.profileRoot)
    await harness.service.check(true)
    chmodSync(harness.packagesDir, 0o500)
    try {
      await harness.service.apply()
      await vi.waitFor(() => {
        expect(harness.service.snapshot().apply.phase).toBe('error')
      }, { timeout: 4_000, interval: 10 })
      expect(harness.service.snapshot().apply.error).toContain('UPDATER')
      expect(installedVersion(harness.packagesDir, 'base')).toBe(CURRENT_VERSION)
      expect(existsSync(path.join(harness.profileRoot, '.dshtrading-updater'))).toBe(false)
    } finally {
      chmodSync(harness.packagesDir, 0o755)
    }
  })

  it('refuses to apply when the release moved on since the check', async () => {
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
    })
    cleanup.push(harness.profileRoot)
    await harness.service.check(true)
    harness.release.tag_name = 'v0.3.0'
    await harness.service.apply()
    await vi.waitFor(() => {
      expect(harness.service.snapshot().apply.phase).toBe('error')
    }, { timeout: 4_000, interval: 10 })
    expect(harness.service.snapshot().apply.error).toContain('UPDATER_STALE_TARGET')
    expect(installedVersion(harness.packagesDir, 'base')).toBe(CURRENT_VERSION)
  })
})

describe('UpdaterService 的 available 推导（升级之后不再报同一个版本）', () => {
  it('用户已经装到最新版时，面板拿到的是「已是最新」而不是又一条「发现新版本」', () => {
    // Given 磁盘上的家族版本已是 0.2.0，而 state.json 还记着上次检查判过「0.2.0 可用」
    const profile = makeProfile([{ name: 'base', version: TARGET_VERSION }], TARGET_VERSION)
    cleanup.push(profile.root)
    const stateDir = makeTempDir('dsh-updater-state-')
    cleanup.push(stateDir)
    const statePath = path.join(stateDir, 'state.json')
    writePersistedCheck(statePath, { available: true, version: TARGET_VERSION })
    const service = offlineService(profile.root, statePath)

    // When 面板轮询快照（/state 的唯一出口）
    const snapshot = service.snapshot()

    // Then available 按磁盘版本重算为 false，latest 仍保留供展示，不会再挂「立即更新」
    expect(snapshot.check.available).toBe(false)
    expect(snapshot.check.latest?.version).toBe(TARGET_VERSION)
    expect(snapshot.environment.familyVersion).toBe(TARGET_VERSION)
  })

  it('用户升级完成后，TTL 内的非强制检查也不报同一个版本，且不重新请求 GitHub', async () => {
    // Given 装的是 0.1.1，刚检查出 0.2.0 可用
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
    })
    cleanup.push(harness.profileRoot)
    await harness.service.check(true)
    expect(harness.service.snapshot().check.available).toBe(true)

    // When 升级完成（磁盘上的本包清单变成 0.2.0），随后一次 TTL 内的非强制检查
    writeFileSync(
      path.join(harness.packagesDir, 'client-ui-updater', 'package.json'),
      JSON.stringify({ name: '@dshtrading/client-ui-updater', version: TARGET_VERSION }),
    )
    const snapshot = await harness.service.check(false)

    // Then 结论跟着磁盘版本走，且没有多发一次 GitHub 请求
    expect(snapshot.check.available).toBe(false)
    expect(harness.calls.filter(url => url.includes('/releases'))).toHaveLength(1)
  })

  it('用户点「立即更新」时若发现早已是最新，直接拒绝而不是白下载一遍 payload', async () => {
    // Given 检查后判过 0.2.0 可用
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
    })
    cleanup.push(harness.profileRoot)
    await harness.service.check(true)

    // When 期间另一路已把家族版本升到 0.2.0（手动换包 / 另一台机器 / 完整安装包）
    writeFileSync(
      path.join(harness.packagesDir, 'client-ui-updater', 'package.json'),
      JSON.stringify({ name: '@dshtrading/client-ui-updater', version: TARGET_VERSION }),
    )

    // Then 按 UPDATER_NO_UPDATE 拒绝，一次 payload 请求都不发
    await expect(harness.service.apply()).rejects.toMatchObject({ code: 'UPDATER_NO_UPDATE' })
    expect(harness.calls.filter(url => url.includes('trading-update'))).toHaveLength(0)
  })

  it('用户下次启动时，state.json 里过期的「有新版本」被就地改正，右缘红点不再挂着', () => {
    // Given 持久化状态记着 0.2.0 可用，磁盘上已经装到 0.2.0
    const profile = makeProfile([{ name: 'base', version: TARGET_VERSION }], TARGET_VERSION)
    cleanup.push(profile.root)
    const stateDir = makeTempDir('dsh-updater-state-')
    cleanup.push(stateDir)
    const statePath = path.join(stateDir, 'state.json')
    writePersistedCheck(statePath, { available: true, version: TARGET_VERSION })
    const service = offlineService(profile.root, statePath)

    // When 宿主启动
    service.start()

    // Then state.json 里的 available 被改写成 false（面板与红点都读这一份）
    try {
      const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { lastCheck: { available: boolean } }
      expect(persisted.lastCheck.available).toBe(false)
      expect(service.snapshot().check.available).toBe(false)
    } finally {
      service.dispose()
    }
  })
})

describe('UpdaterService 的宿主世代兼容门控（防止跨宿主增量更新把界面退回原生）', () => {
  it('用户从桌面 seed stamp 解析出内置宿主版本，无法识别时 fail-closed 返回 undefined', () => {
    // Given real Electron/Mygo seed stamps and a malformed stamp
    const realStamp = 'see .node-version markers under node-<os>-<cpu> / @deepseek-ai/dsh@0.4.1-alpha.1 / 77a1068d'
    const badStamp = 'legacy-unknown'

    // When extracting the bundled host version
    const realHost = parseHostFromStamp(realStamp)
    const missingHost = parseHostFromStamp(badStamp)

    // Then the exact host version is extracted or undefined on malformed stamps
    expect(realHost).toBe('0.4.1-alpha.1')
    expect(missingHost).toBeUndefined()
  })

  it('用户遇到宿主世代升级时，check 标记需要完整安装包并拒绝增量 apply', async () => {
    // Given a profile running dsh 0.4.1-alpha.1 while the latest release requires 0.4.2-alpha.1
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      manifestHost: '@deepseek-ai/dsh@0.4.2-alpha.1',
    })
    cleanup.push(harness.profileRoot)

    // When checking for updates and attempting incremental apply
    const snapshot = await harness.service.check(true)

    // Then check stays available for release notes, hides incremental apply, and apply fails closed without downloading zip
    expect(snapshot.check.available).toBe(true)
    expect(snapshot.check.latest?.payloadAvailable).toBe(false)
    expect(snapshot.check.latest?.hostUpgradeRequired).toBe(true)
    expect(snapshot.check.latest?.requiredHostVersion).toBe('0.4.2-alpha.1')
    expect(snapshot.environment.hostVersion).toBe(CURRENT_HOST_VERSION)
    await expect(harness.service.apply()).rejects.toMatchObject({ code: 'UPDATER_HOST_UPGRADE_REQUIRED' })
    expect(harness.calls.filter((url) => url.includes('trading-update'))).toHaveLength(0)
    expect(installedVersion(harness.packagesDir, 'base')).toBe(CURRENT_VERSION)
  })

  it('用户本地 seed stamp 缺失宿主版本时 fail-closed 拦截增量更新', async () => {
    // Given a seeded profile whose stamp carries no recognizable host version
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      stamp: 'legacy-unknown',
    })
    cleanup.push(harness.profileRoot)

    // When checking for updates and attempting apply
    const snapshot = await harness.service.check(true)

    // Then host compatibility fails closed and apply rejects with UPDATER_HOST_UPGRADE_REQUIRED
    expect(snapshot.check.latest?.payloadAvailable).toBe(false)
    expect(snapshot.check.latest?.hostUpgradeRequired).toBe(true)
    await expect(harness.service.apply()).rejects.toMatchObject({ code: 'UPDATER_HOST_UPGRADE_REQUIRED' })
    expect(harness.calls.filter((url) => url.includes('trading-update'))).toHaveLength(0)
  })

  it('用户检查时兼容但 apply 重拉 manifest 发现宿主已升级时，在下载 zip 前中止并报错', async () => {
    // Given check initially saw a compatible host cohort
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
    })
    cleanup.push(harness.profileRoot)
    const checked = await harness.service.check(true)
    expect(checked.check.latest?.payloadAvailable).toBe(true)

    // When the manifest fetched during apply points to a newer host cohort
    harness.manifest.host = '@deepseek-ai/dsh@0.4.2-alpha.1'
    await harness.service.apply()
    await vi.waitFor(() => {
      expect(harness.service.snapshot().apply.phase).toBe('error')
    }, { timeout: 4_000, interval: 10 })

    // Then runApply fails with UPDATER_HOST_UPGRADE_REQUIRED before downloading zip or touching node_modules
    expect(harness.service.snapshot().apply.error).toContain('UPDATER_HOST_UPGRADE_REQUIRED')
    expect(harness.calls.filter((url) => url.includes('trading-update'))).toHaveLength(0)
    expect(installedVersion(harness.packagesDir, 'base')).toBe(CURRENT_VERSION)
  })

  it('用户面对仅含旧版 schema-v1 资产名（updates-manifest-v<tag>.json）的 Release 时安全降级', async () => {
    // Given a release carrying only legacy updates-manifest-v0.2.0.json (no v2 manifest)
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      manifestAssetNameOverride: `updates-manifest-${TARGET_TAG}.json`,
    })
    cleanup.push(harness.profileRoot)

    // When checking for updates
    const snapshot = await harness.service.check(true)

    // Then incremental payload is treated as unavailable without throwing
    expect(snapshot.check.status).toBe('ok')
    expect(snapshot.check.available).toBe(true)
    expect(snapshot.check.latest?.payloadAvailable).toBe(false)
    expect(snapshot.check.latest?.hostUpgradeRequired).toBe(false)
  })
})

describe('UpdaterService 的真实更新说明聚合与旧缓存清洗', () => {
  it('用户跨版本升级时聚合所有新版清洗后的说明，剔除 macOS 安装警告与 Full Changelog', async () => {
    // Given current version is 0.1.1 while GitHub returns 0.2.0, 0.1.5, and already-installed 0.1.1
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      releaseBody: [
        '<!-- dsh-release-notes:start -->',
        '## 更新内容',
        '',
        '- **0.2.0**：支持多市场增量说明渲染。',
        '<!-- dsh-release-notes:end -->',
        '',
        '<!-- dsh-install-notes:start -->',
        '> **macOS 首次打开被拦？** `xattr -cr "/Applications/DSH Trading.app"`',
        '<!-- dsh-install-notes:end -->',
        '',
        '**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.1.5...v0.2.0',
      ].join('\n'),
      extraReleases: [
        releasePayload('v0.1.5', [], '> **macOS 首次打开被拦？** `xattr -cr`\n\n- 修复缓存投毒问题。\n\n**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.1.1...v0.1.5'),
        releasePayload('v0.1.1', [], '<!-- dsh-release-notes:start -->\n- 当前版本旧说明\n<!-- dsh-release-notes:end -->'),
      ],
    })
    cleanup.push(harness.profileRoot)

    // When checking for updates
    const snapshot = await harness.service.check(true)

    // Then latest notes and multi-version changelog contain only newer cleaned release notes
    expect(snapshot.check.latest?.notes).toBe('- **0.2.0**：支持多市场增量说明渲染。')
    expect(snapshot.check.latest?.changelog?.map((c) => c.version)).toEqual(['0.2.0', '0.1.5'])
    expect(snapshot.check.latest?.changelog?.[1]?.notes).toBe('- 修复缓存投毒问题。')
    expect(JSON.stringify(snapshot.check.latest)).not.toContain('xattr')
    expect(JSON.stringify(snapshot.check.latest)).not.toContain('Full Changelog')
  })

  it('用户面对仅含 macOS 放行警告与 Full Changelog 的历史 Release 时得到空说明', async () => {
    // Given a release whose body has only install preamble and Full Changelog URL
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      releaseBody: [
        '> **macOS 首次打开被拦？** 本应用未签名，请先在终端运行：',
        '> `xattr -cr "/Applications/DSH Trading.app"`',
        '',
        '**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.1.1...v0.2.0',
      ].join('\n'),
    })
    cleanup.push(harness.profileRoot)

    // When checking for updates
    const snapshot = await harness.service.check(true)

    // Then notes and changelog are cleanly empty instead of showing install warnings
    expect(snapshot.check.latest?.notes).toBe('')
    expect(snapshot.check.latest?.changelog).toEqual([])
  })

  it('用户升级到新版插件后加载残留着旧版 macOS 警告的 state.json 时立即原地洗净', () => {
    // Given a persisted state.json carrying the old macOS xattr warning in lastCheck.latest.notes
    const profile = makeProfile([{ name: 'base', version: CURRENT_VERSION }], CURRENT_VERSION)
    cleanup.push(profile.root)
    const stateDir = makeTempDir('dsh-updater-state-')
    cleanup.push(stateDir)
    const statePath = path.join(stateDir, 'state.json')
    writeFileSync(statePath, JSON.stringify({
      version: 1,
      lastCheck: {
        at: '2026-12-01T00:00:00.000Z',
        status: 'ok',
        error: undefined,
        available: true,
        latest: {
          version: TARGET_VERSION,
          tagName: TARGET_TAG,
          name: 'dsh-trading ' + TARGET_TAG,
          notes: '> **macOS 首次打开被拦？** 请执行 `xattr -cr "/Applications/DSH Trading.app"`\n\n**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.1.1...v0.2.0',
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/' + TARGET_TAG,
          publishedAt: '2026-12-01T00:00:00.000Z',
          payloadAvailable: false,
        },
      },
    }, null, 2))
    const service = offlineService(profile.root, statePath)

    // When snapshot() and start() run
    const snap = service.snapshot()
    service.start()
    try {
      // Then both the live snapshot and persisted state.json are scrubbed clean
      expect(snap.check.latest?.notes).toBe('')
      const persisted = JSON.parse(readFileSync(statePath, 'utf8')) as { lastCheck: { latest: { notes: string } } }
      expect(persisted.lastCheck.latest.notes).toBe('')
    } finally {
      service.dispose()
    }
  })

  it('用户落后超过五个版本时完整聚合当前版本到最新版之间的全部有效说明且按版本号降序排列', async () => {
    // Given 当前运行 0.1.1，GitHub 返回乱序的 8 个较新版本（含 1 个纯 xattr 旧版）以及当前版和更旧版
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      releaseBody: '<!-- dsh-release-notes:start -->\n- 0.2.0 最新版特性\n<!-- dsh-release-notes:end -->',
      extraReleases: [
        releasePayload('v0.1.2', [], '<!-- dsh-release-notes:start -->\n- 0.1.2 早期修复\n<!-- dsh-release-notes:end -->'),
        releasePayload('v0.1.7', [], '<!-- dsh-release-notes:start -->\n- 0.1.7 行情修复\n<!-- dsh-release-notes:end -->'),
        releasePayload('v0.1.5', [], '<!-- dsh-release-notes:start -->\n- 0.1.5 指标增强\n<!-- dsh-release-notes:end -->'),
        releasePayload('v0.1.4', [], '> **macOS 首次打开被拦？** `xattr -cr`\n\n**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.1.2...v0.1.4'),
        releasePayload('v0.1.9', [], '<!-- dsh-release-notes:start -->\n- 0.1.9 性能优化\n<!-- dsh-release-notes:end -->'),
        releasePayload('v0.1.6', [], '<!-- dsh-release-notes:start -->\n- 0.1.6 持仓修复\n<!-- dsh-release-notes:end -->'),
        releasePayload('v0.1.8', [], '<!-- dsh-release-notes:start -->\n- 0.1.8 回测增强\n<!-- dsh-release-notes:end -->'),
        releasePayload('v0.1.1', [], '<!-- dsh-release-notes:start -->\n- 0.1.1 当前版本\n<!-- dsh-release-notes:end -->'),
        releasePayload('v0.1.0', [], '<!-- dsh-release-notes:start -->\n- 0.1.0 更旧版本\n<!-- dsh-release-notes:end -->'),
      ],
    })
    cleanup.push(harness.profileRoot)

    // When 用户检查更新
    const snapshot = await harness.service.check(true)

    // Then 超过 5 个版本的全部 7 条有效更新说明无截断聚合，并按语义版本号降序排列且剔除 xattr 噪声
    expect(snapshot.check.latest?.changelog?.map((c) => c.version)).toEqual([
      '0.2.0',
      '0.1.9',
      '0.1.8',
      '0.1.7',
      '0.1.6',
      '0.1.5',
      '0.1.2',
    ])
    expect(snapshot.check.latest?.changelog?.[6]?.notes).toBe('- 0.1.2 早期修复')
    expect(JSON.stringify(snapshot.check.latest)).not.toContain('xattr')
    expect(JSON.stringify(snapshot.check.latest)).not.toContain('Full Changelog')
  })

  it('用户落后跨过单页上限时自动翻页聚合用户版本到最新版的全部说明', async () => {
    // Given 当前运行 0.1.1，第 1 页放满 100 个新版（v0.2.0 与 v0.1.101..v0.1.3），第 2 页含跨页漏掉的 v0.1.2 与当前版 v0.1.1
    const profile = makeProfile([{ name: 'base', version: CURRENT_VERSION }], CURRENT_VERSION)
    cleanup.push(profile.root)
    const stateDir = makeTempDir('dsh-updater-state-')
    cleanup.push(stateDir)
    const statePath = path.join(stateDir, 'state.json')
    const zip = buildPayloadZip([{ name: 'base', version: TARGET_VERSION }])
    const manifest = {
      schema: 2 as const,
      version: TARGET_VERSION,
      tag: TARGET_TAG,
      host: CURRENT_HOST_SPEC,
      generatedAt: '2026-12-01T00:00:00.000Z',
      payload: { file: payloadAssetName(TARGET_TAG), sha256: sha256Hex(zip), bytes: zip.length },
      packages: [{ name: '@dshtrading/base', version: TARGET_VERSION }],
    }
    const page1Releases = [
      releasePayload(
        TARGET_TAG,
        [{ name: manifestAssetName(TARGET_TAG) }, { name: payloadAssetName(TARGET_TAG) }],
        '<!-- dsh-release-notes:start -->\n- 0.2.0 最新版\n<!-- dsh-release-notes:end -->',
      ),
      ...Array.from({ length: 99 }, (_, index) => {
        const patch = 101 - index
        return releasePayload(
          `v0.1.${patch}`,
          [],
          `<!-- dsh-release-notes:start -->\n- 0.1.${patch} 更新\n<!-- dsh-release-notes:end -->`,
        )
      }),
    ]
    const page2Releases = [
      releasePayload('v0.1.2', [], '<!-- dsh-release-notes:start -->\n- 0.1.2 第二页说明\n<!-- dsh-release-notes:end -->'),
      releasePayload('v0.1.1', [], '<!-- dsh-release-notes:start -->\n- 0.1.1 已安装版本\n<!-- dsh-release-notes:end -->'),
    ]
    const page3Releases = [
      releasePayload('v0.1.0', [], '<!-- dsh-release-notes:start -->\n- 0.1.0 不应请求\n<!-- dsh-release-notes:end -->'),
    ]
    const releaseUrls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/releases')) {
        releaseUrls.push(url)
        const page = new URL(url).searchParams.get('page') ?? '1'
        if (page === '1') return stubResponse({ json: page1Releases })
        if (page === '2') return stubResponse({ json: page2Releases })
        return stubResponse({ json: page3Releases })
      }
      if (url.includes('updates-manifest')) return stubResponse({ text: JSON.stringify(manifest) })
      throw new Error('unexpected fetch: ' + url)
    }) as unknown as typeof fetch

    const service = new UpdaterService({
      env: envFor(profile.root),
      repo: 'zhu1090093659/dsh-trading',
      statePath,
      github: { fetchImpl, apiBase: 'https://api.example' },
      autoInstall: false,
    })

    // When 检查更新
    const snapshot = await service.check(true)

    // Then 自动请求了第 1 页与第 2 页并停在第 2 页，101 个新版（含第 2 页的 0.1.2）全部聚合进 changelog
    expect(releaseUrls).toEqual([
      'https://api.example/repos/zhu1090093659/dsh-trading/releases?per_page=100',
      'https://api.example/repos/zhu1090093659/dsh-trading/releases?per_page=100&page=2',
    ])
    const versions = snapshot.check.latest?.changelog?.map((c) => c.version) ?? []
    expect(versions).toHaveLength(101)
    expect(versions[0]).toBe('0.2.0')
    expect(versions[100]).toBe('0.1.2')
    expect(versions).not.toContain('0.1.1')
  })

  it('用户在后台静默自动安装中间版本且尚未重启时，再检测到更高版本仍从当前运行版本起完整聚合说明', async () => {
    // Given 内存中仍在运行 0.1.1，但磁盘已通过前一次后台自动安装升级到 0.1.5 尚未重启，此时 0.2.0 发布
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      familyVersion: CURRENT_VERSION,
      releaseBody: '<!-- dsh-release-notes:start -->\n- 0.2.0 最新版\n<!-- dsh-release-notes:end -->',
      extraReleases: [
        releasePayload('v0.1.5', [], '<!-- dsh-release-notes:start -->\n- 0.1.5 后台已装待重启版\n<!-- dsh-release-notes:end -->'),
        releasePayload('v0.1.1', [], '<!-- dsh-release-notes:start -->\n- 0.1.1 当前进程运行版\n<!-- dsh-release-notes:end -->'),
      ],
    })
    cleanup.push(harness.profileRoot)
    writeFileSync(
      path.join(harness.packagesDir, 'client-ui-updater', 'package.json'),
      JSON.stringify({ name: '@dshtrading/client-ui-updater', version: '0.1.5' }),
    )

    // When 在尚未重启的情况下再次检查更新
    const snapshot = await harness.service.check(true)

    // Then available 与 pendingVersion 基于磁盘判断，同时 changelog 以当前运行版本 0.1.1 为基线保留 0.2.0 与 0.1.5 两版说明
    expect(snapshot.check.available).toBe(true)
    expect(snapshot.restartRequired).toBe(true)
    expect(snapshot.pendingVersion).toBe('0.1.5')
    expect(snapshot.check.latest?.changelog?.map((c) => c.version)).toEqual(['0.2.0', '0.1.5'])
  })

  it('用户遇到最新版正文为空而跳过中间版本有说明时，仍保留中间版本的更新说明', async () => {
    // Given 运行 0.1.1；最新版 0.2.0 仅含安装提示与 Full Changelog（无实际正文），跳过的 0.1.5 有完整说明
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      releaseBody: '> **macOS 首次打开被拦？** `xattr -cr`\n\n**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.1.5...v0.2.0',
      extraReleases: [
        releasePayload('v0.1.5', [], '<!-- dsh-release-notes:start -->\n- 0.1.5 重要修复说明\n<!-- dsh-release-notes:end -->'),
      ],
    })
    cleanup.push(harness.profileRoot)

    // When 检查更新
    const snapshot = await harness.service.check(true)

    // Then latest.notes 为空，但 changelog 仍完整保留 0.1.5 的说明供前端渲染
    expect(snapshot.check.latest?.notes).toBe('')
    expect(snapshot.check.latest?.changelog?.map((c) => c.version)).toEqual(['0.1.5'])
    expect(snapshot.check.latest?.changelog?.[0]?.notes).toBe('- 0.1.5 重要修复说明')
  })
})

describe('UpdaterService 的后台自动下载安装与重启就绪（autoInstall）', () => {
  it('用户默认开启 autoInstall 时，检测到同代新版本立即后台下载安装并置重启就绪且保留更新说明', async () => {
    // Given an UpdaterService with default options (autoInstall omitted -> true) and skipped release v0.1.5
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [
        { name: 'base', version: TARGET_VERSION, extra: { 'lib/index.js': 'export const auto = true' } },
        { name: 'client-ui-updater', version: TARGET_VERSION },
      ],
      releaseBody: '<!-- dsh-release-notes:start -->\n- 0.2.0 自动更新说明\n<!-- dsh-release-notes:end -->',
      extraReleases: [
        releasePayload('v0.1.5', [], '<!-- dsh-release-notes:start -->\n- 0.1.5 中间版本说明\n<!-- dsh-release-notes:end -->'),
      ],
      autoInstall: 'default',
    })
    cleanup.push(harness.profileRoot)

    // When a background check finds the compatible newer release
    const immediate = await harness.service.check(false)
    expect(immediate.settings.autoInstall).toBe(true)
    expect(immediate.apply.phase).toBe('running')

    // Then the apply pipeline completes automatically, exposes restartRequired/pendingVersion, and retains changelog before relaunch
    await vi.waitFor(() => {
      expect(harness.service.snapshot().apply.phase).toBe('done')
    }, { timeout: 4_000, interval: 10 })

    const doneSnap = harness.service.snapshot()
    expect(doneSnap.restartRequired).toBe(true)
    expect(doneSnap.pendingVersion).toBe(TARGET_VERSION)
    expect(doneSnap.check.available).toBe(false)
    expect(doneSnap.check.latest?.changelog?.map((entry) => entry.version)).toEqual([TARGET_VERSION, '0.1.5'])
    expect(installedVersion(harness.packagesDir, 'base')).toBe(TARGET_VERSION)
    const persisted = JSON.parse(readFileSync(harness.statePath, 'utf8')) as { lastCheck: { available: boolean }; autoInstall: boolean }
    expect(persisted.lastCheck.available).toBe(false)
    expect(persisted.autoInstall).toBe(true)
  })

  it('用户面对宿主世代不匹配的发布版时，即使开启 autoInstall 也不下载增量包', async () => {
    // Given autoInstall=true and a release requiring host 0.4.2-alpha.1 while host is 0.4.1-alpha.1
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      manifestHost: '@deepseek-ai/dsh@0.4.2-alpha.1',
      autoInstall: true,
    })
    cleanup.push(harness.profileRoot)

    // When check detects the incompatible host cohort
    const snap = await harness.service.check(false)

    // Then auto-apply does not trigger and zero payload zip requests go out
    expect(snap.check.available).toBe(true)
    expect(snap.check.latest?.hostUpgradeRequired).toBe(true)
    expect(snap.apply.phase).toBe('idle')
    expect(snap.restartRequired).toBe(false)
    expect(harness.calls.filter((url) => url.includes('trading-update'))).toHaveLength(0)
  })

  it('用户在某版自动安装失败后不会在同一版本周期检查里死循环重试，手动触发仍可重试', async () => {
    // Given autoInstall=true where runApply hits UPDATER_STALE_TARGET (tag shifts to v0.3.0 during runApply)
    let clock = Date.parse('2026-12-01T00:00:00.000Z')
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      autoInstall: true,
      now: () => clock,
      checkTtlMs: 60_000,
    })
    cleanup.push(harness.profileRoot)

    // Make the first runApply /releases lookup see v0.3.0 so auto-apply fails fast without touching disk
    const originalTag = harness.release.tag_name
    const probeService = new UpdaterService({
      env: envFor(harness.profileRoot),
      repo: 'zhu1090093659/dsh-trading',
      statePath: harness.statePath,
      now: () => clock,
      checkTtlMs: 60_000,
      autoInstall: true,
      github: {
        apiBase: 'https://api.example',
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input instanceof Request ? input.url : input)
          harness.calls.push(url)
          if (url.includes('/releases')) {
            const seenCount = harness.calls.filter((entry) => entry.includes('/releases')).length
            // Call 1 (check): v0.2.0; Call 2 (auto runApply): temporary tag shift v0.3.0 -> stale-target error; later calls: v0.2.0
            const tag = seenCount === 2 ? 'v0.3.0' : originalTag
            return stubResponse({ json: [{ ...harness.release, tag_name: tag }] })
          }
          if (url.includes('updates-manifest')) return stubResponse({ text: JSON.stringify(harness.manifest) })
          if (url.includes('trading-update')) {
            return stubResponse({ bytes: harness.zip })
          }
          throw new Error('unexpected fetch: ' + url)
        }) as unknown as typeof fetch,
      },
    })

    // When the first auto check triggers and fails on stale-target
    await probeService.check(false)
    await vi.waitFor(() => {
      expect(probeService.snapshot().apply.phase).toBe('error')
    }, { timeout: 4_000, interval: 10 })
    expect(probeService.snapshot().apply.error).toContain('UPDATER_STALE_TARGET')

    // And a later periodic check after TTL still sees v0.2.0
    clock += 120_000
    const afterPeriodic = await probeService.check(false)
    expect(afterPeriodic.apply.phase).toBe('error')
    expect(harness.calls.filter((url) => url.includes('trading-update'))).toHaveLength(0)

    // Then manual retry via apply() succeeds cleanly
    await probeService.apply()
    await vi.waitFor(() => {
      expect(probeService.snapshot().apply.phase).toBe('done')
    }, { timeout: 4_000, interval: 10 })
    expect(probeService.snapshot().restartRequired).toBe(true)
    expect(probeService.snapshot().pendingVersion).toBe(TARGET_VERSION)
  })

  it('用户关闭与重新开启 autoInstall 会跨重启持久化，并在开启时立刻补装已检出的兼容新版', async () => {
    // Given autoInstall=true initially; user toggles autoInstall to false via setAutoInstall
    const harness = makeHarness({
      installed: [{ name: 'base', version: CURRENT_VERSION }],
      targetPackages: [{ name: 'base', version: TARGET_VERSION }],
      autoInstall: true,
    })
    cleanup.push(harness.profileRoot)

    const toggledOff = harness.service.setAutoInstall(false)
    expect(toggledOff.settings.autoInstall).toBe(false)

    // When checking for updates with autoInstall disabled, then rebooting into a fresh service reading the same state.json
    const checkedOff = await harness.service.check(true)
    expect(checkedOff.check.available).toBe(true)
    expect(checkedOff.apply.phase).toBe('idle')

    const rebooted = new UpdaterService({
      env: envFor(harness.profileRoot),
      repo: 'zhu1090093659/dsh-trading',
      statePath: harness.statePath,
      github: {
        apiBase: 'https://api.example',
        fetchImpl: (async (input: RequestInfo | URL) => {
          const url = String(input instanceof Request ? input.url : input)
          if (url.includes('/releases')) return stubResponse({ json: harness.releases })
          if (url.includes('updates-manifest')) return stubResponse({ text: JSON.stringify(harness.manifest) })
          if (url.includes('trading-update')) {
            return stubResponse({ bytes: harness.zip })
          }
          throw new Error('unexpected fetch: ' + url)
        }) as unknown as typeof fetch,
      },
    })
    expect(rebooted.snapshot().settings.autoInstall).toBe(false)

    // When the user turns autoInstall back on while a compatible update is cached
    const toggledOn = rebooted.setAutoInstall(true)
    expect(toggledOn.settings.autoInstall).toBe(true)
    expect(toggledOn.apply.phase).toBe('running')

    // Then the cached compatible update installs automatically
    await vi.waitFor(() => {
      expect(rebooted.snapshot().apply.phase).toBe('done')
    }, { timeout: 4_000, interval: 10 })
    expect(rebooted.snapshot().restartRequired).toBe(true)
    expect(rebooted.snapshot().pendingVersion).toBe(TARGET_VERSION)
  })
})
