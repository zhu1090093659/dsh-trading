/**
 * Property-based regression tests for @dshtrading/client-ui-settings covering
 * A-BATCH-07-CLIENT-UI-AUX: BUG-008, BUG-009, BUG-010, BUG-011, BUG-012,
 * BUG-013, BUG-054, BUG-107, BUG-150, BUG-181, BUG-290, BUG-295.
 *
 * @vitest-environment jsdom
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it } from 'vitest'
import { resolveConfig, type Context } from '@deepseek-ai/cordis'
import * as tigerDataplane from '@dshtrading/connector-tiger/dataplane'
import * as akshareDataplane from '@dshtrading/connector-akshare/dataplane'
import * as ibkrDataplane from '@dshtrading/connector-ibkr/dataplane'
import * as futuDataplane from '@dshtrading/connector-futu/dataplane'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { apply as applyClient } from '../src/client/index.ts'
import { en, zh } from '../src/client/locales.ts'
import {
  PROVIDER_CREDENTIAL_SPECS,
  PROVIDER_LABELS,
  createTradingSettingsStore,
  projectSnapshot,
  requireAccepted,
  type TradingSettings,
  type TradingSettingsState,
} from '../src/client/trading-settings-controller.ts'
import { MarketProviderPanel, shouldSyncCredentialDraft } from '../src/client/MarketProviderPanel.tsx'
import { fetchProxyStatus, requestProxyTest } from '../src/client/proxy-api.ts'

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean; React?: typeof React }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { React?: typeof React }).React = React

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const AUX_UI_PACKAGES = [
  'client-ui-bot-gui',
  'client-ui-indicators',
  'client-ui-knowledge',
  'client-ui-masters-quotes',
  'client-ui-settings',
  'client-ui-special-indicators',
  'client-ui-strategies',
  'client-ui-updater',
] as const

const ALL_MARKETS = ['crypto', 'us', 'cn', 'hk', 'futures', 'global'] as const
const BCP47_TAG = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/

function extractPlaceholders(text: string): string[] {
  const matches = [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)]
  return [...new Set(matches.map((m) => m[1] ?? ''))].sort()
}

interface CapturedClientWiring {
  localeRegistrations: Array<{ ns: string; maps: Record<string, Record<string, string>> }>
  formEntryIds: string[]
  mutations: Array<readonly { op: string; path: string[]; value?: unknown }[]>
  slotRegistrations: Array<{ options: Record<string, unknown>; component: unknown }>
}

function captureClientApply(mutateAccepts = true): CapturedClientWiring {
  const localeRegistrations: CapturedClientWiring['localeRegistrations'] = []
  const formEntryIds: string[] = []
  const mutations: CapturedClientWiring['mutations'] = []
  const slotRegistrations: CapturedClientWiring['slotRegistrations'] = []

  const form = {
    getSnapshot: () => ({
      status: 'ready' as const,
      value: { markets: { crypto: { provider: 'binance' } } } as TradingSettings,
      base: { markets: { crypto: { provider: 'binance' } } },
      user: {},
      revision: 1,
      writable: true,
    }),
    subscribe: () => () => {},
    mutate: async (ops: readonly { op: string; path: string[]; value?: unknown }[]) => {
      mutations.push(ops)
      return mutateAccepts
    },
  }

  const ctx = {
    locale: {
      bind: () => (key: string) => key,
      register: (ns: string, maps: Record<string, Record<string, string>>) => {
        localeRegistrations.push({ ns, maps })
        return () => {}
      },
      getSnapshot: () => ({ revision: 1 }),
      subscribe: () => () => {},
    },
    effect: (fn: () => () => void) => { fn() },
    configForms: {
      get: (entryId: string) => {
        formEntryIds.push(entryId)
        return form
      },
    },
    slots: {
      inject: (_name: string, cb: () => unknown) => {
        const res = cb()
        if (res !== null && typeof res === 'object' && Symbol.iterator in res) {
          for (const _item of res as Iterable<unknown>) { /* drain generator */ }
        }
      },
      register: (options: Record<string, unknown>, component: unknown) => {
        slotRegistrations.push({ options, component })
        return () => {}
      },
      getVersion: () => 1,
      entries: () => [],
      subscribe: () => () => {},
    },
  }

  applyClient(ctx as never)
  return { localeRegistrations, formEntryIds, mutations, slotRegistrations }
}

