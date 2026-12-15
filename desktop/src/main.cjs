'use strict';

/** DeepSeek Harness desktop — Electron main process. */

const { app, BrowserWindow, ipcMain, shell } = require('electron');
const { spawn, execFile } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const rt = require('./runtime.cjs');
const overlay = require('./runtime-overlay.cjs');
const px = require('./proxy.cjs');

const READY_TIMEOUT_MS = 180000;
const LOG_TAIL_LINES = 200;
const HOST_HOOKS = ['host-symbol-normalizer.mjs', 'host-exit-tracer.mjs', 'host-orphan-guard.mjs'];
const LOOPBACK_PREFIX = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/;

let mainWindow = null, hostChild = null, quitting = false, logStream = null, booting = false, unexpectedExitTimes = [];
const bootUrls = rt.createTokenUrlCollector(), logTail = [];

const errMsg = (err) => String(err && err.message ? err.message : err);
const resourcesRoot = () => (app.isPackaged ? process.resourcesPath : path.join(__dirname, '..', 'resources'));
const logFilePath = () => path.join(app.getPath('logs'), 'dsh-host.log');
const setStatus = (text) => { if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('desktop:status', text); };

function pushLogLine(line) {
  logTail.push(line);
  if (logTail.length > LOG_TAIL_LINES) logTail.shift();
  if (logStream !== null) logStream.write(line + '\n');
  bootUrls.observe(line);
}

function childEnv(home, nodeHome, primaryRuntime, proxyOverlay = {}) {
  const env = {
    ...process.env,
    ...proxyOverlay,
    DSH_HOME: home,
    DSH_DESKTOP_SHELL_PID: String(process.pid),
    DSH_DESKTOP_RUNTIME_OVERLAY: '1',
    DSH_DESKTOP_RUNTIME_OVERLAY_DIR: overlay.overlayRootDir(home),
    DSH_DESKTOP_SHELL_KIND: 'electron',
    DSH_DESKTOP_SHELL_VERSION: app.getVersion(),
  };
  if (primaryRuntime !== undefined) env.DSH_PRIMARY_RUNTIME = primaryRuntime;
  const nodeBinDir = process.platform === 'win32' ? nodeHome : path.join(nodeHome, 'bin');
  env.PATH = nodeBinDir + path.delimiter + (env.PATH || env.Path || '');
  if (process.platform === 'win32') env.Path = env.PATH;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function startHost(runtime, home, port, proxyOverlay = {}) {
  const primaryRuntime = rt.resolvePrimaryRuntime(runtime.runtimeRoot, home);
  pushLogLine('[desktop] primary runtime: ' + (primaryRuntime ?? 'absent (Office skills and load_workspace_dependencies stay disabled)'));
  const hookImports = [];
  for (const hook of HOST_HOOKS) {
    const unpacked = rt.asarUnpackedPath(path.join(__dirname, hook));
    const spec = fs.existsSync(unpacked) ? rt.toNodeImportSpecifier(unpacked) : undefined;
    if (spec === undefined) pushLogLine('[desktop] host hook missing from the payload, spawning host without it: ' + hook);
    else hookImports.push(spec);
  }
  if (hookImports.length > 0) pushLogLine('[desktop] injecting host hooks: ' + hookImports.join(' '));
  const child = spawn(runtime.nodeBin, rt.buildHostArgs(runtime.hostBin, port, hookImports), {
    cwd: home, env: childEnv(home, runtime.nodeHome, primaryRuntime, proxyOverlay),
    detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const onData = (chunk) => { for (const line of String(chunk).split(/\r?\n/)) if (line) pushLogLine(line); };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('error', (err) => {
    const msg = errMsg(err);
    pushLogLine('[desktop] host process error: ' + msg);
    if (!quitting) void showError('后台服务进程派生失败: ' + msg);
  });
  return child;
}

function signalHostTree(child, signal, done) {
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(child.pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])], () => done?.());
    return;
  }
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
  done?.();
}

const stopHost = (child) => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
  const force = setTimeout(() => signalHostTree(child, 'SIGKILL', resolve), 5000);
  child.once('exit', () => { clearTimeout(force); resolve(); });
  signalHostTree(child, 'SIGTERM');
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 960, minHeight: 600, title: 'DSH Trading', backgroundColor: '#0b1220',
    webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  const wc = win.webContents;
  win.on('page-title-updated', (e) => e.preventDefault());
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url) && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (!LOOPBACK_PREFIX.test(url) && !url.startsWith('file://')) {
      e.preventDefault();
      if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    }
  });
  wc.on('console-message', (...args) => { const line = rt.rendererLogLine(rt.consoleMessageArgsToEntry(...args)); if (line !== undefined) pushLogLine(line); });
  wc.on('preload-error', (_e, preloadPath, error) => pushLogLine('[renderer] preload error ' + preloadPath + ': ' + errMsg(error)));
  wc.on('render-process-gone', (_e, d) => { if (d.reason !== 'clean-exit') pushLogLine(`[renderer] render process gone: reason=${d.reason} exitCode=${d.exitCode}`); });
  return win;
}

