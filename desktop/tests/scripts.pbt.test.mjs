/**
 * Deterministic property-based tests for desktop build, packaging, prune, dotfile restore, and drill scripts.
 * Covers A-BATCH-08-DESKTOP historical bugs:
 *   BUG-084, BUG-148, BUG-214, BUG-300, BUG-332, BUG-334, BUG-353.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALNUM, LOWER, assertProperty, gen } from './_pbt-helper.mjs';
import {
  DIRECT_TRADING_PACKAGES,
  REGISTRY_DEPENDENCIES,
  assertHostCohort,
  assertSeedPatchRowsResolve,
  spawnOptionsFor,
} from '../scripts/build-runtime.mjs';
import { localHostProcesses, ownProcesses, parsePs } from '../scripts/attach-electron-drill.mjs';
import { isMachO, isResigned, restore } from '../scripts/restore-mygo-dotfiles.mjs';
import { PLATFORM_PACKAGES, keepTags, plan, prune } from '../scripts/prune-mygo-payload.mjs';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.join(testsDir, '..');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function writeFile(target, content, mode) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
  if (mode !== undefined) fs.chmodSync(target, mode);
}

// BUG-084: Windows requires shell: true for pnpm .cmd shims; POSIX platforms stay shell: false.
test('operator verifies build-runtime spawnOptionsFor enables shell strictly on win32 (BUG-084)', () => {
  // Given: arbitrary platform identifiers and environment maps
  const arb = gen.record({
    platform: gen.oneOf(
      gen.constantFrom('win32', 'darwin', 'linux', 'freebsd', 'aix', 'sunos'),
      gen.string({ min: 1, max: 10, alphabet: LOWER }),
    ),
    key: gen.string({ min: 2, max: 8, alphabet: LOWER }),
    val: gen.string({ min: 0, max: 12, alphabet: ALNUM }),
  });

  // When / Then: shell is true iff platform === 'win32' and env is cloned without mutation aliasing
  assertProperty(arb, ({ platform, key, val }) => {
    const baseEnv = { [key]: val };
    const opts = spawnOptionsFor(platform, baseEnv);
    assert.equal(opts.shell, platform === 'win32');
    assert.equal(opts.env[key], val);
    opts.env[key] = 'mutated';
    assert.equal(baseEnv[key], val);
  }, { label: 'BUG-084', runs: 80 });
});

// BUG-148: Host closure census passes iff every @deepseek-ai/dsh-* package matches hostVersion.
test('operator verifies assertHostCohort rejects any mixed-generation dsh-* package and passes uniform cohorts (BUG-148)', () => {
  // Given: arbitrary host versions, dsh-* subpackages, non-dsh siblings, and optional version mismatches
  const verGen = gen.map(
    gen.record({ maj: gen.int(0, 3), min: gen.int(0, 9), pat: gen.int(0, 9), pre: gen.int(1, 5) }),
    ({ maj, min, pat, pre }) => `${maj}.${min}.${pat}-alpha.${pre}`,
  );
  const arb = gen.record({
    hostVersion: verGen,
    staleVersion: verGen,
    pkgSuffixes: gen.array(gen.string({ min: 2, max: 8, alphabet: LOWER }), { min: 1, max: 5 }),
    staleMask: gen.array(gen.bool(), { min: 5, max: 5 }),
  });

  // When / Then: uniform cohorts pass; any mismatched dsh-* package throws naming all offenders
  assertProperty(arb, ({ hostVersion, staleVersion, pkgSuffixes, staleMask }) => {
    const names = [...new Set(pkgSuffixes.map((s) => `dsh-${s}`))];
    withTempDir('pbt-host-cohort-', (scopeDir) => {
      // Non-dsh sibling inside @deepseek-ai with different version should not trigger false positive
      writeFile(path.join(scopeDir, 'libreoffice-kit', 'package.json'), JSON.stringify({ name: '@deepseek-ai/libreoffice-kit', version: '9.9.9' }));
      const expectedOffenders = [];
      names.forEach((name, idx) => {
        const useStale = staleMask[idx % staleMask.length] && staleVersion !== hostVersion;
        const version = useStale ? staleVersion : hostVersion;
        if (useStale) expectedOffenders.push(`${name}@${version}`);
        writeFile(path.join(scopeDir, name, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${name}`, version }));
      });
      if (expectedOffenders.length === 0) {
        assert.doesNotThrow(() => assertHostCohort(hostVersion, scopeDir));
      } else {
        assert.throws(
          () => assertHostCohort(hostVersion, scopeDir),
          (err) => expectedOffenders.every((offender) => err.message.includes(offender)),
        );
      }
    });
  }, { label: 'BUG-148', runs: 40 });
});

// BUG-214: Attach drill scopes local host checks to own process tree / PGID and keeps detached group cleanup.
test('operator verifies attach-electron-drill ignores unrelated trading-web hosts and keeps group cleanup (BUG-214)', () => {
  // Given: synthetic ps tables with drill descendants, same-PGID peers, and unrelated foreign trading-web processes
  const drillSource = fs.readFileSync(path.join(desktopDir, 'scripts', 'attach-electron-drill.mjs'), 'utf8');
  assert.equal(drillSource.includes('detached: true'), true);
  assert.equal(drillSource.includes("process.kill(-pid, 'SIGKILL')"), true);

  const arb = gen.record({
    rootPid: gen.int(1000, 9000),
    foreignCount: gen.int(1, 5),
    ownChildren: gen.int(1, 4),
    spawnOwnLocalHost: gen.bool(),
    spawnPgidSiblingHost: gen.bool(),
  });

  // When / Then: parsePs + ownProcesses + localHostProcesses flag only own tree/PGID hosts, never foreign ones
  assertProperty(arb, ({ rootPid, foreignCount, ownChildren, spawnOwnLocalHost, spawnPgidSiblingHost }) => {
    const lines = [
      `  ${rootPid}   1 ${rootPid} /app/electron desktop`,
    ];
    let parent = rootPid;
    let nextPid = rootPid + 10;
    for (let i = 0; i < ownChildren; i += 1) {
      const cmd = i === ownChildren - 1 && spawnOwnLocalHost
        ? 'node /opt/dsh/bin.js --profile trading-web --port 4123'
        : `/app/electron --type=renderer-${i}`;
      lines.push(`  ${nextPid} ${parent} ${rootPid} ${cmd}`);
      parent = nextPid;
      nextPid += 1;
    }
    if (spawnPgidSiblingHost) {
      lines.push(`  ${nextPid}   1 ${rootPid} node /opt/dsh/bin.js --profile trading-web --port 4124`);
      nextPid += 1;
    }
    for (let i = 0; i < foreignCount; i += 1) {
      const fPid = 20000 + i * 3;
      lines.push(`  ${fPid}   1 ${fPid} node /user/dsh/bin.js --profile trading-web --port ${5000 + i}`);
    }
    lines.push('malformed header line');

    const rows = parsePs(lines.join('\n'));
    const own = ownProcesses(rows, rootPid);
    const hosts = localHostProcesses(rows, rootPid);
    const expectedOwnCount = 1 + ownChildren + (spawnPgidSiblingHost ? 1 : 0);
    assert.equal(own.length, expectedOwnCount);
    assert.equal(own.some((r) => r.pid >= 20000), false);
    const expectedHostCount = (spawnOwnLocalHost ? 1 : 0) + (spawnPgidSiblingHost ? 1 : 0);
    assert.equal(hosts.length, expectedHostCount);
  }, { label: 'BUG-214', runs: 80 });
});

// BUG-300: Every plugin row in seed cordis.patch.yml must resolve in node_modules and in build-runtime deps.
test('operator verifies assertSeedPatchRowsResolve fails closed on missing plugins and repo seed rows are declared (BUG-300)', () => {
  // Given: real desktop/runtime/profile-trading/cordis.patch.yml plus generated patch layers
  const realPatch = fs.readFileSync(path.join(desktopDir, 'runtime', 'profile-trading', 'cordis.patch.yml'), 'utf8');
  const realNames = [...realPatch.matchAll(/^\s*-?\s*name:\s*['"]?([^'"\s]+)['"]?\s*$/gm)].map((m) => m[1]);
  const declaredDeps = new Set([...DIRECT_TRADING_PACKAGES, ...Object.keys(REGISTRY_DEPENDENCIES)]);
  assert.ok(realNames.length > 0);
  for (const name of realNames) {
    assert.equal(declaredDeps.has(name), true, `missing seed dependency for patch row ${name}`);
  }

  const pkgGen = gen.map(
    gen.record({ scoped: gen.bool(), scope: gen.string({ min: 2, max: 6, alphabet: LOWER }), name: gen.string({ min: 2, max: 8, alphabet: LOWER }) }),
    ({ scoped, scope, name }) => (scoped ? `@${scope}/${name}` : name),
  );
  const arb = gen.record({
    plugins: gen.array(pkgGen, { min: 1, max: 5 }),
    dropOne: gen.bool(),
    dropIdx: gen.int(0, 4),
  });

  // When / Then: assertSeedPatchRowsResolve succeeds iff every patched plugin directory exists in node_modules
  assertProperty(arb, ({ plugins, dropOne, dropIdx }) => {
    const unique = [...new Set(plugins)];
    const dropped = dropOne ? unique[dropIdx % unique.length] : null;
    withTempDir('pbt-patch-rows-', (profileDir) => {
      const yamlLines = ['insert:'];
      for (const name of unique) {
        yamlLines.push(`  - id: row-${name.replace(/[^a-z0-9]/g, '-')}`);
        yamlLines.push(`    name: '${name}'`);
        if (name !== dropped) {
          writeFile(path.join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), JSON.stringify({ name }));
        }
      }
      writeFile(path.join(profileDir, 'cordis.patch.yml'), yamlLines.join('\n') + '\n');
      if (dropped === null) {
        assert.equal(assertSeedPatchRowsResolve(profileDir), unique.length);
      } else {
        assert.throws(() => assertSeedPatchRowsResolve(profileDir), (err) => err.message.includes(dropped));
      }
    });
  }, { label: 'BUG-300', runs: 40 });
});

// BUG-332: restore-mygo-dotfiles restores all omitted dotfiles/dotdirs idempotently and refuses non-dot drift/extras.
test('operator verifies restore-mygo-dotfiles restores arbitrary hidden subtrees and fails closed on non-dot loss (BUG-332)', () => {
  // Given: random staged payloads with regular files and nested dotfiles/dotdirs
  const segGen = gen.string({ min: 2, max: 7, alphabet: LOWER });
  const arb = gen.record({
    regularName: segGen,
    dotFile: segGen,
    dotDir: segGen,
    nestedFile: segGen,
    payload: gen.string({ min: 1, max: 64, alphabet: ALNUM }),
    injectExtra: gen.bool(),
    dropRegular: gen.bool(),
  });

  // When / Then: pure dotfile loss restores byte-for-byte idempotently; extra or non-dot loss fails closed without writing
  assertProperty(arb, ({ regularName, dotFile, dotDir, nestedFile, payload, injectExtra, dropRegular }) => {
    withTempDir('pbt-dotfiles-', (root) => {
      const source = path.join(root, 'source');
      const bundle = path.join(root, 'bundle');
      const regRel = `host/pkg/${regularName}.js`;
      const dotFileRel = `host/pkg/.${dotFile}.json`;
      const nestedDotRel = `host/.${dotDir}/${nestedFile}.txt`;
      writeFile(path.join(source, regRel), `reg:${payload}`, 0o644);
      writeFile(path.join(source, dotFileRel), `dot:${payload}`, 0o640);
      writeFile(path.join(source, nestedDotRel), `nested:${payload}`, 0o644);
      fs.mkdirSync(bundle, { recursive: true });
      if (!dropRegular) writeFile(path.join(bundle, regRel), `reg:${payload}`, 0o644);
      if (injectExtra) writeFile(path.join(bundle, 'host/unexpected-extra.txt'), 'stray');

      if (injectExtra) {
        assert.throws(() => restore({ source, bundle }), /the staged payload does not/);
        assert.equal(fs.existsSync(path.join(bundle, dotFileRel)), false);
      } else if (dropRegular) {
        assert.throws(() => restore({ source, bundle }), /not dotfiles/);
        assert.equal(fs.existsSync(path.join(bundle, dotFileRel)), false);
      } else {
        const rep = restore({ source, bundle });
        assert.equal(rep.missing, 3);
        assert.equal(rep.copied, 3);
        assert.equal(fs.readFileSync(path.join(bundle, dotFileRel), 'utf8'), `dot:${payload}`);
        assert.equal(fs.readFileSync(path.join(bundle, nestedDotRel), 'utf8'), `nested:${payload}`);
        if (process.platform !== 'win32') {
          assert.equal(fs.statSync(path.join(bundle, dotFileRel)).mode & 0o777, 0o640);
        }
        const check = restore({ source, bundle, check: true });
        assert.equal(check.missing, 0);
      }
    });
  }, { label: 'BUG-332', runs: 35 });
});

// BUG-334: Re-signed grown Mach-O binaries are accepted as resigned; unsigned, shrunken, or non-Mach-O drift fails closed.
test('operator verifies restore-mygo-dotfiles distinguishes re-signed Mach-O binaries from true drift (BUG-334)', () => {
  // Given: arbitrary Mach-O magic headers, growth/shrink deltas, and signature verification outcomes
  const MACHO_HEADERS = [
    Buffer.from([0xfe, 0xed, 0xfa, 0xce]),
    Buffer.from([0xfe, 0xed, 0xfa, 0xcf]),
    Buffer.from([0xcf, 0xfa, 0xed, 0xfe]),
    Buffer.from([0xca, 0xfe, 0xba, 0xbe]),
    Buffer.from([0xbe, 0xba, 0xfe, 0xca]),
    Buffer.from([0xca, 0xfe, 0xba, 0xbf]),
  ];
  const arb = gen.record({
    headerIdx: gen.int(0, MACHO_HEADERS.length - 1),
    isMachOBinary: gen.bool(),
    baseSize: gen.int(16, 128),
    delta: gen.constantFrom(-8, 0, 16, 64),
    signedOk: gen.bool(),
  });

  // When / Then: only grown Mach-O with valid signature counts as resigned; all other size diffs fail closed as drift
  assertProperty(arb, ({ headerIdx, isMachOBinary, baseSize, delta, signedOk }) => {
    withTempDir('pbt-macho-', (root) => {
      const source = path.join(root, 'source');
      const bundle = path.join(root, 'bundle');
      const magic = isMachOBinary ? MACHO_HEADERS[headerIdx] : Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
      const stagedBuf = Buffer.concat([magic, Buffer.alloc(baseSize, 0x41)]);
      const shippedSize = Math.max(4, baseSize + delta);
      const shippedBuf = Buffer.concat([magic, Buffer.alloc(shippedSize, 0x42)]);
      const rel = 'node/bin/native.node';
      writeFile(path.join(source, rel), stagedBuf);
      writeFile(path.join(bundle, rel), shippedBuf);
      writeFile(path.join(source, 'host/.manifest.json'), '{}');
      fs.mkdirSync(path.join(bundle, 'host'), { recursive: true });

      assert.equal(isMachO(path.join(source, rel)), isMachOBinary);
      const expectResigned = isMachOBinary && shippedBuf.length > stagedBuf.length && signedOk;
      assert.equal(isResigned(path.join(source, rel), path.join(bundle, rel), () => signedOk), expectResigned);

      if (shippedBuf.length === stagedBuf.length || expectResigned) {
        const rep = restore({ source, bundle, verifySigned: () => signedOk });
        assert.deepEqual(rep.resigned, expectResigned ? [rel] : []);
        assert.equal(fs.existsSync(path.join(bundle, 'host/.manifest.json')), true);
      } else {
        assert.throws(() => restore({ source, bundle, verifySigned: () => signedOk }), /different content/);
        assert.equal(fs.existsSync(path.join(bundle, 'host/.manifest.json')), false);
      }
    });
  }, { label: 'BUG-334', runs: 40 });
});

// BUG-353: prune-mygo-payload skips source maps inside removed platform packages (zero ENOENT, idempotent).
test('operator verifies prune-mygo-payload skips nested source maps in removed platform packages without ENOENT (BUG-353)', () => {
  // Given: arbitrary target platforms and randomized subsets of single-tag & multi-tag platform packages with nested .map files
  const entries = Object.entries(PLATFORM_PACKAGES);
  const arb = gen.record({
    platform: gen.constantFrom('darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64', 'darwin-universal'),
    pickMask: gen.array(gen.bool(), { min: entries.length, max: entries.length }),
    mapDepth: gen.int(1, 3),
  });

  // When / Then: prune removes all foreign packages & remaining .map files without ENOENT, preserves kept & node/, and is idempotent
  assertProperty(arb, ({ platform, pickMask, mapDepth }) => {
    const keepSet = new Set(keepTags(platform));
    withTempDir('pbt-prune-', (root) => {
      fs.mkdirSync(path.join(root, 'host', 'node_modules'), { recursive: true });
      fs.mkdirSync(path.join(root, 'profile-trading', 'node_modules'), { recursive: true });
      // Plain package with a .map file and .js/.d.ts files that must survive
      writeFile(path.join(root, 'host', 'node_modules', 'plain-pkg', 'package.json'), JSON.stringify({ name: 'plain-pkg' }));
      writeFile(path.join(root, 'host', 'node_modules', 'plain-pkg', 'lib', 'index.js'), 'export default 1;\n');
      writeFile(path.join(root, 'host', 'node_modules', 'plain-pkg', 'lib', 'index.js.map'), '{"version":3}');
      // Out-of-scope node/ binding that must remain untouched
      writeFile(path.join(root, 'node', 'lib', 'node_modules', 'out-pkg', 'package.json'), JSON.stringify({ name: 'out-pkg', os: ['win32'], cpu: ['x64'] }));

      const expectedRemovedPkgs = [];
      const expectedKeptPkgs = [];
      entries.forEach(([name, spec], idx) => {
        if (!pickMask[idx] && name !== '@deepseek-ai/dsh-cua-windows' && name !== '@deepseek-ai/dsh-cua-macos') return;
        const tags = Array.isArray(spec) ? spec : [spec];
        const osSet = [...new Set(tags.map((t) => t.slice(0, t.lastIndexOf('-'))))];
        const cpuSet = [...new Set(tags.map((t) => t.slice(t.lastIndexOf('-') + 1)))];
        const manifest = { name, os: osSet };
        if (tags.length === 1) manifest.cpu = cpuSet;
        const tree = idx % 2 === 0 ? 'host' : 'profile-trading';
        const pkgDir = path.join(root, tree, 'node_modules', ...name.split('/'));
        writeFile(path.join(pkgDir, 'package.json'), JSON.stringify(manifest));
        const nestedSegs = Array.from({ length: mapDepth }, (_, d) => `d${d}`);
        writeFile(path.join(pkgDir, ...nestedSegs, 'mod.js'), 'export const x = 1;\n');
        writeFile(path.join(pkgDir, ...nestedSegs, 'mod.js.map'), '{"version":3,"file":"mod.js"}');
        if (tags.some((t) => keepSet.has(t))) expectedKeptPkgs.push({ pkgDir, mapPath: path.join(pkgDir, ...nestedSegs, 'mod.js.map') });
        else expectedRemovedPkgs.push(pkgDir);
      });

      const first = prune({ root, platform });
      assert.equal(first.problems.length, 0);
      for (const dir of expectedRemovedPkgs) assert.equal(fs.existsSync(dir), false);
      for (const { pkgDir, mapPath } of expectedKeptPkgs) {
        assert.equal(fs.existsSync(pkgDir), true);
        assert.equal(fs.existsSync(mapPath), false);
      }
      assert.equal(fs.existsSync(path.join(root, 'host', 'node_modules', 'plain-pkg', 'lib', 'index.js')), true);
      assert.equal(fs.existsSync(path.join(root, 'host', 'node_modules', 'plain-pkg', 'lib', 'index.js.map')), false);
      assert.equal(fs.existsSync(path.join(root, 'node', 'lib', 'node_modules', 'out-pkg', 'package.json')), true);

      const second = plan({ root, platform });
      assert.equal(second.problems.length, 0);
      assert.equal(second.removed.length, 0);
    });
  }, { label: 'BUG-353', runs: 25 });
});
