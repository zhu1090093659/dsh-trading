#!/usr/bin/env node
/**
 * Pack the incremental update payload attached to desktop releases.
 *
 * Input: the vendor tarballs pnpm packed during prepare-runtime
 * (desktop/runtime/profile-trading/vendor/*.tgz) — the exact bytes the
 * release pipeline ships inside the installers, so the payload can never
 * drift from the tagged family version.
 *
 * Output (into desktop/dist/, picked up by the desktop-release upload step):
 *   trading-update-<tag>.zip        packages/@dshtrading/<name>/... (extracted
 *                                   package content, NOT tarballs — the
 *                                   updater unzips with fflate and never
 *                                   parses tar on the host)
 *   updates-manifest-v2-<tag>.json  trust anchor (schema 2): bundled host cohort
 *                                   (@deepseek-ai/dsh@<version>) + payload
 *                                   sha256/bytes + per-package versions
 *
 * Usage (desktop-release workflow): UPDATE_TAG=v0.2.0 node scripts/pack-update-payload.mjs
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_VENDOR_DIR = path.join(ROOT, 'desktop', 'runtime', 'profile-trading', 'vendor')
const DEFAULT_DIST_DIR = path.join(ROOT, 'desktop', 'dist')
const DEFAULT_HOST_MANIFEST = path.join(ROOT, 'desktop', 'runtime', 'host', 'package.json')
const DEFAULT_RUNTIME_VERSION_FILE = path.join(ROOT, 'desktop', 'resources', 'runtime', 'VERSION.json')
const SCOPE = '@dshtrading'
const HOST_PACKAGE = '@deepseek-ai/dsh'
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/
const SHA256_RE = /^[0-9a-f]{64}$/i
// fflate resolves inside the updater package (its runtime dependency), not at
// the repo root (pnpm strict layout). Load lazily so callers importing only
// resolveBundledHost work without node_modules installed.
function loadZipSync() {
  const requireFromUpdater = createRequire(path.join(ROOT, 'packages', 'client-ui-updater', 'package.json'))
  return requireFromUpdater('fflate').zipSync
}

/** Windows resolves tar through System32; args are fixed constants — shell only on win32. */
const spawnOptions = { env: { ...process.env }, shell: process.platform === 'win32' }

function tarballPackageJson(tgzPath) {
  const text = execFileSync('tar', ['-xOzf', tgzPath, 'package/package.json'], {
    ...spawnOptions,
    maxBuffer: 4 * 1024 * 1024,
  })
  return JSON.parse(String(text))
}

function readDirFiles(rootDir, base = rootDir, into = {}) {
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const full = path.join(rootDir, entry.name)
    if (entry.isDirectory()) readDirFiles(full, base, into)
    else if (entry.isFile()) {
      const key = path.relative(base, full).split(path.sep).join('/')
      into[key] = new Uint8Array(fs.readFileSync(full))
    }
  }
  return into
}

/** Resolve and validate the pinned `@deepseek-ai/dsh@<version>` string for this build. */
export function resolveBundledHost(hostManifestPath = DEFAULT_HOST_MANIFEST, runtimeVersionFile = DEFAULT_RUNTIME_VERSION_FILE) {
  if (!fs.existsSync(hostManifestPath)) {
    throw new Error(`host manifest missing: ${hostManifestPath}`)
  }
  const hostManifest = JSON.parse(fs.readFileSync(hostManifestPath, 'utf8'))
  const rawVersion = hostManifest?.dependencies?.[HOST_PACKAGE]
  if (typeof rawVersion !== 'string' || !SEMVER_RE.test(rawVersion.trim())) {
    throw new Error(`desktop host pin ${HOST_PACKAGE} must be an exact semver, got: ${JSON.stringify(rawVersion)}`)
  }
  const host = `${HOST_PACKAGE}@${rawVersion.trim()}`
  if (runtimeVersionFile !== undefined && fs.existsSync(runtimeVersionFile)) {
    const stamp = JSON.parse(fs.readFileSync(runtimeVersionFile, 'utf8'))
    if (typeof stamp?.host === 'string' && stamp.host.trim() !== '' && stamp.host.trim() !== host) {
      throw new Error(`runtime VERSION.json host drift: ${stamp.host} != ${host}`)
    }
  }
  return host
}

