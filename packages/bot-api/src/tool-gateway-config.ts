/**
 * 外部工具调用网关配置解析与策略判定（零写死、声明式、fail-closed）。
 *
 * @module @dshtrading/bot-api/tool-gateway-config
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const TOOL_GATEWAY_CONFIG_FILE = 'tool-gateway.config.json'
export const TOOL_GATEWAY_DESCRIPTOR_FILE = 'tool-gateway.json'
export const DEFAULT_GATEWAY_PRESET = 'master'
export const DEFAULT_CALL_TIMEOUT_MS = 60_000
export const MIN_CALL_TIMEOUT_MS = 1_000
export const MAX_CALL_TIMEOUT_MS = 300_000
export const MAX_ALLOWED_TIMEOUT_MS = 3_600_000
export const DEFAULT_MAX_GATEWAY_BODY_BYTES = 1024 * 1024

const ERR_PREFIX = '[dsh-trading/tool-gateway]'
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])
const WILDCARD_BIND_HOSTS = new Set(['0.0.0.0', '::', '[::]'])
const DISABLED_DESCRIPTOR_LITERALS = new Set(['', 'none', 'false', 'null', 'off', '0'])

export const DEFAULT_TRADING_PRESETS: readonly string[] = ['master', 'trader', 'instrument-researcher', 'risk-reviewer']

export const DEFAULT_EXPOSED_TOOL_FAMILIES: readonly string[] = [
  'cn', 'hk', 'us', 'crypto', 'futures', 'global', 'instruments', 'watchlist', 'holdings', 'indicator', 'strategy',
  'screener', 'knowledge', 'tasks', 'news', 'flash', 'econ', 'macro', 'prediction', 'fx', 'routing', 'special',
]

export const INTERNAL_TOOL_DENY_PATTERNS: readonly string[] = [
  'bash', 'pwsh', 'read', 'write', 'edit', 'apply_patch', 'str_replace_editor', 'read_image', 'grep', 'glob', 'skill',
  'job_*', 'subagent', 'subagent_*', '*_subagent', 'list_subagent_models', '*_agent', 'list_agents', 'send_message',
  'workflow', 'run_code', 'plugin_*', 'terminal_*', 'user_terminal_*', 'session_*', 'schedule_*', 'timeline_*',
  'team_task_*', 'enter_worktree', 'exit_worktree', 'ask_user_question', 'todo_write', 'web_fetch', 'web_search',
  'office_*', 'present', 'ralph', '*_mcp_resource*', '*_goal', 'exit_plan_mode', 'trading_batch',
  'trading_tools_index', 'load_workspace_dependencies', 'cordis_*',
]

export const LIVE_ACTION_GATE_PATTERN = /^(?:(?:crypto|us|cn|hk|futures|global)_(?:place|cancel)_order|crypto_set_leverage)$/i

export const MUTATING_TOOL_PATTERN =
  /(?:_(?:place_order|cancel_order|set_leverage|add|remove|delete|create|rename|update|stage|confirm|discard|author|activate|deactivate|ingest|import|export|reset|select|assign|patch|write|edit|exec|eval)|^(?:tasks_run|apply_patch|write|edit|run_code))$/i

export interface GatewayToolSchema { readonly name: string; readonly description?: string | undefined; readonly parameters?: unknown }
export interface GatewayFamilyMeta { readonly label: string; readonly whenToUse: string }

export const DEFAULT_GATEWAY_FAMILIES: Readonly<Record<string, GatewayFamilyMeta>> = {
  cn: { label: 'A 股行情与账户', whenToUse: '查 A 股报价/K 线/财务/新闻/公告/估值/资金流，或 A 股账户余额与下单（默认 dry-run）' },
  hk: { label: '港股行情与账户', whenToUse: '查港股报价/K 线/财务/新闻，或港股账户余额' },
  us: { label: '美股行情与账户', whenToUse: '查美股报价/K 线/财务/新闻/公司画像，或美股账户余额' },
  crypto: { label: '加密行情与账户', whenToUse: '查币种报价/K 线/资金费率/衍生品指标，或加密账户余额与下单（默认 dry-run）' },
  futures: { label: '期货行情与账户', whenToUse: '查期货报价/K 线，或期货账户余额' },
  global: { label: '全球品种（金十）', whenToUse: '现货贵金属/原油/外汇/全球指数的报价与分钟线，代码先用 instruments 解析' },
  instruments: { label: '标的检索', whenToUse: '跨市场按代码或名称模糊找标的，得到规范 symbol 后再调行情工具' },
  watchlist: { label: '自选股', whenToUse: '增删改查用户自选行与分组，或在 GUI 中栏切换当前标的' },
  holdings: { label: '统一资产台账', whenToUse: '任何涉及持仓、仓位、敞口、复盘的任务——先读台账再谈别的' },
  indicator: { label: '图表指标', whenToUse: '挂载/隐藏/自研图表指标，读取指标计算值或查看参数 schema' },
  strategy: { label: '策略与回测', whenToUse: '策略清单、自定义策略落地、纯函数引擎回测' },
  screener: { label: '选股器', whenToUse: '横截面筛选（全市场扫描某条件），非单标的研判' },
  knowledge: { label: '知识库', whenToUse: '检索/读取/沉淀知识卡片，或看主题图谱' },
  tasks: { label: '定时任务', whenToUse: '创建、列出、手动运行、修改或删除定时任务' },
  news: { label: '金十资讯', whenToUse: '金十文章列表与检索（较长的宏观/市场分析）' },
  flash: { label: '金十快讯', whenToUse: '金十快讯流与关键词搜索（事实核查首选）' },
  econ: { label: '经济日历', whenToUse: '当周经济数据发布日历与共识/实际值' },
  macro: { label: '宏观利率', whenToUse: '主要央行政策利率与宏观数据快照' },
  prediction: { label: '预测市场', whenToUse: 'Polymarket 美联储议息概率与宏观预测事件（只读）' },
  fx: { label: '汇率', whenToUse: 'USD/CNY/HKD 换算与跨币种市值折算' },
  routing: { label: '行情路由', whenToUse: '确认各市场当前生效的数据提供方' },
  special: { label: '特色情绪与板块指标', whenToUse: '读取市场情绪历史、行业排行/序列、港股沽空前十等综合快照' },
}

export type ToolExposureMode = 'allowlist' | 'open'
export type McpToolMode = 'index' | 'flat'

export interface ToolExposurePolicy {
  readonly exposeMode: ToolExposureMode
  readonly allowedFamilies: readonly string[]
  readonly extraFamilies: readonly string[]
  readonly deniedFamilies: readonly string[]
  readonly allowedTools?: readonly string[] | undefined
  readonly deniedTools: readonly string[]
  readonly readOnly: boolean
}

export interface ToolGatewayConfigInput {
  readonly enabled?: boolean | undefined; readonly host?: string | undefined; readonly port?: number | undefined
  readonly publicUrl?: string | undefined; readonly token?: string | undefined; readonly tokenFile?: string | undefined
  readonly descriptorPath?: string | null | false | undefined
  readonly allowedHosts?: readonly string[] | undefined; readonly allowedOrigins?: readonly string[] | undefined
  readonly defaultPreset?: string | undefined; readonly allowedPresets?: readonly string[] | undefined
  readonly defaultTimeoutMs?: number | undefined; readonly maxTimeoutMs?: number | undefined; readonly maxBodyBytes?: number | undefined
  readonly mcpEnabled?: boolean | undefined; readonly mcpDefaultMode?: McpToolMode | undefined
  readonly exposeMode?: ToolExposureMode | undefined
  readonly allowedFamilies?: readonly string[] | undefined; readonly extraFamilies?: readonly string[] | undefined
  readonly deniedFamilies?: readonly string[] | undefined; readonly allowedTools?: readonly string[] | undefined
  readonly deniedTools?: readonly string[] | undefined; readonly readOnly?: boolean | undefined
  readonly familyMeta?: Readonly<Record<string, Partial<GatewayFamilyMeta>>> | undefined
}

export interface ResolvedToolGatewayConfig {
  readonly enabled: boolean; readonly host: string; readonly port: number
  readonly publicUrl?: string | undefined; readonly token?: string | undefined; readonly tokenFile?: string | undefined
  readonly descriptorPath: string | null
  readonly allowedHosts?: readonly string[] | undefined; readonly allowedOrigins?: readonly string[] | undefined
  readonly defaultPreset: string; readonly allowedPresets?: readonly string[] | undefined
  readonly defaultTimeoutMs: number; readonly maxTimeoutMs: number; readonly maxBodyBytes: number
  readonly mcpEnabled: boolean; readonly mcpDefaultMode: McpToolMode
  readonly policy: ToolExposurePolicy
  readonly familyMeta: Readonly<Record<string, GatewayFamilyMeta>>
}

const KNOWN_CONFIG_KEYS = new Set([
  'enabled', 'host', 'port', 'publicUrl', 'token', 'tokenFile', 'descriptorPath', 'allowedHosts', 'allowedOrigins',
  'defaultPreset', 'allowedPresets', 'defaultTimeoutMs', 'maxTimeoutMs', 'maxBodyBytes', 'mcpEnabled', 'mcpDefaultMode',
  'exposeMode', 'allowedFamilies', 'extraFamilies', 'deniedFamilies', 'allowedTools', 'deniedTools', 'readOnly', 'familyMeta',
])

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const fail: (msg: string) => never = (msg) => { throw new Error(`${ERR_PREFIX} ${msg}`) }

function expandHomePath(rawPath: string): string {
  const home = homedir()
  if (rawPath === '~') return home
  return rawPath.startsWith('~/') || rawPath.startsWith('~\\') ? path.resolve(home, rawPath.slice(2)) : rawPath
}

export function familyOfToolName(toolName: string): string {
  const idx = toolName.indexOf('_')
  return idx < 0 ? toolName : toolName.slice(0, idx)
}

export function matchesToolPattern(name: string, pattern: string): boolean {
  const clean = pattern.trim()
  if (clean === '') return false
  return new RegExp(`^${clean.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i').test(name.trim())
}

export function isInternalDeniedTool(toolName: string): boolean {
  const trimmed = toolName.trim()
  return trimmed === '' || INTERNAL_TOOL_DENY_PATTERNS.some(p => matchesToolPattern(trimmed, p))
}

export const isMutatingToolName = (toolName: string): boolean => MUTATING_TOOL_PATTERN.test(toolName.trim())

export function isToolAllowedByPolicy(toolName: string, policy: ToolExposurePolicy): boolean {
  const trimmed = toolName.trim()
  if (isInternalDeniedTool(trimmed) || (policy.readOnly && isMutatingToolName(trimmed))) return false
  if (policy.deniedTools.some(p => matchesToolPattern(trimmed, p))) return false
  const family = familyOfToolName(trimmed).toLowerCase()
  const hasFam = (list: readonly string[]) => list.some(e => e.toLowerCase() === family)
  if (hasFam(policy.deniedFamilies)) return false
  if (policy.exposeMode === 'allowlist' && !hasFam(policy.allowedFamilies) && !hasFam(policy.extraFamilies)) return false
  return policy.allowedTools === undefined || policy.allowedTools.some(p => matchesToolPattern(trimmed, p))
}

function normalizeHostIdentifier(raw: string): string {
  const t = raw.trim().toLowerCase()
  if (t.startsWith('[')) { const end = t.indexOf(']'); return end >= 0 ? t.slice(0, end + 1) : t }
  return t.includes(':') ? `[${t}]` : t
}

export function extractHostnameFromHostHeader(hostHeader: string | undefined): string | undefined {
  if (hostHeader === undefined || hostHeader.trim() === '') return undefined
  const value = hostHeader.trim().toLowerCase()
  if (value.startsWith('[')) { const end = value.indexOf(']'); return end < 0 ? undefined : value.slice(0, end + 1) }
  const colon = value.indexOf(':')
  return colon < 0 ? value : value.slice(0, colon)
}

function normalizeHostPattern(pattern: string): string {
  const clean = pattern.trim().toLowerCase()
  if (clean.startsWith('[')) return normalizeHostIdentifier(clean)
  if (clean.indexOf(':') !== clean.lastIndexOf(':')) return `[${clean}]`
  return extractHostnameFromHostHeader(clean) ?? clean
}

function matchHostPattern(hostname: string, pattern: string): boolean {
  const clean = pattern.trim().toLowerCase()
  if (clean === '') return false
  if (clean === '*') return true
  if (clean.startsWith('*.')) { const suffix = clean.slice(1); return hostname.endsWith(suffix) && hostname.length > suffix.length }
  return normalizeHostIdentifier(hostname) === normalizeHostPattern(clean)
}

export function isHostAllowedByConfig(
  hostHeader: string | undefined,
  config: Pick<ResolvedToolGatewayConfig, 'host' | 'publicUrl' | 'allowedHosts'>,
): boolean {
  const hostname = extractHostnameFromHostHeader(hostHeader)
  if (hostname === undefined) return false
  if (LOOPBACK_HOSTS.has(hostname)) return true
  if (!WILDCARD_BIND_HOSTS.has(config.host.trim().toLowerCase()) && matchHostPattern(hostname, config.host)) return true
  if (config.publicUrl !== undefined) {
    try { if (matchHostPattern(hostname, new URL(config.publicUrl).hostname.toLowerCase())) return true } catch { /* validated at load */ }
  }
  return (config.allowedHosts ?? []).some(pattern => matchHostPattern(hostname, pattern))
}

