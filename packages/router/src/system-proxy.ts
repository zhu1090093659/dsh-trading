import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export type ProxyMode = 'system' | 'custom' | 'direct'
export interface ProxyConfig { mode?: ProxyMode | undefined; url?: string | undefined; noProxy?: string | undefined }
export type ProxySource = 'env' | 'macos-scutil' | 'windows-registry' | 'linux-gsettings' | 'linux-kde' | 'desktop-system' | 'custom' | 'direct' | 'none'
export interface DetectedSystemProxy { source: ProxySource; httpProxy?: string; httpsProxy?: string; noProxy?: string; pacUrl?: string }
export interface ResolvedProxyPolicy { mode: ProxyMode; source: ProxySource; httpProxy?: string; httpsProxy?: string; noProxy: string; diagnostics: string[] }
export interface LaunchProxyEnvSnapshot { userEnv: Record<string, string | undefined>; desktopSystemHint?: DetectedSystemProxy }
export type ProxyUrlValidation = { ok: true; value: string } | { ok: false; kind: 'empty' | 'socks4' | 'unsupported' | 'invalid'; message: string }
export interface GsettingsProxyValues {
  mode?: string | undefined; httpHost?: string | undefined; httpPort?: string | undefined; httpAuth?: string | undefined
  httpUser?: string | undefined; httpPass?: string | undefined; httpsHost?: string | undefined; httpsPort?: string | undefined
  socksHost?: string | undefined; socksPort?: string | undefined; ignoreHosts?: string | undefined; autoconfigUrl?: string | undefined
}
export interface DetectSystemProxyOptions {
  platform?: NodeJS.Platform | undefined
  execFile?: ((file: string, args: readonly string[]) => string) | undefined
  readFile?: ((filePath: string) => string | undefined) | undefined
  homeDir?: string | undefined
  desktopHint?: DetectedSystemProxy | undefined
}

export const LOOPBACK_NO_PROXY = ['localhost', '127.0.0.1', '::1', '[::1]'] as const
export const PROXY_ENV_NAMES = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY', 'no_proxy', 'NO_PROXY'] as const

const SUPPORTED_PROTOCOLS = new Set(['http:', 'https:', 'socks:', 'socks5:', 'socks5h:'])
const SOCKS4_PROTOCOLS = new Set(['socks4:', 'socks4a:'])
const SOCKS_PROTOCOLS = new Set(['socks:', 'socks5:', 'socks5h:'])
const LOOPBACK_IPV4 = /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/
const ENV_INJECTED = 'DSH_TRADING_INJECTED_SYSTEM_PROXY'
const ENV_DESKTOP = ['DSH_TRADING_DESKTOP_SYSTEM_PROXY_HTTP', 'DSH_TRADING_DESKTOP_SYSTEM_PROXY_HTTPS', 'DSH_TRADING_DESKTOP_SYSTEM_PROXY_NO_PROXY'] as const

const nonEmpty = (raw: string | undefined): string | undefined => { const t = raw?.trim(); return t ? t : undefined }
const bracketHost = (host: string): string => (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)
const stripHost = (h: string): string => h.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()

export function normalizeProxyMode(value: unknown): ProxyMode {
  return value === 'system' || value === 'custom' || value === 'direct' ? value : 'system'
}

export function validateProxyUrl(raw: string): ProxyUrlValidation {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, kind: 'empty', message: 'proxy URL is empty' }
  let parsed: URL
  try { parsed = new URL(trimmed) } catch { return { ok: false, kind: 'invalid', message: 'proxy URL is not a valid URL' } }
  if (!parsed.hostname) return { ok: false, kind: 'invalid', message: 'proxy URL is missing a hostname' }
  const hint = `unsupported proxy scheme ${parsed.protocol}// (use http://, https://, socks5://, or socks5h://)`
  if (SOCKS4_PROTOCOLS.has(parsed.protocol)) return { ok: false, kind: 'socks4', message: hint }
  if (!SUPPORTED_PROTOCOLS.has(parsed.protocol)) return { ok: false, kind: 'unsupported', message: hint }
  return { ok: true, value: trimmed }
}

export function isSocksProxyUrl(raw: string | undefined): boolean {
  const trimmed = nonEmpty(raw)
  if (!trimmed) return false
  try { return SOCKS_PROTOCOLS.has(new URL(trimmed).protocol) } catch { return false }
}

