/**
 * 外部工具调用网关（External Tool Gateway）——把宿主 `ctx.tools` 暴露给任意外部 Agent。
 *
 * @module @dshtrading/bot-api/tool-gateway
 */
import type { Context } from '@deepseek-ai/cordis'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { projectToolSchema, type ToolCallParent, type ToolDefinition, type ToolExecutionToken } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline, type ToolExecutionSource } from '@deepseek-ai/dsh-tools/pipeline'
import { dshHomeDir, writeJsonAtomic } from '@dshtrading/dsh-home'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { chmod } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  DEFAULT_CALL_TIMEOUT_MS, DEFAULT_EXPOSED_TOOL_FAMILIES, DEFAULT_GATEWAY_FAMILIES, DEFAULT_GATEWAY_PRESET,
  DEFAULT_MAX_GATEWAY_BODY_BYTES, LIVE_ACTION_GATE_PATTERN, MIN_CALL_TIMEOUT_MS,
  familyOfToolName, isHostAllowedByConfig, isInternalDeniedTool, isMutatingToolName, isOriginAllowedByConfig,
  isToolAllowedByPolicy, resolveToolGatewayConfig,
  type GatewayFamilyMeta, type GatewayToolSchema, type McpToolMode, type ResolvedToolGatewayConfig,
  type ToolExposurePolicy, type ToolGatewayConfigInput,
} from './tool-gateway-config.ts'
import { buildGatewayOpenApiSpec, handleMcpJsonRpc, type GatewayCallOutcome, type McpGatewayOperations } from './tool-gateway-mcp.ts'

export * from './tool-gateway-config.ts'
export * from './tool-gateway-mcp.ts'

export const EXPOSED_TOOL_FAMILIES: ReadonlySet<string> = new Set(DEFAULT_EXPOSED_TOOL_FAMILIES)

export interface GatewayToolsServiceLike {
  getAll?(scope?: unknown): readonly ToolDefinition[]
  get?(name: string, scope?: unknown): ToolDefinition | undefined
  schemas?(scope?: unknown): readonly GatewayToolSchema[]
}
export interface GatewayPresetScopeLease { readonly key: unknown; [Symbol.asyncDispose](): Promise<void> }
export interface GatewayAgentPresetsLike { acquireScope(id?: string): Promise<GatewayPresetScopeLease> }
export interface GatewayIndexEntry { readonly name: string; readonly brief: string }
export interface GatewayIndexFamily { readonly family: string; readonly label: string; readonly whenToUse: string; readonly count: number; readonly tools: readonly GatewayIndexEntry[] }
export interface GatewayToolIndex { readonly query: string | null; readonly total: number; readonly matched: number; readonly families: readonly GatewayIndexFamily[] }
export interface ToolGatewayDescriptor {
  readonly version: 1; readonly pid: number; readonly host: string; readonly port: number; readonly url: string
  readonly publicUrl?: string | undefined; readonly token: string; readonly preset: string; readonly protocols: readonly string[]
  readonly mcpDefaultMode: McpToolMode; readonly readOnly: boolean; readonly startedAt: string
}
export interface ToolGatewayDependencies {
  readonly ctx: () => Context | undefined
  readonly tools?: (() => GatewayToolsServiceLike | undefined) | undefined
  readonly agentPresets?: (() => GatewayAgentPresetsLike | undefined) | undefined
  readonly token: string; readonly defaultPreset?: string | undefined; readonly startedAt?: string | undefined
  readonly pid?: number | undefined; readonly config?: ResolvedToolGatewayConfig | undefined; readonly advertisedUrl?: string | undefined
}
export interface ToolGatewayStartOptions {
  readonly ctx: () => Context | undefined
  readonly tools?: (() => GatewayToolsServiceLike | undefined) | undefined
  readonly agentPresets?: (() => GatewayAgentPresetsLike | undefined) | undefined
  readonly descriptorPath?: string | null | undefined; readonly token?: string | undefined; readonly defaultPreset?: string | undefined
  readonly host?: string | undefined; readonly port?: number | undefined; readonly dshHome?: string | undefined
  readonly rowConfig?: unknown; readonly env?: Record<string, string | undefined> | undefined
  readonly config?: ResolvedToolGatewayConfig | undefined; readonly overrides?: Partial<ToolGatewayConfigInput> | undefined
}
export interface ToolGatewayHandle {
  readonly url: string; readonly advertisedUrl: string; readonly host: string; readonly port: number; readonly token: string
  readonly descriptorPath: string | null; readonly config: ResolvedToolGatewayConfig; dispose(): Promise<void>
}

