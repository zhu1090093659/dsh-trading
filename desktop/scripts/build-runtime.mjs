#!/usr/bin/env node
'use strict';

/** Build and stage the desktop runtime payload into desktop/resources/runtime/. */

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { desktopDir, repoRoot, runtimeRoot as stagingRoot, isEntryPoint, readJson, spawnOptionsFor } from './_lib.mjs';
import { UNUSED_DSH_BUILTIN_PACKAGES } from './prune-mygo-payload.mjs';

const require = createRequire(import.meta.url);
const {
  computeRuntimeCompat, profileSeedFingerprint, PROFILE_SEED_FILES,
  pruneProfileSeedBuildHostState, assertProfileSeedSelfContained,
} = require('../src/runtime.cjs');

const packagesDir = path.join(repoRoot, 'packages');
const runtimeSrc = path.join(desktopDir, 'runtime');

export const DIRECT_TRADING_PACKAGES = [
  '@dshtrading/base', '@dshtrading/gui', '@dshtrading/bot-api',
  '@dshtrading/crypto', '@dshtrading/us', '@dshtrading/cn', '@dshtrading/hk',
  '@dshtrading/futures', '@dshtrading/global', '@dshtrading/indicator-supertrend',
  '@dshtrading/dsh-i18n', '@dshtrading/client-ui-updater',
  '@dshtrading/client-ui-special-indicators', '@dshtrading/client-ui-bot-gui',
];
const PRIVATE_VENDOR_PACKAGES = new Set(['@dshtrading/client-ui-special-indicators', '@dshtrading/client-ui-bot-gui']);
export const SATELLITE_OWNED_PACKAGES = new Set(['@dshtrading/bot', '@dshtrading/tradectl', '@dshtrading/cockpit', '@dshtrading/contract']);
const SATELLITE_BUNDLES = new Set(['@dshtrading/bot']);

export const REGISTRY_DEPENDENCIES = {
  '@deepseek-ai/dsh-im-bundle': '0.4.1-alpha.1',
  '@deepseek-ai/dsh-tools': '0.4.1-alpha.1',
  '@deepseek-ai/dsh-agent-preset-registry': '0.4.1-alpha.1',
  '@deepseek-ai/dsh-computer-use': '0.4.1-alpha.1',
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native': '0.4.1-alpha.1',
};
export const PROFILE_BUNDLES = [
  '@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', '@deepseek-ai/dsh-im-bundle',
  '@dshtrading/base', '@dshtrading/gui', '@dshtrading/bot-api',
  '@dshtrading/crypto', '@dshtrading/us', '@dshtrading/cn',
  '@dshtrading/hk', '@dshtrading/futures', '@dshtrading/global',
];
export const PROFILE_MIN_RELEASE_AGE_EXCLUDE = Object.freeze([
  '@deepseek-ai/cordis@4.3.1-alpha.1',
  '@deepseek-ai/cordis-element@0.4.1-alpha.1',
  '@deepseek-ai/cordis-fetch-file@1.1.1-alpha.1',
  '@deepseek-ai/cordis-plugin-http@1.7.1-alpha.1',
  '@deepseek-ai/cordis-plugin-im-adapter-lark@4.1.1-alpha.1',
  '@deepseek-ai/cordis-plugin-im-adapter-qq@4.1.1-alpha.1',
  '@deepseek-ai/cordis-plugin-im-core@5.1.1-alpha.1',
  '@deepseek-ai/cordis-plugin-im-markdown@4.1.1-alpha.1',
  '@deepseek-ai/cosmokit@1.11.1-alpha.1',
  '@deepseek-ai/dsh-agent-preset-registry@0.4.1-alpha.1',
  '@deepseek-ai/dsh-atomic-write@0.4.1-alpha.1',
  '@deepseek-ai/dsh-brand@0.4.1-alpha.1',
  '@deepseek-ai/dsh-client-ui-im-connector@0.4.1-alpha.1',
  '@deepseek-ai/dsh-computer-use@0.4.1-alpha.1',
  '@deepseek-ai/dsh-config-editor@0.4.1-alpha.1',
  '@deepseek-ai/dsh-error@0.4.1-alpha.1',
  '@deepseek-ai/dsh-experimental-computer-use-cua-driver-native@0.4.1-alpha.1',
  '@deepseek-ai/dsh-im@0.4.1-alpha.1',
  '@deepseek-ai/dsh-im-bundle@0.4.1-alpha.1',
  '@deepseek-ai/dsh-im-connector@0.4.1-alpha.1',
  '@deepseek-ai/dsh-im-connector-lark@0.4.1-alpha.1',
  '@deepseek-ai/dsh-im-connector-qq@0.4.1-alpha.1',
  '@deepseek-ai/dsh-im-session-commands@0.4.1-alpha.1',
  '@deepseek-ai/dsh-tools@0.4.1-alpha.1',
  '@deepseek-ai/dsh-typert-protocol@0.4.1-alpha.1',
  '@deepseek-ai/dsh-util-values@0.4.1-alpha.1',
  '@deepseek-ai/satori-element@4.1.1-alpha.1',
  '@deepseek-ai/schemastery@3.21.1-alpha.1',
]);
export const HOST_PACKAGE = '@deepseek-ai/dsh';
const HOST_FILES = ['package.json', 'pnpm-workspace.yaml', 'pnpm-lock.yaml', 'node_modules'];