export function normalizeProxyUrlForUndici(raw: string): string {
  const trimmed = raw.trim()
  return /^socks5h:\/\//i.test(trimmed) ? 'socks5://' + trimmed.slice(10) : trimmed
}

export function redactProxyUrl(raw: string | undefined): string | undefined {
  const trimmed = nonEmpty(raw)
  if (!trimmed) return undefined
  try {
    const p = new URL(trimmed)
    if (!p.username && !p.password) return trimmed
    return `${p.protocol}//***@${p.port ? `${p.hostname}:${p.port}` : p.hostname}${p.pathname === '/' ? '' : p.pathname}`
  } catch {
    return trimmed.replace(/\/\/[^/@]+@/, '//***@')
  }
}

function formatProxyAuthority(host: string, port: string | undefined, scheme = 'http', auth = ''): string | undefined {
  const cleanHost = host.trim()
  if (!cleanHost) return undefined
  const p = port?.trim()
  const portPart = p && /^\d+$/.test(p) && Number(p) > 0 ? `:${p}` : ''
  return `${scheme}://${auth}${bracketHost(cleanHost)}${portPart}`
}

function ensureScheme(raw: string, scheme = 'http'): string | undefined {
  const t = raw.trim()
  if (!t) return undefined
  return /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(t) ? t : `${scheme}://${t}`
}

function buildDetectedProxy(
  source: ProxySource,
  httpUrl: string | undefined,
  httpsUrl: string | undefined,
  socksUrl: string | undefined,
  noProxy?: string,
  pacUrl?: string,
): DetectedSystemProxy {
  const httpProxy = httpUrl ?? (httpsUrl === undefined ? socksUrl : undefined)
  const httpsProxy = httpsUrl ?? httpUrl ?? socksUrl
  return {
    source: httpProxy !== undefined || httpsProxy !== undefined ? source : 'none',
    ...(httpProxy !== undefined ? { httpProxy } : {}),
    ...(httpsProxy !== undefined ? { httpsProxy } : {}),
    ...(noProxy ? { noProxy } : {}),
    ...(pacUrl ? { pacUrl } : {}),
  }
}

function parseIpv4Int(host: string): number | undefined {
  const parts = host.split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const octet = Number(part)
    if (octet < 0 || octet > 255) return undefined
    value = ((value << 8) | octet) >>> 0
  }
  return value
}

export function isLoopbackHost(hostname: string): boolean {
  const host = stripHost(hostname)
  if (host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::' || host === '0.0.0.0') return true
  const mappedHigh = /^::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}$/.exec(host)?.[1]
  if (mappedHigh !== undefined) return Number.parseInt(mappedHigh, 16) >>> 8 === 127
  return LOOPBACK_IPV4.test(host.startsWith('::ffff:') ? host.slice(7) : host)
}

export function mergeNoProxy(...lists: Array<string | undefined>): string {
  const merged: string[] = []
  const seen = new Set<string>()
  const push = (entry: string): void => {
    const key = entry.toLowerCase()
    if (!seen.has(key)) { seen.add(key); merged.push(entry) }
  }
  for (const list of lists) {
    if (!list?.trim()) continue
    for (const raw of list.split(/[,\s;]+/)) {
      const entry = raw.trim()
      if (!entry) continue
      if (entry === '*') return '*'
      push(entry)
    }
  }
  for (const loopback of LOOPBACK_NO_PROXY) push(loopback)
  return merged.join(',')
}

function splitHostPort(entry: string): { host: string; port?: string } {
  if (entry.startsWith('[')) {
    const close = entry.indexOf(']')
    if (close !== -1) {
      const rest = entry.slice(close + 1)
      return rest.startsWith(':') ? { host: entry.slice(1, close), port: rest.slice(1) } : { host: entry.slice(1, close) }
    }
  }
  const colon = entry.indexOf(':')
  return colon !== -1 && entry.indexOf(':', colon + 1) === -1 ? { host: entry.slice(0, colon), port: entry.slice(colon + 1) } : { host: entry }
}

function matchesIpv4Cidr(hostInt: number, entry: string): boolean {
  const slash = entry.indexOf('/')
  if (slash === -1) return false
  const prefixText = entry.slice(slash + 1)
  if (!/^\d{1,2}$/.test(prefixText)) return false
  const prefix = Number(prefixText)
  if (prefix < 0 || prefix > 32) return false
  const netInt = parseIpv4Int(entry.slice(0, slash))
  if (netInt === undefined) return false
  return prefix === 0 || ((hostInt & ((0xffffffff << (32 - prefix)) >>> 0)) === (netInt & ((0xffffffff << (32 - prefix)) >>> 0)))
}

