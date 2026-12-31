/**
 * kit-futures skill migration contract: shared checklists now live in @dshtrading/base/role-skills;
 * this package retains Config compatibility and registers zero duplicate skills.
 */
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { apply, Config, inject, name } from '../src/index.ts'

describe('kit-futures plugin contract', () => {
  it('operator verifies kit-futures keeps safe Config defaults and registers zero skills', () => {
    // Given default and explicit-empty kit configs and a bare context
    const parsedDefault = Config({ dryRun: true, liveTrading: false })
    const parsedEmpty = Config({ skills: [] })
    const ctx = {} as unknown as Context

    // When invoking apply(ctx, parsedDefault)
    const result = apply(ctx, parsedDefault)

    // Then plugin metadata matches, skills are not injected, Config preserves dryRun/liveTrading/skills semantics, and apply is a no-op
    expect(name).toBe('dsh-trading-futures-kit')
    expect(inject).toEqual([])
    expect(parsedDefault.dryRun).toBe(true)
    expect(parsedDefault.liveTrading).toBe(false)
    expect(parsedDefault.skills).toBeUndefined()
    expect(parsedEmpty.skills).toEqual([])
    expect(result).toBeUndefined()
  })
})
