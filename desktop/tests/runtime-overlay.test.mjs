import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const rt = require('../src/runtime.cjs');
const ov = require('../src/runtime-overlay.cjs');

function writeFile(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

function makeBundledFixture(root, { nodeVersion = 'v24.22.3', host = '@deepseek-ai/dsh@0.3.0-rc.1' } = {}) {
  const resources = path.join(root, 'resources');
  const bundled = rt.resolveRuntimePaths(resources, 'darwin', 'arm64', true);
  writeFile(bundled.nodeBin, '#!/bin/sh\n');
  writeFile(path.join(bundled.nodeHome, '.node-version'), nodeVersion + '\n');
  writeFile(bundled.hostBin, 'console.log("bundled")\n');
  writeFile(path.join(bundled.profileSeed, 'package.json'), '{"name":"dsh-profile-trading-web"}\n');
  writeFile(bundled.stampFile, JSON.stringify({ node: nodeVersion, host, profileHash: 'bundled-hash' }));
  return bundled;
}

function makeOverlayRelease(home, tag, { host = '@deepseek-ai/dsh@0.4.0', profileHash = 'overlay-hash' } = {}) {
  const releaseDir = path.join(ov.overlayRootDir(home), 'releases', tag);
  writeFile(path.join(releaseDir, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'), 'console.log("overlay")\n');
  writeFile(path.join(releaseDir, 'profile-trading', 'package.json'), '{"name":"dsh-profile-trading-web"}\n');
  writeFile(path.join(releaseDir, 'VERSION.json'), JSON.stringify({ node: 'v24.22.3', host, profileHash }));
  return releaseDir;
}

function writeActive(home, record) {
  const target = ov.activeFilePath(ov.overlayRootDir(home));
  writeFile(target, JSON.stringify(record, null, 2));
}

test('operator boots bundled runtime when no overlay active pointer exists', (t) => {
  // Given a bundled runtime and an empty trading home
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-overlay-empty-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundled = makeBundledFixture(root);
  const home = path.join(root, 'home-trading');

  // When selectActiveRuntime resolves the active runtime
  const selected = ov.selectActiveRuntime({ bundled, home, bundledAppVersion: '0.12.5' });

  // Then it selects the bundled runtime without side effects
  assert.equal(selected.source, 'bundled');
  assert.equal(selected.runtime.hostBin, bundled.hostBin);
  assert.equal(selected.runtime.profileSeed, bundled.profileSeed);
});

test('operator tries pending overlay, verifies it after ready, and prunes obsolete releases', (t) => {
  // Given a pending overlay v0.13.0 with an older verified v0.12.6 release on disk
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-overlay-verify-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundled = makeBundledFixture(root);
  const home = path.join(root, 'home-trading');
  const prevDir = makeOverlayRelease(home, 'v0.12.6', { host: '@deepseek-ai/dsh@0.3.5', profileHash: 'prev-hash' });
  const nextDir = makeOverlayRelease(home, 'v0.13.0', { host: '@deepseek-ai/dsh@0.4.0', profileHash: 'next-hash' });
  writeActive(home, {
    schema: 1,
    version: '0.13.0',
    tag: 'v0.13.0',
    host: '@deepseek-ai/dsh@0.4.0',
    nodeMajor: 24,
    minNode: '24.0.0',
    runtimeDir: 'releases/v0.13.0',
    status: 'pending',
    bootAttempts: 0,
    previous: {
      version: '0.12.6',
      tag: 'v0.12.6',
      host: '@deepseek-ai/dsh@0.3.5',
      nodeMajor: 24,
      minNode: '24.0.0',
      runtimeDir: 'releases/v0.12.6',
      status: 'verified',
      bootAttempts: 0,
    },
  });

  // When the shell selects the pending overlay and later marks it verified
  const selected = ov.selectActiveRuntime({ bundled, home, bundledAppVersion: '0.12.5' });
  const persistedDuringTrial = JSON.parse(fs.readFileSync(ov.activeFilePath(ov.overlayRootDir(home)), 'utf8'));
  const verified = ov.markOverlayVerified(home, '0.13.0');
  const persistedAfterVerify = JSON.parse(fs.readFileSync(ov.activeFilePath(ov.overlayRootDir(home)), 'utf8'));

  // Then trial boot uses overlay paths with bundled node, bumps bootAttempts, then locks verified and prunes v0.12.6
  assert.equal(selected.source, 'overlay');
  assert.equal(selected.runtime.nodeBin, bundled.nodeBin);
  assert.equal(selected.runtime.runtimeRoot, bundled.runtimeRoot);
  assert.equal(selected.runtime.hostBin, path.join(nextDir, 'host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));
  assert.equal(persistedDuringTrial.bootAttempts, 1);
  assert.equal(verified, true);
  assert.equal(persistedAfterVerify.status, 'verified');
  assert.equal(persistedAfterVerify.bootAttempts, 0);
  assert.equal(persistedAfterVerify.previous, undefined);
  assert.equal(fs.existsSync(nextDir), true);
  assert.equal(fs.existsSync(prevDir), false);
});

test('operator rolls back a failed pending overlay to previous verified overlay or bundled runtime', (t) => {
  // Given a pending v0.14.0 overlay backed by a verified v0.13.0 previous overlay
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-overlay-rollback-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundled = makeBundledFixture(root);
  const home = path.join(root, 'home-trading');
  const prevDir = makeOverlayRelease(home, 'v0.13.0', { host: '@deepseek-ai/dsh@0.4.0' });
  const badDir = makeOverlayRelease(home, 'v0.14.0', { host: '@deepseek-ai/dsh@0.5.0' });
  writeActive(home, {
    schema: 1,
    version: '0.14.0',
    tag: 'v0.14.0',
    host: '@deepseek-ai/dsh@0.5.0',
    nodeMajor: 24,
    runtimeDir: 'releases/v0.14.0',
    status: 'pending',
    bootAttempts: 1,
    previous: {
      version: '0.13.0',
      tag: 'v0.13.0',
      host: '@deepseek-ai/dsh@0.4.0',
      nodeMajor: 24,
      runtimeDir: 'releases/v0.13.0',
      status: 'verified',
      bootAttempts: 0,
    },
  });

  // When rollbackPendingOverlay runs after a startup crash
  const outcome = ov.rollbackPendingOverlay(home, '0.14.0', 'host exited early');
  const nextSelected = ov.selectActiveRuntime({ bundled, home, bundledAppVersion: '0.12.5' });

  // Then bad v0.14.0 is deleted, v0.13.0 is restored as active, and the next boot selects v0.13.0
  assert.deepEqual(outcome, { rolledBack: true, target: 'previous', version: '0.13.0' });
  assert.equal(fs.existsSync(badDir), false);
  assert.equal(fs.existsSync(prevDir), true);
  assert.equal(nextSelected.source, 'overlay');
  assert.equal(nextSelected.overlay.version, '0.13.0');
  assert.equal(nextSelected.overlay.status, 'verified');
});

test('operator rejects exhausted pending overlay, node mismatch, and path traversal back to bundled runtime', (t) => {
  // Given three failing overlay records: exhausted attempts, incompatible node major, and path traversal
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-overlay-guards-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundled = makeBundledFixture(root, { nodeVersion: 'v24.22.3' });

  const homeExhausted = path.join(root, 'h1-trading');
  makeOverlayRelease(homeExhausted, 'v0.13.0');
  writeActive(homeExhausted, {
    schema: 1, version: '0.13.0', tag: 'v0.13.0', host: '@deepseek-ai/dsh@0.4.0',
    nodeMajor: 24, runtimeDir: 'releases/v0.13.0', status: 'pending', bootAttempts: 2,
  });

  const homeNodeMismatch = path.join(root, 'h2-trading');
  makeOverlayRelease(homeNodeMismatch, 'v0.13.0');
  writeActive(homeNodeMismatch, {
    schema: 1, version: '0.13.0', tag: 'v0.13.0', host: '@deepseek-ai/dsh@0.4.0',
    nodeMajor: 26, runtimeDir: 'releases/v0.13.0', status: 'verified', bootAttempts: 0,
  });

  const homeTraversal = path.join(root, 'h3-trading');
  writeActive(homeTraversal, {
    schema: 1, version: '0.13.0', tag: 'v0.13.0', host: '@deepseek-ai/dsh@0.4.0',
    nodeMajor: 24, runtimeDir: '../escape', status: 'verified', bootAttempts: 0,
  });

  // When selectActiveRuntime evaluates each home
  const resExhausted = ov.selectActiveRuntime({ bundled, home: homeExhausted, bundledAppVersion: '0.12.5' });
  const resNodeMismatch = ov.selectActiveRuntime({ bundled, home: homeNodeMismatch, bundledAppVersion: '0.12.5' });
  const resTraversal = ov.selectActiveRuntime({ bundled, home: homeTraversal, bundledAppVersion: '0.12.5' });

  // Then all three fail closed to the bundled runtime and clear active.json
  assert.equal(resExhausted.source, 'bundled');
  assert.equal(resNodeMismatch.source, 'bundled');
  assert.equal(resTraversal.source, 'bundled');
  assert.equal(fs.existsSync(ov.activeFilePath(ov.overlayRootDir(homeExhausted))), false);
  assert.equal(fs.existsSync(ov.activeFilePath(ov.overlayRootDir(homeNodeMismatch))), false);
  assert.equal(fs.existsSync(ov.activeFilePath(ov.overlayRootDir(homeTraversal))), false);
});

test('operator prefers newer full installer over older runtime overlay and cleans up overlay disk space', (t) => {
  // Given a verified v0.13.0 overlay and a newly installed v0.13.0 (or newer) bundled desktop app
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-overlay-supersede-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bundled = makeBundledFixture(root, { host: '@deepseek-ai/dsh@0.4.0' });
  const home = path.join(root, 'home-trading');
  const overlayDir = makeOverlayRelease(home, 'v0.13.0', { host: '@deepseek-ai/dsh@0.4.0' });
  writeActive(home, {
    schema: 1, version: '0.13.0', tag: 'v0.13.0', host: '@deepseek-ai/dsh@0.4.0',
    nodeMajor: 24, runtimeDir: 'releases/v0.13.0', status: 'verified', bootAttempts: 0,
  });

  // When the v0.13.1 bundled app launches
  const selected = ov.selectActiveRuntime({ bundled, home, bundledAppVersion: '0.13.1' });

  // Then the newer bundled app supersedes the overlay and reclaims its directory
  assert.equal(selected.source, 'bundled');
  assert.equal(selected.superseded, true);
  assert.equal(fs.existsSync(ov.activeFilePath(ov.overlayRootDir(home))), false);
  assert.equal(fs.existsSync(overlayDir), false);
});
