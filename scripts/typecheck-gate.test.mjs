/**
 * typecheck-gate 缓存有效性与负向变异回归测试（进 CI 的 test:scripts）。
 *
 * 重点守住三条不变量：
 *   1. `.tsbuildinfo` 落盘在独立缓存目录，绝不写入 `packages/`；
 *   2. 上游 `packages/<dep>/lib/*.d.ts`、`tsconfig.json` 或源码发生破坏性变更时，
 *      陈旧缓存必然失效并捕获真实类型错误（绝不因命中旧缓存而假绿）；
 *   3. 基础设施级失败（损坏的 tsconfig）永不写入缓存。
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveConcurrency, runTypecheckGate } from './typecheck-gate.mjs'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const TSC_BIN = join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc')

const tempRoots = []
afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 构造最小双包夹具：app 依赖 dep 的 `lib/index.d.ts`。 */
function createWorkspaceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'typecheck-gate-test-'))
  tempRoots.push(root)

  mkdirSync(join(root, 'packages', 'dep', 'src'), { recursive: true })
  mkdirSync(join(root, 'packages', 'dep', 'lib'), { recursive: true })
  mkdirSync(join(root, 'packages', 'app', 'src'), { recursive: true })
  mkdirSync(join(root, 'packages', 'app', 'node_modules', '@fixture'), { recursive: true })
  mkdirSync(join(root, 'scripts'), { recursive: true })

  writeFileSync(
    join(root, 'tsconfig.base.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'es2024',
        module: 'esnext',
        moduleResolution: 'bundler',
        strict: true,
        skipLibCheck: true,
      },
    }, null, 2) + '\n',
  )

  writeFileSync(
    join(root, 'packages', 'dep', 'package.json'),
    JSON.stringify({
      name: '@fixture/dep',
      version: '0.1.0',
      type: 'module',
      types: './lib/index.d.ts',
      exports: { '.': { types: './lib/index.d.ts', default: './lib/index.js' } },
    }, null, 2) + '\n',
  )
  writeFileSync(
    join(root, 'packages', 'dep', 'tsconfig.json'),
    JSON.stringify({ extends: '../../tsconfig.base.json', include: ['src'] }, null, 2) + '\n',
  )
  writeFileSync(join(root, 'packages', 'dep', 'src', 'index.ts'), 'export const answer: number = 42\n')
  writeFileSync(join(root, 'packages', 'dep', 'lib', 'index.d.ts'), 'export declare const answer: number;\n')
  writeFileSync(join(root, 'packages', 'dep', 'lib', 'index.js'), 'export const answer = 42;\n')

  writeFileSync(
    join(root, 'packages', 'app', 'package.json'),
    JSON.stringify({
      name: '@fixture/app',
      version: '0.1.0',
      type: 'module',
      dependencies: { '@fixture/dep': 'workspace:*' },
    }, null, 2) + '\n',
  )
  writeFileSync(
    join(root, 'packages', 'app', 'tsconfig.json'),
    JSON.stringify({ extends: '../../tsconfig.base.json', include: ['src'] }, null, 2) + '\n',
  )
  writeFileSync(
    join(root, 'packages', 'app', 'src', 'index.ts'),
    "import { answer } from '@fixture/dep'\nexport const doubled: number = answer * 2\n",
  )

  // 将 @fixture/dep 链接进 app/node_modules，复现真实 pnpm workspace 解析路径
  symlinkSync(
    join(root, 'packages', 'dep'),
    join(root, 'packages', 'app', 'node_modules', '@fixture', 'dep'),
    'dir',
  )

  const baselinePath = join(root, 'scripts', 'typecheck-baseline.json')
  writeFileSync(
    baselinePath,
    JSON.stringify({
      'packages/app/tsconfig.json': 0,
      'packages/dep/tsconfig.json': 0,
    }, null, 2) + '\n',
  )

  return { root, baselinePath, cacheDir: join(root, '.cache', 'typecheck') }
}

function findBuildInfoInDir(dir) {
  const hits = []
  const stack = [dir]
  while (stack.length > 0) {
    const cur = stack.pop()
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(cur, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (entry.name.endsWith('.tsbuildinfo')) hits.push(full)
    }
  }
  return hits
}

