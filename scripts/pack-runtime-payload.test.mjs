import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { mergeRuntimeManifests } from './merge-runtime-manifests.mjs'
import { packRuntimePayload } from './pack-runtime-payload.mjs'

const dirs = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function writeFile(target, content) {
  mkdirSync(join(target, '..'), { recursive: true })
  writeFileSync(target, content)
}

function makeRuntimeFixture({ hostPin = '0.4.0', nodeVersion = 'v24.22.3' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pack-runtime-payload-'))
  dirs.push(root)
  const runtimeRoot = join(root, 'runtime')
  const distDir = join(root, 'dist')
  const hostManifest = join(root, 'host-package.json')

  writeFile(hostManifest, JSON.stringify({ name: 'dsh-desktop-host-runtime', dependencies: { '@deepseek-ai/dsh': hostPin } }))
  writeFile(join(runtimeRoot, 'VERSION.json'), JSON.stringify({
    node: 'see .node-version',
    host: `@deepseek-ai/dsh@${hostPin}`,
    profileHash: 'unpruned-hash',
  }))
  for (const plat of ['darwin-arm64', 'win32-x64']) {
    writeFile(join(runtimeRoot, `node-${plat}`, '.node-version'), nodeVersion + '\n')
  }
  // Host entrypoint + per-platform optional packages + source map to verify pruning.
  writeFile(join(runtimeRoot, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), JSON.stringify({
    name: '@deepseek-ai/dsh',
    version: hostPin,
    engines: { node: '>=24.20.0' },
  }))
  writeFile(join(runtimeRoot, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'console.log("dsh")\n')
  writeFile(join(runtimeRoot, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js.map'), '{"mappings":""}\n')
  writeFile(join(runtimeRoot, 'host', 'node_modules', '@img', 'sharp-darwin-arm64', 'package.json'), JSON.stringify({
    name: '@img/sharp-darwin-arm64', os: ['darwin'], cpu: ['arm64'],
  }))
  writeFile(join(runtimeRoot, 'host', 'node_modules', '@img', 'sharp-win32-x64', 'package.json'), JSON.stringify({
    name: '@img/sharp-win32-x64', os: ['win32'], cpu: ['x64'],
  }))
  writeFile(join(runtimeRoot, 'profile-trading', 'package.json'), JSON.stringify({ name: 'dsh-profile-trading-web' }))
  writeFile(join(runtimeRoot, 'profile-trading', 'cordis.patch.yml'), '[]\n')
  writeFile(join(runtimeRoot, 'profile-trading', 'node_modules', '@dshtrading', 'base', 'package.json'), JSON.stringify({
    name: '@dshtrading/base', version: '0.13.0',
  }))
  return { root, runtimeRoot, distDir, hostManifest }
}

describe('pack-runtime-payload and merge-runtime-manifests', () => {
  it('operator packs pruned per-platform runtime tarballs and merges verified targets into updates-manifest-v2', () => {
    // Given a staged multi-platform runtime tree and a base schema-2 update manifest
    const fx = makeRuntimeFixture({ hostPin: '0.4.0', nodeVersion: 'v24.22.3' })
    mkdirSync(fx.distDir, { recursive: true })
    writeFileSync(join(fx.distDir, 'updates-manifest-v2-v0.13.0.json'), JSON.stringify({
      schema: 2,
      version: '0.13.0',
      tag: 'v0.13.0',
      host: '@deepseek-ai/dsh@0.4.0',
      generatedAt: '2026-12-15T00:00:00.000Z',
      payload: { file: 'trading-update-v0.13.0.zip', sha256: 'a'.repeat(64), bytes: 100 },
      packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
    }, null, 2))

    // When packRuntimePayload packs darwin-arm64 and win32-x64 and mergeRuntimeManifests merges them
    const packed = packRuntimePayload({
      tag: 'v0.13.0',
      targets: ['darwin-arm64', 'win32-x64'],
      runtimeRoot: fx.runtimeRoot,
      distDir: fx.distDir,
      hostManifest: fx.hostManifest,
    })
    const merged = mergeRuntimeManifests({
      dir: fx.distDir,
      tag: 'v0.13.0',
      requireTargets: ['darwin-arm64', 'win32-x64'],
    })

    // Then archives are pruned to their target platform, manifest embeds verified runtime targets, and sidecar metas are removed
    expect(packed).toHaveLength(2)
    const macEntries = String(execFileSync('tar', ['-tzf', packed[0].archivePath]))
    expect(macEntries).toContain('host/node_modules/@img/sharp-darwin-arm64/package.json')
    expect(macEntries).not.toContain('sharp-win32-x64')
    expect(macEntries).not.toContain('bin.js.map')

    const updatedManifest = JSON.parse(readFileSync(merged.manifestPath, 'utf8'))
    expect(updatedManifest.schema).toBe(2)
    expect(updatedManifest.runtimeCompat).toMatch(/^[0-9a-f]{64}$/)
    expect(packed[0].meta.runtimeCompat).toBe(updatedManifest.runtimeCompat)
    expect(packed[1].meta.runtimeCompat).toBe(updatedManifest.runtimeCompat)
    const packedStamp = JSON.parse(String(execFileSync('tar', ['-xOzf', packed[0].archivePath, 'VERSION.json'])))
    expect(packedStamp.runtimeCompat).toBe(updatedManifest.runtimeCompat)
    expect(updatedManifest.runtime.nodeVersion).toBe('v24.22.3')
    expect(updatedManifest.runtime.nodeMajor).toBe(24)
    expect(updatedManifest.runtime.minNode).toBe('24.20.0')
    expect(Object.keys(updatedManifest.runtime.targets)).toEqual(['darwin-arm64', 'win32-x64'])
    expect(updatedManifest.runtime.targets['darwin-arm64'].sha256).toBe(packed[0].meta.sha256)
    expect(existsSync(packed[0].metaPath)).toBe(false)
    expect(existsSync(packed[1].metaPath)).toBe(false)
  })

  it('operator fails closed when source runtimeCompat drifts or targets disagree with base manifest', () => {
    // Given a runtime fixture whose VERSION.json carries a stale runtimeCompat fingerprint
    const fx = makeRuntimeFixture({ hostPin: '0.4.0', nodeVersion: 'v24.22.3' })
    writeFileSync(join(fx.runtimeRoot, 'VERSION.json'), JSON.stringify({
      node: 'see .node-version',
      host: '@deepseek-ai/dsh@0.4.0',
      runtimeCompat: '0'.repeat(64),
      profileHash: 'unpruned-hash',
    }))
    expect(() => packRuntimePayload({
      tag: 'v0.13.0',
      targets: ['darwin-arm64'],
      runtimeRoot: fx.runtimeRoot,
      distDir: fx.distDir,
      hostManifest: fx.hostManifest,
    })).toThrow(/runtimeCompat drift/)

    // Given two packed targets and a base manifest with a mismatched runtimeCompat
    const fx2 = makeRuntimeFixture({ hostPin: '0.4.0', nodeVersion: 'v24.22.3' })
    mkdirSync(fx2.distDir, { recursive: true })
    writeFileSync(join(fx2.distDir, 'updates-manifest-v2-v0.13.0.json'), JSON.stringify({
      schema: 2, version: '0.13.0', tag: 'v0.13.0', host: '@deepseek-ai/dsh@0.4.0',
      runtimeCompat: 'f'.repeat(64),
      generatedAt: '2026-12-15T00:00:00.000Z',
      payload: { file: 'trading-update-v0.13.0.zip', sha256: 'a'.repeat(64), bytes: 100 },
      packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
    }))
    const packed = packRuntimePayload({
      tag: 'v0.13.0',
      targets: ['darwin-arm64', 'win32-x64'],
      runtimeRoot: fx2.runtimeRoot,
      distDir: fx2.distDir,
      hostManifest: fx2.hostManifest,
    })
    expect(() => mergeRuntimeManifests({
      dir: fx2.distDir,
      tag: 'v0.13.0',
      requireTargets: ['darwin-arm64', 'win32-x64'],
    })).toThrow(/runtimeCompat mismatch between base manifest/)

    // And when one platform meta disagrees on runtimeCompat
    writeFileSync(join(fx2.distDir, 'updates-manifest-v2-v0.13.0.json'), JSON.stringify({
      schema: 2, version: '0.13.0', tag: 'v0.13.0', host: '@deepseek-ai/dsh@0.4.0',
      generatedAt: '2026-12-15T00:00:00.000Z',
      payload: { file: 'trading-update-v0.13.0.zip', sha256: 'a'.repeat(64), bytes: 100 },
      packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
    }))
    const winMeta = JSON.parse(readFileSync(packed[1].metaPath, 'utf8'))
    winMeta.runtimeCompat = '1'.repeat(64)
    writeFileSync(packed[1].metaPath, JSON.stringify(winMeta, null, 2))
    expect(() => mergeRuntimeManifests({
      dir: fx2.distDir,
      tag: 'v0.13.0',
      requireTargets: ['darwin-arm64', 'win32-x64'],
    })).toThrow(/runtimeCompat disagrees/)
  })

  it('operator fails closed when a required runtime target is missing or tampered on disk', () => {
    // Given a packed darwin-arm64 archive whose bytes are tampered before merge
    const fx = makeRuntimeFixture({ hostPin: '0.4.0' })
    mkdirSync(fx.distDir, { recursive: true })
    writeFileSync(join(fx.distDir, 'updates-manifest-v2-v0.13.0.json'), JSON.stringify({
      schema: 2, version: '0.13.0', tag: 'v0.13.0', host: '@deepseek-ai/dsh@0.4.0',
      generatedAt: '2026-12-15T00:00:00.000Z',
      payload: { file: 'trading-update-v0.13.0.zip', sha256: 'a'.repeat(64), bytes: 100 },
      packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
    }))
    const [mac] = packRuntimePayload({
      tag: 'v0.13.0',
      targets: ['darwin-arm64'],
      runtimeRoot: fx.runtimeRoot,
      distDir: fx.distDir,
      hostManifest: fx.hostManifest,
    })

    // When requiring a missing win32-x64 target
    let missingError = ''
    try {
      mergeRuntimeManifests({ dir: fx.distDir, tag: 'v0.13.0', requireTargets: ['darwin-arm64', 'win32-x64'] })
    } catch (error) {
      missingError = error instanceof Error ? error.message : String(error)
    }

    // And when the archive file is corrupted on disk
    writeFileSync(mac.archivePath, Buffer.from('corrupted'))
    let tamperError = ''
    try {
      mergeRuntimeManifests({ dir: fx.distDir, tag: 'v0.13.0', requireTargets: ['darwin-arm64'] })
    } catch (error) {
      tamperError = error instanceof Error ? error.message : String(error)
    }

    // Then both cases fail closed with explicit diagnostics
    expect(missingError).toContain('required runtime target missing')
    expect(tamperError).toContain('size mismatch')
  })

  it('operator runs merge-runtime-manifests standalone in a clean checkout with no node_modules installed', () => {
    // Given an isolated temp directory containing only merge-runtime-manifests.mjs (no node_modules, no sibling scripts) and three platform artifacts
    const fx = makeRuntimeFixture({ hostPin: '0.4.0', nodeVersion: 'v24.22.3' })
    writeFile(join(fx.runtimeRoot, 'node-darwin-x64', '.node-version'), 'v24.22.3\n')
    mkdirSync(fx.distDir, { recursive: true })
    writeFileSync(join(fx.distDir, 'updates-manifest-v2-v0.13.0.json'), JSON.stringify({
      schema: 2,
      version: '0.13.0',
      tag: 'v0.13.0',
      host: '@deepseek-ai/dsh@0.4.0',
      generatedAt: '2026-12-15T00:00:00.000Z',
      payload: { file: 'trading-update-v0.13.0.zip', sha256: 'a'.repeat(64), bytes: 100 },
      packages: [{ name: '@dshtrading/base', version: '0.13.0' }],
    }, null, 2))
    packRuntimePayload({
      tag: 'v0.13.0',
      targets: ['darwin-arm64', 'darwin-x64', 'win32-x64'],
      runtimeRoot: fx.runtimeRoot,
      distDir: fx.distDir,
      hostManifest: fx.hostManifest,
    })
    const isolated = mkdtempSync(join(tmpdir(), 'merge-standalone-'))
    dirs.push(isolated)
    const standaloneScript = join(isolated, 'merge-runtime-manifests.mjs')
    copyFileSync(fileURLToPath(new URL('./merge-runtime-manifests.mjs', import.meta.url)), standaloneScript)

    // When invoking the standalone script directly via node as github-release does
    execFileSync(process.execPath, [
      standaloneScript,
      '--dir', fx.distDir,
      '--tag', 'v0.13.0',
      '--require-targets', 'darwin-arm64,darwin-x64,win32-x64',
    ], { cwd: isolated, encoding: 'utf8' })

    // Then all three targets merge cleanly without any third-party module resolution
    const merged = JSON.parse(readFileSync(join(fx.distDir, 'updates-manifest-v2-v0.13.0.json'), 'utf8'))
    expect(Object.keys(merged.runtime.targets)).toEqual(['darwin-arm64', 'darwin-x64', 'win32-x64'])
    expect(existsSync(join(fx.distDir, 'runtime-meta-v0.13.0-win32-x64.json'))).toBe(false)
  })

  it('operator packs pre-pruned runtime root with skipPrune without copying or mutating source VERSION.json', () => {
    // Given a pre-pruned runtime tree (e.g. desktop/mygo/resources/runtime) with node/.node-version
    const fx = makeRuntimeFixture({ hostPin: '0.4.0', nodeVersion: 'v24.22.3' })
    writeFile(join(fx.runtimeRoot, 'node', '.node-version'), 'v24.22.3\n')
    const originalStamp = readFileSync(join(fx.runtimeRoot, 'VERSION.json'), 'utf8')

    // When packing with skipPrune=true
    const [packed] = packRuntimePayload({
      tag: 'v0.13.0',
      targets: ['darwin-arm64'],
      runtimeRoot: fx.runtimeRoot,
      distDir: fx.distDir,
      hostManifest: fx.hostManifest,
      skipPrune: true,
    })

    // Then archive contains host/, profile-trading/, and stamped VERSION.json while source VERSION.json is untouched
    const entries = String(execFileSync('tar', ['-tzf', packed.archivePath]))
    expect(entries).toContain('host/node_modules/@deepseek-ai/dsh/lib/bin.js')
    expect(entries).toContain('profile-trading/package.json')
    expect(entries).toContain('VERSION.json')
    const packedStamp = JSON.parse(String(execFileSync('tar', ['-xOzf', packed.archivePath, 'VERSION.json'])))
    expect(packedStamp.node).toBe('v24.22.3')
    expect(packedStamp.runtimeCompat).toMatch(/^[0-9a-f]{64}$/)
    expect(readFileSync(join(fx.runtimeRoot, 'VERSION.json'), 'utf8')).toBe(originalStamp)
  })
})
