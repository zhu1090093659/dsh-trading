import fs from 'node:fs';

export const HOST_LIFECYCLE_PREFIX = '[host-lifecycle]';

function writeLine(line) {
  try { fs.writeSync(2, `${HOST_LIFECYCLE_PREFIX} ${line}\n`); } catch { /* stderr closed */ }
}

const exitStack = () => (new Error('exit requested').stack ?? '').split('\n').slice(1).join('\n');

export function installExitTracer(proc, options = {}) {
  const write = options.write ?? writeLine;
  const stack = options.stack ?? exitStack;
  proc.on('beforeExit', (code) => write(`event loop drained without an exit request (beforeExit code=${String(code)})`));
  proc.on('exit', (code) => write(`process exiting code=${String(code)}`));
  const delegate = proc.exit.bind(proc);
  const exit = (code) => { write(`exit(${String(code)}) requested\n${stack()}`); return delegate(code); };
  proc.exit = exit;
  write(`tracer attached pid=${String(proc.pid)} ppid=${String(proc.ppid)}`);
  return { exit };
}

export function armExitTracerForShellChild(proc = process) {
  if (typeof proc.env?.DSH_DESKTOP_SHELL_PID !== 'string') return false;
  installExitTracer(proc);
  return true;
}

armExitTracerForShellChild(process);