function matchesIpv4Wildcard(host: string, pattern: string): boolean {
  if (!pattern.includes('*')) return false
  const h = host.split('.')
  const p = pattern.split('.')
  if (h.length !== 4 || p.length < 2 || p.length > 4) return false
  for (let i = 0; i < p.length; i++) {
    if (p[i] === '*') { if (i === p.length - 1) return true; continue }
    if (p[i] !== h[i]) return false
  }
  return p.length === 4
}

export function bypassesProxy(noProxy: string, url: URL): boolean {
  if (isLoopbackHost(url.hostname)) return true
  const host = stripHost(url.hostname)
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  const hostIpv4 = parseIpv4Int(host)
  const isIpv6 = host.includes(':')
  for (const raw of noProxy.split(/[,\s;]+/)) {
    const entry = raw.trim().toLowerCase()
    if (!entry) continue
    if (entry === '*') return true
    if (entry === '<local>') { if (!isIpv6 && hostIpv4 === undefined && !host.includes('.')) return true; continue }
    if (hostIpv4 !== undefined && matchesIpv4Cidr(hostIpv4, entry)) return true
    const split = splitHostPort(entry)
    if (split.port !== undefined && split.port !== port) continue
    if (hostIpv4 !== undefined && matchesIpv4Wildcard(host, split.host)) return true
    const candidate = split.host.replace(/^\*?\./, '').replace(/\.$/, '')
    if (candidate && (host === candidate || host.endsWith(`.${candidate}`))) return true
  }
  return false
}

export function proxyForUrl(policy: ResolvedProxyPolicy, url: URL): string | undefined {
  const proxy = url.protocol === 'https:' ? (policy.httpsProxy ?? policy.httpProxy) : url.protocol === 'http:' ? policy.httpProxy : undefined
  return proxy !== undefined && !bypassesProxy(policy.noProxy, url) ? proxy : undefined
}

export function parseMacScutilProxy(output: string): DetectedSystemProxy {
  const scalars = new Map<string, string>()
  const exceptions: string[] = []
  let inExceptions = false
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (inExceptions) {
      if (line === '}') { inExceptions = false; continue }
      const item = /^\d+\s*:\s*(.+)$/.exec(line)?.[1]?.trim()
      if (item) exceptions.push(item)
      continue
    }
    if (/^ExceptionsList\s*:\s*<array>\s*\{$/i.test(line)) { inExceptions = true; continue }
    const kv = /^([A-Za-z0-9_]+)\s*:\s*(.+)$/.exec(line)
    if (kv?.[1] && kv[2]) scalars.set(kv[1], kv[2].trim())
  }
  const flag = (k: string) => scalars.get(k) === '1'
  const httpUrl = flag('HTTPEnable') ? formatProxyAuthority(scalars.get('HTTPProxy') ?? '', scalars.get('HTTPPort'), 'http') : undefined
  const httpsRaw = scalars.get('HTTPSProxy') ?? ''
  const httpsUrl = flag('HTTPSEnable') ? (httpsRaw.includes('://') ? httpsRaw : formatProxyAuthority(httpsRaw, scalars.get('HTTPSPort'), 'http')) : undefined
  const socksUrl = flag('SOCKSEnable') ? formatProxyAuthority(scalars.get('SOCKSProxy') ?? '', scalars.get('SOCKSPort'), 'socks5') : undefined
  if (flag('ExcludeSimpleHostnames') && !exceptions.some((i) => i.toLowerCase() === '<local>')) exceptions.push('<local>')
  return buildDetectedProxy('macos-scutil', httpUrl, httpsUrl, socksUrl, exceptions.join(',') || undefined, flag('ProxyAutoConfigEnable') ? nonEmpty(scalars.get('ProxyAutoConfigURLString')) : undefined)
}

