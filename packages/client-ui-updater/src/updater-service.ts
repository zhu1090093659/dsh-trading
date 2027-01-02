/**
 * Updater state machine: check -> apply -> done, plus the wire snapshot.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { unzipSync } from 'fflate'
import { normalizeRuntimeCompat, type UpdaterEnvironment } from './environment.ts'
import {
  fetchRecentReleases, GithubRateLimitError, manifestAssetName, normalizeHostVersion,
  parseUpdateManifest, pickInstallerAssetUrl, type FetchReleaseOptions, type ReleaseInfo, type UpdateManifest,
} from './github.ts'
import { extractReleaseNotes } from './notes.ts'
import {
  activateStagedRuntimeOverlay, downloadRuntimeArchive, extractAndVerifyRuntimeArchive,
  isNodeCompatibleForRuntime, readPendingOverlay, readPendingOverlayVersion,
} from './runtime-overlay-install.ts'
import { compareVersions, isNewerVersion, parseVersion, type SemVer } from './semver.ts'

export class UpdaterError extends Error {
  constructor(readonly code: string, message: string) { super(message) }
}

export type UpdaterApplyPhase = 'idle' | 'running' | 'done' | 'error'
export type UpdaterApplyStep = 'prepare' | 'download' | 'verify' | 'install'
export type UpdaterUpdateMode = 'plugins' | 'runtime' | 'manual'
export type UpdaterManualReason = 'host_upgrade' | 'runtime_upgrade' | 'node_upgrade' | 'shell_unsupported' | 'payload_missing'

export interface UpdaterChangelogEntry {
  version: string; tagName: string; publishedAt: string | undefined; notes: string; url: string
}

export interface UpdaterLatest {
  version: string; tagName: string; name: string; notes: string; url: string
  publishedAt: string | undefined
  payloadAvailable: boolean
  updateMode?: UpdaterUpdateMode | undefined
  runtimePayloadBytes?: number | undefined
  manualReason?: UpdaterManualReason | undefined
  installerUrl?: string | undefined
  hostUpgradeRequired?: boolean
  requiredHostVersion?: string | undefined
  runtimeUpgradeRequired?: boolean | undefined
  requiredRuntimeCompat?: string | undefined
  runtimeCompatChecked?: boolean | undefined
  changelog?: UpdaterChangelogEntry[]
}

export interface UpdaterCheckState {
  at: string | undefined; status: 'idle' | 'ok' | 'error'; error: string | undefined
  available: boolean; latest: UpdaterLatest | undefined
}

export interface UpdaterApplyState {
  phase: UpdaterApplyPhase; step: UpdaterApplyStep | undefined
  mode?: 'plugins' | 'runtime' | undefined
  startedAt: string | undefined; finishedAt: string | undefined
  targetVersion: string | undefined; updated: string[]; skippedCount: number; error: string | undefined
}

export interface UpdaterProgress {
  step: UpdaterApplyStep; bytes: number | undefined; total: number | undefined; percent: number | undefined
}

export interface UpdaterSnapshot {
  environment: {
    familyVersion: string; hostVersion: string | undefined; runtimeCompat?: string | undefined; appVersion: string | undefined
    profileRoot: string | undefined; supported: boolean; runtimeOverlaySupported?: boolean
  }
  settings: { autoInstall: boolean }
  check: UpdaterCheckState
  apply: UpdaterApplyState
  progress: UpdaterProgress | undefined
  restartRequired: boolean
  pendingVersion: string | undefined
}

interface PersistedState {
  version: 1; lastCheck: UpdaterCheckState; rateLimitedUntil?: number; autoInstall?: boolean
}

export interface UpdaterServiceOptions {
  env: UpdaterEnvironment; repo: string; statePath: string
  github?: Pick<FetchReleaseOptions, 'apiBase' | 'fetchImpl' | 'timeoutMs'>
  now?: () => number; autoCheckMs?: number; initialDelayMs?: number
  checkTtlMs?: number; autoInstall?: boolean; logger?: (line: string) => void
  /** Optional base backoff (ms) between transient fs.renameSync retries (default 300ms). */
  swapRetryDelayMs?: number
}

const AUTO_CHECK_MS_DEFAULT = 6 * 60 * 60 * 1000
const INITIAL_DELAY_MS_DEFAULT = 15_000
const CHECK_TTL_MS_DEFAULT = 30 * 60 * 1000
const RATE_LIMIT_COOLDOWN_MS_DEFAULT = 15 * 60 * 1000
const SWAP_RETRY_ATTEMPTS = 4
const SWAP_RETRY_DELAY_MS = 300
const TRANSIENT_FS_CODES = new Set(['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'])

const applyIdle = (): UpdaterApplyState => ({
  phase: 'idle', step: undefined, mode: undefined, startedAt: undefined, finishedAt: undefined,
  targetVersion: undefined, updated: [], skippedCount: 0, error: undefined,
})

const sha256Hex = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex')
const rmRf = (target: string): void => { fs.rmSync(target, { recursive: true, force: true }) }
const delay = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms) })

