'use strict';

/** Electron desktop proxy bootstrap helpers (pure Node CommonJS, no electron import). */

const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1', '[::1]'];
const DETECT_TIMEOUT_MS = 1500;
const ROUTER_ENTRY_ID = 'dsh-trading-market-router';
const EXPLICIT_ENV_NAMES = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY'];
const SOCKS_SCHEMES = new Set(['socks:', 'socks5:', 'socks5h:']);
const VALID_SCHEMES = new Set(['http:', 'https:', ...SOCKS_SCHEMES]);
const CHROMIUM_SCHEME = { PROXY: 'http', HTTP: 'http', HTTPS: 'https', SOCKS5: 'socks5', SOCKS: 'socks5' };
const GSETTINGS_KEYS = [
  ['httpHost', 'http', 'host'], ['httpPort', 'http', 'port'], ['httpAuth', 'http', 'use-authentication'],
  ['httpUser', 'http', 'authentication-user'], ['httpPass', 'http', 'authentication-password'],
  ['httpsHost', 'https', 'host'], ['httpsPort', 'https', 'port'],
  ['socksHost', 'socks', 'host'], ['socksPort', 'socks', 'port'],
  ['ignoreHosts', '', 'ignore-hosts'],
];

const splitLines = (raw) => String(raw || '').split(/\r?\n/);
const bracketHost = (h) => (h.includes(':') && !h.startsWith('[') ? `[${h}]` : h);
const parseUrlSafe = (raw) => { try { return typeof raw === 'string' && raw.trim() ? new URL(raw.trim()) : null; } catch { return null; } };
const isSocksProxyUrl = (raw) => { const u = parseUrlSafe(raw); return u !== null && SOCKS_SCHEMES.has(u.protocol); };
const validPort = (raw) => { const n = Number(String(raw || '0').trim()); return Number.isInteger(n) && n > 0 ? String(n) : undefined; };

function formatProxyAuthority(host, port, scheme = 'http') {
  const h = String(host || '').trim();
  if (!h) return undefined;
  const p = port === undefined ? '' : String(port).trim();
  return `${scheme}://${bracketHost(h)}${/^\d+$/.test(p) && Number(p) > 0 ? ':' + p : ''}`;
}

function ensureScheme(raw, scheme = 'http') {
  const t = String(raw || '').trim();
  return !t ? undefined : (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(t) ? t : `${scheme}://${t}`);
}

function validateProxyUrl(raw) {
  const t = typeof raw === 'string' ? raw.trim() : '';
  if (!t) return { ok: false, kind: 'empty' };
  const u = parseUrlSafe(t);
  if (!u || !u.hostname) return { ok: false, kind: 'invalid' };
  return VALID_SCHEMES.has(u.protocol) ? { ok: true, value: t } : { ok: false, kind: 'unsupported' };
}

function redactProxyUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const t = raw.trim();
  const u = parseUrlSafe(t);
  if (!u) return t.replace(/\/\/[^/@]+@/, '//***@');
  if (!u.username && !u.password) return t;
  return `${u.protocol}//***@${u.port ? `${u.hostname}:${u.port}` : u.hostname}${u.pathname === '/' ? '' : u.pathname}`;
}

function mergeNoProxy(...lists) {
  const merged = [], seen = new Set();
  for (const list of lists) {
    if (typeof list !== 'string' || !list.trim()) continue;
    for (const raw of list.split(/[,\s;]+/)) {
      const e = raw.trim();
      if (!e) continue;
      if (e === '*') return '*';
      const k = e.toLowerCase();
      if (!seen.has(k)) { seen.add(k); merged.push(e); }
    }
  }
  for (const lb of LOOPBACK_NO_PROXY) if (!seen.has(lb)) { seen.add(lb); merged.push(lb); }
  return merged.join(',');
}

function parseChromiumProxyResult(result) {
  if (typeof result !== 'string' || !result.trim()) return undefined;
  for (const raw of result.split(';')) {
    const m = /^(PROXY|HTTP|HTTPS|SOCKS5|SOCKS)\s+(.+)$/i.exec(raw.trim());
    const scheme = m && CHROMIUM_SCHEME[m[1].toUpperCase()];
    if (scheme && m[2].trim()) return ensureScheme(m[2].trim(), scheme);
  }
  return undefined;
}