describe('typecheck-gate 并发池与声音缓存', () => {
  it('管理员：冷跑写出独立 .tsbuildinfo 且不污染 packages/，暖跑命中全部缓存', async () => {
    // Given 一个健康的双包 workspace 夹具
    const fx = createWorkspaceFixture()
    // When 连续跑冷启动与暖启动
    const cold = await runTypecheckGate({
      root: fx.root,
      baselinePath: fx.baselinePath,
      cacheDir: fx.cacheDir,
      tscBin: TSC_BIN,
      concurrency: 2,
    })
    const warm = await runTypecheckGate({
      root: fx.root,
      baselinePath: fx.baselinePath,
      cacheDir: fx.cacheDir,
      tscBin: TSC_BIN,
      concurrency: 2,
    })
    // Then 冷跑全重跑、暖跑全命中缓存，且 packages/ 下零 .tsbuildinfo 落盘
    expect(cold.exitCode).toBe(0)
    expect(cold.cacheMisses).toBe(2)
    expect(cold.cacheHits).toBe(0)
    expect(warm.exitCode).toBe(0)
    expect(warm.cacheHits).toBe(2)
    expect(warm.cacheMisses).toBe(0)
    expect(findBuildInfoInDir(join(fx.root, 'packages'))).toEqual([])
    expect(existsSync(join(fx.cacheDir, 'manifest.json'))).toBe(true)
  })

  it('管理员：上游 lib/*.d.ts 发生破坏性变异时缓存立即失效并捕获下游 TS 错误', async () => {
    // Given 双包夹具已完成冷跑并生成暖缓存
    const fx = createWorkspaceFixture()
    const first = await runTypecheckGate({
      root: fx.root,
      baselinePath: fx.baselinePath,
      cacheDir: fx.cacheDir,
      tscBin: TSC_BIN,
      concurrency: 2,
    })
    expect(first.exitCode).toBe(0)
    // When 仅修改上游 dep 的 lib/index.d.ts（将 number 改为 string），完全不碰 app 源码
    writeFileSync(join(fx.root, 'packages', 'dep', 'lib', 'index.d.ts'), 'export declare const answer: string;\n')
    const afterMutation = await runTypecheckGate({
      root: fx.root,
      baselinePath: fx.baselinePath,
      cacheDir: fx.cacheDir,
      tscBin: TSC_BIN,
      concurrency: 2,
    })
    // Then app 的缓存必须失效并报出真实类型错误，门禁以 exit 1 失败
    expect(afterMutation.exitCode).toBe(1)
    expect(afterMutation.counts['packages/app/tsconfig.json']).toBeGreaterThan(0)
    expect(afterMutation.cacheMisses).toBeGreaterThanOrEqual(1)
  })

  it('管理员：tsconfig.json 选项收紧时缓存立即失效并捕获新错误', async () => {
    // Given app 源码含未使用的局部变量，初始 tsconfig 未开启 noUnusedLocals
    const fx = createWorkspaceFixture()
    writeFileSync(
      join(fx.root, 'packages', 'app', 'src', 'index.ts'),
      "import { answer } from '@fixture/dep'\nconst unused = 123\nexport const doubled: number = answer * 2\n",
    )
    const first = await runTypecheckGate({
      root: fx.root,
      baselinePath: fx.baselinePath,
      cacheDir: fx.cacheDir,
      tscBin: TSC_BIN,
      concurrency: 2,
    })
    expect(first.exitCode).toBe(0)
    // When 在 app/tsconfig.json 开启 noUnusedLocals
    writeFileSync(
      join(fx.root, 'packages', 'app', 'tsconfig.json'),
      JSON.stringify({
        extends: '../../tsconfig.base.json',
        compilerOptions: { noUnusedLocals: true },
        include: ['src'],
      }, null, 2) + '\n',
    )
    const second = await runTypecheckGate({
      root: fx.root,
      baselinePath: fx.baselinePath,
      cacheDir: fx.cacheDir,
      tscBin: TSC_BIN,
      concurrency: 2,
    })
    // Then 缓存失效并捕获 TS6133，门禁以 exit 1 拒绝
    expect(second.exitCode).toBe(1)
    expect(second.counts['packages/app/tsconfig.json']).toBe(1)
  })

  it('管理员：损坏的 tsconfig 触发基础设施级失败且绝不写入通过缓存', async () => {
    // Given app 的 tsconfig.json 是非法 JSON
    const fx = createWorkspaceFixture()
    writeFileSync(join(fx.root, 'packages', 'app', 'tsconfig.json'), '{ broken json')
    // When 连续跑两次 typecheck-gate
    const r1 = await runTypecheckGate({
      root: fx.root,
      baselinePath: fx.baselinePath,
      cacheDir: fx.cacheDir,
      tscBin: TSC_BIN,
      concurrency: 2,
    })
    const r2 = await runTypecheckGate({
      root: fx.root,
      baselinePath: fx.baselinePath,
      cacheDir: fx.cacheDir,
      tscBin: TSC_BIN,
      concurrency: 2,
    })
    // Then 两次都必须报非零失败，app 不得被缓存为 0 错通过
    expect(r1.exitCode).toBe(1)
    expect(r2.exitCode).toBe(1)
    expect(r2.cacheMisses).toBeGreaterThanOrEqual(1)
  })

  it('管理员：并发度计算尊重显式覆盖与合理边界', () => {
    // Given 显式覆盖值与默认环境
    // When 计算并发度
    const explicit = resolveConcurrency(3)
    const auto = resolveConcurrency(undefined)
    // Then 显式值生效，自动值落在 [1, 6] 区间
    expect(explicit).toBe(3)
    expect(auto).toBeGreaterThanOrEqual(1)
    expect(auto).toBeLessThanOrEqual(6)
  })
})
