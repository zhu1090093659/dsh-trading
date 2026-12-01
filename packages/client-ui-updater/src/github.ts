/**
 * GitHub Releases client for the update channel. Detection uses the public
 * REST API (repos/<owner>/<repo>/releases/latest) which already excludes
 * drafts and prereleases — the release pipeline only publishes stable tags.
 * No token: the repo is public and the cadence (startup + 6h) sits far below
 * the unauthenticated rate limit.
 */
import { compareVersions, parseVersion } from './semver.ts'

/**
 * GitHub refused the request because this address is over its request budget.
 * The unauthenticated core limit answers 403 with `x-ratelimit-remaining: 0`
 * (measured 2026-10-15 on this deployment: 60/60 used, reset header present),
 * and the secondary limit answers 429 with `retry-after`. Carries the reset
 * instant so the caller can back off instead of retrying into the same wall.
 */
export class GithubRateLimitError extends Error {
  /** Epoch ms when the budget resets; undefined when GitHub reported no hint. */
  readonly resetAt: number | undefined

  constructor(repo: string, status: number, resetAt: number | undefined) {
    super(`GitHub API ${status} rate limit for ${repo} releases/latest`)
    this.name = 'GithubRateLimitError'
    this.resetAt = resetAt
  }
}

/** Parsed GitHub release shape the updater consumes. */
export interface ReleaseInfo {
  /** e.g. "v0.2.0" */
  tagName: string
  /** e.g. "0.2.0" (parsed from the tag; undefined when the tag is not vX.Y.Z) */
  version: string | undefined
  /** Release title. */
  name: string
  /** Release body markdown (the notes the settings page renders). */
  notes: string
  /** Human-facing release page URL. */
  url: string
  /** ISO timestamp of publication. */
  publishedAt: string | undefined
  /** Assets: name + browser download URL + byte size. */
  assets: ReleaseAsset[]
}

export interface ReleaseAsset {
  name: string
  url: string
  size: number
}

export interface FetchReleaseOptions {
  /** GitHub REST API base (overridable for tests). */
  apiBase?: string
  /** repo slug, e.g. "zhu1090093659/dsh-trading". */
  repo: string
  /** Timeout per request (default 15s). */
  timeoutMs?: number
  /** Fetch implementation (defaults to globalThis.fetch; injectable for tests). */
  fetchImpl?: typeof fetch
  /** Optional max releases per page in `fetchRecentReleases` (default 100, clamped 1..100). */
  perPage?: number
  /** Optional max pages to fetch in `fetchRecentReleases` (default 1, or 5 when stopAtVersion is set; clamped >= 1). */
  maxPages?: number
  /** Optional version threshold; stops pagination once a release at or below this semver is seen. */
  stopAtVersion?: string
}

export const GITHUB_API_BASE = 'https://api.github.com'

/** Update payload manifest asset name for a tag, e.g. updates-manifest-v2-v0.2.0.json. */
export function manifestAssetName(tagName: string): string {
  return `updates-manifest-v2-${tagName}.json`
}

/** Update payload zip asset name for a tag, e.g. trading-update-v0.2.0.zip. */
export function payloadAssetName(tagName: string): string {
  return `trading-update-${tagName}.zip`
}

const HOST_SEMVER_PATTERN = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/

/** Normalize a bundled host string (`@deepseek-ai/dsh@X.Y.Z` or bare `X.Y.Z`) into a semver string. */
export function normalizeHostVersion(raw: string | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const version = trimmed.startsWith('@deepseek-ai/dsh@')
    ? trimmed.slice('@deepseek-ai/dsh@'.length)
    : trimmed
  const match = HOST_SEMVER_PATTERN.exec(version)
  return match?.[1]
}

function parseAsset(raw: unknown): ReleaseAsset | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const record = raw as { name?: unknown; browser_download_url?: unknown; size?: unknown }
  if (typeof record.name !== 'string' || typeof record.browser_download_url !== 'string') return undefined
  return {
    name: record.name,
    url: record.browser_download_url,
    size: typeof record.size === 'number' ? record.size : 0,
  }
}

/**
 * When the next request may succeed again, from the headers GitHub sends with a
 * refused-for-budget response: `retry-after` (seconds, secondary limit) wins
 * over the absolute `x-ratelimit-reset` (epoch seconds, primary limit).
 */
function rateLimitResetAt(response: Response): number | undefined {
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter !== null) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds) && seconds >= 0) return Date.now() + seconds * 1000
  }
  const reset = response.headers.get('x-ratelimit-reset')
  if (reset !== null) {
    const seconds = Number(reset)
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
  }
  return undefined
}

function parseReleaseRecord(raw: unknown, repo: string): ReleaseInfo | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const body = raw as Record<string, unknown>
  if (body.draft === true || body.prerelease === true) return undefined
  const tagName = typeof body.tag_name === 'string' ? body.tag_name : ''
  if (tagName === '') return undefined
  const assets = Array.isArray(body.assets)
    ? body.assets.map(parseAsset).filter((asset): asset is ReleaseAsset => asset !== undefined)
    : []
  return {
    tagName,
    version: /^v/.test(tagName) ? tagName.slice(1) : tagName,
    name: typeof body.name === 'string' ? body.name : '',
    notes: typeof body.body === 'string' ? body.body : '',
    url: typeof body.html_url === 'string' ? body.html_url : `https://github.com/${repo}/releases`,
    publishedAt: typeof body.published_at === 'string' ? body.published_at : undefined,
    assets,
  }
}