const GATEWAY_PARENT: ToolCallParent = { token: Symbol('dsh.trading.tool-gateway') as unknown as ToolExecutionToken, environment: undefined }
const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export const familyOfTool = (toolName: string): string => familyOfToolName(toolName)
export const isExposedToolName = (toolName: string): boolean => !isInternalDeniedTool(toolName) && EXPOSED_TOOL_FAMILIES.has(familyOfTool(toolName).toLowerCase())
export const isLiveActionBlocked = (toolName: string, args: unknown): boolean =>
  LIVE_ACTION_GATE_PATTERN.test(toolName.trim()) && (args as { dryRun?: unknown } | null | undefined)?.dryRun !== true

function listGatewaySchemas(tools: GatewayToolsServiceLike, scope: unknown): readonly GatewayToolSchema[] {
  if (typeof tools.getAll === 'function') {
    try { return tools.getAll(scope).map(def => projectToolSchema(def, false)) }
    catch (error) {
      if ((error as { code?: string } | null | undefined)?.code === 'TOOL_REGISTRY_UNAVAILABLE') {
        throw new GatewayHttpError(503, 'TOOLS_UNAVAILABLE', 'host root tool registry is unavailable')
      }
      throw error
    }
  }
  return typeof tools.schemas === 'function' ? tools.schemas(scope) : []
}

function briefDescription(description: string | undefined, max = 110): string {
  if (!description) return ''
  const flat = description.replace(/\s+/g, ' ').trim()
  const cut = flat.search(/[.。;；]/)
  const first = cut > 0 ? flat.slice(0, cut + 1) : flat
  return first.length > max ? `${first.slice(0, max - 1)}…` : first
}

export function buildGatewayToolIndex(
  schemas: readonly GatewayToolSchema[],
  query?: string,
  family?: string,
  options?: { readonly policy?: ToolExposurePolicy | undefined; readonly familyMeta?: Readonly<Record<string, GatewayFamilyMeta>> | undefined; readonly allowedFamiliesScope?: readonly string[] | undefined },
): GatewayToolIndex {
  const q = query?.trim().toLowerCase() || undefined
  const fam = family?.trim().toLowerCase() || undefined
  const policy = options?.policy
  const familyMeta = options?.familyMeta ?? DEFAULT_GATEWAY_FAMILIES
  const scopeSet = options?.allowedFamiliesScope?.length
    ? new Set(options.allowedFamiliesScope.map(f => f.trim().toLowerCase()).filter(Boolean))
    : undefined
  const exposed = schemas.filter(s =>
    (policy === undefined ? isExposedToolName(s.name) : isToolAllowedByPolicy(s.name, policy))
    && (scopeSet === undefined || scopeSet.has(familyOfTool(s.name).toLowerCase())),
  )

  const grouped = new Map<string, GatewayToolSchema[]>()
  for (const s of exposed) {
    const prefix = familyOfTool(s.name).toLowerCase()
    const bucket = grouped.get(prefix)
    if (bucket) bucket.push(s); else grouped.set(prefix, [s])
  }

  const families: GatewayIndexFamily[] = []
  for (const [key, tools] of [...grouped.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]))) {
    if (fam !== undefined && key !== fam) continue
    const meta = familyMeta[key]
    const familyHit = q === undefined || key.includes(q) || (meta?.label ?? '').toLowerCase().includes(q) || (meta?.whenToUse ?? '').toLowerCase().includes(q)
    const hitTools = tools.filter(t => q === undefined || t.name.toLowerCase().includes(q) || (t.description ?? '').toLowerCase().includes(q))
    if (!familyHit && hitTools.length === 0) continue
    const listed = familyHit ? tools : hitTools
    families.push({
      family: key, label: meta?.label ?? key, whenToUse: meta?.whenToUse ?? '', count: listed.length,
      tools: listed.map(t => ({ name: t.name, brief: briefDescription(t.description) })).sort((a, b) => a.name.localeCompare(b.name)),
    })
  }
  if (q !== undefined) {
    const rank = (item: GatewayIndexFamily) => item.family.includes(q) || (familyMeta[item.family]?.label ?? '').toLowerCase().includes(q) ? 0 : 1
    families.sort((a, b) => rank(a) - rank(b))
  }
  return { query: q ?? null, total: exposed.length, matched: families.reduce((sum, item) => sum + item.count, 0), families }
}

