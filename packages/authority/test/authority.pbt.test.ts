/**
 * Property-Based Tests for @dshtrading/authority (A-BATCH-01-AUTHORITY-HOME-BASE).
 *
 * Covers historical bugs:
 * - BUG-212: Authority plane must be explicitly configured and isolated from agent UID
 *            (no default home fallback, no group/other write bits, no same-UID self-minting,
 *            and dev grants rejected without explicit dev opt-in).
 * - BUG-252: Platform ownership isolation must fail closed when uidSemantics === false
 *            without explicit dev opt-in (never treat uid 0 === 0 as isolated).
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertProperty, gen } from '../../test-support/src/pbt.ts'
import {
  AUTHORITY_DEV_ENV,
  AUTHORITY_DIR_ENV,
  AUTHORITY_OWNER_UID_ENV,
  GRANT_FILENAME,
  TRUSTED_KEYS_FILENAME,
  canonicalize,
  inspectPlaneIsolation,
  liveTradingDecision,
  liveTradingEnabled,
  processEuid,
  resetAuthorityCache,
  setAuthorityMismatchSink,
  verifyGrantDocument,
} from '../src/index.ts'
import {
  buildTrustedKeysDocument,
  expiryFromDays,
  generateOperatorKeyPair,
  OperatorGuardError,
  resolveOperatorIdentity,
  signLiveTradingGrant,
} from '../src/sign.ts'

const HAS_UID_SEMANTICS = processEuid() !== undefined
const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  resetAuthorityCache()
  setAuthorityMismatchSink(undefined)
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    try { chmodSync(dir, 0o700) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

describe('authority property invariants (BUG-212, BUG-252)', () => {
  it('operator verifies unset or blank authority plane always fails closed with dir-not-configured (BUG-212)', () => {
    // Given arbitrary mirror flags and unset/whitespace-only authority dir environment values
    const blankArb = gen.record({
      mirror: gen.oneOf(gen.bool(), gen.constant(undefined)),
      dirEnv: gen.constantFrom(undefined, '', ' ', '   ', '\t\n'),
      devVal: gen.constantFrom(undefined, '', '0', 'true', '1'),
    })
    const warnings: string[] = []
    setAuthorityMismatchSink((msg) => warnings.push(msg))

    // When evaluating liveTradingDecision across all blank configurations
    // Then every decision fails closed with dir-not-configured and never allows live trading
    assertProperty(blankArb, ({ mirror, dirEnv, devVal }) => {
      resetAuthorityCache()
      const env: Record<string, string | undefined> = {}
      if (dirEnv !== undefined) env[AUTHORITY_DIR_ENV] = dirEnv
      if (devVal !== undefined) env[AUTHORITY_DEV_ENV] = devVal

      const decision = liveTradingDecision(mirror, { env })
      expect(decision.ok).toBe(false)
      expect(decision.granted).toBe(false)
      expect(decision.allowed).toBe(false)
      expect(decision.reason).toBe('dir-not-configured')
      expect(decision.dir).toBeUndefined()
      expect(decision.dirSource).toBe('unset')
      expect(liveTradingEnabled(mirror, { env })).toBe(false)
    }, { seed: 0x212a0001, runs: 80, label: 'BUG-212-dir-not-configured' })
  })

  it.skipIf(!HAS_UID_SEMANTICS)('operator verifies same-UID and group/other writable planes always fail closed with plane-not-isolated (BUG-212)', () => {
    // Given a real temporary authority plane containing a cryptographically valid Ed25519 grant
    const currentUid = processEuid()
    expect(currentUid).toBeDefined()
    const keyPair = generateOperatorKeyPair('op-pbt-212')
    const nowMs = Date.UTC(2026, 10, 1, 12, 0, 0)
    const trustedJson = buildTrustedKeysDocument([
      { keyId: keyPair.keyId, alg: 'ed25519', publicKeyPem: keyPair.publicKeyPem },
    ])
    const grantJson = signLiveTradingGrant(
      {
        liveTrading: true,
        issuedAt: new Date(nowMs - 60_000).toISOString(),
        expiresAt: expiryFromDays(nowMs, 30),
        operator: 'human-op',
      },
      keyPair.privateKeyPem,
      keyPair.keyId,
    )

    const dir = makeTempDir('auth-pbt-212-')
    const planeDir = join(dir, 'plane')
    mkdirSync(planeDir, { mode: 0o755 })
    const keysPath = join(planeDir, TRUSTED_KEYS_FILENAME)
    const grantPath = join(planeDir, GRANT_FILENAME)
    writeFileSync(keysPath, trustedJson, { mode: 0o644 })
    writeFileSync(grantPath, grantJson, { mode: 0o644 })

    const warnings: string[] = []
    setAuthorityMismatchSink((msg) => warnings.push(msg))

    // When testing same-UID euid, pinned-owner === euid, and group/other writable modes without dev opt-in
    const caseArb = gen.record({
      modeBits: gen.constantFrom(0o020, 0o002, 0o022, 0o066),
      target: gen.constantFrom('dir' as const, 'keys' as const, 'grant' as const),
      devEnvValue: gen.constantFrom(undefined, '', '0', 'true', 'yes'),
      simulatedDistinctUid: gen.int(60_000, 65_000),
    })

    // Then both same-UID planes and writable-bit planes are rejected fail-closed as plane-not-isolated
    assertProperty(caseArb, ({ modeBits, target, devEnvValue, simulatedDistinctUid }) => {
      resetAuthorityCache()
      const env: Record<string, string | undefined> = {}
      if (devEnvValue !== undefined) env[AUTHORITY_DEV_ENV] = devEnvValue

      // 1. Same UID (owner === running euid) must fail closed
      chmodSync(planeDir, 0o755)
      chmodSync(keysPath, 0o644)
      chmodSync(grantPath, 0o644)
      const sameUidDecision = liveTradingDecision(true, {
        dir: planeDir,
        env,
        now: nowMs,
        euid: currentUid,
      })
      expect(sameUidDecision.allowed).toBe(false)
      expect(sameUidDecision.granted).toBe(false)
      expect(sameUidDecision.reason).toBe('plane-not-isolated')
      expect(sameUidDecision.mismatch).toBe(true)

      // 2. Operator identity guard rejects self-minting when agentUid === euid
      let caughtCode: string | undefined
      try {
        resolveOperatorIdentity({ agentUid: currentUid, euid: currentUid, env })
      } catch (err) {
        if (err instanceof OperatorGuardError) caughtCode = err.code
      }
      expect(caughtCode).toBe('agent-uid-equals-operator')

      // 3. Pinned owner configured to agent uid itself fails closed
      const pinnedEnv = { ...env, [AUTHORITY_OWNER_UID_ENV]: String(simulatedDistinctUid) }
      const pinnedReport = inspectPlaneIsolation(planeDir, { env: pinnedEnv, euid: simulatedDistinctUid })
      expect(pinnedReport.isolated).toBe(false)
      expect(pinnedReport.code).toBe('configured-owner-is-agent-uid')

      // 4. Group/other writable mode bits fail closed even when euid differs from file owner
      const targetPath = target === 'dir' ? planeDir : target === 'keys' ? keysPath : grantPath
      const baseMode = target === 'dir' ? 0o755 : 0o644
      chmodSync(targetPath, baseMode | modeBits)
      try {
        resetAuthorityCache()
        const writableReport = inspectPlaneIsolation(planeDir, { env, euid: simulatedDistinctUid })
        expect(writableReport.isolated).toBe(false)
        expect(['group-or-other-writable', 'ancestor-agent-writable']).toContain(writableReport.code)
        const writableDecision = liveTradingDecision(true, {
          dir: planeDir,
          env,
          now: nowMs,
          euid: simulatedDistinctUid,
        })
        expect(writableDecision.allowed).toBe(false)
        expect(writableDecision.reason).toBe('plane-not-isolated')
      } finally {
        chmodSync(targetPath, baseMode)
      }
    }, { seed: 0x212a0002, runs: 60, label: 'BUG-212-plane-isolation' })
  })

  it('operator verifies dev-signed grants are rejected without explicit dev opt-in and tampering invalidates signature (BUG-212)', () => {
    // Given generated Ed25519 dev-mode grants with arbitrary operator notes and timestamps
    const keyPair = generateOperatorKeyPair('op-dev-pbt')
    const trustedJson = buildTrustedKeysDocument([
      { keyId: keyPair.keyId, alg: 'ed25519', publicKeyPem: keyPair.publicKeyPem },
    ])
    const payloadArb = gen.record({
      issuedAtMs: gen.timestampMs({ minMs: Date.UTC(2025, 0, 1), maxMs: Date.UTC(2027, 0, 1) }),
      days: gen.int(1, 90),
      operator: gen.string({ minLength: 1, maxLength: 16 }),
      note: gen.string({ minLength: 0, maxLength: 24 }),
    })

    // When verifying dev grants with allowDevGrant=false vs stripping payload.dev vs allowDevGrant=true
    // Then production mode rejects dev grants and stripping dev breaks the Ed25519 signature
    assertProperty(payloadArb, ({ issuedAtMs, days, operator, note }) => {
      const payload = {
        liveTrading: true,
        issuedAt: new Date(issuedAtMs).toISOString(),
        expiresAt: expiryFromDays(issuedAtMs, days),
        operator,
        note,
        dev: true,
      }
      const signed = signLiveTradingGrant(payload, keyPair.privateKeyPem, keyPair.keyId)
      const midNow = issuedAtMs + 1_000

      // Production verifier must reject dev grant
      const prodCheck = verifyGrantDocument(signed, trustedJson, midNow, { allowDevGrant: false })
      expect(prodCheck.ok).toBe(false)
      expect(prodCheck.reason).toBe('dev-grant-not-accepted')

      // Explicit dev verifier accepts dev grant
      const devCheck = verifyGrantDocument(signed, trustedJson, midNow, { allowDevGrant: true })
      expect(devCheck.ok).toBe(true)
      expect(devCheck.reason).toBe('granted')

      // Reordering payload keys preserves canonicalization & signature
      const parsed = JSON.parse(signed) as { protocolVersion: number; payload: Record<string, unknown>; signature: unknown }
      const reversedPayload = Object.fromEntries(Object.entries(parsed.payload).reverse())
      expect(canonicalize(reversedPayload)).toBe(canonicalize(parsed.payload))
      const reordered = JSON.stringify({ ...parsed, payload: reversedPayload })
      expect(verifyGrantDocument(reordered, trustedJson, midNow, { allowDevGrant: true }).ok).toBe(true)

      // Stripping dev flag breaks cryptographic signature
      const stripped = { ...parsed, payload: { ...parsed.payload } }
      delete stripped.payload.dev
      const tamperedCheck = verifyGrantDocument(JSON.stringify(stripped), trustedJson, midNow, { allowDevGrant: false })
      expect(tamperedCheck.ok).toBe(false)
      expect(tamperedCheck.reason).toBe('bad-signature')
    }, { seed: 0x212a0003, runs: 60, label: 'BUG-212-dev-grant-tamper' })
  })

  it('operator verifies platforms without uid semantics always fail closed regardless of injected euid (BUG-252)', () => {
    // Given an existing plane directory and arbitrary injected euid / ownerUid values with uidSemantics=false
    const dir = makeTempDir('auth-pbt-252-')
    const warnings: string[] = []
    setAuthorityMismatchSink((msg) => warnings.push(msg))

    const winCaseArb = gen.record({
      dirExists: gen.bool(),
      injectedEuid: gen.oneOf(gen.int(0, 65_535), gen.constant(undefined)),
      pinnedOwner: gen.oneOf(gen.constant(undefined), gen.map(gen.int(0, 65_535), String)),
      nonDevValue: gen.constantFrom(undefined, '', '0', 'false', 'true'),
      mirror: gen.bool(),
    })

    // When inspecting isolation and liveTradingDecision with uidSemantics=false and devOptIn=false
    // Then isolation unconditionally fails closed with no-uid-semantics and never grants live trading
    assertProperty(winCaseArb, ({ dirExists, injectedEuid, pinnedOwner, nonDevValue, mirror }) => {
      resetAuthorityCache()
      const targetDir = dirExists ? dir : join(dir, 'nonexistent-plane')
      const env: Record<string, string | undefined> = {}
      if (pinnedOwner !== undefined) env[AUTHORITY_OWNER_UID_ENV] = pinnedOwner
      if (nonDevValue !== undefined) env[AUTHORITY_DEV_ENV] = nonDevValue

      const report = inspectPlaneIsolation(targetDir, {
        env,
        euid: injectedEuid,
        uidSemantics: false,
      })
      expect(report.isolated).toBe(false)
      expect(report.code).toBe('no-uid-semantics')
      expect(report.devMode).toBe(false)

      const decision = liveTradingDecision(mirror, {
        dir: targetDir,
        env,
        euid: injectedEuid,
        uidSemantics: false,
      })
      expect(decision.allowed).toBe(false)
      expect(decision.granted).toBe(false)
      expect(decision.reason).toBe('plane-not-isolated')
      expect(decision.isolation?.code).toBe('no-uid-semantics')
    }, { seed: 0x252a0001, runs: 100, label: 'BUG-252-no-uid-semantics' })
  })
})
