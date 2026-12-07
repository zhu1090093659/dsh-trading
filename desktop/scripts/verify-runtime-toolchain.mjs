#!/usr/bin/env node
'use strict';

/** Release-gate check: staged Node distribution provides working node, npm, npx, and pnpm. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { isEntryPoint, PLATFORM_TARGETS, runtimeRoot, spawnOptionsFor } from './_lib.mjs';

const toolBin = (nodeDir, name) => (process.platform === 'win32'
  ? path.join(nodeDir, name === 'node' ? 'node.exe' : name + '.cmd')
  : path.join(nodeDir, 'bin', name));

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
  const targets = PLATFORM_TARGETS[process.platform];
  if (targets === undefined) throw new Error('unsupported platform: ' + process.platform);
  for (const name of targets) {
    const nodeDir = path.join(runtimeRoot, name);
    if (!fs.existsSync(nodeDir)) throw new Error('staged node distribution is missing (run fetch-node.mjs first): ' + nodeDir);
    console.log('[verify-runtime-toolchain] checking ' + name);
    for (const tool of ['node', 'npm', 'npx', 'pnpm']) checkTool(tool, toolBin(nodeDir, tool));
  }
  console.log('[verify-runtime-toolchain] bundled toolchain (node/npm/npx/pnpm) complete');
}

if (isEntryPoint(import.meta.url)) main();
