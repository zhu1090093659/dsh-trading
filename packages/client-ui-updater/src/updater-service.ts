/**
 * Updater state machine: check → apply → done, plus the wire snapshot the
 * /dshtrading/api/updater routes and the settings page both consume.
 *
 * 增量更新设计（Agent Note: 2026-09-04-auto-update-plugin）：
 * - 检测：GitHub /releases/latest（自动排除 draft/prerelease），tag vX.Y.Z 与
 *   @dshtrading/* 家族版本（changesets fixed 组，本包自身版本即家族版本）比较。
 * - 增量通道：发布资产两件——trust anchor 清单 updates-manifest-v<tag>.json
 *   （记录 payload zip 的 sha256/bytes）+ payload zip（packages/@dshtrading/<pkg>/
 *   展开目录，非 tarball——宿主侧零 tar 解析，只走 fflate unzip）。
 * - 应用：下载 zip → sha256 校验 → 解压进 profile 内 staging → 逐包版本比对 →
 *   backup rename → swap → 版本回读验证；Windows 文件占用按 EPERM/EBUSY 重试；
 *   任一包失败整体回滚（备份移回）。新代码在宿主重启后生效（桌面壳重启宿主）。
 * - 边界：只覆盖 @dshtrading/* 插件家族（profile 内 node_modules）；Electron/Node/
 *   dsh 宿主闭包属于完整安装包通道，reseed 语义天然覆盖（新版本安装包 stamp 变更
 *   → 下次启动 reseed 回捆绑 payload）。
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { unzipSync } from 'fflate'
import type { UpdaterEnvironment } from './environment.ts'
import {
  fetchRecentReleases,
  GithubRateLimitError,
  manifestAssetName,
  normalizeHostVersion,
  parseUpdateManifest,
  payloadAssetName,
  type FetchReleaseOptions,
  type ReleaseInfo,
  type UpdateManifest,
} from './github.ts'
import { extractReleaseNotes } from './notes.ts'
import { compareVersions, isNewerVersion, parseVersion, type SemVer } from './semver.ts'

/** Business error with a stable code (routes map it onto HTTP payloads). */
export class UpdaterError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
  }
}

/** Apply pipeline phase. */
export type UpdaterApplyPhase = 'idle' | 'running' | 'done' | 'error'

/** Fine-grained step inside a running apply. */
export type UpdaterApplyStep = 'prepare' | 'download' | 'verify' | 'install'

/** Cleaned changelog entry for one newer release. */
export interface UpdaterChangelogEntry {
  version: string
  tagName: string
  publishedAt: string | undefined
  notes: string
  url: string
}

/** Latest-release view persisted into state and rendered by the UI. */
export interface UpdaterLatest {
  version: string
  tagName: string
  name: string
  notes: string
  url: string
  publishedAt: string | undefined
  /** Both manifest + payload assets present AND host cohort matches (incremental lane). */
  payloadAvailable: boolean
  /** Target manifest requires a different bundled @deepseek-ai/dsh host version (needs full installer). */
  hostUpgradeRequired?: boolean
  /** Normalized @deepseek-ai/dsh version required by the target manifest. */
  requiredHostVersion?: string | undefined
  /** Cleaned notes across newer releases since the currently installed family version. */
  changelog?: UpdaterChangelogEntry[]
}

/** Check result state (status ok keeps latest; error keeps the last good latest). */
export interface UpdaterCheckState {
  at: string | undefined
  status: 'idle' | 'ok' | 'error'
  error: string | undefined
  available: boolean
  latest: UpdaterLatest | undefined
}

/** Apply pipeline state. */
export interface UpdaterApplyState {
  phase: UpdaterApplyPhase
  step: UpdaterApplyStep | undefined
  startedAt: string | undefined
  finishedAt: string | undefined
  targetVersion: string | undefined
  updated: string[]
  skippedCount: number
  error: string | undefined
}

/** Live download/verify progress (undefined when idle or indeterminate). */
export interface UpdaterProgress {
  step: UpdaterApplyStep
  bytes: number | undefined
  total: number | undefined
  percent: number | undefined
}

/** Full wire snapshot (JSON for GET /state). */
export interface UpdaterSnapshot {
  environment: {
    familyVersion: string
    hostVersion: string | undefined
    appVersion: string | undefined
    profileRoot: string | undefined
    supported: boolean
  }
  settings: {
    autoInstall: boolean
  }
  check: UpdaterCheckState
  apply: UpdaterApplyState
  progress: UpdaterProgress | undefined
  /** True once a newer plugin family is already installed on disk awaiting restart. */
  restartRequired: boolean
  /** Installed target version waiting for app restart, if any. */
  pendingVersion: string | undefined
}

