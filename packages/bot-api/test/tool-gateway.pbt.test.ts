/**
 * Property-Based Tests for @dshtrading/bot-api External Tool Gateway (A-BATCH-02-BOT-API-TASKS).
 *
 * Covers historical bugs:
 * - BUG-349: External gateway security hardening — Host/Origin loopback checks, wildcard bind protection,
 *            live-action blocking, internal tool denylist, readOnly policy, and MCP JSON-RPC protocol/scope enforcement.
 */
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '@dshtrading/test-support/pbt'
import {
  DEFAULT_EXPOSED_TOOL_FAMILIES,
  extractHostnameFromHostHeader,
  handleMcpJsonRpc,
  isHostAllowedByConfig,
  isInternalDeniedTool,
  isLiveActionBlocked,
  isOriginAllowedByConfig,
  isToolAllowedByPolicy,
  normalizeMcpInputSchema,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  type McpGatewayOperations,
  type ToolExposurePolicy,
} from '../src/tool-gateway.ts'

describe('bot-api external tool gateway security invariants (BUG-349)', () => {
  it('operator verifies loopback Host/Origin checks reject DNS-rebinding and non-loopback hosts even on wildcard bind (BUG-349)', () => {
    // Given arbitrary loopback hosts, DNS-rebinding hosts, wildcard bind configs, and cross-origin URLs
    const hostCaseArb = gen.record({
      bindHost: gen.constantFrom('127.0.0.1', 'localhost', '0.0.0.0', '::', '[::]'),
      port: gen.int(1024, 65_535),
      attackerDomain: gen.map(
        gen.string({ minLength: 2, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' }),
        (s) => `${s}.attacker.invalid`,
      ),
      loopbackHost: gen.constantFrom('127.0.0.1', 'localhost', '[::1]'),
    })

    // When evaluating isHostAllowedByConfig and isOriginAllowedByConfig with empty allowlists
    // Then every loopback Host/Origin succeeds, every non-loopback or rebinding Host/Origin fails, and wildcard bind never opens arbitrary hosts
    assertProperty(hostCaseArb, ({ bindHost, port, attackerDomain, loopbackHost }) => {
      const cfg = { host: bindHost, publicUrl: undefined, allowedHosts: undefined, allowedOrigins: undefined }

      // Loopback Host & Origin always allowed
      expect(isHostAllowedByConfig(`${loopbackHost}:${port}`, cfg)).toBe(true)
      expect(isHostAllowedByConfig(loopbackHost, cfg)).toBe(true)
      expect(isOriginAllowedByConfig(`http://${loopbackHost}:${port}`, cfg)).toBe(true)
      expect(isOriginAllowedByConfig(undefined, cfg)).toBe(true)

      // DNS-rebinding & attacker hosts MUST be rejected regardless of wildcard bindHost
      const adversarialHosts = [
        attackerDomain,
        `${attackerDomain}:${port}`,
        `127.0.0.1.${attackerDomain}`,
        `localhost.${attackerDomain}:${port}`,
        '[::1',
        '',
        '   ',
      ]
      for (const badHost of adversarialHosts) {
        expect(isHostAllowedByConfig(badHost, cfg)).toBe(false)
      }
      expect(extractHostnameFromHostHeader('[::1')).toBeUndefined()

      // Non-loopback Origins and malformed Origin headers MUST be rejected
      expect(isOriginAllowedByConfig(`https://${attackerDomain}`, cfg)).toBe(false)
      expect(isOriginAllowedByConfig(`http://localhost.${attackerDomain}:${port}`, cfg)).toBe(false)
      expect(isOriginAllowedByConfig('not-a-url', cfg)).toBe(false)
    }, { seed: 0x349a0001, runs: 80, label: 'BUG-349-host-origin-loopback' })
  })

  it('operator verifies live-action blocking, internal tool denylist, and readOnly exposure policy fail closed (BUG-349)', () => {
    // Given mutating order tools, internal host tools, and arbitrary dryRun / exposeMode / readOnly combinations
    const caseArb = gen.record({
      market: gen.constantFrom('crypto', 'us', 'cn', 'hk', 'futures', 'global'),
      action: gen.constantFrom('place', 'cancel'),
      dryRun: gen.constantFrom<unknown>(true, false, undefined, null, 'true', 1),
      internalTool: gen.constantFrom(
        'bash', 'write', 'edit', 'read', 'subagent', 'researcher_subagent',
        'job_list', 'session_create', 'cordis_run', 'trading_batch', 'plugin_install',
      ),
      exposeMode: gen.constantFrom('allowlist' as const, 'open' as const),
      readOnly: gen.bool(),
    })

    // When checking isLiveActionBlocked, isInternalDeniedTool, and isToolAllowedByPolicy
    // Then live actions without dryRun===true are always blocked, internal tools are always denied, and readOnly blocks mutating tools
    assertProperty(caseArb, ({ market, action, dryRun, internalTool, exposeMode, readOnly }) => {
      const orderTool = `${market}_${action}_order`
      expect(isLiveActionBlocked(orderTool, { dryRun })).toBe(dryRun !== true)
      expect(isLiveActionBlocked('crypto_set_leverage', { dryRun })).toBe(dryRun !== true)
      expect(isLiveActionBlocked(`${market}_get_ticker`, { dryRun })).toBe(false)

      const policy: ToolExposurePolicy = {
        exposeMode,
        allowedFamilies: DEFAULT_EXPOSED_TOOL_FAMILIES,
        extraFamilies: [],
        deniedFamilies: [],
        deniedTools: [],
        readOnly,
      }

      // Internal tools are ALWAYS denied even in open mode
      expect(isInternalDeniedTool(internalTool)).toBe(true)
      expect(isToolAllowedByPolicy(internalTool, policy)).toBe(false)

      // Read-only ticker tool is allowed; mutating order tool is blocked when readOnly=true
      expect(isToolAllowedByPolicy(`${market}_get_ticker`, policy)).toBe(true)
      expect(isToolAllowedByPolicy(orderTool, policy)).toBe(!readOnly)
    }, { seed: 0x349a0002, runs: 80, label: 'BUG-349-live-action-and-policy' })
  })

  it('operator verifies MCP JSON-RPC enforces protocol versions, flat/index mode isolation, and family scope (BUG-349)', async () => {
    // Given arbitrary MCP initialize protocol versions, allowed family scopes, and tool calls
    const caseArb = gen.record({
      requestedVersion: gen.oneOf(
        gen.constantFrom(...SUPPORTED_MCP_PROTOCOL_VERSIONS),
        gen.constantFrom('1999-01-01', '2099-12-31', '', 'invalid'),
      ),
      mode: gen.constantFrom('index' as const, 'flat' as const),
      allowedFamily: gen.constantFrom('cn', 'us', 'crypto', 'holdings'),
      disallowedFamily: gen.constantFrom('hk', 'futures', 'knowledge', 'tasks'),
      reqId: gen.oneOf(gen.int(1, 999), gen.string({ minLength: 1, maxLength: 8, alphabet: 'abcdef0123456789' })),
    })

    const ops: McpGatewayOperations = {
      async getIndex(_preset, _q, fam) { return { family: fam ?? 'all', tools: [] } },
      async getSchema(_preset, name) { return { name } },
      async listSchemas() {
        return [{ name: 'cn_get_ticker', description: 'CN ticker', parameters: { symbol: { type: 'string', required: true } } }]
      },
      async callTool({ name }) { return { ok: true, tool: name, value: { ok: true } } },
    }

    // When sending initialize, malformed payloads, and in-scope vs out-of-scope tools/call requests
    // Then initialize negotiates strictly within SUPPORTED_MCP_PROTOCOL_VERSIONS, flat mode rejects meta tools, and out-of-scope families fail with TOOL_OUT_OF_SCOPE
    await assertAsyncProperty(caseArb, async ({ requestedVersion, mode, allowedFamily, disallowedFamily, reqId }) => {
      // 1. Protocol version negotiation
      const initRes = await handleMcpJsonRpc(
        { jsonrpc: '2.0', id: reqId, method: 'initialize', params: { protocolVersion: requestedVersion } },
        ops,
        { mode, preset: 'master', families: [allowedFamily] },
      )
      expect(initRes.status).toBe(200)
      const initResult = (initRes.payload as { result: { protocolVersion: string } }).result
      expect(SUPPORTED_MCP_PROTOCOL_VERSIONS).toContain(initResult.protocolVersion)
      if ((SUPPORTED_MCP_PROTOCOL_VERSIONS as readonly string[]).includes(requestedVersion)) {
        expect(initResult.protocolVersion).toBe(requestedVersion)
      } else {
        expect(initResult.protocolVersion).toBe(SUPPORTED_MCP_PROTOCOL_VERSIONS[0])
      }

      // 2. Malformed JSON-RPC rejected with 400 / -32600
      const badRes = await handleMcpJsonRpc({ jsonrpc: '1.0', id: reqId, method: 'ping' }, ops, { mode, preset: 'master' })
      expect(badRes.status).toBe(400)

      // 3. Out-of-scope family call rejected with TOOL_OUT_OF_SCOPE
      const outScopeCall = await handleMcpJsonRpc(
        {
          jsonrpc: '2.0',
          id: reqId,
          method: 'tools/call',
          params: { name: `${disallowedFamily}_get_ticker`, arguments: { symbol: 'TEST' } },
        },
        ops,
        { mode, preset: 'master', families: [allowedFamily] },
      )
      expect(outScopeCall.status).toBe(200)
      const outResult = (outScopeCall.payload as { result: { isError?: boolean; content: Array<{ text: string }> } }).result
      expect(outResult.isError).toBe(true)
      expect(outResult.content[0]!.text).toContain('TOOL_OUT_OF_SCOPE')

      // 4. Meta tool rejected in flat mode
      if (mode === 'flat') {
        const metaCall = await handleMcpJsonRpc(
          { jsonrpc: '2.0', id: reqId, method: 'tools/call', params: { name: 'dsh_trading_index', arguments: {} } },
          ops,
          { mode: 'flat', preset: 'master', families: [allowedFamily] },
        )
        const metaResult = (metaCall.payload as { result: { isError?: boolean; content: Array<{ text: string }> } }).result
        expect(metaResult.isError).toBe(true)
        expect(metaResult.content[0]!.text).toContain('TOOL_OUT_OF_SCOPE')
      }

      // 5. Input schema normalizer always produces a valid object JSON Schema
      const normalized = normalizeMcpInputSchema({ sym: { type: 'string', required: true }, opt: { type: 'number' } })
      expect(normalized.type).toBe('object')
      expect(normalized.required).toEqual(['sym'])
    }, { seed: 0x349a0003, runs: 50, label: 'BUG-349-mcp-jsonrpc-scope' })
  })
})
