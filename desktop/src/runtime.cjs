'use strict';

/** Pure helpers for the desktop main process (no electron import; unit-tested with node --test). */

const fs = require('node:fs');
const { createHash } = require('node:crypto');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SEED_MARKER = '.dsh-desktop-seed.json';
const RUNTIME_STAMP = 'VERSION.json';
const AUTH_COOKIE_PREFIX = 'dsh-auth-';
const MAX_HTTP_HEADER_BYTES = 65536;
const PROFILE_SEED_FILES = ['package.json', 'pnpm-workspace.yaml', 'cordis.patch.yml', 'vendor', 'node_modules'];
const PROFILE_SEED_BUILD_HOST_STATE = ['.modules.yaml', '.pnpm-workspace-state-v1.json', '.package-map.json', '.pnpm'];
const TOKEN_URL_PATTERN = /^dsh web: (https?:\/\/\S+)/;
const HOST_RECOVERY_MAX = 3;
const HOST_RECOVERY_WINDOW_MS = 10 * 60 * 1000;
const CORE_SCOPE = '@deepseek-ai';
const COHORT_WALK_DEPTH = 6;
const RENDERER_LOG_LEVELS = new Set(['warning', 'error']);
const RENDERER_LOG_LINE_MAX = 500;
const RENDERER_LOG_SOURCE_MAX = 120;
const RENDERER_LOG_TRUNCATION = ' ...[truncated]';
const LEGACY_CONSOLE_LEVELS = ['verbose', 'info', 'warning', 'error'];

function resolveRuntimePaths(resourcesRoot, platform, arch, packaged = true) {
  const runtimeRoot = path.join(resourcesRoot, 'runtime');
  const nodeHome = packaged ? path.join(runtimeRoot, 'node') : path.join(runtimeRoot, `node-${platform}-${arch}`);
  const hostModules = path.join(runtimeRoot, 'host', 'node_modules');
  return {
    runtimeRoot, nodeHome, hostModules,
    nodeBin: platform === 'win32' ? path.join(nodeHome, 'node.exe') : path.join(nodeHome, 'bin', 'node'),
    hostBin: path.join(hostModules, CORE_SCOPE, 'dsh', 'lib', 'bin.js'),
    profileSeed: path.join(runtimeRoot, 'profile-trading'),
    stampFile: path.join(runtimeRoot, RUNTIME_STAMP),
  };
}

const isTradingHomePath = (value) => typeof value === 'string' && value.includes('-trading');

function selectDshHome(env, homedir) {
  const tradingHome = path.join(homedir, '.dsh-trading');
  const trimmed = typeof env.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  if (!trimmed) return { home: tradingHome, ignored: undefined };
  if (!isTradingHomePath(trimmed)) return { home: tradingHome, ignored: trimmed };
  if (trimmed === '~') return { home: homedir, ignored: undefined };
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) return { home: path.join(homedir, trimmed.slice(2)), ignored: undefined };
  return { home: path.resolve(trimmed), ignored: undefined };
}

const resolvePrimaryRuntime = (runtimeRoot, home) => [
  path.join(runtimeRoot, 'primary-runtime'),
  path.join(home, 'dsh-runtimes', 'dsh-primary-runtime'),
].find((dir) => fs.existsSync(path.join(dir, 'runtime.json')));

const readStampFile = (stampFile) => { try { return JSON.parse(fs.readFileSync(stampFile, 'utf8')); } catch { return undefined; } };

function pruneProfileSeedBuildHostState(seedDir) {
  const removed = [];
  for (const rel of PROFILE_SEED_BUILD_HOST_STATE) {
    const target = path.join(seedDir, 'node_modules', rel);
    if (!fs.existsSync(target)) continue;
    fs.rmSync(target, { recursive: true, force: true });
    removed.push(rel);
  }
  return removed;
}

