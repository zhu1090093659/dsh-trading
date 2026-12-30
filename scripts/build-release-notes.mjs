#!/usr/bin/env node
/**
 * Assemble human-readable GitHub Release notes from workspace CHANGELOG entries
 * (or Conventional Commits fallback when no changeset prose exists), keeping
 * release notes cleanly bracketed from install instructions so both GitHub web
 * readers and the in-app updater display real release changelogs.
 *
 * Output structure:
 *   <!-- dsh-release-notes:start -->
 *   ## 更新内容
 *   ...
 *   <!-- dsh-release-notes:end -->
 *
 *   <!-- dsh-install-notes:start -->
 *   <contents of .github/release-preamble.md>
 *   <!-- dsh-install-notes:end -->
 *
 *   **Full Changelog**: https://github.com/<repo>/compare/<prevTag>...<tag>
 *
 * Usage:
 *   node scripts/build-release-notes.mjs --tag v0.10.1 [--prev-tag v0.9.1] [--out notes.md]
 */
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_REPO = 'zhu1090093659/dsh-trading'
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
const CHANGE_KIND_HEADING_RE = /^###\s+(?:Major|Minor|Patch)\s+Changes\s*$/i
const UPDATED_DEPS_RE = /^[-*]\s+Updated dependencies(?:\s*\[[^\]]*\])?:?\s*$/i
const PKG_DEP_LINE_RE = /^\s*[-*]\s+@dshtrading\/[a-z0-9._-]+@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?\s*$/

/** Compare two semver strings (returns >0 if a > b, <0 if a < b, 0 if equal). */
export function compareSemver(a, b) {
  const ma = SEMVER_RE.exec(a.replace(/^v/, '').trim())
  const mb = SEMVER_RE.exec(b.replace(/^v/, '').trim())
  if (!ma || !mb) return 0
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(ma[i]) - Number(mb[i])
    if (diff !== 0) return diff
  }
  const pa = ma[4]
  const pb = mb[4]
  if (pa === pb) return 0
  if (pa === undefined) return 1
  if (pb === undefined) return -1
  const partsA = pa.split('.')
  const partsB = pb.split('.')
  const max = Math.max(partsA.length, partsB.length)
  for (let i = 0; i < max; i += 1) {
    const segA = partsA[i]
    const segB = partsB[i]
    if (segA === undefined) return -1
    if (segB === undefined) return 1
    const numA = /^\d+$/.test(segA)
    const numB = /^\d+$/.test(segB)
    if (numA && numB) {
      const diff = Number(segA) - Number(segB)
      if (diff !== 0) return diff
    } else if (numA !== numB) {
      return numA ? -1 : 1
    } else if (segA !== segB) {
      return segA < segB ? -1 : 1
    }
  }
  return 0
}

/** Escape bare `@org` mentions outside code spans so GitHub does not generate org mentions. */
export function escapeOrgMentions(text) {
  const segments = String(text).split(/(```[\s\S]*?```|`[^`\n]*`)/g)
  return segments
    .map((segment, index) => {
      if (index % 2 === 1) return segment
      return segment.replace(/(?<![A-Za-z0-9_/`\\])@([A-Za-z0-9-]+)/g, '`@$1`')
    })
    .join('')
}

/** Remove changesets dependency-bump headings/bullets from one version section. */
function cleanVersionBody(rawBody) {
  const lines = rawBody.replaceAll('\r\n', '\n').split('\n')
  const kept = []
  let inUpdatedDeps = false
  for (const line of lines) {
    if (CHANGE_KIND_HEADING_RE.test(line.trim())) {
      inUpdatedDeps = false
      continue
    }
    if (UPDATED_DEPS_RE.test(line.trim())) {
      inUpdatedDeps = true
      continue
    }
    if (inUpdatedDeps) {
      if (/^\s+[-*]\s+/.test(line) || line.trim() === '') continue
      inUpdatedDeps = false
    }
    if (PKG_DEP_LINE_RE.test(line)) continue
    kept.push(line)
  }
  return escapeOrgMentions(kept.join('\n').replace(/\n{3,}/g, '\n\n').trim())
}

