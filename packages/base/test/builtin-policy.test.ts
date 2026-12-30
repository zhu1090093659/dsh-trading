/**
 * 官方内置插件裁减策略（@dshtrading/base/builtin-policy）BDD 用例。
 *
 * 零 mock、零 sleep：使用真实 Cordis Context + Service 子类模拟宿主 pluginManager
 * 及其 Typert Gateway callReceiver（ctx.extend({ invocation })），验证两类裁减契约：
 *   1. 第二类（14 个官方可选/按需组合包）在 listBundles / readBundleDetail /
 *      setBundleEnabled / inspect / installBundle 全链路被过滤或拦截，且卸载后完整恢复；
 *   2. 11 个系统组合包在全量 listBundles() 中默认隐藏、显式 names 查询可见，且 10 个核心
 *      @dshtrading/* 系统包禁止禁用/卸载（management-required）；
 *   3. 第一类（14 条 dsh-base 行 + 42 条 dsh-web-app 行）与 base/gui cordis.patch.yml
 *      的静态禁用声明逐条对齐、零重叠，并保留 dsh-trading-tool-batch 所需的 ptc-runtime
 *      与 gui 层挂载的 client-ui-connectors。
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it } from 'vitest'
import { isMap, isSeq, parseDocument } from 'yaml'
import {
  DISABLED_DSH_BASE_ROWS,
  DISABLED_DSH_WEB_ROWS,
  EXCLUDED_OFFICIAL_BUNDLES,
  HIDDEN_SYSTEM_BUNDLES,
  PROTECTED_SYSTEM_BUNDLES,
  apply,
  extractSpecPackageName,
  isExcludedOfficialBundle,
  isHiddenSystemBundle,
  isProtectedSystemBundle,
} from '../src/builtin-policy.ts'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const tempDirs: string[] = []

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

/** 真实 Cordis Service 实现：记录调用与 invocation 透传，供真实 Context/Gateway 形态验证。 */
class TestPluginManagerService extends Service {
  readonly enabledCalls: Array<{ name: string; enabled: boolean }> = []
  readonly removeCalls: string[] = []
  readonly installCalls: string[] = []
  readonly detailCalls: string[] = []

  constructor(
    ctx: Context,
    private readonly bundles: Array<{ name: string; official?: boolean }>,
    private readonly inspectOverrides: Record<string, { status: string; name?: string }> = {},
  ) {
    super(ctx, 'pluginManager')
  }

  async listBundles(options?: { names?: readonly string[] }): Promise<Array<{ name: string; official?: boolean; caller?: string }>> {
    const caller = (this.ctx as unknown as { invocation?: { caller?: string } }).invocation?.caller
    const allowed = Array.isArray(options?.names) && options.names.length > 0
      ? this.bundles.filter(b => options.names!.includes(b.name))
      : this.bundles
    return allowed.map(b => (caller === undefined ? { ...b } : { ...b, caller }))
  }

  async readBundleDetail(bundleName: string): Promise<{ name: string; doc: string }> {
    this.detailCalls.push(bundleName)
    return { name: bundleName, doc: '# detail' }
  }

  async setBundleEnabled(bundleName: string, enabled: boolean) {
    this.enabledCalls.push({ name: bundleName, enabled })
    return { stage: 'enable', target: bundleName, enabled, changed: true, application: 'applied' }
  }

  async removeBundle(bundleName: string) {
    this.removeCalls.push(bundleName)
    return { stage: 'remove', target: bundleName, changed: true, application: 'applied' }
  }

  async inspect(spec: string) {
    return this.inspectOverrides[spec] ?? { status: 'accepted', name: spec, bundle: true }
  }

  async installBundle(spec: string, options?: { enabled?: boolean }) {
    this.installCalls.push(spec)
    return {
      stage: 'install',
      target: spec,
      enabled: options?.enabled !== false,
      changed: true,
      application: 'applied',
    }
  }
}

function readDisabledOverrides(relPath: string): Set<string> {
  const raw = readFileSync(join(REPO_ROOT, relPath), 'utf8')
  const doc = parseDocument(raw, { logLevel: 'silent' })
  const disabled = new Set<string>()
  if (!isSeq(doc.contents)) return disabled
  for (const item of doc.contents.items) {
    if (!isMap(item) || item.get('insert', true) !== undefined) continue
    const id = item.get('id')
    if (typeof id === 'string' && item.get('disabled') === true) disabled.add(id)
  }
  return disabled
}

