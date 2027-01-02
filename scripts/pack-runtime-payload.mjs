#!/usr/bin/env node
/**
 * Pack per-platform pruned runtime overlay tarballs for cross-host in-app upgrades.
 *
 * Output (into desktop/dist/):
 *   runtime-update-<tag>-<platform>.tar.gz  pruned host/ + profile-trading/ + VERSION.json
 *   runtime-meta-<tag>-<platform>.json      sidecar descriptor merged into updates-manifest-v2-<tag>.json
 *
 * Usage:
 *   UPDATE_TAG=v0.13.0 TARGET_PLATFORMS=darwin-arm64,darwin-x64 node scripts/pack-runtime-payload.mjs
 */
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { prune, UNUSED_DSH_BUILTIN_PACKAGES } from '../desktop/scripts/prune-mygo-payload.mjs'
import { resolveBundledHost } from './pack-update-payload.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const DEFAULT_RUNTIME_ROOT = path.join(ROOT, 'desktop', 'resources', 'runtime')
const DEFAULT_DIST_DIR = path.join(ROOT, 'desktop', 'dist')
const DEFAULT_HOST_MANIFEST = path.join(ROOT, 'desktop', 'runtime', 'host', 'package.json')
const ALLOWED_PLATFORMS = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64'])
const TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/
const NODE_VER_RE = /^v?(\d+)\.(\d+)\.(\d+)/

const require = createRequire(import.meta.url)
const { computeRuntimeCompat, profileSeedFingerprint } = require('../desktop/src/runtime.cjs')

const tarSpawnOptions = {
  env: { ...process.env, COPYFILE_DISABLE: '1' },
  shell: process.platform === 'win32',
  maxBuffer: 16 * 1024 * 1024,
}

export function sha256FileSync(filePath) {
  const hash = createHash('sha256')
  const fd = fs.openSync(filePath, 'r')
  const chunk = Buffer.allocUnsafe(1024 * 1024)
  let total = 0
  try {
    for (;;) {
      const n = fs.readSync(fd, chunk, 0, chunk.length, null)
      if (n === 0) break
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n))
      total += n
    }
  } finally {
    fs.closeSync(fd)
  }
  return { sha256: hash.digest('hex'), bytes: total }
}

function assertNoSymlinks(rootDir) {
  const offenders = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isSymbolicLink()) offenders.push(path.relative(rootDir, full))
      else if (entry.isDirectory()) walk(full)
    }
  }
  walk(rootDir)
  if (offenders.length > 0) {
    throw new Error('runtime overlay payload contains symlinks: ' + offenders.slice(0, 5).join(', '))
  }
}

function readNodeVersionForTarget(runtimeRoot, platform) {
  const candidates = [
    path.join(runtimeRoot, `node-${platform}`, '.node-version'),
    path.join(runtimeRoot, 'node', '.node-version'),
  ]
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue
    const raw = fs.readFileSync(file, 'utf8').trim()
    const match = NODE_VER_RE.exec(raw)
    if (match) {
      return {
        nodeVersion: raw.startsWith('v') ? raw : `v${raw}`,
        nodeMajor: Number(match[1]),
        minNode: `${match[1]}.0.0`,
      }
    }
  }
  throw new Error(`missing valid .node-version for ${platform} under ${runtimeRoot}`)
}

function deriveMinNode(hostDir, nodeMajor, fallbackMinNode) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(hostDir, 'node_modules', '@deepseek-ai', 'dsh', 'package.json'), 'utf8'))
    const range = typeof pkg?.engines?.node === 'string' ? pkg.engines.node : ''
    const re = new RegExp(`(?:>=|\\^)\\s*v?(${nodeMajor}\\.\\d+\\.\\d+)`)
    const match = re.exec(range)
    if (match) return match[1]
  } catch {}
  return fallbackMinNode
}

