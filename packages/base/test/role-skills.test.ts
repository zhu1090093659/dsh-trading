import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { BASE_SKILL_NAMES, Config, parseSkillDocument, provider, providerForSkills } from '../src/role-skills.js'

const EXPECTED_SKILLS = [
  'trading-risk-checklist',
  'company-analysis',
  'trading-strategy-paradigms',
  'indicator-authoring',
  'weekly-trading-plan',
  'content-insight',
  'knowledge-curation',
  'trading-notes-setup',
]

describe('dsh-trading-role-skills provider', () => {
  it('operator verifies all 8 base skills expose stripped bodies, path, and directory resourceBase', async () => {
    // Given the bundled base role-skills provider
    const candidates = await provider.list()

    // When listing all candidates and loading each skill definition
    // Then all 8 consolidated skills load cleanly with stripped YAML frontmatter, absolute path, and directory resourceBase
    expect(candidates.map(c => c.name)).toEqual(EXPECTED_SKILLS)
    expect([...BASE_SKILL_NAMES]).toEqual(EXPECTED_SKILLS)
    for (const candidate of candidates) {
      const skill = await provider.get(candidate)
      expect(skill.name).toBe(candidate.name)
      expect(skill.provider).toBe('dsh-trading-role-skills')
      expect(skill.source).toBe('bundled')
      expect(skill.path).toBe(candidate.path)
      expect(skill.path?.endsWith(`${candidate.name}/SKILL.md`) || skill.path?.endsWith(`${candidate.name}\\SKILL.md`)).toBe(true)
      expect(skill.resourceBase?.kind).toBe('directory')
      expect(skill.content.startsWith('---')).toBe(false)
      expect(skill.content.length).toBeGreaterThan(200)
    }

    const risk = await provider.get({ name: 'trading-risk-checklist' })
    const riskBase = risk.resourceBase && risk.resourceBase.kind === 'directory' ? risk.resourceBase.path : ''
    for (const market of ['cn', 'us', 'hk', 'crypto', 'futures', 'global']) {
      expect(existsSync(join(riskBase, 'references', `${market}.md`))).toBe(true)
      expect(risk.content).toContain(`references/${market}.md`)
    }

    const company = await provider.get({ name: 'company-analysis' })
    expect(company.content).toContain('company-analysis')
    expect(company.content).not.toContain('wind-mcp')

    const plan = await provider.get({ name: 'weekly-trading-plan' })
    expect(plan.content).toContain('indicator_get_values')
    expect(plan.content).toContain('六道闸门')
    expect(plan.content).not.toContain('kdas.py')
    expect(plan.content).not.toContain('PURR')

    const insight = await provider.get({ name: 'content-insight' })
    expect(insight.content).toContain('whisper_asr.py')
    expect(insight.content).not.toContain('bili_transcribe.js')
    const insightBase = insight.resourceBase
    expect(insightBase?.kind).toBe('directory')
    expect(insightBase && insightBase.kind === 'directory' ? insightBase.path : '').toMatch(/assets[\\/]skills[\\/]content-insight[\\/]?$/)
  })

  it('operator verifies unknown role skills and malformed frontmatter fail fast', async () => {
    // Given an unknown skill name and malformed frontmatter inputs
    // When requesting an unknown skill or parsing invalid SKILL.md documents
    // Then each fails fast with an explicit error
    await expect(provider.get({ name: 'no-such-skill' })).rejects.toThrow('Unknown role skill')
    expect(() => parseSkillDocument('# no frontmatter', 'bad.md')).toThrow('no YAML frontmatter')
    expect(() => parseSkillDocument('---\nname: only-name\n---\nbody', 'bad.md')).toThrow('missing description')
    expect(() => parseSkillDocument('---\ndescription: only-desc\n---\nbody', 'bad.md')).toThrow('missing name')
  })

  it('operator verifies whitelist narrows catalog, blocks out-of-list gets, and preserves full catalog when absent', async () => {
    // Given a restricted whitelist for company-analysis
    const scoped = providerForSkills(['company-analysis'])

    // When listing and loading both allowed and disallowed skills
    const listed = await scoped.list()
    const allowed = await scoped.get({ name: 'company-analysis' })

    // Then only allowed skills are visible/loadable, disallowed throws, and omitted whitelist returns full provider
    expect(listed.map(c => c.name)).toEqual(['company-analysis'])
    expect(allowed.name).toBe('company-analysis')
    await expect(scoped.get({ name: 'content-insight' })).rejects.toThrow('Unknown role skill')
    expect(() => providerForSkills(['no-such-skill'])).toThrow('Unknown role skills')
    expect(providerForSkills()).toBe(provider)
  })

  it('operator verifies missing Config.skills stays undefined while explicit empty array hides all skills', async () => {
    // Given an omitted skills field and an explicit empty array
    const parsed = Config({})
    const empty = Config({ skills: [] })

    // When resolving provider views for both configs
    const defaultView = providerForSkills(parsed.skills)
    const emptyList = await providerForSkills(empty.skills).list()

    // Then omitted keeps the full provider identity while explicit [] exposes zero skills
    expect(parsed.skills).toBeUndefined()
    expect(defaultView).toBe(provider)
    expect(empty.skills).toEqual([])
    expect(emptyList).toEqual([])
  })

  it('user gets a fail-fast rejection for an unknown whitelist name instead of a silently shrunk surface', () => {
    // Given a whitelist mixing a known skill with a name no candidate provides
    let scoped: ReturnType<typeof providerForSkills> | undefined
    // When the whitelist view is built for that list
    // Then it fails fast rather than returning a quiet subset
    expect(() => {
      scoped = providerForSkills(['company-analysis', 'no-such-skill'])
    }).toThrow('Unknown role skills: no-such-skill')
    expect(scoped).toBeUndefined()
  })
})
