#!/usr/bin/env node
/**
 * Conservative, fail-closed CI scope detector for the Go desktop shell (mygo-shell / mygo-windows).
 *
 * Contract:
 *   - Default is ALWAYS run (run_mygo=true). Skipping is allowed ONLY when we can positively
 *     prove the full set of changed files for this push/PR and ZERO changed files match the
 *     conservative mygo input patterns.
 *   - Any uncertainty (non-push/PR event, zero/missing base SHA, unreachable git history with
 *     no GitHub API fallback, API error/truncation, or empty diff) fails safe to run_mygo=true.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const ZERO_SHA = '0000000000000000000000000000000000000000'
const MAX_PR_API_FILES = 3000
const MAX_COMPARE_API_FILES = 300

/** Conservative path patterns that require running mygo-shell and mygo-windows. */
export const MYGO_SCOPE_PATTERNS = [
  /^desktop\//,
  /^\.github\/workflows\/ci\.yml$/,
  /^scripts\/ci-scope-check\.mjs$/,
  /^package\.json$/,
]

export function matchesMygoScope(filePath) {
  const normalized = String(filePath).replace(/\\/g, '/').replace(/^\.\//, '')
  return MYGO_SCOPE_PATTERNS.some((re) => re.test(normalized))
}

/**
 * Pure decision function for whether mygo CI jobs must run.
 * Fail-closed: returns { run: true } whenever changedFiles is null/empty or any path matches.
 */
export function decideMygoScope(changedFiles, fallbackReason = 'unknown diff') {
  if (!Array.isArray(changedFiles) || changedFiles.length === 0) {
    return { run: true, reason: `fail-safe run (${fallbackReason})`, matched: [] }
  }
  const matched = changedFiles.filter((f) => matchesMygoScope(f))
  if (matched.length > 0) {
    const preview = matched.slice(0, 5).join(', ')
    const more = matched.length > 5 ? ` (+${matched.length - 5} more)` : ''
    return { run: true, reason: `mygo inputs changed: ${preview}${more}`, matched }
  }
  return {
    run: false,
    reason: `no mygo inputs changed across ${changedFiles.length} file(s)`,
    matched: [],
  }
}

function tryGitDiff(baseSha, headSha, cwd) {
  if (!baseSha || baseSha === ZERO_SHA || !headSha) return null
  try {
    execFileSync('git', ['cat-file', '-e', `${baseSha}^{commit}`], { cwd, stdio: 'ignore' })
    execFileSync('git', ['cat-file', '-e', `${headSha}^{commit}`], { cwd, stdio: 'ignore' })
  } catch {
    return null
  }
  try {
    const out = execFileSync('git', ['diff', '--name-only', `${baseSha}..${headSha}`], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  } catch {
    return null
  }
}

async function fetchPrFiles(repo, prNumber, token, fetchImpl = globalThis.fetch) {
  if (!repo || !prNumber || !token || typeof fetchImpl !== 'function') return null
  const files = []
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'User-Agent': 'dsh-trading-ci-scope-check',
  }
  for (let page = 1; page <= 30; page += 1) {
    const url = `https://api.github.com/repos/${repo}/pulls/${prNumber}/files?per_page=100&page=${page}`
    const res = await fetchImpl(url, { headers })
    if (!res.ok) return null
    const batch = await res.json()
    if (!Array.isArray(batch)) return null
    for (const item of batch) {
      if (typeof item?.filename === 'string') files.push(item.filename)
    }
    if (batch.length < 100) break
  }
  if (files.length >= MAX_PR_API_FILES) return null
  return files
}

async function fetchCompareFiles(repo, baseSha, headSha, token, fetchImpl = globalThis.fetch) {
  if (!repo || !baseSha || baseSha === ZERO_SHA || !headSha || !token || typeof fetchImpl !== 'function') return null
  const url = `https://api.github.com/repos/${repo}/compare/${encodeURIComponent(baseSha)}...${encodeURIComponent(headSha)}`
  const res = await fetchImpl(url, {
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'User-Agent': 'dsh-trading-ci-scope-check',
    },
  })
  if (!res.ok) return null
  const body = await res.json()
  if (!Array.isArray(body?.files)) return null
  if (body.files.length >= MAX_COMPARE_API_FILES) return null
  return body.files.map((f) => f?.filename).filter((s) => typeof s === 'string')
}

export async function resolveMygoScopeFromEnv(env = process.env, options = {}) {
  const cwd = options.cwd ?? process.cwd()
  const fetchImpl = options.fetchImpl ?? globalThis.fetch
  const event = env.GITHUB_EVENT_NAME ?? ''

  if (event !== 'push' && event !== 'pull_request') {
    return decideMygoScope(null, `event=${event || 'manual'}`)
  }

  const headSha = env.GITHUB_SHA ?? ''
  const repo = env.GITHUB_REPOSITORY ?? ''
  const token = env.GITHUB_TOKEN ?? ''

  if (event === 'pull_request') {
    const prNumber = env.PR_NUMBER ?? ''
    const prBaseSha = env.PR_BASE_SHA ?? ''
    const apiFiles = await fetchPrFiles(repo, prNumber, token, fetchImpl).catch(() => null)
    if (apiFiles !== null) return decideMygoScope(apiFiles, 'PR API returned empty list')
    const gitFiles = tryGitDiff(prBaseSha, headSha, cwd)
    return decideMygoScope(gitFiles, 'PR files unavailable via API or shallow git')
  }

  // push event
  const beforeSha = env.PUSH_BEFORE_SHA ?? ''
  if (!beforeSha || beforeSha === ZERO_SHA) {
    return decideMygoScope(null, 'new branch or missing before SHA')
  }
  const gitFiles = tryGitDiff(beforeSha, headSha, cwd)
  if (gitFiles !== null) return decideMygoScope(gitFiles, 'git diff returned empty list')
  const apiFiles = await fetchCompareFiles(repo, beforeSha, headSha, token, fetchImpl).catch(() => null)
  return decideMygoScope(apiFiles, 'push compare unavailable or truncated')
}

async function main() {
  const decision = await resolveMygoScopeFromEnv(process.env)
  process.stdout.write(`[ci-scope] run_mygo=${decision.run} (${decision.reason})\n`)
  const outPath = process.env.GITHUB_OUTPUT
  if (outPath) {
    appendFileSync(outPath, `run_mygo=${decision.run}\nreason=${decision.reason.replace(/\r?\n/g, ' ')}\n`)
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    process.stderr.write(`[ci-scope] error (${err instanceof Error ? err.message : String(err)}); failing safe to run_mygo=true\n`)
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, 'run_mygo=true\nreason=scope check error (fail-safe)\n')
    }
  })
}
