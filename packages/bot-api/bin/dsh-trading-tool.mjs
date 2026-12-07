#!/usr/bin/env node
/**
 * 通用外部 Agent 工具 CLI 与 stdio MCP 桥（连接本机或远程 `dsh-trading` 工具网关）。
 */
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

const DESCRIPTOR_FILE = 'tool-gateway.json'
const TRADING_HOME_DIR_NAME = '.dsh-trading'
const TRADING_HOME_GUARD_MARKER = '-trading'
const DEFAULT_CLIENT_CONFIG_REL = join('.config', 'dsh-trading-tool', 'config.json')
const DEFAULT_HTTP_TIMEOUT_MS = 60_000
const CLIENT_TIMEOUT_MARGIN_MS = 5_000
const MCP_SUPPORTED_VERSIONS = ['2025-03-26', '2024-11-05']
const LOOPBACK_NO_PROXY_ENTRIES = ['localhost', '127.0.0.1', '::1', '[::1]']
const PROXY_URL_ENV_NAMES = ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']

export function ensureLoopbackNoProxy(env = process.env) {
  if (!PROXY_URL_ENV_NAMES.some(n => typeof env[n] === 'string' && env[n].trim() !== '')) return
  const entries = (env.no_proxy ?? env.NO_PROXY ?? '').split(/[,\s;]+/).map(e => e.trim()).filter(Boolean)
  if (entries.includes('*')) return
  const seen = new Set(entries.map(e => e.toLowerCase()))
  for (const lb of LOOPBACK_NO_PROXY_ENTRIES) if (!seen.has(lb)) { seen.add(lb); entries.push(lb) }
  env.no_proxy = env.NO_PROXY = entries.join(',')
}

export const SETUP_TARGETS = ['mcp-stdio', 'mcp-http', 'claude-code', 'codex', 'curl', 'server-config', 'client-config', 'agent-prompt']

export const USAGE_TEXT = `用法: dsh-trading-tool <subcommand> [options]

子命令:
  status                                       检查目标工具网关健康状态与开放协议
  index [--query <kw>] [--family <fam>]        列出可用工具索引与族路由
  schema <toolName> | --family <fam> | --all   读取单个工具、整族或全部参数 schema
  call <toolName> [jsonArgs] [options]         调用工具（实盘动作无 dryRun=true 会被 403 拒绝）
  openapi                                      输出网关 OpenAPI 3.1.0 规范文档
  mcp [--mode index|flat] [--family <f1,f2>]   以 stdio JSON-RPC 2.0 MCP Server 桥接任意 Agent/IDE
  setup <target> [options]                     生成开箱即用配置（${SETUP_TARGETS.join(' | ')}）

call 选项:
  --args <json>        JSON 参数对象
  --args-file <path>   从文件读取 JSON 参数对象
  --stdin              从标准输入读取 JSON 参数对象
  --out <file>         把结果写入文件并只向 stdout 打印紧凑回执
  --raw                输出完整网关响应信封（含 content/callId）

setup 选项:
  --mode index|flat    生成 MCP 配置时使用的工具投影模式（默认 index）
  --family <f1,f2>     生成 flat MCP 配置时限定工具族（可选）
  --command <bin>      覆盖 stdio 命令名（默认 dsh-trading-tool）
  --include-token      在输出片段中填入实时 Bearer token（默认脱敏占位）

通用连接与配置选项:
  --url <url>          显式指定网关 HTTP URL（本机或远程，免读 descriptor）
  --token <secret>     显式指定 Bearer token
  --token-file <path>  从文件读取 Bearer token
  --descriptor <path>  显式指定 tool-gateway.json 路径
  --profile <name>     选用客户端配置文件中的命名档案
  --config <path>      客户端配置文件路径（默认 ~/.config/dsh-trading-tool/config.json）
  --dsh-home <dir>     本机 trading home（默认 ~/.dsh-trading）
  --preset <id>        目标预设作用域（默认随网关配置，通常 master）
  --timeout <ms>       请求超时（毫秒，正整数）
  -h, --help           显示本帮助`

const expandHome = (p, homeDir) => p === '~' ? homeDir : (p.startsWith('~/') || p.startsWith('~\\') ? resolve(homeDir, p.slice(2)) : p)
const isPlainRecord = (v) => typeof v === 'object' && v !== null && !Array.isArray(v)
const nonEmpty = (v) => typeof v === 'string' && v.trim() ? v.trim() : undefined
const errMsg = (e) => e instanceof Error ? e.message : String(e)
const normalizeUrl = (raw) => raw.trim().replace(/\/+$/, '')

