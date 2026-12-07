/**
 * Runtime environment discovery for the updater.
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DESKTOP_SEED_MARKER = '.dsh-desktop-seed.json'
const OWN_PACKAGE_NAME = '@dshtrading/client-ui-updater'
const STAMP_HOST_PATTERN = /@deepseek-ai\/dsh@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/

export interface DesktopSeedMarker {
  stamp?: string
  appVersion?: string
  seededAt?: string
}

export interface UpdaterEnvironment {
  familyVersion: string
  hostVersion: string | undefined
  profileRoot: string | undefined
  desktopMarker: DesktopSeedMarker | undefined
  packagesRoot: string | undefined
  supported: boolean
}

export interface DiscoverOptions {
  fromFile?: string
}

export function parseHostFromStamp(stamp: string | undefined): string | undefined {
  return typeof stamp === 'string' ? STAMP_HOST_PATTERN.exec(stamp)?.[1] : undefined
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

export function discoverEnvironmentFrom(startFile: string): UpdaterEnvironment {
  const familyVersion = walkUp(startFile, 12, (dir) => {
    const pkg = readJsonObj<{ name?: string; version?: string }>(path.join(dir, 'package.json'))
    return pkg?.name === OWN_PACKAGE_NAME && typeof pkg.version === 'string' ? pkg.version : undefined
  }) ?? 'unknown'
  const profileRoot = walkUp(startFile, 16, (dir) => (fs.existsSync(path.join(dir, DESKTOP_SEED_MARKER)) ? dir : undefined))
  const desktopMarker = profileRoot === undefined ? undefined : readJsonObj<DesktopSeedMarker>(path.join(profileRoot, DESKTOP_SEED_MARKER))
  const hostVersion = parseHostFromStamp(desktopMarker?.stamp)
  const packagesRoot = profileRoot === undefined ? undefined : path.join(profileRoot, 'node_modules', '@dshtrading')
  let writable = false
  if (packagesRoot !== undefined && fs.existsSync(packagesRoot)) {
    try { fs.accessSync(packagesRoot, fs.constants.W_OK); writable = true } catch {}
  }
  return { familyVersion, hostVersion, profileRoot, desktopMarker, packagesRoot, supported: profileRoot !== undefined && writable }
}

export function discoverEnvironment(options: DiscoverOptions = {}): UpdaterEnvironment {
  return discoverEnvironmentFrom(options.fromFile ?? fileURLToPath(import.meta.url))
}
