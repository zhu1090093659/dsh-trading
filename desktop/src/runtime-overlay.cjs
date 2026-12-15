'use strict';

/**
 * User-writable runtime overlay resolution, trial-boot health guard, and rollback.
 *
 * Layout under <dshHome>/runtime/:
 *   active.json              Atomic pointer to the active overlay release (schema 1)
 *   releases/<tag>/host      Upgraded @deepseek-ai/dsh host closure (platform-pruned)
 *   releases/<tag>/profile-trading  Upgraded profile seed (platform-pruned)
 *   releases/<tag>/VERSION.json     Runtime identity stamp (host + profileHash)
 *   staging/                 Temporary area owned by @dshtrading/client-ui-updater
 */

const fs = require('node:fs');
const path = require('node:path');

const OVERLAY_SCHEMA = 1;
const OVERLAY_DIR_NAME = 'runtime';
const OVERLAY_RELEASES_DIR = 'releases';
const OVERLAY_ACTIVE_FILE = 'active.json';
const MAX_PENDING_BOOT_ATTEMPTS = 2;
const HOST_SPEC_RE = /^@deepseek-ai\/dsh@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const CORE_SCOPE = '@deepseek-ai';

function overlayRootDir(home) {
  return path.join(home, OVERLAY_DIR_NAME);
}

function activeFilePath(overlayRoot) {
  return path.join(overlayRoot, OVERLAY_ACTIVE_FILE);
}

function parseSemver(raw) {
  if (typeof raw !== 'string') return undefined;
  const match = SEMVER_RE.exec(raw.trim());
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] ? match[4].split('.') : [],
  };
}