export function isOriginAllowedByConfig(
  originHeader: string | undefined,
  config: Pick<ResolvedToolGatewayConfig, 'allowedOrigins'>,
): boolean {
  if (originHeader === undefined || originHeader === '') return true
  const allowList = config.allowedOrigins ?? []
  if (allowList.some(entry => entry.trim() === '*')) return true
  let parsed: URL
  try { parsed = new URL(originHeader) } catch { return false }
  const hostname = parsed.hostname.toLowerCase()
  if (LOOPBACK_HOSTS.has(hostname)) return true
  for (const rawEntry of allowList) {
    const entry = rawEntry.trim()
    if (entry === '') continue
    if (entry.includes('://')) {
      try { if (new URL(entry).origin === parsed.origin) return true } catch { continue }
    } else if (matchHostPattern(hostname, entry)) return true
  }
  return false
}

const parseBoolEnv = (raw: string, key: string): boolean => {
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return fail(`invalid boolean env ${key}: "${raw}"`)
}

const parseIntEnv = (raw: string, key: string): number => {
  const num = Number(raw.trim())
  return Number.isFinite(num) && Number.isInteger(num) ? num : fail(`invalid integer env ${key}: "${raw}"`)
}

const parseCsvEnv = (raw: string): string[] => raw.split(',').map(s => s.trim()).filter(Boolean)