export function resolveTradingHome(explicitHome, env = process.env, homeDir = homedir(), warn = (m) => { process.stderr.write(m + '\n') }) {
  const fallback = resolve(homeDir, TRADING_HOME_DIR_NAME)
  if (explicitHome !== undefined && explicitHome.trim() !== '') {
    const resolved = resolve(expandHome(explicitHome.trim(), homeDir))
    if (resolved === resolve(homeDir, '.dsh')) throw new Error(`拒绝使用宿主 home (${resolved})，请指定 trading home（如 ${fallback}）`)
    return resolved
  }
  const fromEnv = env.DSH_HOME
  if (fromEnv === undefined || fromEnv.trim() === '') return fallback
  if (!fromEnv.includes(TRADING_HOME_GUARD_MARKER)) {
    warn(`dsh-trading-tool: 忽略继承的 DSH_HOME=${fromEnv}（不是 trading home），改用 ${fallback}`)
    return fallback
  }
  return resolve(expandHome(fromEnv.trim(), homeDir))
}

function readTokenFromFile(filePath, homeDir) {
  const resolvedPath = resolve(expandHome(filePath.trim(), homeDir))
  let content
  try { content = readFileSync(resolvedPath, 'utf8').trim() }
  catch (e) { throw new Error(`读取 token 文件失败 (${resolvedPath}): ${errMsg(e)}`) }
  if (!content) throw new Error(`token 文件为空: ${resolvedPath}`)
  return content
}

function readDescriptorFile(descriptorPath) {
  if (!existsSync(descriptorPath)) {
    return { error: `找不到工具网关描述文件: ${descriptorPath}。请确认 dsh-trading 实例正在运行，或通过 --url/--token 或 --profile 连接远程网关。`, descriptorPath }
  }
  try {
    const parsed = JSON.parse(readFileSync(descriptorPath, 'utf8'))
    if (!parsed || typeof parsed.url !== 'string' || typeof parsed.token !== 'string') return { error: `工具网关描述文件格式无效: ${descriptorPath}`, descriptorPath }
    return { descriptor: parsed, descriptorPath }
  } catch (e) { return { error: `读取工具网关描述文件失败 (${descriptorPath}): ${errMsg(e)}`, descriptorPath } }
}

export function resolveClientConfig(explicitConfigPath, env = process.env, homeDir = homedir()) {
  const rawPath = nonEmpty(explicitConfigPath) || nonEmpty(env.DSH_TRADING_TOOL_CONFIG)
  const configPath = rawPath ? resolve(expandHome(rawPath, homeDir)) : resolve(homeDir, DEFAULT_CLIENT_CONFIG_REL)
  if (!existsSync(configPath)) {
    if (rawPath) throw new Error(`找不到客户端配置文件: ${configPath}`)
    return { configPath, defaultProfile: undefined, profiles: {} }
  }
  let parsed
  try { parsed = JSON.parse(readFileSync(configPath, 'utf8')) }
  catch (e) { throw new Error(`解析客户端配置文件失败 (${configPath}): ${errMsg(e)}`) }
  if (!isPlainRecord(parsed)) throw new Error(`客户端配置文件必须是 JSON 对象: ${configPath}`)
  return { configPath, defaultProfile: nonEmpty(parsed.defaultProfile), profiles: isPlainRecord(parsed.profiles) ? parsed.profiles : {} }
}

