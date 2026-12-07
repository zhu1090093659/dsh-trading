#!/usr/bin/env node
'use strict';

/** Restore dotfiles that mygo build drops from Contents/Resources/runtime. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { errMsg, human, isEntryPoint, isHidden } from './_lib.mjs';

const MACHO_MAGICS = new Set([0xfeedface, 0xfeedfacf, 0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
export { isHidden };

function manifest(root) {
  const entries = new Map();
  const walk = (dir, prefix) => {
    for (const name of fs.readdirSync(dir).sort()) {
      const target = path.join(dir, name);
      const relative = prefix === '' ? name : prefix + '/' + name;
      const stat = fs.lstatSync(target);
      if (stat.isSymbolicLink()) entries.set(relative, { type: 'link', size: 0, mode: 0, link: fs.readlinkSync(target) });
      else if (stat.isDirectory()) { entries.set(relative, { type: 'dir', size: 0, mode: stat.mode & 0o7777, link: null }); walk(target, relative); }
      else entries.set(relative, { type: 'file', size: stat.size, mode: stat.mode & 0o7777, link: null, mtime: stat.mtime });
    }
  };
  walk(root, '');
  return entries;
}

const difference = (left, right) => [...left.keys()].filter((k) => !right.has(k)).sort();
export const same = (a, b) => a.type === b.type && (a.type === 'link' ? a.link === b.link : a.type === 'file' ? a.size === b.size : true);

export function isMachO(file) {
  const buf = Buffer.alloc(4);
  const fd = fs.openSync(file, 'r');
  let read = 0;
  try { read = fs.readSync(fd, buf, 0, 4, 0); } finally { fs.closeSync(fd); }
  return read === 4 && (MACHO_MAGICS.has(buf.readUInt32BE(0)) || MACHO_MAGICS.has(buf.readUInt32LE(0)));
}

function defaultVerifySigned(shippedPath) {
  try { execFileSync('codesign', ['-dv', '--verbose=2', shippedPath], { stdio: ['ignore', 'pipe', 'pipe'] }); return true; }
  catch { return false; }
}

export function isResigned(stagedPath, shippedPath, verifySigned = defaultVerifySigned) {
  if (fs.statSync(shippedPath).size <= fs.statSync(stagedPath).size) return false;
  if (!isMachO(stagedPath) || !isMachO(shippedPath)) return false;
  return Boolean(verifySigned(shippedPath));
}

export function restore(options) {
  const source = path.resolve(options.source), bundle = path.resolve(options.bundle);
  for (const [label, dir] of [['staged payload', source], ['bundle runtime', bundle]]) {
    if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory()) throw new Error('no ' + label + ' at ' + dir);
  }
  const staged = manifest(source), shipped = manifest(bundle);
  const missing = difference(staged, shipped), extra = difference(shipped, staged);
  const report = { source, bundle, missing: missing.length, extra: extra.length, copied: 0, bytes: 0, entries: [] };
  for (const relative of missing) {
    const entry = staged.get(relative);
    if (entry.type === 'file') report.bytes += entry.size;
    report.entries.push({ path: relative, type: entry.type, bytes: entry.type === 'file' ? entry.size : 0 });
  }
  const notHidden = missing.filter((r) => !isHidden(r));
  console.log('[restore-mygo-dotfiles] staged payload ' + source);
  console.log('[restore-mygo-dotfiles] bundle runtime ' + bundle);
  console.log(
    '[restore-mygo-dotfiles] missing ' + missing.length + ' entries (' + human(report.bytes) + '), '
    + (missing.length === 0 ? 'nothing to restore' : notHidden.length === 0 ? 'all dotfiles' : notHidden.length + ' of them not dotfiles')
    + '; extra ' + extra.length,
  );
  if (extra.length > 0) {
    throw new Error('the bundle holds ' + extra.length + ' entr' + (extra.length === 1 ? 'y' : 'ies') + ' the staged payload does not, so this is not a copy that only lost dotfiles: ' + extra.slice(0, 5).join(', '));
  }
  if (notHidden.length > 0) {
    throw new Error('the bundle is missing ' + notHidden.length + ' entr' + (notHidden.length === 1 ? 'y' : 'ies') + ' that ' + (notHidden.length === 1 ? 'is' : 'are') + ' not dotfiles, which mygo build is not known to drop: ' + notHidden.slice(0, 5).join(', '));
  }
  const verifySigned = options.verifySigned ?? defaultVerifySigned;
  const differing = [...staged.keys()].filter((r) => shipped.has(r) && !same(staged.get(r), shipped.get(r)));
  const resigned = differing.filter((r) => isResigned(path.join(source, r), path.join(bundle, r), verifySigned));
  const drifted = differing.filter((r) => !resigned.includes(r));
  if (drifted.length > 0) throw new Error('the bundle holds different content for ' + drifted.slice(0, 5).join(', '));
  report.resigned = resigned;
  if (resigned.length > 0) console.log('[restore-mygo-dotfiles] ' + resigned.length + ' Mach-O entries re-signed by the shell, not drift');
  if (options.check === true) return report;

  for (const entry of report.entries) {
    const srcPath = path.join(source, entry.path), dst = path.join(bundle, entry.path), meta = staged.get(entry.path);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (meta.type === 'dir') { fs.mkdirSync(dst, { recursive: true }); fs.chmodSync(dst, meta.mode); }
    else if (meta.type === 'link') fs.symlinkSync(meta.link, dst);
    else { fs.copyFileSync(srcPath, dst); fs.chmodSync(dst, meta.mode); if (meta.mtime instanceof Date) fs.utimesSync(dst, meta.mtime, meta.mtime); }
    report.copied += 1;
  }
  const after = manifest(bundle);
  const wrong = [...staged.keys()].filter((r) => !resigned.includes(r) && (!after.has(r) || !same(staged.get(r), after.get(r))));
  if (wrong.length > 0) throw new Error('the restore left ' + wrong.length + ' entries out of step with the payload: ' + wrong.slice(0, 5).join(', '));
  console.log('[restore-mygo-dotfiles] restored ' + report.copied + ' entries (' + human(report.bytes) + '); the app signature is stale and must be redone');
  return report;
}

function parseArgs(argv) {
  const options = { source: undefined, bundle: undefined, check: false, report: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--check') { options.check = true; continue; }
    const val = argv[i + 1];
    if (val === undefined) throw new Error(flag + ' needs a value');
    if (flag === '--source') options.source = path.resolve(val);
    else if (flag === '--bundle') options.bundle = path.resolve(val);
    else if (flag === '--report') options.report = path.resolve(val);
    else throw new Error('unknown flag ' + flag);
    i += 1;
  }
  if (options.source === undefined || options.bundle === undefined) throw new Error('--source and --bundle are required (see the header)');
  return options;
}

if (isEntryPoint(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const report = restore(options);
    if (options.report !== undefined) {
      fs.writeFileSync(options.report, JSON.stringify(report, null, 2) + '\n');
      console.log('[restore-mygo-dotfiles] report: ' + options.report);
    }
    if (options.check === true && report.missing > 0) {
      console.error('[restore-mygo-dotfiles] the bundle is missing ' + report.missing + ' entries the payload holds');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error('[restore-mygo-dotfiles] ' + errMsg(error));
    process.exitCode = 1;
  }
}