export function parseWindowsRegProxy(output: string): DetectedSystemProxy {
  const values = new Map<string, string>()
  for (const rawLine of output.split(/\r?\n/)) {
    const m = /^\s*([A-Za-z0-9_]+)\s+REG_[A-Z0-9_]+\s+(.+)$/.exec(rawLine)
    if (m?.[1] && m[2]) values.set(m[1], m[2].trim())
  }
  const enableRaw = values.get('ProxyEnable')?.toLowerCase()
  const pacUrl = nonEmpty(values.get('AutoConfigURL'))
  if (enableRaw !== '0x1' && enableRaw !== '1') return pacUrl ? { source: 'none', pacUrl } : { source: 'none' }
  const serverRaw = nonEmpty(values.get('ProxyServer')) ?? ''
  let httpUrl: string | undefined
  let httpsUrl: string | undefined
  let socksUrl: string | undefined
  if (serverRaw.includes('=')) {
    for (const seg of serverRaw.split(';')) {
      const eq = seg.indexOf('=')
      if (eq === -1) continue
      const key = seg.slice(0, eq).trim().toLowerCase()
      const target = seg.slice(eq + 1).trim()
      if (!target) continue
      if (key === 'http') httpUrl = ensureScheme(target, 'http')
      else if (key === 'https') httpsUrl = ensureScheme(target, 'http')
      else if (key === 'socks' || key === 'socks5') socksUrl = ensureScheme(target, 'socks5')
    }
  } else if (serverRaw) {
    httpUrl = httpsUrl = ensureScheme(serverRaw, 'http')
  }
  const noProxy = nonEmpty(values.get('ProxyOverride'))?.split(';').map((s) => s.trim()).filter(Boolean).join(',') || undefined
  return buildDetectedProxy('windows-registry', httpUrl, httpsUrl, socksUrl, noProxy, pacUrl)
}

const unquoteGsetting = (raw: string | undefined): string => {
  const t = raw?.trim() ?? ''
  return (t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')) ? t.slice(1, -1) : t
}

export function parseGsettingsProxy(values: GsettingsProxyValues): DetectedSystemProxy {
  const mode = unquoteGsetting(values.mode)
  const pacUrl = nonEmpty(unquoteGsetting(values.autoconfigUrl))
  if (mode === 'auto') return pacUrl ? { source: 'none', pacUrl } : { source: 'none' }
  if (mode !== 'manual') return { source: 'none' }
  const user = unquoteGsetting(values.httpUser)
  const auth = values.httpAuth?.trim() === 'true' && user ? `${encodeURIComponent(user)}:${encodeURIComponent(unquoteGsetting(values.httpPass))}@` : ''
  const httpUrl = formatProxyAuthority(unquoteGsetting(values.httpHost), values.httpPort, 'http', auth)
  const httpsUrl = formatProxyAuthority(unquoteGsetting(values.httpsHost), values.httpsPort, 'http')
  const socksUrl = formatProxyAuthority(unquoteGsetting(values.socksHost), values.socksPort, 'socks5')
  const noProxy = values.ignoreHosts ? [...values.ignoreHosts.matchAll(/'([^']+)'|"([^"]+)"/g)].map((m) => (m[1] ?? m[2] ?? '').trim()).filter(Boolean).join(',') || undefined : undefined
  return buildDetectedProxy('linux-gsettings', httpUrl, httpsUrl, socksUrl, noProxy)
}

function normalizeKdeEntry(raw: string | undefined, scheme: string): string | undefined {
  const trimmed = nonEmpty(raw)
  if (!trimmed) return undefined
  const m = /^(.+?)\s+(\d{1,5})$/.exec(trimmed)
  return ensureScheme(m ? `${m[1]}:${m[2]}` : trimmed, scheme)
}

export function parseKdeKioslavercProxy(content: string): DetectedSystemProxy {
  let inSection = false
  const entries = new Map<string, string>()
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[')) { inSection = /^\[Proxy Settings\]$/i.test(line); continue }
    const eq = inSection ? line.indexOf('=') : -1
    if (eq !== -1) entries.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim())
  }
  const type = entries.get('ProxyType')
  if (type === '2') { const pac = nonEmpty(entries.get('Proxy Config Script')); return pac ? { source: 'none', pacUrl: pac } : { source: 'none' } }
  if (type !== '1') return { source: 'none' }
  return buildDetectedProxy(
    'linux-kde',
    normalizeKdeEntry(entries.get('httpProxy'), 'http'),
    normalizeKdeEntry(entries.get('httpsProxy'), 'http'),
    normalizeKdeEntry(entries.get('socksProxy'), 'socks5'),
    nonEmpty(entries.get('NoProxyFor')),
  )
}

