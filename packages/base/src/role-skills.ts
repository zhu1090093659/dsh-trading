import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { BUNDLED_SKILL_RANK, type SkillCandidate, type SkillProvider, type SkillResourceBase } from '@deepseek-ai/dsh-skill'

export const name = 'dsh-trading-role-skills'
export const inject = ['skills']

/** 技能文档前置 YAML frontmatter 的解析结果。 */
export interface ParsedSkillDocument {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly content: string
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u

/**
 * 解析并剥离 SKILL.md 的 YAML frontmatter（单一真源，与官方 dsh-skill-office 同口径）。
 * 缺失 frontmatter、缺少 name/description 或 YAML 语法非法时 fail-fast 抛错。
 */
export function parseSkillDocument(raw: string, filePath: string): ParsedSkillDocument {
  const match = FRONTMATTER_RE.exec(raw)
  if (match?.[1] === undefined) throw new Error(`Skill ${filePath} has no YAML frontmatter`)
  const metadata: unknown = parseYaml(match[1])
  if (typeof metadata !== 'object' || metadata === null) {
    throw new Error(`Skill ${filePath} frontmatter must be a YAML object`)
  }
  const record = metadata as Record<string, unknown>
  const skillName = typeof record.name === 'string' ? record.name.trim() : ''
  const description = typeof record.description === 'string' ? record.description.trim() : ''
  const whenToUse = typeof record.whenToUse === 'string' && record.whenToUse.trim().length > 0
    ? record.whenToUse.trim()
    : undefined
  if (skillName.length === 0) throw new Error(`Skill ${filePath} frontmatter missing name`)
  if (description.length === 0) throw new Error(`Skill ${filePath} frontmatter missing description`)
  return {
    name: skillName,
    description,
    ...(whenToUse !== undefined ? { whenToUse } : {}),
    content: raw.slice(match[0].length).trim(),
  }
}

/** 若正文含 YAML frontmatter 则剥离并返回纯正文，供合成测试夹具兼容。 */
export function stripSkillFrontmatter(raw: string): string {
  const match = FRONTMATTER_RE.exec(raw)
  return match ? raw.slice(match[0].length).trim() : raw
}

/** @dshtrading/base 内置并仅经插件注册的 8 个跨市场/通用交易技能（按目录顺序）。 */
export const BASE_SKILL_NAMES = [
  'trading-risk-checklist',
  'company-analysis',
  'trading-strategy-paradigms',
  'indicator-authoring',
  'weekly-trading-plan',
  'content-insight',
  'knowledge-curation',
  'trading-notes-setup',
] as const

/** Concrete candidate: this provider always supplies path, resourceBase, and a URL locator. */
type RoleCandidate = SkillCandidate & { readonly path: string; readonly resourceBase: SkillResourceBase; readonly locator: URL }

function loadBaseCandidate(skillName: string): RoleCandidate {
  const skillDirUrl = new URL(`../assets/skills/${skillName}/`, import.meta.url)
  const locator = new URL('SKILL.md', skillDirUrl)
  const skillPath = fileURLToPath(locator)
  const parsed = parseSkillDocument(readFileSync(locator, 'utf8'), skillPath)
  if (parsed.name !== skillName) {
    throw new Error(`Skill ${skillPath} frontmatter name "${parsed.name}" does not match directory "${skillName}"`)
  }
  return {
    name: parsed.name,
    description: parsed.description,
    ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
    invocation: { modelInvocable: true, userInvocable: true },
    provider: name,
    source: 'bundled',
    path: skillPath,
    resourceBase: { kind: 'directory', path: fileURLToPath(skillDirUrl) },
    rank: BUNDLED_SKILL_RANK,
    locator,
  }
}

const CANDIDATES: RoleCandidate[] = BASE_SKILL_NAMES.map(loadBaseCandidate)

export const provider: SkillProvider = {
  name,
  list: async () => CANDIDATES,
  async get(requested, _options) {
    const candidate = CANDIDATES.find(c => c.name === requested.name)
    if (!candidate) throw new Error(`Unknown role skill: ${requested.name}`)
    const parsed = parseSkillDocument(await readFile(candidate.locator, 'utf8'), candidate.path)
    return {
      name: candidate.name,
      description: parsed.description,
      ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
      invocation: candidate.invocation,
      provider: name,
      source: 'bundled',
      path: candidate.path,
      resourceBase: candidate.resourceBase,
      content: parsed.content,
    }
  },
}
// ── 市场 kit 共用的 Config 段 ───────────────────────────────────────────────────

/** 白名单字段的配置形态：字段缺席 = 全量，显式 `[]` = 空面。 */
export interface SkillWhitelistConfig {
  /** 角色预设按需收窄技能面；字段缺席保持全量捆绑目录，显式空数组才表示不下发任何技能。 */
  skills?: string[] | null
}

/** 市场 kit 的 Config 段（交易安全默认值 + 白名单字段），六个 kit 逐字节相同。 */
export interface KitConfig extends SkillWhitelistConfig {
  dryRun: boolean
  liveTrading: boolean
}

/**
 * 白名单字段：缺席必须保持 undefined —— `Schema.array()` 会把缺席字段归一成 `[]`，
 * 而 `[]` 是「显式空面」，两者语义不同（曾因此让 master preset 注册出零技能）。
 */
export function skillWhitelistField() {
  return Schema.union([Schema.array(Schema.string()), Schema.const(null)]).default(null)
}

/** kit 的 Config schema：dryRun 默认 true、liveTrading 默认 false（交易安全默认值）。 */
export function kitConfigSchema(): Schema<KitConfig> {
  return Schema.object({
    dryRun: Schema.boolean().default(true),
    liveTrading: Schema.boolean().default(false),
    skills: skillWhitelistField(),
  })
}

// ── 白名单视图（三态语义）与注册骨架 ────────────────────────────────────────────

/** 未知名 fail-fast 的措辞：基座 role-skills 与市场 kit 各有一套既有对外文案。 */
export interface SkillWhitelistMessages {
  unknownNames(names: readonly string[]): string
  notInWhitelist(name: string): string
}

export const roleSkillMessages: SkillWhitelistMessages = {
  unknownNames: names => `Unknown role skills: ${names.join(', ')}`,
  notInWhitelist: name => `Unknown role skill: ${name}`,
}

export function kitSkillMessages(tag: string): SkillWhitelistMessages {
  return {
    unknownNames: names => `[${tag}] unknown skills in whitelist: ${names.join(', ')}`,
    notInWhitelist: name => `[${tag}] skill not in whitelist: ${name}`,
  }
}

/**
 * 白名单视图的三态语义：缺席 = 全量（原样返回 provider，保持身份相等）、显式 `[]` = 空面、
 * 未知名 fail-fast 不静默缩面；白名单外的 get 拒绝分发。
 */
export function skillWhitelistView<C extends SkillCandidate>(
  provider: SkillProvider,
  candidates: readonly C[],
  messages: SkillWhitelistMessages,
): (allowed?: readonly string[] | null) => SkillProvider {
  const known = new Set(candidates.map(candidate => candidate.name))
  return allowed => {
    if (!allowed) return provider
    const unknown = allowed.filter(name => !known.has(name))
    if (unknown.length > 0) throw new Error(messages.unknownNames(unknown))
    const active = candidates.filter(candidate => allowed.includes(candidate.name))
    return {
      name: provider.name,
      list: () => Promise.resolve(active),
      async get(requested, options) {
        if (!active.some(candidate => candidate.name === requested.name)) throw new Error(messages.notInWhitelist(requested.name))
        return provider.get(requested, options)
      },
    }
  }
}

/**
 * 注册骨架：`registerProvider` 收的是 thunk，白名单在**取用时**才解析，所以这里必须现读
 * config —— 提前求值会让后续下发的 config 失效。
 */
export function registerSkillProvider(
  ctx: Pick<Context, 'skills'>,
  config: SkillWhitelistConfig,
  view: (allowed?: readonly string[] | null) => SkillProvider,
): void {
  ctx.skills.registerProvider(() => view(config.skills))
}

/** 基座 role-skills 行自身的 Config：只有白名单一个字段。 */
export interface Config extends SkillWhitelistConfig {}
export const Config: Schema<Config> = Schema.object({ skills: skillWhitelistField() })
export const providerForSkills = skillWhitelistView(provider, CANDIDATES, roleSkillMessages)

export function apply(ctx: Context, config: Config): void {
  registerSkillProvider(ctx, config, providerForSkills)
}
