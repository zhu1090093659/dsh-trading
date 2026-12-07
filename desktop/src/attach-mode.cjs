'use strict';

/** Desktop shell attach-mode decision helpers (pure, fail-closed, no port probing). */

const fs = require('node:fs');
const path = require('node:path');

function isPrivateOrLoopbackHost(hostname) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host.endsWith('.local') || host.endsWith('.lan') || host.endsWith('.internal')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4 !== null) {
    const a = Number(v4[1]), b = Number(v4[2]);
    return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254);
  }
  return /^f[cd][0-9a-f]{2}:|^fe[89ab][0-9a-f]:/.test(host);
}

function resolveHostMode(options) {
  const raw = typeof options.botUrl === 'string' ? options.botUrl.trim() : '';
  if (raw === '') return { mode: 'local', reason: '未配置 bot：保持现状（起本地 host）' };
  let parsed;
  try { parsed = new URL(raw); } catch { return { mode: 'local', reason: 'bot 配置不是合法 URL：回落本地 host（fail-closed）' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { mode: 'local', reason: 'bot 配置协议不受支持（只接受 http/https）：回落本地 host' };
  if (!isPrivateOrLoopbackHost(parsed.hostname)) return { mode: 'local', reason: 'bot 地址不是内网/回环：回落本地 host（本系统只承诺内网可达）' };
  return { mode: 'attach', url: parsed.toString().replace(/\/$/, ''), reason: '已配置内网 bot：附着，不再起本地 host' };
}

function loadBotUrl(options) {
  const env = options.env ?? process.env;
  const fromEnv = typeof env.DSH_TRADING_BOT_URL === 'string' ? env.DSH_TRADING_BOT_URL.trim() : '';
  if (fromEnv !== '') return fromEnv;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(options.home, 'attach.json'), 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) && typeof parsed.botUrl === 'string' ? parsed.botUrl.trim() : undefined;
  } catch { return undefined; }
}

function planStartup(options) {
  const decision = resolveHostMode({ botUrl: loadBotUrl({ home: options.home, env: options.env ?? process.env }) });
  if (decision.mode === 'local') return { mode: 'local', reason: decision.reason };
  const authorization = options.credential?.authorization(decision.url);
  if (authorization === undefined) return { mode: 'attach', url: decision.url, needsPairing: true, reason: '附着目标已配置，但本机还没有该地址的设备凭据：需要先配对' };
  return { mode: 'attach', url: decision.url, needsPairing: false, reason: '已配置内网 bot 且有凭据：附着' };
}

function attachRequestHeaders(input) {
  if (input.authorization === undefined) return undefined;
  try {
    return new URL(input.requestUrl).origin === new URL(input.botUrl).origin ? { authorization: input.authorization } : undefined;
  } catch { return undefined; }
}

module.exports = { resolveHostMode, isPrivateOrLoopbackHost, loadBotUrl, planStartup, attachRequestHeaders };
