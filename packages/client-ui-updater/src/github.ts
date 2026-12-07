/**
 * GitHub Releases client and schema-v2 update manifest validator.
 */
import { compareVersions, parseVersion } from './semver.ts'

export class GithubRateLimitError extends Error {
  readonly resetAt: number | undefined
  constructor(repo: string, status: number, resetAt: number | undefined) {
    super(`GitHub API ${status} rate limit for ${repo} releases/latest`)
    this.name = 'GithubRateLimitError'
    this.resetAt = resetAt
  }
}

export interface ReleaseAsset { name: string; url: string; size: number }
export interface ReleaseInfo {
  tagName: string
  version: string | undefined
  name: string
  notes: string
  url: string
  publishedAt: string | undefined
  assets: ReleaseAsset[]
}

export interface FetchReleaseOptions {
  apiBase?: string
  repo: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
  perPage?: number
  maxPages?: number
  stopAtVersion?: string
}

export interface UpdateManifest {
  schema: 2
  version: string
  tag: string
  host: string
  generatedAt: string
  payload: { file: string; sha256: string; bytes: number }
  packages: Array<{ name: string; version: string }>
}

export const GITHUB_API_BASE = 'https://api.github.com'
export const manifestAssetName = (tagName: string): string => `updates-manifest-v2-${tagName}.json`
export const payloadAssetName = (tagName: string): string => `trading-update-${tagName}.zip`

const HOST_SEMVER_RE = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

export function normalizeHostVersion(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const version = trimmed.startsWith('@deepseek-ai/dsh@') ? trimmed.slice('@deepseek-ai/dsh@'.length) : trimmed
  return HOST_SEMVER_RE.exec(version)?.[1]
}

function parseAsset(raw: unknown): ReleaseAsset | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as { name?: unknown; browser_download_url?: unknown; size?: unknown }
  if (typeof r.name !== 'string' || typeof r.browser_download_url !== 'string') return undefined
  return { name: r.name, url: r.browser_download_url, size: typeof r.size === 'number' ? r.size : 0 }
}

function rateLimitResetAt(response: Response): number | undefined {
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter !== null) {
    const s = Number(retryAfter)
    if (Number.isFinite(s) && s >= 0) return Date.now() + s * 1000
  }
  const reset = response.headers.get('x-ratelimit-reset')
  if (reset !== null) {
    const s = Number(reset)
    if (Number.isFinite(s) && s > 0) return s * 1000
  }
  return undefined
}

function parseReleaseRecord(raw: unknown, repo: string): ReleaseInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const b = raw as Record<string, unknown>
  if (b.draft === true || b.prerelease === true) return undefined
  const tagName = typeof b.tag_name === 'string' ? b.tag_name : ''
  if (!tagName) return undefined
  return {
    tagName,
    version: tagName.startsWith('v') ? tagName.slice(1) : tagName,
    name: typeof b.name === 'string' ? b.name : '',
    notes: typeof b.body === 'string' ? b.body : '',
    url: typeof b.html_url === 'string' ? b.html_url : `https://github.com/${repo}/releases`,
    publishedAt: typeof b.published_at === 'string' ? b.published_at : undefined,
    assets: Array.isArray(b.assets) ? b.assets.map(parseAsset).filter((a): a is ReleaseAsset => a !== undefined) : [],
  }
}

async function fetchReleaseJson(endpoint: string, label: string, options: FetchReleaseOptions): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, options.timeoutMs ?? 15_000)
  try {
    const res = await (options.fetchImpl ?? fetch)(`${options.apiBase ?? GITHUB_API_BASE}${endpoint}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'dsh-trading-updater' },
      signal: controller.signal,
    })
    if (res.status === 404) return undefined
    if (!res.ok) {
      if (res.status === 429 || (res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0')) {
        throw new GithubRateLimitError(options.repo, res.status, rateLimitResetAt(res))
      }
      throw new Error(`GitHub API ${res.status} for ${options.repo} ${label}`)
    }
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchLatestRelease(options: FetchReleaseOptions): Promise<ReleaseInfo | undefined> {
  return parseReleaseRecord(await fetchReleaseJson(`/repos/${options.repo}/releases/latest`, 'releases/latest', options), options.repo)
}

export async function fetchRecentReleases(options: FetchReleaseOptions): Promise<ReleaseInfo[]> {
  const perPage = Math.max(1, Math.min(100, options.perPage ?? 100))
  const maxPages = Math.max(1, options.maxPages ?? (options.stopAtVersion !== undefined ? 5 : 1))
  const stopTarget = options.stopAtVersion === undefined ? undefined : parseVersion(options.stopAtVersion)
  const collected: ReleaseInfo[] = []
  const seen = new Set<string>()
  for (let page = 1; page <= maxPages; page += 1) {
    const query = page === 1 ? `per_page=${perPage}` : `per_page=${perPage}&page=${page}`
    const body = await fetchReleaseJson(`/repos/${options.repo}/releases?${query}`, 'releases', options)
    if (body === undefined) break
    const items = Array.isArray(body) ? body : [body]
    let added = 0
    let reachedStop = false
    for (const item of items) {
      const rel = parseReleaseRecord(item, options.repo)
      if (!rel) continue
      if (!seen.has(rel.tagName)) { seen.add(rel.tagName); collected.push(rel); added += 1 }
      if (stopTarget && rel.version) {
        const parsed = parseVersion(rel.version)
        if (parsed && compareVersions(parsed, stopTarget) <= 0) reachedStop = true
      }
    }
    if (!Array.isArray(body) || body.length < perPage || reachedStop || (page > 1 && added === 0)) break
  }
  return collected
}

export function parseUpdateManifest(text: string): UpdateManifest {
  const raw = JSON.parse(text) as Record<string, unknown>
  if (raw.schema !== 2) throw new Error('unsupported updates-manifest schema')
  if (typeof raw.host !== 'string' || normalizeHostVersion(raw.host) === undefined) {
    throw new Error('updates-manifest host missing or malformed')
  }
  const payload = raw.payload as UpdateManifest['payload'] | undefined
  if (!payload || typeof payload.file !== 'string' || typeof payload.sha256 !== 'string' || typeof payload.bytes !== 'number') {
    throw new Error('updates-manifest payload block malformed')
  }
  if (!Array.isArray(raw.packages)) throw new Error('updates-manifest packages missing')
  const packages = raw.packages.map((item) => {
    const e = item as { name?: unknown; version?: unknown }
    if (typeof e.name !== 'string' || typeof e.version !== 'string') throw new Error('updates-manifest package entry malformed')
    return { name: e.name, version: e.version }
  })
  if (typeof raw.version !== 'string' || typeof raw.tag !== 'string') throw new Error('updates-manifest version/tag missing')
  return {
    schema: 2,
    version: raw.version,
    tag: raw.tag,
    host: raw.host.trim(),
    generatedAt: typeof raw.generatedAt === 'string' ? raw.generatedAt : '',
    payload,
    packages,
  }
}