export function resolveGatewayTarget(options = {}, env = process.env, homeDir = homedir(), warn) {
  const clientCfg = resolveClientConfig(options.configPath, env, homeDir)
  const explicitTargetOverride = Boolean(
    nonEmpty(options.url) || nonEmpty(options.descriptorPath) || nonEmpty(options.dshHome)
    || nonEmpty(env.DSH_TRADING_GATEWAY_URL) || nonEmpty(env.DSH_TRADING_GATEWAY_DESCRIPTOR),
  )
  const requestedProfile = nonEmpty(options.profile) || nonEmpty(env.DSH_TRADING_GATEWAY_PROFILE) || (explicitTargetOverride ? undefined : clientCfg.defaultProfile)
  let profile = {}
  if (requestedProfile) {
    const found = clientCfg.profiles[requestedProfile]
    if (!isPlainRecord(found)) throw new Error(`客户端配置中找不到档案 "${requestedProfile}" (${clientCfg.configPath})`)
    profile = found
  }

  const explicitCliUrl = nonEmpty(options.url)
  const explicitUrl = explicitCliUrl || nonEmpty(env.DSH_TRADING_GATEWAY_URL) || nonEmpty(profile.url)
  const explicitDescriptorPath = nonEmpty(options.descriptorPath)
    || (explicitCliUrl ? undefined : nonEmpty(env.DSH_TRADING_GATEWAY_DESCRIPTOR))
    || nonEmpty(profile.descriptorPath)

  let token = nonEmpty(options.token)
    ?? (nonEmpty(options.tokenFile) ? readTokenFromFile(options.tokenFile, homeDir) : undefined)
    ?? nonEmpty(env.DSH_TRADING_GATEWAY_TOKEN)
    ?? (nonEmpty(env.DSH_TRADING_GATEWAY_TOKEN_FILE) ? readTokenFromFile(env.DSH_TRADING_GATEWAY_TOKEN_FILE, homeDir) : undefined)
    ?? nonEmpty(profile.token)
    ?? (nonEmpty(profile.tokenFile) ? readTokenFromFile(profile.tokenFile, homeDir) : undefined)

  let descriptorResult, url, publicUrl
  if (explicitDescriptorPath !== undefined) {
    const resolvedDesc = resolve(expandHome(explicitDescriptorPath, homeDir))
    descriptorResult = readDescriptorFile(resolvedDesc)
    if (descriptorResult.error !== undefined && explicitUrl === undefined) {
      return { error: descriptorResult.error, code: 'GATEWAY_UNAVAILABLE', descriptorPath: resolvedDesc }
    }
  }

  if (explicitUrl !== undefined) {
    let parsedUrl
    try { parsedUrl = new URL(normalizeUrl(explicitUrl)) } catch { throw new Error(`无效网关 URL: ${explicitUrl}`) }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new Error(`网关 URL 仅支持 http/https: ${explicitUrl}`)
    url = parsedUrl.toString().replace(/\/+$/, '')
    token = token || descriptorResult?.descriptor?.token
    if (!token && options.requireToken !== false) {
      throw new Error(`已指定网关 URL (${url})，但缺少 Bearer token（请提供 --token / --token-file 或配置档案凭证）`)
    }
  } else {
    const tradingHome = resolveTradingHome(options.dshHome ?? nonEmpty(profile.dshHome), env, homeDir, warn)
    const descriptorPath = explicitDescriptorPath ? resolve(expandHome(explicitDescriptorPath, homeDir)) : join(tradingHome, DESCRIPTOR_FILE)
    descriptorResult = descriptorResult ?? readDescriptorFile(descriptorPath)
    if (descriptorResult.error !== undefined) return { error: descriptorResult.error, code: 'GATEWAY_UNAVAILABLE', descriptorPath }
    url = normalizeUrl(descriptorResult.descriptor.url)
    if (nonEmpty(descriptorResult.descriptor.publicUrl)) publicUrl = normalizeUrl(descriptorResult.descriptor.publicUrl)
    token = token ?? descriptorResult.descriptor.token
  }

  const preset = nonEmpty(options.preset) || nonEmpty(env.DSH_TRADING_GATEWAY_PRESET) || nonEmpty(profile.preset)
  let timeoutMs = options.timeoutMs
  if (timeoutMs === undefined && nonEmpty(env.DSH_TRADING_GATEWAY_TIMEOUT_MS)) {
    const n = Number(env.DSH_TRADING_GATEWAY_TIMEOUT_MS.trim())
    if (!Number.isInteger(n) || n <= 0) throw new Error('环境变量 DSH_TRADING_GATEWAY_TIMEOUT_MS 必须是正整数毫秒')
    timeoutMs = n
  }
  if (timeoutMs === undefined && typeof profile.timeoutMs === 'number' && Number.isInteger(profile.timeoutMs) && profile.timeoutMs > 0) timeoutMs = profile.timeoutMs

  return {
    url,
    ...(publicUrl === undefined ? {} : { publicUrl }),
    ...(token === undefined ? {} : { token }),
    ...(preset === undefined ? {} : { preset }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(descriptorResult?.descriptorPath === undefined ? {} : { descriptorPath: descriptorResult.descriptorPath }),
    ...(requestedProfile === undefined ? {} : { profile: requestedProfile }),
  }
}

function takeFlagValue(argv, index, flagName) {
  const arg = argv[index]
  const eq = arg.indexOf('=')
  if (eq >= 0) {
    const val = arg.slice(eq + 1)
    if (val === '') throw new Error(`${flagName} 需要非空参数值`)
    return { value: val, nextIndex: index }
  }
  const next = argv[index + 1]
  if (next === undefined || next.startsWith('-')) throw new Error(`${flagName} 缺少参数值`)
  return { value: next, nextIndex: index + 1 }
}

function scanSubArgs(args, command, { valueFlags = {}, boolFlags = {}, allowPositional = 0 }) {
  const values = {}, pos = []
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (boolFlags[arg]) { values[boolFlags[arg]] = true; continue }
    let matched = false
    for (const [flag, key] of Object.entries(valueFlags)) {
      if (arg === flag || arg.startsWith(`${flag}=`)) {
        const taken = takeFlagValue(args, i, flag)
        values[key] = taken.value
        i = taken.nextIndex
        matched = true
        break
      }
    }
    if (matched) continue
    if (allowPositional === 0) throw new Error(`${command} 遇到未知参数: ${arg}`)
    if (arg.startsWith('-')) throw new Error(`${command} 遇到未知选项: ${arg}`)
    if (pos.length < allowPositional) pos.push(arg)
    else throw new Error(`${command} 多余位置参数: ${arg}`)
  }
  return { values, pos }
}