function normalizeStringList(value: unknown, label: string, lowercase = false): string[] {
  if (!Array.isArray(value)) fail(`config "${label}" must be an array of strings`)
  const out: string[] = []
  for (const item of value) {
    if (typeof item !== 'string') fail(`config "${label}" entries must be strings`)
    const clean = lowercase ? item.trim().toLowerCase() : item.trim()
    if (clean !== '') out.push(clean)
  }
  return out
}

function extractRowGatewayLayer(rowConfig: unknown): Record<string, unknown> {
  if (!isPlainRecord(rowConfig)) return {}
  const nested = isPlainRecord(rowConfig.toolGateway) ? rowConfig.toolGateway : {}
  const top: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rowConfig)) if (KNOWN_CONFIG_KEYS.has(k)) top[k] = v
  return { ...top, ...nested }
}

function loadConfigFileLayer(dshHome: string, env: Record<string, string | undefined>): Record<string, unknown> {
  const explicitPath = env.DSH_TRADING_TOOL_GATEWAY_CONFIG?.trim()
  const configPath = explicitPath ? path.resolve(expandHomePath(explicitPath)) : path.join(dshHome, TOOL_GATEWAY_CONFIG_FILE)
  if (!existsSync(configPath)) return explicitPath ? fail(`config file not found: ${configPath}`) : {}
  let parsed: unknown
  try { parsed = JSON.parse(readFileSync(configPath, 'utf8')) }
  catch (e) { fail(`failed to parse config file ${configPath}: ${e instanceof Error ? e.message : String(e)}`) }
  if (!isPlainRecord(parsed)) fail(`config file ${configPath} must export a JSON object`)
  const unknown = Object.keys(parsed).filter(k => !KNOWN_CONFIG_KEYS.has(k))
  if (unknown.length > 0) fail(`unknown config key(s) in ${configPath}: ${unknown.join(', ')}`)
  return parsed
}