/** Persisted mirror (state.json) — apply runtime state never survives restarts. */
interface PersistedState {
  version: 1
  lastCheck: UpdaterCheckState
  /**
   * Epoch ms before which a non-forced check must not ask GitHub again. The
   * request budget belongs to the address, not the process, so the quiet period
   * has to survive a relaunch — otherwise every app start probes once more.
   */
  rateLimitedUntil?: number
  /** User preference: auto-download & install compatible updates after check. */
  autoInstall?: boolean
}

export interface UpdaterServiceOptions {
  env: UpdaterEnvironment
  /** GitHub repo slug, e.g. "zhu1090093659/dsh-trading". */
  repo: string
  /** Absolute path of the persisted state file. */
  statePath: string
  /** Release channel options forwarded to fetchLatestRelease. */
  github?: Pick<FetchReleaseOptions, 'apiBase' | 'fetchImpl' | 'timeoutMs'>
  /** Injectable clock (tests). */
  now?: () => number
  /** Periodic auto-check cadence (default 6h). */
  autoCheckMs?: number
  /** Delay before the first auto check after start (default 15s). */
  initialDelayMs?: number
  /** Freshness window for non-forced checks (default 30min). */
  checkTtlMs?: number
  /** Automatically download & install compatible updates when detected (default true). */
  autoInstall?: boolean
  logger?: (line: string) => void
}

const AUTO_CHECK_MS_DEFAULT = 6 * 60 * 60 * 1000
const INITIAL_DELAY_MS_DEFAULT = 15_000
const CHECK_TTL_MS_DEFAULT = 30 * 60 * 1000
/**
 * Quiet period after GitHub answers "over budget" without a reset hint. The
 * unauthenticated budget is per address and refills hourly, and every launch of
 * the app runs one check — retrying immediately turns one exhausted budget into
 * a failed-looking log line per launch (measured 2026-10-15).
 */
const RATE_LIMIT_COOLDOWN_MS_DEFAULT = 15 * 60 * 1000
/** Windows rename retries for files/dirs briefly held open (AV scans etc.). */
const SWAP_RETRY_ATTEMPTS = 4
const SWAP_RETRY_DELAY_MS = 300

const applyIdle = (): UpdaterApplyState => ({
  phase: 'idle',
  step: undefined,
  startedAt: undefined,
  finishedAt: undefined,
  targetVersion: undefined,
  updated: [],
  skippedCount: 0,
  error: undefined,
})

function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => { setTimeout(resolvePromise, ms) })
}

/** rename with bounded retries (Windows briefly holds loaded plugin files). */
async function renameWithRetry(from: string, to: string, log: (line: string) => void): Promise<void> {
  let lastError: unknown
  for (let attempt = 1; attempt <= SWAP_RETRY_ATTEMPTS; attempt += 1) {
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException).code
      const transient = code === 'EPERM' || code === 'EBUSY' || code === 'ENOTEMPTY' || code === 'EACCES'
      if (!transient || attempt === SWAP_RETRY_ATTEMPTS) break
      log(`rename ${path.basename(from)} -> ${path.basename(to)} retry ${attempt}/${SWAP_RETRY_ATTEMPTS - 1} (${code})`)
      await sleep(SWAP_RETRY_DELAY_MS * attempt)
    }
  }
  throw lastError
}

function rmRf(target: string): void {
  fs.rmSync(target, { recursive: true, force: true })
}

/** Zip entry path safety: no absolute paths, no .. segments (zip-slip guard). */
function safeZipEntryName(name: string): string | undefined {
  const normalized = name.replaceAll('\\', '/')
  if (normalized.startsWith('/') || normalized.includes('../') || normalized === '..' || normalized.includes('/..')) {
    return undefined
  }
  return normalized
}

interface StagedPackage {
  name: string
  version: string
  /** Absolute staging dir holding the extracted package content. */
  dir: string
}

/** Pick the highest semver release from a fetched list, falling back to the first item. */
function pickLatestRelease(releases: readonly ReleaseInfo[]): ReleaseInfo | undefined {
  let best: ReleaseInfo | undefined = undefined
  let bestSemver: SemVer | undefined = undefined
  for (const rel of releases) {
    const parsed = rel.version === undefined ? undefined : parseVersion(rel.version)
    if (parsed === undefined) continue
    if (bestSemver === undefined || compareVersions(parsed, bestSemver) > 0) {
      best = rel
      bestSemver = parsed
    }
  }
  return best ?? releases[0]
}

export class UpdaterService {
  private readonly options: UpdaterServiceOptions
  private readonly env: UpdaterEnvironment
  private readonly now: () => number
  private readonly autoCheckMs: number
  private readonly initialDelayMs: number
  private readonly checkTtlMs: number
  private readonly log: (line: string) => void

