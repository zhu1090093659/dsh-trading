import { existsSync, readdirSync, readFileSync } from 'node:fs'
import os from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { defineConfig } from 'vitest/config'

const ROOT = dirname(fileURLToPath(import.meta.url))
const PACKAGES_DIR = join(ROOT, 'packages')
const CWD_SETUP_FILE = join(ROOT, 'scripts', 'vitest-package-cwd-setup.mjs')

const STANDARD_KEYS = new Set(['include', 'environment'])

// 已构建的跨包产物（packages/*/lib/**）走 Node 原生 ESM 缓存加载，不经 Vite SSR 重复转译；
// 被测源码（packages/*/src/**）仍由 Vite SSR 加载并纳入 V8 覆盖率统计。
const EXTERNAL_BUILT_LIB = [/\/packages\/[^/]+\/lib\//, /\\packages\\[^\\]+\\lib\\/]

/**
 * 发现全部可测 workspace 包（packages/* 下带 scripts.test 的包），并按隔离/配置需求最小化 projects 数量：
 *   - 含自定义 `setupFiles` 或非默认配置的包（`bot-api`、`client-ui-trading`）各自独立 project，
 *     完整保留 `packages/bot-api/test/setup.ts`（重定向 tasks ledger 到临时目录）与
 *     `packages/client-ui-trading/test/setup.ts`（每用例前清空 localStorage/sessionStorage）；
 *   - 其余 53 个标准 node 包共享同一 `packages` project 与 Vite 服务器，消除 53 份重复冷启动；
 *   - 全程 `pool: 'forks'` + `isolate: true` + `scripts/vitest-package-cwd-setup.mjs`，100% 保证
 *     每文件模块隔离、独立 `process.env` 与真实包级 `process.cwd()`，零跨文件串扰；
 *   - 严格排除无 `scripts.test` 的 meta/bundle 包与 `scripts/*.test.mjs`（由 `scripts/vitest.config.ts` 承载）。
 */
async function buildWorkspaceProjects() {
  const projects = []
  const sharedIncludes = []
  if (!existsSync(PACKAGES_DIR)) return projects

  for (const dirName of readdirSync(PACKAGES_DIR).sort()) {
    const pkgDir = join(PACKAGES_DIR, dirName)
    const pkgJsonPath = join(pkgDir, 'package.json')
    if (!existsSync(pkgJsonPath)) continue
    const pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    if (typeof pkgJson.scripts?.test !== 'string') continue

    const localConfigPath = join(pkgDir, 'vitest.config.ts')
    let localConfig = null
    let localTest = {}
    if (existsSync(localConfigPath)) {
      const mod = await import(pathToFileURL(localConfigPath).href)
      const exported = mod.default ?? mod
      localConfig = typeof exported === 'function' ? await exported({ command: 'serve', mode: 'test' }) : exported
      localTest = localConfig?.test ?? {}
    }

    const hasCustomSetup = Boolean(localTest.setupFiles && (Array.isArray(localTest.setupFiles) ? localTest.setupFiles.length > 0 : true))
    const hasCustomEnv = localTest.environment !== undefined && localTest.environment !== 'node'
    const hasExtraTestKeys = Object.keys(localTest).some((k) => !STANDARD_KEYS.has(k))
    const hasExtraViteKeys = localConfig !== null && Object.keys(localConfig).some((k) => k !== 'test')

    if (hasCustomSetup || hasCustomEnv || hasExtraTestKeys || hasExtraViteKeys) {
      const rawSetup = localTest.setupFiles
      const localSetups = (Array.isArray(rawSetup) ? rawSetup : rawSetup ? [rawSetup] : []).map((entry) =>
        isAbsolute(entry) ? entry : resolve(pkgDir, entry),
      )
      projects.push({
        ...(localConfig ?? {}),
        root: pkgDir,
        test: {
          ...localTest,
          name: dirName,
          pool: 'forks',
          passWithNoTests: true,
          include: localTest.include ?? ['**/*.{test,spec}.?(c|m)[jt]s?(x)'],
          exclude: [
            '**/node_modules/**',
            '**/dist/**',
            '**/lib/**',
            '**/.{idea,git,cache,output,temp}/**',
            ...(localTest.exclude ?? []),
          ],
          setupFiles: [CWD_SETUP_FILE, ...localSetups],
          server: {
            deps: {
              external: EXTERNAL_BUILT_LIB,
            },
          },
          env: {
            ...(localTest.env ?? {}),
            VITEST_PACKAGE_ROOT: pkgDir,
          },
        },
      })
    } else {
      const patterns = localTest.include ?? ['**/*.{test,spec}.?(c|m)[jt]s?(x)']
      for (const pattern of patterns) {
        sharedIncludes.push(`packages/${dirName}/${pattern.replace(/^\.\//, '')}`)
      }
    }
  }

  if (sharedIncludes.length > 0) {
    projects.unshift({
      root: ROOT,
      test: {
        name: 'packages',
        pool: 'forks',
        environment: 'node',
        passWithNoTests: true,
        include: sharedIncludes,
        exclude: [
          '**/node_modules/**',
          '**/dist/**',
          '**/lib/**',
          '**/.{idea,git,cache,output,temp}/**',
          'scripts/**',
        ],
        setupFiles: [CWD_SETUP_FILE],
        server: {
          deps: {
            external: EXTERNAL_BUILT_LIB,
          },
        },
      },
    })
  }

  return projects
}

export function isUnderDir(target: string, parentDir: string, isWin: boolean = process.platform === 'win32'): boolean {
  const normTarget = resolve(target).replaceAll('\\', '/')
  const normParent = resolve(parentDir).replaceAll('\\', '/').replace(/\/+$/, '') + '/'
  return isWin
    ? normTarget.toLowerCase().startsWith(normParent.toLowerCase())
    : normTarget.startsWith(normParent)
}

export default defineConfig(async () => {
  // pnpm -r test 在 packages/<pkg> 内运行无本地 vitest.config.ts 的包时，Vitest 会向上找到本文件。
  // 此时返回空配置让该包只跑自身用例，绝不展开全仓 projects。
  if (isUnderDir(process.cwd(), PACKAGES_DIR)) {
    return {}
  }

  const projects = await buildWorkspaceProjects()
  const cpus = os.availableParallelism?.() ?? os.cpus().length
  const maxForks = Math.max(2, Math.min(cpus, 14))
  return {
    test: {
      pool: 'forks',
      poolOptions: {
        forks: {
          isolate: true,
          maxForks,
        },
      },
      passWithNoTests: true,
      projects,
    },
  }
})
