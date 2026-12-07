/**
 * Property-Based Tests for @dshtrading/base (A-BATCH-01-AUTHORITY-HOME-BASE).
 *
 * Covers historical bugs (16):
 * - BUG-003: Order/live-action gate matches `<market>_(place|cancel)_order` + `crypto_set_leverage` without dsh-trading- prefix.
 * - BUG-047: Non-strict sibling lookup (`ctx.get(key, false)`) never crashes boot when sibling services are unmounted.
 * - BUG-087: Every @dshtrading/* plugin referenced in packages/base/cordis.patch.yml is declared in packages/base/package.json dependencies.
 * - BUG-116: Master preset produced by composePresets always mounts @deepseek-ai/dsh-tool-jobs.
 * - BUG-122: Every role preset mounts dsh-skill-filesystem and dsh-tool-skill; master mounts bash and unrestricted role-skills (content-insight).
 * - BUG-137: base/market-tools emits structured unrouted/not-implemented errors and enforces MAX_TRADES_LIMIT bounds.
 * - BUG-149: Every preset's dsh-persona row specifies non-empty `prefix` and never emits legacy `text`.
 * - BUG-157: All 6 canonical markets including `futures` and `global` are uniformly recognized across market-tools, research-tools, and presets.
 * - BUG-164: Role/kit skill whitelist preserves full catalog for undefined/null while explicit [] restricts to empty and rejects unknown names.
 * - BUG-170: installFromLoader registers all presets cleanly without deadlock and disposes in reverse order.
 * - BUG-307: Every `./lib/<entry>.js` subpath export in packages/base/package.json is listed in packages/base/tsdown.config.ts and built.
 * - BUG-308: Master subagent delegate rows use `provider: 'spawn'` + valid `agentPreset` and omit removed `persona`/`toolFilter`.
 * - BUG-309: Persona `prefix` placeholders belong strictly to host-registered `{provider, model}` and never include `{{cwd}}`.
 * - BUG-317: Every preset with `tool-bootstrap` declares non-empty `shellTools` and mounts the required shell tool provider in that preset.
 * - BUG-346: tool-bootstrap `system-prompt/assemble` safely handles missing/undefined/empty `assembled.tools` without throwing TypeError.
 * - BUG-347: tool-bootstrap restricts phase-1 tool catalog at mount (`agent/status` running) before prompt assembly and lifts on promotion.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parse as parseYaml } from 'yaml'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { resolveContextService } from '../../api/src/connector-kit/dataplane.ts'
import {
  createGateListener,
  decideLiveActionGate,
  isLiveActionGateTool,
  isOrderGateTool,
} from '../src/index.ts'
import {
  apply as applyMarketTools,
  Config as MarketToolsConfig,
  createAccountTools,
  createMarketReadTools,
  createMarketTools,
  MARKETS as MARKET_TOOL_MARKETS,
  MAX_TRADES_LIMIT,
} from '../src/market-tools.ts'
import {
  composePresets,
  DELEGATE_PRESETS,
  installFromLoader,
  MARKETS as PRESET_MARKETS,
  PRESET_IDS,
  type Market,
  type MarketContribution,
  type PresetRegistry,
} from '../src/presets.ts'
import {
  Config as ResearchToolsConfig,
} from '../src/research-tools.ts'
import {
  kitConfigSchema,
  kitSkillMessages,
  provider as roleSkillsProvider,
  providerForSkills,
  Config as RoleSkillsConfig,
  skillWhitelistView,
} from '../src/role-skills.ts'

const PKG_DIR = fileURLToPath(new URL('..', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))

function sampleContribution(market: Market): MarketContribution {
  return {
    market,
    traderRows: [
      `- id: dsh-trading-${market}-connector`,
      '  name: cordis:group',
      '  group: true',
      '  isolate:',
      `    trading${market[0]!.toUpperCase()}${market.slice(1)}MarketData: true`,
      '  config:',
      `    - id: dsh-trading-${market}-connector-primary`,
      `      name: '@dshtrading/connector-${market}'`,
      '      config:',
      '        enabled: true',
      `- id: dsh-trading-${market}-kit`,
      `  name: '@dshtrading/kit-${market}'`,
      '  config:',
      '    dryRun: true',
      '    liveTrading: false',
    ].join('\n'),
  }
}

const marketSubsetArb = gen.map(
  gen.tuple(
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.bool(),
    gen.int(0, 5),
  ),
  ([c, u, cn, hk, fu, gl, rot]): MarketContribution[] => {
    const flags = [c, u, cn, hk, fu, gl]
    const selected = PRESET_MARKETS.filter((_, idx) => flags[idx])
    // Rotate order to prove composePresets canonicalizes market order deterministically
    const rotated = selected.length > 0
      ? [...selected.slice(rot % selected.length), ...selected.slice(0, rot % selected.length)]
      : []
    return rotated.map(sampleContribution)
  },
)

describe('base approval gate and wiring invariants (BUG-003, BUG-047, BUG-087, BUG-307)', () => {
  it('operator verifies order and live-action gate matches real tool names across all markets without dsh-trading prefix (BUG-003)', async () => {
    // Given all canonical markets, mutating actions, arbitrary noise prefixes/suffixes, and dryRun values
    const caseArb = gen.record({
      market: gen.constantFrom(...MARKET_TOOL_MARKETS),
      action: gen.constantFrom('place' as const, 'cancel' as const),
      noise: gen.string({ minLength: 1, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789_-' }),
      dryRunVal: gen.constantFrom<unknown>(true, false, undefined, null, 'true', 1, 0, {}),
    })
    const listener = createGateListener()

    // When testing live-action names, prefixed names, read-only names, and waterfall listener decisions
    // Then canonical mutating tools always match and require approval unless dryRun === true, while prefixed/read tools never match
    await assertAsyncProperty(caseArb, async ({ market, action, noise, dryRunVal }) => {
      const realTool = `${market}_${action}_order`
      expect(isOrderGateTool(realTool)).toBe(true)
      expect(isLiveActionGateTool(realTool)).toBe(true)
      expect(isLiveActionGateTool('crypto_set_leverage')).toBe(true)

      // Legacy dsh-trading- prefix or extra suffixes must NOT falsely match
      expect(isOrderGateTool(`dsh-trading-${realTool}`)).toBe(false)
      expect(isOrderGateTool(`${realTool}_${noise}`)).toBe(false)
      expect(isOrderGateTool(`${market}_get_ticker`)).toBe(false)

      const decision = decideLiveActionGate(realTool, { dryRun: dryRunVal })
      if (dryRunVal === true) {
        expect(decision).toBeUndefined()
      } else {
        expect(decision?.kind).toBe('ask')
      }

      let nextCalled = 0
      const wfDecision = await listener(
        { name: realTool, arguments: { dryRun: dryRunVal } } as never,
        async () => {
          nextCalled += 1
          return { kind: 'allow' } as never
        },
      )
      if (dryRunVal === true) {
        expect(nextCalled).toBe(1)
        expect(wfDecision.kind).toBe('allow')
      } else {
        expect(nextCalled).toBe(0)
        expect(wfDecision.kind).toBe('ask')
      }
    }, { seed: 0x003a0001, runs: 80, label: 'BUG-003-order-gate-pattern' })
  })

  it('operator verifies non-strict sibling service lookup passes strict=false and never crashes when unmounted (BUG-047)', () => {
    // Given arbitrary sibling service keys and a Cordis-4-style strict-get context that throws unless strict === false
    const keyArb = gen.constantFrom(
      'tradingMarketDataRegistry',
      'tradingTradeRegistry',
      'tradingMarketRouter',
      'tradingEvents',
      'tradingHoldings',
      'tradingWatchlist',
      'tradingKnowledgeCards',
      'tradingCustomIndicators',
    )

    // When resolving unmounted sibling services via resolveContextService and base/market-tools apply
    // Then every lookup passes strict=false and returns undefined cleanly without throwing
    assertProperty(keyArb, (serviceKey) => {
      const strictCalls: Array<{ key: string; strict: boolean | undefined }> = []
      const strictCtx = {
        get(key: string, strict?: boolean) {
          strictCalls.push({ key, strict })
          if (strict !== false) {
            throw new Error(`strict ctx.get(${key}) forbidden for optional sibling`)
          }
          return undefined
        },
      }
      expect(resolveContextService(strictCtx as never, serviceKey)).toBeUndefined()
      expect(strictCalls).toEqual([{ key: serviceKey, strict: false }])
    }, { seed: 0x047a0001, runs: 40, label: 'BUG-047-non-strict-get' })

    // Also verify market-tools apply() looks up registries with strict=false when invoked
    const registered: Array<{ name: string; execute: (args: unknown) => Promise<unknown> }> = []
    const getFlags: Array<boolean | undefined> = []
    const ctx = {
      get(_key: string, strict?: boolean) {
        getFlags.push(strict)
        if (strict !== false) throw new Error('strict get crashed')
        return undefined
      },
      tools: {
        get: (n: string) => registered.find((t) => t.name === n),
        register: (t: { name: string; execute: (args: unknown) => Promise<unknown> }) => { registered.push(t) },
      },
    }
    applyMarketTools(ctx as never, { markets: ['crypto'] })
    expect(registered.length).toBeGreaterThan(0)
  })

  it('operator verifies every @dshtrading/* plugin referenced in base cordis.patch.yml is in base dependencies (BUG-087)', () => {
    // Given packages/base/cordis.patch.yml and packages/base/package.json
    const patchRaw = readFileSync(join(PKG_DIR, 'cordis.patch.yml'), 'utf8')
    const patch = parseYaml(patchRaw) as Array<{ insert?: Array<{ name?: string }>; name?: string }>
    const pkgJson = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) as {
      name: string
      dependencies?: Record<string, string>
    }
    const deps = new Set(Object.keys(pkgJson.dependencies ?? {}))

    const pluginNames: string[] = []
    for (const entry of patch) {
      if (typeof entry.name === 'string') pluginNames.push(entry.name)
      if (Array.isArray(entry.insert)) {
        for (const row of entry.insert) {
          if (typeof row.name === 'string') pluginNames.push(row.name)
        }
      }
    }
    const localPlugins = pluginNames
      .filter((n) => n.startsWith('@dshtrading/'))
      .map((n) => n.split('/').slice(0, 2).join('/'))
      .filter((pkg) => pkg !== pkgJson.name)
    expect(localPlugins.length).toBeGreaterThan(0)

    // When checking every sampled @dshtrading/* package referenced in base cordis.patch.yml
    // Then every referenced non-self @dshtrading/* package is declared in packages/base/package.json dependencies
    assertProperty(gen.constantFrom(...localPlugins), (pkgName) => {
      expect(deps.has(pkgName)).toBe(true)
    }, { seed: 0x087a0001, runs: Math.max(30, localPlugins.length * 3), label: 'BUG-087-base-dep-closure' })
  })

  it('operator verifies every ./lib/<entry>.js export in packages/base/package.json is declared in tsdown.config.ts and built (BUG-307)', () => {
    // Given packages/base/package.json exports and packages/base/tsdown.config.ts entries
    const pkgJson = JSON.parse(readFileSync(join(PKG_DIR, 'package.json'), 'utf8')) as {
      exports: Record<string, string | { default?: string; types?: string }>
    }
    const tsdownSrc = readFileSync(join(PKG_DIR, 'tsdown.config.ts'), 'utf8')
    const libExports: string[] = []
    for (const target of Object.values(pkgJson.exports)) {
      const def = typeof target === 'string' ? target : target.default
      if (typeof def === 'string' && def.startsWith('./lib/') && def.endsWith('.js')) {
        libExports.push(def.slice('./lib/'.length, -'.js'.length))
      }
    }
    expect(libExports).toEqual(expect.arrayContaining(['tool-batch', 'tool-index', 'tool-surface']))

    // When verifying each sampled subpath export against tsdown.config.ts and lib/ build output
    // Then src/<entry>.ts appears in tsdown.config.ts and lib/<entry>.js exists on disk
    assertProperty(gen.constantFrom(...libExports), (entryName) => {
      expect(tsdownSrc).toContain(`'src/${entryName}.ts'`)
      expect(existsSync(join(PKG_DIR, 'lib', `${entryName}.js`))).toBe(true)
    }, { seed: 0x307a0001, runs: Math.max(30, libExports.length * 3), label: 'BUG-307-base-build-entries' })
  })
})

describe('base presets and role-skills invariants (BUG-116, BUG-122, BUG-149, BUG-164, BUG-170, BUG-308, BUG-309, BUG-317)', () => {
  it('operator verifies composed presets uphold master jobs, skill wiring, persona prefix, delegates, prompt vars, and bootstrap shell tools (BUG-116, BUG-122, BUG-149, BUG-308, BUG-309, BUG-317)', () => {
    // Given arbitrary subsets and orderings of market contributions (from 0 to all 6 markets)
    // When composing all role and delegate presets via composePresets(contributions)
    // Then all 6 structural preset invariants hold across every generated market combination
    assertProperty(marketSubsetArb, (contributions) => {
      const presets = composePresets(contributions)
      const presetIds = new Set(presets.map((p) => p.id))
      expect(presets.length).toBe(PRESET_IDS.length + DELEGATE_PRESETS.length)

      const master = presets.find((p) => p.id === 'master')!
      expect(master).toBeDefined()

      // BUG-116: master preset always mounts @deepseek-ai/dsh-tool-jobs
      expect(master.plugins.some((row) => row.name === '@deepseek-ai/dsh-tool-jobs')).toBe(true)

      // BUG-122: master mounts bash and unrestricted @dshtrading/base/role-skills
      expect(master.plugins.some((row) => row.name === '@deepseek-ai/dsh-tool-bash')).toBe(true)
      const masterRoleSkills = master.plugins.find((row) => row.name === '@dshtrading/base/role-skills')
      expect(masterRoleSkills).toBeDefined()
      expect((masterRoleSkills?.config as { skills?: unknown } | undefined)?.skills).toBeUndefined()

      // BUG-308: master subagent delegate rows use provider='spawn', valid agentPreset, no legacy persona/toolFilter
      const delegateRows = master.plugins.filter((row) => row.name === '@deepseek-ai/dsh-tool-subagent')
      expect(delegateRows.length).toBe(DELEGATE_PRESETS.length)
      for (const row of delegateRows) {
        const cfg = (row.config ?? {}) as Record<string, unknown>
        expect(cfg.provider).toBe('spawn')
        expect(typeof cfg.agentPreset).toBe('string')
        expect(presetIds.has(cfg.agentPreset as string)).toBe(true)
        expect('persona' in cfg).toBe(false)
        expect('toolFilter' in cfg).toBe(false)
      }

      for (const preset of presets) {
        // BUG-122: every preset mounts dsh-skill-filesystem and dsh-tool-skill
        expect(preset.plugins.some((row) => row.name === '@deepseek-ai/dsh-skill-filesystem')).toBe(true)
        expect(preset.plugins.some((row) => row.name === '@deepseek-ai/dsh-tool-skill')).toBe(true)

        // BUG-149: every dsh-persona row specifies non-empty prefix and never legacy text
        const personaRow = preset.plugins.find((row) => row.name === '@deepseek-ai/dsh-persona')
        expect(personaRow).toBeDefined()
        const personaCfg = (personaRow?.config ?? {}) as Record<string, unknown>
        expect(typeof personaCfg.prefix).toBe('string')
        expect((personaCfg.prefix as string).trim().length).toBeGreaterThan(0)
        expect('text' in personaCfg).toBe(false)

        // BUG-309: every {{var}} placeholder in persona prefix is strictly in {provider, model} and never {{cwd}}
        const prefix = personaCfg.prefix as string
        expect(prefix).not.toContain('{{cwd}}')
        const vars = [...prefix.matchAll(/\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g)].map((m) => m[1]!)
        for (const v of vars) {
          expect(['provider', 'model']).toContain(v)
        }

        // BUG-317: every preset mounting tool-bootstrap declares non-empty shellTools and mounts matching shell provider
        const bootstrapRow = preset.plugins.find((row) => row.name === '@dshtrading/base/tool-bootstrap')
        if (bootstrapRow !== undefined) {
          const bootCfg = (bootstrapRow.config ?? {}) as { shellTools?: unknown }
          expect(Array.isArray(bootCfg.shellTools)).toBe(true)
          const shellTools = bootCfg.shellTools as string[]
          expect(shellTools.length).toBeGreaterThan(0)
          if (shellTools.includes('bash')) {
            expect(preset.plugins.some((row) => row.name === '@deepseek-ai/dsh-tool-bash')).toBe(true)
          }
        }
      }
    }, { seed: 0x116a0001, runs: 64, label: 'BUG-116-122-149-308-309-317-presets' })
  })

  it('operator verifies skill whitelist distinguishes undefined/null (full catalog) from explicit [] (empty) and rejects unknown names (BUG-164)', async () => {
    // Given the role-skills catalog and generated valid subsets plus unknown skill names
    const allSkills = (await roleSkillsProvider.list({} as never)).map((c) => c.name)
    expect(allSkills).toContain('content-insight')
    expect(allSkills).toContain('company-analysis')

    const subsetArb = gen.record({
      mode: gen.constantFrom('undefined' as const, 'null' as const, 'empty' as const, 'subset' as const, 'unknown' as const),
      mask: gen.array(gen.bool(), { minLength: allSkills.length, maxLength: allSkills.length }),
      badName: gen.map(
        gen.string({ minLength: 1, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz' }),
        (s) => `unknown-skill-${s}`,
      ),
    })

    // When resolving config schemas and providerForSkills across all whitelist states
    // Then undefined/null preserves all skills, explicit [] yields zero skills, subsets match exactly, and unknown throws
    await assertAsyncProperty(subsetArb, async ({ mode, mask, badName }) => {
      // Schema default must stay nullish (never normalize omitted skills to [])
      const parsedRoleCfg = RoleSkillsConfig({})
      expect(parsedRoleCfg.skills == null).toBe(true)
      expect(Array.isArray(parsedRoleCfg.skills)).toBe(false)
      const parsedKitCfg = kitConfigSchema()({})
      expect(parsedKitCfg.skills == null).toBe(true)
      expect(Array.isArray(parsedKitCfg.skills)).toBe(false)
      expect(parsedKitCfg.dryRun).toBe(true)
      expect(parsedKitCfg.liveTrading).toBe(false)

      if (mode === 'undefined' || mode === 'null') {
        const view = providerForSkills(mode === 'undefined' ? undefined : null)
        expect(view).toBe(roleSkillsProvider)
        const listed = await view.list({} as never)
        expect(listed.map((c) => c.name)).toEqual(allSkills)
      } else if (mode === 'empty') {
        const view = providerForSkills([])
        const listed = await view.list({} as never)
        expect(listed).toEqual([])
        await expect(view.get({ name: allSkills[0]! } as never, {} as never)).rejects.toThrow()
      } else if (mode === 'subset') {
        const chosen = allSkills.filter((_, idx) => mask[idx])
        const view = providerForSkills(chosen)
        const listed = await view.list({} as never)
        expect(listed.map((c) => c.name)).toEqual(chosen)
      } else {
        const customView = skillWhitelistView(roleSkillsProvider, await roleSkillsProvider.list({} as never), kitSkillMessages('pbt'))
        expect(() => customView([badName])).toThrow(/unknown skills/i)
      }
    }, { seed: 0x164a0001, runs: 60, label: 'BUG-164-skill-whitelist' })
  })

  it('operator verifies installFromLoader completes without deadlock across arbitrary enabled/disabled loader entries (BUG-170)', async () => {
    // Given arbitrary loader entry lists mixing enabled markets, disabled markets, and unrelated plugins
    const loaderArb = gen.record({
      enabledFlags: gen.tuple(gen.bool(), gen.bool(), gen.bool(), gen.bool(), gen.bool(), gen.bool()),
      disabledExtra: gen.bool(),
    })

    // When invoking installFromLoader and then running every returned disposer
    // Then all 7 presets register cleanly without deadlock and disposing removes every registered preset
    await assertAsyncProperty(loaderArb, async ({ enabledFlags, disabledExtra }) => {
      const entries = PRESET_MARKETS.map((m, idx) => ({
        disabled: !enabledFlags[idx],
        options: { name: `@dshtrading/${m}` },
      }))
      if (disabledExtra) {
        entries.push({ disabled: false, options: { name: '@dshtrading/unrelated-plugin' } })
      }
      const registered = new Map<string, unknown>()
      const disposedOrder: string[] = []
      const registry: PresetRegistry = {
        async register(definition) {
          registered.set(definition.id, definition)
          return async () => {
            registered.delete(definition.id)
            disposedOrder.push(definition.id)
          }
        },
      }
      const loader = {
        entries: () => entries,
        import: async (pkgName: string) => {
          const market = pkgName.replace('@dshtrading/', '') as Market
          return { getPresetContribution: async () => sampleContribution(market) }
        },
      }

      const disposers = await installFromLoader(loader, registry)
      expect(disposers.length).toBe(PRESET_IDS.length + DELEGATE_PRESETS.length)
      expect(registered.size).toBe(PRESET_IDS.length + DELEGATE_PRESETS.length)

      for (const dispose of [...disposers].reverse()) await dispose()
      expect(registered.size).toBe(0)
      expect(disposedOrder.length).toBe(disposers.length)
    }, { seed: 0x170a0001, runs: 40, label: 'BUG-170-install-from-loader' })
  })
})

describe('base market-tools and tool-bootstrap invariants (BUG-137, BUG-157, BUG-346, BUG-347)', () => {
  it('operator verifies market-tools error codes, optional method probing, limit bounds, and full 6-market coverage (BUG-137, BUG-157)', async () => {
    // Given all 6 canonical markets (including futures and global) and arbitrary valid/invalid limits & registry states
    expect([...MARKET_TOOL_MARKETS].sort()).toEqual(['cn', 'crypto', 'futures', 'global', 'hk', 'us'])
    expect(MarketToolsConfig({}).markets).toEqual([...MARKET_TOOL_MARKETS])
    expect(ResearchToolsConfig({ markets: ['futures', 'global'] }).markets).toEqual(['futures', 'global'])

    const caseArb = gen.record({
      market: gen.constantFrom(...MARKET_TOOL_MARKETS),
      badLimit: gen.oneOf(
        gen.int(-50, 0),
        gen.int(MAX_TRADES_LIMIT + 1, MAX_TRADES_LIMIT + 500),
        gen.constantFrom(1.5, Number.NaN, Number.POSITIVE_INFINITY),
      ),
      goodLimit: gen.int(1, MAX_TRADES_LIMIT),
      registeredUnrouted: gen.bool(),
    })

    // When invoking generated market-read and account tools across unrouted, unimplemented, and limit-bounded cases
    // Then exact structured error codes (TRADING_NO_PROVIDER / TRADING_NO_TRADE_SERVICE / TRADING_TRADE_PROVIDER_NOT_ROUTED / TRADING_NOT_IMPLEMENTED) and bounds are enforced
    await assertAsyncProperty(caseArb, async ({ market, badLimit, goodLimit, registeredUnrouted }) => {
      const allTools = createMarketTools(MARKET_TOOL_MARKETS, () => undefined, () => undefined)
      const names = allTools.map((t) => t.name)
      expect(new Set(names).size).toBe(names.length)
      expect(names).toContain(`${market}_get_orderbook`)
      expect(names).toContain(`${market}_get_positions`)

      // 1. Unrouted market-data registry -> TRADING_NO_PROVIDER
      const [obTool, tradesTool] = createMarketReadTools(market, () => ({ active: () => undefined }))
      await expect(obTool!.execute({ symbol: 'SYM' } as never, {} as never)).rejects.toThrow(/TRADING_NO_PROVIDER/)

      // 2. Unimplemented optional method on active market-data service -> TRADING_NOT_IMPLEMENTED
      const bareMdService = {
        getTicker: async () => ({ symbol: 'SYM', price: 1, timestamp: 1 }),
        getKlines: async () => [],
        subscribeTicker: () => ({ dispose: () => {} }),
      }
      const [obUnimpl, tradesUnimpl] = createMarketReadTools(market, () => ({
        active: () => ({ provider: 'mockprov', service: bareMdService }),
      }))
      await expect(obUnimpl!.execute({ symbol: 'SYM' } as never, {} as never)).rejects.toThrow(/TRADING_NOT_IMPLEMENTED/)
      // Invalid limit fails via schema validation (non-finite) or parseLimit (out-of-range / non-integer)
      await expect(tradesUnimpl!.execute({ symbol: 'SYM', limit: badLimit } as never, {} as never)).rejects.toThrow(/(?:limit must be an integer|invalid arguments)/)
      // Valid limit reaches optional method check -> TRADING_NOT_IMPLEMENTED
      await expect(tradesUnimpl!.execute({ symbol: 'SYM', limit: goodLimit } as never, {} as never)).rejects.toThrow(/TRADING_NOT_IMPLEMENTED/)

      // 3. Trade registry distinguishes no-connector vs registered-but-unrouted
      const accountTools = createAccountTools(market, () => ({
        active: () => undefined,
        list: () => (registeredUnrouted ? [{ provider: 'alpaca' }] : []),
      }))
      const positionsTool = accountTools.find((t) => t.name === `${market}_get_positions`)!
      await expect(positionsTool.execute({} as never, {} as never)).rejects.toThrow(
        registeredUnrouted ? /TRADING_TRADE_PROVIDER_NOT_ROUTED/ : /TRADING_NO_TRADE_SERVICE/,
      )
    }, { seed: 0x137a0001, runs: 60, label: 'BUG-137-157-market-tools' })
  })

  it('operator verifies tool-bootstrap handles missing assembled.tools safely and narrows phase-1 catalog at mount before promotion (BUG-346, BUG-347)', async () => {
    // Given dynamically loaded packages/base/assets/tool-bootstrap.mjs and arbitrary rosters + assembly payloads
    const bootstrapUrl = new URL('../assets/tool-bootstrap.mjs', import.meta.url).href
    const plugin = (await import(bootstrapUrl)) as { apply: (ctx: unknown, config: unknown) => void }

    const caseArb = gen.record({
      extraTools: gen.array(
        gen.map(
          gen.string({ minLength: 1, maxLength: 8, alphabet: 'abcdefghijklmnopqrstuvwxyz' }),
          (s) => `extra_${s}`,
        ),
        { minLength: 1, maxLength: 8 },
      ),
      assembledToolsShape: gen.constantFrom('undefined' as const, 'empty' as const, 'populated' as const),
      registryKind: gen.constantFrom('view' as const, 'getAll' as const, 'definitions' as const, 'none' as const),
      alreadyPromoted: gen.bool(),
    })

    // When firing agent/status (running), system-prompt/assemble, and promotion step/end
    // Then assemble never throws when assembled.tools is absent, phase-1 restricts immediately at running, and promotion lifts the mask
    await assertAsyncProperty(caseArb, async ({ extraTools, assembledToolsShape, registryKind, alreadyPromoted }) => {
      const handlers = new Map<string, (...args: unknown[]) => unknown>()
      const ctx = {
        logger: { warn: () => {} },
        on: (event: string, fn: (...args: unknown[]) => unknown) => { handlers.set(event, fn) },
      }
      const shellTools = ['bash']
      const commonTools = ['holdings_list', 'routing_get']
      plugin.apply(ctx, {
        shellTools,
        commonTools,
        anchorGate: false,
        promoteAfterFirstResponse: true,
        promotedPresentation: 'native',
      })

      const roster = [...new Set([...shellTools, ...commonTools, ...extraTools])]
      const masks: string[][] = []
      let liftedCount = 0
      const toolsObj = registryKind === 'none'
        ? undefined
        : {
            ...(registryKind === 'view' ? { view: () => ({ knownNames: new Set(roster), restrictableNames: new Set(roster) }) } : {}),
            ...(registryKind === 'getAll' ? { getAll: () => roster.map((name) => ({ name })) } : {}),
            ...(registryKind === 'definitions' ? { definitions: () => roster.map((name) => ({ name })) } : {}),
            restrict: (filter: { allow?: string[] }) => {
              masks.push([...(filter.allow ?? [])])
              let active = true
              return () => {
                if (active) { active = false; liftedCount += 1 }
              }
            },
          }

      const events: Array<{ type: string; data?: unknown }> = alreadyPromoted ? [{ type: 'tool/call' }] : []
      const session = { id: 'pbt-sess', header: { cwd: join(REPO_ROOT, 'tmp') }, events }
      const agent = { session, ctx: { tools: toolsObj } }

      // BUG-347: mount-phase restriction fires on agent/status = running BEFORE prompt assembly
      const statusHook = handlers.get('agent/status')!
      statusHook({ agent, status: 'running' })

      if (registryKind !== 'none' && !alreadyPromoted) {
        expect(masks.length).toBe(1)
        expect(new Set(masks[0])).toEqual(new Set([...shellTools, ...commonTools]))
      } else {
        expect(masks.length).toBe(0)
      }

      // BUG-346: system-prompt/assemble handles undefined/empty/populated assembled.tools without TypeError
      const assembleHook = handlers.get('system-prompt/assemble')!
      const baseAssembly: Record<string, unknown> = {
        sections: [
          { name: 'deployment:persona', text: 'Persona text' },
          { name: 'other:section', text: 'Extra section' },
        ],
        contexts: [{ id: 'ctx-1' }],
      }
      if (assembledToolsShape === 'empty') baseAssembly.tools = []
      if (assembledToolsShape === 'populated') baseAssembly.tools = roster.map((name) => ({ name }))

      const assembled = await assembleHook(baseAssembly, { agent }, async () => baseAssembly) as {
        sections?: Array<{ name: string; text: string }>
        contexts?: unknown[]
      }
      expect(assembled).toBeDefined()
      if (!alreadyPromoted && registryKind !== 'none') {
        expect(assembled.contexts).toEqual([])
        expect(assembled.sections?.every((s) => s.name === 'deployment:persona')).toBe(true)
      }

      // Promotion via tool/call + step/end lifts phase-1 restriction
      if (!alreadyPromoted && registryKind !== 'none') {
        session.events.push({ type: 'tool/call' })
        const sessionEventHook = handlers.get('session/event')!
        sessionEventHook(session, { type: 'step/end' })
        expect(liftedCount).toBe(1)
      }
    }, { seed: 0x346a0001, runs: 50, label: 'BUG-346-347-tool-bootstrap' })
  })
})