function isAuthorizedBearer(authHeader: string | undefined, expectedToken: string): boolean {
  const supplied = authHeader ? /^Bearer\s+(\S+)$/i.exec(authHeader.trim())?.[1] : undefined
  if (!supplied) return false
  const actualBuf = Buffer.from(supplied, 'utf8'), expectedBuf = Buffer.from(expectedToken, 'utf8')
  return actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf)
}

class GatewayHttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message) }
}

function buildCorsHeaders(originHeader: string | undefined, allowedOrigins: readonly string[] | undefined, extra: Record<string, string> = {}): Record<string, string> {
  if (!originHeader) return extra
  const wildcard = (allowedOrigins ?? []).some(e => e.trim() === '*')
  return { 'access-control-allow-origin': wildcard ? '*' : originHeader, vary: 'Origin', ...extra }
}

function writeResponse(res: ServerResponse, status: number, headers: Record<string, string>, body?: string): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, { 'cache-control': 'no-store', ...headers })
  body === undefined ? res.end() : res.end(body)
}

const sendJson = (res: ServerResponse, status: number, payload: unknown, extraHeaders: Record<string, string> = {}): void =>
  writeResponse(res, status, { 'content-type': 'application/json; charset=utf-8', ...extraHeaders }, JSON.stringify(payload))

async function readJsonBody(req: IncomingMessage, maxBytes: number, jsonRpc = false): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    if ((total += buf.length) > maxBytes) throw new GatewayHttpError(413, 'PAYLOAD_TOO_LARGE', `request body exceeds ${maxBytes} bytes cap`)
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') throw new GatewayHttpError(400, jsonRpc ? 'JSON_RPC_PARSE_ERROR' : 'INVALID_REQUEST', 'request body must be a JSON object')
  try { return JSON.parse(text) }
  catch { throw new GatewayHttpError(400, jsonRpc ? 'JSON_RPC_PARSE_ERROR' : 'INVALID_JSON', 'request body must be valid JSON') }
}

function clampTimeoutMs(raw: unknown, defaultMs: number, maxMs: number): number {
  if (raw === undefined) return defaultMs
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) throw new GatewayHttpError(400, 'INVALID_REQUEST', 'timeoutMs must be a positive finite number')
  return Math.min(maxMs, Math.max(MIN_CALL_TIMEOUT_MS, Math.trunc(raw)))
}

function parseCallPayload(raw: unknown, defaultTimeoutMs: number, maxTimeoutMs: number) {
  if (!isPlainRecord(raw)) throw new GatewayHttpError(400, 'INVALID_REQUEST', 'request body must be a JSON object')
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (name === '') throw new GatewayHttpError(400, 'INVALID_REQUEST', 'name must be a non-empty string')
  if (raw.arguments !== undefined && !isPlainRecord(raw.arguments)) throw new GatewayHttpError(400, 'INVALID_REQUEST', 'arguments must be a plain JSON object')
  let preset: string | undefined
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== 'string' || raw.preset.trim() === '') throw new GatewayHttpError(400, 'INVALID_REQUEST', 'preset must be a non-empty string when provided')
    preset = raw.preset.trim()
  }
  return { name, arguments: (raw.arguments as Record<string, unknown> | undefined) ?? {}, ...(preset === undefined ? {} : { preset }), timeoutMs: clampTimeoutMs(raw.timeoutMs, defaultTimeoutMs, maxTimeoutMs) }
}