function assertProfileSeedSelfContained(seedDir) {
  for (const rel of PROFILE_SEED_BUILD_HOST_STATE) {
    if (fs.existsSync(path.join(seedDir, 'node_modules', rel))) throw new Error('profile seed carries build-host pnpm state: node_modules/' + rel);
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(seedDir, 'package.json'), 'utf8'));
  const vendored = [...new Set(Object.values(manifest.dependencies ?? {}).filter((s) => typeof s === 'string' && s.startsWith('file:./vendor/')).map((s) => s.slice(14)))];
  if (vendored.length === 0) throw new Error('profile seed references no vendor tarball');
  for (const file of vendored) {
    if (!fs.existsSync(path.join(seedDir, 'vendor', file))) throw new Error('profile seed is missing vendor/' + file + ' (referenced by its package.json)');
  }
  return vendored.length;
}

function profileSeedFingerprint(seedDir) {
  const hash = createHash('sha256');
  const visit = (dir, relDir) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name), rel = relDir ? relDir + '/' + name : name, st = fs.lstatSync(file);
      if (st.isDirectory()) visit(file, rel);
      else if (st.isFile()) { const buf = fs.readFileSync(file); hash.update(rel + '\0' + buf.length + '\0'); hash.update(buf); }
      else throw new Error('profile seed contains an unsupported entry: ' + rel);
    }
  };
  visit(seedDir, '');
  return hash.digest('hex');
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectExternalDeps(manifest) {
  const deps = [];
  for (const [kind, field] of [['dep', 'dependencies'], ['opt', 'optionalDependencies']]) {
    const table = manifest?.[field];
    if (!table || typeof table !== 'object' || Array.isArray(table)) continue;
    for (const [depName, depSpec] of Object.entries(table)) {
      if (!depName.startsWith('@dshtrading/')) deps.push([kind, depName, String(depSpec)]);
    }
  }
  return deps.sort((a, b) => compareStrings(a[0], b[0]) || compareStrings(a[1], b[1]));
}

function computeRuntimeCompat({ host, profileDir, prunedBuiltins }) {
  if (typeof host !== 'string' || host.trim() === '') {
    throw new Error('computeRuntimeCompat requires a non-empty host specifier');
  }
  const profilePkg = JSON.parse(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'));
  const profileBundles = Array.isArray(profilePkg?.dsh?.profile?.bundles)
    ? profilePkg.dsh.profile.bundles.map((b) => String(b).trim()).filter(Boolean)
    : [];
  const profileExternalDeps = Object.entries(profilePkg?.dependencies ?? {})
    .filter(([name]) => !name.startsWith('@dshtrading/'))
    .map(([name, spec]) => [name, String(spec)])
    .sort((a, b) => compareStrings(a[0], b[0]));

  const tradingExternalDeps = [];
  const scopeDir = path.join(profileDir, 'node_modules', '@dshtrading');
  if (fs.existsSync(scopeDir)) {
    for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true }).sort((a, b) => compareStrings(a.name, b.name))) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(scopeDir, entry.name, 'package.json');
      if (!fs.existsSync(manifestPath)) continue;
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      const pkgName = typeof manifest.name === 'string' && manifest.name.trim() !== ''
        ? manifest.name.trim()
        : '@dshtrading/' + entry.name;
      const deps = collectExternalDeps(manifest);
      if (deps.length > 0) tradingExternalDeps.push([pkgName, deps]);
    }
    tradingExternalDeps.sort((a, b) => compareStrings(a[0], b[0]));
  }

  const normalizedPruned = [...new Set((prunedBuiltins ?? []).map((p) => String(p).trim()).filter(Boolean))].sort();
  return createHash('sha256')
    .update(JSON.stringify({
      schema: 1,
      host: host.trim(),
      prunedBuiltins: normalizedPruned,
      profileBundles,
      profileExternalDeps,
      tradingExternalDeps,
    }))
    .digest('hex');
}

const runtimeSeedStamp = (s) => (s === undefined ? 'unknown' : [s.node, s.host, s.profileHash ?? s.webAll].join(' / '));