export { spawnOptionsFor };

const readPackageManifest = (dir) => readJson(path.join(dir, 'package.json'));
const tarballSpec = (file) => 'file:./vendor/' + file;

function run(command, args, cwd) {
  const output = execFileSync(command, args, { cwd, ...spawnOptionsFor(), maxBuffer: 64 * 1024 * 1024 });
  console.log(String(output).split('\n').slice(-4).join('\n'));
}

function adoptSatelliteTarballs(vendorDir, tarballs) {
  const src = process.env.DSH_SATELLITE_VENDOR ?? path.join(desktopDir, 'satellite-vendor');
  if (!fs.existsSync(src)) return;
  const byLength = [...SATELLITE_OWNED_PACKAGES].sort((a, b) => b.length - a.length);
  for (const file of fs.readdirSync(src).filter((f) => f.endsWith('.tgz') || f.endsWith('.tar.gz'))) {
    const name = byLength.find((pkg) => file.startsWith('dshtrading-' + pkg.split('/')[1] + '-'));
    if (name === undefined || tarballs.has(name)) continue;
    fs.copyFileSync(path.join(src, file), path.join(vendorDir, file));
    tarballs.set(name, file);
    console.log('[build-runtime] adopt satellite ' + name + ' <- ' + file);
  }
}

const PACK_CONCURRENCY = 6;

function execFileAsync(command, args, options) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve(stdout);
      }
    });
  });
}

async function packWorkspacePackages(vendorDir) {
  fs.rmSync(vendorDir, { recursive: true, force: true });
  fs.mkdirSync(vendorDir, { recursive: true });
  const toPack = [];
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(packagesDir, entry.name);
    const manifest = readPackageManifest(dir);
    if (manifest.name === undefined || (manifest.private === true && !PRIVATE_VENDOR_PACKAGES.has(manifest.name))) continue;
    toPack.push({ name: manifest.name, dir });
  }
  const results = new Array(toPack.length);
  let cursor = 0;
  const workers = Math.min(PACK_CONCURRENCY, Math.max(1, toPack.length));
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < toPack.length) {
      const idx = cursor++;
      const item = toPack[idx];
      console.log('[build-runtime] pnpm pack ' + item.name);
      const out = await execFileAsync('pnpm', ['pack', '--pack-destination', vendorDir], {
        cwd: item.dir,
        ...spawnOptionsFor(),
        maxBuffer: 16 * 1024 * 1024,
      });
      results[idx] = [item.name, path.basename(String(out).trim().split('\n').pop())];
    }
  }));
  const tarballs = new Map();
  for (const [name, file] of results) tarballs.set(name, file);
  return tarballs;
}

