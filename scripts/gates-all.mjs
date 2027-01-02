#!/usr/bin/env node
/**
 * 统一门禁入口：**一次跑完全部门禁，退出码正确传播**。
 *
 * 为什么需要它：2026-10-01 本会话有**两次带着红灯提交**（round 95 类型门禁、round 100 e2e:smoke），
 * 原因都不是门禁没发现，而是**跑门禁的 bash 脚本没中断** —— 每条命令后面忘了判退出码，
 * 于是"打印了红字"和"这一步算失败"之间出现了缝。这里把那条缝焊死：
 *   - 每条门禁的退出码被显式收集；
 *   - 任一条失败 ⇒ 最终 exit 1（**不会因为后面的命令成功而被冲掉**）；
 *   - 末尾打印一张表，红绿一目了然。
 *
 * 加速与单遍测试+覆盖率口径（2026-12-07）：
 *   - 门禁直调仓库内 node / vitest 二进制，消除 13 次 `pnpm` 外壳启动开销；
 *   - 当 `-r test` 与 `coverage:check` 同时被选中（默认全量）时，`-r test` 以单次统一 Vitest
 *     workspace 执行全部 55 个包的测试并落盘逐包 `.coverage/<pkg>/coverage-summary.json`，
 *     随后的 `coverage:check` 通过 `--reuse-reports` 直接聚合与棘轮判红，避免整套测试跑两遍；
 *     任何单包失败或缺失覆盖条目均不写出报告，保证两项门禁同步判红、零静默通过。
 *   - 单独 `--only "-r test"` 只跑快速测试；单独 `--only coverage:check` 现跑全新覆盖率。
 *
 * 用法：
 *   node scripts/gates-all.mjs                  # 全部门禁（17 条，见下方 GATES）
 *   node scripts/gates-all.mjs --only build,test:audit
 *   node scripts/gates-all.mjs --self-test      # 自测：用一个必然失败的命令验证退出码传播
 * 未知参数一律 exit 2：不静默忽略，避免「以为跑过某档」。
 */
import { execFile, spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const NL = String.fromCharCode(10)
const args = process.argv.slice(2)
const VITEST_ENTRY = join(ROOT, 'node_modules', 'vitest', 'vitest.mjs')
const LIGHTWEIGHT_CONCURRENCY = 4
/** 已知参数（未知一律拒绝，避免静默忽略）：--only[=]<名字,...> 与 --self-test。 */
const KNOWN_FLAGS = new Set(['--only', '--self-test'])

function listDesktopTestFiles() {
  const dir = join(ROOT, 'desktop', 'tests')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => join('desktop', 'tests', f))
}

/** 门禁清单：命令 + 参数 + 轻量并发标记（重活严格串行，相邻轻量只读静态门禁并发执行）。 */
const GATES = [
  { name: 'build', command: process.execPath, args: ['scripts/cached-build.mjs'] },
  { name: '-r test', command: process.execPath, args: [VITEST_ENTRY, 'run', '--reporter=dot'] },
  { name: 'test:scripts', command: process.execPath, args: [VITEST_ENTRY, 'run', '--config', 'scripts/vitest.config.ts', '--passWithNoTests'] },
  { name: 'test:desktop', command: process.execPath, args: ['--test', ...listDesktopTestFiles()] },
  { name: 'typecheck-gate', command: process.execPath, args: ['scripts/typecheck-gate.mjs'] },
  { name: 'coverage:check', command: process.execPath, args: ['scripts/coverage-gate.mjs', '--check'] },
  { name: 'test:audit', command: process.execPath, args: ['scripts/test-audit.mjs', '--check'], lightweight: true },
  { name: 'patch-id:check', command: process.execPath, args: ['scripts/patch-id-gate.mjs'], lightweight: true },
  // 数据面入口结构：每个 dataplane 入口必须导出主行 Config schema（loader 补默认值的唯一入口）
  { name: 'connector-dataplane:check', command: process.execPath, args: ['scripts/connector-dataplane-config-gate.mjs'], lightweight: true },
  // 工具契约：模型可见的工具名/必填/类型/输出形状漂移检查（改名或新增必须显式登记）
  { name: 'tool-contract:check', command: process.execPath, args: ['scripts/tool-contract-gate.mjs'], lightweight: true },
  // 实盘下单不变量：已挂载且真能下单的连接器必须带 intentId 与 dryRun
  { name: 'live-order:check', command: process.execPath, args: ['scripts/live-order-invariant-gate.mjs'], lightweight: true },
  { name: 'live-trading:check', command: process.execPath, args: ['scripts/live-trading-gate.mjs'], lightweight: true },
  { name: 'i18n:check', command: process.execPath, args: ['scripts/i18n-audit.mjs', '--check'], lightweight: true },
  { name: 'home-guard:check', command: process.execPath, args: ['scripts/home-guard-check.mjs'], lightweight: true },
  // 仓库边界：主仓不得再长出自动交易实现（2026-10-03 私有卫星仓拆分后的回归守卫）
  { name: 'repo-boundary:check', command: process.execPath, args: ['scripts/repo-boundary-check.mjs'], lightweight: true },
  // CI 接线：workflow 引用的脚本必须存在 —— 让"push 之后才发现"的断裂尽量在本地暴露
  { name: 'ci-wiring:check', command: process.execPath, args: ['scripts/ci-wiring-check.mjs'], lightweight: true },
  // 文档相对链接：断链不会报错，只会让后人找不到那份 Owning Note（存量债入基线，只拦新增）
  { name: 'docs-link:check', command: process.execPath, args: ['scripts/docs-link-check.mjs'], lightweight: true },
  // e2e:smoke 已随自动交易平面迁往私有卫星仓 dsh-trading-bot（drill 全在 tradectl）。
]

