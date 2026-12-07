/**
 * cached-build 哈希完备性与负向失效测试（进 CI 的 test:scripts）。
 *
 * 验证内容哈希覆盖 `src/`、`package.json`、`tsconfig*.json`、`tsdown*.{ts,mjs}`、
 * `assets/`、`cordis.patch.yml` 与上游 workspace 依赖的 `lib/` 产物（含 `.d.ts`），
 * 以及删除 `lib/` 或构建失败时的 fail-closed 行为。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  computeGlobalHash,
  computePackageInputHash,
  discoverWorkspacePackages,
  runCachedBuild,
} from './cached-build.mjs'

const tempRoots = []
afterEach(() => {
  for (const dir of tempRoots.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** 构造轻量双包夹具（使用 node 内联脚本模拟确定性产物生成，无需真实网络或外部依赖）。 */
function createBuildFixture() {
  const root = mkdtempSync(join(tmpdir(), 'cached-build-test-'))
  tempRoots.push(root)

  mkdirSync(join(root, 'packages', 'dep', 'src'), { recursive: true })
  mkdirSync(join(root, 'packages', 'dep', 'assets'), { recursive: true })
  mkdirSync(join(root, 'packages', 'app', 'src'), { recursive: true })
  mkdirSync(join(root, 'packages', 'app', 'assets'), { recursive: true })

  // 用 node 确定性脚本把 src/index.ts 复制成 lib/index.js 与 lib/index.d.ts
  const emitCmd =
    'node -e "const fs=require(\'node:fs\');fs.mkdirSync(\'lib\',{recursive:true});const s=fs.readFileSync(\'src/index.ts\',\'utf8\');fs.writeFileSync(\'lib/index.js\',s);fs.writeFileSync(\'lib/index.d.ts\',\'// dts\\n\'+s)"'

  writeFileSync(
    join(root, 'packages', 'dep', 'package.json'),
    JSON.stringify({ name: '@fx/dep', version: '0.1.0', scripts: { build: emitCmd } }, null, 2) + '\n',
  )
  writeFileSync(join(root, 'packages', 'dep', 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n')
  writeFileSync(join(root, 'packages', 'dep', 'tsdown.config.ts'), 'export default { entry: ["src/index.ts"] }\n')
  writeFileSync(join(root, 'packages', 'dep', 'src', 'index.ts'), 'export const depVal = 1;\n')
  writeFileSync(join(root, 'packages', 'dep', 'assets', 'note.txt'), 'v1\n')
  writeFileSync(join(root, 'packages', 'dep', 'cordis.patch.yml'), 'id: fx-dep\n')

  writeFileSync(
    join(root, 'packages', 'app', 'package.json'),
    JSON.stringify(
      {
        name: '@fx/app',
        version: '0.1.0',
        dependencies: { '@fx/dep': 'workspace:*' },
        scripts: { build: emitCmd },
      },
      null,
      2,
    ) + '\n',
  )
  writeFileSync(join(root, 'packages', 'app', 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n')
  writeFileSync(join(root, 'packages', 'app', 'tsdown.config.ts'), 'export default { entry: ["src/index.ts"] }\n')
  writeFileSync(join(root, 'packages', 'app', 'tsdown.client.config.mjs'), 'export default { entry: { client: "src/index.ts" } }\n')
  writeFileSync(join(root, 'packages', 'app', 'src', 'index.ts'), 'export const appVal = 2;\n')
  writeFileSync(join(root, 'packages', 'app', 'assets', 'skill.md'), '# v1\n')
  writeFileSync(join(root, 'packages', 'app', 'cordis.patch.yml'), 'id: fx-app\n')

  return { root, cacheDir: join(root, '.cache', 'build') }
}

describe('cached-build 内容哈希与负向失效', () => {
  it('管理员：冷构建后暖构建全命中缓存且零 worker 进程启动', async () => {
    // Given 一个含上下游依赖的双包夹具
    const fx = createBuildFixture()
    // When 执行一次冷构建与一次暖构建
    const cold = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    const warm = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    // Then 冷构建编完两包，暖构建零编译且不派生任何 worker
    expect(cold.ok).toBe(true)
    expect(cold.built).toEqual(['app', 'dep'])
    expect(cold.cached).toEqual([])
    expect(warm.ok).toBe(true)
    expect(warm.built).toEqual([])
    expect(warm.cached).toEqual(['app', 'dep'])
    expect(warm.workersUsed).toBe(0)
  })

  it('管理员：修改上游 dep 源码或 lib/*.d.ts 会级联失效并重建下游 app', async () => {
    // Given 已完成冷构建并生成暖缓存
    const fx = createBuildFixture()
    const cold = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    expect(cold.ok).toBe(true)
    // When 仅修改上游 dep 的 src/index.ts
    writeFileSync(join(fx.root, 'packages', 'dep', 'src', 'index.ts'), 'export const depVal = 99;\n')
    const afterSrc = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    // Then dep 与下游 app 均失效重建
    expect(afterSrc.ok).toBe(true)
    expect(afterSrc.built).toEqual(['app', 'dep'])
    expect(readFileSync(join(fx.root, 'packages', 'dep', 'lib', 'index.d.ts'), 'utf8')).toContain('99')

    // When 直接篡改上游 dep/lib/index.d.ts（不动任何 src/）
    writeFileSync(join(fx.root, 'packages', 'dep', 'lib', 'index.d.ts'), '// tampered\n')
    const afterDtsTamper = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    // Then 产物哈希不匹配触发 dep 重建，随后验证恢复正确产物
    expect(afterDtsTamper.ok).toBe(true)
    expect(afterDtsTamper.built).toContain('dep')
    expect(readFileSync(join(fx.root, 'packages', 'dep', 'lib', 'index.d.ts'), 'utf8')).toContain('99')
  })

  it('管理员：修改 package.json、tsconfig、tsdown*、assets、cordis.patch.yml 全部改变输入哈希', () => {
    // Given 已发现的双包与基准输入哈希
    const fx = createBuildFixture()
    const globalHash = computeGlobalHash(fx.root)
    const upstream = new Map([['@fx/dep', { inputHash: 'in-1', outputHash: 'out-1' }]])
    const getAppHash = () => {
      const pkgs = discoverWorkspacePackages(fx.root)
      return computePackageInputHash(pkgs.get('@fx/app'), globalHash, upstream, fx.root)
    }
    const baseHash = getAppHash()

    // When 依次变异每类受控输入文件并对比哈希
    const mutations = [
      ['src/index.ts', 'export const appVal = 3;\n'],
      ['package.json', JSON.stringify({ name: '@fx/app', version: '0.1.1', dependencies: { '@fx/dep': 'workspace:*' }, scripts: { build: 'true' } }) + '\n'],
      ['tsconfig.json', '{"compilerOptions":{"strict":false}}\n'],
      ['tsdown.config.ts', 'export default { entry: ["src/index.ts"], sourcemap: true }\n'],
      ['tsdown.client.config.mjs', 'export default { entry: { client: "src/index.ts" }, minify: true }\n'],
      ['assets/skill.md', '# v2\n'],
      ['cordis.patch.yml', 'id: fx-app-v2\n'],
    ]
    const observed = []
    for (const [rel, nextContent] of mutations) {
      const filePath = join(fx.root, 'packages', 'app', rel)
      const prev = readFileSync(filePath, 'utf8')
      writeFileSync(filePath, nextContent)
      const mutatedHash = getAppHash()
      writeFileSync(filePath, prev)
      observed.push({ rel, changed: mutatedHash !== baseHash })
    }
    // 上游依赖输出哈希变化同样必须改变下游哈希
    const upstreamChanged =
      computePackageInputHash(
        discoverWorkspacePackages(fx.root).get('@fx/app'),
        globalHash,
        new Map([['@fx/dep', { inputHash: 'in-1', outputHash: 'out-2' }]]),
        fx.root,
      ) !== baseHash

    // Then 每一类输入变异都严格改变输入哈希
    expect(observed.every((m) => m.changed)).toBe(true)
    expect(upstreamChanged).toBe(true)
  })

  it('管理员：删除已构建的 lib/ 目录后必须自动触发重建', async () => {
    // Given 已暖缓存的双包夹具
    const fx = createBuildFixture()
    const first = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    expect(first.ok).toBe(true)
    // When 删除 app/lib 目录
    rmSync(join(fx.root, 'packages', 'app', 'lib'), { recursive: true, force: true })
    const second = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    // Then 仅 app 重建、dep 命中缓存，且 app/lib 产物恢复
    expect(second.ok).toBe(true)
    expect(second.built).toEqual(['app'])
    expect(second.cached).toEqual(['dep'])
    expect(existsSync(join(fx.root, 'packages', 'app', 'lib', 'index.js'))).toBe(true)
  })

  it('管理员：构建失败时 fail-closed 返回 ok=false 且绝不缓存失败包', async () => {
    // Given app 的 build 脚本必然退出 1
    const fx = createBuildFixture()
    writeFileSync(
      join(fx.root, 'packages', 'app', 'package.json'),
      JSON.stringify({
        name: '@fx/app',
        version: '0.1.0',
        dependencies: { '@fx/dep': 'workspace:*' },
        scripts: { build: 'node -e "process.exit(1)"' },
      }) + '\n',
    )
    // When 连续跑两次构建
    const r1 = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    const r2 = await runCachedBuild({ root: fx.root, cacheDir: fx.cacheDir, noSyncSkills: true, concurrency: 2 })
    // Then 两次都返回失败，app 从未进入 cached
    expect(r1.ok).toBe(false)
    expect(r2.ok).toBe(false)
    expect(r2.cached).not.toContain('app')
  })
})