export function writeProfileManifest(profileDir, tarballs) {
  const dependencies = {};
  for (const name of DIRECT_TRADING_PACKAGES) {
    const file = tarballs.get(name);
    if (file === undefined) {
      if (SATELLITE_OWNED_PACKAGES.has(name)) continue;
      throw new Error('no packed tarball for direct dependency ' + name);
    }
    dependencies[name] = tarballSpec(file);
  }
  for (const name of SATELLITE_OWNED_PACKAGES) {
    const file = tarballs.get(name);
    if (file !== undefined && dependencies[name] === undefined) dependencies[name] = tarballSpec(file);
  }
  Object.assign(dependencies, REGISTRY_DEPENDENCIES);
  const bundles = PROFILE_BUNDLES.concat([...SATELLITE_BUNDLES].filter((name) => dependencies[name] !== undefined));
  const overrides = Object.fromEntries([...tarballs].map(([name, file]) => [name, tarballSpec(file)]));

  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: 'dsh-profile-trading-web', private: true, dependencies,
    dsh: { profile: { bundles, patchReload: 'live' } },
  }, null, 2) + '\n');

  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), [
    'packages:', '  - .', '', 'nodeLinker: hoisted', 'autoInstallPeers: false', 'ignoreWorkspaceRootCheck: true', '',
    'supportedArchitectures:', '  os:', '    - darwin', '    - win32', '  cpu:', '    - x64', '    - arm64', '',
    'overrides:',
    ...Object.entries(overrides).map(([name, spec]) => `  '${name}': '${spec}'`), '',
    'minimumReleaseAgeExclude:',
    ...PROFILE_MIN_RELEASE_AGE_EXCLUDE.map((spec) => `  - '${spec}'`), '',
  ].join('\n'));
}

function removeBinDirs(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = path.join(root, entry.name);
    if (entry.name === '.bin') fs.rmSync(full, { recursive: true, force: true });
    else removeBinDirs(full);
  }
}

function assertNoSymlinks(root) {
  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) offenders.push(path.relative(root, full));
      else if (entry.isDirectory()) walk(full);
    }
  };
  walk(root);
  if (offenders.length > 0) throw new Error('staged payload contains symlinks (would break inside installers): ' + offenders.slice(0, 5).join(', '));
}

function stage(sourceDir, destDir, names, nodeModules = true) {
  fs.rmSync(destDir, { recursive: true, force: true });
  fs.mkdirSync(destDir, { recursive: true });
  for (const name of names) {
    const source = path.join(sourceDir, name);
    if (!fs.existsSync(source)) throw new Error('expected ' + source + ' after install');
    fs.cpSync(source, path.join(destDir, name), { recursive: true, dereference: true });
  }
  if (nodeModules) {
    removeBinDirs(path.join(destDir, 'node_modules'));
    assertNoSymlinks(path.join(destDir, 'node_modules'));
  }
  console.log('[build-runtime] staged ' + path.basename(destDir) + ' -> ' + path.relative(desktopDir, destDir));
}

export function assertSeedPatchRowsResolve(profileDir = path.join(stagingRoot, 'profile-trading')) {
  const patch = path.join(profileDir, 'cordis.patch.yml');
  if (!fs.existsSync(patch)) throw new Error('staged profile is missing its cordis.patch.yml');
  const names = [...fs.readFileSync(patch, 'utf8').matchAll(/^\s*-?\s*name:\s*['"]?([^'"\s]+)['"]?\s*$/gm)].map((m) => m[1]);
  for (const name of names) {
    const dir = path.join(profileDir, 'node_modules', ...name.split('/'));
    if (!fs.existsSync(dir)) {
      throw new Error('staged profile cannot resolve the patched plugin ' + name + ': the profile patch layer may only insert profile dependencies, and this one is missing from node_modules');
    }
  }
  return names.length;
}

