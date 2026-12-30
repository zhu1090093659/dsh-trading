/**
 * @dshtrading/base/builtin-policy — 裁减 DSH 本体不适合交易终端的内置官方组合包并保护系统核心包。
 *
 * 第一类（默认随 dsh-base / dsh-web-app 启用的 56 条行）在 base/gui 的 cordis.patch.yml
 * 里以同 id `disabled: true` 静态关闭；第二类（随 @deepseek-ai/dsh 附带、默认关闭但会
 * 由 @deepseek-ai/dsh-official-bundles 暴露在「插件管理」页的 14 个官方可选/按需组合包）
 * 因列表硬编码在宿主安装包内，无法通过 patch 行关闭，由本插件在宿主 `pluginManager`
 * 服务边界统一过滤与拦截；同时隐藏默认随终端内置的 11 个系统组合包（10 个核心
 * `@dshtrading/*` 组合包 + `@deepseek-ai/dsh-client-ui-connectors`）并禁止禁用或卸载
 * 10 个核心 `@dshtrading/*` 组合包：
 *   - `listBundles`：过滤全部被裁官方组合包；未显式传 `names` 时隐藏系统组合包；
 *   - `readBundleDetail`：对被裁官方包直接报 `plugin-manager/unknown-bundle`；
 *   - `setBundleEnabled`：拒绝启用被裁官方包（`enabled: false` 仍放行以便清理旧 profile 残留），
 *     并拒绝禁用核心 `@dshtrading/*` 系统包（`management-required`）；
 *   - `removeBundle`：拒绝卸载核心 `@dshtrading/*` 系统包（`management-required`）；
 *   - `inspect` / `installBundle`：拒绝安装被裁官方包（覆盖包名、带版本、npm: 别名与本地路径）。
 *
 * 软注入 `pluginManager`：无 `profileContext`（如纯 headless/bot）时静默待机，绝不阻塞启动；
 * 卸载或 HMR 重载时通过 `scope.effect` 完整恢复原始方法描述符。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'

export const name = 'dsh-trading-builtin-policy'

export interface Config {
  /** 是否启用官方内置组合包裁减策略；默认开启。 */
  enabled: boolean
}

export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true),
})

/**
 * 在 packages/base/cordis.patch.yml 中静态禁用的 14 条 dsh-base 内置行。
 * 供契约测试与文档单一真源核对（保留 ptc-runtime 供 dsh-trading-tool-batch 批量调用工具使用，
 * 并保留 cli-account / upstream-skills 供官方办公连接器消费）。
 */
export const DISABLED_DSH_BASE_ROWS: readonly string[] = Object.freeze([
  'agent-team',
  'tool-agent-team',
  'goal',
  'goal-round-driver',
  'command-goal',
  'tool-goal',
  'plan-mode',
  'user-questions',
  'auxiliary-model-auto-review',
  'otel',
  'session-telemetry-otel',
  'command-feedback',
  'session-log-deepseek',
  'plugin-package-inventory-deepseek',
])

/**
 * 在 packages/gui/cordis.patch.yml 中静态禁用的 42 条 dsh-web-app 专属内置行。
 * 仅在挂载 dsh-web-app 的 GUI profile 生效，保持 headless/bot 启动零告警
 * （保留 mcp-account / ui-connector-account 供自定义 OAuth MCP 与官方连接器消费）。
 */
export const DISABLED_DSH_WEB_ROWS: readonly string[] = Object.freeze([
  'schedule',
  'ui-schedule',
  'harness-dev-context',
  'preset-standard',
  'preset-chat',
  'preset-ptc',
  'preset-minimal',
  'action-cards',
  'client-ui-action-cards',
  'creation-recommendations',
  'client-ui-creation-recommendations',
  'plugin-recommendations',
  'client-ui-plugin-recommendations',
  'entry-customization',
  'cordis-host-runner',
  'cordis-client-runner',
  'ui-cordis',
  'ui-brand-official',
  'deepseek-chat-import',
  'terminal-controller',
  'ui-sidebar-terminal',
  'shared-texture',
  'open-in-app',
  'ui-open-in-app',
  'workspace-changes',
  'ui-deliverables',
  'deliverable-file-references',
  'ui-agent-team',
  'ui-cua',
  'cua-runtime',
  'ui-plan',
  'ui-goal',
  'ui-user-questions',
  'message-feedback',
  'ui-message-feedback',
  'ui-settings-session-log',
  'remote-connection',
  'device-hub',
  'ui-device-info',
  'desktop-product-telemetry',
  'product-analytics',
  'ui-sidebar-browser',
])

