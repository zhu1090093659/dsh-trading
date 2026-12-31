import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { packUpdatePayload } from './pack-update-payload.mjs'

const dirs = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeWorkspaceFixture({ hostPin = '0.4.1-alpha.1', runtimeStampHost, pkgVersion = '0.10.2' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'pack-update-payload-'))
  dirs.push(root)
  const vendorDir = join(root, 'vendor')
  const distDir = join(root, 'dist')
  const pkgSrc = join(root, 'pkg-src', 'package')
  const hostManifest = join(root, 'host-package.json')
  const runtimeVersionFile = join(root, 'VERSION.json')
  mkdirSync(vendorDir, { recursive: true })
  mkdirSync(pkgSrc, { recursive: true })
  writeFileSync(join(pkgSrc, 'package.json'), JSON.stringify({ name: '@dshtrading/base', version: pkgVersion }, null, 2))
  writeFileSync(join(pkgSrc, 'index.js'), 'export const ok = true\n')
  execFileSync('tar', ['-czf', join(vendorDir, `dshtrading-base-${pkgVersion}.tgz`), '-C', join(root, 'pkg-src'), 'package'])
  writeFileSync(hostManifest, JSON.stringify({ name: 'dsh-desktop-host-runtime', dependencies: { '@deepseek-ai/dsh': hostPin } }))
  if (runtimeStampHost !== undefined) {
    writeFileSync(runtimeVersionFile, JSON.stringify({ host: runtimeStampHost }))
  }
  return { vendorDir, distDir, hostManifest, runtimeVersionFile }
}

describe('pack-update-payload', () => {
  it('operator generates schema-2 updates-manifest-v2 with pinned host and matching zip sha256', () => {
    // Given a staged vendor tarball and a matching host pin + runtime VERSION.json
    const fixture = makeWorkspaceFixture({ hostPin: '0.4.1-alpha.1', runtimeStampHost: '@deepseek-ai/dsh@0.4.1-alpha.1', pkgVersion: '0.10.2' })

    // When packUpdatePayload builds the incremental release assets for v0.10.2
    const result = packUpdatePayload({
      tag: 'v0.10.2',
      vendorDir: fixture.vendorDir,
      distDir: fixture.distDir,
      hostManifest: fixture.hostManifest,
      runtimeVersionFile: fixture.runtimeVersionFile,
    })

    // Then it writes updates-manifest-v2-v0.10.2.json (schema 2 + host) and a matching zip payload
    expect(result.manifestPath.endsWith('updates-manifest-v2-v0.10.2.json')).toBe(true)
    const written = JSON.parse(readFileSync(result.manifestPath, 'utf8'))
    const zipBytes = readFileSync(result.payloadPath)
    expect(written.schema).toBe(2)
    expect(written.host).toBe('@deepseek-ai/dsh@0.4.1-alpha.1')
    expect(written.payload.sha256).toBe(createHash('sha256').update(zipBytes).digest('hex'))
    expect(written.packages).toEqual([{ name: '@dshtrading/base', version: '0.10.2' }])
  })

  it('operator fails closed when runtime VERSION.json host drifts from host package pin', () => {
    // Given a runtime VERSION.json whose host disagrees with desktop/runtime/host/package.json
    const fixture = makeWorkspaceFixture({ hostPin: '0.4.1-alpha.1', runtimeStampHost: '@deepseek-ai/dsh@0.3.0-rc.1', pkgVersion: '0.10.2' })

    // When packUpdatePayload runs
    let message = ''
    try {
      packUpdatePayload({
        tag: 'v0.10.2',
        vendorDir: fixture.vendorDir,
        distDir: fixture.distDir,
        hostManifest: fixture.hostManifest,
        runtimeVersionFile: fixture.runtimeVersionFile,
      })
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }

    // Then it refuses to emit mismatched incremental update assets
    expect(message).toContain('runtime VERSION.json host drift')
  })

  it('operator propagates valid runtimeCompat into schema-2 manifest and rejects malformed values', () => {
    // Given a runtime VERSION.json carrying a valid uppercase SHA-256 runtimeCompat fingerprint
    const compat = 'AB'.repeat(32)
    const fixture = makeWorkspaceFixture({ hostPin: '0.4.1-alpha.1', pkgVersion: '0.10.2' })
    writeFileSync(fixture.runtimeVersionFile, JSON.stringify({
      host: '@deepseek-ai/dsh@0.4.1-alpha.1',
      runtimeCompat: compat,
    }))

    // When packUpdatePayload generates the manifest
    const result = packUpdatePayload({
      tag: 'v0.10.2',
      vendorDir: fixture.vendorDir,
      distDir: fixture.distDir,
      hostManifest: fixture.hostManifest,
      runtimeVersionFile: fixture.runtimeVersionFile,
    })

    // Then runtimeCompat is normalized to lowercase in the manifest
    const written = JSON.parse(readFileSync(result.manifestPath, 'utf8'))
    expect(written.schema).toBe(2)
    expect(written.runtimeCompat).toBe(compat.toLowerCase())

    // And when runtimeCompat is malformed, packUpdatePayload fails closed
    writeFileSync(fixture.runtimeVersionFile, JSON.stringify({
      host: '@deepseek-ai/dsh@0.4.1-alpha.1',
      runtimeCompat: 'not-a-sha256',
    }))
    expect(() => packUpdatePayload({
      tag: 'v0.10.2',
      vendorDir: fixture.vendorDir,
      distDir: fixture.distDir,
      hostManifest: fixture.hostManifest,
      runtimeVersionFile: fixture.runtimeVersionFile,
    })).toThrow(/runtimeCompat malformed/)
  })
})
