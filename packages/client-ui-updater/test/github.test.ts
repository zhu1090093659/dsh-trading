import { describe, expect, it } from 'vitest'
import {
  fetchRecentReleases,
  manifestAssetName,
  normalizeHostVersion,
  parseUpdateManifest,
  payloadAssetName,
} from '../src/github.js'

describe('asset naming', () => {
  it('derives manifest + payload asset names from the tag', () => {
    expect(manifestAssetName('v0.2.0')).toBe('updates-manifest-v2-v0.2.0.json')
    expect(payloadAssetName('v0.2.0')).toBe('trading-update-v0.2.0.zip')
  })

  it('operator normalizes bundled host specifiers and rejects empty or range inputs', () => {
    // Given canonical host strings, bare semver strings, and invalid inputs
    const cases = [
      ['@deepseek-ai/dsh@0.4.1-alpha.1', '0.4.1-alpha.1'],
      ['  0.4.1-alpha.1  ', '0.4.1-alpha.1'],
      ['>=0.4.1-alpha.1', undefined],
      ['@deepseek-ai/other@0.4.0', undefined],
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
    host: '@deepseek-ai/dsh@0.4.1-alpha.1',
    generatedAt: '2026-09-04T00:00:00.000Z',
    payload: { file: 'trading-update-v0.2.0.zip', sha256: 'a'.repeat(64), bytes: 1024 },
    packages: [{ name: '@dshtrading/base', version: '0.2.0' }],
  }

  it('accepts a well-formed manifest', () => {
    const manifest = parseUpdateManifest(JSON.stringify(valid))
    expect(manifest.version).toBe('0.2.0')
    expect(manifest.host).toBe('@deepseek-ai/dsh@0.4.1-alpha.1')
    expect(manifest.packages).toHaveLength(1)
    expect(manifest.payload.sha256).toBe('a'.repeat(64))
  })

  it('operator accepts optional runtimeCompat normalized to lowercase and rejects malformed values', () => {
    // Given a manifest with valid uppercase runtimeCompat and manifests with missing or malformed values
    const compat = 'AF'.repeat(32)

    // When parsing each manifest
    const parsed = parseUpdateManifest(JSON.stringify({ ...valid, runtimeCompat: compat }))
    const omitted = parseUpdateManifest(JSON.stringify(valid))

    // Then valid values normalize to lowercase, omission stays undefined, and malformed values fail closed
    expect(parsed.runtimeCompat).toBe(compat.toLowerCase())
    expect(omitted.runtimeCompat).toBeUndefined()
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, runtimeCompat: 'bad' }))).toThrow(/runtimeCompat malformed/)
    expect(() => parseUpdateManifest(JSON.stringify({ ...valid, runtimeCompat: 123 }))).toThrow(/runtimeCompat malformed/)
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

function stubJsonResponse(json: unknown): typeof Response {
  return {
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => json,
  } as unknown as typeof Response
}

function makeRawRelease(tagName: string, flags: { draft?: boolean; prerelease?: boolean } = {}) {
  return {
    tag_name: tagName,
    name: `dsh-trading ${tagName}`,
    body: `Notes for ${tagName}`,
    html_url: `https://github.com/zhu1090093659/dsh-trading/releases/tag/${tagName}`,
    published_at: '2026-12-01T00:00:00.000Z',
    draft: flags.draft ?? false,
    prerelease: flags.prerelease ?? false,
    assets: [],
  }
}

describe('fetchRecentReleases 分页与停止边界', () => {
  it('用户跨多页检查更新时自动翻页直到命中当前版本并立即停止', async () => {
    // Given 第 1 页含正式版与 prerelease（raw length === perPage=2），第 2 页命中 stopAtVersion=0.1.2，第 3 页不应被请求
    const requestedUrls: string[] = []
    const pages = new Map<string, unknown[]>([
      ['1', [makeRawRelease('v0.2.0'), makeRawRelease('v0.1.9-rc.1', { prerelease: true })]],
      ['2', [makeRawRelease('v0.1.5'), makeRawRelease('v0.1.2')]],
      ['3', [makeRawRelease('v0.1.0')]],
    ])
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input)
      requestedUrls.push(url)
      const parsed = new URL(url)
      const page = parsed.searchParams.get('page') ?? '1'
      return stubJsonResponse(pages.get(page) ?? [])
    }) as unknown as typeof fetch

    // When 拉取从当前版本 0.1.2 到最新版的发行列表
    const releases = await fetchRecentReleases({
      repo: 'zhu1090093659/dsh-trading',
      perPage: 2,
      maxPages: 5,
      stopAtVersion: '0.1.2',
      apiBase: 'https://api.example',
      fetchImpl,
    })

    // Then 自动停在第 2 页（未请求第 3 页），过滤 prerelease 并完整保留第 1、2 页的正式版
    expect(requestedUrls).toEqual([
      'https://api.example/repos/zhu1090093659/dsh-trading/releases?per_page=2',
      'https://api.example/repos/zhu1090093659/dsh-trading/releases?per_page=2&page=2',
    ])
    expect(releases.map((r) => r.version)).toEqual(['0.2.0', '0.1.5', '0.1.2'])
  })

  it('用户面对少于单页数量或忽略页码的服务端时安全终止不死循环', async () => {
    // Given 三类边界桩：少于 perPage、第 2 页返回完全相同数据、超过 maxPages 上限
    let shortCalls = 0
    const shortFetch = (async () => {
      shortCalls += 1
      return stubJsonResponse([makeRawRelease('v0.2.0'), makeRawRelease('v0.1.9')])
    }) as unknown as typeof fetch

    let repeatCalls = 0
    const repeatFetch = (async () => {
      repeatCalls += 1
      return stubJsonResponse([makeRawRelease('v0.2.0'), makeRawRelease('v0.1.9')])
    }) as unknown as typeof fetch

    let cappedCalls = 0
    const cappedFetch = (async (input: RequestInfo | URL) => {
      cappedCalls += 1
      const page = Number(new URL(String(input instanceof Request ? input.url : input)).searchParams.get('page') ?? '1')
      return stubJsonResponse([
        makeRawRelease(`v0.2.${10 - page * 2}`),
        makeRawRelease(`v0.2.${9 - page * 2}`),
      ])
    }) as unknown as typeof fetch

    // When 分别请求三种边界接口
    const shortList = await fetchRecentReleases({ repo: 'zhu1090093659/dsh-trading', perPage: 5, maxPages: 5, stopAtVersion: '0.1.0', fetchImpl: shortFetch })
    const repeatList = await fetchRecentReleases({ repo: 'zhu1090093659/dsh-trading', perPage: 2, maxPages: 5, stopAtVersion: '0.1.0', fetchImpl: repeatFetch })
    const cappedList = await fetchRecentReleases({ repo: 'zhu1090093659/dsh-trading', perPage: 2, maxPages: 2, stopAtVersion: '0.0.1', fetchImpl: cappedFetch })

    // Then 均在安全边界处停止，且不产生重复条目
    expect(shortCalls).toBe(1)
    expect(shortList.map((r) => r.version)).toEqual(['0.2.0', '0.1.9'])
    expect(repeatCalls).toBe(2)
    expect(repeatList.map((r) => r.version)).toEqual(['0.2.0', '0.1.9'])
    expect(cappedCalls).toBe(2)
    expect(cappedList.map((r) => r.version)).toEqual(['0.2.8', '0.2.7', '0.2.6', '0.2.5'])
  })
})