/**
 * 从 dsh-trading 中裁掉的 14 个 DSH 官方内置可选 / 按需组合包：
 *   - 3 个存在不可用或交易安全风险；
 *   - 9 个纯研发 / Git / 办公协作 / 插件市场 / 宿主调试向可选包；
 *   - 2 个外部编码 Agent 按需子代理。
 *
 * 保留的 6 个通用研究可用可选包、@deepseek-ai/dsh-client-ui-connectors 与 7 个官方
 * 办公连接器（feishu/wecom/dingtalk/tencent-meeting/notion/tencent-docs/linear）
 * 及 @deepseek-ai/dsh-im-bundle 均不在此集合内。
 */
export const EXCLUDED_OFFICIAL_BUNDLES: ReadonlySet<string> = new Set([
  // 不可用 / 交易风控风险（3）
  '@deepseek-ai/dsh-office-frame-forwarding-bundle',
  '@deepseek-ai/dsh-experimental-auto-review',
  '@deepseek-ai/dsh-session-auto-resume',
  // 研发 / Git / 办公 / 调试 / 市场（9）
  '@deepseek-ai/dsh-experimental-forge-bundle',
  '@deepseek-ai/dsh-experimental-tool-worktree',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
  '@deepseek-ai/dsh-experimental-inspector-profile',
  '@deepseek-ai/dsh-experimental-liveshare',
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  '@deepseek-ai/dsh-cua-mcp',
  '@deepseek-ai/dsh-client-ui-exec-host',
  // 按需外部编码子代理（2）
  '@deepseek-ai/dsh-subagent-claude-code',
  '@deepseek-ai/dsh-subagent-codex',
])

/**
 * dsh-trading 核心系统组合包（10）：禁止通过插件管理 UI/API 禁用或卸载，
 * 避免终端误操作自毁；显式 `enabled: true` 仍放行用于 profile 修复。
 */
export const PROTECTED_SYSTEM_BUNDLES: ReadonlySet<string> = new Set([
  '@dshtrading/base',
  '@dshtrading/gui',
  '@dshtrading/bot-api',
  '@dshtrading/all',
  '@dshtrading/crypto',
  '@dshtrading/us',
  '@dshtrading/cn',
  '@dshtrading/hk',
  '@dshtrading/futures',
  '@dshtrading/global',
])

/**
 * 在插件管理全量枚举（未传 `options.names`）中默认隐藏的 11 个系统组合包：
 * 10 个核心 `@dshtrading/*` 组合包 + 默认已挂载的 `@deepseek-ai/dsh-client-ui-connectors`。
 * 不按 `@dshtrading/` 前缀通配，以便未来可选/社区 `@dshtrading/*` 扩展包保持可见。
 */
export const HIDDEN_SYSTEM_BUNDLES: ReadonlySet<string> = new Set([
  ...PROTECTED_SYSTEM_BUNDLES,
  '@deepseek-ai/dsh-client-ui-connectors',
])

export function isExcludedOfficialBundle(packageName: string): boolean {
  return EXCLUDED_OFFICIAL_BUNDLES.has(packageName.trim())
}

export function isProtectedSystemBundle(packageName: string): boolean {
  return PROTECTED_SYSTEM_BUNDLES.has(packageName.trim())
}

export function isHiddenSystemBundle(packageName: string): boolean {
  return HIDDEN_SYSTEM_BUNDLES.has(packageName.trim())
}

/**
 * 从插件安装 spec 中提取目标包名（用于 installBundle / inspect 前置拦截）。
 * 支持 `@scope/pkg`、`@scope/pkg@version`、`npm:@scope/pkg@version`、本地目录路径
 * （读取 package.json 的 name）以及带 `file:`/`link:` 前缀的路径。
 */
