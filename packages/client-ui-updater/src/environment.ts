/**
 * Runtime environment discovery for the updater.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DESKTOP_SEED_MARKER = '.dsh-desktop-seed.json'
const OWN_PACKAGE_NAME = '@dshtrading/client-ui-updater'
const STAMP_HOST_PATTERN = /@deepseek-ai\/dsh@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/
const RUNTIME_COMPAT_RE = /^[0-9a-f]{64}$/i

export type DesktopShellKind = 'electron' | 'mygo'

export interface DesktopSeedMarker {
  stamp?: string
  appVersion?: string
  seededAt?: string
}

export interface UpdaterEnvironment {
  familyVersion: string
  hostVersion: string | undefined
  runtimeCompat?: string | undefined
  shellVersion?: string | undefined
  profileRoot: string | undefined
  desktopMarker: DesktopSeedMarker | undefined
  packagesRoot: string | undefined
  supported: boolean
  runtimeOverlayDir: string | undefined
  runtimeOverlaySupported: boolean
  platformKey: string
  nodeVersion: string
  shellKind: DesktopShellKind | undefined
}

export interface DiscoverRuntimeOptions {
  env?: Readonly<Record<string, string | undefined>>
  platformKey?: string
  nodeVersion?: string
  hostEntrypoint?: string | undefined
  runtimeVersionFile?: string | undefined
}

export interface DiscoverOptions extends DiscoverRuntimeOptions {
  fromFile?: string
}

export function parseHostFromStamp(stamp: string | undefined): string | undefined {
  return typeof stamp === 'string' ? STAMP_HOST_PATTERN.exec(stamp)?.[1] : undefined
}

export function normalizeRuntimeCompat(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return RUNTIME_COMPAT_RE.test(trimmed) ? trimmed.toLowerCase() : undefined
}

function walkUp<T>(startFile: string, maxDepth: number, pick: (dir: string) => T | undefined): T | undefined {
  let dir = path.dirname(startFile)
  for (let depth = 0; depth < maxDepth; depth += 1) {
    const found = pick(dir)
    if (found !== undefined) return found
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return undefined
}

function readJsonObj<T>(file: string): T | undefined {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? (parsed as T) : undefined
  } catch {
    return undefined
  }
}

function isDirOrParentWritable(targetDir: string): boolean {
  let cursor = path.resolve(targetDir)
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(cursor)) {
      try {
        fs.accessSync(cursor, fs.constants.W_OK)
        return true
      } catch {
        return false
      }
    }
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return false
}

function parseShellKind(raw: string | undefined): DesktopShellKind | undefined {
  const trimmed = raw?.trim().toLowerCase()
  return trimmed === 'electron' || trimmed === 'mygo' ? trimmed : undefined
}

function resolveRuntimeVersionFile(options: DiscoverRuntimeOptions): string | undefined {
  if (options.runtimeVersionFile !== undefined) {
    return fs.existsSync(options.runtimeVersionFile) ? options.runtimeVersionFile : undefined
  }
  const entry = options.hostEntrypoint ?? process.argv[1]
  if (typeof entry !== 'string' || entry.trim() === '') return undefined
  let resolved: string
  try {
    resolved = fs.realpathSync(entry)
  } catch {
    resolved = path.resolve(entry)
  }
  return walkUp(resolved, 8, (dir) => {
    const versionFile = path.join(dir, 'VERSION.json')
    const hostBin = path.join(dir, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
    return fs.existsSync(versionFile) && fs.existsSync(hostBin) ? versionFile : undefined
  })
}

export function discoverEnvironmentFrom(startFile: string, options: DiscoverRuntimeOptions = {}): UpdaterEnvironment {
  const envVars = options.env ?? process.env
  const platformKey = options.platformKey ?? `${process.platform}-${process.arch}`
  const nodeVersion = options.nodeVersion ?? process.versions.node
  const shellKind = parseShellKind(envVars.DSH_DESKTOP_SHELL_KIND)

  const familyVersion = walkUp(startFile, 12, (dir) => {
    const pkg = readJsonObj<{ name?: string; version?: string }>(path.join(dir, 'package.json'))
    return pkg?.name === OWN_PACKAGE_NAME && typeof pkg.version === 'string' ? pkg.version : undefined
  }) ?? 'unknown'
  const profileRoot = walkUp(startFile, 16, (dir) => (fs.existsSync(path.join(dir, DESKTOP_SEED_MARKER)) ? dir : undefined))
  const desktopMarker = profileRoot === undefined ? undefined : readJsonObj<DesktopSeedMarker>(path.join(profileRoot, DESKTOP_SEED_MARKER))
  const hostVersion = parseHostFromStamp(desktopMarker?.stamp)
  const runtimeVersionFile = profileRoot !== undefined || options.runtimeVersionFile !== undefined
    ? resolveRuntimeVersionFile(options)
    : undefined
  const runtimeStamp = runtimeVersionFile === undefined ? undefined : readJsonObj<{ runtimeCompat?: unknown }>(runtimeVersionFile)
  const runtimeCompat = normalizeRuntimeCompat(runtimeStamp?.runtimeCompat)
  const shellVersion = envVars.DSH_DESKTOP_SHELL_VERSION?.trim()
    || (typeof desktopMarker?.appVersion === 'string' && desktopMarker.appVersion.trim() !== '' ? desktopMarker.appVersion.trim() : undefined)
  const packagesRoot = profileRoot === undefined ? undefined : path.join(profileRoot, 'node_modules', '@dshtrading')
  let writable = false
  if (packagesRoot !== undefined && fs.existsSync(packagesRoot)) {
    try { fs.accessSync(packagesRoot, fs.constants.W_OK); writable = true } catch {}
  }
  const supported = profileRoot !== undefined && writable

  let runtimeOverlayDir: string | undefined
  if (supported && envVars.DSH_DESKTOP_RUNTIME_OVERLAY?.trim() === '1') {
    const rawOverlayDir = envVars.DSH_DESKTOP_RUNTIME_OVERLAY_DIR?.trim()
    if (rawOverlayDir && isDirOrParentWritable(rawOverlayDir)) {
      runtimeOverlayDir = path.resolve(rawOverlayDir)
    }
  }

  return {
    familyVersion,
    hostVersion,
    runtimeCompat,
    shellVersion,
    profileRoot,
    desktopMarker,
    packagesRoot,
    supported,
    runtimeOverlayDir,
    runtimeOverlaySupported: supported && runtimeOverlayDir !== undefined,
    platformKey,
    nodeVersion,
    shellKind,
  }
}

export function discoverEnvironment(options: DiscoverOptions = {}): UpdaterEnvironment {
  return discoverEnvironmentFrom(options.fromFile ?? fileURLToPath(import.meta.url), options)
}
