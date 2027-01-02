#!/usr/bin/env node
'use strict';

/**
 * Download official Node.js distributions verified against SHASUMS256.txt into
 * desktop/resources/runtime/. Supports optional `--platform <target[,target...]>`
 * so single-target CI legs only fetch the Node archive they ship.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { desktopDir, errMsg, isEntryPoint, runtimeRoot as outRoot, sha256 } from './_lib.mjs';

const { parseShasums } = createRequire(import.meta.url)('../src/runtime.cjs');
const DEFAULT_NODE_VERSION = 'v24.22.3';
const TARGETS = [
  { key: 'darwin-arm64', os: 'darwin', cpu: 'arm64', ext: 'tar.gz', distOs: 'darwin' },
  { key: 'darwin-x64', os: 'darwin', cpu: 'x64', ext: 'tar.gz', distOs: 'darwin' },
  { key: 'win32-x64', os: 'win32', cpu: 'x64', ext: 'zip', distOs: 'win' },
];

const PLATFORM_ALIAS = {
  'darwin-arm64': 'darwin-arm64',
  'darwin/arm64': 'darwin-arm64',
  'darwin-x64': 'darwin-x64',
  'darwin-amd64': 'darwin-x64',
  'darwin/amd64': 'darwin-x64',
  'darwin/x64': 'darwin-x64',
  'win32-x64': 'win32-x64',
  'windows-amd64': 'win32-x64',
  'windows/amd64': 'win32-x64',
};

export function parseFetchNodeArgs(argv) {
  let version = DEFAULT_NODE_VERSION;
  let platforms = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--platform' && argv[i + 1]) {
      platforms = argv[i + 1].split(',').map((s) => s.trim()).filter(Boolean);
      i += 1;
    } else if (arg.startsWith('--platform=')) {
      platforms = arg.slice('--platform='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (!arg.startsWith('-')) {
      version = arg;
    } else {
      throw new Error('unknown argument: ' + arg);
    }
  }
  if (platforms === null) return { version, targets: TARGETS };
  const resolved = new Set();
  for (const raw of platforms) {
    const mapped = PLATFORM_ALIAS[raw.toLowerCase()];
    if (!mapped) throw new Error(`unsupported --platform "${raw}"`);
    resolved.add(mapped);
  }
  return { version, targets: TARGETS.filter((t) => resolved.has(t.key)) };
}

function copyTreePreservingSymlinks(src, dest) {
  const stat = fs.lstatSync(src);
  if (stat.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dest); return; }
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) copyTreePreservingSymlinks(path.join(src, entry), path.join(dest, entry));
    return;
  }
  fs.copyFileSync(src, dest);
}

async function fetchTarget(base, version, sums, target) {
  const file = `node-${version}-${target.distOs}-${target.cpu}.${target.ext}`;
  const expected = sums.get(file);
  if (expected === undefined) throw new Error('SHASUMS256.txt has no entry for ' + file);
  const outDir = path.join(outRoot, `node-${target.os}-${target.cpu}`);
  const marker = path.join(outDir, '.node-version');
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === version) {
    console.log(`[fetch-node] ${target.os}-${target.cpu} already at ${version}, skipping`);
    return;
  }
  console.log('[fetch-node] downloading ' + file);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-node-'));
  try {
    const archive = path.join(tmp, file);
    const res = await fetch(`${base}/${file}`, { redirect: 'follow' });
    if (!res.ok) throw new Error(`download failed: ${res.status} ${base}/${file}`);
    const buf = Buffer.from(await res.arrayBuffer());
    fs.writeFileSync(archive, buf);
    const actual = sha256(buf);
    if (actual !== expected) throw new Error(`sha256 mismatch for ${file}: got ${actual}, want ${expected}`);
    const unpackDir = path.join(tmp, 'unpacked');
    fs.mkdirSync(unpackDir, { recursive: true });
    execFileSync('tar', ['-xf', archive, '-C', unpackDir], { stdio: 'inherit' });
    const entries = fs.readdirSync(unpackDir);
    if (entries.length !== 1) throw new Error(`unexpected archive layout for ${file}: ${entries.join(', ')}`);
    fs.rmSync(outDir, { recursive: true, force: true });
    fs.mkdirSync(outRoot, { recursive: true });
    copyTreePreservingSymlinks(path.join(unpackDir, entries[0]), outDir);
    fs.writeFileSync(marker, version + '\n');
    console.log(`[fetch-node] staged ${target.os}-${target.cpu} -> ${path.relative(desktopDir, outDir)}`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const { version, targets } = parseFetchNodeArgs(process.argv.slice(2));
  const base = 'https://nodejs.org/dist/' + version;
  const sums = parseShasums(await (await fetch(base + '/SHASUMS256.txt')).text());
  await Promise.all(targets.map((target) => fetchTarget(base, version, sums, target)));
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => { console.error('[fetch-node] ' + errMsg(error)); process.exitCode = 1; });
}