function withDisconnectSignal<T>(res: ServerResponse, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const disconnect = new AbortController()
  const hasEvents = typeof res.on === 'function' && typeof res.off === 'function'
  const onClose = (): void => { if (!res.writableEnded) disconnect.abort(new Error('gateway client disconnected')) }
  if (hasEvents) res.on('close', onClose)
  return fn(disconnect.signal).finally(() => { if (hasEvents) res.off('close', onClose) })
}

function defaultGatewayConfig(deps: ToolGatewayDependencies): ResolvedToolGatewayConfig {
  return deps.config ?? {
    enabled: true, host: '127.0.0.1', port: 0, descriptorPath: null,
    defaultPreset: deps.defaultPreset ?? DEFAULT_GATEWAY_PRESET, defaultTimeoutMs: DEFAULT_CALL_TIMEOUT_MS,
    maxTimeoutMs: 300_000, maxBodyBytes: DEFAULT_MAX_GATEWAY_BODY_BYTES, mcpEnabled: true, mcpDefaultMode: 'index',
    policy: { exposeMode: 'allowlist', allowedFamilies: [...DEFAULT_EXPOSED_TOOL_FAMILIES], extraFamilies: [], deniedFamilies: [], deniedTools: [], readOnly: false },
    familyMeta: DEFAULT_GATEWAY_FAMILIES,
  }
}

function clientConnectHost(host: string): string {
  const t = host.trim()
  if (t === '0.0.0.0') return '127.0.0.1'
  if (t === '::' || t === '[::]') return '[::1]'
  return t.includes(':') && !t.startsWith('[') ? `[${t}]` : t
}

const protocolsForConfig = (c: Pick<ResolvedToolGatewayConfig, 'mcpEnabled'>): readonly string[] =>
  c.mcpEnabled ? ['http-json', 'openapi-3.1', 'mcp-streamable-http'] : ['http-json', 'openapi-3.1']

function isFamilyAllowedForListing(family: string, policy: ToolExposurePolicy): boolean {
  const lower = family.trim().toLowerCase()
  const has = (list: readonly string[]) => list.some(e => e.toLowerCase() === lower)
  if (has(policy.deniedFamilies)) return false
  return policy.exposeMode === 'open' || has(policy.allowedFamilies) || has(policy.extraFamilies)
}