const ENV_SPEC: readonly (readonly [string, string, 'bool' | 'int' | 'str' | 'lower' | 'csv' | 'desc'])[] = [
  ['DSH_TRADING_TOOL_GATEWAY', 'enabled', 'bool'], ['DSH_TRADING_TOOL_GATEWAY_HOST', 'host', 'str'],
  ['DSH_TRADING_TOOL_GATEWAY_PORT', 'port', 'int'], ['DSH_TRADING_TOOL_GATEWAY_PUBLIC_URL', 'publicUrl', 'str'],
  ['DSH_TRADING_TOOL_GATEWAY_TOKEN', 'token', 'str'], ['DSH_TRADING_TOOL_GATEWAY_TOKEN_FILE', 'tokenFile', 'str'],
  ['DSH_TRADING_TOOL_GATEWAY_DESCRIPTOR', 'descriptorPath', 'desc'],
  ['DSH_TRADING_TOOL_GATEWAY_ALLOWED_HOSTS', 'allowedHosts', 'csv'], ['DSH_TRADING_TOOL_GATEWAY_ALLOWED_ORIGINS', 'allowedOrigins', 'csv'],
  ['DSH_TRADING_TOOL_GATEWAY_PRESET', 'defaultPreset', 'str'], ['DSH_TRADING_TOOL_GATEWAY_ALLOWED_PRESETS', 'allowedPresets', 'csv'],
  ['DSH_TRADING_TOOL_GATEWAY_EXPOSE_MODE', 'exposeMode', 'lower'], ['DSH_TRADING_TOOL_GATEWAY_ALLOWED_FAMILIES', 'allowedFamilies', 'csv'],
  ['DSH_TRADING_TOOL_GATEWAY_EXTRA_FAMILIES', 'extraFamilies', 'csv'], ['DSH_TRADING_TOOL_GATEWAY_DENIED_FAMILIES', 'deniedFamilies', 'csv'],
  ['DSH_TRADING_TOOL_GATEWAY_ALLOWED_TOOLS', 'allowedTools', 'csv'], ['DSH_TRADING_TOOL_GATEWAY_DENIED_TOOLS', 'deniedTools', 'csv'],
  ['DSH_TRADING_TOOL_GATEWAY_READ_ONLY', 'readOnly', 'bool'], ['DSH_TRADING_TOOL_GATEWAY_DEFAULT_TIMEOUT_MS', 'defaultTimeoutMs', 'int'],
  ['DSH_TRADING_TOOL_GATEWAY_MAX_TIMEOUT_MS', 'maxTimeoutMs', 'int'], ['DSH_TRADING_TOOL_GATEWAY_MAX_BODY_BYTES', 'maxBodyBytes', 'int'],
  ['DSH_TRADING_TOOL_GATEWAY_MCP', 'mcpEnabled', 'bool'], ['DSH_TRADING_TOOL_GATEWAY_MCP_MODE', 'mcpDefaultMode', 'lower'],
]