function unquoteScalar(raw, yaml) {
  const v = typeof raw === 'string' ? raw.trim() : '';
  if (!v || (yaml && (v === '~' || v === 'null'))) return '';
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) return yaml ? v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\') : v.slice(1, -1);
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) return yaml ? v.slice(1, -1).replace(/''/g, "'") : v.slice(1, -1);
  if (yaml) { const c = v.indexOf(' #'); if (c !== -1) return v.slice(0, c).trim(); }
  return v;
}

function readSavedProxyConfig(profileDir) {
  let content;
  try { content = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'); } catch { return { mode: 'system' }; }
  let entryI = -1, cfgI = -1, proxyI = -1, found = false, inCfg = false, inProxy = false;
  const raw = {};
  for (const line of splitLines(content)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const ind = line.search(/\S/);
    const idm = /^(?:-\s+)?id:\s*(.+)$/.exec(t);
    if (idm) {
      if (unquoteScalar(idm[1], true) === ROUTER_ENTRY_ID) { found = true; entryI = t.startsWith('-') ? ind + 2 : ind; inCfg = inProxy = false; continue; }
      if (found && ind <= entryI) break;
    }
    if (!found) continue;
    if (ind < entryI) break;
    if (t === 'config:' && ind >= entryI) { inCfg = true; cfgI = ind; inProxy = false; continue; }
    if (inCfg && ind <= cfgI) inCfg = inProxy = false;
    if (!inCfg) continue;
    if (t === 'proxy:' && ind > cfgI) { inProxy = true; proxyI = ind; continue; }
    if (inProxy) {
      if (ind <= proxyI) { inProxy = false; continue; }
      const kv = /^(mode|url|noProxy):\s*(.*)$/.exec(t);
      if (kv) raw[kv[1]] = unquoteScalar(kv[2], true);
    }
  }
  const mode = raw.mode === 'custom' || raw.mode === 'direct' || raw.mode === 'system' ? raw.mode : 'system';
  return { mode, ...(raw.url ? { url: raw.url } : {}), ...(raw.noProxy ? { noProxy: raw.noProxy } : {}) };
}

function finalizeProxy(source, httpUrl, httpsUrl, socksUrl, noProxy) {
  const httpProxy = httpUrl ?? (httpsUrl === undefined ? socksUrl : undefined);
  const httpsProxy = httpsUrl ?? httpUrl ?? socksUrl;
  return {
    source: httpProxy !== undefined || httpsProxy !== undefined ? source : 'none',
    ...(httpProxy !== undefined ? { httpProxy } : {}),
    ...(httpsProxy !== undefined ? { httpsProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
  };
}

function parseMacScutilProxy(output) {
  const kv = new Map(), exc = [];
  let inExc = false;
  for (const rawLine of splitLines(output)) {
    const l = rawLine.trim();
    if (inExc) {
      if (l === '}') { inExc = false; continue; }
      const item = /^\d+\s*:\s*(.+)$/.exec(l);
      if (item) exc.push(item[1].trim());
      continue;
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/i.test(l)) { inExc = true; continue; }
    const m = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(l);
    if (m) kv.set(m[1], m[2].trim());
  }
  const httpUrl = kv.get('HTTPEnable') === '1' ? formatProxyAuthority(kv.get('HTTPProxy'), kv.get('HTTPPort'), 'http') : undefined;
  const httpsHost = kv.get('HTTPSProxy') || '';
  const httpsUrl = kv.get('HTTPSEnable') === '1' ? (httpsHost.includes('://') ? httpsHost : formatProxyAuthority(httpsHost, kv.get('HTTPSPort'), 'http')) : undefined;
  const socksUrl = kv.get('SOCKSEnable') === '1' ? formatProxyAuthority(kv.get('SOCKSProxy'), kv.get('SOCKSPort'), 'socks5') : undefined;
  if (kv.get('ExcludeSimpleHostnames') === '1') exc.push('<local>');
  return finalizeProxy('macos-scutil', httpUrl, httpsUrl, socksUrl, exc.join(','));
}

function parseWindowsRegProxy(output) {
  const vals = new Map();
  for (const l of splitLines(output)) {
    const m = /^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.+)$/.exec(l);
    if (m) vals.set(m[1], m[2].trim());
  }
  const en = (vals.get('ProxyEnable') || '').toLowerCase();
  if (en !== '0x1' && en !== '1') return { source: 'none' };
  const server = (vals.get('ProxyServer') || '').trim();
  let httpUrl, httpsUrl, socksUrl;
  if (server.includes('=')) {
    for (const seg of server.split(';')) {
      const eq = seg.indexOf('=');
      if (eq === -1) continue;
      const k = seg.slice(0, eq).trim().toLowerCase(), target = seg.slice(eq + 1).trim();
      if (!target) continue;
      if (k === 'http') httpUrl = ensureScheme(target, 'http');
      else if (k === 'https') httpsUrl = ensureScheme(target, 'http');
      else if (k === 'socks' || k === 'socks5') socksUrl = ensureScheme(target, 'socks5');
    }
  } else if (server) httpUrl = httpsUrl = ensureScheme(server, 'http');
  const noProxy = (vals.get('ProxyOverride') || '').split(';').map((s) => s.trim()).filter(Boolean).join(',');
  return finalizeProxy('windows-registry', httpUrl, httpsUrl, socksUrl, noProxy);
}

function parseGsettingsProxy(values) {
  if (unquoteScalar(values.mode) !== 'manual') return { source: 'none' };
  const httpHost = unquoteScalar(values.httpHost);
  let httpUrl;
  if (httpHost) {
    const user = unquoteScalar(values.httpUser);
    const auth = values.httpAuth && String(values.httpAuth).trim() === 'true' && user
      ? `${encodeURIComponent(user)}:${encodeURIComponent(unquoteScalar(values.httpPass))}@` : '';
    const port = validPort(values.httpPort);
    httpUrl = `http://${auth}${bracketHost(httpHost)}${port ? ':' + port : ''}`;
  }
  const httpsUrl = formatProxyAuthority(unquoteScalar(values.httpsHost), validPort(values.httpsPort), 'http');
  const socksUrl = formatProxyAuthority(unquoteScalar(values.socksHost), validPort(values.socksPort), 'socks5');
  const noProxy = [...String(values.ignoreHosts || '').matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => (m[1] || m[2] || '').trim()).filter(Boolean).join(',');
  return finalizeProxy('linux-gsettings', httpUrl, httpsUrl, socksUrl, noProxy);
}

function parseKdeKioslavercProxy(content) {
  let inProxy = false;
  const entries = new Map();
  for (const rawLine of splitLines(content)) {
    const l = rawLine.trim();
    if (!l || l.startsWith('#') || l.startsWith(';')) continue;
    if (l.startsWith('[')) { inProxy = /^\[Proxy Settings\]$/i.test(l); continue; }
    const eq = inProxy ? l.indexOf('=') : -1;
    if (eq !== -1) entries.set(l.slice(0, eq).trim(), l.slice(eq + 1).trim());
  }
  if (entries.get('ProxyType') !== '1') return { source: 'none' };
  const norm = (val, scheme) => {
    if (!val) return undefined;
    const m = /^(.+?)\s+(\d{1,5})$/.exec(val.trim());
    return ensureScheme(m ? `${m[1]}:${m[2]}` : val.trim(), scheme);
  };
  return finalizeProxy('linux-kde', norm(entries.get('httpProxy'), 'http'), norm(entries.get('httpsProxy'), 'http'), norm(entries.get('socksProxy'), 'socks5'), entries.get('NoProxyFor'));
}

const defaultExec = (f, a) => execFileSync(f, a, { encoding: 'utf8', timeout: DETECT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'ignore'] });
const defaultReadFile = (p) => (fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : undefined);

function detectOsSystemProxySync(options = {}) {
  const platform = options.platform || process.platform;
  const exec = options.execFile || defaultExec;
  const read = options.readFile || defaultReadFile;
  const home = options.homeDir || os.homedir();
  const tryExec = (cmd, args) => { try { return exec(cmd, args); } catch { return undefined; } };
  if (platform === 'darwin') {
    const out = tryExec('scutil', ['--proxy']);
    return out === undefined ? { source: 'none' } : parseMacScutilProxy(out);
  }
  if (platform === 'win32') {
    const out = tryExec('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']);
    return out === undefined ? { source: 'none' } : parseWindowsRegProxy(out);
  }
  if (platform === 'linux') {
    const mode = tryExec('gsettings', ['get', 'org.gnome.system.proxy', 'mode']);
    if (mode !== undefined) {
      const vals = { mode };
      for (const [prop, sub, key] of GSETTINGS_KEYS) vals[prop] = tryExec('gsettings', ['get', sub ? `org.gnome.system.proxy.${sub}` : 'org.gnome.system.proxy', key]);
      const gnome = parseGsettingsProxy(vals);
      if (gnome.source !== 'none') return gnome;
    }
    for (const rel of ['.config/kioslaverc', '.kde/share/config/kioslaverc']) {
      try {
        const content = read(path.join(home, rel));
        if (content !== undefined) { const kde = parseKdeKioslavercProxy(content); if (kde.source !== 'none') return kde; }
      } catch { /* ignore */ }
    }
  }
  return { source: 'none' };
}