export function extractSpecPackageName(spec: string, cwd: string = process.cwd()): string | undefined {
  let trimmed = spec.trim()
  if (trimmed === '') return undefined
  if (trimmed.startsWith('npm:')) trimmed = trimmed.slice('npm:'.length).trim()

  // 本地目录或 file:/link: 路径：读取其 package.json 的 name。
  const localPath = trimmed.startsWith('file:')
    ? trimmed.slice('file:'.length)
    : trimmed.startsWith('link:')
      ? trimmed.slice('link:'.length)
      : trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../') || /^[A-Za-z]:[\\/]/.test(trimmed)
        ? trimmed
        : undefined
  if (localPath !== undefined) {
    const manifestPath = join(resolve(cwd, localPath), 'package.json')
    if (existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as { name?: unknown }
        if (typeof parsed.name === 'string' && parsed.name.trim() !== '') return parsed.name.trim()
      } catch {
        return undefined
      }
    }
    return undefined
  }

  // URL / git / tarball 不做猜测（由 inspect 的 post-check 兜底）；仅解析 registry 包名。
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return undefined

  if (trimmed.startsWith('@')) {
    const slash = trimmed.indexOf('/')
    if (slash < 0) return undefined
    const at = trimmed.indexOf('@', slash + 1)
    return at < 0 ? trimmed : trimmed.slice(0, at)
  }
  const at = trimmed.indexOf('@')
  return at < 0 ? trimmed : trimmed.slice(0, at)
}

interface BundleLike {
  readonly name: string
}

interface ChangeResultLike {
  stage: string
  target: string
  enabled?: boolean
  changed: boolean
  application: string
  error?: { code: string; diagnostic?: string }
}

interface InspectResultLike {
  status: string
  name?: string
  problem?: string
  reason?: string
}

export interface PluginManagerLike {
  listBundles?(...args: unknown[]): Promise<BundleLike[]>
  readBundleDetail?(name: string, ...args: unknown[]): Promise<unknown>
  setBundleEnabled?(name: string, enabled: boolean, ...args: unknown[]): Promise<ChangeResultLike>
  removeBundle?(name: string, ...args: unknown[]): Promise<ChangeResultLike>
  inspect?(spec: string, ...args: unknown[]): Promise<InspectResultLike>
  installBundle?(spec: string, options?: { enabled?: boolean }, ...args: unknown[]): Promise<ChangeResultLike>
}

interface RemoteUnknownBundleError extends Error {
  readonly isDSHRemoteError: true
  readonly code: 'plugin-manager/unknown-bundle'
  readonly details: { readonly name: string }
}

function unknownBundleError(bundleName: string): RemoteUnknownBundleError {
  const err = new Error(`No such bundle: ${bundleName}`) as Error & {
    isDSHRemoteError: true
    code: 'plugin-manager/unknown-bundle'
    details: { readonly name: string }
  }
  err.name = 'RemoteError'
  err.isDSHRemoteError = true
  err.code = 'plugin-manager/unknown-bundle'
  err.details = { name: bundleName }
  return err
}

function excludedReason(bundleName: string): string {
  return `${bundleName} is excluded from dsh-trading`
}

function protectedReason(bundleName: string): string {
  return `${bundleName} is a core dsh-trading system bundle`
}

type MethodKey = keyof PluginManagerLike

/**
 * 在活 `pluginManager` 服务实例上安装方法拦截，返回还原清理函数。
 * 从自有属性描述符或原型取未绑定原函数，确保 `orig.apply(this, args)` 完整保留
 * Typert Gateway 注入的 `callReceiver`（含 `this.ctx.invocation`）。
 */