function readInsertedIds(relPath: string): Set<string> {
  const raw = readFileSync(join(REPO_ROOT, relPath), 'utf8')
  const doc = parseDocument(raw, { logLevel: 'silent' })
  const inserted = new Set<string>()
  if (!isSeq(doc.contents)) return inserted
  for (const item of doc.contents.items) {
    if (!isMap(item)) continue
    const ins = item.get('insert')
    if (!isSeq(ins)) continue
    for (const row of ins.items) {
      if (!isMap(row)) continue
      const id = row.get('id')
      if (typeof id === 'string') inserted.add(id)
    }
  }
  return inserted
}

describe('dsh-trading-builtin-policy', () => {
  it('operator verifies the excluded official bundle catalog covers 14 cut bundles while keeping research, connectors, and IM', () => {
    // Given the authoritative excluded official bundle set and system bundle sets
    // When checking representative excluded bundles, kept bundles, and connector/IM bundles
    const kept = [
      '@deepseek-ai/dsh-experimental-session-search',
      '@deepseek-ai/dsh-experimental-session-titles-bundle',
      '@deepseek-ai/dsh-experimental-cot-translation-bundle',
      '@deepseek-ai/dsh-experimental-voice-input-bundle',
      '@deepseek-ai/dsh-read-aloud-bundle',
      '@deepseek-ai/dsh-timeline',
      '@deepseek-ai/dsh-client-ui-connectors',
      '@deepseek-ai/dsh-feishu',
      '@deepseek-ai/dsh-wecom',
      '@deepseek-ai/dsh-dingtalk',
      '@deepseek-ai/dsh-tencent-meeting',
      '@deepseek-ai/dsh-notion',
      '@deepseek-ai/dsh-tencent-docs',
      '@deepseek-ai/dsh-linear',
      '@deepseek-ai/dsh-im-bundle',
      '@dshtrading/base',
      '@dshtrading/gui',
    ]
    // Then 14 official bundles are excluded, 10 core bundles are protected, 11 system bundles are hidden, and connectors/IM pass
    expect(EXCLUDED_OFFICIAL_BUNDLES.size).toBe(14)
    expect(PROTECTED_SYSTEM_BUNDLES.size).toBe(10)
    expect(HIDDEN_SYSTEM_BUNDLES.size).toBe(11)
    expect(isExcludedOfficialBundle('@deepseek-ai/dsh-office-frame-forwarding-bundle')).toBe(true)
    expect(isExcludedOfficialBundle('@deepseek-ai/dsh-experimental-forge-bundle')).toBe(true)
    expect(isExcludedOfficialBundle('@deepseek-ai/dsh-subagent-claude-code')).toBe(true)
    expect(isProtectedSystemBundle('@dshtrading/base')).toBe(true)
    expect(isProtectedSystemBundle('@dshtrading/community-addon')).toBe(false)
    expect(isHiddenSystemBundle('@deepseek-ai/dsh-client-ui-connectors')).toBe(true)
    expect(isHiddenSystemBundle('@dshtrading/community-addon')).toBe(false)
    for (const pkg of kept) expect(isExcludedOfficialBundle(pkg)).toBe(false)
  })

  it('operator verifies extractSpecPackageName resolves registry specs, npm aliases, and local package directories', () => {
    // Given registry specs, versioned specs, npm aliases, URLs, and a local package directory
    const dir = mkdtempSync(join(tmpdir(), 'dsh-builtin-policy-spec-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', version: '0.4.1-alpha.1' }))

    // When extracting the package name from each spec form
    // Then scoped names, versions, aliases, and local paths resolve accurately while git URLs defer to inspect
    expect(extractSpecPackageName('@deepseek-ai/dsh-office-frame-forwarding-bundle')).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName('@deepseek-ai/dsh-office-frame-forwarding-bundle@0.4.1-alpha.1')).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName('npm:@deepseek-ai/dsh-subagent-codex@latest')).toBe('@deepseek-ai/dsh-subagent-codex')
    expect(extractSpecPackageName('lodash@^4.17.0')).toBe('lodash')
    expect(extractSpecPackageName(dir)).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName(`file:${dir}`)).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName(`link:${dir}`)).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName('https://github.com/example/repo.git')).toBeUndefined()
    expect(extractSpecPackageName('   ')).toBeUndefined()
  })

  it('operator verifies builtin-policy hides system bundles only on full enumeration while keeping invocation context and restoring on dispose', async () => {
    // Given a live Cordis Context running pluginManager with excluded, hidden system, connector, IM, and community bundles
    const ctx = new Context()
    const pm = new TestPluginManagerService(ctx, [
      { name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', official: true },
      { name: '@deepseek-ai/dsh-experimental-forge-bundle', official: true },
      { name: '@deepseek-ai/dsh-client-ui-connectors', official: true },
      { name: '@deepseek-ai/dsh-feishu', official: true },
      { name: '@deepseek-ai/dsh-im-bundle', official: true },
      { name: '@deepseek-ai/dsh-experimental-voice-input-bundle', official: true },
      { name: '@dshtrading/base', official: false },
      { name: '@dshtrading/community-addon', official: false },
    ])
    await ctx.use({ name: 'test-pm', apply() { void pm } })
    const policyFiber = await ctx.use({ name: 'dsh-trading-builtin-policy', apply })

    // When invoking full listBundles and explicit names listBundles through a Typert-Gateway-style callReceiver
    const callReceiver = ctx.extend({ invocation: { caller: 'owner-peer' } } as never).get('pluginManager' as never) as object
    const listFn = Reflect.get(callReceiver, 'listBundles') as (...args: unknown[]) => Promise<Array<{ name: string; caller?: string }>>
    const listedAll = await Reflect.apply(listFn, callReceiver, [])
    const listedExplicit = await Reflect.apply(listFn, callReceiver, [{
      names: ['@dshtrading/base', '@deepseek-ai/dsh-client-ui-connectors', '@deepseek-ai/dsh-office-frame-forwarding-bundle'],
    }])

    // Then full listing hides excluded and system bundles while preserving connectors/IM/community; explicit names return system bundles only; dispose restores all
    expect(listedAll.map(b => b.name)).toEqual([
      '@deepseek-ai/dsh-feishu',
      '@deepseek-ai/dsh-im-bundle',
      '@deepseek-ai/dsh-experimental-voice-input-bundle',
      '@dshtrading/community-addon',
    ])
    expect(listedAll.every(b => b.caller === 'owner-peer')).toBe(true)
    expect(listedExplicit.map(b => b.name)).toEqual([
      '@deepseek-ai/dsh-client-ui-connectors',
      '@dshtrading/base',
    ])

    await policyFiber.dispose()
    const afterDispose = await pm.listBundles()
    expect(afterDispose).toHaveLength(8)
  })

  it('operator verifies builtin-policy blocks excluded official bundles and protects core system bundles from disable or removal', async () => {
    // Given a live pluginManager protected by builtin-policy
    const ctx = new Context()
    const pm = new TestPluginManagerService(
      ctx,
      [{ name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', official: true }, { name: '@dshtrading/base', official: false }],
      { 'https://example.test/disguised.tgz': { status: 'accepted', name: '@deepseek-ai/dsh-experimental-auto-review' } },
    )
    await ctx.use({ name: 'test-pm', apply() { void pm } })
    const policyFiber = await ctx.use({ name: 'dsh-trading-builtin-policy', apply })

    const livePm = ctx.get('pluginManager' as never) as TestPluginManagerService

    // When attempting excluded ops and core system bundle disable/remove vs allowed ops
    const enableBlocked = await livePm.setBundleEnabled('@deepseek-ai/dsh-office-frame-forwarding-bundle', true)
    const disableCleanup = await livePm.setBundleEnabled('@deepseek-ai/dsh-office-frame-forwarding-bundle', false)
    const enableAllowed = await livePm.setBundleEnabled('@deepseek-ai/dsh-read-aloud-bundle', true)
    const disableCoreBlocked = await livePm.setBundleEnabled('@dshtrading/base', false)
    const enableCoreRepair = await livePm.setBundleEnabled('@dshtrading/base', true)
    const disableImAllowed = await livePm.setBundleEnabled('@deepseek-ai/dsh-im-bundle', false)
    const removeCoreBlocked = await livePm.removeBundle('@dshtrading/gui')
    const removeCustomAllowed = await livePm.removeBundle('@acme/custom-plugin')
    const inspectBySpec = await livePm.inspect('@deepseek-ai/dsh-subagent-claude-code@0.4.1-alpha.1')
    const inspectConnector = await livePm.inspect('@deepseek-ai/dsh-feishu@0.4.1-alpha.1')
    const inspectByTarball = await livePm.inspect('https://example.test/disguised.tgz')
    const installBlocked = await livePm.installBundle('npm:@deepseek-ai/dsh-subagent-codex@0.4.1-alpha.1')
    const installAllowed = await livePm.installBundle('@acme/custom-trading-plugin')
    const detailAllowed = await livePm.readBundleDetail('@dshtrading/base')

    // Then excluded ops and core disable/remove fail closed while repair, connector, IM, and custom ops succeed; dispose restores removeBundle
    expect(enableBlocked).toMatchObject({ application: 'failed', changed: false, error: { code: 'operation-error' } })
    expect(disableCleanup).toMatchObject({ application: 'applied', enabled: false })
    expect(enableAllowed).toMatchObject({ application: 'applied', enabled: true })
    expect(disableCoreBlocked).toMatchObject({ stage: 'disable', target: '@dshtrading/base', enabled: false, changed: false, application: 'failed', error: { code: 'management-required' } })
    expect(enableCoreRepair).toMatchObject({ application: 'applied', enabled: true })
    expect(disableImAllowed).toMatchObject({ application: 'applied', enabled: false })
    expect(removeCoreBlocked).toMatchObject({ stage: 'remove', target: '@dshtrading/gui', changed: false, application: 'failed', error: { code: 'management-required' } })
    expect(removeCustomAllowed).toMatchObject({ stage: 'remove', target: '@acme/custom-plugin', changed: true, application: 'applied' })
    expect(pm.enabledCalls).toEqual([
      { name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', enabled: false },
      { name: '@deepseek-ai/dsh-read-aloud-bundle', enabled: true },
      { name: '@dshtrading/base', enabled: true },
      { name: '@deepseek-ai/dsh-im-bundle', enabled: false },
    ])
    expect(pm.removeCalls).toEqual(['@acme/custom-plugin'])
    expect(inspectBySpec).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
    expect(inspectConnector).toMatchObject({ status: 'accepted', name: '@deepseek-ai/dsh-feishu@0.4.1-alpha.1' })
    expect(inspectByTarball).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
    expect(installBlocked).toMatchObject({ application: 'failed', changed: false, error: { code: 'operation-error' } })
    expect(installAllowed).toMatchObject({ application: 'applied', changed: true })
    expect(pm.installCalls).toEqual(['@acme/custom-trading-plugin'])
    expect(detailAllowed).toEqual({ name: '@dshtrading/base', doc: '# detail' })
    await expect(livePm.readBundleDetail('@deepseek-ai/dsh-office-frame-forwarding-bundle')).rejects.toMatchObject({
      isDSHRemoteError: true,
      code: 'plugin-manager/unknown-bundle',
      details: { name: '@deepseek-ai/dsh-office-frame-forwarding-bundle' },
    })

    await policyFiber.dispose()
    expect(await pm.removeBundle('@dshtrading/gui')).toMatchObject({ stage: 'remove', changed: true, application: 'applied' })
  })

  it('operator verifies config.enabled=false leaves pluginManager untouched', async () => {
    // Given builtin-policy mounted with enabled: false
    const ctx = new Context()
    const pm = new TestPluginManagerService(ctx, [{ name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', official: true }])
    await ctx.use({ name: 'test-pm', apply() { void pm } })
    await ctx.use({ name: 'dsh-trading-builtin-policy', apply }, { enabled: false })

    // When calling listBundles
    const listed = await pm.listBundles()

    // Then no filtering is applied
    expect(listed.map(b => b.name)).toEqual(['@deepseek-ai/dsh-office-frame-forwarding-bundle'])
  })

  it('operator verifies base and gui cordis.patch.yml declare disabled upstream rows without overlap and mount client-ui-connectors', () => {
    // Given packages/base/cordis.patch.yml and packages/gui/cordis.patch.yml
    const baseDisabled = readDisabledOverrides('packages/base/cordis.patch.yml')
    const guiDisabled = readDisabledOverrides('packages/gui/cordis.patch.yml')
    const baseInserted = readInsertedIds('packages/base/cordis.patch.yml')
    const guiInserted = readInsertedIds('packages/gui/cordis.patch.yml')

    // When comparing declared disabled overrides against the authoritative base/web cut lists
    const overlap = DISABLED_DSH_BASE_ROWS.filter(id => guiDisabled.has(id))

    // Then every cut row is explicitly disabled in its owning plane, connectors UI is mounted in gui, and restored account rows stay enabled
    expect(baseInserted.has('dsh-trading-builtin-policy')).toBe(true)
    expect(guiInserted.has('client-ui-connectors')).toBe(true)
    expect(DISABLED_DSH_BASE_ROWS).toHaveLength(14)
    expect(DISABLED_DSH_BASE_ROWS).not.toContain('ptc-runtime')
    expect(baseDisabled.has('ptc-runtime')).toBe(false)
    expect(baseDisabled.has('cli-account')).toBe(false)
    expect(baseDisabled.has('upstream-skills')).toBe(false)
    expect(DISABLED_DSH_WEB_ROWS).toHaveLength(42)
    expect(guiDisabled.has('mcp-account')).toBe(false)
    expect(guiDisabled.has('ui-connector-account')).toBe(false)
    expect(overlap).toEqual([])
    for (const id of DISABLED_DSH_BASE_ROWS) expect(baseDisabled.has(id)).toBe(true)
    for (const id of DISABLED_DSH_WEB_ROWS) expect(guiDisabled.has(id)).toBe(true)
  })
})