export function createToolGatewayHandler(deps: ToolGatewayDependencies) {
  const config = defaultGatewayConfig(deps)
  const defaultPreset = deps.defaultPreset ?? config.defaultPreset
  const startedAt = deps.startedAt ?? new Date().toISOString()
  const pid = deps.pid ?? process.pid
  let callCounter = 0

  const ensurePresetAllowed = (preset: string): void => {
    if (config.allowedPresets !== undefined && !config.allowedPresets.includes(preset)) {
      throw new GatewayHttpError(403, 'PRESET_NOT_ALLOWED', `preset "${preset}" is not in allowedPresets`)
    }
  }

  const ensureToolAllowedForCall = (toolName: string, args: unknown): void => {
    if (!isToolAllowedByPolicy(toolName, { ...config.policy, readOnly: false })) {
      throw new GatewayHttpError(403, 'TOOL_NOT_EXPOSED', `tool "${toolName}" is not exposed by the external gateway`)
    }
    if (isLiveActionBlocked(toolName, args)) {
      throw new GatewayHttpError(403, 'TRADING_APPROVAL_REQUIRED', `live trading action "${toolName}" is blocked on the external gateway unless dryRun=true; live orders must be approved inside the interactive terminal`)
    }
    if (config.policy.readOnly && isMutatingToolName(toolName)) {
      throw new GatewayHttpError(403, 'TOOL_READ_ONLY_BLOCKED', `mutating tool "${toolName}" is blocked when gateway readOnly=true`)
    }
  }

  const resolveTools = (): GatewayToolsServiceLike | undefined =>
    deps.tools !== undefined
      ? deps.tools()
      : (deps.ctx() as unknown as { get?: (key: string, strict?: boolean) => unknown } | undefined)?.get?.('tools', false) as GatewayToolsServiceLike | undefined

  const withPresetScope = async <T>(presetId: string, fn: (tools: GatewayToolsServiceLike, scope: unknown, pipelineCtx: Context | undefined) => Promise<T>): Promise<T> => {
    ensurePresetAllowed(presetId)
    const pipelineCtx = deps.ctx(), tools = resolveTools()
    if (tools === undefined) throw new GatewayHttpError(503, 'TOOLS_UNAVAILABLE', 'host tools service is not mounted')
    const presets = deps.agentPresets?.()
    if (presets === undefined) return fn(tools, undefined, pipelineCtx)
    let lease: GatewayPresetScopeLease
    try { lease = await presets.acquireScope(presetId) }
    catch (error) { throw new GatewayHttpError(404, 'PRESET_UNAVAILABLE', error instanceof Error ? error.message : String(error)) }
    try { return await fn(tools, lease.key, pipelineCtx) } finally { await lease[Symbol.asyncDispose]() }
  }

  const getSchemaPayload = async (preset: string, name?: string, family?: string, all = false) => {
    if (name) {
      if (!isToolAllowedByPolicy(name, config.policy)) throw new GatewayHttpError(403, 'TOOL_NOT_EXPOSED', `tool "${name}" is not exposed by the external gateway`)
      const tool = await withPresetScope(preset, async (tools, scope) => listGatewaySchemas(tools, scope).find(s => s.name === name))
      if (tool === undefined) throw new GatewayHttpError(404, 'TOOL_NOT_FOUND', `tool "${name}" is not registered in preset "${preset}"`)
      return { ok: true, preset, tool }
    }
    if (family) {
      const norm = family.trim().toLowerCase()
      if (!isFamilyAllowedForListing(norm, config.policy)) throw new GatewayHttpError(403, 'TOOL_NOT_EXPOSED', `tool family "${family}" is not exposed by the external gateway`)
      const tools = await withPresetScope(preset, async (svc, scope) =>
        listGatewaySchemas(svc, scope).filter(s => familyOfTool(s.name).toLowerCase() === norm && isToolAllowedByPolicy(s.name, config.policy)).sort((a, b) => a.name.localeCompare(b.name)),
      )
      return { ok: true, preset, family: norm, tools }
    }
    if (all) {
      const tools = await withPresetScope(preset, async (svc, scope) =>
        listGatewaySchemas(svc, scope).filter(s => isToolAllowedByPolicy(s.name, config.policy)).sort((a, b) => a.name.localeCompare(b.name)),
      )
      return { ok: true, preset, tools }
    }
    throw new GatewayHttpError(400, 'INVALID_REQUEST', 'name, family, or all=1 query parameter is required')
  }

  const executeGatewayCall = async (options: { readonly name: string; readonly arguments: Record<string, unknown>; readonly preset: string; readonly timeoutMs: number; readonly signal?: AbortSignal | undefined }): Promise<GatewayCallOutcome> => {
    ensurePresetAllowed(options.preset)
    ensureToolAllowedForCall(options.name, options.arguments)
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs)
    const signal = options.signal === undefined ? timeoutSignal : AbortSignal.any([options.signal, timeoutSignal])
    const { callId, result } = await withPresetScope(options.preset, async (tools, scope, pipelineCtx) => {
      if (!listGatewaySchemas(tools, scope).some(s => s.name === options.name)) {
        throw new GatewayHttpError(404, 'TOOL_NOT_FOUND', `tool "${options.name}" is not registered in preset "${options.preset}"`)
      }
      if (pipelineCtx === undefined) throw new GatewayHttpError(503, 'TOOLS_UNAVAILABLE', 'host pipeline context is unavailable')
      const callId = `gw-${++callCounter}`
      const source: ToolExecutionSource = { get: (n, s) => typeof tools.get === 'function' ? tools.get(n, s) : undefined }
      const pipeline = new ToolExecutionPipeline(pipelineCtx, source)
      const prepared = await pipeline.prepare({ callId: callId as ToolCallId, name: options.name, arguments: options.arguments, ...(scope === undefined ? {} : { agent: scope as never }), parent: GATEWAY_PARENT, signal })
      const dispatched = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared
      return { callId, result: await pipeline.complete(prepared.exec, dispatched) }
    })
    const text = result.content.filter((b): b is { type: 'text'; text: string } => b.type === 'text' && typeof b.text === 'string').map(b => b.text).join('\n')
    if (result.isError) {
      return { ok: false, tool: options.name, callId, isError: true, code: result.error.info?.code ?? 'TOOL_EXECUTION_ERROR', message: result.error.message || text || 'tool execution failed', text, content: result.content }
    }
    return { ok: true, tool: options.name, callId, ...(result.value !== undefined ? { value: result.value } : {}), text, content: result.content }
  }

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin : undefined
    let corsHeaders: Record<string, string> = {}
    const reqMethod = (actual: string, expected: string, path: string): void => {
      if (actual !== expected) throw new GatewayHttpError(405, 'METHOD_NOT_ALLOWED', `${expected} required for ${path}`)
    }
    try {
      if (!isHostAllowedByConfig(req.headers.host, config)) throw new GatewayHttpError(403, 'FORBIDDEN_HOST', 'non-allowed Host header is rejected')
      if (!isOriginAllowedByConfig(originHeader, config)) throw new GatewayHttpError(403, 'FORBIDDEN_ORIGIN', 'non-allowed Origin header is rejected')
      corsHeaders = buildCorsHeaders(originHeader, config.allowedOrigins)
      const method = req.method ?? 'GET'
      if (method === 'OPTIONS') {
        writeResponse(res, 204, buildCorsHeaders(originHeader, config.allowedOrigins, {
          'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
          'access-control-allow-headers': 'authorization, content-type, accept, mcp-session-id, mcp-protocol-version',
          'access-control-max-age': '600',
        }))
        return
      }
      if (!isAuthorizedBearer(req.headers.authorization, deps.token)) throw new GatewayHttpError(401, 'UNAUTHORIZED', 'missing or invalid bearer token')

      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const { pathname, searchParams } = url
      const queryPreset = () => searchParams.get('preset')?.trim() || defaultPreset

      if (pathname === '/health') {
        reqMethod(method, 'GET', pathname)
        const toolCount = await withPresetScope(defaultPreset, async (tools, scope) => listGatewaySchemas(tools, scope).filter(s => isToolAllowedByPolicy(s.name, config.policy)).length)
        sendJson(res, 200, { ok: true, pid, preset: defaultPreset, toolCount, startedAt, protocols: protocolsForConfig(config), mcpDefaultMode: config.mcpDefaultMode, exposeMode: config.policy.exposeMode, readOnly: config.policy.readOnly, ...(config.publicUrl === undefined ? {} : { publicUrl: config.publicUrl }) }, corsHeaders)
        return
      }
      if (pathname === '/openapi.json') {
        reqMethod(method, 'GET', pathname)
        const serverUrl = deps.advertisedUrl ?? config.publicUrl ?? (req.headers.host ? `http://${req.headers.host}` : 'http://127.0.0.1')
        sendJson(res, 200, buildGatewayOpenApiSpec({ serverUrl, defaultPreset, mcpEnabled: config.mcpEnabled, mcpDefaultMode: config.mcpDefaultMode }), corsHeaders)
        return
      }
      if (pathname === '/index') {
        reqMethod(method, 'GET', pathname)
        const preset = queryPreset()
        const index = await withPresetScope(preset, async (tools, scope) =>
          buildGatewayToolIndex(listGatewaySchemas(tools, scope), searchParams.get('query') ?? undefined, searchParams.get('family') ?? undefined, { policy: config.policy, familyMeta: config.familyMeta }),
        )
        sendJson(res, 200, { ok: true, preset, ...index }, corsHeaders)
        return
      }
      if (pathname === '/schema') {
        reqMethod(method, 'GET', pathname)
        const allRaw = searchParams.get('all')?.trim().toLowerCase()
        const payload = await getSchemaPayload(queryPreset(), searchParams.get('name')?.trim(), searchParams.get('family')?.trim(), allRaw === '1' || allRaw === 'true')
        sendJson(res, 200, payload, corsHeaders)
        return
      }
      if (pathname === '/call') {
        reqMethod(method, 'POST', pathname)
        const parsed = parseCallPayload(await readJsonBody(req, config.maxBodyBytes), config.defaultTimeoutMs, config.maxTimeoutMs)
        const outcome = await withDisconnectSignal(res, signal => executeGatewayCall({ name: parsed.name, arguments: parsed.arguments, preset: parsed.preset ?? defaultPreset, timeoutMs: parsed.timeoutMs, signal }))
        sendJson(res, 200, outcome, corsHeaders)
        return
      }
      if (pathname === '/mcp') {
        if (!config.mcpEnabled) throw new GatewayHttpError(404, 'NOT_FOUND', 'MCP endpoint is disabled on this gateway')
        if (method === 'GET') { sendJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: 'POST required for /mcp' }, { ...corsHeaders, allow: 'POST, DELETE, OPTIONS' }); return }
        if (method === 'DELETE') { writeResponse(res, 204, corsHeaders); return }
        reqMethod(method, 'POST', pathname)
        const modeParam = searchParams.get('mode')?.trim().toLowerCase()
        if (modeParam && modeParam !== 'index' && modeParam !== 'flat') throw new GatewayHttpError(400, 'INVALID_REQUEST', 'mode query parameter must be "index" or "flat"')
        const mode: McpToolMode = (modeParam || config.mcpDefaultMode) as McpToolMode
        const preset = queryPreset()
        ensurePresetAllowed(preset)
        const familyParam = searchParams.get('family')?.trim()
        const families = familyParam ? familyParam.split(',').map(f => f.trim().toLowerCase()).filter(Boolean) : undefined
        let rawBody: unknown
        try { rawBody = await readJsonBody(req, config.maxBodyBytes, true) }
        catch (error) {
          if (error instanceof GatewayHttpError && error.code === 'JSON_RPC_PARSE_ERROR') {
            sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: error.message } }, corsHeaders)
            return
          }
          throw error
        }
        const rpcRes = await withDisconnectSignal(res, signal => {
          const ops: McpGatewayOperations = {
            getIndex: async (targetPreset, query, family, allowedFamilies) => ({
              ok: true, preset: targetPreset,
              ...await withPresetScope(targetPreset, async (tools, scope) => buildGatewayToolIndex(listGatewaySchemas(tools, scope), query, family, { policy: config.policy, familyMeta: config.familyMeta, allowedFamiliesScope: allowedFamilies })),
            }),
            getSchema: (targetPreset, name, family) => getSchemaPayload(targetPreset, name, family, false),
            listSchemas: (targetPreset, filterFamilies) => withPresetScope(targetPreset, async (tools, scope) => {
              const familySet = filterFamilies?.length ? new Set(filterFamilies) : undefined
              return listGatewaySchemas(tools, scope).filter(s => isToolAllowedByPolicy(s.name, config.policy) && (familySet === undefined || familySet.has(familyOfTool(s.name).toLowerCase())))
            }),
            callTool: callReq => executeGatewayCall({ name: callReq.name, arguments: callReq.arguments, preset: callReq.preset, timeoutMs: clampTimeoutMs(callReq.timeoutMs, config.defaultTimeoutMs, config.maxTimeoutMs), signal }),
          }
          return handleMcpJsonRpc(rawBody, ops, { mode, preset, families })
        })
        if (rpcRes.status === 202) writeResponse(res, 202, corsHeaders)
        else sendJson(res, rpcRes.status, rpcRes.payload, corsHeaders)
        return
      }
      throw new GatewayHttpError(404, 'NOT_FOUND', `no such gateway endpoint: ${pathname}`)
    } catch (error) {
      if (error instanceof GatewayHttpError) sendJson(res, error.status, { ok: false, code: error.code, message: error.message }, corsHeaders)
      else sendJson(res, 500, { ok: false, code: 'INTERNAL_ERROR', message: error instanceof Error ? error.message : String(error) }, corsHeaders)
    }
  }
}

