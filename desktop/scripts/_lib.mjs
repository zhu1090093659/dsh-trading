'use strict';

/** Shared filesystem, hashing, formatting, and CLI helpers for desktop/scripts/*.mjs. */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const desktopDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const repoRoot = path.resolve(desktopDir, '..');
export const runtimeRoot = path.join(desktopDir, 'resources', 'runtime');
export const PLATFORM_TARGETS = Object.freeze({
  darwin: ['node-darwin-arm64', 'node-darwin-x64'],
  win32: ['node-win32-x64'],
});

export const errMsg = (err) => String(err && err.message ? err.message : err);
export const spawnOptionsFor = (platform = process.platform, env = process.env) => ({ env: { ...env }, shell: platform === 'win32' });
export const isHidden = (relative) => relative.split('/').some((seg) => seg.startsWith('.'));
export const sha256 = (data) => createHash('sha256').update(data).digest('hex');
export const sha256File = (file) => sha256(fs.readFileSync(file));
export const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

export function relDesktop(target) {
  const rel = path.relative(desktopDir, target);
  return rel.startsWith('..') ? target : rel;
}

export function human(bytes) {
  const units = ['B', 'K', 'M', 'G', 'T'];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1; }
  return (unit === 0 ? String(value) : value.toFixed(value < 10 ? 1 : 0)) + units[unit];
}

export function sizeOf(target) {
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory()) return stat.size;
  let total = 0;
  for (const entry of fs.readdirSync(target)) total += sizeOf(path.join(target, entry));
  return total;
}

export function isEntryPoint(metaUrl) {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try { return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(metaUrl)); }
  catch { return false; }
}