  private checkState: UpdaterCheckState
  /** Epoch ms before which a non-forced check must not ask GitHub again. */
  private rateLimitedUntil = 0
  private autoInstall: boolean
  /** Guards against auto-retrying a failing target release on periodic checks. */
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
    this.log = options.logger ?? ((line) => { console.log('[dshtrading-updater]', line) })
    const persisted = this.loadPersistedState()
    this.autoInstall = persisted.autoInstall ?? options.autoInstall ?? true
    this.checkState = persisted.lastCheck
  }

  // ── lifecycle ───────────────────────────────────────────────────────────

  /** Load persisted check state + schedule auto checks. Idempotent. */
  start(): void {
    if (this.disposed || this.timers.length > 0) return
    this.reconcilePersistedAvailability()
    if (this.env.supported) {
      const initialTimer = setTimeout(() => { void this.check(false).catch(() => undefined) }, this.initialDelayMs)
      const intervalTimer = setInterval(() => { void this.check(false).catch(() => undefined) }, this.autoCheckMs)
      initialTimer.unref?.()
      intervalTimer.unref?.()
      this.timers.push(initialTimer, intervalTimer)
    }
  }

  /** Persist auto-install preference and trigger install immediately when enabled. */
  setAutoInstall(enabled: boolean): UpdaterSnapshot {
    this.autoInstall = enabled
    this.persistCheck()
    if (enabled) {
      this.autoApplyAttemptedVersion = undefined
      this.maybeAutoApply()
    }
    return this.snapshot()
  }

  /**
   * 启动对账：state.json 里的 available 是上次检查那一刻的结论，装着的版本一变就不再
   * 成立（增量更新、手动换包、完整安装包 reseed 都会）。不写回去，state.json 与右缘
   * 红点会一直声称「有新版本」，直到下一次检查。
   */
  private reconcileLatest(latest: UpdaterLatest | undefined): UpdaterLatest | undefined {
    if (latest === undefined) return undefined
    let next = latest
    const sanitizedNotes = extractReleaseNotes(latest.notes)
    if (sanitizedNotes !== latest.notes) {
      next = { ...next, notes: sanitizedNotes }
    }
    if (latest.changelog !== undefined) {
      // Retain changelog entries newer than the running host version while a restart is pending
      // so the ready-to-restart view keeps showing what was just installed.
      const baseline = this.pendingRestartVersion() !== undefined
        ? this.env.familyVersion
        : this.installedFamilyVersion()
      const filteredChangelog = latest.changelog
        .filter((entry) => isNewerVersion(entry.version, baseline))
        .map((entry) => {
          const clean = extractReleaseNotes(entry.notes)
          return clean === entry.notes ? entry : { ...entry, notes: clean }
        })
        .filter((entry) => entry.notes !== '')
      const changed = filteredChangelog.length !== latest.changelog.length
        || filteredChangelog.some((entry, idx) => entry !== latest.changelog?.[idx])
      if (changed) {
        next = { ...next, changelog: filteredChangelog }
      }
    }
    if (latest.requiredHostVersion !== undefined) {
      const host = this.hostCompatibility(latest.requiredHostVersion)
      if (!host.compatible && (next.payloadAvailable !== false || next.hostUpgradeRequired !== true)) {
        next = { ...next, payloadAvailable: false, hostUpgradeRequired: true }
      }
    }
    return next
  }

  private hostCompatibility(requiredHost: string | undefined): { compatible: boolean; requiredVersion: string | undefined } {
    const requiredVersion = normalizeHostVersion(requiredHost)
    const compatible = requiredVersion !== undefined
      && this.env.hostVersion !== undefined
      && requiredVersion === this.env.hostVersion
    return { compatible, requiredVersion }
  }

  private reconcilePersistedAvailability(): void {
    if (this.checkState.latest === undefined) return
    const latest = this.reconcileLatest(this.checkState.latest)
    const derived = this.availabilityOf(latest)
    if (derived === this.checkState.available && latest === this.checkState.latest) return
    this.checkState = { ...this.checkState, available: derived, latest }
    this.persistCheck()
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.splice(0)) {
      clearTimeout(timer)
      clearInterval(timer)
    }
  }

  // ── check ───────────────────────────────────────────────────────────────

  /**
   * Check GitHub for a newer stable release. Non-forced calls honor the TTL
   * and double as the periodic tick; force=true bypasses the cache (UI button).
   */
  async check(force: boolean): Promise<UpdaterSnapshot> {
    if (!force && this.checkFresh()) {
      this.maybeAutoApply()
      return this.snapshot()
    }
    if (this.checkInFlight) return this.snapshot()
    this.checkInFlight = true
    try {
      const releases = await fetchRecentReleases({
        repo: this.options.repo,
        perPage: 100,
        maxPages: 5,
        stopAtVersion: this.env.familyVersion,
        ...(this.options.github?.apiBase === undefined ? {} : { apiBase: this.options.github.apiBase }),
        ...(this.options.github?.fetchImpl === undefined ? {} : { fetchImpl: this.options.github.fetchImpl }),
        ...(this.options.github?.timeoutMs === undefined ? {} : { timeoutMs: this.options.github.timeoutMs }),
      })
      const latestRelease = pickLatestRelease(releases)
      const latest = latestRelease === undefined ? undefined : await this.inspectLatest(latestRelease, releases)
      const available = this.availabilityOf(latest)
      // A 2xx means the budget is back: drop any cooldown so a later limit is
      // measured from its own reset, not from a stale one.
      this.rateLimitedUntil = 0
      this.checkState = {
        at: new Date(this.now()).toISOString(),
        status: 'ok',
        error: undefined,
        available,
        latest,
      }
      this.persistCheck()
      this.maybeAutoApply()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      // Over budget is a budget outcome, not a broken channel: record when GitHub
      // says the next attempt may succeed and report it as such. A forced check
      // (the UI button) still goes out — the user asked for it explicitly.
      if (error instanceof GithubRateLimitError) {
        const until = error.resetAt ?? this.now() + RATE_LIMIT_COOLDOWN_MS_DEFAULT
        this.rateLimitedUntil = Math.max(this.rateLimitedUntil, until)
      }
      // Transient failure: keep the last good latest visible (badge stability),
      // surface the error alongside.
      this.checkState = {
        at: new Date(this.now()).toISOString(),
        status: 'error',
        error: message,
        available: this.checkState.available,
        latest: this.checkState.latest,
      }
      this.persistCheck()
      if (error instanceof GithubRateLimitError) {
        this.log('check rate limited: ' + message
          + ', next attempt after ' + new Date(this.rateLimitedUntil).toISOString())
      } else {
        this.log('check failed: ' + message)
      }
    } finally {
      this.checkInFlight = false
    }
    return this.snapshot()
  }

  /**
   * Whether a non-forced check can reuse current state: a fresh `ok` result, or
   * an active rate-limit cooldown (a known-refused budget must not be re-probed
   * on every launch).
   */
  private checkFresh(): boolean {
    if (this.now() < this.rateLimitedUntil) return true
    if (this.checkState.status !== 'ok' || this.checkState.at === undefined) return false
    const at = Date.parse(this.checkState.at)
    if (!Number.isFinite(at)) return false
    return this.now() - at < this.checkTtlMs
  }

  private buildChangelog(releases: readonly ReleaseInfo[], targetVersion: string | undefined): UpdaterChangelogEntry[] {
    // Baseline uses the version running in memory (not on-disk) so intermediate
    // background auto-installs before restart still keep their release notes.
    const baseline = this.env.familyVersion
    const targetSemver = targetVersion === undefined ? undefined : parseVersion(targetVersion)
    const seenVersions = new Set<string>()
    const sortable: Array<{ semver: SemVer; entry: UpdaterChangelogEntry }> = []
    for (const rel of releases) {
      if (rel.version === undefined || !isNewerVersion(rel.version, baseline)) continue
      const semver = parseVersion(rel.version)
      if (semver === undefined) continue
      if (targetSemver !== undefined && compareVersions(semver, targetSemver) > 0) continue
      if (seenVersions.has(rel.version)) continue
      seenVersions.add(rel.version)
      const notes = extractReleaseNotes(rel.notes)
      if (notes === '') continue
      sortable.push({
        semver,
        entry: {
          version: rel.version,
          tagName: rel.tagName,
          publishedAt: rel.publishedAt,
          notes,
          url: rel.url,
        },
      })
    }
    sortable.sort((a, b) => compareVersions(b.semver, a.semver))
    return sortable.map((item) => item.entry)
  }

  private async inspectLatest(release: ReleaseInfo, releases: readonly ReleaseInfo[]): Promise<UpdaterLatest> {
    const base = {
      version: release.version ?? '',
      tagName: release.tagName,
      name: release.name,
      notes: extractReleaseNotes(release.notes),
      url: release.url,
      publishedAt: release.publishedAt,
      changelog: this.buildChangelog(releases, release.version),
    }
    const manifestAsset = release.assets.find((asset) => asset.name === manifestAssetName(release.tagName))
    const hasPayload = release.assets.some((asset) => asset.name === payloadAssetName(release.tagName))
    if (manifestAsset === undefined || !hasPayload) {
      return { ...base, payloadAvailable: false, hostUpgradeRequired: false, requiredHostVersion: undefined }
    }
    const fetchImpl = this.options.github?.fetchImpl ?? fetch
    try {
      const manifest = parseUpdateManifest(await this.downloadText(fetchImpl, manifestAsset.url))
      if (manifest.version !== base.version || manifest.tag !== release.tagName) {
        return { ...base, payloadAvailable: false, hostUpgradeRequired: false, requiredHostVersion: undefined }
      }
      const host = this.hostCompatibility(manifest.host)
      return {
        ...base,
        payloadAvailable: host.compatible,
        hostUpgradeRequired: !host.compatible,
        requiredHostVersion: host.requiredVersion,
      }
    } catch (error) {
      this.log('manifest inspect failed: ' + (error instanceof Error ? error.message : String(error)))
      return { ...base, payloadAvailable: false, hostUpgradeRequired: false, requiredHostVersion: undefined }
    }
  }

  // ── apply ───────────────────────────────────────────────────────────────

  /** Kick off automatic incremental apply when autoInstall is enabled and target is compatible. */
  private maybeAutoApply(): void {
    if (this.disposed || !this.autoInstall) return
    if (!this.env.supported || this.env.profileRoot === undefined || this.env.packagesRoot === undefined) return
    if (this.applyInFlight || this.applyState.phase === 'running') return
    if (this.checkState.status !== 'ok') return
    const latest = this.reconcileLatest(this.checkState.latest)
    if (latest === undefined || !this.availabilityOf(latest)) return
    if (latest.hostUpgradeRequired === true || latest.payloadAvailable !== true) return
    if (this.autoApplyAttemptedVersion === latest.version) return
    this.log(`auto-update starting for ${latest.tagName}`)
    this.beginApply(latest)
  }

  private beginApply(target: UpdaterLatest): void {
    this.applyInFlight = true
    this.autoApplyAttemptedVersion = target.version
    this.applyState = {
      phase: 'running',
      step: 'prepare',
      startedAt: new Date(this.now()).toISOString(),
      finishedAt: undefined,
      targetVersion: target.version,
      updated: [],
      skippedCount: 0,
      error: undefined,
    }
    this.progress = undefined
    // Fire-and-forget: the route answers immediately, the UI polls state.
    void this.runApply(target)
      .catch((error) => {
        const message = error instanceof UpdaterError
          ? `${error.code}: ${error.message}`
          : (error instanceof Error ? error.message : String(error))
        this.log('apply failed: ' + message)
        this.applyState = { ...this.applyState, phase: 'error', step: undefined, finishedAt: new Date(this.now()).toISOString(), error: message }
      })
      .finally(() => {
        this.applyInFlight = false
        this.progress = undefined
      })
  }

  /**
   * Kick off the incremental apply pipeline. Returns immediately with the
   * running snapshot; the UI polls state. Single-flight: a second call while
   * running throws UPDATER_BUSY.
   */
  async apply(): Promise<UpdaterSnapshot> {
    if (this.applyInFlight || this.applyState.phase === 'running') {
      throw new UpdaterError('UPDATER_BUSY', 'an update is already in progress')
    }
    if (!this.env.supported || this.env.profileRoot === undefined || this.env.packagesRoot === undefined) {
      throw new UpdaterError('UPDATER_UNSUPPORTED', 'incremental update requires a desktop-seeded profile')
    }
    // available 现算而不是读上一次检查的结论：升级完成、另一路（手动换包 / 完整安装包
    // reseed）装过之后，内存与 state.json 里的 true 都已过期，照旧放行只会白下载一次
    // 同一个版本的 payload 再把 61 个包逐个体检一遍全跳过。
    const latest = this.reconcileLatest(this.checkState.latest)
    if (this.checkState.status !== 'ok' || latest === undefined || !this.availabilityOf(latest)) {
      throw new UpdaterError('UPDATER_NO_UPDATE', 'no newer release is available')
    }
    if (latest.hostUpgradeRequired === true) {
      throw new UpdaterError(
        'UPDATER_HOST_UPGRADE_REQUIRED',
        `release ${latest.tagName} requires host ${latest.requiredHostVersion ?? 'unknown'}, current host is ${this.env.hostVersion ?? 'unknown'}; download the full installer`,
      )
    }
    if (latest.payloadAvailable !== true) {
      throw new UpdaterError('UPDATER_PAYLOAD_UNAVAILABLE', 'this release does not carry the incremental payload')
    }
    this.beginApply(latest)
    return this.snapshot()
  }

  /** The full pipeline; only called via apply() (single-flight owner). */
  private async runApply(target: UpdaterLatest): Promise<void> {
    const profileRoot = this.env.profileRoot
    const packagesRoot = this.env.packagesRoot
    if (profileRoot === undefined || packagesRoot === undefined) {
      throw new UpdaterError('UPDATER_UNSUPPORTED', 'incremental update requires a desktop-seeded profile')
    }

    // 1. Fresh release lookup: assets are never persisted, and this doubles as
    //    a "still the latest" guard before bytes move.
    this.applyState = { ...this.applyState, step: 'prepare' }
    const releases = await fetchRecentReleases({
      repo: this.options.repo,
      perPage: 5,
      ...(this.options.github?.apiBase === undefined ? {} : { apiBase: this.options.github.apiBase }),
      ...(this.options.github?.fetchImpl === undefined ? {} : { fetchImpl: this.options.github.fetchImpl }),
      ...(this.options.github?.timeoutMs === undefined ? {} : { timeoutMs: this.options.github.timeoutMs }),
    })
    const release = pickLatestRelease(releases)
    if (release === undefined || release.tagName !== target.tagName) {
      throw new UpdaterError('UPDATER_STALE_TARGET', 'the target release changed; check again')
    }

    // 2. Manifest (trust anchor) → payload zip.
    const manifestAsset = release.assets.find((asset) => asset.name === manifestAssetName(release.tagName))
    if (manifestAsset === undefined) throw new UpdaterError('UPDATER_PAYLOAD_UNAVAILABLE', 'update manifest asset missing')
    const fetchImpl = this.options.github?.fetchImpl ?? fetch
    const manifest = parseUpdateManifest(await this.downloadText(fetchImpl, manifestAsset.url))
    if (manifest.version !== target.version || manifest.tag !== target.tagName) {
      throw new UpdaterError('UPDATER_MANIFEST_MISMATCH', 'manifest does not match the target release')
    }
    const host = this.hostCompatibility(manifest.host)
    if (!host.compatible) {
      throw new UpdaterError(
        'UPDATER_HOST_UPGRADE_REQUIRED',
        `release ${manifest.tag} requires host ${host.requiredVersion ?? manifest.host}, current host is ${this.env.hostVersion ?? 'unknown'}; download the full installer`,
      )
    }
    const payloadAsset = release.assets.find((asset) => asset.name === manifest.payload.file)
    if (payloadAsset === undefined) throw new UpdaterError('UPDATER_PAYLOAD_UNAVAILABLE', 'payload zip asset missing')

    // 3. Download with progress + integrity verification.
    this.applyState = { ...this.applyState, step: 'download' }
    const zipBytes = await this.downloadPayload(fetchImpl, payloadAsset, manifest)
    this.log(`payload downloaded: ${zipBytes.length} bytes, sha256 ok`)

    // 4. Unzip + structural validation (zip-slip guard, package/version cross-check).
    this.applyState = { ...this.applyState, step: 'verify' }
    this.progress = { step: 'verify', bytes: undefined, total: undefined, percent: undefined }
    const staged = this.stagePackages(zipBytes, manifest, profileRoot)

    // 5. Swap packages whose installed version differs.
    this.applyState = { ...this.applyState, step: 'install' }
    const updated: string[] = []
    let skippedCount = 0
    const swapped: Array<{ backup: string; target: string }> = []
    try {
      for (const pkg of staged) {
        // packagesRoot already ends with the @dshtrading scope: join the bare
        // package name only ("@dshtrading/base" -> node_modules/@dshtrading/base).
        const bareName = pkg.name.startsWith('@dshtrading/') ? pkg.name.slice('@dshtrading/'.length) : pkg.name
        const targetDir = path.join(packagesRoot, bareName)
        const installedVersion = this.installedVersionOf(targetDir)
        if (installedVersion === pkg.version) {
          skippedCount += 1
          continue
        }
        const backupDir = targetDir + '.updater-bak'
        rmRf(backupDir)
        if (fs.existsSync(targetDir)) {
          await renameWithRetry(targetDir, backupDir, this.log)
        }
        try {
          await renameWithRetry(pkg.dir, targetDir, this.log)
        } catch (error) {
          // Swap-in failed: put the backup back before giving up.
          if (fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
            await renameWithRetry(backupDir, targetDir, this.log).catch(() => undefined)
          }
          throw error
        }
        swapped.push({ backup: backupDir, target: targetDir })
        const appliedVersion = this.installedVersionOf(targetDir)
        if (appliedVersion !== pkg.version) {
          throw new UpdaterError('UPDATER_VERIFY_FAILED', `post-swap version mismatch for ${pkg.name}`)
        }
        updated.push(pkg.name)
        this.log(`updated ${pkg.name}: ${installedVersion} -> ${pkg.version}`)
      }
    } catch (error) {
      // Roll back every completed swap (backups are still on disk).
      for (const swap of swapped.reverse()) {
        rmRf(swap.target)
        await renameWithRetry(swap.backup, swap.target, this.log).catch(() => undefined)
      }
      if (error instanceof UpdaterError) throw error
      throw new UpdaterError('UPDATER_INSTALL_FAILED', error instanceof Error ? error.message : String(error))
    } finally {
      // Staging leftovers (skipped packages, failed run) are always garbage.
      rmRf(path.join(profileRoot, '.dshtrading-updater'))
    }

    // 6. Clean up backups of the successful swaps, finalize.
    for (const swap of swapped) rmRf(swap.backup)
    this.applyState = {
      phase: 'done',
      step: undefined,
      startedAt: this.applyState.startedAt,
      finishedAt: new Date(this.now()).toISOString(),
      targetVersion: target.version,
      updated,
      skippedCount,
      error: undefined,
    }
    this.reconcilePersistedAvailability()
    this.log(`update applied: ${updated.length} package(s) -> ${target.version} (restart to activate)`)
  }

  private installedVersionOf(packageDir: string): string {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { version?: unknown }
      return typeof manifest.version === 'string' ? manifest.version : 'unknown'
    } catch {
      return 'missing'
    }
  }

  /**
   * 磁盘上真正装着的家族版本（本包自己的 manifest）：env.familyVersion 只是宿主启动
   * 那一刻的快照，增量 apply 之后进程里仍是旧值，拿它比版本会把刚装好的那一版继续
   * 报成「有新版本」。非 profile 环境（dev checkout / 手装 headless）没有 packagesRoot，
   * 回落启动快照——那里也没有增量通道。
   */
  private installedFamilyVersion(): string {
    const packagesRoot = this.env.packagesRoot
    if (packagesRoot === undefined) return this.env.familyVersion
    const installed = this.installedVersionOf(path.join(packagesRoot, 'client-ui-updater'))
    return installed === 'unknown' || installed === 'missing' ? this.env.familyVersion : installed
  }

  /** 「发布版比磁盘上的家族版本新」——available 的唯一判据（检查、快照、apply 三处共用）。 */
  private availabilityOf(latest: UpdaterLatest | undefined): boolean {
    return latest?.version !== undefined && isNewerVersion(latest.version, this.installedFamilyVersion())
  }

  /** Unzip into a staging dir under the profile and cross-check the manifest. */
  private stagePackages(zipBytes: Uint8Array, manifest: UpdateManifest, profileRoot: string): StagedPackage[] {
    let entries: Record<string, Uint8Array>
    try {
      entries = unzipSync(zipBytes)
    } catch (error) {
      throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', 'payload zip unreadable: ' + (error instanceof Error ? error.message : String(error)))
    }
    const byPackage = new Map<string, Map<string, Uint8Array>>()
    for (const [rawName, data] of Object.entries(entries)) {
      if (rawName.endsWith('/')) continue
      const name = safeZipEntryName(rawName)
      if (name === undefined) throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `unsafe zip entry: ${rawName}`)
      const segments = name.split('/')
      // Expected layout: packages/@dshtrading/<name>/...
      if (segments[0] !== 'packages' || segments[1] !== '@dshtrading' || segments.length < 4) {
        throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `unexpected zip entry: ${name}`)
      }
      const pkgName = `@dshtrading/${segments[2]}`
      const relativePath = segments.slice(3).join('/')
      let files = byPackage.get(pkgName)
      if (files === undefined) {
        files = new Map()
        byPackage.set(pkgName, files)
      }
      files.set(relativePath, data)
    }
    for (const entry of manifest.packages) {
      if (!byPackage.has(entry.name)) {
        throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `manifest package missing from payload: ${entry.name}`)
      }
    }
    const stagingRoot = path.join(profileRoot, '.dshtrading-updater', `staging-${process.pid}-${this.now()}`)
    const staged: StagedPackage[] = []
    for (const [pkgName, files] of byPackage) {
      const manifestEntry = manifest.packages.find((item) => item.name === pkgName)
      if (manifestEntry === undefined) {
        throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `payload package missing from manifest: ${pkgName}`)
      }
      const packageJson = files.get('package.json')
      if (packageJson === undefined) {
        throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `payload package has no package.json: ${pkgName}`)
      }
      let declaredVersion: string
      try {
        declaredVersion = (JSON.parse(new TextDecoder().decode(packageJson)) as { version?: unknown }).version as string
      } catch {
        throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `payload package.json unreadable: ${pkgName}`)
      }
      if (declaredVersion !== manifestEntry.version) {
        throw new UpdaterError('UPDATER_PAYLOAD_CORRUPT', `payload version mismatch for ${pkgName}`)
      }
      const dir = path.join(stagingRoot, ...pkgName.split('/'))
      for (const [relativePath, data] of files) {
        const file = path.join(dir, ...relativePath.split('/'))
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, data)
      }
      staged.push({ name: pkgName, version: manifestEntry.version, dir })
    }
    // Deterministic apply order (stable rollback bookkeeping).
    staged.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    return staged
  }

  /** Stream the payload zip with progress; verify sha256 + byte length. */
  private async downloadPayload(
    fetchImpl: typeof fetch,
    asset: { name: string; url: string; size: number },
    manifest: UpdateManifest,
  ): Promise<Uint8Array> {
    this.progress = { step: 'download', bytes: 0, total: asset.size > 0 ? asset.size : undefined, percent: 0 }
    const chunks = await this.downloadChunks(fetchImpl, asset.url, (bytes, total) => {
      const knownTotal = total ?? (asset.size > 0 ? asset.size : undefined)
      this.progress = {
        step: 'download',
        bytes,
        total: knownTotal,
        percent: knownTotal !== undefined && knownTotal > 0 ? Math.min(99, Math.round((bytes / knownTotal) * 100)) : undefined,
      }
    })
    const payload = Buffer.concat(chunks)
    if (manifest.payload.bytes > 0 && payload.length !== manifest.payload.bytes) {
      throw new UpdaterError('UPDATER_SIZE_MISMATCH', `payload size ${payload.length} != manifest ${manifest.payload.bytes}`)
    }
    const digest = sha256Hex(payload)
    if (digest !== manifest.payload.sha256.toLowerCase()) {
      throw new UpdaterError('UPDATER_HASH_MISMATCH', 'payload sha256 mismatch')
    }
    return payload
  }

  private async downloadText(fetchImpl: typeof fetch, url: string): Promise<string> {
    const response = await fetchImpl(url, { headers: { accept: 'application/octet-stream', 'user-agent': 'dsh-trading-updater' } })
    if (!response.ok) throw new UpdaterError('UPDATER_DOWNLOAD_FAILED', `${url} -> ${response.status}`)
    return response.text()
  }

  private async downloadChunks(
    fetchImpl: typeof fetch,
    url: string,
    onProgress: (bytes: number, total: number | undefined) => void,
  ): Promise<Buffer[]> {
    const response = await fetchImpl(url, { headers: { accept: 'application/octet-stream', 'user-agent': 'dsh-trading-updater' } })
    if (!response.ok || response.body === null) {
      throw new UpdaterError('UPDATER_DOWNLOAD_FAILED', `${url} -> ${response.status}`)
    }
    const headerTotal = Number(response.headers.get('content-length') ?? '')
    const total = Number.isFinite(headerTotal) && headerTotal > 0 ? headerTotal : undefined
    const reader = response.body.getReader()
    const chunks: Buffer[] = []
    let received = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value !== undefined) {
        chunks.push(Buffer.from(value))
        received += value.byteLength
        onProgress(received, total)
      }
    }
    return chunks
  }

  // ── state I/O ───────────────────────────────────────────────────────────

  private pendingRestartVersion(): string | undefined {
    if (
      this.applyState.phase === 'done'
      && this.applyState.targetVersion !== undefined
      && isNewerVersion(this.applyState.targetVersion, this.env.familyVersion)
    ) {
      return this.applyState.targetVersion
    }
    const onDisk = this.installedFamilyVersion()
    return isNewerVersion(onDisk, this.env.familyVersion) ? onDisk : undefined
  }

  snapshot(): UpdaterSnapshot {
    const latest = this.reconcileLatest(this.checkState.latest)
    const pendingVersion = this.pendingRestartVersion()
    return {
      environment: {
        familyVersion: this.env.familyVersion,
        hostVersion: this.env.hostVersion,
        appVersion: this.env.desktopMarker?.appVersion,
        profileRoot: this.env.profileRoot,
        supported: this.env.supported,
      },
      settings: {
        autoInstall: this.autoInstall,
      },
      // available 是**推导值**，不是上一次检查的结论：它只回答「发布版比磁盘上装着的
      // 家族版本新吗」。env.familyVersion 是宿主启动那一刻的快照，增量更新（或任何
      // 原地换包）之后已经过期——照抄持久化的 true，面板就会一直挂着「发现新版本」，
      // 直到 TTL 到期重查（30min）甚至自动检查（6h）。
      check: { ...this.checkState, latest, available: this.availabilityOf(latest) },
      apply: this.applyState,
      progress: this.applyState.phase === 'running' ? this.progress : undefined,
      restartRequired: pendingVersion !== undefined,
      pendingVersion,
    }
  }

  private stateFile(): { dir: string; file: string } {
    const file = this.options.statePath
    return { dir: path.dirname(file), file }
  }

  private loadPersistedState(): { lastCheck: UpdaterCheckState; autoInstall: boolean | undefined } {
    let autoInstall: boolean | undefined = undefined
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile().file, 'utf8')) as {
        lastCheck?: UpdaterCheckState
        rateLimitedUntil?: unknown
        autoInstall?: unknown
      }
      if (typeof raw.rateLimitedUntil === 'number' && Number.isFinite(raw.rateLimitedUntil) && raw.rateLimitedUntil > 0) {
        this.rateLimitedUntil = raw.rateLimitedUntil
      }
      if (typeof raw.autoInstall === 'boolean') {
        autoInstall = raw.autoInstall
      }
      const lastCheck = raw.lastCheck
      if (lastCheck !== undefined && typeof lastCheck === 'object' && 'status' in lastCheck) {
        return {
          autoInstall,
          lastCheck: {
            at: lastCheck.at,
            status: lastCheck.status,
            error: lastCheck.error,
            available: lastCheck.available === true,
            latest: lastCheck.latest,
          },
        }
      }
    } catch {
      // First run or unreadable state — idle.
    }
    return {
      autoInstall,
      lastCheck: { at: undefined, status: 'idle', error: undefined, available: false, latest: undefined },
    }
  }

  private persistCheck(): void {
    const { dir, file } = this.stateFile()
    try {
      fs.mkdirSync(dir, { recursive: true })
      const state: PersistedState = {
        version: 1,
        lastCheck: this.checkState,
        autoInstall: this.autoInstall,
        ...(this.rateLimitedUntil > 0 ? { rateLimitedUntil: this.rateLimitedUntil } : {}),
      }
      // Atomic-ish write: temp file + rename (partial writes never win).
      const tmp = file + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n')
      fs.renameSync(tmp, file)
    } catch (error) {
      this.log('state persist failed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
}