async function showError(message, extra = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  await mainWindow.loadFile(path.join(__dirname, 'error.html'));
  mainWindow.webContents.send('desktop:error', { message, log: logTail.join('\n'), logFile: logFilePath(), isMissingVCRedist: extra.isMissingVCRedist ?? false });
}

async function resolveProxyOverlay(profileDir) {
  try {
    const resolveOne = async (targetUrl) => {
      const sess = mainWindow && !mainWindow.isDestroyed() ? mainWindow.webContents.session : undefined;
      if (!sess || typeof sess.resolveProxy !== 'function') return undefined;
      const resolved = await Promise.race([sess.resolveProxy(targetUrl), new Promise((r) => setTimeout(() => r(undefined), 2000))]).catch(() => undefined);
      return typeof resolved === 'string' ? px.parseChromiumProxyResult(resolved) : undefined;
    };
    const [sessionHttps, sessionHttp] = await Promise.all([resolveOne('https://example.com'), resolveOne('http://example.com')]);
    const plan = px.buildDesktopProxyEnv(process.env, { savedConfig: px.readSavedProxyConfig(profileDir), osProxy: px.detectOsSystemProxySync(), sessionHttp, sessionHttps });
    pushLogLine(
      `[desktop] proxy bootstrap: mode=${plan.mode} source=${plan.source}`
      + (plan.httpsProxy ? ' https=' + (px.redactProxyUrl(plan.httpsProxy) ?? '') : '')
      + (plan.httpProxy && plan.httpProxy !== plan.httpsProxy ? ' http=' + (px.redactProxyUrl(plan.httpProxy) ?? '') : ''),
    );
    return plan.envOverlay;
  } catch (error) {
    pushLogLine('[desktop] proxy bootstrap failed (continuing direct): ' + errMsg(error));
    return {};
  }
}

async function boot() {
  if (booting) { pushLogLine('[desktop] a boot is already in progress; ignoring this request'); return; }
  booting = true;
  try { await bootOnce(); } finally { booting = false; }
}

async function recoverHost(plan) {
  await showError(`后台服务进程意外停止，正在自动重启（第 ${plan.attempt} 次，最多 ${rt.HOST_RECOVERY_MAX} 次）…`);
  try { await boot(); } catch (error) { const msg = errMsg(error); pushLogLine('[desktop] host restart failed: ' + msg); await showError(msg); }
}

