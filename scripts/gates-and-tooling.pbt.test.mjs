import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../packages/test-support/lib/pbt.js'
import { check as checkConnectorDataplane, entryProblem } from './connector-dataplane-config-gate.mjs'
import { formatVerdict, judge } from './coverage-gate.mjs'
import { deriveNamespace, scanCjk, stripComments } from './i18n-audit.mjs'
import { checkReplacePolicy, checkUniqueness, MARKETS, parsePatchText } from './patch-id-gate.mjs'
import { auditRepo, compare as compareAudit } from './test-audit.mjs'
import { startBridgeProcess } from './test-support/bridge-process.mjs'
import { extractDefineTools, maskSource } from './tool-surface-inventory.mjs'
import { enumerateConfigs, resolveConcurrency, runTypecheckGate } from './typecheck-gate.mjs'

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(SCRIPTS_DIR, '..')

const tempDirs = []
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('scripts gates and tooling property-based tests (A-BATCH-09)', () => {
  it('operator verifies patch-id-gate rejects duplicate insert ids and unauthorized market replaces (BUG-006)', () => {
    // Given arbitrary contract row ids and market bundle layer names
    const marketArb = gen.constantFrom(...MARKETS)
    const slugArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789', minLength: 3, maxLength: 10 })

    // When constructing layers with duplicate insert ids or a market bundle replace entry
    // Then checkUniqueness catches every duplicate insert and checkReplacePolicy rejects market replaces while allowing base/profile replaces
    assertProperty(gen.tuple(marketArb, slugArb, slugArb), ([market, slugA, slugB]) => {
      const dupId = `dsh-trading-${market}-${slugA}`
      const otherId = `dsh-trading-${market}-${slugB}-uniq`

      const dupYaml = [
        '- insert:',
        `    - id: ${dupId}`,
        `      name: "@dshtrading/${market}"`,
        `    - id: ${otherId}`,
        `      name: "@dshtrading/${market}"`,
      ].join('\n')
      const secondYaml = [
        '- insert:',
        `    - id: ${dupId}`,
        `      name: "@dshtrading/base"`,
      ].join('\n')

      const entriesA = parsePatchText(dupYaml, 'a.yml')
      const entriesB = parsePatchText(secondYaml, 'b.yml')
      const dupProblems = checkUniqueness([
        { key: `bundle:${market}`, kind: 'bundle', packageName: market, label: `@dshtrading/${market}`, file: 'a.yml', entries: entriesA },
        { key: 'bundle:base', kind: 'base', packageName: 'base', label: '@dshtrading/base', file: 'b.yml', entries: entriesB },
      ])
      expect(dupProblems.some((p) => p.rule === 'R1' && p.id === dupId)).toBe(true)

      const replaceYaml = [
        `- id: ${dupId}`,
        `  name: "@dshtrading/${market}"`,
      ].join('\n')
      const replaceEntries = parsePatchText(replaceYaml, 'replace.yml')
      const marketReplaceProblems = checkReplacePolicy([
        { key: `bundle:${market}`, kind: 'bundle', packageName: market, label: `@dshtrading/${market}`, file: 'replace.yml', entries: replaceEntries },
      ])
      expect(marketReplaceProblems.some((p) => p.rule === 'R3' && p.id === dupId)).toBe(true)

      const baseReplaceProblems = checkReplacePolicy([
        { key: 'bundle:base', kind: 'base', packageName: 'base', label: '@dshtrading/base', file: 'replace.yml', entries: replaceEntries },
      ])
      expect(baseReplaceProblems).toEqual([])
    }, { seed: 0x006b0001, runs: 50, label: 'BUG-006-patch-id-gate-uniqueness-and-replace' })
  })

  it('operator verifies sync-profile-overrides pins packages inside overrides block, drops stale repo rows, and is idempotent (BUG-026, BUG-034, BUG-236)', () => {
    // Given synthetic trading profile pnpm-workspace.yaml documents with trailing sections, custom non-repo overrides, and stale @dshtrading/* rows
    const slugArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz', minLength: 4, maxLength: 9 })
    const caseArb = gen.record({
      stalePkg: slugArb,
      customPkg: slugArb,
      builtDep: slugArb,
      withVendorDir: gen.bool(),
    })

    // When running sync-profile-overrides.mjs twice against the isolated temp trading home
    // Then every workspace package plus dsh-brand/dsh-util-values is pinned strictly inside overrides:, trailing sections stay intact, stale repo rows are removed, and run 2 is byte-identical
    assertProperty(caseArb, ({ stalePkg, customPkg, builtDep, withVendorDir }) => {
      const root = makeTempDir('pbt-sync-overrides-trading-')
      const dshHome = join(root, 'home-trading')
      const profileDir = join(dshHome, 'profiles', 'trading-pbt')
      const fakeDshNm = join(root, 'fake-dsh-nm')
      mkdirSync(profileDir, { recursive: true })
      mkdirSync(join(fakeDshNm, '@deepseek-ai', 'dsh-brand'), { recursive: true })
      mkdirSync(join(fakeDshNm, '@deepseek-ai', 'dsh-util-values'), { recursive: true })
      if (withVendorDir) {
        mkdirSync(join(fakeDshNm, 'vendor', 'sample'), { recursive: true })
      }

      const staleName = `@dshtrading/removed-${stalePkg}`
      const stalePath = join(REPO_ROOT, 'packages', `removed-${stalePkg}`)
      const customKey = `external-${customPkg}`
      const initialYaml = [
        'packages:',
        '  - .',
        '',
        'overrides:',
        `  '${customKey}': '^1.0.0'`,
        `  '${staleName}': 'file:${stalePath}'`,
        '',
        'onlyBuiltDependencies:',
        `  - ${builtDep}`,
        '',
      ].join('\n')
      const wsFile = join(profileDir, 'pnpm-workspace.yaml')
      writeFileSync(wsFile, initialYaml, 'utf8')

      const runSync = () =>
        spawnSync(
          process.execPath,
          [
            join(SCRIPTS_DIR, 'sync-profile-overrides.mjs'),
            '--profile',
            'trading-pbt',
            '--dsh-home',
            dshHome,
            '--dsh',
            fakeDshNm,
          ],
          { cwd: REPO_ROOT, encoding: 'utf8' },
        )

      const first = runSync()
      expect(first.status).toBe(0)
      const afterFirst = readFileSync(wsFile, 'utf8')

      // BUG-026: preserves non-repo overrides and pins workspace packages + vendor glob when vendor dir exists
      expect(afterFirst).toContain(`'${customKey}': '^1.0.0'`)
      expect(afterFirst).toContain(`'@dshtrading/base': 'file:${join(REPO_ROOT, 'packages', 'base')}'`)
      if (withVendorDir) {
        expect(afterFirst).toContain(`  - ${join(fakeDshNm, 'vendor', '*')}`)
      }

      // BUG-034: dsh-brand and dsh-util-values pinned AND all generated overrides sit before onlyBuiltDependencies:
      expect(afterFirst).toContain(`'@deepseek-ai/dsh-brand': 'file:${join(fakeDshNm, '@deepseek-ai', 'dsh-brand')}'`)
      expect(afterFirst).toContain(`'@deepseek-ai/dsh-util-values': 'file:${join(fakeDshNm, '@deepseek-ai', 'dsh-util-values')}'`)
      const overridesIdx = afterFirst.indexOf('overrides:')
      const onlyBuiltIdx = afterFirst.indexOf('onlyBuiltDependencies:')
      expect(overridesIdx).toBeGreaterThanOrEqual(0)
      expect(onlyBuiltIdx).toBeGreaterThan(overridesIdx)
      const afterOnlyBuilt = afterFirst.slice(onlyBuiltIdx)
      expect(afterOnlyBuilt).toContain(`  - ${builtDep}`)
      expect(afterOnlyBuilt).not.toContain('@dshtrading/')
      expect(afterOnlyBuilt).not.toContain('@deepseek-ai/')

      // BUG-236: stale removed @dshtrading/* repo row is dropped
      expect(afterFirst).not.toContain(staleName)

      // Idempotence on second run
      const second = runSync()
      expect(second.status).toBe(0)
      expect(readFileSync(wsFile, 'utf8')).toBe(afterFirst)
    }, { seed: 0x026b0001, runs: 8, label: 'BUG-026-034-236-sync-profile-overrides' })
  })

  it('operator verifies typecheck-gate ratchet rejects error increases and unbaselined configs while allowing decreases (BUG-062)', async () => {
    // Given generated synthetic workspace error counts and baseline values
    const caseArb = gen.record({
      errA: gen.int(0, 5),
      baseA: gen.int(0, 5),
      errB: gen.int(0, 5),
      baseB: gen.int(0, 5),
      includeUnbaselinedC: gen.bool(),
      includeStaleD: gen.bool(),
    })

    // When invoking runTypecheckGate against a deterministic fake tsc CLI in an isolated workspace
    // Then exitCode is 0 iff no config exceeds baseline, no config is unbaselined, and no stale baseline key exists
    await assertAsyncProperty(caseArb, async ({ errA, baseA, errB, baseB, includeUnbaselinedC, includeStaleD }) => {
      const root = makeTempDir('pbt-typecheck-')
      const cacheDir = join(root, '.cache', 'typecheck')
      const baselinePath = join(root, 'scripts', 'typecheck-baseline.json')
      mkdirSync(join(root, 'scripts'), { recursive: true })

      const writePkg = (name, errCount) => {
        const dir = join(root, 'packages', name)
        mkdirSync(join(dir, 'src'), { recursive: true })
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@pbt/${name}` }))
        writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: { noEmit: true } }))
        writeFileSync(join(dir, 'src', 'index.ts'), `export const errs = ${errCount}\n`)
      }
      writePkg('alpha', errA)
      writePkg('beta', errB)
      if (includeUnbaselinedC) writePkg('gamma', 0)

      const baseline = {
        'packages/alpha/tsconfig.json': baseA,
        'packages/beta/tsconfig.json': baseB,
      }
      if (includeStaleD) baseline['packages/deleted/tsconfig.json'] = 0
      writeFileSync(baselinePath, JSON.stringify(baseline, null, 2))

      // Deterministic fake tsc script that emits N TS2322 lines matching src/index.ts errCount
      const fakeTsc = join(root, 'fake-tsc.mjs')
      writeFileSync(
        fakeTsc,
        [
          "import { readFileSync } from 'node:fs'",
          "import { dirname, join } from 'node:path'",
          "const idx = process.argv.indexOf('-p')",
          "const cfg = process.argv[idx + 1]",
          "const src = readFileSync(join(dirname(cfg), 'src', 'index.ts'), 'utf8')",
          "const n = Number(/errs = (\\d+)/.exec(src)?.[1] ?? 0)",
          "for (let i = 0; i < n; i++) console.log(`src/index.ts(${i + 1},1): error TS2322: synthetic error ${i}`)",
          "process.exit(n > 0 ? 2 : 0)",
        ].join('\n'),
      )

      expect(enumerateConfigs(root).length).toBe(includeUnbaselinedC ? 3 : 2)
      expect(resolveConcurrency(2)).toBe(2)

      const res = await runTypecheckGate({
        root,
        baselinePath,
        cacheDir,
        tscBin: fakeTsc,
        useCli: true,
        noCache: true,
        concurrency: 2,
      })

      expect(res.counts['packages/alpha/tsconfig.json']).toBe(errA)
      expect(res.counts['packages/beta/tsconfig.json']).toBe(errB)

      const shouldFail = errA > baseA || errB > baseB || includeUnbaselinedC || includeStaleD
      expect(res.exitCode).toBe(shouldFail ? 1 : 0)

      if (errA > baseA || errB > baseB) {
        const upd = await runTypecheckGate({
          root,
          baselinePath,
          cacheDir,
          tscBin: fakeTsc,
          useCli: true,
          noCache: true,
          update: true,
          force: false,
          concurrency: 2,
        })
        expect(upd.exitCode).toBe(1)
      }
    }, { seed: 0x062b0001, runs: 10, label: 'BUG-062-typecheck-gate-ratchet' })
  })

  it('operator verifies i18n-audit preserves CJK after regex literals, enforces comment-only exemptions, and parses double-quoted namespaces (BUG-077)', () => {
    // Given JS/TS snippets combining regex literals containing escaped slashes, CJK labels, and quote styles
    const regexBodyArb = gen.constantFrom('a\\/\\/b', 'https?:\\/\\/', '\\/\\/[a-z]+', 'foo\\/bar\\/\\/baz')
    const cjkArb = gen.constantFrom('买单确认', '行情断开', '持仓数量', '风险提示')
    const quoteArb = gen.constantFrom("'", '"')
    const nsArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz-', minLength: 4, maxLength: 12 })

    // When running stripComments, scanCjk, and deriveNamespace
    // Then regex literals never hide trailing CJK, string-embedded i18n-allow never exempts, comment i18n-allow exempts, and both quote styles derive namespace
    assertProperty(
      gen.tuple(regexBodyArb, cjkArb, quoteArb, nsArb),
      ([regexBody, cjk, quote, ns]) => {
        const snippet = `const re = /${regexBody}/g; const label = '${cjk}';\n`
        const stripped = stripComments(snippet)
        expect(stripped.code).toContain(cjk)
        const scan = scanCjk(snippet)
        expect(scan.hits.length).toBe(1)

        // String literal containing i18n-allow: MUST NOT exempt CJK on that line
        const fakeAllow = `const msg = 'i18n-allow: fake ${cjk}';\n`
        expect(scanCjk(fakeAllow).hits.length).toBe(1)

        // Actual trailing comment containing i18n-allow: MUST exempt that line
        const realAllow = `const msg = '${cjk}'; // i18n-allow: intentional fixture\n`
        expect(scanCjk(realAllow).hits.length).toBe(0)
        expect(scanCjk(realAllow).allowedLines).toEqual([1])

        // deriveNamespace supports single quotes, double quotes, and const identifier indirection
        expect(deriveNamespace(`ctx.locale.register(${quote}${ns}${quote}, zh)`)).toBe(ns)
        expect(deriveNamespace(`const NS = ${quote}${ns}${quote}\nctx.locale.register(NS, zh)`)).toBe(ns)
      },
      { seed: 0x077b0001, runs: 50, label: 'BUG-077-i18n-audit-regex-allow-namespace' },
    )
  })

  it('operator verifies verify-release-version matches all public @dshtrading packages while exempting private packages (BUG-174)', () => {
    // Given the actual repo public package version and generated mismatching semvers
    const basePkg = JSON.parse(readFileSync(join(REPO_ROOT, 'packages', 'base', 'package.json'), 'utf8'))
    const actualVersion = basePkg.version
    const badVersionArb = gen.tuple(gen.int(80, 99), gen.int(0, 9), gen.int(0, 9))

    // When invoking verify-release-version.mjs with exact tag vs drifted tag
    // Then matching tag passes (printing private tag-exempt packages) and drifted tags exit 1
    const okRun = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'verify-release-version.mjs')], {
      cwd: REPO_ROOT,
      env: { ...process.env, EXPECTED_VERSION: `v${actualVersion}` },
      encoding: 'utf8',
    })
    expect(okRun.status).toBe(0)
    expect(okRun.stdout).toContain(`all at ${actualVersion}`)
    expect(okRun.stdout).toContain('private, tag-exempt:')

    assertProperty(badVersionArb, ([a, b, c]) => {
      const badVer = `${a}.${b}.${c}`
      const badRun = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'verify-release-version.mjs')], {
        cwd: REPO_ROOT,
        env: { ...process.env, EXPECTED_VERSION: `v${badVer}` },
        encoding: 'utf8',
      })
      expect(badRun.status).toBe(1)
      expect(badRun.stderr).toContain(`tag v${badVer} does not match`)
    }, { seed: 0x174b0001, runs: 8, label: 'BUG-174-verify-release-version-private-exempt' })
  })

  it('operator verifies test-audit skips dangling symlinks without crashing and audits valid tests accurately (BUG-187)', () => {
    // Given temp repo trees containing valid test files, violation files, and dangling symlinks
    const caseArb = gen.record({
      linkCount: gen.int(1, 4),
      injectMock: gen.bool(),
      injectTimer: gen.bool(),
    })

    // When invoking auditRepo and compareAudit on the temp tree
    // Then dangling symlinks never throw ENOENT and audit counts match injected violations exactly
    assertProperty(caseArb, ({ linkCount, injectMock, injectTimer }) => {
      const root = makeTempDir('pbt-test-audit-')
      const testDir = join(root, 'packages', 'demo', 'test')
      const desktopDir = join(root, 'desktop', 'resources', 'runtime')
      mkdirSync(testDir, { recursive: true })
      mkdirSync(desktopDir, { recursive: true })

      for (let i = 0; i < linkCount; i++) {
        symlinkSync(join(root, 'does-not-exist', `missing-${i}`), join(desktopDir, `dangling-${i}.test.mjs`))
        symlinkSync(join(root, 'does-not-exist', `dir-${i}`), join(testDir, `broken-link-${i}.test.ts`))
      }

      // Build violation strings dynamically so this PBT file itself remains 100% test-audit clean
      const mockStmt = injectMock ? `const stub = ${'vi' + '.fn'}()\n` : ''
      const timerStmt = injectTimer ? `${'set' + 'Timeout'}(() => {}, 1)\n` : ''
      const sampleTest = [
        "import { it, expect } from 'vitest'",
        "it('operator checks sample invariant', () => {",
        '  // Given',
        `  ${mockStmt}`,
        '  // When',
        `  ${timerStmt}`,
        '  // Then',
        '  expect(1 + 1).toBe(2)',
        '})',
      ].join('\n')
      writeFileSync(join(testDir, 'sample.test.ts'), sampleTest, 'utf8')

      const result = auditRepo(root)
      expect(result.tests).toBe(1)
      expect(result.rules.mock).toBe(injectMock ? 1 : 0)
      expect(result.rules.sleep).toBe(injectTimer ? 1 : 0)
      expect(result.rules['bdd-title']).toBe(0)
      expect(result.rules['bdd-gwt']).toBe(0)
      expect(result.rules['weak-assert']).toBe(0)

      const emptyBase = { rules: { mock: 0, sleep: 0, 'bdd-title': 0, 'bdd-gwt': 0, 'weak-assert': 0 }, files: {} }
      const regressions = compareAudit(result, emptyBase)
      expect(regressions.length > 0).toBe(injectMock || injectTimer)
    }, { seed: 0x187b0001, runs: 25, label: 'BUG-187-test-audit-dangling-symlinks' })
  })

  it('operator verifies gates-all rejects unknown or vacuous gate selectors and passes --self-test (BUG-204)', () => {
    // Given arbitrary non-existent gate names passed to --only
    const unknownGateArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789', minLength: 4, maxLength: 10 })

    // When running gates-all.mjs --self-test and gates-all.mjs --only <unknown>
    // Then --self-test exits 0 while unknown/empty selections exit non-zero (2) instead of vacuous success
    const selfTest = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'gates-all.mjs'), '--self-test'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    })
    expect(selfTest.status).toBe(0)

    assertProperty(unknownGateArb, (s) => {
      const badGate = `nonexistent-gate-${s}`
      const res = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'gates-all.mjs'), '--only', badGate], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
      })
      expect(res.status).toBe(2)
      expect(res.stderr).toContain('没有选中任何门禁')
    }, { seed: 0x204b0001, runs: 8, label: 'BUG-204-gates-all-no-vacuous-success' })
  })

  it('operator verifies docs-link-check skips code spans/fences and records strictly repo-relative POSIX baseline paths (BUG-205, BUG-244)', () => {
    // Given markdown docs with code-wrapped fake links, optional real broken links, and DOCS_LINK_ROOT with or without trailing slash
    const slugArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz', minLength: 4, maxLength: 8 })
    const caseArb = gen.record({
      dirName: slugArb,
      fileName: slugArb,
      hasRealBroken: gen.bool(),
      trailingSlash: gen.bool(),
    })

    // When running docs-link-check.mjs check and --update with DOCS_LINK_ROOT
    // Then code-wrapped links are ignored, real broken links fail check, and --update writes POSIX repo-relative keys never starting with /
    assertProperty(caseArb, ({ dirName, fileName, hasRealBroken, trailingSlash }) => {
      const root = makeTempDir('pbt-docs-link-')
      const docsDir = join(root, 'docs', dirName)
      mkdirSync(docsDir, { recursive: true })
      mkdirSync(join(root, '.agents'), { recursive: true })
      mkdirSync(join(root, 'scripts'), { recursive: true })
      writeFileSync(join(root, 'docs', 'existing.md'), '# Existing\n', 'utf8')

      const mdLines = [
        '# Guide',
        'Valid link: [ok](../existing.md).',
        'Inline code link: `[ignored-inline](missing-inline.md)` stays ignored.',
        '```markdown',
        '[ignored-fence](missing-fence.md)',
        '```',
      ]
      if (hasRealBroken) {
        mdLines.push('Real broken link: [broken](does-not-exist.md).')
      }
      writeFileSync(join(docsDir, `${fileName}.md`), mdLines.join('\n') + '\n', 'utf8')

      const envRoot = trailingSlash ? `${root}/` : root
      const checkRes = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'docs-link-check.mjs')], {
        cwd: REPO_ROOT,
        env: { ...process.env, DOCS_LINK_ROOT: envRoot },
        encoding: 'utf8',
      })
      expect(checkRes.status).toBe(hasRealBroken ? 1 : 0)

      const updateRes = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'docs-link-check.mjs'), '--update'], {
        cwd: REPO_ROOT,
        env: { ...process.env, DOCS_LINK_ROOT: envRoot },
        encoding: 'utf8',
      })
      expect(updateRes.status).toBe(0)
      const baseline = JSON.parse(readFileSync(join(root, 'scripts', 'docs-link-baseline.json'), 'utf8'))
      if (hasRealBroken) {
        const expectedKey = `docs/${dirName}/${fileName}.md → does-not-exist.md`
        expect(baseline.broken).toEqual([expectedKey])
        for (const entry of baseline.broken) {
          expect(entry.startsWith('/')).toBe(false)
          expect(/^[A-Za-z]:/.test(entry)).toBe(false)
          expect(entry.includes('\\')).toBe(false)
        }
      } else {
        expect(baseline.broken).toEqual([])
      }
    }, { seed: 0x205b0001, runs: 12, label: 'BUG-205-244-docs-link-code-and-relative-baseline' })
  })

  it('operator verifies coverage-gate judge fails whenever any package lacks a report even at 100% remaining coverage (BUG-209)', () => {
    // Given coverage aggregates with 100% remaining metrics and 1..5 failed packages
    const pkgNameArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz-', minLength: 3, maxLength: 10 })
    const failuresArb = gen.array(
      gen.record({ package: pkgNameArb, reason: gen.constantFrom('no coverage report', 'vitest crashed') }),
      { minLength: 1, maxLength: 5 },
    )

    // When calling judge(result, baseline) and formatVerdict
    // Then verdict.ok is strictly false and verdict.missing enumerates every failed package
    assertProperty(failuresArb, (failures) => {
      const fullMetrics = {
        statements: { total: 100, covered: 100, pct: 100 },
        branches: { total: 100, covered: 100, pct: 100 },
        functions: { total: 100, covered: 100, pct: 100 },
        lines: { total: 100, covered: 100, pct: 100 },
      }
      const lowBaseline = {
        statements: { pct: 10 },
        branches: { pct: 10 },
        functions: { pct: 10 },
        lines: { pct: 10 },
      }

      const verdict = judge({ metrics: fullMetrics, perPackage: {}, failures }, lowBaseline, 5)
      expect(verdict.ok).toBe(false)
      expect(verdict.dropped).toEqual([])
      expect(verdict.missing.map((m) => m.package)).toEqual(failures.map((f) => f.package))

      const formatted = formatVerdict(verdict)
      for (const f of failures) {
        expect(formatted).toContain(f.package)
      }

      const okVerdict = judge({ metrics: fullMetrics, perPackage: {}, failures: [] }, lowBaseline, 5)
      expect(okVerdict.ok).toBe(true)
    }, { seed: 0x209b0001, runs: 60, label: 'BUG-209-coverage-gate-missing-report-fails' })
  })

  it('operator verifies bridge-process startBridgeProcess reaps the entire child process group with zero lingering PIDs (BUG-278)', async () => {
    // Given detached mock bridge processes that spawn a child sub-process in the same process group
    const runArb = gen.int(1, 100)

    // When starting the mock bridge, waiting for ready, and calling stop()
    // Then both the bridge process and its spawned child PID are terminated (ESRCH)
    await assertAsyncProperty(runArb, async (nonce) => {
      const pidFile = join(makeTempDir('pbt-bridge-'), `child-${nonce}.pid`)
      const bridgeScript = [
        "import { spawn } from 'node:child_process'",
        "import { writeFileSync } from 'node:fs'",
        "import net from 'node:net'",
        "const sub = spawn(process.execPath, ['-e', \"import('node:net').then(m => m.createServer().listen(0, '127.0.0.1'))\"], { stdio: 'ignore' })",
        `writeFileSync(${JSON.stringify(pidFile)}, String(sub.pid))`,
        "const srv = net.createServer()",
        "srv.listen(0, '127.0.0.1', () => { console.log('listening on 127.0.0.1:' + srv.address().port) })",
      ].join('\n')

      const proc = startBridgeProcess(process.execPath, ['--input-type=module', '-e', bridgeScript], {
        timeoutMs: 10_000,
      })
      const port = await proc.ready
      expect(port).toBeGreaterThan(0)
      const parentPid = proc.child.pid
      const childPid = Number(readFileSync(pidFile, 'utf8').trim())
      expect(parentPid).toBeGreaterThan(0)
      expect(childPid).toBeGreaterThan(0)

      await proc.stop()

      const isAlive = (pid) => {
        try {
          process.kill(pid, 0)
          return true
        } catch (err) {
          return err?.code !== 'ESRCH'
        }
      }
      const waitGone = (pid, maxMs = 500) => {
        const deadline = Date.now() + maxMs
        const gate = new Int32Array(new SharedArrayBuffer(4))
        while (isAlive(pid) && Date.now() < deadline) {
          Atomics.wait(gate, 0, 0, 10)
        }
        return !isAlive(pid)
      }
      expect(waitGone(parentPid)).toBe(true)
      expect(waitGone(childPid)).toBe(true)
    }, { seed: 0x278b0001, runs: 5, label: 'BUG-278-bridge-process-reaps-pgid' })
  })

  it('operator verifies connector-dataplane-config-gate passes iff runtime Config is exported and rejects type-only or missing Config (BUG-283)', () => {
    // Given generated connector dataplane sources with compliant vs non-compliant Config exports
    const slugArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz', minLength: 3, maxLength: 8 })
    const formArb = gen.constantFrom(
      { ok: true, src: "export { Config } from './index.js'\nexport function apply() {}\n" },
      { ok: true, src: "import { Config } from './index.js'\nexport { Config, apply }\nfunction apply() {}\n" },
      { ok: false, src: "import type { Config } from './index.js'\nexport function apply(_c: Config) {}\n" },
      { ok: false, src: "export type { Config } from './index.js'\nexport function apply() {}\n" },
      { ok: false, src: "export function apply() {}\n" },
    )

    // When running entryProblem and full check(root) on temp connector workspaces
    // Then entryProblem is null iff runtime Config is exported and check(root) detects missing exports
    assertProperty(gen.tuple(slugArb, formArb), ([slug, form]) => {
      const rel = `packages/connector-${slug}/src/dataplane.ts`
      const problem = entryProblem(rel, form.src)
      expect(problem === null).toBe(form.ok)

      const root = makeTempDir('pbt-dataplane-')
      const srcDir = join(root, 'packages', `connector-${slug}`, 'src')
      mkdirSync(srcDir, { recursive: true })
      writeFileSync(join(srcDir, 'dataplane.ts'), form.src, 'utf8')
      const report = checkConnectorDataplane(root)
      expect(report.entries.length).toBe(1)
      expect(report.problems.length === 0).toBe(form.ok)
    }, { seed: 0x283b0001, runs: 30, label: 'BUG-283-connector-dataplane-config-gate' })
  })

  it('operator verifies tool-surface-inventory parses required boolean literals with or without as const (BUG-302)', () => {
    // Given generated defineTool parameter specs combining boolean literals and optional `as const`
    const paramSpecArb = gen.record({
      name: gen.constantFrom('symbol', 'market', 'limit', 'query', 'accountId'),
      type: gen.constantFrom('string', 'number', 'boolean'),
      typeAsConst: gen.bool(),
      requiredMode: gen.constantFrom('true', 'true-as-const', 'false', 'false-as-const', 'omitted'),
    })

    // When running maskSource and extractDefineTools
    // Then every parameter required boolean matches its exact semantic value regardless of `as const`
    assertProperty(gen.array(paramSpecArb, { minLength: 1, maxLength: 4 }), (rawSpecs) => {
      const seen = new Set()
      const specs = rawSpecs.filter((s) => {
        if (seen.has(s.name)) return false
        seen.add(s.name)
        return true
      })

      const paramLines = specs.map((s) => {
        const typeExpr = s.typeAsConst ? `'${s.type}' as const` : `'${s.type}'`
        const reqExpr =
          s.requiredMode === 'true'
            ? ', required: true'
            : s.requiredMode === 'true-as-const'
              ? ', required: true as const'
              : s.requiredMode === 'false'
                ? ', required: false'
                : s.requiredMode === 'false-as-const'
                  ? ', required: false as const'
                  : ''
        return `    ${s.name}: { type: ${typeExpr}${reqExpr}, description: 'param ${s.name}' },`
      })

      const src = [
        'export const myTool = defineTool({',
        "  name: 'pbt_sample_tool',",
        "  description: 'Sample tool for PBT.',",
        '  parameters: {',
        ...paramLines,
        '  },',
        '  execute: async () => ({}),',
        '})',
      ].join('\n')

      const masked = maskSource(src)
      const defs = extractDefineTools(src, masked)
      expect(defs.length).toBe(1)
      expect(defs[0].params.length).toBe(specs.length)

      for (const spec of specs) {
        const parsed = defs[0].params.find((p) => p.name === spec.name)
        expect(parsed).toBeDefined()
        expect(parsed.type).toBe(spec.type)
        const expectedRequired = spec.requiredMode === 'true' || spec.requiredMode === 'true-as-const'
        expect(parsed.required).toBe(expectedRequired)
      }
    }, { seed: 0x302b0001, runs: 60, label: 'BUG-302-tool-surface-required-as-const' })
  })

  it('operator verifies ui-functional-check spawns detached headless Chrome and reaps negative PGID with SIGKILL (BUG-315)', () => {
    // Given scripts/ui-functional-check.mjs source code
    const src = readFileSync(join(SCRIPTS_DIR, 'ui-functional-check.mjs'), 'utf8')

    // When verifying Chrome spawn and teardown invariants
    // Then Chrome spawns with detached: true and killChrome signals process.kill(-pid, 'SIGKILL') on process exit
    assertProperty(gen.constantFrom('SIGKILL'), (signal) => {
      expect(src).toMatch(/execFile\s*\(\s*chromeBin\s*,\s*chromeArgs\s*,\s*\{[^}]*detached:\s*true/)
      expect(src).toMatch(new RegExp(`process\\.kill\\(\\s*-pid\\s*,\\s*['"]${signal}['"]\\s*\\)`))
      expect(src).toMatch(/process\.on\(\s*['"]exit['"]\s*,\s*killChrome\s*\)/)
    }, { seed: 0x315b0001, runs: 5, label: 'BUG-315-ui-check-detached-pgid-kill' })
  })
})