async function renameWithRetry(from: string, to: string, log: (line: string) => void, retryDelayMs = SWAP_RETRY_DELAY_MS): Promise<void> {
  let lastError: unknown
  for (let attempt = 1; attempt <= SWAP_RETRY_ATTEMPTS; attempt += 1) {
    try { fs.renameSync(from, to); return }
    catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      if (!code || !TRANSIENT_FS_CODES.has(code) || attempt === SWAP_RETRY_ATTEMPTS) break
      log(`rename ${path.basename(from)} -> ${path.basename(to)} retry ${attempt}/${SWAP_RETRY_ATTEMPTS - 1} (${code})`)
      if (retryDelayMs > 0) await delay(retryDelayMs * attempt)
    }
  }
  throw lastError
}

function safeZipEntryName(name: string): string | undefined {
  const norm = name.replaceAll('\\', '/')
  return norm.startsWith('/') || norm.includes('../') || norm === '..' || norm.includes('/..') ? undefined : norm
}

function pickLatestRelease(releases: readonly ReleaseInfo[]): ReleaseInfo | undefined {
  let best: ReleaseInfo | undefined
  let bestSemver: SemVer | undefined
  for (const rel of releases) {
    const parsed = rel.version === undefined ? undefined : parseVersion(rel.version)
    if (parsed && (!bestSemver || compareVersions(parsed, bestSemver) > 0)) { best = rel; bestSemver = parsed }
  }
  return best ?? releases[0]
}

interface StagedPackage { name: string; version: string; dir: string }

export class UpdaterService {
  private readonly options: UpdaterServiceOptions
  private readonly env: UpdaterEnvironment
  private readonly now: () => number
  private readonly autoCheckMs: number
  private readonly initialDelayMs: number
  private readonly checkTtlMs: number
  private readonly swapRetryDelayMs: number
  private readonly log: (line: string) => void
  private checkState: UpdaterCheckState
  private rateLimitedUntil = 0
  private autoInstall: boolean
  private autoApplyAttemptedVersion: string | undefined = undefined
  private applyState: UpdaterApplyState = applyIdle()
  private progress: UpdaterProgress | undefined = undefined
  private timers: Array<ReturnType<typeof setTimeout>> = []
  private checkInFlight = false
  private applyInFlight = false
  private disposed = false

  constructor(options: UpdaterServiceOptions) {
    this.options = options
    this.env = options.env
    this.now = options.now ?? (() => Date.now())
    this.autoCheckMs = options.autoCheckMs ?? AUTO_CHECK_MS_DEFAULT
    this.initialDelayMs = options.initialDelayMs ?? INITIAL_DELAY_MS_DEFAULT
    this.checkTtlMs = options.checkTtlMs ?? CHECK_TTL_MS_DEFAULT
    this.swapRetryDelayMs = options.swapRetryDelayMs !== undefined && Number.isFinite(options.swapRetryDelayMs) && options.swapRetryDelayMs >= 0
      ? options.swapRetryDelayMs
      : SWAP_RETRY_DELAY_MS
    this.log = options.logger ?? ((line) => { console.log('[dshtrading-updater]', line) })
    const persisted = this.loadPersistedState()
    this.autoInstall = persisted.autoInstall ?? options.autoInstall ?? true
    this.checkState = persisted.lastCheck
  }

  private githubBaseOpts(): Pick<FetchReleaseOptions, 'apiBase' | 'fetchImpl' | 'timeoutMs'> {
    const g = this.options.github
    return {
      ...(g?.apiBase !== undefined ? { apiBase: g.apiBase } : {}),
      ...(g?.fetchImpl !== undefined ? { fetchImpl: g.fetchImpl } : {}),
      ...(g?.timeoutMs !== undefined ? { timeoutMs: g.timeoutMs } : {}),
    }
  }

  start(): void {
    if (this.disposed || this.timers.length > 0) return
    this.reconcilePersistedAvailability()
    if (this.env.supported) {
      const t1 = setTimeout(() => { void this.check(false).catch(() => undefined) }, this.initialDelayMs)
      const t2 = setInterval(() => { void this.check(false).catch(() => undefined) }, this.autoCheckMs)
      t1.unref?.()
      t2.unref?.()
      this.timers.push(t1, t2)
    }
  }

  setAutoInstall(enabled: boolean): UpdaterSnapshot {
    this.autoInstall = enabled
    this.persistCheck()
    if (enabled) { this.autoApplyAttemptedVersion = undefined; this.maybeAutoApply() }
    return this.snapshot()
  }

  dispose(): void {
    this.disposed = true
    for (const t of this.timers.splice(0)) { clearTimeout(t); clearInterval(t) }
  }

  private runtimeCompatibility(
    requiredHost: string | undefined,
    requiredRuntimeCompat: string | undefined,
  ): {
    compatible: boolean
    hostCompatible: boolean
    compatCompatible: boolean
    requiredVersion: string | undefined
    requiredRuntimeCompat: string | undefined
  } {
    const requiredVersion = normalizeHostVersion(requiredHost)
    const hostCompatible = requiredVersion !== undefined && this.env.hostVersion !== undefined && requiredVersion === this.env.hostVersion
    const normalizedCompat = normalizeRuntimeCompat(requiredRuntimeCompat)
    const compatCompatible = normalizedCompat === undefined || (this.env.runtimeCompat !== undefined && this.env.runtimeCompat === normalizedCompat)
    return {
      compatible: hostCompatible && compatCompatible,
      hostCompatible,
      compatCompatible,
      requiredVersion,
      requiredRuntimeCompat: normalizedCompat,
    }
  }

