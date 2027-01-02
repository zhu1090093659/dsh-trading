#!/usr/bin/env node
'use strict';

/** Release-gate check: staged Node distribution(s) provide working node, npm, npx, and pnpm. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isEntryPoint, PLATFORM_TARGETS, runtimeRoot, spawnOptionsFor } from './_lib.mjs';

const PLATFORM_TO_NODE_DIR = {
  'darwin-arm64': 'node-darwin-arm64',
  'darwin/arm64': 'node-darwin-arm64',
  'darwin-x64': 'node-darwin-x64',
  'darwin-amd64': 'node-darwin-x64',
  'darwin/amd64': 'node-darwin-x64',
  'win32-x64': 'node-win32-x64',
  'windows-amd64': 'node-win32-x64',
  'windows/amd64': 'node-win32-x64',
};

const toolBin = (nodeDir, name) => (process.platform === 'win32'
  ? path.join(nodeDir, name === 'node' ? 'node.exe' : name + '.cmd')
  : path.join(nodeDir, 'bin', name));

function resolveTargets(argv) {
  let raw = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--platform' && argv[i + 1]) { raw = argv[i + 1]; i += 1; }
    else if (argv[i].startsWith('--platform=')) { raw = argv[i].slice('--platform='.length); }
    else throw new Error('unknown argument: ' + argv[i]);
  }
  if (raw === null) {
    const defaults = PLATFORM_TARGETS[process.platform];
    if (defaults === undefined) throw new Error('unsupported platform: ' + process.platform);
    return defaults;
  }
  return raw.split(',').map((s) => s.trim()).filter(Boolean).map((token) => {
    const mapped = PLATFORM_TO_NODE_DIR[token.toLowerCase()];
    if (!mapped) throw new Error(`unsupported --platform "${token}"`);
    return mapped;
  });
}

function checkTool(label, bin) {
  if (!fs.existsSync(bin)) throw new Error(`${label} is missing from the staged runtime: ${bin}`);
  if (process.platform !== 'win32' && fs.lstatSync(bin).isSymbolicLink()) {
    const target = fs.readlinkSync(bin);
    if (path.isAbsolute(target) || !fs.existsSync(path.resolve(path.dirname(bin), target))) {
      throw new Error(`${label} has a broken/absolute symlink: ${target}`);
    }
  }
  console.log(`[verify-runtime-toolchain] ${label} ${execFileSync(bin, ['--version'], { ...spawnOptionsFor(), encoding: 'utf8' }).trim()}`);
}

function main() {
  const targets = resolveTargets(process.argv.slice(2));
  for (const name of targets) {
    const nodeDir = path.join(runtimeRoot, name);
    if (!fs.existsSync(nodeDir)) throw new Error('staged node distribution is missing (run fetch-node.mjs first): ' + nodeDir);
    console.log('[verify-runtime-toolchain] checking ' + name);
    for (const tool of ['node', 'npm', 'npx', 'pnpm']) checkTool(tool, toolBin(nodeDir, tool));
  }
  console.log('[verify-runtime-toolchain] bundled toolchain (node/npm/npx/pnpm) complete');
}

if (isEntryPoint(import.meta.url)) main();
