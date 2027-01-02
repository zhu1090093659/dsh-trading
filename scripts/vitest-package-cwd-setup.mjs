/**
 * Vitest workspace 包级 cwd 保持钩子（零外部依赖，仅用 node 内置模块）：
 * 在 `isolate: true` 的 forks 池下，每个测试文件启动前从测试文件路径推导所属 `packages/<pkg>`
 * 并调用 `process.chdir`，保持与 `pnpm -r test` 完全一致的包级 cwd 语义。
 */
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const PACKAGES_DIR = join(ROOT, 'packages')

function normalizeForMatch(rawPath, isWin) {
  const posix = String(rawPath).replace(/\\/g, '/')
  return isWin ? posix.toLowerCase() : posix
}

/**
 * Resolve `packages/<pkg>` from a test file path safely across POSIX and Windows
 * (including mixed drive-letter casing like `d:\repo\packages\...` vs `D:\repo\packages`).
 */
export function resolvePackageNameFromTestPath(testPath, packagesDir = PACKAGES_DIR, isWin = process.platform === 'win32') {
  if (typeof testPath !== 'string' || testPath === '') return null
  const rawPosix = (isWin ? testPath : resolve(testPath)).replace(/\\/g, '/')
  const basePosix = (isWin ? packagesDir : resolve(packagesDir)).replace(/\\/g, '/').replace(/\/+$/, '') + '/'
  const matched = normalizeForMatch(rawPosix, isWin).startsWith(normalizeForMatch(basePosix, isWin))
  if (!matched) return null
  const pkgName = rawPosix.slice(basePosix.length).split('/')[0]
  return pkgName || null
}

function resolvePackageDir() {
  const testPath = globalThis.__vitest_worker__?.filepath
  if (typeof testPath === 'string' && testPath !== '') {
    const pkgName = resolvePackageNameFromTestPath(resolve(testPath), PACKAGES_DIR)
    if (pkgName) {
      const dir = join(PACKAGES_DIR, pkgName)
      if (existsSync(dir)) return dir
    }
  }
  const envRoot = process.env.VITEST_PACKAGE_ROOT
  if (envRoot && existsSync(envRoot)) return resolve(envRoot)
  return null
}

const target = resolvePackageDir()
if (target && normalizeForMatch(resolve(process.cwd()), process.platform === 'win32') !== normalizeForMatch(target, process.platform === 'win32')) {
  try {
    process.chdir(target)
  } catch {
    // 非 forks 池不支持 chdir 时跳过。
  }
}
