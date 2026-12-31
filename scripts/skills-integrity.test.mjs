/**
 * Plugin-only trading skills integrity and anti-leakage gate tests.
 */
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  auditPluginSkills,
  distributableContentError,
  MIN_SKILL_BYTES,
  REPO_DEV_SKILLS,
} from './skills-integrity.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

describe('plugin-only trading skills integrity', () => {
  it('operator verifies zero trading skills leak into .agents/skills and all bundled plugin skills pass audit', () => {
    // Given the repository root with plugin-owned skills in base and kit-crypto
    const agentsEntries = readdirSync(join(ROOT, '.agents', 'skills'))
      .filter((name) => !name.startsWith('.'))
      .sort()
    const baseEntries = readdirSync(join(ROOT, 'packages', 'base', 'assets', 'skills')).sort()
    const cryptoEntries = readdirSync(join(ROOT, 'packages', 'kit-crypto', 'assets', 'skills')).sort()

    // When running the full plugin-skill audit across the workspace
    const errors = auditPluginSkills(ROOT)

    // Then .agents/skills holds only repo-maintainer skills, base/kit-crypto own exactly 8 + 1 skills, and audit returns zero errors
    expect(errors).toEqual([])
    expect(agentsEntries).toEqual([...REPO_DEV_SKILLS].sort())
    expect(baseEntries).toEqual([
      'company-analysis',
      'content-insight',
      'indicator-authoring',
      'knowledge-curation',
      'trading-notes-setup',
      'trading-risk-checklist',
      'trading-strategy-paradigms',
      'weekly-trading-plan',
    ])
    expect(cryptoEntries).toEqual(['crypto-instrument-analysis'])
    expect(existsSync(join(ROOT, 'scripts', 'sync-skills.mjs'))).toBe(false)
  })

  it('admin verifies distributableContentError rejects symlink path pointers and short fragments', () => {
    // Given a relative symlink pointer string, a short stub below MIN_SKILL_BYTES, and a valid body
    const pointer = '../../../packages/kit-cn/assets/skills/cn-risk-checklist.md'
    const fragment = '# 空壳\n'
    const valid = `# 风控清单\n${'开仓前逐项核对。\n'.repeat(80)}`

    // When validating each sample
    const pointerErr = distributableContentError(pointer)
    const fragmentErr = distributableContentError(fragment)
    const validErr = distributableContentError(valid)

    // Then path pointers and stubs are rejected with actionable reasons while full bodies pass
    expect(pointerErr).toContain('路径指针')
    expect(fragmentErr).toContain(String(Buffer.byteLength(fragment, 'utf8')))
    expect(Buffer.byteLength(valid, 'utf8')).toBeGreaterThan(MIN_SKILL_BYTES)
    expect(validErr).toBeNull()
  })
})