const checkMcpMode = (raw, cmd) => {
  if (raw === undefined) return 'index'
  const m = raw.trim().toLowerCase()
  if (m !== 'index' && m !== 'flat') throw new Error(`${cmd} --mode 必须是 index 或 flat: ${raw}`)
  return m
}

export function parseCliArgs(argv) {
  const globals = { url: undefined, token: undefined, tokenFile: undefined, descriptorPath: undefined, profile: undefined, configPath: undefined, dshHome: undefined, preset: undefined, timeoutMs: undefined }
  let help = false
  const rest = []
  const globalFlags = { '--url': 'url', '--token': 'token', '--token-file': 'tokenFile', '--descriptor': 'descriptorPath', '--profile': 'profile', '--config': 'configPath', '--dsh-home': 'dshHome', '--preset': 'preset' }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') { help = true; continue }
    if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const taken = takeFlagValue(argv, i, '--timeout')
      const num = Number(taken.value)
      if (!Number.isFinite(num) || num <= 0 || !Number.isInteger(num)) throw new Error(`--timeout 必须是正整数毫秒: ${taken.value}`)
      globals.timeoutMs = num; i = taken.nextIndex; continue
    }
    let matched = false
    for (const [flag, key] of Object.entries(globalFlags)) {
      if (arg === flag || arg.startsWith(`${flag}=`)) {
        const taken = takeFlagValue(argv, i, flag)
        globals[key] = taken.value; i = taken.nextIndex; matched = true; break
      }
    }
    if (!matched) rest.push(arg)
  }

  if (help || rest.length === 0) return { command: 'help', ...globals }
  const [command, ...args] = rest

  if (command === 'status' || command === 'openapi') {
    if (args.length > 0) throw new Error(`${command} 不接受额外参数: ${args.join(' ')}`)
    return { command, ...globals }
  }
  if (command === 'index') {
    const { values } = scanSubArgs(args, 'index', { valueFlags: { '--query': 'query', '--family': 'family' } })
    return { command: 'index', ...globals, query: values.query, family: values.family }
  }
  if (command === 'schema') {
    const { values, pos } = scanSubArgs(args, 'schema', { valueFlags: { '--family': 'family', '--name': 'name' }, boolFlags: { '--all': 'all' }, allowPositional: 1 })
    const name = values.name ?? pos[0], family = values.family, all = Boolean(values.all)
    if (values.name !== undefined && pos[0] !== undefined) throw new Error(`schema 多余位置参数: ${pos[0]}`)
    const modeCount = [Boolean(name), Boolean(family), all].filter(Boolean).length
    if (modeCount === 0) throw new Error('schema 需要提供 <toolName>、--family <family> 或 --all')
    if (modeCount > 1) throw new Error('schema 参数 <toolName> / --family / --all 只能选其一')
    return { command: 'schema', ...globals, name, family, all }
  }
  if (command === 'mcp') {
    const { values } = scanSubArgs(args, 'mcp', { valueFlags: { '--mode': 'mode', '--family': 'family' } })
    return { command: 'mcp', ...globals, mode: checkMcpMode(values.mode, 'mcp'), family: values.family }
  }
  if (command === 'setup') {
    const { values, pos } = scanSubArgs(args, 'setup', { valueFlags: { '--mode': 'mode', '--family': 'family', '--command': 'binCommand' }, boolFlags: { '--include-token': 'includeToken' }, allowPositional: 1 })
    const target = pos[0]?.trim().toLowerCase()
    if (!target || !SETUP_TARGETS.includes(target)) throw new Error(`setup 需要目标名 (${SETUP_TARGETS.join(' | ')})`)
    return { command: 'setup', ...globals, target, mode: checkMcpMode(values.mode, 'setup'), family: values.family, binCommand: values.binCommand ?? 'dsh-trading-tool', includeToken: Boolean(values.includeToken) }
  }
  if (command === 'call') {
    const { values, pos } = scanSubArgs(args, 'call', { valueFlags: { '--args': 'argsJson', '--args-file': 'argsFile', '--out': 'outFile' }, boolFlags: { '--stdin': 'useStdin', '--raw': 'raw' }, allowPositional: 2 })
    const [name, positionalJson] = pos
    if (!name) throw new Error('call 需要提供 <toolName>')
    const useStdin = Boolean(values.useStdin)
    if ([positionalJson !== undefined, values.argsJson !== undefined, values.argsFile !== undefined, useStdin].filter(Boolean).length > 1) {
      throw new Error('call 参数来源只能选其一（位置 JSON / --args / --args-file / --stdin）')
    }
    return { command: 'call', ...globals, name, positionalJson, argsJson: values.argsJson, argsFile: values.argsFile, useStdin, outFile: values.outFile, raw: Boolean(values.raw) }
  }
  throw new Error(`未知子命令: ${command}`)
}