function profileAction(profileDir, stamp) {
  if (!fs.existsSync(path.join(profileDir, 'package.json'))) return 'seed';
  const marker = readStampFile(path.join(profileDir, SEED_MARKER));
  return marker === undefined || marker.stamp === stamp ? 'leave' : 'reseed';
}

function applyProfileSeed(seedDir, profileDir, action, stamp, extra) {
  if (action === 'reseed') {
    for (const name of ['node_modules', 'package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml']) {
      fs.rmSync(path.join(profileDir, name), { recursive: true, force: true });
    }
  }
  fs.mkdirSync(profileDir, { recursive: true });
  fs.cpSync(seedDir, profileDir, {
    recursive: true, dereference: true,
    filter: (source) => action !== 'reseed' || !path.relative(seedDir, source).startsWith('cordis.patch.yml'),
  });
  fs.writeFileSync(path.join(profileDir, SEED_MARKER), JSON.stringify({ stamp, seededAt: new Date().toISOString(), ...extra }, null, 2) + '\n');
}

const probeGui = (url, timeoutMs) => new Promise((resolve) => {
  const req = http.get(url, (res) => { res.resume(); resolve(res.statusCode !== undefined && res.statusCode < 500); });
  req.setTimeout(timeoutMs, () => { req.destroy(); resolve(false); });
  req.on('error', () => resolve(false));
});

const findFreePort = () => new Promise((resolve, reject) => {
  const srv = net.createServer();
  srv.once('error', reject);
  srv.listen(0, '127.0.0.1', () => {
    const addr = srv.address();
    srv.close(() => resolve(typeof addr === 'object' && addr !== null ? addr.port : 0));
  });
});