  /** Match mygo overlay.go: bundled appVersion >= target.version immediately supersedes an overlay. */
  private canOverlayVersion(targetVersion: string | undefined): boolean {
    if (!this.env.runtimeOverlaySupported || targetVersion === undefined) return false
    const shellVer = this.env.shellVersion ?? this.env.desktopMarker?.appVersion
    if (shellVer !== undefined && !isNewerVersion(targetVersion, shellVer)) return false
    return true
  }

  private reconcileLatest(latest: UpdaterLatest | undefined): UpdaterLatest | undefined {
    if (latest === undefined) return undefined
    let next = latest
    const cleanNotes = extractReleaseNotes(latest.notes)
    if (cleanNotes !== latest.notes) next = { ...next, notes: cleanNotes }
    if (latest.changelog !== undefined) {
      const baseline = this.pendingRestartVersion() !== undefined ? this.env.familyVersion : this.installedFamilyVersion()
      const filtered = latest.changelog
        .filter((e) => isNewerVersion(e.version, baseline))
        .map((e) => { const c = extractReleaseNotes(e.notes); return c === e.notes ? e : { ...e, notes: c } })
        .filter((e) => e.notes !== '')
      if (filtered.length !== latest.changelog.length || filtered.some((e, i) => e !== latest.changelog?.[i])) {
        next = { ...next, changelog: filtered }
      }
    }
    if (latest.requiredHostVersion !== undefined || latest.requiredRuntimeCompat !== undefined) {
      const compat = this.runtimeCompatibility(latest.requiredHostVersion, latest.requiredRuntimeCompat)
      if (!compat.compatible) {
        const hostUpgradeRequired = !compat.hostCompatible
        const runtimeUpgradeRequired = true
        const missingReason: UpdaterManualReason = hostUpgradeRequired ? 'host_upgrade' : 'runtime_upgrade'
        const canRunOverlay = latest.updateMode === 'runtime' && this.canOverlayVersion(latest.version)
        if (canRunOverlay) {
          if (
            next.payloadAvailable !== true
            || next.hostUpgradeRequired !== hostUpgradeRequired
            || next.runtimeUpgradeRequired !== runtimeUpgradeRequired
            || next.updateMode !== 'runtime'
            || next.manualReason !== undefined
          ) {
            next = {
              ...next,
              payloadAvailable: true,
              hostUpgradeRequired,
              runtimeUpgradeRequired,
              updateMode: 'runtime',
              manualReason: undefined,
            }
          }
        } else {
          const fallbackReason: UpdaterManualReason = next.manualReason
            ?? (latest.updateMode === 'runtime'
              ? (this.env.runtimeOverlaySupported ? missingReason : 'shell_unsupported')
              : missingReason)
          if (
            next.payloadAvailable !== false
            || next.hostUpgradeRequired !== hostUpgradeRequired
            || next.runtimeUpgradeRequired !== runtimeUpgradeRequired
            || next.updateMode !== 'manual'
            || next.manualReason !== fallbackReason
          ) {
            next = {
              ...next,
              payloadAvailable: false,
              hostUpgradeRequired,
              runtimeUpgradeRequired,
              updateMode: 'manual',
              manualReason: fallbackReason,
            }
          }
        }
      } else if (next.hostUpgradeRequired === true || next.runtimeUpgradeRequired === true) {
        next = {
          ...next,
          hostUpgradeRequired: false,
          runtimeUpgradeRequired: false,
        }
      }
    }
    return next
  }

  private reconcilePersistedAvailability(): void {
    if (this.checkState.latest === undefined) return
    const latest = this.reconcileLatest(this.checkState.latest)
    const derived = this.availabilityOf(latest)
    if (derived === this.checkState.available && latest === this.checkState.latest) return
    this.checkState = { ...this.checkState, available: derived, latest }
    this.persistCheck()
  }