export function captureLaunchProxyEnv(env: Record<string, string | undefined> = process.env): LaunchProxyEnvSnapshot {
  const userEnv: Record<string, string | undefined> = {}
  const names = env[ENV_INJECTED] === '1' ? (['no_proxy', 'NO_PROXY'] as const) : PROXY_ENV_NAMES
  for (const name of names) {
    const val = nonEmpty(env[name])
    if (val) userEnv[name] = val
  }
  const [hintHttp, hintHttps, hintNoProxy] = ENV_DESKTOP.map((k) => nonEmpty(env[k]))
  const desktopSystemHint: DetectedSystemProxy | undefined = hintHttp || hintHttps
    ? { source: 'desktop-system', ...(hintHttp ? { httpProxy: hintHttp } : {}), ...(hintHttps ? { httpsProxy: hintHttps } : {}), ...(hintNoProxy ? { noProxy: hintNoProxy } : {}) }
    : undefined
  return { userEnv, ...(desktopSystemHint ? { desktopSystemHint } : {}) }
}

const GSETTINGS_KEYS: ReadonlyArray<[keyof GsettingsProxyValues, string, string]> = [
  ['httpHost', 'org.gnome.system.proxy.http', 'host'], ['httpPort', 'org.gnome.system.proxy.http', 'port'],
  ['httpAuth', 'org.gnome.system.proxy.http', 'use-authentication'], ['httpUser', 'org.gnome.system.proxy.http', 'authentication-user'],
  ['httpPass', 'org.gnome.system.proxy.http', 'authentication-password'], ['httpsHost', 'org.gnome.system.proxy.https', 'host'],
  ['httpsPort', 'org.gnome.system.proxy.https', 'port'], ['socksHost', 'org.gnome.system.proxy.socks', 'host'],
  ['socksPort', 'org.gnome.system.proxy.socks', 'port'], ['ignoreHosts', 'org.gnome.system.proxy', 'ignore-hosts'],
  ['autoconfigUrl', 'org.gnome.system.proxy', 'autoconfig-url'],
]

export function detectSystemProxy(options: DetectSystemProxyOptions = {}): DetectedSystemProxy {
  const platform = options.platform ?? process.platform
  const exec = options.execFile ?? ((file, args) => execFileSync(file, [...args], { encoding: 'utf8', timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }))
  const read = options.readFile ?? ((p) => (existsSync(p) ? readFileSync(p, 'utf8') : undefined))
  const home = options.homeDir ?? homedir()
  const safeExec = (file: string, args: readonly string[]): string | undefined => { try { return exec(file, args) } catch { return undefined } }

  let detected: DetectedSystemProxy = { source: 'none' }
  if (platform === 'darwin') {
    const out = safeExec('scutil', ['--proxy'])
    if (out !== undefined) detected = parseMacScutilProxy(out)
  } else if (platform === 'win32') {
    const out = safeExec('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'])
    if (out !== undefined) detected = parseWindowsRegProxy(out)
  } else if (platform === 'linux') {
    const mode = safeExec('gsettings', ['get', 'org.gnome.system.proxy', 'mode'])
    if (mode !== undefined) {
      const vals: GsettingsProxyValues = { mode }
      for (const [prop, schema, key] of GSETTINGS_KEYS) vals[prop] = safeExec('gsettings', ['get', schema, key])
      detected = parseGsettingsProxy(vals)
    }
    if (detected.source === 'none' && detected.pacUrl === undefined) {
      for (const rel of ['.config/kioslaverc', '.kde/share/config/kioslaverc']) {
        try {
          const content = read(join(home, rel))
          if (content === undefined) continue
          const kde = parseKdeKioslavercProxy(content)
          if (kde.source !== 'none' || kde.pacUrl !== undefined) { detected = kde; break }
        } catch { /* ignore unreadable KDE config */ }
      }
    }
  }
  if (detected.source !== 'none') return detected
  if (options.desktopHint && options.desktopHint.source !== 'none') {
    return {
      ...options.desktopHint,
      ...(detected.noProxy && !options.desktopHint.noProxy ? { noProxy: detected.noProxy } : {}),
      ...(detected.pacUrl && !options.desktopHint.pacUrl ? { pacUrl: detected.pacUrl } : {}),
    }
  }
  return detected
}

function readEnvPair(env: Record<string, string | undefined>, lower: string): { name: string; value: string } | undefined {
  for (const name of [lower, lower.toUpperCase()]) {
    const value = nonEmpty(env[name])
    if (value) return { name, value }
  }
  return undefined
}