async function pollUntil({ check, isAlive, deadMessage, timeoutMessage, deadlineMs, pollMs, checkBeforeAlive = false }) {
  const deadline = Date.now() + deadlineMs;
  for (;;) {
    if (checkBeforeAlive) { const hit = await check(); if (hit !== undefined) return hit; }
    if (!isAlive()) throw new Error(deadMessage);
    if (!checkBeforeAlive) { const hit = await check(); if (hit !== undefined) return hit; }
    if (Date.now() >= deadline) throw new Error(timeoutMessage);
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

const waitForGui = (port, options) => {
  const url = `http://127.0.0.1:${port}/`;
  return pollUntil({
    check: async () => ((await probeGui(url, 1500)) ? true : undefined),
    isAlive: options.isAlive,
    deadMessage: 'the dsh host process exited before the GUI became ready',
    timeoutMessage: `timed out after ${Math.round(options.deadlineMs / 1000)}s waiting for ${url}`,
    deadlineMs: options.deadlineMs, pollMs: 500,
  });
};

const parseTokenUrlLine = (line) => { const m = TOKEN_URL_PATTERN.exec(line); return m === null ? undefined : m[1]; };

const waitForTokenUrl = (options) => pollUntil({
  check: () => options.readUrl(),
  isAlive: options.isAlive,
  deadMessage: 'the dsh host process exited before it printed its tokenized GUI URL',
  timeoutMessage: `timed out after ${Math.round(options.deadlineMs / 1000)}s waiting for the host to print its tokenized GUI URL`,
  deadlineMs: options.deadlineMs, pollMs: options.pollMs, checkBeforeAlive: true,
});

function parseShasums(text) {
  const map = new Map();
  for (const line of text.split('\n')) {
    const m = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim());
    if (m !== null) map.set(m[2], m[1]);
  }
  return map;
}

function formatHostExitDiagnostic(code, signal, platform = process.platform) {
  if (platform === 'win32' && (code === 3221225781 || code === -1073741515)) {
    return { message: '后台服务进程启动失败（错误代码 0xC0000135: STATUS_DLL_NOT_FOUND）。系统检测到缺少 Microsoft Visual C++ 2015-2022 运行库（x64），导致 Node.js 运行时无法加载。', isMissingVCRedist: true };
  }
  if (signal !== null) return { message: `后台服务进程被系统信号终止: ${signal}`, isMissingVCRedist: false };
  if (code !== null && code !== 0) return { message: `后台服务进程异常退出，退出码: ${code}`, isMissingVCRedist: false };
  return { message: '后台服务进程意外停止。', isMissingVCRedist: false };
}

function planHostRecovery({ exitTimes, now, maxRecoveries = HOST_RECOVERY_MAX, windowMs = HOST_RECOVERY_WINDOW_MS }) {
  const next = [...exitTimes.filter((t) => now - t < windowMs), now];
  return { recover: next.length <= maxRecoveries, attempt: next.length, exitTimes: next };
}

function createTokenUrlCollector() {
  let url;
  return { reset() { url = undefined; }, observe(line) { const p = parseTokenUrlLine(line); if (p !== undefined) url = p; }, read() { return url; } };
}

const isNavigationFailureFor = (msg, targetUrl) => msg.includes(targetUrl);

function formatHostExitLine({ code, signal, quitInitiated, elapsedMs, message }) {
  const parts = ['[desktop] host exited: code=' + String(code), 'signal=' + String(signal), 'initiatedBy=' + (quitInitiated === true ? 'shell' : 'host')];
  if (Number.isFinite(elapsedMs) && elapsedMs >= 0) parts.push('after=' + String(Math.round(elapsedMs)) + 'ms');
  return parts.join(' ') + ' (' + message + ')';
}

const asarUnpackedPath = (p) => p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
const toNodeImportSpecifier = (p) => (p === undefined ? undefined : pathToFileURL(p).href);
const buildHostArgs = (hostBin, port, hooks = []) => [
  '--max-http-header-size=' + String(MAX_HTTP_HEADER_BYTES),
  ...hooks.flatMap((s) => ['--import', s]),
  hostBin, '--profile', 'trading-web', '--no-open', '--host', '127.0.0.1', '--port', String(port),
];

async function pruneStaleAuthCookies(targetSession, origin, log = () => {}) {
  try {
    const stale = (await targetSession.cookies.get({ url: origin })).filter((c) => c.name.startsWith(AUTH_COOKIE_PREFIX));
    for (const c of stale) await targetSession.cookies.remove(origin, c.name);
    if (stale.length > 0) log('[desktop] pruned ' + String(stale.length) + ' stale dsh auth cookie(s)');
    return stale.length;
  } catch (error) {
    log('[desktop] auth cookie prune failed: ' + String(error && error.message ? error.message : error));
    return 0;
  }
}

const readDirSafe = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };
const realPathSafe = (target) => { try { return fs.realpathSync(target); } catch { return undefined; } };

function collectCorePackageDirs(nodeModulesRoot, depth = 0) {
  if (depth > COHORT_WALK_DEPTH) return [];
  const found = [];
  for (const e of readDirSafe(nodeModulesRoot)) {
    const child = path.join(nodeModulesRoot, e.name);
    if (e.name === CORE_SCOPE) {
      for (const pkg of readDirSafe(child)) if (pkg.isDirectory() || pkg.isSymbolicLink()) found.push({ pkg: pkg.name, path: path.join(child, pkg.name) });
    } else if (!e.isSymbolicLink() && e.isDirectory()) {
      if (e.name.startsWith('@')) {
        for (const pkg of readDirSafe(child)) if (!pkg.isSymbolicLink() && pkg.isDirectory()) found.push(...collectCorePackageDirs(path.join(child, pkg.name, 'node_modules'), depth + 1));
      } else found.push(...collectCorePackageDirs(path.join(child, 'node_modules'), depth + 1));
    }
  }
  return found;
}

