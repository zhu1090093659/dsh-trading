#!/usr/bin/env node
'use strict';

/** Download and SHA-256 verify the Microsoft Edge WebView2 Evergreen Bootstrapper for Windows packaging. */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { desktopDir, errMsg, isEntryPoint, relDesktop, sha256, sha256File } from './_lib.mjs';

// Immutable Microsoft Edge delivery URL resolved from https://go.microsoft.com/fwlink/p/?LinkId=2124703.
// Pinning the content-addressed GUID URL instead of the rolling fwlink prevents Microsoft's periodic
// bootstrapper refreshes from breaking SHA-256 verification mid-release while preserving integrity checks.
const BOOTSTRAPPER_URL = 'https://msedge.sf.dl.delivery.mp.microsoft.com/filestreamingservice/files/6bc1cc9e-830a-4e02-b84e-12837808139d/MicrosoftEdgeWebview2Setup.exe';
const BOOTSTRAPPER_SHA256 = 'aa0d34bc63ae42c4f6164c2ee6ecfdf573004a2d073234ef23394a8d8ada2577';
const targetFile = path.join(desktopDir, 'mygo', 'resources', 'windows-amd64', 'MicrosoftEdgeWebview2Setup.exe');

function mismatch(target) {
  if (!fs.existsSync(target)) return 'it is not there';
  const actual = sha256File(target);
  return actual === BOOTSTRAPPER_SHA256 ? '' : `its SHA-256 is ${actual}, not the pinned ${BOOTSTRAPPER_SHA256}`;
}

async function fetchBytes(url) {
  try {
    const res = await fetch(url, { redirect: 'follow' });
    if (!res.ok) throw new Error(`download failed: ${res.status} ${res.statusText}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (error) {
    console.log(`[fetch-webview2] fetch could not download it (${errMsg(error)}), retrying with curl`);
    return execFileSync('curl', ['-fsSL', '--max-time', '600', url], { maxBuffer: 64 * 1024 * 1024 });
  }
}

async function main() {
  let verifyOnly = false;
  for (const flag of process.argv.slice(2)) {
    if (flag === '--verify-only') verifyOnly = true;
    else throw new Error(`unknown flag ${flag} (usage: fetch-webview2.mjs [--verify-only])`);
  }
  const problem = mismatch(targetFile);
  if (problem === '') {
    console.log(`[fetch-webview2] the pinned bootstrapper is in place: ${relDesktop(targetFile)} (${fs.statSync(targetFile).size} bytes, sha256 ${BOOTSTRAPPER_SHA256})`);
    return;
  }
  if (verifyOnly) throw new Error(`${relDesktop(targetFile)} is not the pinned bootstrapper: ${problem} (run scripts/fetch-webview2.mjs to download it)`);
  console.log(`[fetch-webview2] ${relDesktop(targetFile)} cannot be used: ${problem}`);
  console.log('[fetch-webview2] downloading ' + BOOTSTRAPPER_URL);
  const body = Buffer.from(await fetchBytes(BOOTSTRAPPER_URL));
  const actual = sha256(body);
  if (actual !== BOOTSTRAPPER_SHA256) {
    throw new Error(`the download does not match the pinned bootstrapper: its SHA-256 is ${actual} (${body.length} bytes), not ${BOOTSTRAPPER_SHA256}. Update BOOTSTRAPPER_SHA256 in ${relDesktop(fileURLToPath(import.meta.url))}; nothing was written.`);
  }
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const partial = targetFile + '.download';
  fs.writeFileSync(partial, body);
  fs.renameSync(partial, targetFile);
  console.log(`[fetch-webview2] saved ${relDesktop(targetFile)} (${body.length} bytes, sha256 ${BOOTSTRAPPER_SHA256})`);
}

if (isEntryPoint(import.meta.url)) {
  main().catch((error) => { console.error('[fetch-webview2] ' + errMsg(error)); process.exitCode = 1; });
}
