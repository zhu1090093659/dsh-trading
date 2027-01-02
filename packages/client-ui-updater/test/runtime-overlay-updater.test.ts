import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { discoverEnvironmentFrom } from '../src/environment.js'
import {
  manifestAssetName, parseUpdateManifest, payloadAssetName, pickInstallerAssetUrl, runtimePayloadAssetName,
} from '../src/github.js'
import { validateTarEntryName } from '../src/runtime-overlay-install.js'
import { UpdaterService } from '../src/updater-service.js'

const cleanup: string[] = []
afterEach(() => {
  while (cleanup.length > 0) {
    const dir = cleanup.pop()
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true })
  }
})

function writeFile(target: string, content: string): void {
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content)
}

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function makeRuntimeTarGz(options: { host: string; version?: string; runtimeCompat?: string; extraUnsafeFile?: boolean }): Uint8Array {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-rt-tar-'))
  cleanup.push(root)
  const tree = path.join(root, 'tree')
  writeFile(path.join(tree, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'console.log("host")\n')
  writeFile(path.join(tree, 'profile-trading', 'package.json'), JSON.stringify({ name: 'dsh-profile-trading-web', version: options.version ?? '0.13.0' }))
  writeFile(path.join(tree, 'VERSION.json'), JSON.stringify({
    node: 'v24.22.3',
    host: options.host,
    ...(options.runtimeCompat !== undefined ? { runtimeCompat: options.runtimeCompat } : {}),
    profileHash: 'new-hash',
  }))
  if (options.extraUnsafeFile) {
    writeFile(path.join(tree, 'evil.txt'), 'nope')
  }
  const archive = path.join(root, 'runtime.tar.gz')
  const entries = options.extraUnsafeFile ? ['host', 'profile-trading', 'VERSION.json', 'evil.txt'] : ['host', 'profile-trading', 'VERSION.json']
  execFileSync('tar', ['-czf', archive, '-C', tree, ...entries], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
    shell: process.platform === 'win32',
  })
  return readFileSync(archive)
}