function compareIdentifiers(a, b) {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareSemver(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const diff = compareIdentifiers(a.pre[i], b.pre[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

function readBundledNodeVersion(nodeHome) {
  try {
    const raw = fs.readFileSync(path.join(nodeHome, '.node-version'), 'utf8').trim();
    return raw || undefined;
  } catch {
    return undefined;
  }
}

function isNodeCompatible(bundledNodeRaw, nodeMajor, minNode) {
  const bundled = parseSemver(bundledNodeRaw);
  if (!bundled) return false;
  if (typeof nodeMajor !== 'number' || !Number.isInteger(nodeMajor) || nodeMajor <= 0) return false;
  if (bundled.major !== nodeMajor) return false;
  if (typeof minNode === 'string' && minNode.trim() !== '') {
    const min = parseSemver(minNode);
    if (!min) return false;
    if (compareSemver(bundled, min) < 0) return false;
  }
  return true;
}

function resolveSafeReleaseDir(overlayRoot, runtimeDir) {
  if (typeof runtimeDir !== 'string' || runtimeDir.trim() === '') return undefined;
  const normalized = runtimeDir.replace(/\\/g, '/');
  if (path.isAbsolute(runtimeDir) || normalized.startsWith('/') || normalized.includes('..') || /^[a-zA-Z]:/.test(normalized)) {
    return undefined;
  }
  const releasesRoot = path.resolve(overlayRoot, OVERLAY_RELEASES_DIR);
  const candidate = path.resolve(overlayRoot, normalized);
  if (!candidate.startsWith(releasesRoot + path.sep)) return undefined;
  return candidate;
}

function isRegularFile(target) {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function readJsonSafe(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed !== null && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function writeActiveFileAtomic(overlayRoot, record) {
  const target = activeFilePath(overlayRoot);
  if (record === null) {
    fs.rmSync(target, { force: true });
    return;
  }
  fs.mkdirSync(overlayRoot, { recursive: true });
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n');
  fs.renameSync(tmp, target);
}

function overlayRuntimePaths(bundled, releaseDir) {
  const hostModules = path.join(releaseDir, 'host', 'node_modules');
  return {
    runtimeRoot: bundled.runtimeRoot,
    nodeHome: bundled.nodeHome,
    nodeBin: bundled.nodeBin,
    hostModules,
    hostBin: path.join(hostModules, CORE_SCOPE, 'dsh', 'lib', 'bin.js'),
    profileSeed: path.join(releaseDir, 'profile-trading'),
    stampFile: path.join(releaseDir, 'VERSION.json'),
  };
}

function validateOverlayEntry(entry, overlayRoot, bundledNodeRaw) {
  if (!entry || typeof entry !== 'object') return { ok: false, reason: 'malformed overlay entry' };
  if (parseSemver(entry.version) === undefined) return { ok: false, reason: 'invalid version' };
  if (typeof entry.tag !== 'string' || entry.tag.trim() === '') return { ok: false, reason: 'missing tag' };
  if (typeof entry.host !== 'string' || !HOST_SPEC_RE.test(entry.host.trim())) return { ok: false, reason: 'invalid host specifier' };
  if (entry.status !== 'pending' && entry.status !== 'verified') return { ok: false, reason: `unsupported status ${String(entry.status)}` };
  const attempts = typeof entry.bootAttempts === 'number' && Number.isInteger(entry.bootAttempts) && entry.bootAttempts >= 0
    ? entry.bootAttempts
    : 0;
  if (entry.status === 'pending' && attempts >= MAX_PENDING_BOOT_ATTEMPTS) {
    return { ok: false, reason: `trial boot budget exhausted (${attempts}/${MAX_PENDING_BOOT_ATTEMPTS})` };
  }
  if (!isNodeCompatible(bundledNodeRaw, entry.nodeMajor, entry.minNode)) {
    return { ok: false, reason: `bundled node ${String(bundledNodeRaw ?? 'unknown')} incompatible with nodeMajor=${String(entry.nodeMajor)} minNode=${String(entry.minNode ?? '')}` };
  }
  const releaseDir = resolveSafeReleaseDir(overlayRoot, entry.runtimeDir);
  if (releaseDir === undefined) return { ok: false, reason: 'unsafe runtimeDir path' };
  const hostBin = path.join(releaseDir, 'host', 'node_modules', CORE_SCOPE, 'dsh', 'lib', 'bin.js');
  const seedManifest = path.join(releaseDir, 'profile-trading', 'package.json');
  const stampFile = path.join(releaseDir, 'VERSION.json');
  if (!isRegularFile(hostBin)) return { ok: false, reason: 'missing host entrypoint' };
  if (!isRegularFile(seedManifest)) return { ok: false, reason: 'missing profile-trading/package.json' };
  const stamp = readJsonSafe(stampFile);
  if (!stamp || typeof stamp.host !== 'string' || stamp.host.trim() !== entry.host.trim()) {
    return { ok: false, reason: 'VERSION.json missing or host mismatch' };
  }
  return { ok: true, releaseDir, attempts };
}

function pruneObsoleteReleases(overlayRoot, keepDirs = [], log = () => {}) {
  const releasesRoot = path.join(overlayRoot, OVERLAY_RELEASES_DIR);
  if (!fs.existsSync(releasesRoot)) return [];
  const keepSet = new Set(keepDirs.filter(Boolean).map((d) => path.resolve(d)));
  const removed = [];
  let entries = [];
  try { entries = fs.readdirSync(releasesRoot, { withFileTypes: true }); } catch { return removed; }
  for (const entry of entries) {
    const full = path.resolve(releasesRoot, entry.name);
    if (keepSet.has(full)) continue;
    try {
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(entry.name);
    } catch (error) {
      log('[desktop] failed to prune obsolete runtime overlay ' + entry.name + ': ' + String(error && error.message ? error.message : error));
    }
  }
  if (removed.length > 0) log('[desktop] pruned obsolete runtime overlay(s): ' + removed.join(', '));
  return removed;
}

function stripNestedPrevious(entry) {
  return {
    schema: OVERLAY_SCHEMA,
    version: entry.version,
    tag: entry.tag,
    host: entry.host.trim(),
    nodeMajor: entry.nodeMajor,
    ...(typeof entry.minNode === 'string' && entry.minNode.trim() !== '' ? { minNode: entry.minNode.trim() } : {}),
    runtimeDir: entry.runtimeDir,
    status: 'verified',
    bootAttempts: 0,
    ...(typeof entry.installedAt === 'string' ? { installedAt: entry.installedAt } : {}),
  };
}

function selectActiveRuntime({ bundled, home, bundledAppVersion, bundledNodeVersion, log = () => {} }) {
  const overlayRoot = overlayRootDir(home);
  const active = readJsonSafe(activeFilePath(overlayRoot));
  if (!active || active.schema !== OVERLAY_SCHEMA) {
    return { runtime: bundled, source: 'bundled', overlayRoot };
  }

  const bundledVer = parseSemver(bundledAppVersion);
  const activeVer = parseSemver(active.version);
  if (bundledVer && activeVer && compareSemver(bundledVer, activeVer) >= 0) {
    log(`[desktop] bundled app ${bundledAppVersion} supersedes runtime overlay ${active.version}; using bundled runtime`);
    try { writeActiveFileAtomic(overlayRoot, null); } catch {}
    pruneObsoleteReleases(overlayRoot, [], log);
    return { runtime: bundled, source: 'bundled', overlayRoot, superseded: true };
  }

  const nodeVer = bundledNodeVersion ?? readBundledNodeVersion(bundled.nodeHome);
  const check = validateOverlayEntry(active, overlayRoot, nodeVer);
  if (check.ok) {
    let effective = active;
    if (active.status === 'pending') {
      effective = { ...active, bootAttempts: check.attempts + 1 };
      try {
        writeActiveFileAtomic(overlayRoot, effective);
      } catch (error) {
        log('[desktop] failed to persist overlay trial attempt; falling back to bundled runtime: ' + String(error && error.message ? error.message : error));
        return { runtime: bundled, source: 'bundled', overlayRoot };
      }
      log(`[desktop] trying pending runtime overlay ${effective.version} (${effective.host}, attempt ${effective.bootAttempts}/${MAX_PENDING_BOOT_ATTEMPTS})`);
    } else {
      log(`[desktop] using verified runtime overlay ${effective.version} (${effective.host})`);
    }
    return {
      runtime: overlayRuntimePaths(bundled, check.releaseDir),
      source: 'overlay',
      overlay: effective,
      overlayRoot,
    };
  }

  log(`[desktop] runtime overlay ${String(active.version ?? 'unknown')} rejected (${check.reason}); attempting fallback`);
  const failedDir = resolveSafeReleaseDir(overlayRoot, active.runtimeDir);
  if (active.previous && typeof active.previous === 'object' && active.previous.status === 'verified') {
    const prevCheck = validateOverlayEntry(active.previous, overlayRoot, nodeVer);
    if (prevCheck.ok) {
      const promoted = stripNestedPrevious(active.previous);
      try { writeActiveFileAtomic(overlayRoot, promoted); } catch {}
      if (failedDir && path.resolve(failedDir) !== path.resolve(prevCheck.releaseDir)) {
        try { fs.rmSync(failedDir, { recursive: true, force: true }); } catch {}
      }
      log(`[desktop] rolled back runtime overlay to verified ${promoted.version} (${promoted.host})`);
      return {
        runtime: overlayRuntimePaths(bundled, prevCheck.releaseDir),
        source: 'overlay',
        overlay: promoted,
        overlayRoot,
        rolledBackFrom: active.version,
      };
    }
  }

  try { writeActiveFileAtomic(overlayRoot, null); } catch {}
  pruneObsoleteReleases(overlayRoot, [], log);
  log('[desktop] fell back to bundled runtime');
  return { runtime: bundled, source: 'bundled', overlayRoot, rolledBackFrom: active.version };
}

function markOverlayVerified(home, expectedVersion, log = () => {}) {
  const overlayRoot = overlayRootDir(home);
  const active = readJsonSafe(activeFilePath(overlayRoot));
  if (!active || active.schema !== OVERLAY_SCHEMA || active.version !== expectedVersion) return false;
  const keepDir = resolveSafeReleaseDir(overlayRoot, active.runtimeDir);
  if (active.status !== 'verified' || active.previous !== undefined || active.bootAttempts !== 0) {
    const verified = stripNestedPrevious(active);
    try {
      writeActiveFileAtomic(overlayRoot, verified);
      log(`[desktop] verified runtime overlay ${verified.version} (${verified.host})`);
    } catch (error) {
      log('[desktop] failed to mark runtime overlay verified: ' + String(error && error.message ? error.message : error));
      return false;
    }
  }
  if (keepDir) pruneObsoleteReleases(overlayRoot, [keepDir], log);
  return true;
}

function rollbackPendingOverlay(home, failedVersion, reason, log = () => {}) {
  const overlayRoot = overlayRootDir(home);
  const active = readJsonSafe(activeFilePath(overlayRoot));
  if (!active || active.schema !== OVERLAY_SCHEMA || active.version !== failedVersion || active.status !== 'pending') {
    return { rolledBack: false };
  }
  log(`[desktop] pending runtime overlay ${failedVersion} failed during startup (${reason}); rolling back`);
  const failedDir = resolveSafeReleaseDir(overlayRoot, active.runtimeDir);
  const prevDir = active.previous && active.previous.status === 'verified'
    ? resolveSafeReleaseDir(overlayRoot, active.previous.runtimeDir)
    : undefined;

  if (failedDir && (!prevDir || path.resolve(failedDir) !== path.resolve(prevDir))) {
    try { fs.rmSync(failedDir, { recursive: true, force: true }); } catch {}
  }

  if (active.previous && active.previous.status === 'verified' && prevDir && fs.existsSync(prevDir)) {
    const promoted = stripNestedPrevious(active.previous);
    try {
      writeActiveFileAtomic(overlayRoot, promoted);
      log(`[desktop] restored previous verified runtime overlay ${promoted.version}`);
      return { rolledBack: true, target: 'previous', version: promoted.version };
    } catch {}
  }

  try { writeActiveFileAtomic(overlayRoot, null); } catch {}
  log('[desktop] restored bundled runtime after failed overlay trial');
  return { rolledBack: true, target: 'bundled' };
}

module.exports = {
  OVERLAY_SCHEMA,
  OVERLAY_DIR_NAME,
  OVERLAY_RELEASES_DIR,
  OVERLAY_ACTIVE_FILE,
  MAX_PENDING_BOOT_ATTEMPTS,
  overlayRootDir,
  activeFilePath,
  parseSemver,
  compareSemver,
  readBundledNodeVersion,
  isNodeCompatible,
  resolveSafeReleaseDir,
  validateOverlayEntry,
  pruneObsoleteReleases,
  selectActiveRuntime,
  markOverlayVerified,
  rollbackPendingOverlay,
};
