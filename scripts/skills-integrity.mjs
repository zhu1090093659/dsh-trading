/**
 * skills-integrity.mjs — Pure validation helpers for plugin-only trading skills.
 *
 * Enforces:
 *   1. No trading runtime skills leak into `.agents/skills/` (only repo-maintainer skills stay).
 *   2. Every bundled skill lives in exactly one plugin package directory (`<name>/SKILL.md`),
 *      never as a flat `.md`, never as a symlink/path-pointer, and never duplicated across packages.
 *   3. Every bundled `SKILL.md` carries valid YAML frontmatter (`name === dirName`, non-empty `description`),
 *      a non-empty stripped body, no retired/leaked strings, and valid relative resource references.
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export const MIN_SKILL_BYTES = 512

/** Repo-maintainer skills permitted in `.agents/skills/` (never bundled into plugins). */
export const REPO_DEV_SKILLS = new Set(['dsh-trading-release'])

/** Plugin packages permitted to own bundled runtime trading skills. */
export const SKILL_OWNER_PACKAGES = ['base', 'kit-crypto']

/** Packages that must not carry duplicate or orphaned `assets/skills/` directories. */
export const FORBIDDEN_SKILL_ASSET_PACKAGES = [
  'indicators',
  'kit-cn',
  'kit-us',
  'kit-hk',
  'kit-futures',
  'kit-global',
]

/** Retired or leaked personal/third-party tokens banned from bundled trading skills. */
export const BANNED_SKILL_TOKENS = [
  'cordis_define',
  'wind-mcp-cli',
  'bili_transcribe.js',
  'kdas.py',
  'PURR',
  'trading_system_v1.md',
  'Stooq 日线收盘',
]

const PATH_POINTER = /^\s*\.{1,2}\/[^\n]*$/
const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u

/** Rejects unresolved relative path pointers and suspiciously short stubs. */
export function distributableContentError(content) {
  if (PATH_POINTER.test(content.trim())) return '源文件是未解析的路径指针'
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes < MIN_SKILL_BYTES) return `源文件仅 ${bytes} 字节（低于 ${MIN_SKILL_BYTES}），疑似损坏`
  return null
}

/** Parses simple YAML frontmatter keys (`name`, `description`, `whenToUse`) and returns stripped body. */
export function parseFrontmatter(content) {
  const m = FRONTMATTER_RE.exec(content)
  if (!m) return null
  const fields = {}
  for (const line of m[1].split(/\r?\n/u)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.+)$/u.exec(line)
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^(['"])(.*)\1$/u, '$2')
  }
  return { fields, body: content.slice(m[0].length).trim() }
}

/** Collects relative `references/...`, `templates/...`, `scripts/...` paths cited inside markdown. */
export function extractReferencedResources(markdown) {
  const found = new Set()
  const re = /\b((?:references|templates|scripts)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]+)/gu
  for (const m of markdown.matchAll(re)) {
    const candidate = m[1]
    if (!candidate.includes('<') && !candidate.includes('>') && !candidate.includes('*')) {
      found.add(candidate)
    }
  }
  return [...found].sort()
}

/** Validates repo-wide plugin-only skill layout, anti-leakage, content, and resource integrity. */
export function auditPluginSkills(repoRoot) {
  const root = resolve(repoRoot)
  const errors = []

  // 1. Anti-leakage: `.agents/skills/` holds only REPO_DEV_SKILLS.
  const agentsSkillsDir = join(root, '.agents', 'skills')
  if (existsSync(agentsSkillsDir)) {
    const entries = readdirSync(agentsSkillsDir, { withFileTypes: true })
    for (const entry of entries) {
      if (!REPO_DEV_SKILLS.has(entry.name)) {
        errors.push(`leaked skill in .agents/skills/: ${entry.name}`)
      }
    }
  }

  // 2. No orphan/duplicate `assets/skills/` in non-owner packages.
  for (const pkg of FORBIDDEN_SKILL_ASSET_PACKAGES) {
    const dir = join(root, 'packages', pkg, 'assets', 'skills')
    if (existsSync(dir)) errors.push(`forbidden assets/skills/ in packages/${pkg}`)
  }

  // 3. Single-home directory layout + disjoint names across owner packages.
  const seenSkills = new Map()
  for (const pkg of SKILL_OWNER_PACKAGES) {
    const skillsDir = join(root, 'packages', pkg, 'assets', 'skills')
    if (!existsSync(skillsDir)) {
      errors.push(`missing assets/skills/ in packages/${pkg}`)
      continue
    }
    const entries = readdirSync(skillsDir, { withFileTypes: true })
    if (entries.length === 0) errors.push(`empty assets/skills/ in packages/${pkg}`)
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        errors.push(`non-directory entry in packages/${pkg}/assets/skills/: ${entry.name}`)
        continue
      }
      const skillName = entry.name
      if (seenSkills.has(skillName)) {
        errors.push(`duplicate skill "${skillName}" in packages/${seenSkills.get(skillName)} and packages/${pkg}`)
      } else {
        seenSkills.set(skillName, pkg)
      }
      const skillDir = join(skillsDir, skillName)
      const skillFile = join(skillDir, 'SKILL.md')
      if (!existsSync(skillFile)) {
        errors.push(`missing SKILL.md in packages/${pkg}/assets/skills/${skillName}`)
        continue
      }
      if (lstatSync(skillFile).isSymbolicLink()) {
        errors.push(`symlink SKILL.md not allowed: packages/${pkg}/assets/skills/${skillName}/SKILL.md`)
        continue
      }
      const content = readFileSync(skillFile, 'utf8')
      const contentErr = distributableContentError(content)
      if (contentErr) errors.push(`packages/${pkg}/assets/skills/${skillName}/SKILL.md: ${contentErr}`)

      const parsed = parseFrontmatter(content)
      if (!parsed) {
        errors.push(`missing YAML frontmatter: packages/${pkg}/assets/skills/${skillName}/SKILL.md`)
        continue
      }
      if (parsed.fields.name !== skillName) {
        errors.push(`frontmatter name "${parsed.fields.name}" !== "${skillName}" in packages/${pkg}`)
      }
      if (!parsed.fields.description || parsed.fields.description.length === 0) {
        errors.push(`empty frontmatter description: packages/${pkg}/assets/skills/${skillName}/SKILL.md`)
      }
      if (parsed.body.length === 0) {
        errors.push(`empty body: packages/${pkg}/assets/skills/${skillName}/SKILL.md`)
      }
      for (const token of BANNED_SKILL_TOKENS) {
        if (content.includes(token)) {
          errors.push(`banned token "${token}" in packages/${pkg}/assets/skills/${skillName}/SKILL.md`)
        }
      }
      for (const rel of extractReferencedResources(content)) {
        const target = join(skillDir, rel)
        if (!existsSync(target)) {
          errors.push(`missing resource "${rel}" cited in packages/${pkg}/assets/skills/${skillName}/SKILL.md`)
        }
      }
    }
  }

  return errors
}