/** Resolve and validate the optional platform-independent runtimeCompat SHA-256 from VERSION.json. */
export function resolveRuntimeCompat(runtimeVersionFile = DEFAULT_RUNTIME_VERSION_FILE) {
  if (runtimeVersionFile === undefined || !fs.existsSync(runtimeVersionFile)) return undefined
  const stamp = JSON.parse(fs.readFileSync(runtimeVersionFile, 'utf8'))
  if (stamp?.runtimeCompat === undefined) return undefined
  if (typeof stamp.runtimeCompat !== 'string' || !SHA256_RE.test(stamp.runtimeCompat.trim())) {
    throw new Error(`runtime VERSION.json runtimeCompat malformed: ${JSON.stringify(stamp.runtimeCompat)}`)
  }
  return stamp.runtimeCompat.trim().toLowerCase()
}

/** Build the zip payload + schema-2 manifest in distDir. */
export function packUpdatePayload(options = {}) {
  const tag = String(options.tag ?? '').trim()
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(tag)) {
    throw new Error(`UPDATE_TAG must be vX.Y.Z, got: "${tag}"`)
  }
  const version = tag.slice(1)
  const vendorDir = options.vendorDir ?? DEFAULT_VENDOR_DIR
  const distDir = options.distDir ?? DEFAULT_DIST_DIR
  const runtimeVersionFile = options.runtimeVersionFile ?? DEFAULT_RUNTIME_VERSION_FILE
  const host = resolveBundledHost(options.hostManifest ?? DEFAULT_HOST_MANIFEST, runtimeVersionFile)
  let runtimeCompat
  if (options.runtimeCompat !== undefined) {
    if (typeof options.runtimeCompat !== 'string' || !SHA256_RE.test(options.runtimeCompat.trim())) {
      throw new Error(`options.runtimeCompat malformed: ${JSON.stringify(options.runtimeCompat)}`)
    }
    runtimeCompat = options.runtimeCompat.trim().toLowerCase()
  } else {
    runtimeCompat = resolveRuntimeCompat(runtimeVersionFile)
  }

  if (!fs.existsSync(vendorDir)) {
    throw new Error(`vendor dir missing: ${vendorDir} (run desktop prepare-runtime first)`)
  }
  const tarballs = fs.readdirSync(vendorDir).filter((name) => name.endsWith('.tgz')).sort()
  if (tarballs.length === 0) throw new Error('no vendor tarballs found')

  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'update-payload-'))
  const zipEntries = {}
  const packages = []
  try {
    for (const file of tarballs) {
      const tgzPath = path.join(vendorDir, file)
      const manifest = tarballPackageJson(tgzPath)
      if (typeof manifest.name !== 'string' || !manifest.name.startsWith(SCOPE + '/')) {
        throw new Error(`unexpected package name in ${file}: ${manifest.name}`)
      }
      if (manifest.version !== version) {
        throw new Error(`version mismatch: ${manifest.name}@${manifest.version} != release ${version} (rerun the version bump)`)
      }
      const bare = manifest.name.slice(SCOPE.length + 1)
      const dest = path.join(staging, 'packages', SCOPE, bare)
      fs.mkdirSync(dest, { recursive: true })
      execFileSync('tar', ['-xzf', tgzPath, '-C', dest, '--strip-components=1'], { ...spawnOptions, maxBuffer: 16 * 1024 * 1024 })
      packages.push({ name: manifest.name, version: manifest.version })
    }

    // Deterministic zip: walk the staged tree, '/'-separated entry names.
    Object.assign(zipEntries, readDirFiles(staging))

    fs.mkdirSync(distDir, { recursive: true })
    const payloadName = `trading-update-${tag}.zip`
    const payloadPath = path.join(distDir, payloadName)
    const zipped = loadZipSync()(zipEntries)
    fs.writeFileSync(payloadPath, zipped)
    const sha256 = createHash('sha256').update(zipped).digest('hex')

    const manifestName = `updates-manifest-v2-${tag}.json`
    const manifest = {
      schema: 2,
      version,
      tag,
      host,
      ...(runtimeCompat !== undefined ? { runtimeCompat } : {}),
      generatedAt: new Date().toISOString(),
      payload: { file: payloadName, sha256, bytes: zipped.length },
      packages: packages.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
    }
    const manifestPath = path.join(distDir, manifestName)
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')

    console.log(`[pack-update-payload] ${manifestName}: ${packages.length} packages, host ${host}, payload ${payloadName} ${zipped.length} bytes (sha256 ${sha256.slice(0, 12)}…)`)
    return { manifest, manifestPath, payloadPath }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true })
  }
}

function isEntryPoint() {
  const entry = process.argv[1]
  if (entry === undefined) return false
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  try {
    packUpdatePayload({ tag: process.env.UPDATE_TAG ?? '' })
  } catch (error) {
    console.error('[pack-update-payload] ' + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  }
}
