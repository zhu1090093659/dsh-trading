/**
 * 外部工具调用网关的 Streamable HTTP MCP 与 OpenAPI 3.1 协议适配层。
 *
 * @module @dshtrading/bot-api/tool-gateway-mcp
 */
import type { GatewayToolSchema, McpToolMode } from './tool-gateway-config.ts'
import { familyOfToolName } from './tool-gateway-config.ts'

export const SUPPORTED_MCP_PROTOCOL_VERSIONS = ['2025-03-26', '2024-11-05'] as const

export interface GatewayCallOutcome {
  readonly ok: boolean; readonly tool: string; readonly callId?: string | undefined
  readonly value?: unknown; readonly text?: string | undefined
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }> | undefined
  readonly isError?: boolean | undefined; readonly code?: string | undefined; readonly message?: string | undefined
}

export interface McpGatewayOperations {
  getIndex(preset: string, query?: string, family?: string, allowedFamilies?: readonly string[]): Promise<unknown>
  getSchema(preset: string, name?: string, family?: string): Promise<unknown>
  listSchemas(preset: string, families?: readonly string[]): Promise<readonly GatewayToolSchema[]>
  callTool(options: { readonly name: string; readonly arguments: Record<string, unknown>; readonly preset: string; readonly timeoutMs?: number | undefined }): Promise<GatewayCallOutcome>
}

export interface McpHttpResult { readonly status: 200 | 202 | 400; readonly payload?: unknown }

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const nonEmpty = (v: unknown): string | undefined => typeof v === 'string' && v.trim() ? v.trim() : undefined

function errorCodeMessage(error: unknown): { readonly code: string; readonly message: string } {
  if (isPlainRecord(error)) {
    return {
      code: typeof error.code === 'string' && error.code ? error.code : 'GATEWAY_ERROR',
      message: typeof error.message === 'string' && error.message ? error.message : 'gateway operation failed',
    }
  }
  return { code: 'GATEWAY_ERROR', message: error instanceof Error ? error.message : String(error) }
}

function mcpTextResult(payload: unknown, isError = false): { readonly content: ReadonlyArray<{ readonly type: 'text'; readonly text: string }>; readonly isError?: boolean | undefined } {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
  return isError ? { content: [{ type: 'text', text }], isError: true } : { content: [{ type: 'text', text }] }
}

export function normalizeMcpInputSchema(parameters: unknown): Record<string, unknown> {
  if (!isPlainRecord(parameters)) return { type: 'object', properties: {} }
  if (parameters.type === 'object') return isPlainRecord(parameters.properties) ? parameters : { ...parameters, properties: {} }
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [key, def] of Object.entries(parameters)) {
    if (isPlainRecord(def)) {
      const { required: isReq, ...rest } = def
      properties[key] = rest
      if (isReq === true) required.push(key)
    } else properties[key] = def
  }
  return { type: 'object', properties, ...(required.length > 0 ? { required } : {}) }
}

const INDEX_META_TOOLS = [
  {
    name: 'dsh_trading_index',
    description: 'Discover available dsh-trading tools grouped by family. Call this first when you need market quotes, klines, fundamentals, news/flash, holdings, watchlists, indicators, strategy backtests, screeners, knowledge cards, or dry-run orders.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Optional keyword filter across family labels, usage notes, and tool names.' },
        family: { type: 'string', description: 'Optional exact family prefix such as cn, us, hk, crypto, holdings, strategy.' },
        preset: { type: 'string', description: 'Optional target preset scope (defaults to gateway default preset).' },
      },
    },
  },
  {
    name: 'dsh_trading_schema',
    description: 'Inspect the parameter JSON schema of a specific dsh-trading tool or all tools in a family.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exact tool name, e.g. cn_get_ticker or holdings_list.' },
        family: { type: 'string', description: 'Inspect all tools in one family instead of a single tool.' },
        preset: { type: 'string', description: 'Optional target preset scope.' },
      },
    },
  },
  {
    name: 'dsh_trading_call',
    description: 'Invoke any allowed dsh-trading tool deterministically via the live host. Live order/leverage actions without dryRun=true are always blocked (TRADING_APPROVAL_REQUIRED).',
    inputSchema: {
      type: 'object',
      required: ['name'],
      properties: {
        name: { type: 'string', description: 'Exact registered tool name from dsh_trading_index.' },
        arguments: { type: 'object', description: 'Arguments object matching dsh_trading_schema.' },
        preset: { type: 'string', description: 'Optional target preset scope.' },
        timeoutMs: { type: 'integer', description: 'Optional call timeout in milliseconds.' },
      },
    },
  },
] as const

const INDEX_META_TOOL_NAMES: ReadonlySet<string> = new Set(INDEX_META_TOOLS.map(t => t.name))