function tryParseJsonObject(text) {
  const t = text.trim()
  if (t.startsWith('{') || t.startsWith('[')) {
    try { const p = JSON.parse(t); if (typeof p === 'object' && p !== null) return p } catch { /* return raw */ }
  }
  return text
}

export function unwrapToolResponse(payload) {
  if (payload && payload.value !== undefined) return typeof payload.value === 'string' ? tryParseJsonObject(payload.value) : payload.value
  return tryParseJsonObject(typeof payload?.text === 'string' ? payload.text : '')
}

function parseArgumentsObject(parsedArgs, readStdin) {
  const rawText = parsedArgs.positionalJson ?? parsedArgs.argsJson
    ?? (parsedArgs.argsFile !== undefined ? readFileSync(parsedArgs.argsFile, 'utf8') : parsedArgs.useStdin ? readStdin() : undefined)
  if (rawText === undefined || rawText.trim() === '') return {}
  let decoded
  try { decoded = JSON.parse(rawText.trim()) } catch (e) { throw new Error(`参数不是合法 JSON: ${errMsg(e)}`) }
  if (!isPlainRecord(decoded)) throw new Error('参数必须是 JSON 对象（如 "{}" 或 "{\\"symbol\\":\\"600519.SH\\"}"）')
  return decoded
}

const shellQuote = (arg) => /^[a-zA-Z0-9_./:@=,+%-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, "'\\''")}'`

function buildStdioArgs(p) {
  const args = ['mcp']
  if (p.mode && p.mode !== 'index') args.push('--mode', p.mode)
  for (const [k, flag] of [['family', '--family'], ['preset', '--preset'], ['profile', '--profile'], ['configPath', '--config'], ['descriptorPath', '--descriptor'], ['url', '--url'], ['tokenFile', '--token-file'], ['dshHome', '--dsh-home']]) {
    if (p[k]) args.push(flag, p[k])
  }
  if (p.timeoutMs !== undefined) args.push('--timeout', String(p.timeoutMs))
  return args
}

