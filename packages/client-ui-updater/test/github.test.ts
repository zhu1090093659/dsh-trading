import { describe, expect, it } from 'vitest'
import { manifestAssetName, normalizeHostVersion, parseUpdateManifest, payloadAssetName } from '../src/github.js'

describe('asset naming', () => {
  it('derives manifest + payload asset names from the tag', () => {
    expect(manifestAssetName('v0.2.0')).toBe('updates-manifest-v2-v0.2.0.json')
    expect(payloadAssetName('v0.2.0')).toBe('trading-update-v0.2.0.zip')
  })

  it('operator normalizes bundled host specifiers and rejects empty or range inputs', () => {
    // Given canonical host strings, bare semver strings, and invalid inputs
    const cases = [
      ['@deepseek-ai/dsh@0.2.3-alpha.3', '0.2.3-alpha.3'],
      ['  0.2.3-alpha.3  ', '0.2.3-alpha.3'],
      ['>=0.2.3-alpha.3', undefined],
      ['@deepseek-ai/other@0.2.3', undefined],
      ['', undefined],
    ] as const

    // When normalizing each specifier
    const results = cases.map(([raw]) => normalizeHostVersion(raw))

    // Then exact host semver values resolve cleanly and invalid inputs fail closed
    expect(results).toEqual(cases.map(([, expected]) => expected))
  })
})

describe('parseUpdateManifest', () => {
  const valid = {
    schema: 2,
    version: '0.2.0',
    tag: 'v0.2.0',
    host: '@deepseek-ai/dsh@0.2.3-alpha.3',
    generatedAt: '2026-09-04T00:00:00.000Z',
    payload: { file: 'trading-update-v0.2.0.zip', sha256: 'a'.repeat(64), bytes: 1024 },
    packages: [{ name: '@dshtrading/base', version: '0.2.0' }],
  }

  it('accepts a well-formed manifest', () => {
    const manifest = parseUpdateManifest(JSON.stringify(valid))
    expect(manifest.version).toBe('0.2.0')
    expect(manifest.host).toBe('@deepseek-ai/dsh@0.2.3-alpha.3')
    expect(manifest.packages).toHaveLength(1)
    expect(manifest.payload.sha256).toBe('a'.repeat(64))
  })

  it('rejects unknown schema / malformed blocks', () => {
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, schema: 1 }))).toThrow()
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, schema: 3 }))).toThrow()
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, host: undefined }))).toThrow()
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, host: 'not-a-semver' }))).toThrow()
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, payload: {} }))).toThrow()
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, packages: 'nope' }))).toThrow()
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, packages: [{ name: '@dshtrading/base' }] }))).toThrow()
    expect(() => parseUpdateManifest('not json')).toThrow()
  })
})
