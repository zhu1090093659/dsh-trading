/**
 * Property-Based Tests for @dshtrading/api (A-BATCH-01-AUTHORITY-HOME-BASE).
 *
 * Covers historical bugs:
 * - BUG-240: Cordis augmentation anchor (`CordisContext`) must survive in emitted lib/index.d.ts
 *            with bare `@deepseek-ai/cordis` import specifier so consumer Context identity never splits.
 */
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { assertProperty, gen } from '../../test-support/src/pbt.ts'

const SRC_INDEX = fileURLToPath(new URL('../src/index.ts', import.meta.url))
const LIB_DTS = fileURLToPath(new URL('../lib/index.d.ts', import.meta.url))
const TSDOWN_CFG = fileURLToPath(new URL('../tsdown.config.ts', import.meta.url))

describe('api dts augmentation invariants (BUG-240)', () => {
  it('operator verifies Cordis Context augmentation anchor and all augmented service keys survive in built dts (BUG-240)', () => {
    // Given packages/api/src/index.ts, tsdown.config.ts, and built lib/index.d.ts
    const srcText = readFileSync(SRC_INDEX, 'utf8')
    expect(existsSync(LIB_DTS)).toBe(true)
    const dtsText = readFileSync(LIB_DTS, 'utf8')
    const tsdownText = readFileSync(TSDOWN_CFG, 'utf8')

    // Extract every service property declared inside `declare module '@deepseek-ai/cordis'` in src/index.ts
    const augMatch = srcText.match(/declare module ['"]@deepseek-ai\/cordis['"]\s*\{[\s\S]*?interface Context\s*\{([\s\S]*?)\}/)
    expect(augMatch).not.toBeNull()
    const declaredKeys = [...augMatch![1]!.matchAll(/^\s*([A-Za-z0-9_]+)\s*\??:/gm)].map((m) => m[1]!)
    expect(declaredKeys.length).toBeGreaterThan(0)

    // When checking the emitted declaration anchor and randomly sampled declared Context keys
    // Then CordisContext is imported from bare '@deepseek-ai/cordis', re-exported, and every key exists in lib/index.d.ts
    expect(srcText).toMatch(/import type\s*\{\s*Context as CordisContext\s*\}\s*from\s*['"]@deepseek-ai\/cordis['"]/)
    expect(srcText).toMatch(/export type\s*\{\s*CordisContext\s*\}/)
    expect(dtsText).toMatch(/import\s*(?:type\s*)?\{\s*Context as CordisContext\s*\}\s*from\s*["']@deepseek-ai\/cordis["']/)
    expect(dtsText).toMatch(/declare module\s*["']@deepseek-ai\/cordis["']/)
    expect(dtsText).not.toMatch(/node_modules\/\.pnpm\/.*cordis/)
    expect(tsdownText).toContain('packageConfig')

    assertProperty(gen.constantFrom(...declaredKeys), (serviceKey) => {
      const keyPattern = new RegExp(`\\b${serviceKey}\\s*\\??:`)
      expect(dtsText).toMatch(keyPattern)
    }, { seed: 0x240a0001, runs: Math.max(40, declaredKeys.length * 3), label: 'BUG-240-cordis-augmentation-keys' })
  })
})
