/**
 * 官方内置插件裁减策略（@dshtrading/base/builtin-policy）BDD 用例。
 *
 * 零 mock、零 sleep：使用真实 Cordis Context + Service 子类模拟宿主 pluginManager
 * 及其 Typert Gateway callReceiver（ctx.extend({ invocation })），验证两类裁减契约：
 *   1. 第二类（22 个官方可选/按需/连接器组合包）在 listBundles / readBundleDetail /
 *      setBundleEnabled / inspect / installBundle 全链路被过滤或拦截，且卸载后完整恢复；
 *   2. 第一类（16 条 dsh-base 行 + 45 条 dsh-web-app 行）与 base/gui cordis.patch.yml
 *      的静态禁用声明逐条对齐、零重叠，并保留 dsh-trading-tool-batch 所需的 ptc-runtime。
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
  apply,
  extractSpecPackageName,
  isExcludedOfficialBundle,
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
  readonly installCalls: string[] = []
  readonly detailCalls: string[] = []

  constructor(
    ctx: Context,
    private readonly bundles: Array<{ name: string; official?: boolean }>,
    private readonly inspectOverrides: Record<string, { status: string; name?: string }> = {},
  ) {
    super(ctx, 'pluginManager')
  }

  async listBundles(): Promise<Array<{ name: string; official?: boolean; caller?: string }>> {
    const caller = (this.ctx as unknown as { invocation?: { caller?: string } }).invocation?.caller
    return this.bundles.map(b => (caller === undefined ? { ...b } : { ...b, caller }))
  }

  async readBundleDetail(bundleName: string): Promise<{ name: string; doc: string }> {
    this.detailCalls.push(bundleName)
    return { name: bundleName, doc: '# detail' }
  }

  async setBundleEnabled(bundleName: string, enabled: boolean) {
    this.enabledCalls.push({ name: bundleName, enabled })
    return { stage: 'enable', target: bundleName, enabled, changed: true, application: 'applied' }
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
  it('operator verifies the excluded official bundle catalog covers all 22 cut bundles while keeping 6 research bundles', () => {
    // Given the authoritative excluded official bundle set
    // When checking representative excluded bundles and kept research/trading bundles
    const kept = [
      '@deepseek-ai/dsh-experimental-session-search',
      '@deepseek-ai/dsh-experimental-session-titles-bundle',
      '@deepseek-ai/dsh-experimental-cot-translation-bundle',
      '@deepseek-ai/dsh-experimental-voice-input-bundle',
      '@deepseek-ai/dsh-read-aloud-bundle',
      '@deepseek-ai/dsh-timeline',
      '@dshtrading/base',
      '@dshtrading/gui',
    ]
    // Then exactly 22 official bundles are excluded and all kept research/trading bundles pass
    expect(EXCLUDED_OFFICIAL_BUNDLES.size).toBe(22)
    expect(isExcludedOfficialBundle('@deepseek-ai/dsh-office-frame-forwarding-bundle')).toBe(true)
    expect(isExcludedOfficialBundle('@deepseek-ai/dsh-experimental-forge-bundle')).toBe(true)
    expect(isExcludedOfficialBundle('@deepseek-ai/dsh-client-ui-connectors')).toBe(true)
    expect(isExcludedOfficialBundle('@deepseek-ai/dsh-subagent-claude-code')).toBe(true)
    expect(isExcludedOfficialBundle('@deepseek-ai/dsh-feishu')).toBe(true)
    for (const pkg of kept) expect(isExcludedOfficialBundle(pkg)).toBe(false)
  })

  it('operator verifies extractSpecPackageName resolves registry specs, npm aliases, and local package directories', () => {
    // Given registry specs, versioned specs, npm aliases, URLs, and a local package directory
    const dir = mkdtempSync(join(tmpdir(), 'dsh-builtin-policy-spec-'))
    tempDirs.push(dir)
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', version: '0.4.0-rc.2' }))

    // When extracting the package name from each spec form
    // Then scoped names, versions, aliases, and local paths resolve accurately while git URLs defer to inspect
    expect(extractSpecPackageName('@deepseek-ai/dsh-office-frame-forwarding-bundle')).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName('@deepseek-ai/dsh-office-frame-forwarding-bundle@0.4.0-rc.2')).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName('npm:@deepseek-ai/dsh-feishu@latest')).toBe('@deepseek-ai/dsh-feishu')
    expect(extractSpecPackageName('lodash@^4.17.0')).toBe('lodash')
    expect(extractSpecPackageName(dir)).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName(`file:${dir}`)).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName(`link:${dir}`)).toBe('@deepseek-ai/dsh-office-frame-forwarding-bundle')
    expect(extractSpecPackageName('https://github.com/example/repo.git')).toBeUndefined()
    expect(extractSpecPackageName('   ')).toBeUndefined()
  })

  it('operator verifies builtin-policy filters excluded bundles from listBundles while preserving invocation context and restoring on dispose', async () => {
    // Given a live Cordis Context running pluginManager with both excluded and allowed bundles
    const ctx = new Context()
    const pm = new TestPluginManagerService(ctx, [
      { name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', official: true },
      { name: '@deepseek-ai/dsh-experimental-forge-bundle', official: true },
      { name: '@deepseek-ai/dsh-client-ui-connectors', official: true },
      { name: '@deepseek-ai/dsh-experimental-voice-input-bundle', official: true },
      { name: '@dshtrading/base', official: false },
    ])
    await ctx.plugin({ name: 'test-pm', apply() { void pm } })
    const policyFiber = await ctx.plugin({ name: 'dsh-trading-builtin-policy', apply })

    // When invoking listBundles through a Typert-Gateway-style callReceiver with invocation metadata
    const callReceiver = ctx.extend({ invocation: { caller: 'owner-peer' } } as never).get('pluginManager' as never) as object
    const listed = (await Reflect.apply(
      Reflect.get(callReceiver, 'listBundles') as (...args: unknown[]) => Promise<Array<{ name: string; caller?: string }>>,
      callReceiver,
      [],
    ))

    // Then all excluded bundles vanish, allowed bundles keep invocation context, and disposal restores the original list
    expect(listed.map(b => b.name)).toEqual([
      '@deepseek-ai/dsh-experimental-voice-input-bundle',
      '@dshtrading/base',
    ])
    expect(listed.every(b => b.caller === 'owner-peer')).toBe(true)

    await policyFiber.dispose()
    const afterDispose = await pm.listBundles()
    expect(afterDispose).toHaveLength(5)
  })

  it('operator verifies builtin-policy blocks enabling, inspecting, installing, and reading details of excluded official bundles', async () => {
    // Given a live pluginManager protected by builtin-policy
    const ctx = new Context()
    const pm = new TestPluginManagerService(
      ctx,
      [{ name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', official: true }, { name: '@dshtrading/base', official: false }],
      { 'https://example.test/disguised.tgz': { status: 'accepted', name: '@deepseek-ai/dsh-experimental-auto-review' } },
    )
    await ctx.plugin({ name: 'test-pm', apply() { void pm } })
    await ctx.plugin({ name: 'dsh-trading-builtin-policy', apply })

    const livePm = ctx.get('pluginManager' as never) as TestPluginManagerService

    // When attempting to enable, disable, inspect, install, or read details of excluded vs allowed bundles
    const enableBlocked = await livePm.setBundleEnabled('@deepseek-ai/dsh-office-frame-forwarding-bundle', true)
    const disableCleanup = await livePm.setBundleEnabled('@deepseek-ai/dsh-office-frame-forwarding-bundle', false)
    const enableAllowed = await livePm.setBundleEnabled('@deepseek-ai/dsh-read-aloud-bundle', true)
    const inspectBySpec = await livePm.inspect('@deepseek-ai/dsh-feishu@0.4.0-rc.2')
    const inspectByTarball = await livePm.inspect('https://example.test/disguised.tgz')
    const installBlocked = await livePm.installBundle('npm:@deepseek-ai/dsh-subagent-codex@0.4.0-rc.2')
    const installAllowed = await livePm.installBundle('@acme/custom-trading-plugin')
    const detailAllowed = await livePm.readBundleDetail('@dshtrading/base')

    // Then excluded enable/inspect/install/detail are refused fail-closed while disable cleanup and allowed packages succeed
    expect(enableBlocked).toMatchObject({ application: 'failed', changed: false, error: { code: 'operation-error' } })
    expect(disableCleanup).toMatchObject({ application: 'applied', enabled: false })
    expect(enableAllowed).toMatchObject({ application: 'applied', enabled: true })
    expect(pm.enabledCalls).toEqual([
      { name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', enabled: false },
      { name: '@deepseek-ai/dsh-read-aloud-bundle', enabled: true },
    ])
    expect(inspectBySpec).toMatchObject({ status: 'refused', problem: 'invalid-spec' })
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
  })

  it('operator verifies config.enabled=false leaves pluginManager untouched', async () => {
    // Given builtin-policy mounted with enabled: false
    const ctx = new Context()
    const pm = new TestPluginManagerService(ctx, [{ name: '@deepseek-ai/dsh-office-frame-forwarding-bundle', official: true }])
    await ctx.plugin({ name: 'test-pm', apply() { void pm } })
    await ctx.plugin({ name: 'dsh-trading-builtin-policy', apply }, { enabled: false })

    // When calling listBundles
    const listed = await pm.listBundles()

    // Then no filtering is applied
    expect(listed.map(b => b.name)).toEqual(['@deepseek-ai/dsh-office-frame-forwarding-bundle'])
  })

  it('operator verifies base and gui cordis.patch.yml declare every disabled upstream built-in row without overlap', () => {
    // Given packages/base/cordis.patch.yml and packages/gui/cordis.patch.yml
    const baseDisabled = readDisabledOverrides('packages/base/cordis.patch.yml')
    const guiDisabled = readDisabledOverrides('packages/gui/cordis.patch.yml')
    const baseInserted = readInsertedIds('packages/base/cordis.patch.yml')

    // When comparing declared disabled overrides against the authoritative base/web cut lists
    const overlap = DISABLED_DSH_BASE_ROWS.filter(id => guiDisabled.has(id))

    // Then every cut row is explicitly disabled in its owning plane and builtin-policy is mounted in base
    expect(baseInserted.has('dsh-trading-builtin-policy')).toBe(true)
    expect(DISABLED_DSH_BASE_ROWS).toHaveLength(16)
    expect(DISABLED_DSH_BASE_ROWS).not.toContain('ptc-runtime')
    expect(baseDisabled.has('ptc-runtime')).toBe(false)
    expect(DISABLED_DSH_WEB_ROWS).toHaveLength(45)
    expect(overlap).toEqual([])
    for (const id of DISABLED_DSH_BASE_ROWS) expect(baseDisabled.has(id)).toBe(true)
    for (const id of DISABLED_DSH_WEB_ROWS) expect(guiDisabled.has(id)).toBe(true)
  })
})