/** Split cleaned changelog text into top-level list items while keeping fenced blocks and indented continuations intact. */
function splitTopLevelItems(cleaned) {
  const lines = cleaned.split('\n')
  const items = []
  let current = []
  let inFence = false
  const flush = () => {
    const joined = current.join('\n').trim()
    if (joined !== '') items.push(joined)
    current = []
  }
  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inFence = !inFence
      current.push(line)
      continue
    }
    if (!inFence && /^[-*]\s+/.test(line)) {
      flush()
      current.push(line)
      continue
    }
    if (!inFence && line.trim() === '') {
      if (current.length > 0) current.push('')
      continue
    }
    current.push(line)
  }
  flush()
  return items
}

/** Join deduplicated items tightly for adjacent single-line bullets and with blank lines otherwise. */
function joinItems(items) {
  if (items.length === 0) return ''
  let out = items[0]
  for (let i = 1; i < items.length; i += 1) {
    const prev = items[i - 1]
    const curr = items[i]
    const sep = /^[-*]\s+[^\n]+$/.test(prev) && /^[-*]\s+/.test(curr) ? '\n' : '\n\n'
    out += sep + curr
  }
  return out
}

/**
 * Extract deduplicated changeset prose per version from `packages/*\/CHANGELOG.md`
 * within `(prevVersion, targetVersion]`, ordered newest to oldest.
 */
export function extractChangelogSections(packagesDir, prevVersion, targetVersion) {
  const target = String(targetVersion ?? '').replace(/^v/, '').trim()
  const prev = prevVersion !== undefined && prevVersion !== null && String(prevVersion).trim() !== ''
    ? String(prevVersion).replace(/^v/, '').trim()
    : undefined
  if (!SEMVER_RE.test(target) || !fs.existsSync(packagesDir)) return []

  /** @type {Map<string, Set<string>>} */
  const blocksByVersion = new Map()
  const entries = fs.readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name))

  for (const entry of entries) {
    const changelogPath = path.join(packagesDir, entry.name, 'CHANGELOG.md')
    if (!fs.existsSync(changelogPath)) continue
    const content = fs.readFileSync(changelogPath, 'utf8').replaceAll('\r\n', '\n')
    const headingRe = /^##\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\s*$/gm
    const matches = [...content.matchAll(headingRe)]
    for (let i = 0; i < matches.length; i += 1) {
      const version = matches[i][1]
      if (compareSemver(version, target) > 0) continue
      if (prev !== undefined && compareSemver(version, prev) <= 0) continue
      const bodyStart = matches[i].index + matches[i][0].length
      const bodyEnd = i + 1 < matches.length ? matches[i + 1].index : content.length
      const cleaned = cleanVersionBody(content.slice(bodyStart, bodyEnd))
      if (cleaned === '') continue
      let set = blocksByVersion.get(version)
      if (set === undefined) {
        set = new Set()
        blocksByVersion.set(version, set)
      }
      for (const item of splitTopLevelItems(cleaned)) set.add(item)
    }
  }

  return [...blocksByVersion.entries()]
    .sort(([a], [b]) => compareSemver(b, a))
    .map(([version, blocks]) => ({
      version,
      body: joinItems([...blocks]),
    }))
}

