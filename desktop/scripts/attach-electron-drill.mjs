#!/usr/bin/env node
/**
 * Electron attach-mode end-to-end drill with process-tree scoping and detached process-group cleanup.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isEntryPoint, repoRoot } from './_lib.mjs';

const ELECTRON = join(repoRoot, 'desktop', 'node_modules', '.bin', 'electron');
const NL = String.fromCharCode(10);

export function parsePs(text) {
  const rows = [];
  for (const line of String(text || '').split(NL)) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.*)$/);
    if (match !== null) rows.push({ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), command: match[4] });
  }
  return rows;
}

const psTable = () => parsePs(spawnSync('ps', ['-Ao', 'pid=,ppid=,pgid=,command='], { encoding: 'utf8' }).stdout ?? '');

export function ownProcesses(rows, rootPid) {
  const children = new Map();
  for (const row of rows) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const own = new Map();
  const queue = [rootPid];
  while (queue.length > 0) {
    for (const child of children.get(queue.shift()) ?? []) {
      if (own.has(child.pid)) continue;
      own.set(child.pid, child);
      queue.push(child.pid);
    }
  }
  for (const row of rows) if (row.pgid === rootPid) own.set(row.pid, row);
  return [...own.values()];
}

export function localHostProcesses(rows, rootPid) {
  return ownProcesses(rows, rootPid).filter((row) => row.command.includes('--profile trading-web'));
}

const delay = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export async function killGroup(pid, waitMs) {
  try { process.kill(-pid, 'SIGKILL'); } catch { /* group already gone */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* process already exited */ }
  const deadline = Date.now() + waitMs;
  for (;;) {
    const left = psTable().filter((row) => row.pgid === pid && row.pid !== process.pid);
    if (left.length === 0 || Date.now() >= deadline) return left;
    await delay(50);
  }
}

async function main() {
  const home = mkdtempSync(join(tmpdir(), 'attach-electron-'));
  const userdata = join(home, 'userdata');
  const requests = [];
  let electron = null, server = null, failure = '';

  const probeEnv = { ...process.env };
  delete probeEnv.ELECTRON_RUN_AS_NODE;
  const probe = spawn(ELECTRON, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], env: probeEnv, detached: true });
  let probeOut = '';
  probe.stdout.on('data', (chunk) => { probeOut += String(chunk); });
  const probeCode = await new Promise((resolve) => probe.once('exit', resolve));
  const probeLeftover = await killGroup(probe.pid, 3000);
  if (probeCode !== 0 || !probeOut.trim().startsWith('v')) {
    process.stderr.write('[attach-electron] 跳过：Electron 不可用（' + probeOut.trim().slice(0, 120) + '）' + NL);
    rmSync(home, { recursive: true, force: true });
    process.exit(2);
  }
  process.stdout.write('[attach-electron] Electron ' + probeOut.trim() + NL);
  if (probeLeftover.length > 0) failure = '--version 探针的进程组未回收：' + probeLeftover[0].command.slice(0, 120);

  try {
    server = createServer((req, res) => {
      requests.push(req.url ?? '/');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>远端 bot</title><h1>remote bot</h1>');
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const botUrl = 'http://127.0.0.1:' + String(server.address().port);
    writeFileSync(join(home, 'attach.json'), JSON.stringify({ botUrl }));
    writeFileSync(join(home, 'attach-device.json'), JSON.stringify({ botUrl, deviceId: 'dev_drill', secret: 'drill' }), { mode: 0o600 });

    const env = { ...process.env, DSH_HOME: home };
    delete env.ELECTRON_RUN_AS_NODE;
    electron = spawn(ELECTRON, ['desktop', '--user-data-dir=' + userdata], {
      cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
    });
    let stderr = '';
    electron.stderr.on('data', (chunk) => { stderr += String(chunk); });
    const deadline = Date.now() + 45_000;
    while (requests.length === 0 && Date.now() < deadline && electron.exitCode === null) await delay(500);

    if (requests.length === 0) {
      failure = failure !== '' ? failure : electron.exitCode === null ? '窗口在 45 秒内没有去加载远端 bot' : 'Electron 提前退出：' + stderr.slice(-300);
    } else {
      process.stdout.write('  PASS  窗口加载了远端 bot — 收到请求 ' + JSON.stringify(requests.slice(0, 3)) + NL);
    }
    const rows = psTable();
    const own = ownProcesses(rows, electron.pid);
    const hostRows = localHostProcesses(rows, electron.pid);
    if (hostRows.length > 0) failure = failure !== '' ? failure : '附着模式下仍派生了本地 host：' + hostRows[0].command.slice(0, 120);
    else if (requests.length > 0) process.stdout.write('  PASS  没有派生本地 host（只查本次演练的进程树：' + String(own.length) + ' 个进程，--profile trading-web 零命中）' + NL);
  } finally {
    if (electron !== null) {
      const leftover = await killGroup(electron.pid, 3000);
      if (leftover.length > 0) failure = failure !== '' ? failure : '演练进程组未回收：' + leftover[0].command.slice(0, 120);
    }
    server?.close();
    rmSync(home, { recursive: true, force: true });
  }
  process.stdout.write(failure === '' ? '[attach-electron] 2/2 步通过' + NL : '[attach-electron] FAIL — ' + failure + NL);
  process.exit(failure === '' ? 0 : 1);
}

if (isEntryPoint(import.meta.url)) void main();
