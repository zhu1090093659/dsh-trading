import fs from 'node:fs';
import { HOST_LIFECYCLE_PREFIX } from './host-exit-tracer.mjs';

export const ORPHAN_GUARD_INTERVAL_MS = 2000;
export const ORPHAN_GUARD_EXIT_GRACE_MS = 5000;

function writeLine(line) {
  try { fs.writeSync(2, `${HOST_LIFECYCLE_PREFIX} ${line}\n`); } catch { /* stderr closed */ }
}

export function isProcessAlive(proc, pid) {
  try { proc.kill(pid, 0); return true; } catch (error) {
    return error !== null && typeof error === 'object' && error.code === 'EPERM';
  }
}

export function createOrphanGuard(options) {
  let done = false;
  return {
    tick() {
      if (done || (options.readAlive(options.shellPid) && options.readPpid() !== 1)) return false;
      done = true;
      options.shutdown();
      return true;
    },
  };
}

export function installOrphanGuard(proc, env, options = {}) {
  const shellPid = Number.parseInt(String(env?.DSH_DESKTOP_SHELL_PID ?? ''), 10);
  if (!Number.isInteger(shellPid) || shellPid <= 1) return { armed: false, stop: () => {} };
  const write = options.write ?? writeLine;
  const kill = options.kill ?? ((pid, signal) => proc.kill(pid, signal));
  const exit = options.exit ?? ((code) => proc.exit(code));
  const wait = options.wait ?? ((fn, ms) => setTimeout(fn, ms));
  const readAlive = options.readAlive ?? ((pid) => isProcessAlive(proc, pid));
  const schedule = options.schedule ?? ((tick, ms) => {
    const timer = setInterval(tick, ms);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  });
  const cancel = options.cancel ?? ((timer) => clearInterval(timer));
  const shutdown = () => {
    write(`orphan guard: launcher pid ${String(shellPid)} is gone; requesting shutdown`);
    if (typeof proc.listenerCount === 'function' && proc.listenerCount('SIGTERM') > 0) {
      kill(proc.pid, 'SIGTERM');
      wait(() => exit(0), ORPHAN_GUARD_EXIT_GRACE_MS);
      return;
    }
    exit(0);
  };
  const guard = createOrphanGuard({ shellPid, readAlive, readPpid: () => proc.ppid, shutdown });
  let timer;
  const stop = () => { if (timer !== undefined) cancel(timer); };
  timer = schedule(() => { if (guard.tick()) stop(); }, ORPHAN_GUARD_INTERVAL_MS);
  return { armed: true, stop };
}

installOrphanGuard(process, process.env);