export async function handleMcpJsonRpc(
  rawPayload: unknown,
  ops: McpGatewayOperations,
  requestOptions: { readonly mode: McpToolMode; readonly preset: string; readonly families?: readonly string[] | undefined },
): Promise<McpHttpResult> {
  if (!isPlainRecord(rawPayload) || rawPayload.jsonrpc !== '2.0' || typeof rawPayload.method !== 'string') {
    return {
      status: 400,
      payload: { jsonrpc: '2.0', id: isPlainRecord(rawPayload) && 'id' in rawPayload ? (rawPayload.id ?? null) : null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } },
    }
  }
  if (!('id' in rawPayload) || rawPayload.id === undefined) return { status: 202 }
  const id = (rawPayload.id as string | number | null | undefined) ?? null
  const { method, params } = rawPayload
  const rpcOk = (result: unknown): McpHttpResult => ({ status: 200, payload: { jsonrpc: '2.0', id, result } })
  const rpcErr = (code: number, message: string): McpHttpResult => ({ status: 200, payload: { jsonrpc: '2.0', id, error: { code, message } } })
  const toolErr = (code: string, message: string, extra: Record<string, unknown> = {}): McpHttpResult =>
    rpcOk(mcpTextResult({ ok: false, ...extra, code, message }, true))

  if (method === 'initialize') {
    const requested = isPlainRecord(params) ? nonEmpty(params.protocolVersion) : undefined
    const protocolVersion = requested && (SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requested) ? requested : SUPPORTED_MCP_PROTOCOL_VERSIONS[0]
    return rpcOk({
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'dsh-trading-tool-gateway', version: '1.0.0' },
      instructions: 'Connected to the live dsh-trading host gateway. In index mode, call dsh_trading_index -> dsh_trading_schema -> dsh_trading_call. Live order actions require dryRun=true.',
    })
  }
  if (method === 'ping') return rpcOk({})

  if (method === 'tools/list') {
    if (requestOptions.mode === 'index') return rpcOk({ tools: INDEX_META_TOOLS })
    try {
      const schemas = await ops.listSchemas(requestOptions.preset, requestOptions.families)
      return rpcOk({
        tools: [...schemas].sort((a, b) => a.name.localeCompare(b.name)).map(s => ({
          name: s.name, description: s.description ?? '', inputSchema: normalizeMcpInputSchema(s.parameters),
        })),
      })
    } catch (error) {
      const { code, message } = errorCodeMessage(error)
      return rpcErr(-32603, `${code}: ${message}`)
    }
  }

  if (method === 'tools/call') {
    if (!isPlainRecord(params) || !nonEmpty(params.name)) return rpcErr(-32602, 'tools/call params.name must be a non-empty string')
    if (params.arguments !== undefined && !isPlainRecord(params.arguments)) return rpcErr(-32602, 'tools/call params.arguments must be a plain object')
    const callName = (params.name as string).trim()
    const callArgs = isPlainRecord(params.arguments) ? params.arguments : {}
    const familyScope = requestOptions.families && requestOptions.families.length > 0
      ? new Set(requestOptions.families.map(f => f.trim().toLowerCase()).filter(Boolean))
      : undefined
    const scopeHas = (fam: string): boolean => familyScope === undefined || familyScope.size === 0 || familyScope.has(fam.toLowerCase())

    try {
      if (requestOptions.mode === 'flat' && INDEX_META_TOOL_NAMES.has(callName)) {
        return toolErr('TOOL_OUT_OF_SCOPE', `meta tool "${callName}" is unavailable in flat MCP mode`)
      }
      if (callName === 'dsh_trading_index') {
        const preset = nonEmpty(callArgs.preset) ?? requestOptions.preset
        const query = typeof callArgs.query === 'string' ? callArgs.query : undefined
        const family = nonEmpty(callArgs.family)
        if (family !== undefined && !scopeHas(family)) return toolErr('TOOL_OUT_OF_SCOPE', `tool family "${family}" is outside this MCP endpoint's family filter`)
        return rpcOk(mcpTextResult(await ops.getIndex(preset, query, family, familyScope ? [...familyScope] : undefined)))
      }
      if (callName === 'dsh_trading_schema') {
        const preset = nonEmpty(callArgs.preset) ?? requestOptions.preset
        const name = nonEmpty(callArgs.name), family = nonEmpty(callArgs.family)
        if (!name && !family) return toolErr('INVALID_REQUEST', 'name or family is required')
        if (name && family) return toolErr('INVALID_REQUEST', 'specify either name or family, not both')
        const targetFam = name ? familyOfToolName(name) : family!
        if (!scopeHas(targetFam)) return toolErr('TOOL_OUT_OF_SCOPE', `schema request for "${name ?? family}" is outside this MCP endpoint's family filter`)
        return rpcOk(mcpTextResult(await ops.getSchema(preset, name, family)))
      }

      let targetName = callName, targetArgs = callArgs, targetPreset = requestOptions.preset, targetTimeoutMs: number | undefined
      if (callName === 'dsh_trading_call') {
        const innerName = nonEmpty(callArgs.name)
        if (!innerName) return toolErr('INVALID_REQUEST', 'dsh_trading_call requires string "name"')
        if (callArgs.arguments !== undefined && !isPlainRecord(callArgs.arguments)) return toolErr('INVALID_REQUEST', 'dsh_trading_call "arguments" must be an object')
        targetName = innerName
        targetArgs = isPlainRecord(callArgs.arguments) ? callArgs.arguments : {}
        targetPreset = nonEmpty(callArgs.preset) ?? targetPreset
        if (typeof callArgs.timeoutMs === 'number' && Number.isFinite(callArgs.timeoutMs)) targetTimeoutMs = callArgs.timeoutMs
      }
      if (!scopeHas(familyOfToolName(targetName))) {
        return toolErr('TOOL_OUT_OF_SCOPE', `tool "${targetName}" is outside this MCP endpoint's family filter`)
      }

      const outcome = await ops.callTool({ name: targetName, arguments: targetArgs, preset: targetPreset, ...(targetTimeoutMs === undefined ? {} : { timeoutMs: targetTimeoutMs }) })
      if (!outcome.ok) return toolErr(outcome.code ?? 'TOOL_EXECUTION_ERROR', outcome.message ?? outcome.text ?? 'tool execution failed', { tool: outcome.tool })
      if (outcome.content !== undefined && outcome.content.length > 0) return rpcOk({ content: outcome.content })
      return rpcOk(mcpTextResult(outcome.value ?? outcome.text ?? { ok: true }))
    } catch (error) {
      const { code, message } = errorCodeMessage(error)
      return toolErr(code, message)
    }
  }
  return rpcErr(-32601, `Method not found: ${method}`)
}

