#!/usr/bin/env node
'use strict';

/** Install pinned pnpm into every staged Node distribution for the current platform. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { desktopDir, isEntryPoint, PLATFORM_TARGETS, readJson, repoRoot, runtimeRoot, spawnOptionsFor } from './_lib.mjs';

const FALLBACK_PNPM_VERSION = '11.9.0';
const pnpmPackageDir = (nodeDir) => (process.platform === 'win32' ? path.join(nodeDir, 'node_modules', 'pnpm') : path.join(nodeDir, 'lib', 'node_modules', 'pnpm'));
const installedPnpmVersion = (nodeDir) => { try { return readJson(path.join(pnpmPackageDir(nodeDir), 'package.json')).version; } catch { return undefined; } };

function readPnpmVersionPin() {
  const pin = readJson(path.join(repoRoot, 'package.json')).packageManager;
  const match = typeof pin === 'string' ? /^pnpm@(\d+\.\d+\.\d+[^\s]*)$/.exec(pin.trim()) : null;
  return match === null ? FALLBACK_PNPM_VERSION : match[1];
}

function assertPnpmWorks(nodeDir) {
  const binDir = process.platform === 'win32' ? nodeDir : path.join(nodeDir, 'bin');
  const pnpmBin = path.join(binDir, process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm');
  if (!fs.existsSync(pnpmBin)) throw new Error('staged pnpm bin is missing: ' + pnpmBin);
  if (process.platform !== 'win32') {
    for (const entry of fs.readdirSync(binDir, { withFileTypes: true })) {
      if (!entry.isSymbolicLink()) continue;
      const target = fs.readlinkSync(path.join(binDir, entry.name));
      if (path.isAbsolute(target) || !fs.existsSync(path.resolve(binDir, target))) throw new Error(entry.name + ' has a broken/absolute symlink: ' + target);
    }
  }
  const version = execFileSync(pnpmBin, ['--version'], { ...spawnOptionsFor(), encoding: 'utf8' }).trim();
  console.log(`[stage-pnpm] verified pnpm ${version} in ${path.relative(desktopDir, nodeDir)}`);
}

function main() {
  const targets = PLATFORM_TARGETS[process.platform];
  if (targets === undefined) throw new Error('unsupported platform: ' + process.platform);
  const version = readPnpmVersionPin();
  console.log('[stage-pnpm] installing pnpm@' + version);
  for (const name of targets) {
    const nodeDir = path.join(runtimeRoot, name);
    if (!fs.existsSync(nodeDir)) throw new Error('staged node distribution is missing (run fetch-node.mjs first): ' + nodeDir);
    const current = installedPnpmVersion(nodeDir);
    if (current === version) console.log(`[stage-pnpm] ${name} already has pnpm@${version}, skipping`);
    else {
      if (current !== undefined) console.log(`[stage-pnpm] ${name} has pnpm@${current}, upgrading to ${version}`);
      execFileSync('npm', ['install', '-g', 'pnpm@' + version, '--prefix', nodeDir, '--no-audit', '--no-fund', '--loglevel=error'], { ...spawnOptionsFor(), stdio: 'inherit', maxBuffer: 16 * 1024 * 1024 });
    }
    assertPnpmWorks(nodeDir);
  }
}

if (isEntryPoint(import.meta.url)) main();
