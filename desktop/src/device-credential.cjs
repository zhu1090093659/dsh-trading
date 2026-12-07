'use strict';

/** Desktop shell device credential store (0600, bound to normalized botUrl). */

const { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const CREDENTIAL_FILE = 'attach-device.json';
const normalizeBaseUrl = (url) => String(url).trim().replace(/\/+$/, '');

function createDeviceCredential(options) {
  const file = join(options.home, CREDENTIAL_FILE);
  const doFetch = options.fetchImpl ?? globalThis.fetch;
  const load = () => {
    if (!existsSync(file)) return undefined;
    try {
      const p = JSON.parse(readFileSync(file, 'utf8'));
      return p && typeof p === 'object' && typeof p.botUrl === 'string' && typeof p.deviceId === 'string' && typeof p.secret === 'string' ? p : undefined;
    } catch { return undefined; }
  };
  return {
    load,
    async pair(input) {
      const baseUrl = normalizeBaseUrl(input.baseUrl);
      let res;
      try {
        res = await doFetch(baseUrl + '/pair/redeem', {
          method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: input.code, name: input.name ?? 'dsh-trading desktop' }),
        });
      } catch (err) {
        return { ok: false, code: 'PAIR_UNREACHABLE', message: '无法连接 bot：' + (err instanceof Error ? err.message : String(err)) };
      }
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false, code: typeof payload.code === 'string' ? payload.code : 'PAIR_FAILED',
          message: res.status === 429 ? '尝试过于频繁，请稍后再试' : '配对失败：' + String(payload.code ?? res.status),
        };
      }
      if (typeof payload.deviceId !== 'string' || typeof payload.secret !== 'string') {
        return { ok: false, code: 'PAIR_BAD_RESPONSE', message: 'bot 返回的配对响应缺少设备凭据' };
      }
      mkdirSync(options.home, { recursive: true });
      writeFileSync(file, JSON.stringify({ botUrl: baseUrl, deviceId: payload.deviceId, secret: payload.secret }), { mode: 0o600 });
      chmodSync(file, 0o600);
      return { ok: true, deviceId: payload.deviceId };
    },
    authorization(baseUrl) {
      const stored = load();
      return stored && stored.botUrl === normalizeBaseUrl(baseUrl) ? `Bearer ${stored.deviceId}.${stored.secret}` : undefined;
    },
    forget() { rmSync(file, { force: true }); },
  };
}

module.exports = { createDeviceCredential, normalizeBaseUrl, CREDENTIAL_FILE };