export function buildGatewayOpenApiSpec(options: {
  readonly serverUrl: string; readonly defaultPreset: string; readonly mcpEnabled: boolean; readonly mcpDefaultMode: McpToolMode
}): Record<string, unknown> {
  const qp = (name: string, schema: Record<string, unknown>, description?: string) => ({ name, in: 'query', schema, ...(description ? { description } : {}) })
  const presetParam = qp('preset', { type: 'string', default: options.defaultPreset })
  const jsonBody = (required: string[], properties: Record<string, unknown>) => ({
    required: true, content: { 'application/json': { schema: { type: 'object', required, properties } } },
  })
  const paths: Record<string, unknown> = {
    '/health': { get: { operationId: 'getHealth', summary: 'Gateway health, supported protocols, active preset, and exposed tool count', responses: { '200': { description: 'Healthy gateway status' } } } },
    '/index': { get: { operationId: 'listToolIndex', summary: 'List exposed trading tool families and compact tool descriptions', parameters: [qp('query', { type: 'string' }, 'Keyword filter'), qp('family', { type: 'string' }, 'Exact tool family filter'), presetParam], responses: { '200': { description: 'Grouped tool index' } } } },
    '/schema': { get: { operationId: 'getToolSchema', summary: 'Inspect parameter JSON schemas for one tool, a family, or all exposed tools', parameters: [qp('name', { type: 'string' }), qp('family', { type: 'string' }), qp('all', { type: 'string', enum: ['1', 'true'] }), presetParam], responses: { '200': { description: 'Tool schema definition(s)' } } } },
    '/call': {
      post: {
        operationId: 'callTool',
        summary: 'Invoke a trading or research tool deterministically on the live host',
        requestBody: jsonBody(['name'], { name: { type: 'string', description: 'Exact tool name, e.g. cn_get_ticker' }, arguments: { type: 'object', additionalProperties: true, default: {} }, preset: { type: 'string', default: options.defaultPreset }, timeoutMs: { type: 'integer', minimum: 1000 } }),
        responses: { '200': { description: 'Tool invocation result (ok=true or ok=false tool error)' }, '403': { description: 'Blocked by tool policy or live-trading approval invariant (TRADING_APPROVAL_REQUIRED)' } },
      },
    },
    '/openapi.json': { get: { operationId: 'getOpenApiSpec', summary: 'OpenAPI 3.1.0 specification for this gateway', responses: { '200': { description: 'OpenAPI specification document' } } } },
  }
  if (options.mcpEnabled) {
    paths['/mcp'] = {
      post: {
        operationId: 'handleMcpRequest',
        summary: `Streamable HTTP MCP JSON-RPC 2.0 endpoint (default mode: ${options.mcpDefaultMode})`,
        parameters: [qp('mode', { type: 'string', enum: ['index', 'flat'], default: options.mcpDefaultMode }), qp('family', { type: 'string' }, 'Comma-separated families to project in flat mode'), presetParam],
        requestBody: jsonBody(['jsonrpc', 'method'], { jsonrpc: { type: 'string', enum: ['2.0'] }, id: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'null' }] }, method: { type: 'string' }, params: { type: 'object', additionalProperties: true } }),
        responses: { '200': { description: 'JSON-RPC 2.0 response' }, '202': { description: 'JSON-RPC 2.0 notification accepted' } },
      },
    }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'dsh-trading External Tool Gateway', version: '1.0.0',
      description: 'Authenticated HTTP, OpenAPI, and Streamable HTTP MCP gateway exposing live dsh-trading tools. Live order and leverage mutations without dryRun=true are always blocked (TRADING_APPROVAL_REQUIRED).',
    },
    servers: [{ url: options.serverUrl }],
    security: [{ bearerAuth: [] }],
    paths,
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
  }
}
