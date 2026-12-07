/**
 * Property-Based Tests for Market Bundles (A-BATCH-01-AUTHORITY-HOME-BASE).
 *
 * Covers historical bugs:
 * - BUG-002: Service-providing connector rows in preset agent.cordis.yml are wrapped in cordis:group + isolate.
 * - BUG-004: Market bundle host entry exports getPresetContribution and cordis.patch.yml registers installer on host plane.
 * - BUG-112: Preset contribution slicing normalizes CRLF -> LF identically across LF and CRLF checkouts.
 * - BUG-335: Every connector dataplane row in market bundle cordis.patch.yml declares inject: ['tradingMarketDataRegistry'].
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { getPresetContribution as getCryptoContribution } from '../src/index.ts'
import { getPresetContribution as getCnContribution } from '../../cn/src/index.ts'
import { getPresetContribution as getHkContribution } from '../../hk/src/index.ts'
import { getPresetContribution as getUsContribution } from '../../us/src/index.ts'
import { getPresetContribution as getFuturesContribution } from '../../futures/src/index.ts'
import { getPresetContribution as getGlobalContribution } from '../../global/src/index.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const MARKETS = ['crypto', 'us', 'cn', 'hk', 'futures', 'global'] as const
type Market = (typeof MARKETS)[number]

const CONTRIBUTION_LOADERS: Record<Market, () => Promise<{ market: Market; traderRows: string }>> = {
  crypto: getCryptoContribution,
  cn: getCnContribution,
  hk: getHkContribution,
  us: getUsContribution,
  futures: getFuturesContribution,
  global: getGlobalContribution,
}

interface PresetEntry {
  id?: string
  name?: string
  group?: boolean
  isolate?: Record<string, unknown>
  config?: unknown
}

function normalizeAndSlice(rawAsset: string, anchor: string): string {
  const normalized = rawAsset.replace(/\r\n/g, '\n')
  const start = normalized.indexOf(anchor)
  if (start < 0) throw new Error(`Missing anchor ${anchor}`)
  return normalized.slice(start)
}

describe('market bundle property invariants (BUG-002, BUG-004, BUG-112, BUG-335)', () => {
  it('operator verifies every service-providing connector row in bundle preset YAML is wrapped in an isolated cordis:group (BUG-002)', () => {
    // Given all 6 market bundle preset agent.cordis.yml files
    const marketArb = gen.constantFrom(...MARKETS)

    // When parsing each market preset YAML and inspecting every row
    // Then no top-level connector row exists bare; every connector sits inside a cordis:group with group=true and isolate map
    assertProperty(marketArb, (market) => {
      const presetPath = join(REPO_ROOT, 'packages', market, 'assets', 'preset', `${market}-trader`, 'agent.cordis.yml')
      expect(existsSync(presetPath)).toBe(true)
      const rows = parseYaml(readFileSync(presetPath, 'utf8')) as PresetEntry[]
      expect(Array.isArray(rows)).toBe(true)

      let connectorCount = 0
      for (const row of rows) {
        // Connector rows must never appear bare at top level
        expect(String(row.name ?? '')).not.toMatch(/^@dshtrading\/connector-/)
        if (row.name === 'cordis:group') {
          expect(row.group).toBe(true)
          expect(row.isolate).toBeDefined()
          const isolateValues = Object.values(row.isolate ?? {})
          expect(isolateValues.length).toBeGreaterThan(0)
          expect(isolateValues.every((v) => v === true)).toBe(true)
          const children = Array.isArray(row.config) ? (row.config as PresetEntry[]) : []
          for (const child of children) {
            if (typeof child.name === 'string' && child.name.startsWith('@dshtrading/connector-')) {
              connectorCount += 1
            }
          }
        }
      }
      expect(connectorCount).toBeGreaterThan(0)
    }, { seed: 0x002a0001, runs: 40, label: 'BUG-002-preset-isolate-group' })
  })

  it('operator verifies every market bundle registers preset installer on host plane and exports getPresetContribution (BUG-004)', async () => {
    // Given all 6 market bundles (crypto, us, cn, hk, futures, global)
    const marketArb = gen.constantFrom(...MARKETS)

    // When loading each bundle's cordis.patch.yml and host getPresetContribution()
    // Then cordis.patch.yml uses insert-only host rows including the bundle installer and getPresetContribution yields valid rows
    await assertAsyncProperty(marketArb, async (market) => {
      const patchPath = join(REPO_ROOT, 'packages', market, 'cordis.patch.yml')
      const patch = parseYaml(readFileSync(patchPath, 'utf8')) as Array<{ insert?: Array<{ id?: string; name?: string }> }>
      expect(Array.isArray(patch)).toBe(true)
      const inserted = patch.flatMap((entry) => (Array.isArray(entry.insert) ? entry.insert : []))
      const installerRow = inserted.find((row) => row.id === `dsh-trading-${market}-installer`)
      expect(installerRow).toBeDefined()
      expect(installerRow?.name).toBe(`@dshtrading/${market}`)

      const contrib = await CONTRIBUTION_LOADERS[market]()
      expect(contrib.market).toBe(market)
      const parsed = parseYaml(contrib.traderRows) as PresetEntry[]
      expect(Array.isArray(parsed)).toBe(true)
      expect(parsed.some((r) => r.id === `dsh-trading-${market}-kit`)).toBe(true)
    }, { seed: 0x004a0001, runs: 30, label: 'BUG-004-host-plane-installer' })
  })

  it('operator verifies CRLF vs LF line endings produce byte-for-byte identical preset contributions (BUG-112)', async () => {
    // Given real market preset files and generated mixed LF/CRLF YAML variations
    const caseArb = gen.record({
      market: gen.constantFrom(...MARKETS),
      leadingComment: gen.string({ minLength: 0, maxLength: 24, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 _-' }),
      mixedEndings: gen.bool(),
    })

    // When converting preset assets between LF and CRLF and extracting traderRows
    // Then normalized output is byte-for-byte identical with zero carriage returns and matches getPresetContribution()
    await assertAsyncProperty(caseArb, async ({ market, leadingComment, mixedEndings }) => {
      const presetPath = join(REPO_ROOT, 'packages', market, 'assets', 'preset', `${market}-trader`, 'agent.cordis.yml')
      const lfAsset = readFileSync(presetPath, 'utf8').replace(/\r\n/g, '\n')
      const realContrib = await CONTRIBUTION_LOADERS[market]()
      expect(realContrib.traderRows).not.toContain('\r')

      // Find the first connector anchor line from the real contribution
      const firstLine = realContrib.traderRows.split('\n')[0]! + '\n'
      const prefixedLf = `# ${leadingComment}\n${lfAsset}`
      const crlfAsset = mixedEndings
        ? prefixedLf.split('\n').reduce((acc, line, idx) => (idx === 0 ? line : `${acc}${idx % 2 === 1 ? '\r\n' : '\n'}${line}`), '')
        : prefixedLf.replace(/\n/g, '\r\n')

      const fromLf = normalizeAndSlice(prefixedLf, firstLine)
      const fromCrlf = normalizeAndSlice(crlfAsset, firstLine)
      expect(fromCrlf).toBe(fromLf)
      expect(fromCrlf).toBe(realContrib.traderRows)
      expect(fromCrlf).not.toContain('\r')
    }, { seed: 0x112a0001, runs: 40, label: 'BUG-112-crlf-normalization' })
  })

  it('operator verifies every market bundle dataplane row declares tradingMarketDataRegistry inject dependency (BUG-335)', () => {
    // Given all 6 market bundle cordis.patch.yml files
    const marketArb = gen.constantFrom(...MARKETS)

    // When parsing all insert rows in each market bundle cordis.patch.yml
    // Then every connector dataplane row explicitly declares inject containing tradingMarketDataRegistry
    assertProperty(marketArb, (market) => {
      const patchPath = join(REPO_ROOT, 'packages', market, 'cordis.patch.yml')
      const patch = parseYaml(readFileSync(patchPath, 'utf8')) as Array<{
        insert?: Array<{ id?: string; name?: string; inject?: string[] }>
      }>
      expect(Array.isArray(patch)).toBe(true)
      const rows = patch.flatMap((block) => (Array.isArray(block.insert) ? block.insert : []))
      const dataplaneRows = rows.filter(
        (r) => typeof r.name === 'string' && r.name.startsWith('@dshtrading/connector-') && r.name.includes('dataplane'),
      )
      expect(dataplaneRows.length).toBeGreaterThan(0)
      for (const row of dataplaneRows) {
        expect(Array.isArray(row.inject)).toBe(true)
        expect(row.inject).toContain('tradingMarketDataRegistry')
      }
    }, { seed: 0x335a0001, runs: 40, label: 'BUG-335-dataplane-inject-registry' })
  })
})
