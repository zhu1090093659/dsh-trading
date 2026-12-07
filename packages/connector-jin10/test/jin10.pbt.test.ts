/**
 * Deterministic property-based regression tests for @dshtrading/connector-jin10.
 *
 * Covers:
 * - BUG-160: connector-jin10 entrypoints export valid name/Config/apply for Cordis loader
 * - BUG-262: Jin10 MCP handshake enforces protocolVersion & capabilities and sends MCP-Protocol-Version header
 */
import { resolveConfig } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import * as dataplaneEntry from '../src/dataplane.ts'
import { Jin10McpContractError } from '../src/errors.ts'
import * as globalPluginEntry from '../src/global-plugin.ts'
import * as rootEntry from '../src/index.ts'
import { Jin10McpClient, PROTOCOL_VERSION_HEADER, SUPPORTED_PROTOCOL_VERSIONS } from '../src/mcp.ts'
import type { Config as Jin10Config } from '../src/plugin.ts'

describe('connector-jin10 property-based regressions', () => {
  it('operator loads all connector-jin10 Cordis entrypoints with valid name/Config/apply exports (BUG-160)', () => {
    // Given: arbitrary partial plugin overrides across all connector-jin10 loader entrypoints
    const overrideGen = gen.record({
      enabled: gen.option(gen.bool()),
      timeoutMs: gen.option(gen.int(1000, 60_000)),
      tokenRef: gen.option(gen.constantFrom('JIN10_MCP_TOKEN', 'CUSTOM_JIN10_KEY')),
    })

    // When / Then: root, dataplane, and global-plugin entries expose valid Cordis loader surfaces
    let verified = 0
    assertProperty(
      overrideGen,
      (ov) => {
        const raw: Record<string, unknown> = {}
        if (ov.enabled !== undefined) raw.enabled = ov.enabled
        if (ov.timeoutMs !== undefined) raw.timeoutMs = ov.timeoutMs
        if (ov.tokenRef !== undefined) raw.tokenRef = ov.tokenRef

        expect(typeof rootEntry.name).toBe('string')
        expect(rootEntry.name.length).toBeGreaterThan(0)
        expect(typeof rootEntry.apply).toBe('function')
        expect(rootEntry.Config).toBeDefined()
        expect(rootEntry.inject).toEqual(['tools'])

        expect(typeof dataplaneEntry.apply).toBe('function')
        expect(dataplaneEntry.Config).toBeDefined()
        expect(Array.isArray(dataplaneEntry.inject)).toBe(true)

        expect(typeof globalPluginEntry.name).toBe('string')
        expect(typeof globalPluginEntry.apply).toBe('function')
        expect(globalPluginEntry.Config).toBeDefined()

        for (const mod of [rootEntry, dataplaneEntry, globalPluginEntry]) {
          const resolved = resolveConfig(mod as never, raw) as Jin10Config
          expect(resolved.enabled).toBe(ov.enabled ?? true)
          expect(resolved.timeoutMs).toBe(ov.timeoutMs ?? 15_000)
          expect(resolved.tokenRef).toBe(ov.tokenRef ?? 'JIN10_MCP_TOKEN')
          expect(resolved.endpoint.startsWith('https://')).toBe(true)
        }
        verified += 1
      },
      { seed: 0x0160a001, runs: 30 },
    )
    expect(verified).toBe(30)
  })

  it('operator rejects unsupported MCP versions or missing capabilities and forwards negotiated MCP-Protocol-Version header (BUG-262)', async () => {
    // Given: arbitrary unsupported protocol versions, capability matrices, and valid negotiated versions
    const badVersionGen = gen.filter(
      gen.string({ minLength: 4, maxLength: 16, alphabet: '0123456789-v.' }),
      (v) => !SUPPORTED_PROTOCOL_VERSIONS.includes(v),
    )

    // When / Then: unsupported versions fail closed at initialize with zero follow-up requests
    await assertAsyncProperty(
      badVersionGen,
      async (badVer) => {
        const methods: string[] = []
        const fakeFetch: typeof fetch = async (_url, init) => {
          const payload = JSON.parse(String(init?.body ?? '{}')) as { method: string; id?: number }
          methods.push(payload.method)
          return new Response(
            JSON.stringify({
              jsonrpc: '2.0',
              id: payload.id,
              result: { protocolVersion: badVer, capabilities: { tools: {}, resources: {} } },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          )
        }
        const client = new Jin10McpClient({ endpoint: 'https://jin10.test.invalid/mcp', token: () => 'tok-1', fetchImpl: fakeFetch })
        await expect(client.listTools()).rejects.toSatisfy(
          (err: unknown) => err instanceof Jin10McpContractError && err.violation.kind === 'unsupported_protocol_version',
        )
        expect(methods).toEqual(['initialize'])
      },
      { seed: 0x0262a001, runs: 25 },
    )

    // Given / When / Then: valid negotiated versions propagate MCP-Protocol-Version header and enforce capability gating
    const capCaseGen = gen.record({
      version: gen.constantFrom(...SUPPORTED_PROTOCOL_VERSIONS),
      hasTools: gen.bool(),
      hasResources: gen.bool(),
    })
    let checked = 0
    await assertAsyncProperty(
      capCaseGen,
      async ({ version, hasTools, hasResources }) => {
        const recorded: Array<{ method: string; headerVersion: string | undefined }> = []
        const fakeFetch: typeof fetch = async (_url, init) => {
          const payload = JSON.parse(String(init?.body ?? '{}')) as { method: string; id?: number }
          const hdrs = (init?.headers ?? {}) as Record<string, string>
          recorded.push({ method: payload.method, headerVersion: hdrs[PROTOCOL_VERSION_HEADER] })
          if (payload.method === 'initialize') {
            return new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: payload.id,
                result: {
                  protocolVersion: version,
                  capabilities: {
                    ...(hasTools ? { tools: {} } : {}),
                    ...(hasResources ? { resources: {} } : {}),
                  },
                },
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            )
          }
          if (payload.method === 'notifications/initialized') {
            return new Response('', { status: 202 })
          }
          if (payload.method === 'tools/list') {
            return new Response(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { tools: [] } }), { status: 200 })
          }
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: payload.id, result: { contents: [{ text: '{}' }] } }), { status: 200 })
        }

        const client = new Jin10McpClient({ endpoint: 'https://jin10.test.invalid/mcp', token: () => 'tok-1', fetchImpl: fakeFetch })
        if (hasTools) {
          const tools = await client.listTools()
          expect(tools).toEqual([])
        } else {
          await expect(client.listTools()).rejects.toSatisfy(
            (err: unknown) => err instanceof Jin10McpContractError && err.violation.kind === 'missing_capability' && err.violation.capability === 'tools',
          )
        }
        if (hasResources) {
          const content = await client.readResource('quote://codes')
          expect(content).toBe('{}')
        } else {
          await expect(client.readResource('quote://codes')).rejects.toSatisfy(
            (err: unknown) => err instanceof Jin10McpContractError && err.violation.kind === 'missing_capability' && err.violation.capability === 'resources',
          )
        }

        const postInit = recorded.filter((r) => r.method !== 'initialize')
        expect(postInit.length).toBeGreaterThanOrEqual(1)
        for (const call of postInit) {
          expect(call.headerVersion).toBe(version)
        }
        if (!hasTools) expect(recorded.some((r) => r.method === 'tools/list')).toBe(false)
        if (!hasResources) expect(recorded.some((r) => r.method === 'resources/read')).toBe(false)
        checked += 1
      },
      { seed: 0x0262a002, runs: 30 },
    )
    expect(checked).toBe(30)
  })
})
