// home-guard-allow: PBT fixtures test DSH_HOME guard enforcement with isolated temp directories
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { assertProperty, gen } from '../packages/test-support/lib/pbt.js'
import { violationsIn } from './home-guard-check.mjs'
import { distributableContentError, MIN_SKILL_BYTES, PORTABLE_SKILLS } from './sync-skills.mjs'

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

function parseFrontmatter(content) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content)
  if (!m) return null
  const fields = {}
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z0-9_-]+):\s*(.+)$/.exec(line)
    if (kv) fields[kv[1]] = kv[2].trim().replace(/^['"]|['"]$/g, '')
  }
  return fields
}

describe('scripts profile, home guard, and skills property-based tests (A-BATCH-09)', () => {
  it('operator verifies sync-skills rejects symlink pointers and short stubs while accepting full markdown (BUG-037, BUG-171)', () => {
    // Given generated relative symlink-pointer strings, short stubs (< MIN_SKILL_BYTES), and valid distributable markdown
    const segArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz-', minLength: 3, maxLength: 10 })
    const caseArb = gen.record({
      prefix: gen.constantFrom('./', '../', '../../'),
      segA: segArb,
      segB: segArb,
      shortText: gen.string({ alphabet: 'abcd efgh\n', minLength: 0, maxLength: MIN_SKILL_BYTES - 1 }),
      validLen: gen.int(MIN_SKILL_BYTES, MIN_SKILL_BYTES + 400),
    })

    // When passing each category into distributableContentError
    // Then path pointers and short stubs return non-null error messages while valid >=512B markdown returns null
    assertProperty(caseArb, ({ prefix, segA, segB, shortText, validLen }) => {
      const ptr = `${prefix}${segA}/${segB}.md`
      const validMd = `---\nname: ${segA}\ndescription: Valid skill description\n---\n\n${'x'.repeat(validLen)}\n`
      expect(distributableContentError(ptr)).not.toBeNull()
      expect(distributableContentError(`${ptr}\n`)).not.toBeNull()
      expect(distributableContentError(shortText)).not.toBeNull()
      expect(distributableContentError(validMd)).toBeNull()
    }, { seed: 0x171b0001, runs: 60, label: 'BUG-037-171-sync-skills-distributable-gate' })

    // Verify canonical skills resolve cleanly without symlink-pointer remnants and PORTABLE_SKILLS stays populated
    expect(PORTABLE_SKILLS.size).toBeGreaterThan(0)
    const syncSrc = readFileSync(join(SCRIPTS_DIR, 'sync-skills.mjs'), 'utf8')
    expect(syncSrc).toContain('distributableContentError')
    expect(syncSrc).toContain('dereference: true')
  })

  it('operator verifies market-prefixed skills route to their matching kit-<market> package and all skill files carry valid YAML frontmatter (BUG-156, BUG-238)', () => {
    // Given all market prefixes and canonical skill files in .agents/skills and packages/*/assets/skills
    const marketPrefixArb = gen.constantFrom('cn', 'hk', 'us', 'crypto', 'futures', 'global')
    const syncSrc = readFileSync(join(SCRIPTS_DIR, 'sync-skills.mjs'), 'utf8')

    // When checking market routing rules and parsing YAML frontmatter on every skill file
    // Then each market prefix maps to kit-<market> (including futures-risk-checklist -> kit-futures) and every skill file has non-empty name + description
    assertProperty(marketPrefixArb, (market) => {
      expect(syncSrc).toContain(`skillName.startsWith('${market}-')`)
      expect(syncSrc).toContain(`MARKET_PACKAGES.${market}`)

      const checklistName = `${market}-risk-checklist`
      const canonical = join(REPO_ROOT, '.agents', 'skills', checklistName, 'SKILL.md')
      const kitAsset = join(REPO_ROOT, 'packages', `kit-${market}`, 'assets', 'skills', `${checklistName}.md`)
      const baseAsset = join(REPO_ROOT, 'packages', 'base', 'assets', 'skills', `${checklistName}.md`)

      expect(existsSync(canonical)).toBe(true)
      expect(existsSync(kitAsset)).toBe(true)
      expect(existsSync(baseAsset)).toBe(false)

      for (const file of [canonical, kitAsset]) {
        const text = readFileSync(file, 'utf8')
        expect(distributableContentError(text)).toBeNull()
        const fm = parseFrontmatter(text)
        expect(fm).not.toBeNull()
        expect(fm.name?.length ?? 0).toBeGreaterThan(0)
        expect(fm.description?.length ?? 0).toBeGreaterThan(0)
      }
    }, { seed: 0x156b0001, runs: 12, label: 'BUG-156-238-market-routing-and-frontmatter' })

    // Also audit every canonical SKILL.md under .agents/skills/
    const skillDirs = readdirSync(join(REPO_ROOT, '.agents', 'skills'), { withFileTypes: true }).filter((d) =>
      d.isDirectory(),
    )
    expect(skillDirs.length).toBeGreaterThan(0)
    for (const dir of skillDirs) {
      const skillFile = join(REPO_ROOT, '.agents', 'skills', dir.name, 'SKILL.md')
      if (!existsSync(skillFile)) continue
      const content = readFileSync(skillFile, 'utf8')
      const fm = parseFrontmatter(content)
      expect(fm, `missing frontmatter in ${dir.name}`).not.toBeNull()
      expect(fm.name?.length ?? 0, `empty name in ${dir.name}`).toBeGreaterThan(0)
      expect(fm.description?.length ?? 0, `empty description in ${dir.name}`).toBeGreaterThan(0)
    }
  })

  it('operator verifies refresh-profile validates arguments and missing profiles before checking PATH for dsh (BUG-251)', () => {
    // Given invalid CLI flags and nonexistent profile names with a minimal PATH lacking dsh
    const slugArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789', minLength: 4, maxLength: 10 })

    // When invoking scripts/refresh-profile.sh with PATH=/usr/bin:/bin (no dsh)
    // Then argument and missing-profile validation fail immediately without blaming missing dsh
    assertProperty(slugArb, (slug) => {
      const isolatedHome = makeTempDir('pbt-refresh-empty-trading-')
      const env = { HOME: isolatedHome, PATH: '/usr/bin:/bin', DSH_HOME: isolatedHome }

      const badFlag = spawnSync('bash', [join(SCRIPTS_DIR, 'refresh-profile.sh'), `--bogus-${slug}`], {
        env,
        encoding: 'utf8',
      })
      expect(badFlag.status).toBe(1)
      expect(badFlag.stderr).toContain('未知选项')
      expect(badFlag.stderr).not.toContain('找不到 dsh')

      const missingProf = spawnSync(
        'bash',
        [join(SCRIPTS_DIR, 'refresh-profile.sh'), '--dsh-home', isolatedHome, `missing-${slug}`],
        { env, encoding: 'utf8' },
      )
      expect(missingProf.status).toBe(1)
      expect(missingProf.stderr).toContain('profile 不存在')
      expect(missingProf.stderr).not.toContain('找不到 dsh')
    }, { seed: 0x251b0001, runs: 8, label: 'BUG-251-refresh-profile-arg-validation-first' })
  })

  it('operator verifies refresh-profile executes direct pnpm install and replaces directory shadow copies and stale symlinks across all core packages (BUG-045, BUG-052, BUG-138, BUG-311)', () => {
    // Given an isolated trading home with fake host core packages, directory shadows, nested alpha.2/rc.2 shadows, and stale desktop-cohort symlinks
    const coreSubsetArb = gen.record({
      profileSuffix: gen.int(1, 999),
      nestedPkg: gen.constantFrom(
        'dsh-tools',
        'dsh-llm',
        'dsh-scope',
        'dsh-timeout',
        'dsh-typert-protocol',
        'dsh-util-crypto',
        'dsh-settings',
        'dsh-skill',
        'dsh-tool-cordis',
        'dsh-app-boot',
        'dsh-atomic-write',
        'dsh-config-editor',
        'dsh-package-manifest',
      ),
      staleLinkPkg: gen.constantFrom('dsh-web-app', 'cosmokit', 'schemastery', 'dsh-brand', 'dsh-util-values'),
    })

    // When running refresh-profile.sh with fake pnpm and fake dsh shims
    // Then pnpm install runs directly (dsh plugin install is never called) and every directory copy and stale symlink is relinked to HOST_ROOT
    assertProperty(coreSubsetArb, ({ profileSuffix, nestedPkg, staleLinkPkg }) => {
      const root = makeTempDir('pbt-refresh-e2e-trading-')
      const dshHome = join(root, 'home-trading')
      const profileName = `pbt-prof-${profileSuffix}`
      const profileDir = join(dshHome, 'profiles', profileName)
      const fakeBin = join(root, 'bin')
      const fakeHostPkg = join(root, 'fake-host-dsh')
      const fakeHostRoot = join(fakeHostPkg, 'node_modules', '@deepseek-ai')
      const staleCohortRoot = join(root, 'stale-desktop-cohort', '@deepseek-ai')
      const logFile = join(root, 'invocations.log')

      mkdirSync(profileDir, { recursive: true })
      mkdirSync(fakeBin, { recursive: true })
      mkdirSync(staleCohortRoot, { recursive: true })

      const allCore = [
        'dsh-web-app', 'dsh-tools', 'cosmokit', 'schemastery', 'dsh-agent-presets',
        'dsh-agent-preset-registry', 'dsh-brand', 'dsh-util-values', 'dsh-settings',
        'dsh-skill', 'dsh-tool-cordis', 'dsh-llm', 'dsh-scope', 'dsh-timeout',
        'dsh-typert-protocol', 'dsh-util-crypto', 'dsh-app-boot', 'dsh-atomic-write',
        'dsh-config-editor', 'dsh-package-manifest', 'cordis', 'cordis-plugin-loader',
      ]
      for (const pkg of allCore) {
        const dir = join(fakeHostRoot, pkg)
        mkdirSync(dir, { recursive: true })
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${pkg}`, version: '1.0.0' }))
      }
      const staleTarget = join(staleCohortRoot, staleLinkPkg)
      mkdirSync(staleTarget, { recursive: true })

      writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: profileName, dependencies: {} }))
      writeFileSync(join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\noverrides:\n')

      // Fake dsh binary under fakeHostPkg/bin/dsh so realpath resolves HOST_ROOT automatically
      mkdirSync(join(fakeHostPkg, 'bin'), { recursive: true })
      const fakeDshReal = join(fakeHostPkg, 'bin', 'dsh')
      writeFileSync(
        fakeDshReal,
        `#!/usr/bin/env bash\necho "DSH:$*" >> ${JSON.stringify(logFile)}\nexit 0\n`,
      )
      chmodSync(fakeDshReal, 0o755)
      symlinkSync(fakeDshReal, join(fakeBin, 'dsh'))

      // Fake pnpm shim simulates pnpm install materializing top-level directory shadows, nested shadows, and a stale symlink
      const fakePnpm = join(fakeBin, 'pnpm')
      writeFileSync(
        fakePnpm,
        [
          '#!/usr/bin/env bash',
          `echo "PNPM:$*" >> ${JSON.stringify(logFile)}`,
          `mkdir -p node_modules/@deepseek-ai/dsh-tools`,
          `mkdir -p node_modules/@deepseek-ai/cordis`,
          `mkdir -p node_modules/@deepseek-ai/cordis-plugin-loader`,
          `mkdir -p node_modules/@dshtrading/router/node_modules/@deepseek-ai/${nestedPkg}`,
          `mkdir -p node_modules/@deepseek-ai`,
          `rm -rf node_modules/@deepseek-ai/${staleLinkPkg}`,
          `ln -s ${JSON.stringify(staleTarget)} node_modules/@deepseek-ai/${staleLinkPkg}`,
          'exit 0',
        ].join('\n') + '\n',
      )
      chmodSync(fakePnpm, 0o755)

      const res = spawnSync(
        'bash',
        [join(SCRIPTS_DIR, 'refresh-profile.sh'), '--dsh-home', dshHome, profileName],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            DSH_HOME: dshHome,
            DSH_TRADING_HOST_ROOT: '',
            PATH: `${fakeBin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
          },
          encoding: 'utf8',
        },
      )
      expect(res.status, res.stderr || res.stdout).toBe(0)

      // BUG-311: direct pnpm install executed; dsh plugin install was NOT invoked
      const logText = readFileSync(logFile, 'utf8')
      expect(logText).toContain('PNPM:install')
      expect(logText).not.toContain('DSH:plugin')

      // BUG-045: top-level directory shadow copy relinked to HOST_ROOT (including dynamically discovered cordis packages)
      for (const topPkg of ['dsh-tools', 'cordis', 'cordis-plugin-loader']) {
        const topShadow = join(profileDir, 'node_modules', '@deepseek-ai', topPkg)
        expect(lstatSync(topShadow).isSymbolicLink()).toBe(true)
        expect(readlinkSync(topShadow)).toBe(join(fakeHostRoot, topPkg))
      }

      // BUG-052: nested alpha.2/rc.2 core shadow copy relinked to HOST_ROOT
      const nestedShadow = join(profileDir, 'node_modules', '@dshtrading', 'router', 'node_modules', '@deepseek-ai', nestedPkg)
      expect(lstatSync(nestedShadow).isSymbolicLink()).toBe(true)
      expect(readlinkSync(nestedShadow)).toBe(join(fakeHostRoot, nestedPkg))

      // BUG-138: stale desktop-cohort symlink replaced with active HOST_ROOT symlink
      const relinkedStale = join(profileDir, 'node_modules', '@deepseek-ai', staleLinkPkg)
      expect(lstatSync(relinkedStale).isSymbolicLink()).toBe(true)
      expect(readlinkSync(relinkedStale)).toBe(join(fakeHostRoot, staleLinkPkg))
    }, { seed: 0x045b0001, runs: 3, label: 'BUG-045-052-138-311-refresh-profile-e2e' })
  })

  it('operator verifies profile-config-preflight detects version drift across non-private packages while exempting private packages (BUG-140)', () => {
    // Given isolated trading profiles with installed @dshtrading/* copies at generated versions
    const verArb = gen.tuple(gen.int(0, 3), gen.int(1, 9), gen.int(0, 9))
    const caseArb = gen.record({
      verATuple: verArb,
      verBTuple: verArb,
      privateVerTuple: verArb,
    })

    // When invoking scripts/profile-config-preflight.sh
    // Then non-private version drift fails exit 1 naming both versions, uniform versions pass even if private differs, and --allow-version-drift warns with exit 0
    assertProperty(caseArb, ({ verATuple, verBTuple, privateVerTuple }) => {
      const verA = verATuple.join('.')
      const verB = verBTuple.join('.')
      const privateVer = privateVerTuple.join('.')
      const root = makeTempDir('pbt-preflight-trading-')
      const dshHome = join(root, 'home-trading')
      const profileDir = join(dshHome, 'profiles', 'trading-drift')
      const nmTrading = join(profileDir, 'node_modules', '@dshtrading')
      mkdirSync(join(nmTrading, 'pkg-a'), { recursive: true })
      mkdirSync(join(nmTrading, 'pkg-b'), { recursive: true })
      mkdirSync(join(nmTrading, 'pkg-priv'), { recursive: true })

      writeFileSync(join(profileDir, 'package.json'), JSON.stringify({ name: 'trading-drift', dependencies: {} }))
      writeFileSync(join(nmTrading, 'pkg-a', 'package.json'), JSON.stringify({ name: '@dshtrading/pkg-a', version: verA }))
      writeFileSync(join(nmTrading, 'pkg-b', 'package.json'), JSON.stringify({ name: '@dshtrading/pkg-b', version: verB }))
      writeFileSync(
        join(nmTrading, 'pkg-priv', 'package.json'),
        JSON.stringify({ name: '@dshtrading/pkg-priv', version: privateVer, private: true }),
      )

      const strictRes = spawnSync('bash', [join(SCRIPTS_DIR, 'profile-config-preflight.sh'), 'trading-drift'], {
        cwd: REPO_ROOT,
        env: { ...process.env, DSH_HOME: dshHome },
        encoding: 'utf8',
      })
      const drifted = verA !== verB
      expect(strictRes.status).toBe(drifted ? 1 : 0)
      if (drifted) {
        expect(strictRes.stdout).toContain('版本漂移')
        expect(strictRes.stdout).toContain(verA)
        expect(strictRes.stdout).toContain(verB)

        const allowRes = spawnSync(
          'bash',
          [join(SCRIPTS_DIR, 'profile-config-preflight.sh'), '--allow-version-drift', 'trading-drift'],
          { cwd: REPO_ROOT, env: { ...process.env, DSH_HOME: dshHome }, encoding: 'utf8' },
        )
        expect(allowRes.status).toBe(0)
        expect(allowRes.stdout).toContain('WARN 版本漂移')
      }
    }, { seed: 0x140b0001, runs: 10, label: 'BUG-140-preflight-version-drift' })
  })

  it('operator verifies ui-functional-check, clean-knowledge-author-tags, and profile-config-preflight reject non-trading DSH_HOME fail-closed (BUG-196, BUG-197)', () => {
    // Given arbitrary non-trading DSH_HOME paths (e.g. ~/.dsh, /tmp/host-xyz)
    const nonTradingArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789', minLength: 3, maxLength: 10 })

    // When checking ui-functional-check with home-guard violationsIn and running clean-knowledge + preflight with non-trading DSH_HOME
    // Then ui-functional-check satisfies home-guard, unguarded scripts fail violationsIn, and both CLIs exit 2 fail-closed
    const uiSrc = readFileSync(join(SCRIPTS_DIR, 'ui-functional-check.mjs'), 'utf8')
    expect(violationsIn(uiSrc, 'scripts/ui-functional-check.mjs')).toEqual([])
    expect(uiSrc).toContain("includes('-trading')")

    const unguardedSample = 'const h = process.env.DSH_HOME || "/tmp/foo"\nconsole.log(h)\n'
    expect(violationsIn(unguardedSample, 'scripts/fake.mjs').length).toBeGreaterThan(0)

    assertProperty(nonTradingArb, (slug) => {
      const badHome = `/tmp/host-${slug}/.dsh`
      const cleanRes = spawnSync(process.execPath, [join(SCRIPTS_DIR, 'clean-knowledge-author-tags.mjs')], {
        cwd: REPO_ROOT,
        env: { ...process.env, DSH_HOME: badHome },
        encoding: 'utf8',
      })
      expect(cleanRes.status).toBe(2)
      expect(cleanRes.stderr).toContain('拒绝执行')

      const preflightRes = spawnSync('bash', [join(SCRIPTS_DIR, 'profile-config-preflight.sh'), 'trading-web'], {
        cwd: REPO_ROOT,
        env: { ...process.env, DSH_HOME: badHome },
        encoding: 'utf8',
      })
      expect(preflightRes.status).toBe(2)
      expect(preflightRes.stderr).toContain('拒绝执行')
    }, { seed: 0x197b0001, runs: 10, label: 'BUG-196-197-non-trading-home-guard' })
  })

  it('operator verifies dsh-trading wrapper preserves *-trading* DSH_HOME and overrides unset or host DSH_HOME to ~/.dsh-trading (BUG-198)', () => {
    // Given arbitrary DSH_HOME env inputs across unset, host non-trading, and valid *-trading* paths
    const slugArb = gen.string({ alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789', minLength: 3, maxLength: 8 })
    const inputArb = gen.record({
      kind: gen.constantFrom('unset', 'non-trading', 'trading'),
      slug: slugArb,
    })

    // When invoking scripts/home/dsh-trading with a fake dsh binary printing $DSH_HOME
    // Then *-trading* inputs pass through verbatim while unset/non-trading inputs resolve to $HOME/.dsh-trading
    const root = makeTempDir('pbt-wrapper-')
    const fakeBin = join(root, 'bin')
    const fakeHome = join(root, 'userhome')
    mkdirSync(fakeBin, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })
    const fakeDsh = join(fakeBin, 'dsh')
    writeFileSync(fakeDsh, '#!/bin/sh\nprintf "%s" "$DSH_HOME"\n')
    chmodSync(fakeDsh, 0o755)

    assertProperty(inputArb, ({ kind, slug }) => {
      const value =
        kind === 'unset'
          ? undefined
          : kind === 'non-trading'
            ? `/tmp/${slug}/.dsh`
            : `/tmp/${slug}-trading-custom`
      const env = { HOME: fakeHome, PATH: `${fakeBin}:/usr/bin:/bin` }
      if (value !== undefined) env.DSH_HOME = value

      const res = spawnSync('sh', [join(SCRIPTS_DIR, 'home', 'dsh-trading'), '--help'], {
        env,
        encoding: 'utf8',
      })
      expect(res.status).toBe(0)
      if (kind === 'trading') {
        expect(res.stdout).toBe(value)
        expect(res.stderr).toBe('')
      } else {
        expect(res.stdout).toBe(join(fakeHome, '.dsh-trading'))
        if (kind === 'non-trading') {
          expect(res.stderr).toContain('忽略继承的 DSH_HOME')
        }
      }
    }, { seed: 0x198b0001, runs: 25, label: 'BUG-198-dsh-trading-wrapper-home-guard' })
  })
})
