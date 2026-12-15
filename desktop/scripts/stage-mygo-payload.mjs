#!/usr/bin/env node
'use strict';

/** Stage desktop/resources/runtime into desktop/mygo/resources/runtime for mygo build. */

import fs from 'node:fs';
import path from 'node:path';
import { desktopDir, errMsg, human, isEntryPoint, relDesktop, runtimeRoot as defaultSource, sizeOf } from './_lib.mjs';
import { prune } from './prune-mygo-payload.mjs';

const defaultTarget = path.join(desktopDir, 'mygo', 'resources', 'runtime');
const NODE_LAYOUTS = [
  { name: 'bin/node', executable: ['bin', 'node'], npm: ['bin', 'npm'], npx: ['bin', 'npx'] },
  { name: 'node.exe', executable: ['node.exe'], npm: ['npm.cmd'], npx: ['npx.cmd'] },
];
const REQUIRED_PAYLOAD = [
  ['host', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'],
  ['profile-trading', 'package.json'],
  ['profile-trading', 'cordis.patch.yml'],
];
const STAGED = ['node', 'host', 'profile-trading'];

const targetPlatform = (v) => {
  const k = String(v).trim().toLowerCase().replace(/\//g, '-');
  if (k === 'windows-amd64') return 'win32-x64';
  if (k === 'darwin-amd64') return 'darwin-x64';
  return k;
};
const nodeLayout = (dir) => NODE_LAYOUTS.find((l) => fs.existsSync(path.join(dir, ...l.executable))) ?? null;
const copyTree = (src, dst) => fs.cpSync(src, dst, { recursive: true, verbose: false, verbatimSymlinks: true });

function parseArgs(argv) {
  const options = { platform: `${process.platform}-${process.arch}`, from: defaultSource, to: defaultTarget, keepAll: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--keep-all-platforms') { options.keepAll = true; continue; }
    const val = argv[i + 1];
    if (val === undefined) throw new Error(flag + ' needs a value');
    if (flag === '--platform') options.platform = val;
    else if (flag === '--from') options.from = path.resolve(val);
    else if (flag === '--to') options.to = path.resolve(val);
    else throw new Error('unknown flag ' + flag);
    i += 1;
  }
  return options;
}

function nodeDistribution(source, platform) {
  const wanted = platform.startsWith('win32') ? 'node.exe' : 'bin/node';
  const candidates = [{ dir: path.join(source, 'node-' + platform), name: 'node-' + platform }, { dir: path.join(source, 'node'), name: 'node' }];
  const looked = [];
  let wrongLayout = '';
  for (const c of candidates) {
    const layout = nodeLayout(c.dir);
    if (layout !== null && layout.name === wanted) return { ...c, layout };
    if (layout !== null) wrongLayout = `${c.name} holds ${layout.name}`;
    looked.push(`${c.name}/{${NODE_LAYOUTS.map((l) => l.name).join(',')}}`);
  }
  throw new Error(
    `no ${wanted} for ${platform} in ${source}: looked for ${looked.join(' and ')}`
    + (wrongLayout ? ` (${wrongLayout}), which belongs to another platform: an installed app carries the node of the machine it runs on, and only a staged desktop/resources/runtime carries every target (run scripts/fetch-node.mjs)` : ' (run scripts/fetch-node.mjs first)'),
  );
}

function assertComplete(target, layout) {
  for (const parts of [['node', ...layout.executable], ['node', ...layout.npm], ['node', ...layout.npx], ...REQUIRED_PAYLOAD]) {
    const file = path.join(target, ...parts);
    const display = parts.join('/');
    let stat;
    try { stat = fs.lstatSync(file); } catch { throw new Error(`the staged payload is missing ${display} (incomplete payload: ${target})`); }
    if (stat.isDirectory()) throw new Error(`the staged payload has a directory where ${display} is a file`);
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const requested = options.platform;
  options.platform = targetPlatform(options.platform);
  if (options.platform !== requested) {
    console.log(`[stage-mygo-payload] ${requested} is ${options.platform} in the payload (node-${options.platform}, prune tag ${options.platform})`);
  }
  const node = nodeDistribution(options.from, options.platform);
  for (const name of ['host', 'profile-trading']) {
    if (!fs.existsSync(path.join(options.from, name))) throw new Error(`the payload in ${options.from} has no ${name}/ (run scripts/build-runtime.mjs first)`);
  }
  fs.rmSync(options.to, { recursive: true, force: true });
  fs.mkdirSync(options.to, { recursive: true });
  copyTree(node.dir, path.join(options.to, 'node'));
  for (const name of ['host', 'profile-trading']) copyTree(path.join(options.from, name), path.join(options.to, name));
  const stamp = path.join(options.from, 'VERSION.json');
  if (fs.existsSync(stamp)) fs.copyFileSync(stamp, path.join(options.to, 'VERSION.json'));
  if (options.keepAll) console.log('[stage-mygo-payload] payload kept complete: every platform stays (--keep-all-platforms)');
  else prune({ root: options.to, platform: options.platform });
  assertComplete(options.to, node.layout);
  console.log(`[stage-mygo-payload] from ${relDesktop(options.from)} (${node.name}, ${node.layout.name})`);
  for (const name of STAGED) console.log(`[stage-mygo-payload]   ${name}  ${human(sizeOf(path.join(options.to, name)))}`);
  console.log(`[stage-mygo-payload] staged ${relDesktop(options.to)} for ${options.platform} (gitignored; mygo build ships it as Contents/Resources/runtime)`);
}

if (isEntryPoint(import.meta.url)) {
  try { main(); } catch (error) { console.error('[stage-mygo-payload] ' + errMsg(error)); process.exitCode = 1; }
}
