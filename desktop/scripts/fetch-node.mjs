#!/usr/bin/env node
'use strict';

/** Download official Node.js distributions verified against SHASUMS256.txt into desktop/resources/runtime/. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { desktopDir, errMsg, isEntryPoint, runtimeRoot as outRoot, sha256 } from './_lib.mjs';

const { parseShasums } = createRequire(import.meta.url)('../src/runtime.cjs');
const DEFAULT_NODE_VERSION = 'v24.22.3';
const TARGETS = [
  { os: 'darwin', cpu: 'arm64', ext: 'tar.gz', distOs: 'darwin' },
  { os: 'darwin', cpu: 'x64', ext: 'tar.gz', distOs: 'darwin' },
  { os: 'win32', cpu: 'x64', ext: 'zip', distOs: 'win' },
];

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

async function main() {
  const version = process.argv[2] ?? DEFAULT_NODE_VERSION;
  const base = 'https://nodejs.org/dist/' + version;
  const sums = parseShasums(await (await fetch(base + '/SHASUMS256.txt')).text());
  for (const target of TARGETS) {
    const file = `node-${version}-${target.distOs}-${target.cpu}.${target.ext}`;
    const expected = sums.get(file);
    if (expected === undefined) throw new Error('SHASUMS256.txt has no entry for ' + file);
    const outDir = path.join(outRoot, `node-${target.os}-${target.cpu}`);
    const marker = path.join(outDir, '.node-version');
    if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === version) {
      console.log(`[fetch-node] ${target.os}-${target.cpu} already at ${version}, skipping`);
      continue;
    }
    console.log('[fetch-node] downloading ' + file);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-node-'));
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
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(`[fetch-node] staged ${target.os}-${target.cpu} -> ${path.relative(desktopDir, outDir)}`);
  }
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => { console.error('[fetch-node] ' + errMsg(error)); process.exitCode = 1; });
}