function resolvePrevTag(repoDir, tag) {
  try {
    return execFileSync('git', ['describe', '--tags', '--abbrev=0', `${tag}^`], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
  } catch {
    return ''
  }
}

function readCommits(repoDir, prevTag, tag) {
  const range = prevTag !== '' ? `${prevTag}..${tag}` : tag
  try {
    const output = execFileSync('git', ['log', range, '--pretty=format:%s'], {
      cwd: repoDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return output.split('\n').map((line) => line.trim()).filter(Boolean)
  } catch {
    return []
  }
}

function formatCommitFallback(commits) {
  const features = []
  const fixes = []
  const others = []
  for (const subject of commits) {
    if (/^(?:chore\(release\):|docs\(notes\):|sync\()/i.test(subject)) continue
    const safe = escapeOrgMentions(subject)
    if (/^feat(?:\([^)]+\))?:/i.test(subject)) features.push(`- ${safe}`)
    else if (/^fix(?:\([^)]+\))?:/i.test(subject)) fixes.push(`- ${safe}`)
    else others.push(`- ${safe}`)
  }
  const sections = []
  if (features.length > 0) sections.push(`### 新功能\n\n${features.join('\n')}`)
  if (fixes.length > 0) sections.push(`### 修复\n\n${fixes.join('\n')}`)
  if (others.length > 0) sections.push(`### 其他变更\n\n${others.join('\n')}`)
  return sections.join('\n\n')
}

/** Build the complete GitHub Release body markdown. */
export function buildReleaseNotes(options = {}) {
  const tag = String(options.tag ?? '').trim()
  if (!/^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    throw new Error(`tag must be semver (vX.Y.Z), got: "${tag}"`)
  }
  const normalizedTag = tag.startsWith('v') ? tag : `v${tag}`
  const targetVersion = normalizedTag.slice(1)
  const repoDir = options.repoDir ?? ROOT
  const repo = String(options.repo ?? DEFAULT_REPO).trim() || DEFAULT_REPO
  const packagesDir = options.packagesDir ?? path.join(repoDir, 'packages')
  const preambleFile = options.preambleFile ?? path.join(repoDir, '.github', 'release-preamble.md')
  const prevTagRaw = options.prevTag !== undefined ? String(options.prevTag).trim() : resolvePrevTag(repoDir, normalizedTag)
  const prevTag = prevTagRaw === normalizedTag ? '' : prevTagRaw

  const changelogSections = extractChangelogSections(packagesDir, prevTag, targetVersion)
  let releaseBody = ''
  if (changelogSections.length === 1) {
    releaseBody = changelogSections[0].body
  } else if (changelogSections.length > 1) {
    releaseBody = changelogSections
      .map((entry) => `### v${entry.version}\n\n${entry.body}`)
      .join('\n\n')
  } else {
    const commits = Array.isArray(options.commits) ? options.commits : readCommits(repoDir, prevTag, normalizedTag)
    releaseBody = formatCommitFallback(commits)
  }

  const parts = []
  if (releaseBody !== '') {
    parts.push([
      '<!-- dsh-release-notes:start -->',
      '## 更新内容',
      '',
      releaseBody,
      '<!-- dsh-release-notes:end -->',
    ].join('\n'))
  }

  const preamble = preambleFile !== '' && fs.existsSync(preambleFile)
    ? fs.readFileSync(preambleFile, 'utf8').replaceAll('\r\n', '\n').trim()
    : ''
  if (preamble !== '') {
    parts.push([
      '<!-- dsh-install-notes:start -->',
      preamble,
      '<!-- dsh-install-notes:end -->',
    ].join('\n'))
  }

  if (prevTag !== '') {
    parts.push(`**Full Changelog**: https://github.com/${repo}/compare/${prevTag}...${normalizedTag}`)
  }

  return parts.join('\n\n') + '\n'
}

function parseCli(argv) {
  const options = {
    tag: process.env.TAG ?? process.env.GITHUB_REF_NAME,
    prevTag: process.env.PREV_TAG,
    repo: process.env.REPO ?? DEFAULT_REPO,
    preambleFile: process.env.PREAMBLE_FILE,
    packagesDir: undefined,
    out: undefined,
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const value = argv[i + 1]
    if (value === undefined) throw new Error(`${flag} requires a value`)
    if (flag === '--tag') options.tag = value
    else if (flag === '--prev-tag') options.prevTag = value
    else if (flag === '--repo') options.repo = value
    else if (flag === '--preamble') options.preambleFile = path.resolve(value)
    else if (flag === '--packages-dir') options.packagesDir = path.resolve(value)
    else if (flag === '--out') options.out = path.resolve(value)
    else throw new Error(`unknown argument: ${flag}`)
    i += 1
  }
  return options
}

function isEntryPoint() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  try {
    const cli = parseCli(process.argv.slice(2))
    const markdown = buildReleaseNotes(cli)
    if (cli.out !== undefined) {
      fs.mkdirSync(path.dirname(cli.out), { recursive: true })
      fs.writeFileSync(cli.out, markdown)
    } else {
      process.stdout.write(markdown)
    }
  } catch (error) {
    console.error('[build-release-notes] ' + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  }
}
