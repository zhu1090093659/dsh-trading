#!/usr/bin/env node
'use strict';

/**
 * Publish every publishable @dshtrading/* workspace package to npm.
 *
 * Requires npm auth (CI: NODE_AUTH_TOKEN via actions/setup-node registry-url;
 * local: your own npm login). Publishing order is strictly topological over the
 * @dshtrading/* workspace dependency graph so dependents never precede their
 * dependencies: independent packages within each topological wave are checked
 * and published with bounded concurrency to avoid serializing ~60 registry round-trips.
 *
 * Idempotent for tag re-pushes: a package whose exact version is already on
 * the registry is skipped. Same-version-different-code re-pushes are
 * forbidden by release discipline (npm versions are immutable) — bump first.
 *
 * Usage: node scripts/publish-npm.mjs
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packagesDir = path.join(repoRoot, 'packages');
const REGISTRY = 'https://registry.npmjs.org/';
const VIEW_CONCURRENCY = 8;
const PUBLISH_CONCURRENCY = 4;
// Windows resolves pnpm/npm through .cmd shims; execFile needs shell there.
const spawnOptions = { env: { ...process.env }, shell: process.platform === 'win32' };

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

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(concurrency, Math.max(1, items.length));
  await Promise.all(Array.from({ length: count }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}

/**
 * Group publishable packages into Kahn topological waves.
 * Every package in wave k depends only on packages in waves 0..k-1.
 */
export function computePublishWaves(packagesMap) {
  const waves = [];
  const pending = new Map([...packagesMap].map(([name, p]) => [name, new Set(p.workspaceDeps)]));
  while (pending.size > 0) {
    const ready = [...pending.entries()]
      .filter(([, deps]) => [...deps].every((d) => !pending.has(d)))
      .map(([n]) => n)
      .sort();
    if (ready.length === 0) {
      throw new Error('circular workspace dependency among: ' + [...pending.keys()].join(', '));
    }
    waves.push(ready);
    for (const name of ready) pending.delete(name);
  }
  return waves;
}

function discoverPublishablePackages(rootPackagesDir = packagesDir) {
  const packages = new Map();
  for (const entry of fs.readdirSync(rootPackagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(rootPackagesDir, entry.name);
    const manifestPath = path.join(dir, 'package.json');
    if (!fs.existsSync(manifestPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (typeof manifest.name !== 'string' || manifest.private === true) continue;
    const deps = { ...manifest.dependencies, ...manifest.devDependencies, ...manifest.optionalDependencies };
    const workspaceDeps = Object.keys(deps).filter((n) => n.startsWith('@dshtrading/') && String(deps[n]).startsWith('workspace:'));
    packages.set(manifest.name, { dir, version: manifest.version, workspaceDeps });
  }
  return packages;
}

async function onRegistry(name, version) {
  try {
    await execFileAsync('npm', ['view', name + '@' + version, 'version', '--registry', REGISTRY], {
      ...spawnOptions,
      maxBuffer: 2 * 1024 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

async function main() {
  const packages = discoverPublishablePackages();
  if (packages.size === 0) {
    console.error('publish-npm: no publishable packages found — aborting');
    process.exit(1);
  }

  const waves = computePublishWaves(packages);
  const allNames = waves.flat();
  const existing = new Set();
  await runPool(allNames, VIEW_CONCURRENCY, async (name) => {
    const pkg = packages.get(name);
    if (await onRegistry(name, pkg.version)) existing.add(name);
  });

  const published = [];
  const skipped = [];
  const failed = [];
  const failedNames = new Set();

  for (let waveIdx = 0; waveIdx < waves.length; waveIdx += 1) {
    const wave = waves[waveIdx];
    const toPublish = [];
    for (const name of wave) {
      const pkg = packages.get(name);
      if (existing.has(name)) {
        skipped.push(name + '@' + pkg.version);
        console.log('[skip] ' + name + '@' + pkg.version + ' already on registry');
        continue;
      }
      const blockedBy = pkg.workspaceDeps.filter((d) => failedNames.has(d));
      if (blockedBy.length > 0) {
        failedNames.add(name);
        failed.push(`${name}@${pkg.version}: skipped because dependency failed (${blockedBy.join(', ')})`);
        continue;
      }
      toPublish.push(name);
    }

    if (toPublish.length === 0) continue;
    await runPool(toPublish, PUBLISH_CONCURRENCY, async (name) => {
      const pkg = packages.get(name);
      console.log(`[publish w${waveIdx + 1}/${waves.length}] ${name}@${pkg.version}`);
      try {
        const output = await execFileAsync(
          'pnpm',
          ['publish', '--no-git-checks', '--access', 'public', '--tag', 'latest', '--registry', REGISTRY],
          { cwd: pkg.dir, ...spawnOptions, maxBuffer: 16 * 1024 * 1024 },
        );
        console.log(String(output).split('\n').slice(-2).join('\n'));
        published.push(name + '@' + pkg.version);
      } catch (err) {
        // pnpm 11 writes publish diagnostics to stdout/stderr followed by a multi-line JS stack;
        // keep the leading non-stack diagnostic lines so auth/registry errors are never buried.
        const lines = [String(err.stdout ?? ''), String(err.stderr ?? ''), String(err.message ?? '')]
          .join('\n')
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length > 0 && !l.startsWith('at '));
        const detail = (lines.length > 0 ? lines.slice(0, 6) : [String(err.message ?? 'unknown error')]).join(' | ');
        failedNames.add(name);
        failed.push(name + '@' + pkg.version + ': ' + detail);
      }
    });
  }

  console.log('');
  console.log('published: ' + published.length + ', skipped (already on registry): ' + skipped.length + ', failed: ' + failed.length);
  if (failed.length > 0) {
    console.error('publish-npm: failures:');
    for (const line of failed) console.error('  - ' + line);
    console.error('Already-published versions are immutable: fix the issue and re-run; do NOT retry the whole tag assuming a clean slate.');
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error('publish-npm: ' + (err instanceof Error ? err.message : String(err)));
    process.exit(1);
  });
}