export function installPluginManagerPolicy(pm: PluginManagerLike): () => void {
  const target = pm as Record<string, unknown>
  const proto = Object.getPrototypeOf(target) as Record<string, unknown> | null
  const restorers: Array<() => void> = []

  const wrap = (
    key: MethodKey,
    factory: (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
  ): void => {
    const ownDesc = Object.getOwnPropertyDescriptor(target, key)
    const raw = ownDesc?.value ?? proto?.[key]
    if (typeof raw !== 'function') return
    const orig = raw as (...args: unknown[]) => unknown
    target[key] = factory(orig)
    restorers.push(() => {
      if (ownDesc !== undefined) Object.defineProperty(target, key, ownDesc)
      else delete target[key]
    })
  }

  wrap('listBundles', (orig) => async function (this: unknown, ...args: unknown[]) {
    const options = args[0] as { names?: readonly string[] } | undefined
    const explicitNames = Array.isArray(options?.names) && options.names.length > 0
    const bundles = (await orig.apply(this, args)) as BundleLike[]
    return bundles.filter(bundle => !isExcludedOfficialBundle(bundle.name) && (explicitNames || !isHiddenSystemBundle(bundle.name)))
  })

  wrap('readBundleDetail', (orig) => async function (this: unknown, ...args: unknown[]) {
    const bundleName = typeof args[0] === 'string' ? args[0] : ''
    if (isExcludedOfficialBundle(bundleName)) throw unknownBundleError(bundleName)
    return orig.apply(this, args)
  })

  wrap('setBundleEnabled', (orig) => async function (this: unknown, ...args: unknown[]) {
    const bundleName = typeof args[0] === 'string' ? args[0] : ''
    const enabled = args[1] === true
    if (enabled && isExcludedOfficialBundle(bundleName)) {
      return {
        stage: 'enable',
        target: bundleName,
        enabled: true,
        changed: false,
        application: 'failed',
        error: { code: 'operation-error', diagnostic: excludedReason(bundleName) },
      }
    }
    if (!enabled && isProtectedSystemBundle(bundleName)) {
      return {
        stage: 'disable',
        target: bundleName,
        enabled: false,
        changed: false,
        application: 'failed',
        error: { code: 'management-required', diagnostic: protectedReason(bundleName) },
      }
    }
    return orig.apply(this, args)
  })

  wrap('removeBundle', (orig) => async function (this: unknown, ...args: unknown[]) {
    const bundleName = typeof args[0] === 'string' ? args[0] : ''
    if (isProtectedSystemBundle(bundleName)) {
      return {
        stage: 'remove',
        target: bundleName,
        changed: false,
        application: 'failed',
        error: { code: 'management-required', diagnostic: protectedReason(bundleName) },
      }
    }
    return orig.apply(this, args)
  })

  wrap('inspect', (orig) => async function (this: unknown, ...args: unknown[]) {
    const spec = typeof args[0] === 'string' ? args[0] : ''
    const preName = extractSpecPackageName(spec)
    if (preName !== undefined && isExcludedOfficialBundle(preName)) {
      return { status: 'refused', problem: 'invalid-spec', reason: excludedReason(preName) }
    }
    const answer = (await orig.apply(this, args)) as InspectResultLike
    if (answer?.status === 'accepted' && typeof answer.name === 'string' && isExcludedOfficialBundle(answer.name)) {
      return { status: 'refused', problem: 'invalid-spec', reason: excludedReason(answer.name) }
    }
    return answer
  })

  wrap('installBundle', (orig) => async function (this: unknown, ...args: unknown[]) {
    const spec = typeof args[0] === 'string' ? args[0] : ''
    const options = args[1] as { enabled?: boolean } | undefined
    const preName = extractSpecPackageName(spec)
    if (preName !== undefined && isExcludedOfficialBundle(preName)) {
      return {
        stage: 'install',
        target: spec,
        enabled: options?.enabled !== false,
        changed: false,
        application: 'failed',
        error: { code: 'operation-error', diagnostic: excludedReason(preName) },
      }
    }
    return orig.apply(this, args)
  })

  return () => {
    for (let i = restorers.length - 1; i >= 0; i -= 1) restorers[i]!()
  }
}

export function apply(ctx: Context, config: Config = { enabled: true }): void {
  if (!config.enabled) return
  ctx.inject(['pluginManager'] as never, (scope) => {
    const pm = scope.get('pluginManager' as never) as PluginManagerLike | undefined
    if (pm === undefined) return
    scope.effect(() => installPluginManagerPolicy(pm), 'dsh-trading-builtin-policy: pluginManager filter')
  })
}