async function bootOnce(allowOverlayFallback = true) {
  bootUrls.reset();
  const bundled = rt.resolveRuntimePaths(resourcesRoot(), process.platform, process.arch, app.isPackaged);
  const { home, ignored } = rt.selectDshHome(process.env, os.homedir());
  if (ignored !== undefined) pushLogLine(`[desktop] ignored inherited DSH_HOME=${ignored} (not a trading home); using ${home}`);
  pushLogLine('[desktop] dsh home: ' + home);
  const selected = overlay.selectActiveRuntime({
    bundled,
    home,
    bundledAppVersion: app.getVersion(),
    log: pushLogLine,
  });
  const runtime = selected.runtime;
  const isPendingOverlay = selected.source === 'overlay' && selected.overlay && selected.overlay.status === 'pending';
  let trialReady = false;
  try {
    if (!fs.existsSync(runtime.nodeBin)) throw new Error('bundled Node runtime is missing: ' + runtime.nodeBin);
    if (!fs.existsSync(runtime.hostBin)) throw new Error('bundled dsh host is missing: ' + runtime.hostBin);
    const stampText = rt.runtimeSeedStamp(rt.readStampFile(runtime.stampFile));
    const profileDir = path.join(home, 'profiles', 'trading-web');
    const action = rt.profileAction(profileDir, stampText);
    if (action !== 'leave') {
      setStatus(action === 'seed' ? 'Installing the bundled web profile…' : 'Updating the bundled web profile…');
      pushLogLine(`[desktop] profile action: ${action} (${stampText})`);
      rt.applyProfileSeed(runtime.profileSeed, profileDir, action, stampText, { appVersion: app.getVersion() });
    }
    const cohort = rt.normalizeProfileCohort(profileDir, runtime.hostModules, { log: pushLogLine });
    if (cohort.relinked.length > 0) pushLogLine(`[desktop] normalized ${cohort.relinked.length} core package link(s) to the bundled runtime`);
    const proxyOverlay = await resolveProxyOverlay(profileDir);
    setStatus('Starting the dsh host…');
    const port = await rt.findFreePort();
    pushLogLine('[desktop] spawning host on 127.0.0.1:' + port);
    const child = hostChild = startHost(runtime, home, port, proxyOverlay);
    const spawnedAt = Date.now();
    let exited = false;
    child.once('exit', (code, signal) => {
      exited = true;
      const diag = rt.formatHostExitDiagnostic(code, signal, process.platform);
      pushLogLine(rt.formatHostExitLine({ code, signal, quitInitiated: quitting, elapsedMs: Date.now() - spawnedAt, message: diag.message }));
      if (quitting) return;
      if (isPendingOverlay && !trialReady) return;
      const plan = rt.planHostRecovery({ exitTimes: unexpectedExitTimes, now: Date.now() });
      unexpectedExitTimes = plan.exitTimes;
      if (plan.recover) {
        pushLogLine(`[desktop] the shell did not ask for this exit; restarting the host (attempt ${plan.attempt}/${rt.HOST_RECOVERY_MAX} within ${Math.round(rt.HOST_RECOVERY_WINDOW_MS / 60000)}min)`);
        void recoverHost(plan);
        return;
      }
      pushLogLine('[desktop] host restart budget spent; leaving the startup-problem page up (Retry resets it)');
      void showError(diag.message, { isMissingVCRedist: diag.isMissingVCRedist });
    });
    await rt.waitForGui(port, { deadlineMs: READY_TIMEOUT_MS, isAlive: () => !exited });
    const target = await rt.waitForTokenUrl({ readUrl: () => bootUrls.read(), isAlive: () => !exited, deadlineMs: READY_TIMEOUT_MS, pollMs: 100 });
    await rt.pruneStaleAuthCookies(mainWindow.webContents.session, `http://127.0.0.1:${port}/`, pushLogLine);
    pushLogLine('[desktop] GUI ready, loading the tokenized URL');
    try { await mainWindow.loadURL(target); } catch (error) {
      const msg = errMsg(error);
      if (rt.isNavigationFailureFor(msg, target)) throw error;
      pushLogLine('[desktop] ignored a navigation failure from a previous host: ' + msg);
    }
    trialReady = true;
    if (selected.source === 'overlay' && selected.overlay) {
      overlay.markOverlayVerified(home, selected.overlay.version, pushLogLine);
    }
  } catch (error) {
    if (isPendingOverlay && allowOverlayFallback && selected.overlay) {
      if (hostChild !== null) {
        const failedChild = hostChild;
        hostChild = null;
        await stopHost(failedChild);
      }
      overlay.rollbackPendingOverlay(home, selected.overlay.version, errMsg(error), pushLogLine);
      return await bootOnce(false);
    }
    throw error;
  }
}

async function run() {
  mainWindow = createWindow();
  await mainWindow.loadFile(path.join(__dirname, 'splash.html'));
  try { await boot(); } catch (error) { const msg = errMsg(error); pushLogLine('[desktop] boot failed: ' + msg); await showError(msg); }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => { if (mainWindow) { if (mainWindow.isMinimized()) mainWindow.restore(); mainWindow.focus(); } });
  app.whenReady().then(run).catch((error) => { console.error(error); app.quit(); });
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  if (hostChild !== null) { event.preventDefault(); const c = hostChild; hostChild = null; void stopHost(c).then(() => app.quit()); }
});

for (const [ch, fn] of [
  ['desktop:retry', () => { if (!quitting) { unexpectedExitTimes = []; void run(); } }],
  ['desktop:reveal-log', () => shell.showItemInFolder(logFilePath())],
  ['desktop:open-vcredist-download', () => void shell.openExternal('https://aka.ms/vs/17/release/vc_redist.x64.exe')],
  ['desktop:quit', () => app.quit()],
  ['desktop:relaunch', () => { app.relaunch(); app.quit(); }],
]) ipcMain.on(ch, fn);

app.whenReady().then(() => {
  try { fs.mkdirSync(path.dirname(logFilePath()), { recursive: true }); logStream = fs.createWriteStream(logFilePath(), { flags: 'a' }); }
  catch { logStream = null; }
});