describe('client-ui-settings property invariants (A-BATCH-07)', () => {
  it('user: client bundle preset and aux package manifests preserve JS client entries and exports shim (BUG-008)', () => {
    // Given: root tsdown client preset source and all 8 auxiliary client-ui-* package manifests
    const presetSource = readFileSync(resolve(REPO_ROOT, 'tsdown.client.preset.mjs'), 'utf8')
    const pkgGen = gen.constantFrom(...AUX_UI_PACKAGES)
    // When/Then: every sampled package exports a .js client path and the preset injects the exports shim
    assertProperty(
      pkgGen,
      (pkg) => {
        const pkgJson = JSON.parse(readFileSync(resolve(REPO_ROOT, 'packages', pkg, 'package.json'), 'utf8')) as {
          exports?: Record<string, unknown>
          cordis?: { client?: string }
        }
        expect(presetSource).toContain('var module = { exports: {} }; var exports = module.exports;')
        expect(presetSource).toContain('entryFileNames')
        const clientExport = pkgJson.exports?.['./client']
        const clientPath = typeof clientExport === 'string'
          ? clientExport
          : (clientExport as { default?: string } | undefined)?.default
        if (clientPath !== undefined) {
          expect(clientPath.endsWith('.js')).toBe(true)
          expect(clientPath.endsWith('.cjs')).toBe(false)
        }
      },
      { seed: 7008, runs: 24 },
    )
  })

  it('user: zh and en locale dictionaries align keys and single-brace placeholders without double braces (BUG-009)', () => {
    // Given: all keys of the settings locale dictionary
    const zhKeys = Object.keys(zh).sort()
    const enKeys = Object.keys(en).sort()
    // When/Then: key sets match exactly and every sampled key uses matching single-brace placeholders
    expect(zhKeys).toEqual(enKeys)
    assertProperty(
      gen.constantFrom(...(zhKeys as [keyof typeof zh, ...(keyof typeof zh)[]])),
      (key) => {
        const zhVal = zh[key]
        const enVal = en[key]
        expect(typeof zhVal).toBe('string')
        expect(typeof enVal).toBe('string')
        expect(zhVal).not.toMatch(/\{\{[^}]+\}\}/)
        expect(enVal).not.toMatch(/\{\{[^}]+\}\}/)
        expect(extractPlaceholders(zhVal)).toEqual(extractPlaceholders(enVal))
      },
      { seed: 7009, runs: 100 },
    )
  })

  it('user: projectSnapshot and createTradingSettingsStore project arbitrary snapshots purely and stably (BUG-010)', () => {
    // Given: generator for arbitrary trading settings config snapshots
    const marketSlug = gen.constantFrom(...ALL_MARKETS)
    const providerSlug = gen.constantFrom('binance', 'okx', 'yahoo', 'tencent', 'futu', 'hithink')
    const snapGen = gen.record({
      market: marketSlug,
      provider: providerSlug,
      baseProvider: providerSlug,
      writable: gen.bool(),
      colorMode: gen.constantFrom('red-up' as const, 'green-up' as const),
      proxyMode: gen.constantFrom('system' as const, 'custom' as const, 'direct' as const),
    })
    // When/Then: projection does not mutate inputs and store preserves object reference across identical reads
    assertProperty(
      snapGen,
      (sample) => {
        const snap = {
          status: 'ready' as const,
          value: {
            markets: { [sample.market]: { provider: sample.provider } },
            colorMode: sample.colorMode,
            proxy: { mode: sample.proxyMode, url: 'http://127.0.0.1:7890', noProxy: 'localhost' },
          } as TradingSettings,
          base: { markets: { [sample.market]: { provider: sample.baseProvider } } },
          user: { markets: { [sample.market]: { provider: sample.provider } } },
          revision: 1,
          writable: sample.writable,
        }
        const before = JSON.stringify(snap)
        const store = createTradingSettingsStore({
          getSnapshot: () => snap as never,
          subscribe: () => () => {},
          mutate: async () => true,
        } as never)
        const first = store.getSnapshot()
        const second = store.getSnapshot()
        expect(first).toBe(second)
        expect(first.resolved[sample.market]).toBe(sample.provider)
        expect(first.writable).toBe(sample.writable)
        expect(JSON.stringify(snap)).toBe(before)
      },
      { seed: 7010, runs: 40 },
    )
  })

  it('user: client apply registers locale maps keyed by BCP-47 language tags rather than flat key trees (BUG-011)', () => {
    // Given: captured locale registrations produced by apply()
    const wiring = captureClientApply()
    const reg = wiring.localeRegistrations[0]
    expect(reg).toBeDefined()
    const tags = Object.keys(reg?.maps ?? {})
    // When/Then: every top-level tag matches BCP-47 grammar and every sampled entry maps to a string
    assertProperty(
      gen.record({
        tag: gen.constantFrom(...(tags as [string, ...string[]])),
        key: gen.constantFrom(...(Object.keys(zh) as [string, ...string[]])),
      }),
      ({ tag, key }) => {
        expect(BCP47_TAG.test(tag)).toBe(true)
        const dict = reg?.maps[tag]
        expect(typeof dict?.[key]).toBe('string')
      },
      { seed: 7011, runs: 50 },
    )
  })

  it('user: settings market tab slot uses list kind and registers all 6 ordered market tabs without key option (BUG-012)', () => {
    // Given: captured slot registrations from apply()
    const wiring = captureClientApply()
    const sectionReg = wiring.slotRegistrations.find((r) => r.options.name === 'settings.section')
    const tabRegs = wiring.slotRegistrations.filter((r) => r.options.name === 'dshtrading.market.tab')
    // When/Then: parent declares list slot and every sampled market tab carries id + numeric order without key
    expect((sectionReg?.options.children as Record<string, { kind: string }> | undefined)?.['dshtrading.market.tab']?.kind).toBe('list')
    expect(tabRegs.map((r) => r.options.id)).toEqual([...ALL_MARKETS])
    assertProperty(
      gen.int(0, tabRegs.length - 1),
      (index) => {
        const opts = tabRegs[index]?.options ?? {}
        expect(typeof opts.id).toBe('string')
        expect(opts.order).toBe(index)
        expect('key' in opts).toBe(false)
      },
      { seed: 7012, runs: 24 },
    )
  })

  it('user: projectSnapshot preserves unmentioned base markets whenever value contains partial overrides (BUG-013)', () => {
    // Given: generator producing a base map of all markets and a partial value map overriding a subset
    const subsetGen = gen.record({
      overrideMarket: gen.constantFrom(...ALL_MARKETS),
      overrideProvider: gen.constantFrom('okx', 'alpaca', 'tushare', 'futu', 'hithink'),
      omitValueEntirely: gen.bool(),
    })
    const baseMarkets: Record<string, { provider: string }> = {
      crypto: { provider: 'binance' },
      us: { provider: 'yahoo' },
      cn: { provider: 'tencent' },
      hk: { provider: 'eastmoney' },
      futures: { provider: 'hithink' },
      global: { provider: 'jin10' },
    }
    // When/Then: omitted markets always inherit base while the overridden market takes value
    assertProperty(
      subsetGen,
      ({ overrideMarket, overrideProvider, omitValueEntirely }) => {
        const snap = {
          status: 'ready' as const,
          value: omitValueEntirely ? undefined : { markets: { [overrideMarket]: { provider: overrideProvider } } },
          base: { markets: baseMarkets },
          user: omitValueEntirely ? {} : { markets: { [overrideMarket]: { provider: overrideProvider } } },
          revision: 2,
          writable: true,
        }
        const state = projectSnapshot(snap as never)
        for (const market of ALL_MARKETS) {
          const expected = !omitValueEntirely && market === overrideMarket ? overrideProvider : baseMarkets[market]?.provider
          expect(state.resolved[market]).toBe(expected)
          expect(state.overridden[market]).toBe(!omitValueEntirely && market === overrideMarket)
        }
      },
      { seed: 7013, runs: 40 },
    )
  })

  it('user: filtering providers by market never includes providers that do not declare that market (BUG-054)', () => {
    // Given: all 6 markets in the settings surface
    // When/Then: every provider shown for a market declares that market in its markets tuple
    assertProperty(
      gen.constantFrom(...ALL_MARKETS),
      (market) => {
        const filtered = PROVIDER_LABELS.filter((p) => p.markets.includes(market))
        expect(filtered.length).toBeGreaterThan(0)
        for (const entry of filtered) {
          expect(entry.markets).toContain(market)
        }
        for (const excluded of PROVIDER_LABELS.filter((p) => !p.markets.includes(market))) {
          expect(filtered.some((f) => f.id === excluded.id)).toBe(false)
        }
      },
      { seed: 7054, runs: 30 },
    )
  })

  it('user: re-rendering with deep-equal credential objects preserves unsubmitted draft input (BUG-107)', () => {
    // Given: arbitrary credential maps and distinct cloned references
    const credGen = gen.record({
      apiKey: gen.string({ minLength: 0, maxLength: 16 }),
      secretKey: gen.string({ minLength: 0, maxLength: 16 }),
      draftExtra: gen.string({ minLength: 1, maxLength: 8 }),
    })
    // When/Then: pure guard returns false for deep-equal clones and true for genuine external changes
    assertProperty(
      credGen,
      ({ apiKey, secretKey, draftExtra }) => {
        const prev = { apiKey, secretKey }
        const clone = { apiKey, secretKey }
        const changed = { apiKey: `${apiKey}${draftExtra}`, secretKey }
        expect(shouldSyncCredentialDraft(prev, clone)).toBe(false)
        expect(shouldSyncCredentialDraft(prev, changed)).toBe(true)
      },
      { seed: 7107, runs: 40 },
    )

    // Also verify DOM draft survives a parent re-render with a fresh deep-equal credentials object
    let snapshot: TradingSettingsState = {
      status: 'ready',
      resolved: { crypto: 'okx' },
      overridden: {},
      credentials: { okx: { apiKey: 'saved-k', secretKey: 'saved-s', passphrase: 'p' } },
      newsKey: undefined,
      newsOverridden: false,
      newsSources: {},
      newsSourcesOverridden: {},
      colorMode: 'red-up',
      proxyMode: 'system',
      proxyUrl: '',
      proxyNoProxy: '',
      proxyOverridden: false,
      writable: true,
    }
    const t = (key: string) => zh[key as keyof typeof zh] ?? key
    const baseProps = {
      t: t as never,
      market: 'crypto',
      useController: (sel: (s: TradingSettingsState) => TradingSettingsState) => sel(snapshot),
      setProvider: async () => {},
      resetProvider: async () => {},
      setCredential: async () => {},
      deleteCredential: async () => {},
      setNewsKey: async () => {},
      resetNewsKey: async () => {},
      setNewsSources: async () => {},
      resetNewsSources: async () => {},
    }
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    try {
      act(() => { root.render(createElement(MarketProviderPanel as never, baseProps as never)) })
      const toggleBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === zh['credential.btn'])
      expect(toggleBtn).toBeDefined()
      act(() => { toggleBtn?.click() })
      const apiInput = container.querySelector('input[type="password"]') as HTMLInputElement | null
      expect(apiInput).not.toBeNull()
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
      act(() => {
        setter?.call(apiInput, 'user-unsaved-draft')
        apiInput?.dispatchEvent(new Event('input', { bubbles: true }))
      })
      snapshot = { ...snapshot, credentials: { okx: { apiKey: 'saved-k', secretKey: 'saved-s', passphrase: 'p' } } }
      act(() => { root.render(createElement(MarketProviderPanel as never, baseProps as never)) })
      expect(apiInput?.value).toBe('user-unsaved-draft')

      const eyeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === zh['field.action.show'])
      act(() => { eyeBtn?.click() })
      const saveCredBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === zh['credential.save'])
      const delCredBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === zh['credential.delete'])
      act(() => { saveCredBtn?.click() })
      act(() => { delCredBtn?.click() })
      const radios = container.querySelectorAll<HTMLInputElement>('input[type="radio"]')
      if (radios[0]) act(() => { radios[0]!.click() })
      const checks = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
      if (checks[0]) act(() => { checks[0]!.click() })
      const discardBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === zh['discard'])
      act(() => { discardBtn?.click() })
      if (radios[0]) act(() => { radios[0]!.click() })
      const saveAllBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === zh['save'])
      act(() => { saveAllBtn?.click() })
    } finally {
      act(() => { root.unmount() })
      container.remove()
    }
  })

  it('user: every provider including hithink resolves to non-empty zh and en display labels (BUG-150)', () => {
    // Given: all registered provider metadata entries including hithink
    const ids = PROVIDER_LABELS.map((p) => p.id)
    expect(ids).toContain('hithink')
    // When/Then: every sampled provider label key exists and is non-empty in both zh and en
    assertProperty(
      gen.int(0, PROVIDER_LABELS.length - 1),
      (idx) => {
        const entry = PROVIDER_LABELS[idx]
        expect(entry).toBeDefined()
        const key = entry?.label as keyof typeof zh
        expect(zh[key]?.trim().length ?? 0).toBeGreaterThan(0)
        expect(en[key]?.trim().length ?? 0).toBeGreaterThan(0)
      },
      { seed: 7150, runs: 50 },
    )
  })

  it('user: configForms write actions target dsh-trading-market-router paths and fail closed when rejected (BUG-181)', async () => {
    // Given: client apply wired with both accepting and rejecting configForms stubs
    const acceptedWiring = captureClientApply(true)
    const rejectedWiring = captureClientApply(false)
    expect(acceptedWiring.formEntryIds).toEqual(['dsh-trading-market-router'])
    const tabInject = acceptedWiring.slotRegistrations.find((r) => r.options.id === 'crypto')?.options.inject as
      | (() => {
          setProvider: (m: string, p: string) => Promise<void>
          resetProvider: (m: string) => Promise<void>
          setCredential: (p: string, f: Record<string, string>) => Promise<void>
          deleteCredential: (p: string) => Promise<void>
          setNewsKey: (v: string) => Promise<void>
          resetNewsKey: () => Promise<void>
          setNewsSources: (m: string, ids: readonly string[]) => Promise<void>
          resetNewsSources: (m: string) => Promise<void>
          setJin10Token: (v: string) => Promise<void>
          clearJin10Token: () => Promise<void>
          setColorMode: (m: 'red-up' | 'green-up') => Promise<void>
          setProxy: (n: { mode: 'system' | 'custom' | 'direct'; url: string; noProxy: string }) => Promise<void>
          resetProxy: () => Promise<void>
        })
      | undefined
    const sectionReg = acceptedWiring.slotRegistrations.find((r) => r.options.name === 'settings.section')
    const sectionInject = sectionReg?.options.inject as (() => { hooks: { tabs: { getSnapshot: () => unknown; subscribe: (fn: () => void) => () => void } } }) | undefined
    const sectionLabel = sectionReg?.options.label as (() => string) | undefined
    expect(typeof sectionLabel?.()).toBe('string')
    const sectionFace = sectionInject?.()
    expect(Array.isArray(sectionFace?.hooks.tabs.getSnapshot())).toBe(true)
    const unsubTabs = sectionFace?.hooks.tabs.subscribe(() => {})
    unsubTabs?.()
    for (const reg of acceptedWiring.slotRegistrations.filter((r) => r.options.name === 'dshtrading.market.tab')) {
      expect(typeof (reg.options.label as () => string)()).toBe('string')
    }
    const actions = tabInject?.()
    await actions?.resetProvider('crypto')
    await actions?.setCredential('okx', { apiKey: 'k' })
    await actions?.deleteCredential('okx')
    await actions?.setNewsKey('token-1')
    await actions?.setNewsKey('   ')
    await actions?.resetNewsKey()
    await actions?.setNewsSources('crypto', ['binance'])
    await actions?.resetNewsSources('crypto')
    await actions?.setJin10Token('sk-1')
    await actions?.setJin10Token('')
    await actions?.clearJin10Token()
    await actions?.setColorMode('green-up')
    await actions?.setProxy({ mode: 'custom', url: 'http://127.0.0.1:7890', noProxy: 'localhost' })
    await actions?.resetProxy()

    const origFetch = globalThis.fetch
    try {
      globalThis.fetch = (async (input: unknown) => {
        const url = String(input)
        const payload = url.includes('/status')
          ? { mode: 'system', active: false, source: 'none', noProxy: '', detectedSystem: { source: 'none' }, diagnostics: [] }
          : { ok: true, target: 'okx', status: 200, latencyMs: 12, proxied: false }
        return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
      }) as typeof globalThis.fetch
      expect((await fetchProxyStatus(false)).mode).toBe('system')
      expect((await fetchProxyStatus(true)).active).toBe(false)
      expect((await requestProxyTest({ target: 'okx' })).ok).toBe(true)
    } finally {
      globalThis.fetch = origFetch
    }
    const rejectedInject = rejectedWiring.slotRegistrations.find((r) => r.options.id === 'crypto')?.options.inject as typeof tabInject
    // When/Then: accepted mutations emit scoped path ops without touching siblings, and false resolves reject
    await assertAsyncProperty(
      gen.record({
        market: gen.constantFrom(...ALL_MARKETS),
        provider: gen.constantFrom('binance', 'okx', 'yahoo', 'tushare', 'hithink'),
        accepts: gen.bool(),
      }),
      async ({ market, provider, accepts }) => {
        const beforeCount = acceptedWiring.mutations.length
        await tabInject?.().setProvider(market, provider)
        const latest = acceptedWiring.mutations[beforeCount]
        expect(latest).toEqual([{ op: 'set', path: ['markets', market, 'provider'], value: provider }])
        if (accepts) {
          await expect(requireAccepted(Promise.resolve(true), 'dsh-trading-market-router')).resolves.toBeUndefined()
        } else {
          await expect(rejectedInject?.().setProvider(market, provider)).rejects.toThrow('dsh-trading-market-router')
        }
      },
      { seed: 7181, runs: 25 },
    )
  })

  it('user: PROVIDER_LABELS market lists match real connector dataplane registrations without phantom markets (BUG-290)', () => {
    // Given: the 4 connector dataplanes with known strict market boundaries
    const connectors = [
      { id: 'tiger', mod: tigerDataplane },
      { id: 'akshare', mod: akshareDataplane },
      { id: 'ibkr', mod: ibkrDataplane },
      { id: 'futu', mod: futuDataplane },
    ] as const
    // When/Then: every sampled connector's real registered quote markets equal its PROVIDER_LABELS.markets
    assertProperty(
      gen.int(0, connectors.length - 1),
      (idx) => {
        const item = connectors[idx]!
        const registered: string[] = []
        const registry = { register: (m: string) => { registered.push(m); return () => {} } }
        const ctx = {
          get: (k: string) => (k === 'tradingMarketDataRegistry' ? registry : k === 'tradingTradeRegistry' ? { register: () => () => {} } : undefined),
          isolate: () => ({ reflect: { provide: () => {} } }),
          effect: (fn: () => () => void) => { fn() },
          reflect: { provide: () => {} },
        } as unknown as Context
        const plugin = ((item.mod as { default?: unknown }).default ?? item.mod) as { apply: (c: Context, cfg: unknown) => void }
        plugin.apply(ctx, resolveConfig(plugin as never, { enabled: true }))
        const declared = [...(PROVIDER_LABELS.find((p) => p.id === item.id)?.markets ?? [])].sort()
        expect([...new Set(registered)].sort()).toEqual(declared)
      },
      { seed: 7290, runs: 20 },
    )
  })

  it('user: PROVIDER_CREDENTIAL_SPECS exposes only actively consumed secret fields and excludes dead providers (BUG-295)', () => {
    // Given: active credential consumer providers vs intentionally excluded dead/non-secret providers
    const deadProviders = ['binance', 'ccxt', 'bybit', 'qmt', 'ibkr', 'futu', 'akshare', 'yahoo', 'tencent', 'eastmoney'] as const
    const activeProviders = Object.keys(PROVIDER_CREDENTIAL_SPECS) as [string, ...string[]]
    // When/Then: every sampled dead provider has no credential card and every active provider has valid secret fields
    expect(PROVIDER_CREDENTIAL_SPECS.longbridge?.map((f) => f.key)).toEqual(['appKey', 'appSecret', 'accessToken'])
    expect(PROVIDER_CREDENTIAL_SPECS.tiger?.map((f) => f.key)).toEqual(['privateKey'])
    assertProperty(
      gen.record({
        dead: gen.constantFrom(...deadProviders),
        active: gen.constantFrom(...activeProviders),
      }),
      ({ dead, active }) => {
        expect(PROVIDER_CREDENTIAL_SPECS[dead]).toBeUndefined()
        const spec = PROVIDER_CREDENTIAL_SPECS[active] ?? []
        expect(spec.length).toBeGreaterThan(0)
        for (const field of spec) {
          expect(field.secret).toBe(true)
          expect(field.key.trim().length).toBeGreaterThan(0)
          expect(field.label in zh).toBe(true)
        }
      },
      { seed: 7295, runs: 40 },
    )
  })
})
