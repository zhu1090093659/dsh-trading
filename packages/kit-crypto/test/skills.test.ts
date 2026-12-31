import { describe, expect, it } from 'vitest'
import { Config, provider, providerForSkills } from '../src/index.ts'

const EXPECTED = ['crypto-instrument-analysis']

describe('kit-crypto skill provider', () => {
  it('operator verifies kit-crypto exposes only crypto-instrument-analysis with stripped frontmatter and paths', async () => {
    // Given the bundled kit-crypto skill provider
    const list = await provider.list()

    // When listing candidates and loading crypto-instrument-analysis
    const skill = await provider.get({ name: 'crypto-instrument-analysis', provider: 'dsh-trading-crypto' } as never)

    // Then only crypto-instrument-analysis is registered with frontmatter stripped, path, and directory resourceBase
    expect(list.map((c) => c.name)).toEqual(EXPECTED)
    expect(skill.name).toBe('crypto-instrument-analysis')
    expect(skill.provider).toBe('dsh-trading-crypto')
    expect(skill.source).toBe('bundled')
    expect(skill.path?.endsWith('crypto-instrument-analysis/SKILL.md') || skill.path?.endsWith('crypto-instrument-analysis\\SKILL.md')).toBe(true)
    expect(skill.resourceBase?.kind).toBe('directory')
    expect(skill.content.startsWith('---')).toBe(false)
    expect(skill.content).toContain('crypto_get_derivatives_history')
    expect(skill.content).toContain('crypto_set_leverage')
    expect(skill.content).not.toContain('合约下单未落地')
  })

  it('operator verifies unknown skill names fall back to the sole crypto candidate', async () => {
    // Given a lookup request for a nonexistent skill name
    // When calling provider.get directly
    const skill = await provider.get({ name: 'nonexistent' } as never)

    // Then the defensive fallback returns crypto-instrument-analysis
    expect(skill.name).toBe('crypto-instrument-analysis')
  })

  it('operator verifies providerForSkills enforces whitelist, empty catalog, fail-fast unknown, and Config defaults', async () => {
    // Given whitelist configs covering allowed, empty, unknown, and omitted skills
    const scoped = providerForSkills(['crypto-instrument-analysis'])
    const empty = providerForSkills([])
    const parsedDefault = Config({ dryRun: true, liveTrading: false })
    const parsedEmpty = Config({ skills: [] })

    // When querying each view
    const scopedList = await scoped.list()
    const scopedSkill = await scoped.get({ name: 'crypto-instrument-analysis' } as never)
    const emptyList = await empty.list()

    // Then whitelist matches exact entries, empty hides all skills, unknown fails fast, and omitted keeps full provider
    expect(scopedList.map((c) => c.name)).toEqual(['crypto-instrument-analysis'])
    expect(scopedSkill.name).toBe('crypto-instrument-analysis')
    expect(emptyList).toEqual([])
    await expect(empty.get({ name: 'crypto-instrument-analysis' } as never)).rejects.toThrow('not in whitelist')
    expect(() => providerForSkills(['no-such-skill'])).toThrow('unknown skills in whitelist')
    expect(providerForSkills()).toBe(provider)
    expect(parsedDefault.skills).toBeUndefined()
    expect(providerForSkills(parsedDefault.skills)).toBe(provider)
    expect(parsedEmpty.skills).toEqual([])
    expect(await providerForSkills(parsedEmpty.skills).list()).toEqual([])
  })
})