/** 自测用：一个必然失败的门禁，验证退出码确实被传播（不许出"红字但 exit 0"）。 */
const SELF_TEST_GATE = { name: 'self-test（必然失败）', command: process.execPath, args: ['-e', 'process.exit(3)'] }

function reportGateOutcome(gate, ok, elapsedMs, stdout, stderr) {
  if (!ok) {
    process.stdout.write('  --- ' + gate.name + ' 输出尾部 ---' + NL)
    const tail = (stdout ?? '') + (stderr ?? '')
    for (const line of tail.split(NL).filter((entry) => entry !== '').slice(-8)) {
      process.stdout.write('      ' + line + NL)
    }
  }
  process.stdout.write((ok ? '  ✓ ' : '  ✗ ') + gate.name + '（' + String(elapsedMs) + 'ms）' + NL)
  return { name: gate.name, ok, elapsedMs }
}

function runGate(gate) {
  const started = Date.now()
  const result = spawnSync(gate.command, gate.args, {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ...(gate.env ?? {}) },
  })
  return reportGateOutcome(gate, result.status === 0, Date.now() - started, result.stdout, result.stderr)
}

function runGateAsync(gate) {
  return new Promise((resolve) => {
    const started = Date.now()
    execFile(
      gate.command,
      gate.args,
      {
        cwd: ROOT,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, ...(gate.env ?? {}) },
      },
      (error, stdout, stderr) => {
        resolve({ gate, ok: error === null, elapsedMs: Date.now() - started, stdout, stderr })
      },
    )
  })
}

async function runLightweightBatch(batch) {
  const outcomes = new Array(batch.length)
  let cursor = 0
  const workers = Math.min(LIGHTWEIGHT_CONCURRENCY, batch.length)
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < batch.length) {
      const idx = cursor++
      outcomes[idx] = await runGateAsync(batch[idx])
    }
  }))
  return outcomes.map((o) => reportGateOutcome(o.gate, o.ok, o.elapsedMs, o.stdout, o.stderr))
}

async function main() {
  const unknownFlags = args.filter((arg) => arg.startsWith('--') && !KNOWN_FLAGS.has(arg.split('=')[0]))
  if (unknownFlags.length > 0) {
    process.stderr.write('[gates-all] ✗ 未知参数：' + unknownFlags.join('、') + '（已知：--only=<名字,...> 或 --only <名字,...>、--self-test）' + NL)
    return 2
  }
  if (args.includes('--self-test')) {
    process.stdout.write('[gates-all] 自测：用一个必然失败的命令验证退出码传播' + NL)
    const result = runGate(SELF_TEST_GATE)
    if (result.ok) {
      process.stderr.write('[gates-all] ✗ 自测失败：必然失败的命令被当成成功（退出码没有传播）' + NL)
      return 1
    }
    process.stdout.write('[gates-all] ✓ 自测通过：失败门禁让整体退出码非 0' + NL)
    return 0
  }

  const only = args.find((arg) => arg.startsWith('--only'))
  const rawSelected =
    only === undefined
      ? [...GATES]
      : GATES.filter((gate) => (only.includes('=') ? only.split('=')[1] ?? '' : args[args.indexOf(only) + 1] ?? '').split(',').includes(gate.name))

  // **空洞成功守卫**：选不中任何门禁时必须报错 —— 否则 `--only 拼错的名字` 会输出"全部通过"、
  // 让人以为跑过了（门禁工具自己犯这种错最讽刺）。
  if (rawSelected.length === 0) {
    process.stderr.write('[gates-all] ✗ 没有选中任何门禁：检查 --only 的名字（可用名字见脚本里的 GATES 清单）' + NL)
    return 2
  }

  // 当 `-r test` 与 `coverage:check` 同批选中时合并为单遍 Vitest workspace 跑批：
  // `-r test` 带覆盖率落盘逐包报告，`coverage:check` 经 `--reuse-reports` 直接聚合判红。
  const names = new Set(rawSelected.map((g) => g.name))
  const singlePassTestAndCoverage = names.has('-r test') && names.has('coverage:check')
  const selected = rawSelected.map((gate) => {
    if (!singlePassTestAndCoverage) return gate
    if (gate.name === '-r test') {
      return { ...gate, command: process.execPath, args: ['scripts/coverage-gate.mjs', '--run-tests-with-coverage'] }
    }
    if (gate.name === 'coverage:check') {
      return { ...gate, command: process.execPath, args: ['scripts/coverage-gate.mjs', '--check', '--reuse-reports'], lightweight: true }
    }
    return gate
  })

  process.stdout.write('[gates-all] 跑 ' + String(selected.length) + ' 条门禁' + NL)
  const results = []
  let i = 0
  while (i < selected.length) {
    if (!selected[i].lightweight) {
      results.push(runGate(selected[i]))
      i += 1
      continue
    }
    const batch = []
    while (i < selected.length && selected[i].lightweight) {
      batch.push(selected[i])
      i += 1
    }
    if (batch.length === 1) {
      results.push(runGate(batch[0]))
    } else {
      results.push(...(await runLightweightBatch(batch)))
    }
  }

  const failed = results.filter((result) => !result.ok)
  process.stdout.write(NL + '[gates-all] ' + String(results.length - failed.length) + ' 通过 / ' + String(failed.length) + ' 失败' + NL)
  if (failed.length > 0) {
    process.stderr.write('[gates-all] ✗ 失败项：' + failed.map((result) => result.name).join('、') + NL)
    return 1
  }
  process.stdout.write('[gates-all] ✓ 全部门禁通过' + NL)
  return 0
}

main().then((code) => { process.exit(code) })
