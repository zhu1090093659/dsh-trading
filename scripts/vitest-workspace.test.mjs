/**
 * 仓库根 `vitest.config.ts` 的隔离与安全不变量测试（进 CI 的 test:scripts）。
 *
 * 守住四条硬约束：
 *   1. 保留 `packages/bot-api/test/setup.ts` 与 `packages/client-ui-trading/test/setup.ts`；
 *   2. 每个 project 均挂载 `scripts/vitest-package-cwd-setup.mjs` 且走 `forks` + `isolate: true`；
 *   3. 排除 `scripts/*.test.mjs` 与无 `scripts.test` 的 meta/bundle 包；
 *   4. 当 `process.cwd()` 位于 `packages/<pkg>` 内部（如 `pnpm -r test`）时退回 `{}`，绝不递归展开全仓。
 */
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ORIGINAL_CWD = process.cwd()

afterEach(() => {
  if (process.cwd() !== ORIGINAL_CWD) process.chdir(ORIGINAL_CWD)
})

async function loadRootVitestConfig() {
  const mod = await import(pathToFileURL(join(REPO_ROOT, 'vitest.config.ts')).href)
  const fn = mod.default
  return typeof fn === 'function' ? await fn({ command: 'serve', mode: 'test' }) : fn
}

describe('root vitest.config.ts workspace 不变量', () => {
  it('管理员：仓库根加载时保留 bot-api 与 client-ui-trading 的 setupFiles 及包级 cwd setup，且排除 scripts/', async () => {
    // Given 当前工作目录在仓库根
    process.chdir(REPO_ROOT)
    // When 解析根 vitest.config.ts
    const cfg = await loadRootVitestConfig()
    const projects = cfg.test?.projects ?? []
    const byName = new Map(projects.map((p) => [p.test?.name, p]))
    const cwdSetup = join(REPO_ROOT, 'scripts', 'vitest-package-cwd-setup.mjs')
    // Then 保留全部关键 setupFiles、全量 forks 隔离，且排除 scripts/ 与无 test 的 meta 包
    expect(cfg.test?.pool).toBe('forks')
    expect(cfg.test?.poolOptions?.forks?.isolate).toBe(true)
    expect(byName.has('bot-api')).toBe(true)
    expect(byName.has('client-ui-trading')).toBe(true)
    expect(byName.has('packages')).toBe(true)
    expect(byName.get('bot-api').test.setupFiles).toContain(cwdSetup)
    expect(byName.get('bot-api').test.setupFiles).toContain(join(REPO_ROOT, 'packages', 'bot-api', 'test', 'setup.ts'))
    expect(byName.get('client-ui-trading').test.setupFiles).toContain(cwdSetup)
    expect(byName.get('client-ui-trading').test.setupFiles).toContain(
      join(REPO_ROOT, 'packages', 'client-ui-trading', 'test', 'setup.ts'),
    )
    expect(byName.get('packages').test.setupFiles).toContain(cwdSetup)
    expect(byName.get('packages').test.exclude).toContain('scripts/**')
    const sharedIncludes = byName.get('packages').test.include ?? []
    expect(sharedIncludes.some((p) => p.startsWith('packages/all/'))).toBe(false)
    expect(sharedIncludes.some((p) => p.startsWith('scripts/'))).toBe(false)
  })

  it('管理员：从 packages/<pkg> 内启动（pnpm -r test）时退回空配置，避免递归展开全仓', async () => {
    // Given 当前工作目录切入无本地 vitest.config.ts 的 packages/api
    process.chdir(join(REPO_ROOT, 'packages', 'api'))
    // When 解析向上发现到的根 vitest.config.ts
    const cfg = await loadRootVitestConfig()
    // Then 返回空对象 {}，保持单包测试语义
    expect(cfg).toEqual({})
  })
})
