/**
 * Streaming download, tar-slip-safe extraction, verification, and atomic
 * activation for cross-host runtime overlay updates (<dshHome>/runtime/).
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { RuntimeManifestBlock, RuntimeTargetPayload } from './github.ts'
import { compareVersions, parseVersion } from './semver.ts'

const execFileAsync = promisify(execFile)

export const OVERLAY_SCHEMA = 1
export const OVERLAY_RELEASES_DIR = 'releases'
export const OVERLAY_ACTIVE_FILE = 'active.json'
const ALLOWED_TOP_ENTRIES = new Set(['host', 'profile-trading', 'VERSION.json'])
const NODE_TRIPLE_RE = /^v?(\d+\.\d+\.\d+)/
const WIN_DRIVE_RE = /^[a-zA-Z]:/

export interface StoredOverlayEntry {
  version: string
  tag: string
  host: string
  runtimeCompat?: string | undefined
  nodeMajor: number
  minNode?: string | undefined
  runtimeDir: string
  status: 'pending' | 'verified'
  bootAttempts: number
  installedAt: string
}

export interface PendingOverlayInfo {
  version: string
  host: string
  runtimeCompat?: string | undefined
}

export interface ActiveOverlayRecord extends StoredOverlayEntry {
  schema: 1
  previous?: StoredOverlayEntry | undefined
}

export type OverlayErrorFactory = (code: string, message: string) => Error

function tarBinary(): string {
  return process.platform === 'win32' ? 'tar.exe' : 'tar'
}

export function isNodeCompatibleForRuntime(
  nodeVersion: string | undefined,
  nodeMajor: number,
  minNode?: string,
): boolean {
  if (typeof nodeVersion !== 'string') return false
  const tripleMatch = NODE_TRIPLE_RE.exec(nodeVersion.trim())
  const triple = tripleMatch?.[1]
  if (triple === undefined) return false
  const parsed = parseVersion(triple)
  if (!parsed || !Number.isInteger(nodeMajor) || nodeMajor <= 0 || parsed.major !== nodeMajor) return false
  if (minNode !== undefined && minNode.trim() !== '') {
    const minParsed = parseVersion(minNode.trim())
    if (!minParsed || compareVersions(parsed, minParsed) < 0) return false
  }
  return true
}

export function readPendingOverlay(overlayDir: string | undefined): PendingOverlayInfo | undefined {
  if (overlayDir === undefined) return undefined
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(overlayDir, OVERLAY_ACTIVE_FILE), 'utf8')) as Partial<ActiveOverlayRecord>
    if (raw.schema === OVERLAY_SCHEMA && raw.status === 'pending' && typeof raw.version === 'string' && parseVersion(raw.version)) {
      const runtimeCompat = typeof raw.runtimeCompat === 'string' && raw.runtimeCompat.trim() !== ''
        ? raw.runtimeCompat.trim().toLowerCase()
        : undefined
      return {
        version: raw.version,
        host: typeof raw.host === 'string' ? raw.host : '',
        ...(runtimeCompat !== undefined ? { runtimeCompat } : {}),
      }
    }
  } catch {}
  return undefined
}

export function readPendingOverlayVersion(overlayDir: string | undefined): string | undefined {
  return readPendingOverlay(overlayDir)?.version
}

export async function downloadRuntimeArchive(options: {
  fetchImpl: typeof fetch
  asset: { name: string; url: string; size: number }
  target: RuntimeTargetPayload
  destPath: string
  onProgress: (bytes: number, total: number | undefined, percent: number | undefined) => void
  makeError: OverlayErrorFactory
}): Promise<void> {
  const { fetchImpl, asset, target, destPath, onProgress, makeError } = options
  const totalHint = target.bytes > 0 ? target.bytes : (asset.size > 0 ? asset.size : undefined)
  onProgress(0, totalHint, 0)
  const response = await fetchImpl(asset.url, { headers: { accept: 'application/octet-stream', 'user-agent': 'dsh-trading-updater' } })
  if (!response.ok || !response.body) {
    throw makeError('UPDATER_DOWNLOAD_FAILED', `${asset.url} -> ${response.status}`)
  }
  const hdr = Number(response.headers.get('content-length') ?? '')
  const total = (Number.isFinite(hdr) && hdr > 0 ? hdr : undefined) ?? totalHint

  fs.mkdirSync(path.dirname(destPath), { recursive: true })
  const out = fs.createWriteStream(destPath)
  const hash = createHash('sha256')
  const reader = response.body.getReader()
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const chunk = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      hash.update(chunk)
      bytes += chunk.byteLength
      if (!out.write(chunk)) {
        await new Promise<void>((resolve, reject) => {
          out.once('drain', resolve)
          out.once('error', reject)
        })
      }
      onProgress(bytes, total, total ? Math.min(99, Math.round((bytes / total) * 100)) : undefined)
    }
    await new Promise<void>((resolve, reject) => {
      out.once('finish', resolve)
      out.once('error', reject)
      out.end()
    })
  } catch (error) {
    out.destroy()
    fs.rmSync(destPath, { force: true })
    throw error
  }

  if (target.bytes > 0 && bytes !== target.bytes) {
    fs.rmSync(destPath, { force: true })
    throw makeError('UPDATER_SIZE_MISMATCH', `runtime archive size ${bytes} != manifest ${target.bytes}`)
  }
  const actualSha = hash.digest('hex')
  if (actualSha !== target.sha256.toLowerCase()) {
    fs.rmSync(destPath, { force: true })
    throw makeError('UPDATER_HASH_MISMATCH', 'runtime archive sha256 mismatch')
  }
}

export function validateTarEntryName(rawName: string): boolean {
  const norm = rawName.trim().replaceAll('\\', '/').replace(/^\.\//, '')
  if (norm === '' || norm === '.') return true
  if (norm.startsWith('/') || WIN_DRIVE_RE.test(norm)) return false
  const segs = norm.split('/').filter((s) => s !== '')
  if (segs.length === 0) return true
  if (segs.some((s) => s === '..')) return false
  return ALLOWED_TOP_ENTRIES.has(segs[0]!)
}

function findFirstSymlink(rootDir: string): string | undefined {
  const walk = (dir: string): string | undefined => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) return path.relative(rootDir, full)
      if (entry.isDirectory()) {
        const nested = walk(full)
        if (nested !== undefined) return nested
      }
    }
    return undefined
  }
  return walk(rootDir)
}

export async function extractAndVerifyRuntimeArchive(options: {
  archivePath: string
  stagingDir: string
  expectedHost: string
  expectedRuntimeCompat?: string | undefined
  makeError: OverlayErrorFactory
}): Promise<void> {
  const { archivePath, stagingDir, expectedHost, expectedRuntimeCompat, makeError } = options
  let listing: string
  try {
    const res = await execFileAsync(tarBinary(), ['-tzf', archivePath], { maxBuffer: 64 * 1024 * 1024 })
    listing = String(res.stdout)
  } catch (error) {
    throw makeError('UPDATER_PAYLOAD_CORRUPT', 'runtime archive unreadable: ' + (error instanceof Error ? error.message : String(error)))
  }

  const lines = listing.split(/\r?\n/).filter((l) => l.trim() !== '')
  if (lines.length === 0) {
    throw makeError('UPDATER_PAYLOAD_CORRUPT', 'runtime archive is empty')
  }
  for (const line of lines) {
    if (!validateTarEntryName(line)) {
      throw makeError('UPDATER_PAYLOAD_CORRUPT', `unsafe or unexpected runtime archive entry: ${line}`)
    }
  }

  fs.mkdirSync(stagingDir, { recursive: true })
  try {
    await execFileAsync(tarBinary(), ['-xzf', archivePath, '-C', stagingDir], { maxBuffer: 16 * 1024 * 1024 })
  } catch (error) {
    throw makeError('UPDATER_PAYLOAD_CORRUPT', 'runtime archive extraction failed: ' + (error instanceof Error ? error.message : String(error)))
  }

  const hostBin = path.join(stagingDir, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
  const seedManifest = path.join(stagingDir, 'profile-trading', 'package.json')
  const versionFile = path.join(stagingDir, 'VERSION.json')
  if (!fs.existsSync(hostBin) || !fs.statSync(hostBin).isFile()) {
    throw makeError('UPDATER_PAYLOAD_CORRUPT', 'runtime archive missing host entrypoint')
  }
  if (!fs.existsSync(seedManifest) || !fs.statSync(seedManifest).isFile()) {
    throw makeError('UPDATER_PAYLOAD_CORRUPT', 'runtime archive missing profile-trading/package.json')
  }
  let stampHost: unknown
  let stampCompat: unknown
  try {
    const stamp = JSON.parse(fs.readFileSync(versionFile, 'utf8')) as { host?: unknown; runtimeCompat?: unknown }
    stampHost = stamp.host
    stampCompat = stamp.runtimeCompat
  } catch {
    throw makeError('UPDATER_PAYLOAD_CORRUPT', 'runtime archive VERSION.json unreadable')
  }
  if (typeof stampHost !== 'string' || stampHost.trim() !== expectedHost.trim()) {
    throw makeError('UPDATER_PAYLOAD_CORRUPT', `runtime archive host mismatch: ${String(stampHost)} != ${expectedHost}`)
  }
  if (expectedRuntimeCompat !== undefined) {
    if (typeof stampCompat !== 'string' || stampCompat.trim().toLowerCase() !== expectedRuntimeCompat.toLowerCase()) {
      throw makeError('UPDATER_PAYLOAD_CORRUPT', `runtime archive runtimeCompat mismatch: ${String(stampCompat)} != ${expectedRuntimeCompat}`)
    }
  }
  for (const tree of ['host', 'profile-trading']) {
    const link = findFirstSymlink(path.join(stagingDir, tree))
    if (link !== undefined) {
      throw makeError('UPDATER_PAYLOAD_CORRUPT', `runtime archive contains symlink: ${tree}/${link}`)
    }
  }
}

export async function activateStagedRuntimeOverlay(options: {
  overlayDir: string
  stagingDir: string
  version: string
  tag: string
  host: string
  runtimeCompat?: string | undefined
  runtime: RuntimeManifestBlock
  now: () => number
  renameWithRetry: (from: string, to: string) => Promise<void>
}): Promise<ActiveOverlayRecord> {
  const { overlayDir, stagingDir, version, tag, host, runtimeCompat, runtime, now, renameWithRetry } = options
  const releasesRoot = path.join(overlayDir, OVERLAY_RELEASES_DIR)
  fs.mkdirSync(releasesRoot, { recursive: true })
  const runtimeDir = `${OVERLAY_RELEASES_DIR}/${tag}`
  const targetDir = path.join(releasesRoot, tag)
  const backupDir = `${targetDir}.updater-bak`
  fs.rmSync(backupDir, { recursive: true, force: true })
  const hadExisting = fs.existsSync(targetDir)
  if (hadExisting) await renameWithRetry(targetDir, backupDir)
  try {
    await renameWithRetry(stagingDir, targetDir)
  } catch (error) {
    if (hadExisting && fs.existsSync(backupDir) && !fs.existsSync(targetDir)) {
      await renameWithRetry(backupDir, targetDir).catch(() => undefined)
    }
    throw error
  }
  fs.rmSync(backupDir, { recursive: true, force: true })

  let previous: StoredOverlayEntry | undefined
  try {
    const existing = JSON.parse(fs.readFileSync(path.join(overlayDir, OVERLAY_ACTIVE_FILE), 'utf8')) as Partial<ActiveOverlayRecord>
    if (
      existing.schema === OVERLAY_SCHEMA
      && existing.status === 'verified'
      && typeof existing.version === 'string'
      && typeof existing.tag === 'string'
      && typeof existing.host === 'string'
      && typeof existing.nodeMajor === 'number'
      && typeof existing.runtimeDir === 'string'
      && existing.runtimeDir !== runtimeDir
    ) {
      previous = {
        version: existing.version,
        tag: existing.tag,
        host: existing.host,
        ...(typeof existing.runtimeCompat === 'string' && existing.runtimeCompat.trim() !== ''
          ? { runtimeCompat: existing.runtimeCompat.trim().toLowerCase() }
          : {}),
        nodeMajor: existing.nodeMajor,
        ...(typeof existing.minNode === 'string' ? { minNode: existing.minNode } : {}),
        runtimeDir: existing.runtimeDir,
        status: 'verified',
        bootAttempts: 0,
        installedAt: typeof existing.installedAt === 'string' ? existing.installedAt : new Date(now()).toISOString(),
      }
    }
  } catch {}

  const record: ActiveOverlayRecord = {
    schema: OVERLAY_SCHEMA,
    version,
    tag,
    host,
    ...(runtimeCompat !== undefined ? { runtimeCompat: runtimeCompat.trim().toLowerCase() } : {}),
    nodeMajor: runtime.nodeMajor,
    ...(runtime.minNode !== undefined ? { minNode: runtime.minNode } : {}),
    runtimeDir,
    status: 'pending',
    bootAttempts: 0,
    installedAt: new Date(now()).toISOString(),
    ...(previous !== undefined ? { previous } : {}),
  }

  const activePath = path.join(overlayDir, OVERLAY_ACTIVE_FILE)
  const tmpPath = `${activePath}.tmp-${process.pid}-${now()}`
  fs.writeFileSync(tmpPath, JSON.stringify(record, null, 2) + '\n')
  fs.renameSync(tmpPath, activePath)
  return record
}