function acceptEnvProxy(candidate: { name: string; value: string } | undefined, diagnostics: string[]): { kind: 'absent' | 'rejected' } | { kind: 'accepted'; value: string } {
  if (!candidate) return { kind: 'absent' }
  const check = validateProxyUrl(candidate.value)
  if (!check.ok) { diagnostics.push(`${candidate.name}: ${check.message}`); return { kind: 'rejected' } }
  return { kind: 'accepted', value: check.value }
}

export function resolveEffectiveProxyPolicy(
  config: ProxyConfig,
  launchSnapshot: LaunchProxyEnvSnapshot,
  detectedSystem: DetectedSystemProxy,
): ResolvedProxyPolicy {
  const mode = normalizeProxyMode(config.mode)
  const diagnostics: string[] = []
  const userNoProxy = nonEmpty(config.noProxy)

  if (mode === 'direct') return { mode: 'direct', source: 'direct', noProxy: mergeNoProxy(userNoProxy), diagnostics }

  if (mode === 'custom') {
    const check = validateProxyUrl(config.url ?? '')
    if (!check.ok) {
      diagnostics.push(check.kind === 'empty'
        ? 'custom proxy mode selected without a proxy URL; connecting directly'
        : `custom proxy URL rejected (${check.message}); connecting directly`)
      return { mode: 'custom', source: 'none', noProxy: mergeNoProxy(userNoProxy), diagnostics }
    }
    return { mode: 'custom', source: 'custom', httpProxy: check.value, httpsProxy: check.value, noProxy: mergeNoProxy(userNoProxy), diagnostics }
  }

  const all = acceptEnvProxy(readEnvPair(launchSnapshot.userEnv, 'all_proxy'), diagnostics)
  const allVal = all.kind === 'accepted' ? all.value : undefined
  const httpSlot = acceptEnvProxy(readEnvPair(launchSnapshot.userEnv, 'http_proxy'), diagnostics)
  const httpsSlot = acceptEnvProxy(readEnvPair(launchSnapshot.userEnv, 'https_proxy'), diagnostics)
  const envHttp = httpSlot.kind === 'accepted' ? httpSlot.value : httpSlot.kind === 'rejected' ? undefined : allVal
  const envHttps = httpsSlot.kind === 'accepted' ? httpsSlot.value : httpsSlot.kind === 'rejected' ? undefined : (allVal ?? envHttp)
  if (envHttp !== undefined || envHttps !== undefined) {
    return {
      mode: 'system', source: 'env',
      ...(envHttp !== undefined ? { httpProxy: envHttp } : {}),
      ...(envHttps !== undefined ? { httpsProxy: envHttps } : {}),
      noProxy: mergeNoProxy(readEnvPair(launchSnapshot.userEnv, 'no_proxy')?.value, userNoProxy),
      diagnostics,
    }
  }

  if (detectedSystem.source !== 'none') {
    const checkSlot = (raw: string | undefined, label: string): string | undefined => {
      if (raw === undefined) return undefined
      const c = validateProxyUrl(raw)
      if (!c.ok) { diagnostics.push(`system ${label} proxy rejected: ${c.message}`); return undefined }
      return c.value
    }
    const httpProxy = checkSlot(detectedSystem.httpProxy, 'http')
    const httpsProxy = checkSlot(detectedSystem.httpsProxy, 'https')
    if (httpProxy !== undefined || httpsProxy !== undefined) {
      return {
        mode: 'system', source: detectedSystem.source,
        ...(httpProxy !== undefined ? { httpProxy } : {}),
        ...(httpsProxy !== undefined ? { httpsProxy } : {}),
        noProxy: mergeNoProxy(detectedSystem.noProxy, launchSnapshot.userEnv.NO_PROXY, launchSnapshot.userEnv.no_proxy, userNoProxy),
        diagnostics,
      }
    }
  }

  if (detectedSystem.pacUrl !== undefined) {
    diagnostics.push(`system proxy uses PAC (${detectedSystem.pacUrl}); configure HTTP/SOCKS5 proxy URL if auto-config is not resolved`)
  }
  return { mode: 'system', source: 'none', noProxy: mergeNoProxy(launchSnapshot.userEnv.NO_PROXY, launchSnapshot.userEnv.no_proxy, userNoProxy), diagnostics }
}
