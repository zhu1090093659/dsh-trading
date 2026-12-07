import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  GRANT_FILENAME,
  TRUSTED_KEYS_FILENAME,
  inspectPlane,
  liveTradingDecision,
  processEuid,
  resetAuthorityCache,
  verifyGrantDocument,
} from '../src/index.ts'
import { buildTrustedKeysDocument, generateOperatorKeyPair, signLiveTradingGrant } from '../src/sign.ts'

const HAS_UID_SEMANTICS = processEuid() !== undefined
const describePosix = HAS_UID_SEMANTICS ? describe : describe.skip
const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-auth-inv-'))
  tempDirs.push(dir)
  return dir
}

function makeSignedGrant(issuedAt: string, expiresAt: string) {
  const pair = generateOperatorKeyPair('k1')
  const grantText = signLiveTradingGrant(
    { liveTrading: true, issuedAt, expiresAt, operator: 'alice' },
    pair.privateKeyPem,
    'k1',
  )
  const trustedText = buildTrustedKeysDocument([
    { keyId: 'k1', alg: 'ed25519', publicKeyPem: pair.publicKeyPem },
  ])
  return { grantText, trustedText }
}

afterEach(() => {
  resetAuthorityCache()
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('authority invariants (CE-03 & CE-25)', () => {
  it('admin: verifyGrantDocument fails closed on NaN and infinite clocks for expired and active grants', () => {
    // Given a signed Ed25519 grant valid only on 2026-01-01..2026-01-02
    const { grantText, trustedText } = makeSignedGrant('2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z')
    const expiredAt = Date.parse('2026-12-01T00:00:00.000Z')
    const activeAt = Date.parse('2026-01-01T12:00:00.000Z')
    // When verifying with valid clocks and non-finite clocks (NaN, Infinity, -Infinity)
    const normalExpired = verifyGrantDocument(grantText, trustedText, expiredAt)
    const normalActive = verifyGrantDocument(grantText, trustedText, activeAt)
    const nonFiniteVerdicts = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY].map((badNow) =>
      verifyGrantDocument(grantText, trustedText, badNow),
    )
    // Then normal checks enforce the window while every non-finite clock fails closed with malformed
    expect(normalExpired.ok).toBe(false)
    expect(normalExpired.reason).toBe('expired')
    expect(normalActive.ok).toBe(true)
    expect(normalActive.reason).toBe('granted')
    for (const verdict of nonFiniteVerdicts) {
      expect(verdict.ok).toBe(false)
      expect(verdict.reason).toBe('malformed')
    }
  })

  describePosix('inspectPlane cache invalidation (CE-25)', () => {
    it('admin: inspectPlane invalidates cached isolation on ancestor chmod and transitions not-yet-valid past issuedAt', () => {
      // Given an isolated plane under an owned parent directory with a future-dated signed grant
      const root = makeTempDir()
      const parent = join(root, 'auth-parent')
      const plane = join(parent, 'plane')
      mkdirSync(plane, { recursive: true, mode: 0o755 })
      chmodSync(root, 0o755)
      chmodSync(parent, 0o755)
      chmodSync(plane, 0o755)

      const { grantText, trustedText } = makeSignedGrant('2026-06-01T00:00:00.000Z', '2026-06-02T00:00:00.000Z')
      const grantPath = join(plane, GRANT_FILENAME)
      const keysPath = join(plane, TRUSTED_KEYS_FILENAME)
      writeFileSync(grantPath, grantText, { mode: 0o644 })
      writeFileSync(keysPath, trustedText, { mode: 0o644 })
      chmodSync(grantPath, 0o644)
      chmodSync(keysPath, 0o644)

      const agentEuid = (processEuid() ?? 1000) + 12345
      const tBefore = Date.parse('2026-05-31T23:00:00.000Z')
      const tInside = Date.parse('2026-06-01T12:00:00.000Z')
      const tAfter = Date.parse('2026-06-03T00:00:00.000Z')

      // When inspecting before issuedAt, then advancing time into/past the window, then chmodding ancestor 0o777 without resetting cache
      const before = inspectPlane(plane, { euid: agentEuid, uidSemantics: true, env: {}, now: tBefore })
      const inside = inspectPlane(plane, { euid: agentEuid, uidSemantics: true, env: {}, now: tInside })
      const badClock = inspectPlane(plane, { euid: agentEuid, uidSemantics: true, env: {}, now: Number.NaN })
      const recovered = inspectPlane(plane, { euid: agentEuid, uidSemantics: true, env: {}, now: tInside })
      const expired = inspectPlane(plane, { euid: agentEuid, uidSemantics: true, env: {}, now: tAfter })
      chmodSync(parent, 0o777)
      const afterChmod = inspectPlane(plane, { euid: agentEuid, uidSemantics: true, env: {}, now: tInside })
      const decisionAfterChmod = liveTradingDecision(true, { dir: plane, euid: agentEuid, uidSemantics: true, env: {}, now: tInside })

      // Then every time-window transition and ancestor permission regression takes effect immediately
      expect(before.isolation.isolated).toBe(true)
      expect(before.verification.reason).toBe('not-yet-valid')
      expect(inside.isolation.isolated).toBe(true)
      expect(inside.verification.ok).toBe(true)
      expect(inside.verification.reason).toBe('granted')
      expect(badClock.verification.ok).toBe(false)
      expect(badClock.verification.reason).toBe('malformed')
      expect(recovered.verification.ok).toBe(true)
      expect(expired.verification.ok).toBe(false)
      expect(expired.verification.reason).toBe('expired')
      expect(afterChmod.isolation.isolated).toBe(false)
      expect(afterChmod.isolation.code).toBe('ancestor-agent-writable')
      expect(decisionAfterChmod.allowed).toBe(false)
      expect(decisionAfterChmod.reason).toBe('plane-not-isolated')
    })
  })
})