function makeDesktopProfile(options: {
  familyVersion?: string
  appVersion?: string
  shellVersion?: string
  hostVersion?: string
  runtimeCompat?: string
  overlayEnabled?: boolean
  platformKey?: string
  nodeVersion?: string
  shellKind?: 'electron' | 'mygo'
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-overlay-updater-'))
  cleanup.push(root)
  const profileRoot = path.join(root, 'profiles', 'trading-web')
  const overlayDir = path.join(root, 'runtime')
  const statePath = path.join(root, 'trading-updater', 'state.json')
  const bundledRuntimeRoot = path.join(root, 'bundled-runtime')
  const hostEntrypoint = path.join(bundledRuntimeRoot, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const familyVersion = options.familyVersion ?? '0.12.5'
  const appVersion = options.appVersion ?? familyVersion
  const hostVersion = options.hostVersion ?? '0.4.1-alpha.1'
  writeFile(hostEntrypoint, 'console.log("bundled host")\n')
  writeFile(path.join(bundledRuntimeRoot, 'VERSION.json'), JSON.stringify({
    node: 'v24.22.3',
    host: `@deepseek-ai/dsh@${hostVersion}`,
    ...(options.runtimeCompat !== undefined ? { runtimeCompat: options.runtimeCompat } : {}),
    profileHash: 'seed-hash',
  }))
  writeFile(path.join(profileRoot, '.dsh-desktop-seed.json'), JSON.stringify({
    stamp: `v24.22.3 / @deepseek-ai/dsh@${hostVersion} / seed-hash`,
    appVersion,
    seededAt: '2026-12-15T00:00:00.000Z',
  }))
  writeFile(path.join(profileRoot, 'node_modules', '@dshtrading', 'client-ui-updater', 'package.json'), JSON.stringify({
    name: '@dshtrading/client-ui-updater',
    version: familyVersion,
  }))
  const baseEnv: Record<string, string | undefined> = options.overlayEnabled === false
    ? { DSH_DESKTOP_SHELL_KIND: options.shellKind ?? 'mygo' }
    : {
        DSH_DESKTOP_RUNTIME_OVERLAY: '1',
        DSH_DESKTOP_RUNTIME_OVERLAY_DIR: overlayDir,
        DSH_DESKTOP_SHELL_KIND: options.shellKind ?? 'mygo',
      }
  if (options.shellVersion !== undefined) baseEnv.DSH_DESKTOP_SHELL_VERSION = options.shellVersion
  const discover = () => discoverEnvironmentFrom(
    path.join(profileRoot, 'node_modules', '@dshtrading', 'client-ui-updater', 'lib', 'index.js'),
    {
      env: baseEnv,
      platformKey: options.platformKey ?? 'darwin-arm64',
      nodeVersion: options.nodeVersion ?? '24.22.3',
      hostEntrypoint,
    },
  )
  return { root, profileRoot, overlayDir, statePath, bundledRuntimeRoot, hostEntrypoint, env: discover(), discover }
}

function stubResponse(body: { json?: unknown; text?: string; bytes?: Uint8Array }): typeof Response {
  const headers = {
    get: (name: string) => (name.toLowerCase() === 'content-length' && body.bytes !== undefined ? String(body.bytes.length) : null),
  }
  const stream = body.bytes === undefined
    ? undefined
    : new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(body.bytes!)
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

describe('跨宿主运行时覆盖层清单与环境契约', () => {
  it('用户解析携带 runtime 块的 schema-2 清单并按壳类型挑选直链安装包', () => {
    // Given 一份带 runtime 块的 schema-2 清单与含 mygo/electron 资产的 GitHub Release
    const manifestJson = JSON.stringify({
      schema: 2,
      version: '0.13.0',
      tag: 'v0.13.0',
      host: '@deepseek-ai/dsh@0.5.0',
      generatedAt: '2026-12-15T00:00:00.000Z',
      payload: { file: payloadAssetName('v0.13.0'), sha256: 'a'.repeat(64), bytes: 1024 },
      runtime: {
        nodeVersion: 'v24.22.3',
        nodeMajor: 24,
        minNode: '24.0.0',
        targets: {
          'darwin-arm64': { file: runtimePayloadAssetName('v0.13.0', 'darwin-arm64'), sha256: 'b'.repeat(64), bytes: 2048 },
        },
      },
      packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
    })
    const release = {
      tagName: 'v0.13.0',
      version: '0.13.0',
      name: 'dsh-trading v0.13.0',
      notes: '',
      url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
      publishedAt: undefined,
      assets: [
        { name: 'dsh-trading-0.13.0-arm64.dmg', url: 'https://assets.example/mac-arm64.dmg', size: 10 },
        { name: 'dsh-trading-0.13.0-amd64.dmg', url: 'https://assets.example/mac-amd64.dmg', size: 20 },
        { name: 'dsh-trading-setup-0.13.0-amd64.exe', url: 'https://assets.example/win-setup.exe', size: 30 },
      ],
    }

    // When 解析清单、校验 tar 条目路径并选择平台直链
    const parsed = parseUpdateManifest(manifestJson)
    const macArmUrl = pickInstallerAssetUrl(release, 'darwin-arm64', 'mygo')
    const macX64Url = pickInstallerAssetUrl(release, 'darwin-x64', 'mygo')
    const winUrl = pickInstallerAssetUrl(release, 'win32-x64', 'mygo')

    // Then runtime 块完整保留，危险 tar 路径被拒，不同平台命中各自精准安装包
    expect(parsed.runtime?.nodeMajor).toBe(24)
    expect(parsed.runtime?.targets['darwin-arm64']?.file).toBe('runtime-update-v0.13.0-darwin-arm64.tar.gz')
    expect(macArmUrl).toBe('https://assets.example/mac-arm64.dmg')
    expect(macX64Url).toBe('https://assets.example/mac-amd64.dmg')
    expect(winUrl).toBe('https://assets.example/win-setup.exe')
    expect(validateTarEntryName('host/node_modules/@deepseek-ai/dsh/lib/bin.js')).toBe(true)
    expect(validateTarEntryName('./VERSION.json')).toBe(true)
    expect(validateTarEntryName('../escape')).toBe(false)
    expect(validateTarEntryName('/etc/passwd')).toBe(false)
    expect(validateTarEntryName('C:\\evil\\x')).toBe(false)
    expect(validateTarEntryName('unexpected/file')).toBe(false)
  })
})

describe('UpdaterService 跨宿主运行时覆盖层自动升级与守卫', () => {
  it('用户开启自动安装后遇到跨宿主新版，后台流式下载校验解压并写入 pending active.json 待重启生效', async () => {
    // Given 支持运行时覆盖层的桌面环境（已有 v0.12.6 verified 覆盖层）与跨宿主 v0.13.0 发行包
    const fx = makeDesktopProfile({ familyVersion: '0.12.5', hostVersion: '0.4.1-alpha.1', overlayEnabled: true, platformKey: 'darwin-arm64', nodeVersion: '24.22.3' })
    writeFile(path.join(fx.overlayDir, 'active.json'), JSON.stringify({
      schema: 1,
      version: '0.12.6',
      tag: 'v0.12.6',
      host: '@deepseek-ai/dsh@0.4.5',
      nodeMajor: 24,
      minNode: '24.0.0',
      runtimeDir: 'releases/v0.12.6',
      status: 'verified',
      bootAttempts: 0,
      installedAt: '2026-12-10T00:00:00.000Z',
    }))

    const runtimeBytes = makeRuntimeTarGz({ host: '@deepseek-ai/dsh@0.5.0', version: '0.13.0' })
    const runtimeFile = runtimePayloadAssetName('v0.13.0', 'darwin-arm64')
    const manifest = {
      schema: 2 as const,
      version: '0.13.0',
      tag: 'v0.13.0',
      host: '@deepseek-ai/dsh@0.5.0',
      generatedAt: '2026-12-15T00:00:00.000Z',
      payload: { file: payloadAssetName('v0.13.0'), sha256: 'a'.repeat(64), bytes: 10 },
      runtime: {
        nodeVersion: 'v24.22.3',
        nodeMajor: 24,
        minNode: '24.0.0',
        targets: {
          'darwin-arm64': { file: runtimeFile, sha256: sha256Hex(runtimeBytes), bytes: runtimeBytes.length },
        },
      },
      packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
    }
    const release = {
      tag_name: 'v0.13.0',
      name: 'dsh-trading v0.13.0',
      body: '<!-- dsh-release-notes:start -->\n- 升级底层宿主至 0.5.0\n<!-- dsh-release-notes:end -->',
      html_url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
      published_at: '2026-12-15T00:00:00.000Z',
      assets: [
        { name: manifestAssetName('v0.13.0'), browser_download_url: 'https://assets.example/manifest.json', size: 100 },
        { name: payloadAssetName('v0.13.0'), browser_download_url: 'https://assets.example/plugins.zip', size: 10 },
        { name: runtimeFile, browser_download_url: `https://assets.example/${runtimeFile}`, size: runtimeBytes.length },
      ],
    }
    const downloadedUrls: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      downloadedUrls.push(url)
      if (url.includes('/releases')) return stubResponse({ json: [release] })
      if (url.includes('manifest.json')) return stubResponse({ text: JSON.stringify(manifest) })
      if (url.includes(runtimeFile)) return stubResponse({ bytes: runtimeBytes })
      throw new Error('unexpected url: ' + url)
    }) as unknown as typeof fetch

    const service = new UpdaterService({
      env: fx.env,
      repo: 'zhu1090093659/dsh-trading',
      statePath: fx.statePath,
      github: { fetchImpl, apiBase: 'https://api.example' },
      autoInstall: true,
    })

    // When 检查更新命中跨宿主 v0.13.0
    const initial = await service.check(true)
    expect(initial.check.latest?.updateMode).toBe('runtime')
    expect(initial.check.latest?.payloadAvailable).toBe(true)
    expect(initial.apply.phase).toBe('running')
    expect(initial.apply.mode).toBe('runtime')

    await vi.waitFor(() => {
      expect(service.snapshot().apply.phase).toBe('done')
    }, { timeout: 4_000, interval: 10 })

    // Then 覆盖层解压落盘、active.json 保留上一版 previous 且置为 pending、重启就绪且新实例不重复下载
    const done = service.snapshot()
    expect(done.restartRequired).toBe(true)
    expect(done.pendingVersion).toBe('0.13.0')
    expect(done.check.available).toBe(false)
    expect(downloadedUrls.some((u) => u.includes('plugins.zip'))).toBe(false)

    const active = JSON.parse(readFileSync(path.join(fx.overlayDir, 'active.json'), 'utf8')) as {
      status: string; version: string; runtimeDir: string; bootAttempts: number; previous?: { version: string }
    }
    expect(active.status).toBe('pending')
    expect(active.version).toBe('0.13.0')
    expect(active.runtimeDir).toBe('releases/v0.13.0')
    expect(active.bootAttempts).toBe(0)
    expect(active.previous?.version).toBe('0.12.6')
    expect(existsSync(path.join(fx.overlayDir, 'releases', 'v0.13.0', 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'))).toBe(true)
    expect(existsSync(path.join(fx.overlayDir, 'staging'))).toBe(true)

    const reloaded = new UpdaterService({
      env: fx.env,
      repo: 'zhu1090093659/dsh-trading',
      statePath: fx.statePath,
      github: { fetchImpl, apiBase: 'https://api.example' },
      autoInstall: true,
    })
    expect(reloaded.snapshot().restartRequired).toBe(true)
    expect(reloaded.snapshot().pendingVersion).toBe('0.13.0')
    expect(reloaded.snapshot().check.available).toBe(false)
  })

  it('用户在旧版桌面壳或 Node 主版本不兼容时自动 fail-closed 并暴露精准安装包直链', async () => {
    // Given 旧桌面壳（无 DSH_DESKTOP_RUNTIME_OVERLAY 握手）与 Node 26 跨主版本新版
    const oldShell = makeDesktopProfile({ overlayEnabled: false, platformKey: 'darwin-arm64', shellKind: 'mygo' })
    const nodeMismatch = makeDesktopProfile({ overlayEnabled: true, platformKey: 'darwin-arm64', nodeVersion: '24.22.3' })

    const runtimeFile = runtimePayloadAssetName('v0.13.0', 'darwin-arm64')
    const makeFetch = (nodeMajor: number) => (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/releases')) {
        return stubResponse({
          json: [{
            tag_name: 'v0.13.0',
            name: 'dsh-trading v0.13.0',
            body: '- 宿主升级',
            html_url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
            assets: [
              { name: manifestAssetName('v0.13.0'), browser_download_url: 'https://assets.example/manifest.json', size: 100 },
              { name: runtimeFile, browser_download_url: `https://assets.example/${runtimeFile}`, size: 1024 },
              { name: 'dsh-trading-0.13.0-arm64.dmg', browser_download_url: 'https://assets.example/dsh-trading-0.13.0.dmg', size: 2048 },
            ],
          }],
        })
      }
      return stubResponse({
        text: JSON.stringify({
          schema: 2,
          version: '0.13.0',
          tag: 'v0.13.0',
          host: '@deepseek-ai/dsh@0.5.0',
          generatedAt: '2026-12-15T00:00:00.000Z',
          payload: { file: payloadAssetName('v0.13.0'), sha256: 'a'.repeat(64), bytes: 10 },
          runtime: {
            nodeVersion: `v${nodeMajor}.0.0`,
            nodeMajor,
            minNode: `${nodeMajor}.0.0`,
            targets: { 'darwin-arm64': { file: runtimeFile, sha256: 'c'.repeat(64), bytes: 1024 } },
          },
          packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
        }),
      })
    }) as unknown as typeof fetch

    const svcOldShell = new UpdaterService({
      env: oldShell.env, repo: 'zhu1090093659/dsh-trading', statePath: oldShell.statePath,
      github: { fetchImpl: makeFetch(24), apiBase: 'https://api.example' }, autoInstall: true,
    })
    const svcNodeMismatch = new UpdaterService({
      env: nodeMismatch.env, repo: 'zhu1090093659/dsh-trading', statePath: nodeMismatch.statePath,
      github: { fetchImpl: makeFetch(26), apiBase: 'https://api.example' }, autoInstall: true,
    })

    // When 分别执行检查更新并尝试触发 apply
    const snapOld = await svcOldShell.check(true)
    const snapNode = await svcNodeMismatch.check(true)

    // Then 两者均拦截应用内安装、准确标记 manualReason、提供精准安装包直链并拒绝 apply
    expect(snapOld.check.latest?.payloadAvailable).toBe(false)
    expect(snapOld.check.latest?.manualReason).toBe('shell_unsupported')
    expect(snapOld.check.latest?.installerUrl).toBe('https://assets.example/dsh-trading-0.13.0.dmg')
    expect(snapOld.apply.phase).toBe('idle')
    await expect(svcOldShell.apply()).rejects.toThrow(/requires host 0\.5\.0/)

    expect(snapNode.check.latest?.payloadAvailable).toBe(false)
    expect(snapNode.check.latest?.manualReason).toBe('node_upgrade')
    expect(snapNode.apply.phase).toBe('idle')
    await expect(svcNodeMismatch.apply()).rejects.toThrow(/requires host 0\.5\.0/)
  })

  it('用户下载到含非法顶层条目的运行时压缩包时校验拦截且不写坏 active.json', async () => {
    // Given 一个 sha256 匹配但包含非白名单顶层文件 evil.txt 的压缩包
    const fx = makeDesktopProfile({ overlayEnabled: true, platformKey: 'darwin-arm64', nodeVersion: '24.22.3' })
    const badBytes = makeRuntimeTarGz({ host: '@deepseek-ai/dsh@0.5.0', extraUnsafeFile: true })
    const runtimeFile = runtimePayloadAssetName('v0.13.0', 'darwin-arm64')
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/releases')) {
        return stubResponse({
          json: [{
            tag_name: 'v0.13.0',
            name: 'dsh-trading v0.13.0',
            body: '- 宿主升级',
            html_url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
            assets: [
              { name: manifestAssetName('v0.13.0'), browser_download_url: 'https://assets.example/manifest.json', size: 100 },
              { name: runtimeFile, browser_download_url: `https://assets.example/${runtimeFile}`, size: badBytes.length },
            ],
          }],
        })
      }
      if (url.includes('manifest.json')) {
        return stubResponse({
          text: JSON.stringify({
            schema: 2,
            version: '0.13.0',
            tag: 'v0.13.0',
            host: '@deepseek-ai/dsh@0.5.0',
            generatedAt: '2026-12-15T00:00:00.000Z',
            payload: { file: payloadAssetName('v0.13.0'), sha256: 'a'.repeat(64), bytes: 10 },
            runtime: {
              nodeVersion: 'v24.22.3',
              nodeMajor: 24,
              minNode: '24.0.0',
              targets: { 'darwin-arm64': { file: runtimeFile, sha256: sha256Hex(badBytes), bytes: badBytes.length } },
            },
            packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
          }),
        })
      }
      return stubResponse({ bytes: badBytes })
    }) as unknown as typeof fetch

    const service = new UpdaterService({
      env: fx.env, repo: 'zhu1090093659/dsh-trading', statePath: fx.statePath,
      github: { fetchImpl, apiBase: 'https://api.example' }, autoInstall: false,
    })

    // When 检查并手动点击立即更新
    await service.check(true)
    await service.apply()
    await vi.waitFor(() => {
      expect(service.snapshot().apply.phase).toBe('error')
    }, { timeout: 4_000, interval: 10 })

    // Then 校验阶段拒绝解包、返回 UPDATER_PAYLOAD_CORRUPT 且不写入 active.json
    expect(service.snapshot().apply.error).toContain('UPDATER_PAYLOAD_CORRUPT')
    expect(existsSync(path.join(fx.overlayDir, 'active.json'))).toBe(false)
  })

  it('用户遇到同宿主且 runtimeCompat 一致的新版时继续走轻量插件增量通道', async () => {
    // Given 本机 VERSION.json 经 hostEntrypoint 发现且与新版清单同宿主、同 runtimeCompat
    const compat = 'a'.repeat(64)
    const fx = makeDesktopProfile({
      familyVersion: '0.14.0',
      appVersion: '0.14.0',
      shellVersion: '0.14.0',
      hostVersion: '0.4.1-alpha.1',
      runtimeCompat: compat,
      overlayEnabled: true,
    })
    const runtimeFile = runtimePayloadAssetName('v0.14.1', 'darwin-arm64')
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/releases')) {
        return stubResponse({
          json: [{
            tag_name: 'v0.14.1',
            name: 'dsh-trading v0.14.1',
            body: '- 插件修复',
            html_url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.14.1',
            assets: [
              { name: manifestAssetName('v0.14.1'), browser_download_url: 'https://assets.example/manifest.json', size: 100 },
              { name: payloadAssetName('v0.14.1'), browser_download_url: 'https://assets.example/plugins.zip', size: 10 },
              { name: runtimeFile, browser_download_url: `https://assets.example/${runtimeFile}`, size: 2048 },
            ],
          }],
        })
      }
      return stubResponse({
        text: JSON.stringify({
          schema: 2,
          version: '0.14.1',
          tag: 'v0.14.1',
          host: '@deepseek-ai/dsh@0.4.1-alpha.1',
          runtimeCompat: compat,
          generatedAt: '2026-12-31T00:00:00.000Z',
          payload: { file: payloadAssetName('v0.14.1'), sha256: 'c'.repeat(64), bytes: 10 },
          runtime: {
            nodeVersion: 'v24.22.3',
            nodeMajor: 24,
            minNode: '24.0.0',
            targets: { 'darwin-arm64': { file: runtimeFile, sha256: 'd'.repeat(64), bytes: 2048 } },
          },
          packages: [{ name: '@dshtrading/base', version: '0.14.1' }],
        }),
      })
    }) as unknown as typeof fetch

    const service = new UpdaterService({
      env: fx.env, repo: 'zhu1090093659/dsh-trading', statePath: fx.statePath,
      github: { fetchImpl, apiBase: 'https://api.example' }, autoInstall: false,
    })

    // When 执行检查更新
    const snap = await service.check(true)

    // Then 走轻量 plugins 通道而非 runtime 覆盖层
    expect(fx.env.runtimeCompat).toBe(compat)
    expect(snap.environment.runtimeCompat).toBe(compat)
    expect(snap.check.latest?.updateMode).toBe('plugins')
    expect(snap.check.latest?.payloadAvailable).toBe(true)
    expect(snap.check.latest?.hostUpgradeRequired).toBe(false)
    expect(snap.check.latest?.runtimeUpgradeRequired).toBe(false)
  })

  it('用户遇到同宿主但 runtimeCompat 变化的新版时切换至运行时覆盖层并拦截包内指纹篡改', async () => {
    // Given 同宿主版本但 runtimeCompat 不同，先给一个指纹不符的压缩包，再给正确指纹压缩包
    const compatOld = '1'.repeat(64)
    const compatNew = '2'.repeat(64)
    const fx = makeDesktopProfile({
      familyVersion: '0.13.5',
      appVersion: '0.13.5',
      shellVersion: '0.13.5',
      hostVersion: '0.4.1-alpha.1',
      runtimeCompat: compatOld,
      overlayEnabled: true,
    })
    const tamperedBytes = makeRuntimeTarGz({ host: '@deepseek-ai/dsh@0.4.1-alpha.1', version: '0.14.1', runtimeCompat: '3'.repeat(64) })
    const validBytes = makeRuntimeTarGz({ host: '@deepseek-ai/dsh@0.4.1-alpha.1', version: '0.14.1', runtimeCompat: compatNew })
    let serveValid = false
    const runtimeFile = runtimePayloadAssetName('v0.14.1', 'darwin-arm64')
    const downloaded: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      downloaded.push(url)
      const bytes = serveValid ? validBytes : tamperedBytes
      if (url.includes('/releases')) {
        return stubResponse({
          json: [{
            tag_name: 'v0.14.1',
            name: 'dsh-trading v0.14.1',
            body: '- 恢复 MCP 连接器与 IM 机器人',
            html_url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.14.1',
            assets: [
              { name: manifestAssetName('v0.14.1'), browser_download_url: 'https://assets.example/manifest.json', size: 100 },
              { name: payloadAssetName('v0.14.1'), browser_download_url: 'https://assets.example/plugins.zip', size: 10 },
              { name: runtimeFile, browser_download_url: `https://assets.example/${runtimeFile}`, size: bytes.length },
            ],
          }],
        })
      }
      if (url.includes('manifest.json')) {
        return stubResponse({
          text: JSON.stringify({
            schema: 2,
            version: '0.14.1',
            tag: 'v0.14.1',
            host: '@deepseek-ai/dsh@0.4.1-alpha.1',
            runtimeCompat: compatNew,
            generatedAt: '2026-12-31T00:00:00.000Z',
            payload: { file: payloadAssetName('v0.14.1'), sha256: 'a'.repeat(64), bytes: 10 },
            runtime: {
              nodeVersion: 'v24.22.3',
              nodeMajor: 24,
              minNode: '24.0.0',
              targets: { 'darwin-arm64': { file: runtimeFile, sha256: sha256Hex(bytes), bytes: bytes.length } },
            },
            packages: [{ name: '@dshtrading/base', version: '0.14.1' }],
          }),
        })
      }
      return stubResponse({ bytes })
    }) as unknown as typeof fetch

    const service = new UpdaterService({
      env: fx.env, repo: 'zhu1090093659/dsh-trading', statePath: fx.statePath,
      github: { fetchImpl, apiBase: 'https://api.example' }, autoInstall: false,
    })

    // When 首次下载包内 VERSION.json runtimeCompat 不符的运行时包
    const snap = await service.check(true)
    expect(snap.check.latest?.updateMode).toBe('runtime')
    expect(snap.check.latest?.hostUpgradeRequired).toBe(false)
    expect(snap.check.latest?.runtimeUpgradeRequired).toBe(true)
    await service.apply()
    await vi.waitFor(() => {
      expect(service.snapshot().apply.phase).toBe('error')
    }, { timeout: 4_000, interval: 10 })
    expect(service.snapshot().apply.error).toContain('UPDATER_PAYLOAD_CORRUPT')
    expect(existsSync(path.join(fx.overlayDir, 'active.json'))).toBe(false)

    // And 当重新下载正确 runtimeCompat 的运行时包
    serveValid = true
    await service.apply()
    await vi.waitFor(() => {
      expect(service.snapshot().apply.phase).toBe('done')
    }, { timeout: 4_000, interval: 10 })

    // Then 跳过 plugins.zip 并持久化带 runtimeCompat 的 pending active.json
    expect(downloaded.some((u) => u.includes('plugins.zip'))).toBe(false)
    const active = JSON.parse(readFileSync(path.join(fx.overlayDir, 'active.json'), 'utf8')) as {
      status: string; version: string; runtimeCompat?: string
    }
    expect(active.status).toBe('pending')
    expect(active.version).toBe('0.14.1')
    expect(active.runtimeCompat).toBe(compatNew)
    expect(service.snapshot().restartRequired).toBe(true)
    expect(service.snapshot().pendingVersion).toBe('0.14.1')
    expect(service.snapshot().check.available).toBe(false)
  })

  it('用户旧壳已增量升至 v0.14.1 插件时，绕过旧 TTL 自动执行同版本运行时自愈并在重启后收敛', async () => {
    // Given v0.13.5 壳运行 v0.14.1 插件、VERSION.json 无 runtimeCompat、state.json 在 TTL 内且未标 runtimeCompatChecked
    const compatNew = 'b'.repeat(64)
    const nowMs = Date.parse('2026-12-31T02:00:00.000Z')
    const fx = makeDesktopProfile({
      familyVersion: '0.14.1',
      appVersion: '0.13.5',
      shellVersion: '0.13.5',
      hostVersion: '0.4.1-alpha.1',
      overlayEnabled: true,
    })
    writeFile(fx.statePath, JSON.stringify({
      version: 1,
      lastCheck: {
        at: '2026-12-31T01:55:00.000Z',
        status: 'ok',
        error: undefined,
        available: false,
        latest: {
          version: '0.14.1',
          tagName: 'v0.14.1',
          name: 'dsh-trading v0.14.1',
          notes: '- 修复运行时覆盖层检测',
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.14.1',
          publishedAt: '2026-12-31T01:00:00.000Z',
          payloadAvailable: true,
          updateMode: 'plugins',
          requiredHostVersion: '0.4.1-alpha.1',
        },
      },
    }))
    const runtimeBytes = makeRuntimeTarGz({ host: '@deepseek-ai/dsh@0.4.1-alpha.1', version: '0.14.1', runtimeCompat: compatNew })
    const runtimeFile = runtimePayloadAssetName('v0.14.1', 'darwin-arm64')
    let runtimeDownloads = 0
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/releases')) {
        return stubResponse({
          json: [{
            tag_name: 'v0.14.1',
            name: 'dsh-trading v0.14.1',
            body: '- 修复运行时覆盖层检测',
            html_url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.14.1',
            assets: [
              { name: manifestAssetName('v0.14.1'), browser_download_url: 'https://assets.example/manifest.json', size: 100 },
              { name: runtimeFile, browser_download_url: `https://assets.example/${runtimeFile}`, size: runtimeBytes.length },
            ],
          }],
        })
      }
      if (url.includes('manifest.json')) {
        return stubResponse({
          text: JSON.stringify({
            schema: 2,
            version: '0.14.1',
            tag: 'v0.14.1',
            host: '@deepseek-ai/dsh@0.4.1-alpha.1',
            runtimeCompat: compatNew,
            generatedAt: '2026-12-31T01:00:00.000Z',
            payload: { file: payloadAssetName('v0.14.1'), sha256: 'a'.repeat(64), bytes: 10 },
            runtime: {
              nodeVersion: 'v24.22.3',
              nodeMajor: 24,
              minNode: '24.0.0',
              targets: { 'darwin-arm64': { file: runtimeFile, sha256: sha256Hex(runtimeBytes), bytes: runtimeBytes.length } },
            },
            packages: [{ name: '@dshtrading/base', version: '0.14.1' }],
          }),
        })
      }
      runtimeDownloads += 1
      return stubResponse({ bytes: runtimeBytes })
    }) as unknown as typeof fetch

    const service = new UpdaterService({
      env: fx.env, repo: 'zhu1090093659/dsh-trading', statePath: fx.statePath,
      now: () => nowMs, github: { fetchImpl, apiBase: 'https://api.example' }, autoInstall: true,
    })

    // When 执行非强制检查（仍在 30min TTL 内）
    const checked = await service.check(false)
    expect(checked.apply.phase).toBe('running')
    expect(checked.apply.mode).toBe('runtime')
    await vi.waitFor(() => {
      expect(service.snapshot().apply.phase).toBe('done')
    }, { timeout: 4_000, interval: 10 })

    // Then 立即拉起同版本运行时自愈、不重复下载，并在重启进入 verified 新运行时后完全收敛
    expect(service.snapshot().restartRequired).toBe(true)
    expect(service.snapshot().pendingVersion).toBe('0.14.1')
    expect(service.snapshot().check.available).toBe(false)
    expect(runtimeDownloads).toBe(1)

    const beforeRestart = new UpdaterService({
      env: fx.env, repo: 'zhu1090093659/dsh-trading', statePath: fx.statePath,
      now: () => nowMs, github: { fetchImpl, apiBase: 'https://api.example' }, autoInstall: true,
    })
    expect(beforeRestart.snapshot().restartRequired).toBe(true)
    expect(beforeRestart.snapshot().pendingVersion).toBe('0.14.1')
    expect(beforeRestart.snapshot().check.available).toBe(false)
    await beforeRestart.check(false)
    expect(runtimeDownloads).toBe(1)

    writeFile(path.join(fx.bundledRuntimeRoot, 'VERSION.json'), JSON.stringify({
      node: 'v24.22.3',
      host: '@deepseek-ai/dsh@0.4.1-alpha.1',
      runtimeCompat: compatNew,
      profileHash: 'new-hash',
    }))
    writeFile(path.join(fx.overlayDir, 'active.json'), JSON.stringify({
      schema: 1,
      version: '0.14.1',
      tag: 'v0.14.1',
      host: '@deepseek-ai/dsh@0.4.1-alpha.1',
      runtimeCompat: compatNew,
      nodeMajor: 24,
      minNode: '24.0.0',
      runtimeDir: 'releases/v0.14.1',
      status: 'verified',
      bootAttempts: 0,
      installedAt: '2026-12-31T02:00:00.000Z',
    }))
    const afterRestart = new UpdaterService({
      env: fx.discover(), repo: 'zhu1090093659/dsh-trading', statePath: fx.statePath,
      now: () => nowMs, github: { fetchImpl, apiBase: 'https://api.example' }, autoInstall: true,
    })
    const finalSnap = afterRestart.snapshot()
    expect(finalSnap.restartRequired).toBe(false)
    expect(finalSnap.pendingVersion).toBeUndefined()
    expect(finalSnap.check.available).toBe(false)
    expect(finalSnap.check.latest?.runtimeUpgradeRequired).toBe(false)
  })

  it('用户已装 v0.14.1 完整安装包时即使缺 runtimeCompat 也不触发同版本覆盖层修复', async () => {
    // Given shellVersion 与 familyVersion 同为 0.14.1 且 VERSION.json 未含 runtimeCompat
    const fx = makeDesktopProfile({
      familyVersion: '0.14.1',
      appVersion: '0.14.1',
      shellVersion: '0.14.1',
      hostVersion: '0.4.1-alpha.1',
      overlayEnabled: true,
    })
    const runtimeFile = runtimePayloadAssetName('v0.14.1', 'darwin-arm64')
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/releases')) {
        return stubResponse({
          json: [{
            tag_name: 'v0.14.1',
            name: 'dsh-trading v0.14.1',
            body: '- 完整包',
            html_url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.14.1',
            assets: [
              { name: manifestAssetName('v0.14.1'), browser_download_url: 'https://assets.example/manifest.json', size: 100 },
              { name: runtimeFile, browser_download_url: `https://assets.example/${runtimeFile}`, size: 2048 },
            ],
          }],
        })
      }
      return stubResponse({
        text: JSON.stringify({
          schema: 2,
          version: '0.14.1',
          tag: 'v0.14.1',
          host: '@deepseek-ai/dsh@0.4.1-alpha.1',
          runtimeCompat: 'e'.repeat(64),
          generatedAt: '2026-12-31T01:00:00.000Z',
          payload: { file: payloadAssetName('v0.14.1'), sha256: 'a'.repeat(64), bytes: 10 },
          runtime: {
            nodeVersion: 'v24.22.3',
            nodeMajor: 24,
            minNode: '24.0.0',
            targets: { 'darwin-arm64': { file: runtimeFile, sha256: 'f'.repeat(64), bytes: 2048 } },
          },
          packages: [{ name: '@dshtrading/base', version: '0.14.1' }],
        }),
      })
    }) as unknown as typeof fetch

    const service = new UpdaterService({
      env: fx.env, repo: 'zhu1090093659/dsh-trading', statePath: fx.statePath,
      github: { fetchImpl, apiBase: 'https://api.example' }, autoInstall: true,
    })

    // When 检查更新
    const snap = await service.check(true)

    // Then 不报可用更新、不拉起覆盖层，避免触发 mygo bundled>=overlay supersede 浪费下载
    expect(snap.check.available).toBe(false)
    expect(snap.apply.phase).toBe('idle')
    expect(snap.check.latest?.payloadAvailable).toBe(false)
    expect(snap.check.latest?.manualReason).toBe('runtime_upgrade')
  })

  it('用户在旧壳或缺失运行时资产时遇到同宿主 runtimeCompat 变更，fail-closed 拒绝增量并暴露直链', async () => {
    // Given 旧壳无覆盖层握手与新壳但缺少 runtime 包的两个场景
    const oldShell = makeDesktopProfile({
      familyVersion: '0.13.5',
      hostVersion: '0.4.1-alpha.1',
      runtimeCompat: '1'.repeat(64),
      overlayEnabled: false,
      platformKey: 'darwin-arm64',
    })
    const missingAsset = makeDesktopProfile({
      familyVersion: '0.13.5',
      hostVersion: '0.4.1-alpha.1',
      runtimeCompat: '1'.repeat(64),
      overlayEnabled: true,
      platformKey: 'darwin-arm64',
    })
    const runtimeFile = runtimePayloadAssetName('v0.14.1', 'darwin-arm64')
    const makeFetch = (withRuntime: boolean) => (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/releases')) {
        return stubResponse({
          json: [{
            tag_name: 'v0.14.1',
            name: 'dsh-trading v0.14.1',
            body: '- 运行时变更',
            html_url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.14.1',
            assets: [
              { name: manifestAssetName('v0.14.1'), browser_download_url: 'https://assets.example/manifest.json', size: 100 },
              ...(withRuntime ? [{ name: runtimeFile, browser_download_url: `https://assets.example/${runtimeFile}`, size: 2048 }] : []),
              { name: 'dsh-trading-0.14.1-arm64.dmg', browser_download_url: 'https://assets.example/dsh-trading-0.14.1.dmg', size: 4096 },
            ],
          }],
        })
      }
      return stubResponse({
        text: JSON.stringify({
          schema: 2,
          version: '0.14.1',
          tag: 'v0.14.1',
          host: '@deepseek-ai/dsh@0.4.1-alpha.1',
          runtimeCompat: '2'.repeat(64),
          generatedAt: '2026-12-31T01:00:00.000Z',
          payload: { file: payloadAssetName('v0.14.1'), sha256: 'a'.repeat(64), bytes: 10 },
          ...(withRuntime ? {
            runtime: {
              nodeVersion: 'v24.22.3',
              nodeMajor: 24,
              minNode: '24.0.0',
              targets: { 'darwin-arm64': { file: runtimeFile, sha256: 'c'.repeat(64), bytes: 2048 } },
            },
          } : {}),
          packages: [{ name: '@dshtrading/base', version: '0.14.1' }],
        }),
      })
    }) as unknown as typeof fetch

    const svcOld = new UpdaterService({
      env: oldShell.env, repo: 'zhu1090093659/dsh-trading', statePath: oldShell.statePath,
      github: { fetchImpl: makeFetch(true), apiBase: 'https://api.example' }, autoInstall: true,
    })
    const svcMissing = new UpdaterService({
      env: missingAsset.env, repo: 'zhu1090093659/dsh-trading', statePath: missingAsset.statePath,
      github: { fetchImpl: makeFetch(false), apiBase: 'https://api.example' }, autoInstall: true,
    })

    // When 执行检查更新并尝试 apply
    const snapOld = await svcOld.check(true)
    const snapMissing = await svcMissing.check(true)

    // Then 准确区分 shell_unsupported 与 runtime_upgrade，hostUpgradeRequired 为 false，提供直链且拒绝 apply
    expect(snapOld.check.latest?.payloadAvailable).toBe(false)
    expect(snapOld.check.latest?.hostUpgradeRequired).toBe(false)
    expect(snapOld.check.latest?.runtimeUpgradeRequired).toBe(true)
    expect(snapOld.check.latest?.manualReason).toBe('shell_unsupported')
    expect(snapOld.check.latest?.installerUrl).toBe('https://assets.example/dsh-trading-0.14.1.dmg')
    await expect(svcOld.apply()).rejects.toThrow(/updates runtime components/)

    expect(snapMissing.check.latest?.payloadAvailable).toBe(false)
    expect(snapMissing.check.latest?.hostUpgradeRequired).toBe(false)
    expect(snapMissing.check.latest?.runtimeUpgradeRequired).toBe(true)
    expect(snapMissing.check.latest?.manualReason).toBe('runtime_upgrade')
    await expect(svcMissing.apply()).rejects.toThrow(/updates runtime components/)
  })
})