  async check(force: boolean): Promise<UpdaterSnapshot> {
    if (!force && this.checkFresh()) { this.maybeAutoApply(); return this.snapshot() }
    if (this.checkInFlight) return this.snapshot()
    this.checkInFlight = true
    try {
      const releases = await fetchRecentReleases({
        repo: this.options.repo, perPage: 100, maxPages: 5, stopAtVersion: this.env.familyVersion,
        ...this.githubBaseOpts(),
      })
      const latestRelease = pickLatestRelease(releases)
      const latest = latestRelease === undefined ? undefined : await this.inspectLatest(latestRelease, releases)
      this.rateLimitedUntil = 0
      this.checkState = { at: new Date(this.now()).toISOString(), status: 'ok', error: undefined, available: this.availabilityOf(latest), latest }
      this.persistCheck()
      this.maybeAutoApply()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (error instanceof GithubRateLimitError) {
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, error.resetAt ?? this.now() + RATE_LIMIT_COOLDOWN_MS_DEFAULT)
      }
      this.checkState = { ...this.checkState, at: new Date(this.now()).toISOString(), status: 'error', error: message }
      this.persistCheck()
      this.log(error instanceof GithubRateLimitError
        ? `check rate limited: ${message}, next attempt after ${new Date(this.rateLimitedUntil).toISOString()}`
        : `check failed: ${message}`)
    } finally {
      this.checkInFlight = false
    }
    return this.snapshot()
  }

  private checkFresh(): boolean {
    if (this.now() < this.rateLimitedUntil) return true
    if (this.checkState.status !== 'ok' || this.checkState.at === undefined) return false
    if (
      this.env.supported
      && this.env.runtimeCompat === undefined
      && this.checkState.latest !== undefined
      && this.checkState.latest.runtimeCompatChecked !== true
      && this.canOverlayVersion(this.checkState.latest.version)
    ) {
      return false
    }
    const at = Date.parse(this.checkState.at)
    return Number.isFinite(at) && this.now() - at < this.checkTtlMs
  }

  private buildChangelog(releases: readonly ReleaseInfo[], targetVersion: string | undefined): UpdaterChangelogEntry[] {
    const baseline = this.env.familyVersion
    const targetSemver = targetVersion === undefined ? undefined : parseVersion(targetVersion)
    const seen = new Set<string>()
    const sortable: Array<{ semver: SemVer; entry: UpdaterChangelogEntry }> = []
    for (const rel of releases) {
      if (!rel.version || !isNewerVersion(rel.version, baseline) || seen.has(rel.version)) continue
      const semver = parseVersion(rel.version)
      if (!semver || (targetSemver && compareVersions(semver, targetSemver) > 0)) continue
      seen.add(rel.version)
      const notes = extractReleaseNotes(rel.notes)
      if (notes === '') continue
      sortable.push({ semver, entry: { version: rel.version, tagName: rel.tagName, publishedAt: rel.publishedAt, notes, url: rel.url } })
    }
    sortable.sort((a, b) => compareVersions(b.semver, a.semver))
    return sortable.map((s) => s.entry)
  }

  private async inspectLatest(release: ReleaseInfo, releases: readonly ReleaseInfo[]): Promise<UpdaterLatest> {
    const installerUrl = pickInstallerAssetUrl(release, this.env.platformKey, this.env.shellKind)
    const base = {
      version: release.version ?? '', tagName: release.tagName, name: release.name,
      notes: extractReleaseNotes(release.notes), url: release.url, publishedAt: release.publishedAt,
      changelog: this.buildChangelog(releases, release.version),
      ...(installerUrl !== undefined ? { installerUrl } : {}),
    }
    const unavailable: UpdaterLatest = {
      ...base, payloadAvailable: false, updateMode: 'manual', manualReason: 'payload_missing',
      hostUpgradeRequired: false, requiredHostVersion: undefined,
    }
    const manifestAsset = release.assets.find((a) => a.name === manifestAssetName(release.tagName))
    if (!manifestAsset) return unavailable
    try {
      const manifest = parseUpdateManifest(await this.downloadText(this.options.github?.fetchImpl ?? fetch, manifestAsset.url))
      if (manifest.version !== base.version || manifest.tag !== release.tagName) return unavailable
      const compat = this.runtimeCompatibility(manifest.host, manifest.runtimeCompat)
      const compatMeta = {
        runtimeCompatChecked: true,
        requiredHostVersion: compat.requiredVersion,
        ...(compat.requiredRuntimeCompat !== undefined ? { requiredRuntimeCompat: compat.requiredRuntimeCompat } : {}),
      }
      if (compat.compatible) {
        const hasPayload = release.assets.some((a) => a.name === manifest.payload.file)
        if (!hasPayload) {
          return { ...unavailable, ...compatMeta }
        }
        return {
          ...base,
          ...compatMeta,
          payloadAvailable: true,
          updateMode: 'plugins',
          hostUpgradeRequired: false,
          runtimeUpgradeRequired: false,
        }
      }

      const hostUpgradeRequired = !compat.hostCompatible
      const runtimeUpgradeRequired = true
      const missingReason: UpdaterManualReason = hostUpgradeRequired ? 'host_upgrade' : 'runtime_upgrade'
      const runtimeTarget = manifest.runtime?.targets[this.env.platformKey]
      const hasRuntimeAsset = runtimeTarget !== undefined && release.assets.some((a) => a.name === runtimeTarget.file)
      if (!manifest.runtime || !runtimeTarget || !hasRuntimeAsset) {
        return {
          ...base,
          ...compatMeta,
          payloadAvailable: false,
          updateMode: 'manual',
          manualReason: missingReason,
          hostUpgradeRequired,
          runtimeUpgradeRequired,
        }
      }
      if (!this.canOverlayVersion(base.version)) {
        return {
          ...base,
          ...compatMeta,
          payloadAvailable: false,
          updateMode: 'manual',
          manualReason: this.env.runtimeOverlaySupported ? missingReason : 'shell_unsupported',
          hostUpgradeRequired,
          runtimeUpgradeRequired,
        }
      }
      if (!isNodeCompatibleForRuntime(this.env.nodeVersion, manifest.runtime.nodeMajor, manifest.runtime.minNode)) {
        return {
          ...base,
          ...compatMeta,
          payloadAvailable: false,
          updateMode: 'manual',
          manualReason: 'node_upgrade',
          hostUpgradeRequired,
          runtimeUpgradeRequired,
        }
      }
      return {
        ...base,
        ...compatMeta,
        payloadAvailable: true,
        updateMode: 'runtime',
        runtimePayloadBytes: runtimeTarget.bytes,
        hostUpgradeRequired,
        runtimeUpgradeRequired,
      }
    } catch (error) {
      this.log('manifest inspect failed: ' + (error instanceof Error ? error.message : String(error)))
      return unavailable
    }
  }

  private maybeAutoApply(): void {
    if (this.disposed || !this.autoInstall || !this.env.supported || !this.env.profileRoot || !this.env.packagesRoot) return
    if (this.applyInFlight || this.applyState.phase === 'running' || this.checkState.status !== 'ok') return
    const latest = this.reconcileLatest(this.checkState.latest)
    if (!latest || !this.availabilityOf(latest) || !latest.payloadAvailable) return
    if (latest.updateMode === 'runtime' && !this.env.runtimeOverlaySupported) return
    if (this.autoApplyAttemptedVersion === latest.version) return
    this.log(`auto-update starting for ${latest.tagName} (${latest.updateMode ?? 'plugins'})`)
    this.beginApply(latest)
  }

  private beginApply(target: UpdaterLatest): void {
    this.applyInFlight = true
    this.autoApplyAttemptedVersion = target.version
    const mode: 'plugins' | 'runtime' = target.updateMode === 'runtime' ? 'runtime' : 'plugins'
    this.applyState = {
      phase: 'running', step: 'prepare', mode, startedAt: new Date(this.now()).toISOString(),
      finishedAt: undefined, targetVersion: target.version, updated: [], skippedCount: 0, error: undefined,
    }
    this.progress = undefined
    void this.runApply(target)
      .catch((error) => {
        const message = error instanceof UpdaterError ? `${error.code}: ${error.message}` : (error instanceof Error ? error.message : String(error))
        this.log('apply failed: ' + message)
        this.applyState = { ...this.applyState, phase: 'error', step: undefined, finishedAt: new Date(this.now()).toISOString(), error: message }
      })
      .finally(() => { this.applyInFlight = false; this.progress = undefined })
  }

  async apply(): Promise<UpdaterSnapshot> {
    if (this.applyInFlight || this.applyState.phase === 'running') throw new UpdaterError('UPDATER_BUSY', 'an update is already in progress')
    if (!this.env.supported || !this.env.profileRoot || !this.env.packagesRoot) {
      throw new UpdaterError('UPDATER_UNSUPPORTED', 'incremental update requires a desktop-seeded profile')
    }
    const latest = this.reconcileLatest(this.checkState.latest)
    if (this.checkState.status !== 'ok' || !latest || !this.availabilityOf(latest)) {
      throw new UpdaterError('UPDATER_NO_UPDATE', 'no newer release is available')
    }
    if (latest.payloadAvailable !== true) {
      if (latest.hostUpgradeRequired === true) {
        throw new UpdaterError('UPDATER_HOST_UPGRADE_REQUIRED',
          `release ${latest.tagName} requires host ${latest.requiredHostVersion ?? 'unknown'}, current host is ${this.env.hostVersion ?? 'unknown'}; download the full installer`)
      }
      if (latest.runtimeUpgradeRequired === true) {
        throw new UpdaterError('UPDATER_HOST_UPGRADE_REQUIRED',
          `release ${latest.tagName} updates runtime components (${latest.requiredRuntimeCompat ?? 'unknown'}), current runtime is ${this.env.runtimeCompat ?? 'unknown'}; download the full installer`)
      }
      throw new UpdaterError('UPDATER_PAYLOAD_UNAVAILABLE', 'this release does not carry the incremental payload')
    }
    this.beginApply(latest)
    return this.snapshot()
  }

  private async runApply(target: UpdaterLatest): Promise<void> {
    const { profileRoot, packagesRoot } = this.env
    if (!profileRoot || !packagesRoot) throw new UpdaterError('UPDATER_UNSUPPORTED', 'incremental update requires a desktop-seeded profile')

    this.applyState = { ...this.applyState, step: 'prepare' }
    const release = pickLatestRelease(await fetchRecentReleases({ repo: this.options.repo, perPage: 5, ...this.githubBaseOpts() }))
    if (!release || release.tagName !== target.tagName) throw new UpdaterError('UPDATER_STALE_TARGET', 'the target release changed; check again')

    const manifestAsset = release.assets.find((a) => a.name === manifestAssetName(release.tagName))
    if (!manifestAsset) throw new UpdaterError('UPDATER_PAYLOAD_UNAVAILABLE', 'update manifest asset missing')
    const fetchImpl = this.options.github?.fetchImpl ?? fetch
    const manifest = parseUpdateManifest(await this.downloadText(fetchImpl, manifestAsset.url))
    if (manifest.version !== target.version || manifest.tag !== target.tagName) {
      throw new UpdaterError('UPDATER_MANIFEST_MISMATCH', 'manifest does not match the target release')
    }
    const compat = this.runtimeCompatibility(manifest.host, manifest.runtimeCompat)
    if (!compat.compatible) {
      await this.runRuntimeOverlayApply(target, release, manifest, fetchImpl, compat)
      return
    }
    this.applyState = { ...this.applyState, mode: 'plugins' }
    const payloadAsset = release.assets.find((a) => a.name === manifest.payload.file)
    if (!payloadAsset) throw new UpdaterError('UPDATER_PAYLOAD_UNAVAILABLE', 'payload zip asset missing')

    this.applyState = { ...this.applyState, step: 'download' }
    const zipBytes = await this.downloadPayload(fetchImpl, payloadAsset, manifest)
    this.log(`payload downloaded: ${zipBytes.length} bytes, sha256 ok`)

    this.applyState = { ...this.applyState, step: 'verify' }
    this.progress = { step: 'verify', bytes: undefined, total: undefined, percent: undefined }
    const staged = this.stagePackages(zipBytes, manifest, profileRoot)

    this.applyState = { ...this.applyState, step: 'install' }
    const updated: string[] = []
    let skippedCount = 0
    const swapped: Array<{ backup: string; target: string }> = []
    try {
      for (const pkg of staged) {
        const bareName = pkg.name.startsWith('@dshtrading/') ? pkg.name.slice('@dshtrading/'.length) : pkg.name
        const targetDir = path.join(packagesRoot, bareName)
        const installedVersion = this.installedVersionOf(targetDir)
        if (installedVersion === pkg.version) { skippedCount += 1; continue }
        const backupDir = targetDir + '.updater-bak'
        rmRf(backupDir)
        if (fs.existsSync(targetDir)) await renameWithRetry(targetDir, backupDir, this.log, this.swapRetryDelayMs)
        try { await renameWithRetry(pkg.dir, targetDir, this.log, this.swapRetryDelayMs) }
        catch (err) {
          if (fs.existsSync(backupDir) && !fs.existsSync(targetDir)) await renameWithRetry(backupDir, targetDir, this.log, this.swapRetryDelayMs).catch(() => undefined)
          throw err
        }
        swapped.push({ backup: backupDir, target: targetDir })
        if (this.installedVersionOf(targetDir) !== pkg.version) {
          throw new UpdaterError('UPDATER_VERIFY_FAILED', `post-swap version mismatch for ${pkg.name}`)
        }
        updated.push(pkg.name)
        this.log(`updated ${pkg.name}: ${installedVersion} -> ${pkg.version}`)
      }
    } catch (error) {
      for (const swap of swapped.reverse()) {
        rmRf(swap.target)
        await renameWithRetry(swap.backup, swap.target, this.log, this.swapRetryDelayMs).catch(() => undefined)
      }
      if (error instanceof UpdaterError) throw error
      throw new UpdaterError('UPDATER_INSTALL_FAILED', error instanceof Error ? error.message : String(error))
    } finally {
      rmRf(path.join(profileRoot, '.dshtrading-updater'))
    }

    for (const swap of swapped) rmRf(swap.backup)
    this.applyState = {
      phase: 'done', step: undefined, mode: 'plugins', startedAt: this.applyState.startedAt, finishedAt: new Date(this.now()).toISOString(),
      targetVersion: target.version, updated, skippedCount, error: undefined,
    }
    this.reconcilePersistedAvailability()
    this.log(`update applied: ${updated.length} package(s) -> ${target.version} (restart to activate)`)
  }

  private async runRuntimeOverlayApply(
    target: UpdaterLatest,
    release: ReleaseInfo,
    manifest: UpdateManifest,
    fetchImpl: typeof fetch,
    compat: { hostCompatible: boolean; requiredVersion: string | undefined },
  ): Promise<void> {
    const overlayDir = this.env.runtimeOverlayDir
    const runtimeBlock = manifest.runtime
    const runtimeTarget = runtimeBlock?.targets[this.env.platformKey]
    const runtimeAsset = runtimeTarget === undefined ? undefined : release.assets.find((a) => a.name === runtimeTarget.file)
    if (!this.canOverlayVersion(manifest.version) || !overlayDir || !runtimeBlock || !runtimeTarget || !runtimeAsset) {
      if (!compat.hostCompatible) {
        throw new UpdaterError('UPDATER_HOST_UPGRADE_REQUIRED',
          `release ${manifest.tag} requires host ${compat.requiredVersion ?? manifest.host}, current host is ${this.env.hostVersion ?? 'unknown'}; download the full installer`)
      }
      throw new UpdaterError('UPDATER_HOST_UPGRADE_REQUIRED',
        `release ${manifest.tag} updates runtime components (${manifest.runtimeCompat ?? 'unknown'}), current runtime is ${this.env.runtimeCompat ?? 'unknown'}; download the full installer`)
    }
    if (!isNodeCompatibleForRuntime(this.env.nodeVersion, runtimeBlock.nodeMajor, runtimeBlock.minNode)) {
      throw new UpdaterError('UPDATER_HOST_UPGRADE_REQUIRED',
        `release ${manifest.tag} requires Node ${runtimeBlock.minNode ?? runtimeBlock.nodeVersion} (major ${runtimeBlock.nodeMajor}), current Node is ${this.env.nodeVersion}; download the full installer`)
    }

    this.applyState = { ...this.applyState, mode: 'runtime', step: 'download' }
    const stagingBase = path.join(overlayDir, 'staging', `runtime-${process.pid}-${this.now()}`)
    const archivePath = path.join(stagingBase, runtimeTarget.file)
    const extractDir = path.join(stagingBase, 'extracted')
    const makeError = (code: string, message: string) => new UpdaterError(code, message)
    try {
      await downloadRuntimeArchive({
        fetchImpl,
        asset: runtimeAsset,
        target: runtimeTarget,
        destPath: archivePath,
        onProgress: (bytes, total, percent) => {
          this.progress = { step: 'download', bytes, total, percent }
        },
        makeError,
      })
      this.log(`runtime archive downloaded: ${runtimeTarget.bytes} bytes, sha256 ok`)

      this.applyState = { ...this.applyState, step: 'verify' }
      this.progress = { step: 'verify', bytes: undefined, total: undefined, percent: undefined }
      await extractAndVerifyRuntimeArchive({
        archivePath,
        stagingDir: extractDir,
        expectedHost: manifest.host,
        expectedRuntimeCompat: manifest.runtimeCompat,
        makeError,
      })

      this.applyState = { ...this.applyState, step: 'install' }
      this.progress = { step: 'install', bytes: undefined, total: undefined, percent: undefined }
      await activateStagedRuntimeOverlay({
        overlayDir,
        stagingDir: extractDir,
        version: manifest.version,
        tag: manifest.tag,
        host: manifest.host,
        runtimeCompat: manifest.runtimeCompat,
        runtime: runtimeBlock,
        now: this.now,
        renameWithRetry: (from, to) => renameWithRetry(from, to, this.log, this.swapRetryDelayMs),
      })
    } finally {
      rmRf(stagingBase)
    }

    this.applyState = {
      phase: 'done', step: undefined, mode: 'runtime', startedAt: this.applyState.startedAt,
      finishedAt: new Date(this.now()).toISOString(), targetVersion: target.version,
      updated: [manifest.host, ...manifest.packages.map((p) => p.name)], skippedCount: 0, error: undefined,
    }
    this.reconcilePersistedAvailability()
    this.log(`runtime overlay staged: ${manifest.tag} (${manifest.host}, restart to activate)`)
  }

  private installedVersionOf(packageDir: string): string {
    try {
      const m = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { version?: unknown }
      return typeof m.version === 'string' ? m.version : 'unknown'
    } catch { return 'missing' }
  }

  /** Live on-disk family version (BUG-345), including staged pending runtime overlays. */
  private installedFamilyVersion(): string {
    const onDisk = this.env.packagesRoot === undefined
      ? this.env.familyVersion
      : (() => {
          const installed = this.installedVersionOf(path.join(this.env.packagesRoot, 'client-ui-updater'))
          return installed === 'unknown' || installed === 'missing' ? this.env.familyVersion : installed
        })()
    const pendingOverlay = readPendingOverlayVersion(this.env.runtimeOverlayDir)
    return pendingOverlay !== undefined && isNewerVersion(pendingOverlay, onDisk) ? pendingOverlay : onDisk
  }

  private pendingOverlaySatisfies(latest: UpdaterLatest): boolean {
    const pending = readPendingOverlay(this.env.runtimeOverlayDir)
    if (pending === undefined || latest.version === undefined) return false
    if (isNewerVersion(pending.version, latest.version)) return true
    if (pending.version === latest.version) {
      if (latest.requiredRuntimeCompat === undefined || pending.runtimeCompat === undefined) return true
      return pending.runtimeCompat.toLowerCase() === latest.requiredRuntimeCompat.toLowerCase()
    }
    return false
  }

  private availabilityOf(latest: UpdaterLatest | undefined): boolean {
    if (latest?.version === undefined) return false
    if (this.pendingOverlaySatisfies(latest)) return false
    const installed = this.installedFamilyVersion()
    if (isNewerVersion(latest.version, installed)) return true
    if (latest.runtimeUpgradeRequired !== true || latest.version !== installed) return false
    if (this.applyState.phase === 'done' && this.applyState.mode === 'runtime' && this.applyState.targetVersion === latest.version) {
      return false
    }
    const shellVer = this.env.shellVersion ?? this.env.desktopMarker?.appVersion
    const shellIsAtLeastTarget = shellVer !== undefined && !isNewerVersion(latest.version, shellVer)
    if (shellIsAtLeastTarget && latest.hostUpgradeRequired !== true) return false
    return true
  }

  private stagePackages(zipBytes: Uint8Array, manifest: UpdateManifest, profileRoot: string): StagedPackage[] {
    let entries: Record<string, Uint8Array>
    try { entries = unzipSync(zipBytes) }
    catch (err) { throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', 'payload zip unreadable: ' + (err instanceof Error ? err.message : String(err))) }

    const byPackage = new Map<string, Map<string, Uint8Array>>()
    for (const [rawName, data] of Object.entries(entries)) {
      if (rawName.endsWith('/')) continue
      const name = safeZipEntryName(rawName)
      if (!name) throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `unsafe zip entry: ${rawName}`)
      const segs = name.split('/')
      if (segs[0] !== 'packages' || segs[1] !== '@dshtrading' || segs.length < 4) {
        throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `unexpected zip entry: ${name}`)
      }
      const pkgName = `@dshtrading/${segs[2]}`
      let files = byPackage.get(pkgName)
      if (!files) { files = new Map(); byPackage.set(pkgName, files) }
      files.set(segs.slice(3).join('/'), data)
    }
    for (const entry of manifest.packages) {
      if (!byPackage.has(entry.name)) throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `manifest package missing from payload: ${entry.name}`)
    }
    const stagingRoot = path.join(profileRoot, '.dshtrading-updater', `staging-${process.pid}-${this.now()}`)
    const manifestByName = new Map(manifest.packages.map((m) => [m.name, m]))
    const staged: StagedPackage[] = []
    for (const [pkgName, files] of byPackage) {
      const mEntry = manifestByName.get(pkgName)
      if (!mEntry) throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `payload package missing from manifest: ${pkgName}`)
      const pkgJson = files.get('package.json')
      if (!pkgJson) throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `payload package has no package.json: ${pkgName}`)
      let declared: string
      try { declared = (JSON.parse(new TextDecoder().decode(pkgJson)) as { version?: unknown }).version as string }
      catch { throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `payload package.json unreadable: ${pkgName}`) }
      if (declared !== mEntry.version) throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `payload version mismatch for ${pkgName}`)
      const dir = path.join(stagingRoot, ...pkgName.split('/'))
      for (const [rel, data] of files) {
        const file = path.join(dir, ...rel.split('/'))
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, data)
      }
      staged.push({ name: pkgName, version: mEntry.version, dir })
    }
    return staged.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  }

  private async downloadPayload(fetchImpl: typeof fetch, asset: { name: string; url: string; size: number }, manifest: UpdateManifest): Promise<Uint8Array> {
    this.progress = { step: 'download', bytes: 0, total: asset.size > 0 ? asset.size : undefined, percent: 0 }
    const response = await fetchImpl(asset.url, { headers: { accept: 'application/octet-stream', 'user-agent': 'dsh-trading-updater' } })
    if (!response.ok || !response.body) throw new UpdaterError('UPDATER_DOWNLOAD_FAILED', `${asset.url} -> ${response.status}`)
    const hdr = Number(response.headers.get('content-length') ?? '')
    const total = (Number.isFinite(hdr) && hdr > 0 ? hdr : undefined) ?? (asset.size > 0 ? asset.size : undefined)
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(Buffer.from(value))
        bytes += value.byteLength
        this.progress = { step: 'download', bytes, total, percent: total ? Math.min(99, Math.round((bytes / total) * 100)) : undefined }
      }
    }
    const payload = Buffer.concat(chunks)
    if (manifest.payload.bytes > 0 && payload.length !== manifest.payload.bytes) {
      throw new UpdaterError('UPDATER_SIZE_MISMATCH', `payload size ${payload.length} != manifest ${manifest.payload.bytes}`)
    }
    if (sha256Hex(payload) !== manifest.payload.sha256.toLowerCase()) {
      throw new UpdaterError('UPDATER_HASH_MISMATCH', 'payload sha256 mismatch')
    }
    return payload
  }

  private async downloadText(fetchImpl: typeof fetch, url: string): Promise<string> {
    const res = await fetchImpl(url, { headers: { accept: 'application/octet-stream', 'user-agent': 'dsh-trading-updater' } })
    if (!res.ok) throw new UpdaterError('UPDATER_DOWNLOAD_FAILED', `${url} -> ${res.status}`)
    return res.text()
  }

  private pendingRestartVersion(): string | undefined {
    const pendingOverlay = readPendingOverlay(this.env.runtimeOverlayDir)
    const candidates = [
      this.applyState.phase === 'done' ? this.applyState.targetVersion : undefined,
      this.installedFamilyVersion(),
      pendingOverlay?.version,
    ]
    let best: string | undefined
    for (const version of candidates) {
      if (version === undefined || !isNewerVersion(version, this.env.familyVersion)) continue
      if (best === undefined || isNewerVersion(version, best)) best = version
    }
    if (best !== undefined) return best
    if (pendingOverlay !== undefined && pendingOverlay.version === this.env.familyVersion) {
      return pendingOverlay.version
    }
    if (this.applyState.phase === 'done' && this.applyState.mode === 'runtime' && this.applyState.targetVersion === this.env.familyVersion) {
      return this.applyState.targetVersion
    }
    return undefined
  }

  snapshot(): UpdaterSnapshot {
    const latest = this.reconcileLatest(this.checkState.latest)
    const pendingVersion = this.pendingRestartVersion()
    return {
      environment: {
        familyVersion: this.env.familyVersion, hostVersion: this.env.hostVersion,
        ...(this.env.runtimeCompat !== undefined ? { runtimeCompat: this.env.runtimeCompat } : {}),
        appVersion: this.env.desktopMarker?.appVersion, profileRoot: this.env.profileRoot,
        supported: this.env.supported, runtimeOverlaySupported: this.env.runtimeOverlaySupported,
      },
      settings: { autoInstall: this.autoInstall },
      check: { ...this.checkState, latest, available: this.availabilityOf(latest) },
      apply: this.applyState,
      progress: this.applyState.phase === 'running' ? this.progress : undefined,
      restartRequired: pendingVersion !== undefined,
      pendingVersion,
    }
  }

  private loadPersistedState(): { lastCheck: UpdaterCheckState; autoInstall: boolean | undefined } {
    let autoInstall: boolean | undefined
    try {
      const raw = JSON.parse(fs.readFileSync(this.options.statePath, 'utf8')) as {
        lastCheck?: UpdaterCheckState; rateLimitedUntil?: unknown; autoInstall?: unknown
      }
      if (typeof raw.rateLimitedUntil === 'number' && Number.isFinite(raw.rateLimitedUntil) && raw.rateLimitedUntil > 0) {
        this.rateLimitedUntil = raw.rateLimitedUntil
      }
      if (typeof raw.autoInstall === 'boolean') autoInstall = raw.autoInstall
      if (raw.lastCheck && typeof raw.lastCheck === 'object' && 'status' in raw.lastCheck) {
        return { autoInstall, lastCheck: { ...raw.lastCheck, available: raw.lastCheck.available === true } }
      }
    } catch {}
    return { autoInstall, lastCheck: { at: undefined, status: 'idle', error: undefined, available: false, latest: undefined } }
  }

  private persistCheck(): void {
    try {
      fs.mkdirSync(path.dirname(this.options.statePath), { recursive: true })
      const state: PersistedState = {
        version: 1, lastCheck: this.checkState, autoInstall: this.autoInstall,
        ...(this.rateLimitedUntil > 0 ? { rateLimitedUntil: this.rateLimitedUntil } : {}),
      }
      const tmp = this.options.statePath + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
      fs.renameSync(tmp, this.options.statePath)
    } catch (error) {
      this.log('state persist failed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
}