function assertRuntimeEntrypoints() {
  const hostBin = path.join(stagingRoot, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  if (!fs.existsSync(hostBin)) throw new Error('staged host is missing ' + path.relative(desktopDir, hostBin));
  for (const bundle of PROFILE_BUNDLES.filter((n) => n === '@deepseek-ai/dsh-im-bundle' || n.startsWith('@dshtrading/'))) {
    const patch = path.join(stagingRoot, 'profile-trading', 'node_modules', ...bundle.split('/'), 'cordis.patch.yml');
    if (!fs.existsSync(patch)) throw new Error('staged profile is missing the ' + bundle + ' bundle patch');
  }
  const vendored = assertProfileSeedSelfContained(path.join(stagingRoot, 'profile-trading'));
  console.log('[build-runtime] profile seed self-contained: ' + vendored + ' vendored tarball(s), no build-host pnpm state');
  const patchedRows = assertSeedPatchRowsResolve();
  console.log('[build-runtime] seed patch layer resolves: ' + patchedRows + ' inserted plugin row(s) present in node_modules');
}

function readBundledPnpmVersion() {
  const candidates = process.platform === 'win32'
    ? [path.join(stagingRoot, 'node-win32-x64', 'node_modules', 'pnpm')]
    : [path.join(stagingRoot, 'node-darwin-arm64', 'lib', 'node_modules', 'pnpm'), path.join(stagingRoot, 'node-darwin-x64', 'lib', 'node_modules', 'pnpm')];
  const dir = candidates.find((c) => fs.existsSync(path.join(c, 'package.json')));
  if (dir === undefined) return undefined;
  try { return 'pnpm@' + readPackageManifest(dir).version; } catch { return undefined; }
}

export function assertHostCohort(hostVersion, scopeDir = path.join(runtimeSrc, 'host', 'node_modules', '@deepseek-ai')) {
  const offenders = [];
  for (const entry of fs.readdirSync(scopeDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('dsh-')) continue;
    const version = readPackageManifest(path.join(scopeDir, entry.name)).version;
    if (version !== hostVersion) offenders.push(entry.name + '@' + version);
  }
  if (offenders.length > 0) {
    throw new Error('host closure is not single-cohort (expected ' + HOST_PACKAGE + '@' + hostVersion + '); delete runtime/host/node_modules + pnpm-lock.yaml and reinstall: ' + offenders.join(', '));
  }
  console.log('[build-runtime] host cohort census: every dsh-* package is ' + HOST_PACKAGE + '@' + hostVersion);
}

async function main() {
  const hostVersion = readPackageManifest(path.join(runtimeSrc, 'host')).dependencies[HOST_PACKAGE];
  console.log('[build-runtime] cached-build in repository root');
  run(process.execPath, [path.join(repoRoot, 'scripts', 'cached-build.mjs')], repoRoot);
  const profileDir = path.join(runtimeSrc, 'profile-trading');
  const vendorDir = path.join(profileDir, 'vendor');
  const tarballs = await packWorkspacePackages(vendorDir);
  adoptSatelliteTarballs(vendorDir, tarballs);
  writeProfileManifest(profileDir, tarballs);
  fs.rmSync(path.join(profileDir, 'pnpm-lock.yaml'), { force: true });
  fs.rmSync(path.join(profileDir, 'node_modules'), { recursive: true, force: true });
  for (const dir of [profileDir, path.join(runtimeSrc, 'host')]) {
    console.log('[build-runtime] pnpm install in ' + path.relative(desktopDir, dir));
    run('pnpm', ['install'], dir);
  }
  assertHostCohort(hostVersion);
  const profileSeed = path.join(stagingRoot, 'profile-trading');
  stage(profileDir, profileSeed, PROFILE_SEED_FILES);
  const pruned = pruneProfileSeedBuildHostState(profileSeed);
  console.log('[build-runtime] pruned build-host pnpm state from the profile seed: ' + (pruned.join(', ') || 'none'));
  stage(path.join(runtimeSrc, 'host'), path.join(stagingRoot, 'host'), HOST_FILES);
  assertRuntimeEntrypoints();
  const hostSpec = HOST_PACKAGE + '@' + hostVersion;
  const runtimeCompat = computeRuntimeCompat({
    host: hostSpec,
    profileDir: profileSeed,
    prunedBuiltins: UNUSED_DSH_BUILTIN_PACKAGES,
  });
  const stamp = {
    node: 'see .node-version markers under node-<os>-<cpu>', pnpm: readBundledPnpmVersion(),
    host: hostSpec, runtimeCompat, trading: DIRECT_TRADING_PACKAGES.join(', '),
    profileHash: profileSeedFingerprint(profileSeed), builtAt: new Date().toISOString(),
  };
  fs.mkdirSync(stagingRoot, { recursive: true });
  fs.writeFileSync(path.join(stagingRoot, 'VERSION.json'), JSON.stringify(stamp, null, 2) + '\n');
  console.log('[build-runtime] runtime payload ready: ' + stamp.host);
}

if (isEntryPoint(import.meta.url)) {
  main().catch((err) => {
    console.error('[build-runtime] ' + (err instanceof Error ? (err.stack ?? err.message) : String(err)));
    process.exitCode = 1;
  });
}