function injectEnvForProxy(overlay, httpProxy, httpsProxy, noProxy, markSystem) {
  if (isSocksProxyUrl(httpProxy) || isSocksProxyUrl(httpsProxy)) {
    overlay.all_proxy = overlay.ALL_PROXY = httpsProxy || httpProxy;
  } else {
    if (httpProxy !== undefined) overlay.http_proxy = overlay.HTTP_PROXY = httpProxy;
    if (httpsProxy !== undefined) overlay.https_proxy = overlay.HTTPS_PROXY = httpsProxy;
    overlay.NODE_USE_ENV_PROXY = '1';
  }
  overlay.no_proxy = overlay.NO_PROXY = mergeNoProxy(noProxy);
  if (markSystem) overlay.DSH_TRADING_INJECTED_SYSTEM_PROXY = '1';
}

function buildDesktopProxyEnv(baseEnv, options = {}) {
  const saved = options.savedConfig || { mode: 'system' };
  const mode = saved.mode === 'custom' || saved.mode === 'direct' ? saved.mode : 'system';
  const osProxy = options.osProxy || { source: 'none' };
  const envOverlay = {};
  const hintHttp = osProxy.httpProxy || options.sessionHttp;
  const hintHttps = osProxy.httpsProxy || options.sessionHttps || hintHttp;
  if (hintHttp) envOverlay.DSH_TRADING_DESKTOP_SYSTEM_PROXY_HTTP = hintHttp;
  if (hintHttps) envOverlay.DSH_TRADING_DESKTOP_SYSTEM_PROXY_HTTPS = hintHttps;
  if (osProxy.noProxy) envOverlay.DSH_TRADING_DESKTOP_SYSTEM_PROXY_NO_PROXY = osProxy.noProxy;
  if (mode === 'direct') return { envOverlay, mode, source: 'direct' };
  if (mode === 'custom') {
    const check = validateProxyUrl(saved.url);
    if (!check.ok) return { envOverlay, mode, source: 'none' };
    injectEnvForProxy(envOverlay, check.value, check.value, saved.noProxy, false);
    return { envOverlay, mode, source: 'custom', httpProxy: check.value, httpsProxy: check.value };
  }
  const env = baseEnv || {};
  if (EXPLICIT_ENV_NAMES.some((n) => typeof env[n] === 'string' && env[n].trim() !== '')) {
    return {
      envOverlay, mode: 'system', source: 'env',
      httpProxy: env.http_proxy || env.HTTP_PROXY || env.all_proxy || env.ALL_PROXY,
      httpsProxy: env.https_proxy || env.HTTPS_PROXY || env.all_proxy || env.ALL_PROXY,
    };
  }
  if (hintHttp || hintHttps) {
    const source = osProxy.source && osProxy.source !== 'none' ? osProxy.source : 'electron-session';
    injectEnvForProxy(envOverlay, hintHttp, hintHttps, mergeNoProxy(osProxy.noProxy, saved.noProxy), true);
    return { envOverlay, mode: 'system', source, httpProxy: hintHttp, httpsProxy: hintHttps };
  }
  return { envOverlay, mode: 'system', source: 'none' };
}

module.exports = {
  LOOPBACK_NO_PROXY, parseChromiumProxyResult, readSavedProxyConfig, parseMacScutilProxy,
  parseWindowsRegProxy, parseGsettingsProxy, parseKdeKioslavercProxy, detectOsSystemProxySync,
  buildDesktopProxyEnv, redactProxyUrl,
};