export async function startToolGatewayServer(options: ToolGatewayStartOptions): Promise<ToolGatewayHandle> {
  const explicitOverrides: Record<string, unknown> = { ...(options.overrides ?? {}) }
  for (const k of ['host', 'port', 'token', 'defaultPreset', 'descriptorPath'] as const) {
    if (options[k] !== undefined) explicitOverrides[k] = options[k]
  }
  const resolvedConfig = options.config ?? resolveToolGatewayConfig({
    dshHome: options.dshHome ?? dshHomeDir(), rowConfig: options.rowConfig, env: options.env,
    overrides: explicitOverrides as Partial<ToolGatewayConfigInput>,
  })
  const token = resolvedConfig.token ?? randomBytes(32).toString('hex')
  const startedAt = new Date().toISOString()
  const server = createServer()

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => { server.off('listening', onListening); reject(err) }
    const onListening = (): void => { server.off('error', onError); resolve() }
    server.once('error', onError).once('listening', onListening).listen(resolvedConfig.port, resolvedConfig.host)
  })

  const addr = server.address() as AddressInfo | null
  if (addr === null || typeof addr === 'string') { server.close(); throw new Error('tool gateway failed to resolve bound port') }
  const port = addr.port
  const boundUrl = `http://${clientConnectHost(resolvedConfig.host)}:${port}`
  const advertisedUrl = resolvedConfig.publicUrl ?? boundUrl

  const handler = createToolGatewayHandler({
    ctx: options.ctx, tools: options.tools, agentPresets: options.agentPresets, token,
    defaultPreset: resolvedConfig.defaultPreset, startedAt, pid: process.pid, config: resolvedConfig,
    ...(resolvedConfig.publicUrl === undefined ? {} : { advertisedUrl: resolvedConfig.publicUrl }),
  })
  server.on('request', (req, res) => { void handler(req, res) })

  const closeServer = async (): Promise<void> => {
    server.closeAllConnections?.()
    await new Promise<void>(resolve => { server.close(() => resolve()) })
  }
  const descriptorPath = resolvedConfig.descriptorPath
  if (descriptorPath !== null) {
    const descriptor: ToolGatewayDescriptor = {
      version: 1, pid: process.pid, host: resolvedConfig.host, port, url: boundUrl,
      ...(resolvedConfig.publicUrl === undefined ? {} : { publicUrl: resolvedConfig.publicUrl }),
      token, preset: resolvedConfig.defaultPreset, protocols: protocolsForConfig(resolvedConfig),
      mcpDefaultMode: resolvedConfig.mcpDefaultMode, readOnly: resolvedConfig.policy.readOnly, startedAt,
    }
    try {
      await writeJsonAtomic(descriptorPath, descriptor, '[dsh-trading/tool-gateway] failed to write descriptor to', { mode: 0o600 })
      await chmod(descriptorPath, 0o600)
    } catch (error) { await closeServer(); throw error }
  }

  let disposed = false
  return {
    url: boundUrl, advertisedUrl, host: resolvedConfig.host, port, token, descriptorPath, config: resolvedConfig,
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      await closeServer()
      if (descriptorPath === null) return
      try { if ((JSON.parse(readFileSync(descriptorPath, 'utf8')) as { pid?: unknown })?.pid === process.pid) rmSync(descriptorPath, { force: true }) }
      catch { /* already removed or overwritten by another host */ }
    },
  }
}