export function packRuntimePayload(options = {}) {
  const tag = String(options.tag ?? '').trim()
  const tagMatch = TAG_RE.exec(tag)
  if (!tagMatch) throw new Error(`UPDATE_TAG must be vX.Y.Z, got: "${tag}"`)
  const version = tagMatch[1]

  const targets = (Array.isArray(options.targets)
    ? options.targets
    : String(options.targets ?? '').split(',')
  ).map((t) => String(t).trim()).filter(Boolean)
  if (targets.length === 0) throw new Error('at least one target platform is required (e.g. darwin-arm64,darwin-x64 or win32-x64)')
  for (const target of targets) {
    if (!ALLOWED_PLATFORMS.has(target)) {
      throw new Error(`unsupported runtime target "${target}"; allowed: ${[...ALLOWED_PLATFORMS].join(', ')}`)
    }
  }

  const runtimeRoot = path.resolve(options.runtimeRoot ?? DEFAULT_RUNTIME_ROOT)
  const distDir = path.resolve(options.distDir ?? DEFAULT_DIST_DIR)
  const hostManifest = path.resolve(options.hostManifest ?? DEFAULT_HOST_MANIFEST)
  const versionFile = path.join(runtimeRoot, 'VERSION.json')
  const host = resolveBundledHost(hostManifest, versionFile)

  for (const req of ['host', 'profile-trading', 'VERSION.json']) {
    if (!fs.existsSync(path.join(runtimeRoot, req))) {
      throw new Error(`staged runtime payload missing ${req} under ${runtimeRoot}`)
    }
  }
  const sourceStamp = JSON.parse(fs.readFileSync(versionFile, 'utf8'))
  fs.mkdirSync(distDir, { recursive: true })

  const results = []
  for (const platform of targets) {
    const nodeInfo = options.nodeVersion !== undefined
      ? (() => {
          const m = NODE_VER_RE.exec(String(options.nodeVersion).trim())
          if (!m) throw new Error(`invalid nodeVersion: ${options.nodeVersion}`)
          return {
            nodeVersion: String(options.nodeVersion).trim().startsWith('v') ? String(options.nodeVersion).trim() : `v${String(options.nodeVersion).trim()}`,
            nodeMajor: Number(m[1]),
            minNode: options.minNode ?? `${m[1]}.0.0`,
          }
        })()
      : readNodeVersionForTarget(runtimeRoot, platform)

    const staging = fs.mkdtempSync(path.join(os.tmpdir(), `runtime-overlay-${platform}-`))
    try {
      const skipPrune = options.skipPrune === true
      const stagedHost = skipPrune ? path.join(runtimeRoot, 'host') : path.join(staging, 'host')
      const stagedProfile = skipPrune ? path.join(runtimeRoot, 'profile-trading') : path.join(staging, 'profile-trading')
      if (!skipPrune) {
        fs.cpSync(path.join(runtimeRoot, 'host'), stagedHost, { recursive: true, dereference: true })
        fs.cpSync(path.join(runtimeRoot, 'profile-trading'), stagedProfile, { recursive: true, dereference: true })
        fs.copyFileSync(versionFile, path.join(staging, 'VERSION.json'))
        prune({ root: staging, platform })
      }

      const hostBin = path.join(stagedHost, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
      if (!fs.existsSync(hostBin)) throw new Error(`pruned runtime missing host entrypoint: ${hostBin}`)
      if (!fs.existsSync(path.join(stagedProfile, 'package.json'))) throw new Error('pruned runtime missing profile-trading/package.json')
      assertNoSymlinks(stagedHost)
      assertNoSymlinks(stagedProfile)

      const runtimeCompat = computeRuntimeCompat({
        host,
        profileDir: stagedProfile,
        prunedBuiltins: UNUSED_DSH_BUILTIN_PACKAGES,
      })
      if (typeof sourceStamp?.runtimeCompat === 'string' && sourceStamp.runtimeCompat.trim() !== '') {
        const expectedCompat = sourceStamp.runtimeCompat.trim().toLowerCase()
        if (expectedCompat !== runtimeCompat) {
          throw new Error(`runtime VERSION.json runtimeCompat drift: ${expectedCompat} != ${runtimeCompat}`)
        }
      }

      const minNode = options.minNode ?? deriveMinNode(stagedHost, nodeInfo.nodeMajor, nodeInfo.minNode)
      const nextStamp = {
        ...sourceStamp,
        node: nodeInfo.nodeVersion,
        host,
        runtimeCompat,
        profileHash: profileSeedFingerprint(stagedProfile),
      }
      fs.writeFileSync(path.join(staging, 'VERSION.json'), JSON.stringify(nextStamp, null, 2) + '\n')

      const archiveName = `runtime-update-${tag}-${platform}.tar.gz`
      const archivePath = path.join(distDir, archiveName)
      fs.rmSync(archivePath, { force: true })
      const tarArgs = skipPrune
        ? ['-czf', archivePath, '-C', runtimeRoot, 'host', 'profile-trading', '-C', staging, 'VERSION.json']
        : ['-czf', archivePath, '-C', staging, 'host', 'profile-trading', 'VERSION.json']
      execFileSync('tar', tarArgs, tarSpawnOptions)

      const { sha256, bytes } = sha256FileSync(archivePath)
      const meta = {
        schema: 1,
        version,
        tag,
        host,
        runtimeCompat,
        platform,
        nodeVersion: nodeInfo.nodeVersion,
        nodeMajor: nodeInfo.nodeMajor,
        minNode,
        file: archiveName,
        sha256,
        bytes,
      }
      const metaName = `runtime-meta-${tag}-${platform}.json`
      const metaPath = path.join(distDir, metaName)
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n')

      console.log(`[pack-runtime-payload] ${archiveName}: ${bytes} bytes, host ${host}, node ${nodeInfo.nodeVersion} (sha256 ${sha256.slice(0, 12)}…)`)
      results.push({ platform, archivePath, metaPath, meta })
    } finally {
      fs.rmSync(staging, { recursive: true, force: true })
    }
  }
  return results
}

function parseArgs(argv) {
  const opts = {
    tag: process.env.UPDATE_TAG ?? '',
    targets: process.env.TARGET_PLATFORMS ?? '',
  }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    if (flag === '--skip-prune') { opts.skipPrune = true; continue }
    const val = argv[i + 1]
    if (flag === '--tag' && val !== undefined) { opts.tag = val; i += 1 }
    else if (flag === '--targets' && val !== undefined) { opts.targets = val; i += 1 }
    else if (flag === '--runtime-root' && val !== undefined) { opts.runtimeRoot = val; i += 1 }
    else if (flag === '--dist-dir' && val !== undefined) { opts.distDir = val; i += 1 }
    else if (flag === '--host-manifest' && val !== undefined) { opts.hostManifest = val; i += 1 }
    else throw new Error('unknown or incomplete flag: ' + flag)
  }
  return opts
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
    packRuntimePayload(parseArgs(process.argv.slice(2)))
  } catch (error) {
    console.error('[pack-runtime-payload] ' + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  }
}
