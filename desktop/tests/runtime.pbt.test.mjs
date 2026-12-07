/**
 * Deterministic property-based tests for desktop runtime, hooks, startup pages, and attach mode.
 * Covers A-BATCH-08-DESKTOP historical bugs:
 *   BUG-082, BUG-105, BUG-108, BUG-110, BUG-124, BUG-135, BUG-153,
 *   BUG-264, BUG-281, BUG-298, BUG-299, BUG-303, BUG-304.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ALNUM, HEX, LOWER, assertAsyncProperty, assertProperty, gen } from './_pbt-helper.mjs';
import { normalizeHostSymbols } from '../src/host-symbol-normalizer.mjs';
import { armExitTracerForShellChild, installExitTracer } from '../src/host-exit-tracer.mjs';
import { createOrphanGuard, installOrphanGuard, isProcessAlive } from '../src/host-orphan-guard.mjs';

const require = createRequire(import.meta.url);
const rt = require('../src/runtime.cjs');
const attachMode = require('../src/attach-mode.cjs');
const { createDeviceCredential } = require('../src/device-credential.cjs');

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.join(testsDir, '..', 'src');

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

// BUG-082: Never probe port 3080 or attach to non-private / unconfigured / unauthenticated targets.
test('operator verifies desktop boot never probes port 3080 and attach-mode fails closed across arbitrary URLs (BUG-082)', () => {
  // Given: desktop/src/main.cjs and arbitrary URL/origin combinations
  const mainSource = fs.readFileSync(path.join(srcDir, 'main.cjs'), 'utf8');
  const publicUrlGen = gen.record({
    scheme: gen.constantFrom('http', 'https'),
    label: gen.string({ min: 3, max: 10, alphabet: LOWER }),
    tld: gen.constantFrom('com', 'org', 'net', 'io', 'dev'),
    port: gen.int(80, 65535),
  });
  const privateUrlGen = gen.oneOf(
    gen.map(gen.int(1024, 65535), (p) => `http://127.0.0.1:${p}/`),
    gen.map(gen.int(1024, 65535), (p) => `http://localhost:${p}`),
    gen.map(gen.record({ a: gen.int(0, 255), b: gen.int(1, 254), p: gen.int(1024, 65535) }), ({ a, b, p }) => `http://10.${a}.${b}.1:${p}/`),
    gen.map(gen.record({ b: gen.int(0, 255), c: gen.int(1, 254), p: gen.int(1024, 65535) }), ({ b, c, p }) => `https://192.168.${b}.${c}:${p}`),
    gen.map(gen.record({ b: gen.int(16, 31), c: gen.int(1, 254), p: gen.int(1024, 65535) }), ({ b, c, p }) => `http://172.${b}.0.${c}:${p}`),
    gen.map(gen.record({ h: gen.string({ min: 2, max: 8, alphabet: LOWER }), sfx: gen.constantFrom('.local', '.lan', '.internal'), p: gen.int(1024, 65535) }), ({ h, sfx, p }) => `http://${h}${sfx}:${p}/`),
  );

  // When / Then: main.cjs carries zero port-3080 attach probe
  assert.equal(mainSource.includes('3080'), false);
  assertProperty(publicUrlGen, ({ scheme, label, tld, port }) => {
    const decision = attachMode.resolveHostMode({ botUrl: `${scheme}://${label}.${tld}:${port}` });
    assert.equal(decision.mode, 'local');
  }, { label: 'BUG-082-public-url', runs: 60 });

  assertProperty(gen.constantFrom('', '   ', 'not-a-url', 'ftp://127.0.0.1:3080', 'file:///tmp/x', 'ws://127.0.0.1:3080'), (bad) => {
    assert.equal(attachMode.resolveHostMode({ botUrl: bad }).mode, 'local');
  }, { label: 'BUG-082-bad-url', runs: 30 });

  assertProperty(privateUrlGen, (botUrl) => {
    const decision = attachMode.resolveHostMode({ botUrl });
    assert.equal(decision.mode, 'attach');
    assert.equal(decision.url.endsWith('/'), false);
    const parsed = new URL(decision.url);
    const sameOrigin = attachMode.attachRequestHeaders({ requestUrl: `${parsed.origin}/v1/state`, botUrl: decision.url, authorization: 'Bearer tok' });
    assert.deepEqual(sameOrigin, { authorization: 'Bearer tok' });
    const crossOrigin = attachMode.attachRequestHeaders({ requestUrl: `http://127.0.0.1:${Number(parsed.port || 80) === 9999 ? 9998 : 9999}/v1/state`, botUrl: decision.url, authorization: 'Bearer tok' });
    assert.equal(crossOrigin, undefined);
    withTempDir('pbt-attach-', (home) => {
      const cred = createDeviceCredential({ home });
      const plan = attachMode.planStartup({ home, env: { DSH_TRADING_BOT_URL: botUrl }, credential: cred });
      assert.equal(plan.mode, 'attach');
      assert.equal(plan.needsPairing, true);
    });
  }, { label: 'BUG-082-private-attach', runs: 40 });
});

// BUG-105: Symbol("dsh.scope") rewritten idempotently without touching unrelated Symbol(...) calls.
test('operator verifies host-symbol-normalizer rewrites dsh.scope idempotently across random modules (BUG-105)', () => {
  // Given: random JS fragments mixing Symbol("dsh.scope") and unrelated Symbol(...) calls
  const arb = gen.record({
    count: gen.int(0, 6),
    otherTag: gen.string({ min: 2, max: 14, alphabet: LOWER }),
    prefix: gen.string({ min: 0, max: 12, alphabet: ALNUM }),
  });

  // When / Then: every Symbol("dsh.scope") is rewritten to Symbol.for("dsh.scope"), unrelated symbols stay intact, and pass 2 is idempotent
  assertProperty(arb, ({ count, otherTag, prefix }) => {
    const safeOther = otherTag === 'dsh.scope' ? 'custom.tag' : otherTag;
    const chunks = [`const a_${prefix} = Symbol("${safeOther}");`];
    for (let i = 0; i < count; i += 1) chunks.push(`const s${i} = Symbol("dsh.scope");`);
    const src = chunks.join('\n');
    const first = normalizeHostSymbols(src);
    assert.equal(first !== src, count > 0);
    assert.equal(first.includes('Symbol("dsh.scope")'), false);
    assert.equal((first.match(/Symbol\.for\("dsh\.scope"\)/g) ?? []).length, count);
    assert.equal(first.includes(`Symbol("${safeOther}")`), true);
    assert.equal(normalizeHostSymbols(first), first);
  }, { label: 'BUG-105', runs: 80 });
});

// BUG-108: --import hook specifier conversion always yields valid file:// URLs (never bare paths).
test('operator verifies toNodeImportSpecifier always emits valid file URLs and buildHostArgs pairs --import (BUG-108)', () => {
  // Given: arbitrary path segments including spaces, hashes, percent signs, and parens
  const segGen = gen.string({ min: 1, max: 10, alphabet: 'abcXYZ012 _-#%()' });
  const pathGen = gen.record({
    segments: gen.array(segGen, { min: 1, max: 5 }),
    port: gen.int(1024, 65535),
  });

  // When / Then: toNodeImportSpecifier emits valid file:// URLs and undefined stays undefined
  assert.equal(rt.toNodeImportSpecifier(undefined), undefined);
  assertProperty(pathGen, ({ segments, port }) => {
    const filePath = path.join('/opt/dsh-app', ...segments, 'hook.mjs');
    const spec = rt.toNodeImportSpecifier(filePath);
    assert.equal(typeof spec, 'string');
    assert.equal(spec.startsWith('file://'), true);
    const parsed = new URL(spec);
    assert.equal(parsed.protocol, 'file:');
    assert.equal(fileURLToPath(parsed), path.resolve(filePath));
    const args = rt.buildHostArgs('/opt/dsh/bin.js', port, [spec]);
    const idx = args.indexOf('--import');
    assert.ok(idx >= 0);
    assert.equal(args[idx + 1], spec);
  }, { label: 'BUG-108', runs: 80 });
});

// BUG-110: dsh-tools scheduler symbol normalized alongside dsh.scope while execution token stays per-call.
test('operator verifies host-symbol-normalizer normalizes scheduler tag while preserving execution token (BUG-110)', () => {
  // Given: random interleavings of scheduler, scope, and per-call execution symbols
  const arb = gen.record({
    schedCount: gen.int(1, 5),
    execCount: gen.int(1, 4),
  });

  // When / Then: scheduler tags become Symbol.for while dsh.tool.execution remains untouched and pass 2 is idempotent
  assertProperty(arb, ({ schedCount, execCount }) => {
    const lines = [];
    for (let i = 0; i < schedCount; i += 1) lines.push('const sc' + i + ' = Symbol("@deepseek-ai/dsh-tools.scheduler");');
    for (let i = 0; i < execCount; i += 1) lines.push('const ex' + i + ' = Symbol("dsh.tool.execution");');
    const src = lines.join('\n');
    const first = normalizeHostSymbols(src);
    assert.notEqual(first, src);
    assert.equal((first.match(/Symbol\.for\("@deepseek-ai\/dsh-tools\.scheduler"\)/g) ?? []).length, schedCount);
    assert.equal((first.match(/Symbol\("dsh\.tool\.execution"\)/g) ?? []).length, execCount);
    assert.equal(normalizeHostSymbols(first), first);
  }, { label: 'BUG-110', runs: 80 });
});

// BUG-124: Unset or blank DSH_HOME always resolves strictly to ~/.dsh-trading (never ~/.dsh).
test('operator verifies unset or blank DSH_HOME always defaults to .dsh-trading (BUG-124)', () => {
  // Given: arbitrary home paths and unset/whitespace DSH_HOME values
  const arb = gen.record({
    user: gen.string({ min: 1, max: 12, alphabet: ALNUM }),
    blank: gen.constantFrom(undefined, '', ' ', '   ', '\t\n  '),
  });

  // When / Then: selectDshHome resolves to <homedir>/.dsh-trading with no ignored warning
  assertProperty(arb, ({ user, blank }) => {
    const homedir = path.join('/home', user);
    const env = blank === undefined ? {} : { DSH_HOME: blank };
    const result = rt.selectDshHome(env, homedir);
    assert.equal(result.home, path.join(homedir, '.dsh-trading'));
    assert.equal(result.ignored, undefined);
    assert.notEqual(result.home, path.join(homedir, '.dsh'));
  }, { label: 'BUG-124', runs: 80 });
});

// BUG-135: normalizeProfileCohort relinks every shipped @deepseek-ai/* copy without descending into symlinks.
test('operator verifies normalizeProfileCohort relinks shipped core packages top-level and nested idempotently (BUG-135)', () => {
  // Given: random sets of shipped and unshipped @deepseek-ai/* packages across top-level and nested trees
  const pkgGen = gen.string({ min: 2, max: 8, alphabet: LOWER });
  const arb = gen.record({
    shipped: gen.array(pkgGen, { min: 1, max: 3 }),
    unshipped: gen.array(pkgGen, { min: 0, max: 2 }),
    hostPlugin: pkgGen,
  });

  // When / Then: all shipped copies (top-level + nested) relink to hostModules, unshipped stay local, symlinks skipped
  assertProperty(arb, ({ shipped, unshipped, hostPlugin }) => {
    const shippedNames = [...new Set(shipped.map((s) => `dsh-${s}`))];
    const unshippedNames = [...new Set(unshipped.map((s) => `extra-${s}`))];
    withTempDir('pbt-cohort-', (root) => {
      const hostModules = path.join(root, 'host', 'node_modules');
      const profileDir = path.join(root, 'profile');
      const foreignDir = path.join(root, 'foreign-plugin');
      for (const pkg of shippedNames) {
        fs.mkdirSync(path.join(hostModules, '@deepseek-ai', pkg), { recursive: true });
        fs.writeFileSync(path.join(hostModules, '@deepseek-ai', pkg, 'package.json'), JSON.stringify({ name: `@deepseek-ai/${pkg}` }));
        fs.mkdirSync(path.join(profileDir, 'node_modules', '@deepseek-ai', pkg), { recursive: true });
        fs.writeFileSync(path.join(profileDir, 'node_modules', '@deepseek-ai', pkg, 'package.json'), '{}');
        fs.mkdirSync(path.join(profileDir, 'node_modules', `plug-${hostPlugin}`, 'node_modules', '@deepseek-ai', pkg), { recursive: true });
        fs.writeFileSync(path.join(profileDir, 'node_modules', `plug-${hostPlugin}`, 'node_modules', '@deepseek-ai', pkg, 'package.json'), '{}');
      }
      for (const pkg of unshippedNames) {
        fs.mkdirSync(path.join(profileDir, 'node_modules', '@deepseek-ai', pkg), { recursive: true });
        fs.writeFileSync(path.join(profileDir, 'node_modules', '@deepseek-ai', pkg, 'package.json'), '{}');
      }
      // Symlinked foreign plugin should never be descended into
      const foreignPkg = path.join(foreignDir, 'node_modules', '@deepseek-ai', shippedNames[0]);
      fs.mkdirSync(foreignPkg, { recursive: true });
      fs.writeFileSync(path.join(foreignPkg, 'package.json'), '{}');
      fs.symlinkSync(foreignDir, path.join(profileDir, 'node_modules', 'linked-foreign'), 'dir');

      const first = rt.normalizeProfileCohort(profileDir, hostModules);
      assert.equal(first.failed.length, 0);
      assert.equal(first.relinked.length, shippedNames.length * 2);
      for (const pkg of shippedNames) {
        const expected = fs.realpathSync(path.join(hostModules, '@deepseek-ai', pkg));
        assert.equal(fs.realpathSync(path.join(profileDir, 'node_modules', '@deepseek-ai', pkg)), expected);
        assert.equal(fs.realpathSync(path.join(profileDir, 'node_modules', `plug-${hostPlugin}`, 'node_modules', '@deepseek-ai', pkg)), expected);
      }
      for (const pkg of unshippedNames) {
        assert.equal(fs.lstatSync(path.join(profileDir, 'node_modules', '@deepseek-ai', pkg)).isSymbolicLink(), false);
      }
      assert.equal(fs.lstatSync(foreignPkg).isSymbolicLink(), false);
      const second = rt.normalizeProfileCohort(profileDir, hostModules);
      assert.equal(second.relinked.length, 0);
      assert.equal(second.failed.length, 0);
    });
  }, { label: 'BUG-135', runs: 25 });
});

// BUG-153: Prune every stale dsh-auth-* cookie, preserve unrelated cookies, and set 64 KiB header budget.
test('operator verifies stale auth cookie pruning and host max-http-header-size budget (BUG-153)', async () => {
  // Given: arbitrary cookie jars mixing dsh-auth-* and unrelated cookies plus arbitrary ports
  const arb = gen.record({
    staleNames: gen.array(gen.map(gen.string({ min: 1, max: 12, alphabet: ALNUM }), (s) => `dsh-auth-${s}`), { min: 0, max: 8 }),
    keepNames: gen.array(gen.map(gen.string({ min: 1, max: 12, alphabet: ALNUM }), (s) => `pref-${s}`), { min: 0, max: 8 }),
    port: gen.int(1024, 65535),
  });

  // When / Then: only dsh-auth-* cookies are removed and buildHostArgs always carries --max-http-header-size=65536
  await assertAsyncProperty(arb, async ({ staleNames, keepNames, port }) => {
    const jar = [...staleNames, ...keepNames].map((name) => ({ name }));
    const removed = [];
    const fakeSession = {
      cookies: {
        get: async () => jar,
        remove: async (_url, name) => { removed.push(name); },
      },
    };
    const count = await rt.pruneStaleAuthCookies(fakeSession, `http://127.0.0.1:${port}/`);
    assert.equal(count, staleNames.length);
    assert.deepEqual(removed, staleNames);
    for (const keep of keepNames) assert.equal(removed.includes(keep), false);
    const args = rt.buildHostArgs('/host/bin.js', port, []);
    const hdrIdx = args.indexOf(`--max-http-header-size=${rt.MAX_HTTP_HEADER_BYTES}`);
    const binIdx = args.indexOf('/host/bin.js');
    assert.ok(hdrIdx >= 0 && hdrIdx < binIdx);
    assert.equal(rt.MAX_HTTP_HEADER_BYTES, 65536);
  }, { label: 'BUG-153', runs: 80 });
});

// BUG-264: Profile seed strips build-host pnpm state and fails closed on missing vendor tarballs.
test('operator verifies profile seed build-host pruning and self-contained vendor checks (BUG-264)', () => {
  // Given: random subsets of build-host pnpm state entries and vendored tarballs
  const arb = gen.record({
    leaks: gen.array(gen.constantFrom(...rt.PROFILE_SEED_BUILD_HOST_STATE), { min: 1, max: 4 }),
    tarballCount: gen.int(1, 4),
    dropIdx: gen.int(0, 3),
  });

  // When / Then: leaked state is rejected until pruned, self-contained passes after prune, missing vendor throws
  assertProperty(arb, ({ leaks, tarballCount, dropIdx }) => {
    const uniqueLeaks = [...new Set(leaks)];
    withTempDir('pbt-seed-', (seedDir) => {
      fs.mkdirSync(path.join(seedDir, 'node_modules'), { recursive: true });
      fs.mkdirSync(path.join(seedDir, 'vendor'), { recursive: true });
      const deps = {};
      const files = [];
      for (let i = 0; i < tarballCount; i += 1) {
        const file = `dshtrading-pkg${i}-1.0.0.tgz`;
        files.push(file);
        deps[`@dshtrading/pkg${i}`] = `file:./vendor/${file}`;
        fs.writeFileSync(path.join(seedDir, 'vendor', file), `tgz-${i}`);
      }
      fs.writeFileSync(path.join(seedDir, 'package.json'), JSON.stringify({ dependencies: deps }));
      for (const rel of uniqueLeaks) {
        const target = path.join(seedDir, 'node_modules', rel);
        if (rel === '.pnpm') { fs.mkdirSync(path.join(target, 'nested'), { recursive: true }); fs.writeFileSync(path.join(target, 'nested', 'x'), '1'); }
        else fs.writeFileSync(target, 'storeDir: /build/host/store');
      }
      assert.throws(() => rt.assertProfileSeedSelfContained(seedDir), /build-host pnpm state/);
      const removed = rt.pruneProfileSeedBuildHostState(seedDir);
      assert.equal(removed.length, uniqueLeaks.length);
      assert.equal(rt.assertProfileSeedSelfContained(seedDir), tarballCount);
      assert.equal(rt.pruneProfileSeedBuildHostState(seedDir).length, 0);
      const dropped = files[dropIdx % files.length];
      fs.rmSync(path.join(seedDir, 'vendor', dropped));
      assert.throws(() => rt.assertProfileSeedSelfContained(seedDir), /missing vendor\//);
    });
  }, { label: 'BUG-264', runs: 30 });
});

// BUG-281: selectDshHome honors explicit DSH_HOME iff trimmed value contains '-trading' and expands ~.
test('operator verifies selectDshHome honors only trading homes and rejects inherited non-trading DSH_HOME (BUG-281)', () => {
  // Given: arbitrary trading and non-trading DSH_HOME values with optional tilde prefix
  const segGen = gen.string({ min: 1, max: 10, alphabet: LOWER });
  const arb = gen.record({
    user: segGen,
    leaf: segGen,
    prefix: gen.constantFrom('', '~/', '~\\', '/var/lib/'),
    isTrading: gen.bool(),
    pad: gen.constantFrom('', '  '),
  });

  // When / Then: paths containing -trading are honored (with ~ expansion); others fall back with ignored set
  assertProperty(arb, ({ user, leaf, prefix, isTrading, pad }) => {
    const homedir = path.join('/home', user);
    const dirName = isTrading ? `${leaf}-trading-home` : `${leaf}-plain`;
    const raw = `${pad}${prefix}${dirName}${pad}`;
    const trimmed = raw.trim();
    const res = rt.selectDshHome({ DSH_HOME: raw }, homedir);
    if (!isTrading) {
      assert.equal(res.home, path.join(homedir, '.dsh-trading'));
      assert.equal(res.ignored, trimmed);
    } else {
      assert.equal(res.ignored, undefined);
      if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
        assert.equal(res.home, path.join(homedir, trimmed.slice(2)));
      } else {
        assert.equal(res.home, path.resolve(trimmed));
      }
    }
  }, { label: 'BUG-281', runs: 100 });
});

// BUG-298: Parse tokenized URL stripping LAN suffix, reset across boots, reject dead host (no bare 401 fallback).
test('operator verifies token URL parsing, collector reset, and dead-host rejection with no 401 fallback (BUG-298)', async () => {
  // Given: arbitrary loopback tokenized URLs with optional LAN annotations and noise lines
  const arb = gen.record({
    port: gen.int(1024, 65535),
    token: gen.string({ min: 8, max: 32, alphabet: HEX }),
    hasLan: gen.bool(),
    lanIp: gen.int(2, 250),
    noise: gen.string({ min: 1, max: 20, alphabet: ALNUM }),
  });

  // When / Then: tokenized URL parses cleanly, resets cleanly, and waitForTokenUrl rejects dead host immediately
  await assertAsyncProperty(arb, async ({ port, token, hasLan, lanIp, noise }) => {
    const expectedUrl = `http://127.0.0.1:${port}/?token=${token}`;
    const line = `dsh web: ${expectedUrl}${hasLan ? ` (LAN: http://192.168.1.${lanIp}:${port}/?token=${token})` : ''}`;
    assert.equal(rt.parseTokenUrlLine(line), expectedUrl);
    assert.equal(rt.parseTokenUrlLine(`dsh web: listening on ${noise}`), undefined);
    assert.equal(rt.parseTokenUrlLine(`[info] ${noise}`), undefined);

    const collector = rt.createTokenUrlCollector();
    collector.observe(line);
    assert.equal(collector.read(), expectedUrl);
    const resolved = await rt.waitForTokenUrl({ readUrl: () => collector.read(), isAlive: () => true, deadlineMs: 100, pollMs: 0 });
    assert.equal(resolved, expectedUrl);

    collector.reset();
    assert.equal(collector.read(), undefined);
    await assert.rejects(
      () => rt.waitForTokenUrl({ readUrl: () => collector.read(), isAlive: () => false, deadlineMs: 100, pollMs: 0 }),
      /exited before it printed its tokenized GUI URL/,
    );
  }, { label: 'BUG-298', runs: 80 });
});

// BUG-299: Startup/error pages keep strict external scripts under CSP and rendererLogLine caps length while preserving cause.
test('operator verifies startup page CSP hygiene and rendererLogLine cap and cause preservation (BUG-299)', () => {
  // Given: splash.html / error.html on disk and arbitrary renderer console log entries
  for (const page of ['splash.html', 'error.html']) {
    const html = fs.readFileSync(path.join(srcDir, page), 'utf8');
    assert.match(html, /Content-Security-Policy[^>]*default-src 'self'/);
    assert.equal(/\bon[a-z]+\s*=/i.test(html), false);
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    assert.ok(scripts.length >= 1);
    for (const [, attrs, body] of scripts) {
      assert.equal(body.trim(), '');
      const srcMatch = /\bsrc=["']([^"']+)["']/.exec(attrs);
      assert.ok(srcMatch !== null);
      assert.equal(fs.existsSync(path.join(srcDir, srcMatch[1])), true);
    }
  }

  const arb = gen.record({
    level: gen.constantFrom('verbose', 'info', 'warning', 'warn', 'error', 0, 1, 2, 3),
    msgHead: gen.string({ min: 1, max: 30, alphabet: ALNUM }),
    msgTail: gen.string({ min: 0, max: 600, alphabet: ALNUM }),
    sourceLen: gen.int(0, 320),
    line: gen.int(0, 9999),
    useDetailsObj: gen.bool(),
  });

  // When / Then: warn/error produce single-line <= 500 chars with shortened source preserving cause; info/verbose drop
  assertProperty(arb, ({ level, msgHead, msgTail, sourceLen, line, useDetailsObj }) => {
    const source = sourceLen === 0 ? '' : 'http://127.0.0.1:4123/combo?' + 'p'.repeat(sourceLen);
    const message = `${msgHead}\n  ${msgTail}`;
    const entry = useDetailsObj
      ? rt.consoleMessageArgsToEntry({ level, message, sourceId: source, lineNumber: line })
      : rt.consoleMessageArgsToEntry({}, level, message, line, source);
    const rendered = rt.rendererLogLine(entry);
    const isWarnOrErr = level === 'warning' || level === 'warn' || level === 'error' || level === 2 || level === 3;
    if (!isWarnOrErr) {
      assert.equal(rendered, undefined);
      return;
    }
    assert.equal(typeof rendered, 'string');
    assert.equal(/[\r\n]/.test(rendered), false);
    assert.ok(rendered.length <= rt.RENDERER_LOG_LINE_MAX);
    assert.match(rendered, /^\[renderer\] (warning|error) /);
    assert.ok(rt.shortenRendererSource(source).length <= rt.RENDERER_LOG_SOURCE_MAX);
    assert.equal(rendered.includes(msgHead), true);
  }, { label: 'BUG-299', runs: 100 });
});

// BUG-303: Host exit attribution (shell vs host, elapsedMs) + exit tracer + single-latch orphan guard.
test('operator verifies host exit attribution, exit tracer gating, and single-latch orphan guard (BUG-303)', () => {
  // Given: arbitrary exit shapes and synthetic launcher liveness probe sequences
  const exitArb = gen.record({
    code: gen.constantFrom(null, 0, 1, 137, 3221225781),
    signal: gen.constantFrom(null, 'SIGTERM', 'SIGKILL'),
    quitInitiated: gen.bool(),
    elapsedKind: gen.constantFrom('valid', 'zero', 'negative', 'nan', 'undef'),
    elapsedVal: gen.int(1, 900000),
    msg: gen.string({ min: 1, max: 24, alphabet: ALNUM }),
  });

  // When / Then: exit line accurately attributes initiator and elapsedMs
  assertProperty(exitArb, ({ code, signal, quitInitiated, elapsedKind, elapsedVal, msg }) => {
    const elapsedMs = elapsedKind === 'valid' ? elapsedVal : elapsedKind === 'zero' ? 0 : elapsedKind === 'negative' ? -elapsedVal : elapsedKind === 'nan' ? Number.NaN : undefined;
    const line = rt.formatHostExitLine({ code, signal, quitInitiated, elapsedMs, message: msg });
    assert.equal(line.includes(`initiatedBy=${quitInitiated ? 'shell' : 'host'}`), true);
    assert.equal(line.includes(`code=${String(code)}`), true);
    assert.equal(line.includes(`signal=${String(signal)}`), true);
    const expectAfter = elapsedKind === 'valid' || elapsedKind === 'zero';
    assert.equal(line.includes('after='), expectAfter);
  }, { label: 'BUG-303-exit-line', runs: 80 });

  // Tracer gating and orphan guard single-latch over random probe sequences (zero real timers)
  const guardArb = gen.record({
    shellPid: gen.int(2, 99999),
    exitCode: gen.int(0, 137),
    hasSigtermListener: gen.bool(),
    steps: gen.array(gen.record({ alive: gen.bool(), ppid: gen.constantFrom(1, 500) }), { min: 1, max: 10 }),
  });
  assertProperty(guardArb, ({ shellPid, exitCode, hasSigtermListener, steps }) => {
    const fakeProcNoShell = { pid: 100, ppid: 50, env: {}, exit: () => {}, on: () => {} };
    assert.equal(armExitTracerForShellChild(fakeProcNoShell), false);

    const tracerLogs = [];
    const handlers = new Map();
    const tracedProc = {
      pid: 101,
      ppid: shellPid,
      exitCodeSeen: null,
      on(ev, fn) { handlers.set(ev, fn); },
      exit(code) { this.exitCodeSeen = code; },
    };
    installExitTracer(tracedProc, { write: (s) => tracerLogs.push(s), stack: () => 'at pbt' });
    handlers.get('beforeExit')(exitCode);
    tracedProc.exit(exitCode);
    assert.equal(tracedProc.exitCodeSeen, exitCode);
    assert.equal(tracerLogs.some((l) => l.includes(`beforeExit code=${exitCode}`)), true);
    assert.equal(tracerLogs.some((l) => l.includes(`exit(${exitCode}) requested`)), true);

    assert.equal(installOrphanGuard(tracedProc, {}).armed, false);
    assert.equal(isProcessAlive({ kill: () => { const e = new Error('eperm'); e.code = 'EPERM'; throw e; } }, shellPid), true);
    assert.equal(isProcessAlive({ kill: () => { const e = new Error('esrch'); e.code = 'ESRCH'; throw e; } }, shellPid), false);

    let tickFn = null;
    let cleared = 0;
    let stepIdx = 0;
    let shutdownSignals = 0;
    let exitCalls = 0;
    const fakeProc = {
      pid: 200,
      get ppid() { return steps[Math.min(stepIdx, steps.length - 1)].ppid; },
      listenerCount: () => (hasSigtermListener ? 1 : 0),
      kill: () => {
        if (!steps[Math.min(stepIdx, steps.length - 1)].alive) {
          const err = new Error('gone');
          err.code = 'ESRCH';
          throw err;
        }
      },
    };
    const armed = installOrphanGuard(fakeProc, { DSH_DESKTOP_SHELL_PID: String(shellPid) }, {
      write: () => {},
      kill: () => { shutdownSignals += 1; },
      exit: () => { exitCalls += 1; },
      wait: () => {},
      schedule: (fn) => { tickFn = fn; return 1; },
      cancel: () => { cleared += 1; },
    });
    assert.equal(armed.armed, true);
    let directCalls = 0;
    const directGuard = createOrphanGuard({
      shellPid,
      readAlive: () => steps[Math.min(stepIdx, steps.length - 1)].alive,
      readPpid: () => steps[Math.min(stepIdx, steps.length - 1)].ppid,
      shutdown: () => { directCalls += 1; },
    });
    let expectedTrigger = false;
    for (let i = 0; i < steps.length; i += 1) {
      stepIdx = i;
      if (!steps[i].alive || steps[i].ppid === 1) expectedTrigger = true;
      if (cleared === 0) tickFn();
      directGuard.tick();
    }
    assert.equal(directCalls, expectedTrigger ? 1 : 0);
    assert.equal(hasSigtermListener ? shutdownSignals : exitCalls, expectedTrigger ? 1 : 0);
  }, { label: 'BUG-303-orphan-guard', runs: 80 });
});

// BUG-304: Bounded sliding-window auto-restart budget (3 in 10 min, 4th stops, quiet window & manual retry reset).
test('operator verifies planHostRecovery enforces sliding-window budget and manual reset (BUG-304)', () => {
  // Given: arbitrary crash timestamps, rolling window, and maxRecoveries budget
  const arb = gen.record({
    maxRecoveries: gen.int(1, 5),
    windowMs: gen.int(1000, 600000),
    deltas: gen.array(gen.int(0, 300000), { min: 1, max: 12 }),
  });

  // When / Then: recover holds iff crashes in (now - windowMs, now] <= maxRecoveries; manual reset restores attempt=1
  assertProperty(arb, ({ maxRecoveries, windowMs, deltas }) => {
    let exitTimes = [];
    let now = 1_000_000;
    const allTimes = [];
    for (const dt of deltas) {
      now += dt;
      const plan = rt.planHostRecovery({ exitTimes, now, maxRecoveries, windowMs });
      allTimes.push(now);
      const inWindow = allTimes.filter((t) => now - t < windowMs);
      assert.equal(plan.attempt, inWindow.length);
      assert.equal(plan.recover, inWindow.length <= maxRecoveries);
      assert.deepEqual(plan.exitTimes, inWindow);
      exitTimes = plan.exitTimes;
    }
    // After quiet window >= windowMs, budget refreshes completely
    const afterQuiet = rt.planHostRecovery({ exitTimes, now: now + windowMs, maxRecoveries, windowMs });
    assert.equal(afterQuiet.attempt, 1);
    assert.equal(afterQuiet.recover, true);
    // Manual retry resets exitTimes to []
    const afterReset = rt.planHostRecovery({ exitTimes: [], now: now + 1, maxRecoveries, windowMs });
    assert.equal(afterReset.attempt, 1);
    assert.equal(afterReset.recover, true);
  }, { label: 'BUG-304', runs: 100 });
});