function envToConfigLayer(env: Record<string, string | undefined>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [envKey, cfgKey, kind] of ENV_SPEC) {
    const raw = env[envKey]?.trim()
    if (!raw) continue
    out[cfgKey] = kind === 'bool' ? parseBoolEnv(raw, envKey)
      : kind === 'int' ? parseIntEnv(raw, envKey)
        : kind === 'csv' ? parseCsvEnv(raw)
          : kind === 'lower' ? raw.toLowerCase()
            : kind === 'desc' ? (DISABLED_DESCRIPTOR_LITERALS.has(raw.toLowerCase()) ? null : raw)
              : raw
  }
  return out
}

function mergeLayers(layers: readonly Record<string, unknown>[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {}
  for (const layer of layers) {
    let hasToken = false, hasTokenFile = false
    for (const [k, v] of Object.entries(layer)) {
      if (v === undefined) continue
      if (k === 'token') hasToken = true
      if (k === 'tokenFile') hasTokenFile = true
      merged[k] = v
    }
    if (hasToken && !hasTokenFile) delete merged.tokenFile
    if (hasTokenFile && !hasToken) delete merged.token
  }
  return merged
}

function resolveDescriptorPath(raw: unknown, dshHome: string): string | null {
  if (raw === undefined) return path.join(dshHome, TOOL_GATEWAY_DESCRIPTOR_FILE)
  if (raw === null || raw === false) return null
  if (typeof raw !== 'string') fail('config "descriptorPath" must be a path string, null, or false')
  const clean = raw.trim()
  return DISABLED_DESCRIPTOR_LITERALS.has(clean.toLowerCase()) ? null : path.resolve(dshHome, expandHomePath(clean))
}

function resolveToken(merged: Record<string, unknown>, dshHome: string): { token?: string; tokenFile?: string } {
  if (merged.token !== undefined) {
    if (typeof merged.token !== 'string' || merged.token.trim() === '') fail('config "token" must be a non-empty string')
    return { token: merged.token.trim() }
  }
  if (merged.tokenFile !== undefined) {
    if (typeof merged.tokenFile !== 'string' || merged.tokenFile.trim() === '') fail('config "tokenFile" must be a non-empty file path')
    const resolvedFile = path.resolve(dshHome, expandHomePath(merged.tokenFile.trim()))
    let content: string
    try { content = readFileSync(resolvedFile, 'utf8').trim() }
    catch (e) { fail(`failed to read tokenFile ${resolvedFile}: ${e instanceof Error ? e.message : String(e)}`) }
    if (content === '') fail(`tokenFile ${resolvedFile} is empty`)
    return { token: content, tokenFile: resolvedFile }
  }
  return {}
}

const optBool = (raw: unknown, label: string, fallback: boolean): boolean => {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') fail(`config "${label}" must be a boolean`)
  return raw
}

const optStr = (raw: unknown, label: string, fallback: string, emptyMsg: string): string => {
  if (raw !== undefined && typeof raw !== 'string') fail(`config "${label}" must be a string`)
  const v = raw === undefined ? fallback : raw.trim()
  if (v === '') fail(`config "${label}" ${emptyMsg}`)
  return v
}

const optInt = (raw: unknown, label: string, fallback: number, min: number, max: number, rangeLabel?: string): number => {
  const n = raw === undefined ? fallback : Number(raw)
  if (!Number.isInteger(n) || n < min || n > max) {
    fail(`config "${label}" must be an integer between ${min} and ${rangeLabel ?? String(max)}`)
  }
  return n
}

export function resolveToolGatewayConfig(options: {
  readonly dshHome: string
  readonly rowConfig?: unknown
  readonly env?: Record<string, string | undefined> | undefined
  readonly overrides?: Partial<ToolGatewayConfigInput> | undefined
}): ResolvedToolGatewayConfig {
  const env = options.env ?? process.env
  const merged = mergeLayers([
    extractRowGatewayLayer(options.rowConfig),
    loadConfigFileLayer(options.dshHome, env),
    envToConfigLayer(env),
    isPlainRecord(options.overrides) ? options.overrides : {},
  ])

  const enabled = optBool(merged.enabled, 'enabled', true)
  const host = optStr(merged.host, 'host', '127.0.0.1', 'must be a non-empty hostname or IP')
  if (merged.port !== undefined && typeof merged.port !== 'number') fail('config "port" must be an integer between 0 and 65535')
  const port = optInt(merged.port, 'port', 0, 0, 65535)

  let publicUrl: string | undefined
  if (merged.publicUrl !== undefined) {
    if (typeof merged.publicUrl !== 'string' || merged.publicUrl.trim() === '') fail('config "publicUrl" must be a non-empty URL string')
    let parsedUrl: URL
    try { parsedUrl = new URL(merged.publicUrl.trim()) } catch { fail(`invalid "publicUrl": ${merged.publicUrl}`) }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') fail('"publicUrl" must use http: or https: protocol')
    publicUrl = parsedUrl.toString().replace(/\/+$/, '')
  }

  const descriptorPath = resolveDescriptorPath(merged.descriptorPath, options.dshHome)
  const tokenResolved = resolveToken(merged, options.dshHome)
  const defaultPreset = optStr(merged.defaultPreset, 'defaultPreset', DEFAULT_GATEWAY_PRESET, 'must be non-empty')

  const allowedHosts = merged.allowedHosts === undefined ? undefined : normalizeStringList(merged.allowedHosts, 'allowedHosts')
  const allowedOrigins = merged.allowedOrigins === undefined ? undefined : normalizeStringList(merged.allowedOrigins, 'allowedOrigins')
  const explicitAllowedPresets = merged.allowedPresets === undefined ? undefined : normalizeStringList(merged.allowedPresets, 'allowedPresets')

  const exposeMode = merged.exposeMode === undefined ? 'allowlist' : String(merged.exposeMode).trim().toLowerCase()
  if (exposeMode !== 'allowlist' && exposeMode !== 'open') fail('config "exposeMode" must be "allowlist" or "open"')
  const allowedPresets = explicitAllowedPresets !== undefined
    ? (explicitAllowedPresets.includes('*') ? undefined : explicitAllowedPresets)
    : (exposeMode === 'open' ? [...new Set([defaultPreset, ...DEFAULT_TRADING_PRESETS])] : undefined)

  const mcpEnabled = optBool(merged.mcpEnabled, 'mcpEnabled', true)
  const mcpDefaultMode = merged.mcpDefaultMode === undefined ? 'index' : String(merged.mcpDefaultMode).trim().toLowerCase()
  if (mcpDefaultMode !== 'index' && mcpDefaultMode !== 'flat') fail('config "mcpDefaultMode" must be "index" or "flat"')
  const readOnly = optBool(merged.readOnly, 'readOnly', false)

  const maxTimeoutMs = optInt(merged.maxTimeoutMs, 'maxTimeoutMs', MAX_CALL_TIMEOUT_MS, MIN_CALL_TIMEOUT_MS, MAX_ALLOWED_TIMEOUT_MS)
  const defaultTimeoutMs = optInt(merged.defaultTimeoutMs, 'defaultTimeoutMs', DEFAULT_CALL_TIMEOUT_MS, MIN_CALL_TIMEOUT_MS, maxTimeoutMs, `maxTimeoutMs (${maxTimeoutMs})`)
  const maxBodyBytes = optInt(merged.maxBodyBytes, 'maxBodyBytes', DEFAULT_MAX_GATEWAY_BODY_BYTES, 1024, 32 * 1024 * 1024)

  const allowedFamilies = merged.allowedFamilies === undefined ? [...DEFAULT_EXPOSED_TOOL_FAMILIES] : normalizeStringList(merged.allowedFamilies, 'allowedFamilies', true)
  const extraFamilies = merged.extraFamilies === undefined ? [] : normalizeStringList(merged.extraFamilies, 'extraFamilies', true)
  const deniedFamilies = merged.deniedFamilies === undefined ? [] : normalizeStringList(merged.deniedFamilies, 'deniedFamilies', true)
  const allowedTools = merged.allowedTools === undefined ? undefined : normalizeStringList(merged.allowedTools, 'allowedTools')
  const deniedTools = merged.deniedTools === undefined ? [] : normalizeStringList(merged.deniedTools, 'deniedTools')

  const familyMeta: Record<string, GatewayFamilyMeta> = { ...DEFAULT_GATEWAY_FAMILIES }
  if (merged.familyMeta !== undefined) {
    if (!isPlainRecord(merged.familyMeta)) fail('config "familyMeta" must be an object map')
    for (const [k, entry] of Object.entries(merged.familyMeta)) {
      const nk = k.trim().toLowerCase()
      if (!nk || !isPlainRecord(entry)) continue
      const existing = familyMeta[nk]
      familyMeta[nk] = {
        label: typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label.trim() : (existing?.label ?? nk),
        whenToUse: typeof entry.whenToUse === 'string' ? entry.whenToUse.trim() : (existing?.whenToUse ?? ''),
      }
    }
  }

  return {
    enabled, host, port,
    ...(publicUrl === undefined ? {} : { publicUrl }),
    ...(tokenResolved.token === undefined ? {} : { token: tokenResolved.token }),
    ...(tokenResolved.tokenFile === undefined ? {} : { tokenFile: tokenResolved.tokenFile }),
    descriptorPath,
    ...(allowedHosts === undefined ? {} : { allowedHosts }),
    ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
    defaultPreset,
    ...(allowedPresets === undefined ? {} : { allowedPresets }),
    defaultTimeoutMs, maxTimeoutMs, maxBodyBytes, mcpEnabled, mcpDefaultMode,
    policy: { exposeMode, allowedFamilies, extraFamilies, deniedFamilies, ...(allowedTools === undefined ? {} : { allowedTools }), deniedTools, readOnly },
    familyMeta,
  }
}