async function fetchReleaseJson(endpoint: string, label: string, options: FetchReleaseOptions): Promise<unknown> {
  const apiBase = options.apiBase ?? GITHUB_API_BASE
  const fetchImpl = options.fetchImpl ?? fetch
  const timeoutMs = options.timeoutMs ?? 15_000
  const controller = new AbortController()
  const timer = setTimeout(() => { controller.abort() }, timeoutMs)
  try {
    const response = await fetchImpl(`${apiBase}${endpoint}`, {
      headers: {
        accept: 'application/vnd.github+json',
        // GitHub API rejects requests without a User-Agent.
        'user-agent': 'dsh-trading-updater',
      },
      signal: controller.signal,
    })
    if (response.status === 404) return undefined
    if (!response.ok) {
      // Over budget is expected on a busy install and sayable: it must not read
      // as a broken channel, and it must not retry on the next launch either.
      const overBudget = response.status === 429
        || (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0')
      if (overBudget) throw new GithubRateLimitError(options.repo, response.status, rateLimitResetAt(response))
      throw new Error(`GitHub API ${response.status} for ${options.repo} ${label}`)
    }
    return await response.json()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Fetch the latest published release. Returns undefined when the repo has no
 * full releases yet (GitHub answers 404 for /releases/latest then).
 */
export async function fetchLatestRelease(options: FetchReleaseOptions): Promise<ReleaseInfo | undefined> {
  const body = await fetchReleaseJson(`/repos/${options.repo}/releases/latest`, 'releases/latest', options)
  return parseReleaseRecord(body, options.repo)
}

/**
 * Fetch recent non-draft, non-prerelease releases across one or more pages so
 * the updater can aggregate multi-version release notes back to the user's
 * running version without arbitrary per-page truncation.
 */
export async function fetchRecentReleases(options: FetchReleaseOptions): Promise<ReleaseInfo[]> {
  const perPage = Math.max(1, Math.min(100, options.perPage ?? 100))
  const maxPages = Math.max(1, options.maxPages ?? (options.stopAtVersion !== undefined ? 5 : 1))
  const stopTarget = options.stopAtVersion === undefined ? undefined : parseVersion(options.stopAtVersion)
  const collected: ReleaseInfo[] = []
  const seenTags = new Set<string>()
  for (let page = 1; page <= maxPages; page += 1) {
    const query = page === 1 ? `per_page=${perPage}` : `per_page=${perPage}&page=${page}`
    const body = await fetchReleaseJson(`/repos/${options.repo}/releases?${query}`, 'releases', options)
    if (body === undefined) break
    if (!Array.isArray(body)) {
      const release = parseReleaseRecord(body, options.repo)
      if (release !== undefined && !seenTags.has(release.tagName)) {
        seenTags.add(release.tagName)
        collected.push(release)
      }
      break
    }
    let addedOnPage = 0
    let reachedStopVersion = false
    for (const item of body) {
      const release = parseReleaseRecord(item, options.repo)
      if (release === undefined) continue
      if (!seenTags.has(release.tagName)) {
        seenTags.add(release.tagName)
        collected.push(release)
        addedOnPage += 1
      }
      if (stopTarget !== undefined && release.version !== undefined) {
        const parsed = parseVersion(release.version)
        if (parsed !== undefined && compareVersions(parsed, stopTarget) <= 0) {
          reachedStopVersion = true
        }
      }
    }
    if (body.length < perPage || reachedStopVersion || (page > 1 && addedOnPage === 0)) break
  }
  return collected
}

/** Machine-readable update manifest (the trust anchor for the payload zip). */
export interface UpdateManifest {
  schema: 2
  version: string
  tag: string
  host: string
  generatedAt: string
  payload: { file: string; sha256: string; bytes: number }
  packages: Array<{ name: string; version: string }>
}

/** Parse + structurally validate a fetched manifest body. */
export function parseUpdateManifest(text: string): UpdateManifest {
  const raw = JSON.parse(text) as Record<string, unknown>
  if (raw.schema !== 2) throw new Error('unsupported updates-manifest schema')
  if (typeof raw.host !== 'string' || normalizeHostVersion(raw.host) === undefined) {
    throw new Error('updates-manifest host missing or malformed')
  }
  const payload = raw.payload as UpdateManifest['payload'] | undefined
  if (payload === undefined || typeof payload.file !== 'string'
    || typeof payload.sha256 !== 'string' || typeof payload.bytes !== 'number') {
    throw new Error('updates-manifest payload block malformed')
  }
  if (!Array.isArray(raw.packages)) throw new Error('updates-manifest packages missing')
  const packages = raw.packages.map((item) => {
    const entry = item as { name?: unknown; version?: unknown }
    if (typeof entry.name !== 'string' || typeof entry.version !== 'string') {
      throw new Error('updates-manifest package entry malformed')
    }
    return { name: entry.name as string, version: entry.version as string }
  })
  if (typeof raw.version !== 'string' || typeof raw.tag !== 'string') {
    throw new Error('updates-manifest version/tag missing')
  }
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