export function renderSetupSnippet(parsed, resolvedTarget) {
  const fallbackUrl = nonEmpty(parsed.url) ? normalizeUrl(parsed.url) : undefined
  const baseUrl = resolvedTarget?.publicUrl ?? resolvedTarget?.url ?? fallbackUrl ?? 'http://127.0.0.1:<PORT>'
  const tokenValue = parsed.includeToken && resolvedTarget?.token ? resolvedTarget.token : '<DSH_TRADING_GATEWAY_TOKEN>'
  const qs = new URLSearchParams({ mode: parsed.mode ?? 'index', ...(parsed.family ? { family: parsed.family } : {}), ...(parsed.preset ? { preset: parsed.preset } : {}) })
  const mcpUrl = `${baseUrl}/mcp?${qs.toString()}`
  const cmd = parsed.binCommand || 'dsh-trading-tool'
  const stdioArgs = buildStdioArgs(parsed)
  const needsRemoteEnv = Boolean(parsed.url && !parsed.tokenFile)

  switch (parsed.target) {
    case 'mcp-stdio':
      return JSON.stringify({ mcpServers: { 'dsh-trading': { command: cmd, args: stdioArgs, ...(needsRemoteEnv ? { env: { DSH_TRADING_GATEWAY_URL: baseUrl, DSH_TRADING_GATEWAY_TOKEN: tokenValue } } : {}) } } }, null, 2)
    case 'mcp-http':
      return JSON.stringify({ mcpServers: { 'dsh-trading': { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${tokenValue}` } } } }, null, 2)
    case 'claude-code':
      return `# 1. 本机 / 同机进程接入（推荐，自动随宿主机端口轮转）：\nclaude mcp add dsh-trading -- ${[cmd, ...stdioArgs].map(shellQuote).join(' ')}\n\n# 2. 远程或直接 Streamable HTTP 接入：\nclaude mcp add --transport http dsh-trading "${mcpUrl}" --header "Authorization: Bearer ${tokenValue}"`
    case 'codex':
      return [`[mcp_servers.dsh-trading]`, `command = ${JSON.stringify(cmd)}`, `args = [${stdioArgs.map(a => JSON.stringify(a)).join(', ')}]`, ...(needsRemoteEnv ? ['[mcp_servers.dsh-trading.env]', `DSH_TRADING_GATEWAY_URL = ${JSON.stringify(baseUrl)}`, `DSH_TRADING_GATEWAY_TOKEN = ${JSON.stringify(tokenValue)}`] : [])].join('\n')
    case 'curl':
      return `GATEWAY_URL=${JSON.stringify(baseUrl)}\nGATEWAY_TOKEN=${JSON.stringify(tokenValue)}\n\ncurl -sS -H "Authorization: Bearer $GATEWAY_TOKEN" "$GATEWAY_URL/health"\ncurl -sS -H "Authorization: Bearer $GATEWAY_TOKEN" "$GATEWAY_URL/index?family=cn"\ncurl -sS -H "Authorization: Bearer $GATEWAY_TOKEN" "$GATEWAY_URL/openapi.json" | head -n 40\ncurl -sS -X POST -H "Authorization: Bearer $GATEWAY_TOKEN" -H "Content-Type: application/json" \\\n  -d '{"name":"cn_get_ticker","arguments":{"symbol":"600519.SH"}}' \\\n  "$GATEWAY_URL/call"`
    case 'server-config':
      return JSON.stringify({ enabled: true, host: '127.0.0.1', port: 8899, publicUrl: 'https://trading-gateway.example.com', tokenFile: '~/.dsh-trading/tool-gateway.token', allowedHosts: ['trading-gateway.example.com'], allowedOrigins: ['https://agent.example.com'], defaultPreset: 'master', allowedPresets: ['master'], exposeMode: 'allowlist', extraFamilies: [], deniedFamilies: [], deniedTools: [], readOnly: false, mcpEnabled: true, mcpDefaultMode: 'index', defaultTimeoutMs: 60000, maxTimeoutMs: 300000 }, null, 2)
    case 'client-config':
      return JSON.stringify({ defaultProfile: 'local', profiles: { local: { dshHome: '~/.dsh-trading', preset: 'master' }, remote: { url: baseUrl, tokenFile: '~/.config/dsh-trading-tool/remote.token', preset: 'master', timeoutMs: 60000 } } }, null, 2)
    default:
      return `Use dsh-trading tools via either MCP (\`dsh_trading_index\` / \`dsh_trading_schema\` / \`dsh_trading_call\`) or CLI:\n  ${cmd} status\n  ${cmd} index [--query <kw>] [--family <fam>]\n  ${cmd} schema <toolName> | --family <fam>\n  ${cmd} call <toolName> '<jsonArgs>' [--out /path/to/result.json]\nSafety boundary: live order / leverage actions without dryRun=true are rejected fail-closed (TRADING_APPROVAL_REQUIRED).`
  }
}

export async function runMcpBridge(options, io = {}) {
  const stdout = io.stdout ?? ((t) => { process.stdout.write(t) })
  const stderr = io.stderr ?? ((t) => { process.stderr.write(t) })
  const env = io.env ?? process.env
  ensureLoopbackNoProxy(env)
  const fetchImpl = io.fetch ?? globalThis.fetch
  const resolveTarget = io.resolveTarget ?? (() => resolveGatewayTarget(options, env, io.homeDir ?? homedir(), (m) => stderr(m + '\n')))
  const lines = io.lines ?? createInterface({ input: io.stdin ?? process.stdin, crlfDelay: Infinity })
  const writeRpc = (payload) => { stdout(JSON.stringify(payload) + '\n') }
  const writeErr = (id, code, message) => writeRpc({ jsonrpc: '2.0', id, error: { code, message } })

  for await (const rawLine of lines) {
    const line = String(rawLine).trim()
    if (!line) continue
    let msg
    try { msg = JSON.parse(line) } catch (e) { writeErr(null, -32700, `JSON parse error: ${errMsg(e)}`); continue }
    if (!isPlainRecord(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      writeErr(isPlainRecord(msg) && 'id' in msg ? (msg.id ?? null) : null, -32600, 'Invalid JSON-RPC 2.0 request')
      continue
    }
    if (!('id' in msg) || msg.id === undefined) continue
    const { id } = msg
    if (msg.method === 'initialize') {
      const req = isPlainRecord(msg.params) && typeof msg.params.protocolVersion === 'string' ? msg.params.protocolVersion : undefined
      writeRpc({ jsonrpc: '2.0', id, result: { protocolVersion: req && MCP_SUPPORTED_VERSIONS.includes(req) ? req : MCP_SUPPORTED_VERSIONS[0], capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'dsh-trading-tool-mcp-bridge', version: '1.0.0' }, instructions: 'Connected via dsh-trading-tool stdio MCP bridge. Use index -> schema -> call (index mode) or direct tools (flat mode).' } })
      continue
    }
    if (msg.method === 'ping') { writeRpc({ jsonrpc: '2.0', id, result: {} }); continue }

    let target
    try { target = resolveTarget() } catch (e) { writeErr(id, -32000, errMsg(e)); continue }
    if (target.error !== undefined) { writeErr(id, -32001, target.error); continue }

    const effectivePreset = options.preset ?? target.preset
    const qs = new URLSearchParams({ mode: options.mode ?? 'index', ...(options.family ? { family: options.family } : {}), ...(effectivePreset ? { preset: effectivePreset } : {}) })
    const baseTimeoutMs = options.timeoutMs ?? target.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
    const callArgTimeout = msg.method === 'tools/call' && isPlainRecord(msg.params) && msg.params.name === 'dsh_trading_call' && isPlainRecord(msg.params.arguments) ? msg.params.arguments.timeoutMs : undefined
    const reqTimeout = typeof callArgTimeout === 'number' && Number.isFinite(callArgTimeout) && callArgTimeout > 0 ? Math.trunc(callArgTimeout) : baseTimeoutMs
    let response, body
    try {
      response = await fetchImpl(`${target.url}/mcp?${qs.toString()}`, {
        method: 'POST', headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(msg), signal: AbortSignal.timeout(Math.max(baseTimeoutMs, reqTimeout) + CLIENT_TIMEOUT_MARGIN_MS),
      })
    } catch (e) { writeErr(id, -32002, `网关不可达 (${target.url}): ${errMsg(e)}`); continue }
    try { body = await response.json() } catch { writeErr(id, -32603, `网关返回非 JSON 响应 (HTTP ${response.status})`); continue }
    if (isPlainRecord(body) && body.jsonrpc === '2.0' && ('result' in body || 'error' in body)) writeRpc({ ...body, id })
    else writeErr(id, -32603, isPlainRecord(body) && typeof body.message === 'string' ? body.message : `网关 HTTP ${response.status}`)
  }
  return 0
}

export async function runCli(argv, io = {}) {
  const stdout = io.stdout ?? ((t) => { process.stdout.write(t) })
  const stderr = io.stderr ?? ((t) => { process.stderr.write(t) })
  const env = io.env ?? process.env
  ensureLoopbackNoProxy(env)
  const homeDir = io.homeDir ?? homedir()
  const fetchImpl = io.fetch ?? globalThis.fetch
  const readStdin = io.readStdin ?? (() => readFileSync(0, 'utf8'))
  const warn = (m) => { stderr(m + '\n') }

  let parsed
  try { parsed = parseCliArgs(argv) } catch (e) { stderr(`[dsh-trading-tool] ${errMsg(e)}\n${USAGE_TEXT}\n`); return 2 }
  if (parsed.command === 'help') { stdout(USAGE_TEXT + '\n'); return 0 }

  const resolveCurrentTarget = () => resolveGatewayTarget(parsed, env, homeDir, warn)
  if (parsed.command === 'setup') {
    let targetForSnippet
    try { const c = resolveGatewayTarget({ ...parsed, requireToken: false }, env, homeDir, warn); if (c.error === undefined) targetForSnippet = c } catch { /* offline setup */ }
    stdout(renderSetupSnippet(parsed, targetForSnippet) + '\n')
    return 0
  }
  if (parsed.command === 'mcp') return runMcpBridge(parsed, { ...io, stdout, stderr, env, homeDir, fetch: fetchImpl, resolveTarget: resolveCurrentTarget })

  let target
  try { target = resolveCurrentTarget() } catch (e) { stderr(`[dsh-trading-tool] ${errMsg(e)}\n`); return 2 }
  if (target.error !== undefined) {
    stderr(JSON.stringify({ ok: false, code: target.code ?? 'GATEWAY_UNAVAILABLE', message: target.error, ...(target.descriptorPath ? { descriptorPath: target.descriptorPath } : {}) }, null, 2) + '\n')
    return 3
  }

  let callArguments
  if (parsed.command === 'call') {
    try { callArguments = parseArgumentsObject(parsed, readStdin) } catch (e) { stderr(`[dsh-trading-tool] ${errMsg(e)}\n`); return 2 }
  }

  const effectiveTimeoutMs = parsed.timeoutMs ?? target.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS
  const requestJson = async (pathname, init = {}) => {
    let response, body
    try {
      response = await fetchImpl(`${target.url}${pathname}`, {
        ...init, headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json', ...(init.headers ?? {}) },
        signal: AbortSignal.timeout(effectiveTimeoutMs + CLIENT_TIMEOUT_MARGIN_MS),
      })
    } catch (e) {
      stderr(JSON.stringify({ ok: false, code: 'GATEWAY_UNREACHABLE', message: `无法连接工具网关 (${target.url})，请确认 dsh-trading 实例运行中或检查网络/--url 配置: ${errMsg(e)}`, ...(target.descriptorPath ? { descriptorPath: target.descriptorPath } : {}) }, null, 2) + '\n')
      return { exitCode: 3 }
    }
    try { body = await response.json() }
    catch { stderr(JSON.stringify({ ok: false, code: 'INVALID_GATEWAY_RESPONSE', status: response.status, message: '网关返回非 JSON 响应' }, null, 2) + '\n'); return { exitCode: 3 } }
    return { status: response.status, body }
  }

  const checkRes = (res, okCheck = (b) => b?.ok === true, authExit3 = false) => {
    if (res.exitCode !== undefined) return res.exitCode
    if (res.status !== 200 || !okCheck(res.body)) {
      stderr(JSON.stringify({ status: res.status, ...res.body }, null, 2) + '\n')
      return authExit3 && res.status === 401 ? 3 : 1
    }
    return undefined
  }
  const effectivePreset = parsed.preset ?? target.preset

  if (parsed.command === 'status') {
    const res = await requestJson('/health'), err = checkRes(res, undefined, true)
    if (err !== undefined) return err
    stdout(JSON.stringify({ ...res.body, url: target.url, ...(target.descriptorPath ? { descriptorPath: target.descriptorPath } : {}), ...(target.profile ? { profile: target.profile } : {}) }, null, 2) + '\n')
    return 0
  }
  if (parsed.command === 'openapi') {
    const res = await requestJson('/openapi.json'), err = checkRes(res, b => typeof b?.openapi === 'string')
    if (err !== undefined) return err
    stdout(JSON.stringify(res.body, null, 2) + '\n'); return 0
  }
  if (parsed.command === 'index' || parsed.command === 'schema') {
    const qs = new URLSearchParams()
    if (parsed.command === 'index') {
      if (parsed.query !== undefined) qs.set('query', parsed.query)
      if (parsed.family !== undefined) qs.set('family', parsed.family)
    } else if (parsed.all) qs.set('all', '1')
    else if (parsed.name !== undefined) qs.set('name', parsed.name)
    else if (parsed.family !== undefined) qs.set('family', parsed.family)
    if (effectivePreset !== undefined) qs.set('preset', effectivePreset)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const res = await requestJson(`/${parsed.command}${suffix}`), err = checkRes(res)
    if (err !== undefined) return err
    stdout(JSON.stringify(res.body, null, 2) + '\n'); return 0
  }

  const callTimeout = parsed.timeoutMs ?? target.timeoutMs
  const res = await requestJson('/call', {
    method: 'POST',
    body: JSON.stringify({ name: parsed.name, arguments: callArguments, ...(effectivePreset !== undefined ? { preset: effectivePreset } : {}), ...(callTimeout !== undefined ? { timeoutMs: callTimeout } : {}) }),
  })
  const err = checkRes(res)
  if (err !== undefined) return err

  const output = parsed.raw ? res.body : unwrapToolResponse(res.body)
  const formatted = typeof output === 'string' ? output : JSON.stringify(output, null, 2)
  const payload = formatted.endsWith('\n') ? formatted : formatted + '\n'
  if (parsed.outFile !== undefined) {
    const targetPath = resolve(parsed.outFile)
    mkdirSync(dirname(targetPath), { recursive: true })
    writeFileSync(targetPath, payload, 'utf8')
    stdout(JSON.stringify({ ok: true, tool: parsed.name, writtenTo: targetPath, bytes: Buffer.byteLength(payload, 'utf8') }, null, 2) + '\n')
    return 0
  }
  stdout(payload)
  return 0
}

export function isEntryScript(metaUrl = import.meta.url) {
  if (!process.argv[1]) return false
  try { return realpathSync(fileURLToPath(metaUrl)) === realpathSync(process.argv[1]) } catch { return false }
}

if (isEntryScript()) {
  ensureLoopbackNoProxy(process.env)
  runCli(process.argv.slice(2)).then(
    (code) => { process.exit(code) },
    (error) => { process.stderr.write(`[dsh-trading-tool] 未捕获异常: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`); process.exit(3) },
  )
}
