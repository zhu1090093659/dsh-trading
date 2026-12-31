#!/usr/bin/env node
/**
 * Merge per-platform runtime-meta-<tag>-<platform>.json descriptors into
 * updates-manifest-v2-<tag>.json, verify archive hashes/sizes on disk, and
 * remove the temporary sidecar meta files before SHA256SUMS + release upload.
 */
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

// Keep zero workspace/third-party imports: github-release runs without `pnpm install`.
const SHA256_RE = /^[0-9a-f]{64}$/i

function sha256FileSync(filePath) {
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

export function mergeRuntimeManifests({ dir, tag, requireTargets = [] }) {
  const distDir = path.resolve(dir)
  const cleanTag = String(tag ?? '').trim()
  if (!/^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(cleanTag)) {
    throw new Error(`tag must be vX.Y.Z, got: "${cleanTag}"`)
  }
  const manifestPath = path.join(distDir, `updates-manifest-v2-${cleanTag}.json`)
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`base update manifest missing: ${manifestPath}`)
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
  if (manifest.schema !== 2 || manifest.tag !== cleanTag) {
    throw new Error(`unexpected manifest header in ${manifestPath}`)
  }
  let manifestRuntimeCompat
  if (manifest.runtimeCompat !== undefined) {
    if (typeof manifest.runtimeCompat !== 'string' || !SHA256_RE.test(manifest.runtimeCompat.trim())) {
      throw new Error(`malformed runtimeCompat in ${manifestPath}`)
    }
    manifestRuntimeCompat = manifest.runtimeCompat.trim().toLowerCase()
  }

  const metaPrefix = `runtime-meta-${cleanTag}-`
  const metaFiles = fs.readdirSync(distDir)
    .filter((name) => name.startsWith(metaPrefix) && name.endsWith('.json'))
    .sort()

  const targets = {}
  let nodeVersion
  let nodeMajor
  let minNode
  let runtimeCompat
  let sawMeta = false

  for (const metaName of metaFiles) {
    const metaPath = path.join(distDir, metaName)
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
    if (meta.schema !== 1 || meta.tag !== manifest.tag || meta.version !== manifest.version || meta.host !== manifest.host) {
      throw new Error(`runtime meta header mismatch in ${metaName}`)
    }
    if (typeof meta.platform !== 'string' || !meta.platform) {
      throw new Error(`runtime meta missing platform in ${metaName}`)
    }
    if (typeof meta.file !== 'string' || !meta.file) {
      throw new Error(`runtime meta missing file in ${metaName}`)
    }
    let metaRuntimeCompat
    if (meta.runtimeCompat !== undefined) {
      if (typeof meta.runtimeCompat !== 'string' || !SHA256_RE.test(meta.runtimeCompat.trim())) {
        throw new Error(`malformed runtimeCompat in ${metaName}`)
      }
      metaRuntimeCompat = meta.runtimeCompat.trim().toLowerCase()
    }
    if (!sawMeta) {
      runtimeCompat = metaRuntimeCompat
      sawMeta = true
    } else if (metaRuntimeCompat !== runtimeCompat) {
      throw new Error(`runtime target ${meta.platform} runtimeCompat disagrees (${metaRuntimeCompat ?? 'missing'} != ${runtimeCompat ?? 'missing'})`)
    }
    const archivePath = path.join(distDir, meta.file)
    if (!fs.existsSync(archivePath)) {
      throw new Error(`runtime archive missing for ${meta.platform}: ${meta.file}`)
    }
    const actual = sha256FileSync(archivePath)
    if (actual.bytes !== meta.bytes) {
      throw new Error(`runtime archive size mismatch for ${meta.file}: actual ${actual.bytes} != meta ${meta.bytes}`)
    }
    if (actual.sha256 !== String(meta.sha256).toLowerCase()) {
      throw new Error(`runtime archive sha256 mismatch for ${meta.file}`)
    }
    if (nodeMajor === undefined) {
      nodeVersion = meta.nodeVersion
      nodeMajor = meta.nodeMajor
      minNode = meta.minNode
    } else if (meta.nodeMajor !== nodeMajor || meta.minNode !== minNode) {
      throw new Error(`runtime target ${meta.platform} node contract (${meta.nodeMajor}/${meta.minNode}) disagrees with (${nodeMajor}/${minNode})`)
    }
    targets[meta.platform] = {
      file: meta.file,
      sha256: actual.sha256,
      bytes: actual.bytes,
    }
  }

  for (const req of requireTargets) {
    if (!targets[req]) {
      throw new Error(`required runtime target missing from dist: ${req} (present: ${Object.keys(targets).join(', ') || 'none'})`)
    }
  }

  if (Object.keys(targets).length === 0) {
    throw new Error(`no runtime-meta-${cleanTag}-*.json files found in ${distDir}`)
  }

  if (manifestRuntimeCompat !== undefined && runtimeCompat !== undefined && manifestRuntimeCompat !== runtimeCompat) {
    throw new Error(`runtimeCompat mismatch between base manifest (${manifestRuntimeCompat}) and runtime targets (${runtimeCompat})`)
  }
  const mergedRuntimeCompat = runtimeCompat ?? manifestRuntimeCompat
  if (mergedRuntimeCompat !== undefined) {
    manifest.runtimeCompat = mergedRuntimeCompat
  }

  const orderedTargets = Object.fromEntries(Object.keys(targets).sort().map((k) => [k, targets[k]]))
  manifest.runtime = {
    nodeVersion,
    nodeMajor,
    minNode,
    targets: orderedTargets,
  }
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n')

  for (const metaName of metaFiles) {
    fs.rmSync(path.join(distDir, metaName), { force: true })
  }

  console.log(`[merge-runtime-manifests] merged ${Object.keys(orderedTargets).length} runtime target(s) (${Object.keys(orderedTargets).join(', ')}) into ${path.basename(manifestPath)}`)
  return { manifest, manifestPath, targets: orderedTargets }
}

function parseArgs(argv) {
  const opts = { dir: '', tag: '', requireTargets: [] }
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i]
    const val = argv[i + 1]
    if (flag === '--dir' && val !== undefined) { opts.dir = val; i += 1 }
    else if (flag === '--tag' && val !== undefined) { opts.tag = val; i += 1 }
    else if (flag === '--require-targets' && val !== undefined) {
      opts.requireTargets = val.split(',').map((s) => s.trim()).filter(Boolean)
      i += 1
    } else throw new Error('unknown or incomplete flag: ' + flag)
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
    mergeRuntimeManifests(parseArgs(process.argv.slice(2)))
  } catch (error) {
    console.error('[merge-runtime-manifests] ' + (error instanceof Error ? error.message : String(error)))
    process.exit(1)
  }
}