function normalizeProfileCohort(profileDir, hostModulesDir, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const relinked = [], failed = [];
  const root = path.join(profileDir, 'node_modules'), scopeDir = path.join(hostModulesDir, CORE_SCOPE);
  if (!fs.existsSync(root) || !fs.existsSync(scopeDir)) return { relinked, failed };
  for (const entry of collectCorePackageDirs(root)) {
    const bundled = path.join(scopeDir, entry.pkg);
    if (!fs.existsSync(path.join(bundled, 'package.json'))) continue;
    const target = realPathSafe(bundled);
    if (target !== undefined && realPathSafe(entry.path) === target) continue;
    try {
      fs.rmSync(entry.path, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(entry.path), { recursive: true });
      fs.symlinkSync(bundled, entry.path, process.platform === 'win32' ? 'junction' : 'dir');
      relinked.push(entry.path);
    } catch (error) {
      failed.push(entry.path);
      log('[desktop] core package relink failed: ' + entry.path + ' (' + String(error && error.message ? error.message : error) + ')');
    }
  }
  return { relinked, failed };
}

function normalizeRendererLevel(level) {
  const name = typeof level === 'string' ? level.toLowerCase() : LEGACY_CONSOLE_LEVELS[level];
  const canonical = name === 'warn' ? 'warning' : name;
  return RENDERER_LOG_LEVELS.has(canonical) ? canonical : undefined;
}

const consoleMessageArgsToEntry = (details, legacyLevel, legacyMessage, legacyLine, legacySourceId) => (
  details !== null && typeof details === 'object' && typeof details.message === 'string'
    ? { level: details.level, message: details.message, source: details.sourceId, line: details.lineNumber }
    : { level: legacyLevel, message: legacyMessage, source: legacySourceId, line: legacyLine }
);

function shortenRendererSource(value) {
  if (value === undefined || value === '') return '';
  const text = String(value);
  if (text.length <= RENDERER_LOG_SOURCE_MAX) return text;
  const head = text.slice(0, RENDERER_LOG_SOURCE_MAX - 20);
  return `${head}…(+${text.length - head.length}ch)`;
}

function rendererLogLine(entry) {
  const level = normalizeRendererLevel(entry.level);
  if (level === undefined) return undefined;
  const source = shortenRendererSource(entry.source);
  const ln = entry.line === undefined || entry.line === null ? '' : ':' + String(entry.line);
  const head = '[renderer] ' + level + (source === '' ? '' : ' ' + source + ln);
  const msg = String(entry.message ?? '').replace(/\s*\r?\n\s*/g, ' ');
  const budget = RENDERER_LOG_LINE_MAX - head.length - 1 - RENDERER_LOG_TRUNCATION.length;
  const rendered = head + ' ' + (msg.length <= budget ? msg : msg.slice(0, Math.max(0, budget)) + RENDERER_LOG_TRUNCATION);
  return rendered.length <= RENDERER_LOG_LINE_MAX ? rendered : rendered.slice(0, RENDERER_LOG_LINE_MAX - RENDERER_LOG_TRUNCATION.length) + RENDERER_LOG_TRUNCATION;
}

module.exports = {
  SEED_MARKER, RUNTIME_STAMP, AUTH_COOKIE_PREFIX, MAX_HTTP_HEADER_BYTES,
  resolveRuntimePaths, normalizeProfileCohort, isTradingHomePath, selectDshHome,
  RENDERER_LOG_LEVELS, RENDERER_LOG_LINE_MAX, RENDERER_LOG_SOURCE_MAX,
  shortenRendererSource, normalizeRendererLevel, consoleMessageArgsToEntry, rendererLogLine,
  resolvePrimaryRuntime, readStampFile, PROFILE_SEED_FILES, PROFILE_SEED_BUILD_HOST_STATE,
  pruneProfileSeedBuildHostState, assertProfileSeedSelfContained, profileSeedFingerprint, computeRuntimeCompat,
  runtimeSeedStamp, profileAction, applyProfileSeed, probeGui, findFreePort,
  waitForGui, waitForTokenUrl, parseTokenUrlLine, parseShasums,
  formatHostExitDiagnostic, formatHostExitLine, planHostRecovery,
  createTokenUrlCollector, isNavigationFailureFor, HOST_RECOVERY_MAX, HOST_RECOVERY_WINDOW_MS,
  asarUnpackedPath, toNodeImportSpecifier, buildHostArgs, pruneStaleAuthCookies,
};
