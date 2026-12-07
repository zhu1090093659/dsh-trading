#!/usr/bin/env node
/**
 * tsc --noEmit 棘轮门禁（ratchet gate）。
 *
 * 背景（2026-09-02 PR #46 实证）：tsdown/esbuild build 不做类型检查，协作者
 * 「build 全绿」的 PR 带着真实类型错误合入。CI 在 build 之后、test 之前跑本脚本：
 * 逐 tsconfig 统计 tsc --noEmit 错误数，与 scripts/typecheck-baseline.json 基线比较——
 * 不超基线即过，超出即红。错误数只许降不许升（棘轮），存量旧债随 PR 逐步清零。
 *
 * 加速与声音缓存口径（2026-12-07）：
 *   1. 持久 TypeScript worker 池（child_process.fork，默认每 worker 复用已解析的
 *      node_modules/.pnpm/*.d.ts AST 并按 CPU 与内存动态限并发，可用 TYPECHECK_CONCURRENCY 覆盖）。
 *   2. 每次真实检查均以 `incremental: true` + `tsBuildInfoFile: .cache/typecheck/<key>.tsbuildinfo`
 *      落盘至仓库外忽略的缓存目录（绝不污染 packages/）。
 *   3. 叠加纯 SHA-256 内容哈希结果清单（`.cache/typecheck/manifest.json`）：哈希覆盖
 *      TypeScript 版本、pnpm-lock.yaml、tsconfig 及其递归 extends 链、包 package.json、
 *      包内全部源码目录、所有传递上游 workspace 依赖的 package.json 与 `lib/**\/*.d.ts`，
 *      以及上次 `.tsbuildinfo` 记录的实际加载工作区文件。任何输入或上游 `.d.ts` 变更
 *      必然触发缓存失效并重跑类型检查；`infraError` 永不入缓存。
 *
 * 用法：
 *   node scripts/typecheck-gate.mjs                   # 门禁：超基线/新配置/基线过期 → exit 1
 *   node scripts/typecheck-gate.mjs --no-cache        # 跳过结果缓存全量重跑
 *   node scripts/typecheck-gate.mjs --update          # 清债后刷新基线（只许降；升高需 --force）
 *   node scripts/typecheck-gate.mjs --update --force  # 明知升高仍要写（需在 PR 说明理由）
 */
import { createHash } from 'node:crypto'
import { execFile, fork } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const DEFAULT_ROOT = join(dirname(SCRIPT_PATH), '..')
const CACHE_SCHEMA_VERSION = 'typecheck-cache-v1'
const SKIP_DIRS = new Set(['node_modules', '.git', '.coverage', 'coverage', '.cache'])

/** 持久 TypeScript worker 模式：只加载一次仓库内 typescript，复用只读第三方 .d.ts AST。 */
async function runWorkerLoop() {
  const tsModulePath = process.env.TYPECHECK_TS_MODULE
  if (!tsModulePath) {
    process.stderr.write('[typecheck-gate worker] missing TYPECHECK_TS_MODULE\n')
    process.exit(2)
  }
  const mod = await import(pathToFileURL(tsModulePath).href)
  const ts = mod.default ?? mod
  const sfCache = new Map()
  const fileExistsCache = new Map()

  function checkSingleConfig(root, configRel, buildInfoPath) {
    const configPath = resolve(root, configRel)
    const readRes = ts.readConfigFile(configPath, ts.sys.readFile)
    if (readRes.error) {
      const msg = ts.flattenDiagnosticMessageText(readRes.error.messageText, '\n')
      return { count: 0, infraError: true, status: 2, text: msg }
    }
    mkdirSync(dirname(buildInfoPath), { recursive: true })
    const parsed = ts.parseJsonConfigFileContent(
      readRes.config,
      ts.sys,
      dirname(configPath),
      {
        noEmit: true,
        incremental: true,
        tsBuildInfoFile: buildInfoPath,
      },
      configPath,
    )
    const host = ts.createIncrementalCompilerHost(parsed.options)
    const origGetSourceFile = host.getSourceFile.bind(host)
    const origFileExists = host.fileExists.bind(host)

    host.fileExists = (fileName) => {
      if (fileName.includes('/node_modules/.pnpm/') || fileName.includes('\\node_modules\\.pnpm\\')) {
        let hit = fileExistsCache.get(fileName)
        if (hit === undefined) {
          hit = origFileExists(fileName)
          fileExistsCache.set(fileName, hit)
        }
        return hit
      }
      return origFileExists(fileName)
    }

    host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
      const isImmutableExternalDts =
        !shouldCreateNewSourceFile &&
        fileName.endsWith('.d.ts') &&
        (fileName.includes('/node_modules/.pnpm/') || fileName.includes('\\node_modules\\.pnpm\\'))
      if (isImmutableExternalDts) {
        const target =
          typeof languageVersionOrOptions === 'number'
            ? languageVersionOrOptions
            : languageVersionOrOptions?.languageVersion
        const impliedNodeFormat =
          typeof languageVersionOrOptions === 'object' ? (languageVersionOrOptions?.impliedNodeFormat ?? '') : ''
        const jsDocMode =
          typeof languageVersionOrOptions === 'object' ? (languageVersionOrOptions?.jsDocParsingMode ?? '') : ''
        const key = `${fileName}\0${target}\0${impliedNodeFormat}\0${jsDocMode}`
        let sf = sfCache.get(key)
        if (sf) return sf
        sf = origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile)
        if (sf) sfCache.set(key, sf)
        return sf
      }
      return origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile)
    }

    const program = ts.createIncrementalProgram({
      rootNames: parsed.fileNames,
      options: parsed.options,
      host,
      configFileParsingDiagnostics: parsed.errors,
    })

    const diagnostics = [
      ...program.getConfigFileParsingDiagnostics(),
      ...program.getOptionsDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(),
      ...program.getSemanticDiagnostics(),
    ].filter((d) => d.category === ts.DiagnosticCategory.Error)

    // noEmit: true 下调用 emit() 会写出最新 .tsbuildinfo，不落盘 .js/.d.ts。
    program.emit()

    return {
      count: diagnostics.length,
      infraError: false,
      status: diagnostics.length === 0 ? 0 : 2,
      text: '',
    }
  }

  process.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'shutdown') {
      process.exit(0)
      return
    }
    if (msg.type !== 'check') return
    try {
      const result = checkSingleConfig(msg.root, msg.config, msg.buildInfoPath)
      process.send?.({ type: 'done', id: msg.id, result })
    } catch (err) {
      const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
      process.send?.({
        type: 'done',
        id: msg.id,
        result: { count: 0, infraError: true, status: 1, text: detail },
      })
    }
  })
}

/** 枚举 packages/* 下全部 tsconfig（含 tsconfig.client.json / tsconfig.host.json 三件套）。 */
export function enumerateConfigs(root = DEFAULT_ROOT) {
  const configs = []
  const packagesDir = join(root, 'packages')
  if (!existsSync(packagesDir)) return configs
  for (const pkg of readdirSync(packagesDir).sort()) {
    const pkgDir = join(packagesDir, pkg)
    let st
    try {
      st = statSync(pkgDir)
    } catch {
      continue
    }
    if (!st.isDirectory()) continue
    for (const f of readdirSync(pkgDir).sort()) {
      if (/^tsconfig[^/]*\.json$/.test(f)) {
        configs.push(relative(root, join(pkgDir, f)).replace(/\\/g, '/'))
      }
    }
  }
  return configs
}

/** 按 CPU 与内存动态计算并发度；允许环境变量或 CLI 显式覆盖，防止小规格 CI runner OOM。 */
export function resolveConcurrency(override) {
  if (override !== undefined && override !== null) {
    const n = Number(override)
    if (Number.isInteger(n) && n >= 1) return n
  }
  const envVal = process.env.TYPECHECK_CONCURRENCY
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal)
    if (Number.isInteger(n) && n >= 1) return n
  }
  const cpus = os.availableParallelism?.() ?? os.cpus().length
  // 持久 worker 每路占用 ~300-450MB 且复用已解析的第三方 .d.ts AST；封顶 6 路在多核机上
  // 达到最优 AST 复用与 P-core 利用率，小规格 CI runner（2-4 核）自动随核数收紧。
  const memCap = Math.max(1, Math.floor(os.totalmem() / (1024 * 1024 * 1024)))
  return Math.max(1, Math.min(cpus, memCap, 6))
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 简易剥离 JSONC 注释与尾逗号，仅用于解析 tsconfig 的 extends/include/files 字段。 */
function parseJsoncLoose(text) {
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    const next = text[i + 1]
    if (inString) {
      out += c
      if (escaped) {
        escaped = false
      } else if (c === '\\') {
        escaped = true
      } else if (c === '"') {
        inString = false
      }
      continue
    }
    if (c === '"') {
      inString = true
      out += c
      continue
    }
    if (c === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++
      out += '\n'
      continue
    }
    if (c === '/' && next === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i++
      continue
    }
    out += c
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1')
  try {
    return JSON.parse(withoutTrailingCommas)
  } catch {
    return null
  }
}

function collectFilesSorted(baseDir, currentDir = baseDir, out = [], filter = null) {
  if (!existsSync(currentDir)) return out
  for (const entry of readdirSync(currentDir).sort()) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(currentDir, entry)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      collectFilesSorted(baseDir, full, out, filter)
    } else if (st.isFile()) {
      const rel = relative(baseDir, full).split(sep).join('/')
      if (filter === null || filter(rel, full)) {
        out.push({ full, rel })
      }
    }
  }
  return out
}

/** 进程内单次运行的文件内容哈希缓存：每个文件在本轮只读盘哈希一次。 */
function createFileHasher() {
  const cache = new Map()
  return {
    hashFile(absPath) {
      if (cache.has(absPath)) return cache.get(absPath)
      let digest = null
      if (existsSync(absPath)) {
        try {
          const st = statSync(absPath)
          if (st.isFile()) digest = sha256Buffer(readFileSync(absPath))
        } catch {
          digest = null
        }
      }
      cache.set(absPath, digest)
      return digest
    },
    hashDir(dir, filter = null) {
      if (!existsSync(dir)) return 'EMPTY'
      const files = collectFilesSorted(dir, dir, [], filter)
      if (files.length === 0) return 'EMPTY'
      const h = createHash('sha256')
      for (const f of files) {
        h.update('F\0')
        h.update(f.rel)
        h.update('\0')
        h.update(this.hashFile(f.full) ?? 'MISSING')
        h.update('\0')
      }
      return h.digest('hex')
    },
  }
}

/** 构建 workspace 包元数据与传递依赖闭包，供各 tsconfig 复用。 */
function buildWorkspaceSnapshot(root, hasher) {
  const packagesDir = join(root, 'packages')
  const byDir = new Map()
  const byName = new Map()

  if (existsSync(packagesDir)) {
    for (const dirName of readdirSync(packagesDir).sort()) {
      const dir = join(packagesDir, dirName)
      const pkgJsonPath = join(dir, 'package.json')
      if (!existsSync(pkgJsonPath)) continue
      let pkgJson = {}
      try {
        pkgJson = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
      } catch {
        pkgJson = {}
      }
      const info = {
        dirName,
        dir,
        name: pkgJson.name ?? dirName,
        pkgJson,
        directDepDirs: [],
        transitiveDepDirs: [],
        pkgJsonHash: hasher.hashFile(pkgJsonPath) ?? 'MISSING',
        srcHash: hasher.hashDir(join(dir, 'src')),
        srcFileCount: collectFilesSorted(join(dir, 'src')).length,
        dtsHash: hasher.hashDir(
          join(dir, 'lib'),
          (rel) => rel.endsWith('.d.ts') || rel.endsWith('.d.mts') || rel.endsWith('.d.cts'),
        ),
      }
      byDir.set(dirName, info)
      byName.set(info.name, info)
    }
  }

  for (const info of byDir.values()) {
    const deps = new Set()
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const bag = info.pkgJson[field]
      if (!bag || typeof bag !== 'object') continue
      for (const depName of Object.keys(bag)) {
        const target = byName.get(depName)
        if (target && target.dirName !== info.dirName) deps.add(target.dirName)
      }
    }
    info.directDepDirs = [...deps].sort()
  }

  for (const info of byDir.values()) {
    const visited = new Set()
    const stack = [...info.directDepDirs]
    while (stack.length > 0) {
      const cur = stack.pop()
      if (visited.has(cur) || cur === info.dirName) continue
      visited.add(cur)
      const depInfo = byDir.get(cur)
      if (depInfo) {
        for (const next of depInfo.directDepDirs) {
          if (!visited.has(next)) stack.push(next)
        }
      }
    }
    info.transitiveDepDirs = [...visited].sort()
  }

  return { byDir, byName }
}

/** 递归收集 tsconfig 及其全部 extends 父配置（支持单个或数组 extends）。 */
function collectTsconfigChain(configAbsPath, visited = new Set(), out = []) {
  const norm = resolve(configAbsPath)
  if (visited.has(norm) || !existsSync(norm)) return out
  visited.add(norm)
  out.push(norm)
  const parsed = parseJsoncLoose(readFileSync(norm, 'utf8'))
  if (!parsed || !parsed.extends) return out
  const parents = Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends]
  for (const ext of parents) {
    if (typeof ext !== 'string') continue
    if (ext.startsWith('.') || isAbsolute(ext)) {
      let target = resolve(dirname(norm), ext)
      if (!existsSync(target) && existsSync(`${target}.json`)) target = `${target}.json`
      collectTsconfigChain(target, visited, out)
    }
  }
  return out
}

/** 计算单个 tsconfig 的输入指纹（含全局锁文件、TS 版本、配置链、包源码与全部传递上游 .d.ts）。 */
function computeConfigFingerprint(configRel, ctx) {
  const { root, globalHash, snapshot, hasher } = ctx
  const configAbs = join(root, configRel)
  const pkgDirName = configRel.split('/')[1]
  const pkgInfo = snapshot.byDir.get(pkgDirName)

  const chainH = createHash('sha256')
  const chain = collectTsconfigChain(configAbs)
  for (const cfgPath of chain) {
    chainH.update('EXT\0')
    chainH.update(relative(root, cfgPath).split(sep).join('/'))
    chainH.update('\0')
    chainH.update(hasher.hashFile(cfgPath) ?? 'MISSING')
    chainH.update('\0')
  }
  const configChainHash = chainH.digest('hex')

  const h = createHash('sha256')
  h.update('CFG\0')
  h.update(configRel)
  h.update('\0')
  h.update(globalHash)
  h.update('\0')
  h.update(configChainHash)
  h.update('\0')

  const parsed = existsSync(configAbs) ? parseJsoncLoose(readFileSync(configAbs, 'utf8')) : null
  const pkgDirAbs = join(root, 'packages', pkgDirName)
  if (parsed && Array.isArray(parsed.files)) {
    for (const f of [...parsed.files].sort()) {
      if (typeof f !== 'string') continue
      const target = resolve(pkgDirAbs, f)
      h.update('INC_FILE\0')
      h.update(f)
      h.update('\0')
      h.update(hasher.hashFile(target) ?? 'MISSING')
      h.update('\0')
    }
  }
  if (parsed && Array.isArray(parsed.include)) {
    for (const pattern of [...parsed.include].sort()) {
      if (typeof pattern !== 'string') continue
      const cleaned = pattern.replace(/^\$\{configDir\}\//, '').replace(/^\.\//, '')
      const topDir = cleaned.split('/')[0]
      if (topDir && topDir !== 'src' && !topDir.includes('*')) {
        const extraPath = join(pkgDirAbs, topDir)
        if (existsSync(extraPath)) {
          const st = statSync(extraPath)
          h.update('INC_EXTRA\0')
          h.update(topDir)
          h.update('\0')
          h.update(st.isDirectory() ? hasher.hashDir(extraPath) : (hasher.hashFile(extraPath) ?? 'MISSING'))
          h.update('\0')
        }
      }
    }
  }

  if (pkgInfo) {
    h.update('PKGJSON\0')
    h.update(pkgInfo.pkgJsonHash)
    h.update('\0SRC\0')
    h.update(pkgInfo.srcHash)
    h.update('\0')
    for (const depDir of pkgInfo.transitiveDepDirs) {
      const dep = snapshot.byDir.get(depDir)
      if (!dep) continue
      h.update('UP\0')
      h.update(depDir)
      h.update('\0')
      h.update(dep.pkgJsonHash)
      h.update('\0')
      h.update(dep.dtsHash)
      h.update('\0')
    }
  }

  return { fingerprint: h.digest('hex'), configChainHash }
}

function buildInfoPathFor(cacheDir, configRel) {
  const safeName = configRel.replace(/[^A-Za-z0-9._-]/g, '__')
  return join(cacheDir, `${safeName}.tsbuildinfo`)
}

/** 从 .tsbuildinfo 提取 tsc 实际读取过的全部仓库内（非 node_modules）文件路径与哈希。 */
function extractWatchedWorkspaceFiles(buildInfoPath, root, hasher) {
  if (!existsSync(buildInfoPath)) return []
  let parsed
  try {
    parsed = JSON.parse(readFileSync(buildInfoPath, 'utf8'))
  } catch {
    return []
  }
  const names = Array.isArray(parsed?.fileNames) ? parsed.fileNames : []
  const biDir = dirname(buildInfoPath)
  const watched = []
  const seen = new Set()
  const rootPrefix = resolve(root) + sep
  for (const entry of names) {
    if (typeof entry !== 'string') continue
    const abs = resolve(biDir, entry)
    if (!abs.startsWith(rootPrefix)) continue
    const rel = relative(root, abs).split(sep).join('/')
    if (rel.startsWith('node_modules/') || rel.includes('/node_modules/')) continue
    if (seen.has(rel)) continue
    seen.add(rel)
    const sha = hasher.hashFile(abs)
    if (sha !== null) watched.push([rel, sha])
  }
  watched.sort((a, b) => a[0].localeCompare(b[0]))
  return watched
}

function verifyWatchedFiles(watchedFiles, root, hasher) {
  if (!Array.isArray(watchedFiles)) return false
  for (const pair of watchedFiles) {
    if (!Array.isArray(pair) || pair.length !== 2) return false
    const [rel, expectedSha] = pair
    const actual = hasher.hashFile(join(root, rel))
    if (actual === null || actual !== expectedSha) return false
  }
  return true
}

function readTypescriptVersion(tscBin, root) {
  const candidates = [
    join(dirname(tscBin), '..', 'package.json'),
    join(root, 'node_modules', 'typescript', 'package.json'),
  ]
  for (const p of candidates) {
    if (existsSync(p)) {
      try {
        return JSON.parse(readFileSync(p, 'utf8')).version ?? 'unknown'
      } catch {
        // try next
      }
    }
  }
  return 'unknown'
}

/** 回退路径：显式传入自定义 --tsc-bin 时使用真异步 execFile 跑外部 tsc。 */
function runTscCliAsync(config, options) {
  const { root, tscBin, buildInfoPath } = options
  mkdirSync(dirname(buildInfoPath), { recursive: true })
  const args = [tscBin, '--noEmit', '--incremental', '--tsBuildInfoFile', buildInfoPath, '-p', config]
  return new Promise((resolveRun) => {
    execFile(
      process.execPath,
      args,
      { cwd: root, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
      (error, stdout, stderr) => {
        const text = `${stdout ?? ''}${stderr ?? ''}`
        const count = (text.match(/error TS\d+/g) ?? []).length
        const status = error === null ? 0 : (typeof error.code === 'number' ? error.code : null)
        const spawnFailure = error !== null && typeof error.code !== 'number'
        const infraError = spawnFailure
          || !(status === 0 || (count > 0 && (status === 1 || status === 2)))
        resolveRun({ count, infraError, status, text: infraError ? text : '' })
      },
    )
  })
}

/** 持久 worker 池：把待查 tsconfig 均匀分配给 N 个复用 TypeScript 实例的子进程。 */
async function runWithTsWorkers(pending, root, tsModulePath, concurrency) {
  const workerCount = Math.min(concurrency, pending.length)
  const workers = []
  const results = new Map()
  let cursor = 0
  let nextId = 1

  function spawnWorker() {
    const child = fork(SCRIPT_PATH, ['--worker'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, TYPECHECK_TS_MODULE: tsModulePath },
    })
    let stderrBuf = ''
    child.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk)
    })
    return { child, getStderr: () => stderrBuf }
  }

  for (let i = 0; i < workerCount; i++) workers.push(spawnWorker())

  try {
    await Promise.all(
      workers.map(
        (slot) =>
          new Promise((resolveWorker) => {
            let activeItem = null

            function dispatchNext() {
              if (cursor >= pending.length) {
                resolveWorker()
                return
              }
              activeItem = pending[cursor++]
              const id = nextId++
              slot.child.send({
                type: 'check',
                id,
                root,
                config: activeItem.config,
                buildInfoPath: activeItem.buildInfoPath,
              })
            }

            slot.child.on('message', (msg) => {
              if (!msg || msg.type !== 'done' || !activeItem) return
              results.set(activeItem.config, msg.result)
              activeItem = null
              dispatchNext()
            })

            slot.child.on('exit', (code, signal) => {
              if (activeItem) {
                results.set(activeItem.config, {
                  count: 0,
                  infraError: true,
                  status: code ?? 1,
                  text: `typecheck worker exited unexpectedly (code=${code}, signal=${signal})\n${slot.getStderr()}`,
                })
                activeItem = null
              }
              resolveWorker()
            })

            dispatchNext()
          }),
      ),
    )
  } finally {
    await Promise.all(
      workers.map(
        (slot) =>
          new Promise((resolveExit) => {
            if (slot.child.exitCode !== null || slot.child.signalCode !== null) {
              resolveExit()
              return
            }
            const timer = setTimeout(() => {
              try {
                slot.child.kill('SIGKILL')
              } catch {
                // ignore
              }
              resolveExit()
            }, 3000)
            slot.child.once('exit', () => {
              clearTimeout(timer)
              resolveExit()
            })
            try {
              if (slot.child.connected) {
                slot.child.send({ type: 'shutdown' })
                slot.child.disconnect()
              } else {
                slot.child.kill('SIGTERM')
              }
            } catch {
              try {
                slot.child.kill('SIGTERM')
              } catch {
                // ignore
              }
            }
          }),
      ),
    )
  }

  return results
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf8'))
  } catch {
    return null
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmpPath = `${filePath}.${process.pid}.tmp`
  writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n')
  renameSync(tmpPath, filePath)
}

/** 执行完整 typecheck 棘轮检查，返回结构化结果（供 CLI 与测试共用）。 */
export async function runTypecheckGate(options = {}) {
  const root = options.root ?? DEFAULT_ROOT
  const baselinePath = options.baselinePath ?? join(root, 'scripts', 'typecheck-baseline.json')
  const cacheDir = options.cacheDir ?? join(root, '.cache', 'typecheck')
  const tscBin = options.tscBin ?? join(root, 'node_modules', 'typescript', 'bin', 'tsc')
  const tsModulePath = join(dirname(tscBin), '..', 'lib', 'typescript.js')
  const useInProcessWorkers = options.useCli !== true && existsSync(tsModulePath)
  const update = options.update ?? false
  const force = options.force ?? false
  const noCache = options.noCache ?? (process.env.TYPECHECK_NO_CACHE === '1' || process.env.TYPECHECK_NO_CACHE === 'true')
  const limit = resolveConcurrency(options.concurrency)
  const startedAt = performance.now()

  if (!existsSync(tscBin)) {
    return {
      exitCode: 2,
      errorMessage: `[typecheck-gate] 找不到仓库内 TypeScript：${tscBin}。先 pnpm install。`,
    }
  }
  const hasApiPackage = existsSync(join(root, 'packages', 'api', 'package.json'))
  if (hasApiPackage && !existsSync(join(root, 'packages', 'api', 'lib', 'index.d.ts'))) {
    return {
      exitCode: 2,
      errorMessage: '[typecheck-gate] packages/api/lib 缺 .d.ts：基线口径要求先 `pnpm -r build` 再跑本门禁（否则 TS2307 噪音会让计数漂移）。',
    }
  }

  const configs = enumerateConfigs(root)
  const baseline = update && !existsSync(baselinePath) ? {} : JSON.parse(readFileSync(baselinePath, 'utf8'))

  const hasher = createFileHasher()
  const snapshot = buildWorkspaceSnapshot(root, hasher)
  const globalH = createHash('sha256')
  globalH.update(CACHE_SCHEMA_VERSION)
  globalH.update('\0ts=')
  globalH.update(readTypescriptVersion(tscBin, root))
  globalH.update('\0lock=')
  globalH.update(hasher.hashFile(join(root, 'pnpm-lock.yaml')) ?? 'NONE')
  globalH.update('\0')
  const globalHash = globalH.digest('hex')

  const manifestPath = join(cacheDir, 'manifest.json')
  const prevManifest = noCache ? {} : (readJsonSafe(manifestPath) ?? {})
  const nextManifest = {}

  const counts = {}
  const pending = []
  let cacheHits = 0
  let cacheMisses = 0
  let infraFailures = 0
  const infraLogs = []

  const fingerprintCtx = { root, globalHash, snapshot, hasher }
  for (const config of configs) {
    const { fingerprint, configChainHash } = computeConfigFingerprint(config, fingerprintCtx)
    const buildInfoPath = buildInfoPathFor(cacheDir, config)
    const entry = prevManifest[config]
    if (
      !noCache &&
      entry &&
      entry.fingerprint === fingerprint &&
      typeof entry.count === 'number' &&
      existsSync(buildInfoPath) &&
      verifyWatchedFiles(entry.watchedFiles, root, hasher)
    ) {
      counts[config] = entry.count
      nextManifest[config] = entry
      cacheHits += 1
    } else {
      cacheMisses += 1
      // tsconfig / extends 链变化或 --no-cache 时清理旧 .tsbuildinfo，避免编译器选项变更受旧状态干扰。
      if ((noCache || (entry && entry.configChainHash !== configChainHash)) && existsSync(buildInfoPath)) {
        rmSync(buildInfoPath, { force: true })
      }
      pending.push({ config, fingerprint, configChainHash, buildInfoPath })
    }
  }

  if (pending.length > 0) {
    // 大包优先（最长任务先行），避免 client-ui-trading / strategies 等重型配置拖长尾部。
    pending.sort((a, b) => {
      const countA = snapshot.byDir.get(a.config.split('/')[1])?.srcFileCount ?? 0
      const countB = snapshot.byDir.get(b.config.split('/')[1])?.srcFileCount ?? 0
      return countB - countA || a.config.localeCompare(b.config)
    })
    mkdirSync(cacheDir, { recursive: true })
    let runResults
    if (useInProcessWorkers) {
      runResults = await runWithTsWorkers(pending, root, tsModulePath, limit)
    } else {
      runResults = new Map()
      let cursor = 0
      const workerCount = Math.min(limit, pending.length)
      async function cliWorker() {
        while (cursor < pending.length) {
          const item = pending[cursor++]
          const res = await runTscCliAsync(item.config, {
            root,
            tscBin,
            buildInfoPath: item.buildInfoPath,
          })
          runResults.set(item.config, res)
        }
      }
      await Promise.all(Array.from({ length: workerCount }, cliWorker))
    }

    for (const item of pending) {
      const res = runResults.get(item.config) ?? {
        count: 0,
        infraError: true,
        status: 1,
        text: 'missing typecheck result',
      }
      if (res.infraError) {
        infraFailures += 1
        infraLogs.push(
          `\n[typecheck-gate] ${item.config}：tsc 异常退出（status=${res.status}），非类型诊断，需人工排查：\n${res.text.slice(0, 2000)}`,
        )
        rmSync(item.buildInfoPath, { force: true })
      } else {
        const watchedFiles = extractWatchedWorkspaceFiles(item.buildInfoPath, root, hasher)
        nextManifest[item.config] = {
          fingerprint: item.fingerprint,
          configChainHash: item.configChainHash,
          count: res.count,
          watchedFiles,
        }
      }
      counts[item.config] = res.count
    }
  }

  if (Object.keys(nextManifest).length > 0) {
    writeJsonAtomic(manifestPath, nextManifest)
  }

  const problems = []
  for (const config of configs) {
    const base = baseline[config]
    if (base === undefined) {
      problems.push(`+ ${config}：新增 tsconfig 未入基线（当前 ${counts[config]} 错）。若确认为新配置，跑 --update 纳入。`)
    } else if (counts[config] > base) {
      problems.push(`↑ ${config}：${counts[config]} > 基线 ${base}（+${counts[config] - base}）。棘轮只许降不许升。`)
    }
  }
  for (const [config, base] of Object.entries(baseline)) {
    if (!configs.includes(config)) {
      problems.push(`- ${config}：基线含已不存在的 tsconfig（基线 ${base}），跑 --update 清理。`)
    }
  }

  const elapsedMs = Math.round(performance.now() - startedAt)

  if (update) {
    const rising = configs.filter((c) => baseline[c] !== undefined && counts[c] > baseline[c])
    if (rising.length > 0 && !force) {
      return {
        exitCode: 1,
        counts,
        cacheHits,
        cacheMisses,
        infraFailures,
        infraLogs,
        elapsedMs,
        errorMessage: `[typecheck-gate] --update 拒绝写入：以下配置错误数高于现基线（升高需 --force 并在 PR 说明）：\n  ${rising.join('\n  ')}`,
      }
    }
    const next = {}
    for (const config of configs) next[config] = counts[config]
    writeFileSync(baselinePath, JSON.stringify(next, null, 2) + '\n')
    const total = Object.values(next).reduce((a, b) => a + b, 0)
    return {
      exitCode: infraFailures > 0 ? 1 : 0,
      counts,
      cacheHits,
      cacheMisses,
      infraFailures,
      infraLogs,
      elapsedMs,
      outputMessage: `[typecheck-gate] 基线已更新：scripts/typecheck-baseline.json（${configs.length} 个 tsconfig，总错误数 ${total}）`,
    }
  }

  const total = Object.values(counts).reduce((a, b) => a + b, 0)
  const baselineTotal = Object.values(baseline).reduce((a, b) => a + b, 0)
  const exitCode = problems.length > 0 || infraFailures > 0 ? 1 : 0
  return {
    exitCode,
    counts,
    problems,
    cacheHits,
    cacheMisses,
    infraFailures,
    infraLogs,
    elapsedMs,
    outputMessage: `[typecheck-gate] tsc --noEmit 完成：${configs.length} 个 tsconfig，总错误数 ${total}（基线总错误数 ${baselineTotal}；缓存命中 ${cacheHits}，重跑 ${cacheMisses}，${elapsedMs}ms）`,
  }
}

function optionValue(args, name) {
  const hit = args.find((arg) => arg.startsWith(`--${name}=`))
  return hit === undefined ? undefined : hit.slice(name.length + 3)
}

async function main() {
  const args = process.argv.slice(2)
  if (args.includes('--worker')) {
    await runWorkerLoop()
    return
  }
  const root = optionValue(args, 'root') ?? DEFAULT_ROOT
  const result = await runTypecheckGate({
    root,
    baselinePath: optionValue(args, 'baseline'),
    cacheDir: optionValue(args, 'cache-dir'),
    tscBin: optionValue(args, 'tsc-bin'),
    concurrency: optionValue(args, 'concurrency'),
    update: args.includes('--update'),
    force: args.includes('--force'),
    noCache: args.includes('--no-cache'),
  })

  for (const log of result.infraLogs ?? []) console.error(log)
  if (result.errorMessage) {
    console.error(result.errorMessage)
    process.exit(result.exitCode)
  }
  if (result.outputMessage) console.log(result.outputMessage)
  if (result.problems && result.problems.length > 0) {
    console.error(`\n[typecheck-gate] ✗ 棘轮门禁失败：\n  ${result.problems.join('\n  ')}`)
    console.error('\n  清债方式：修掉对应类型错误（错误数只许降）；清完可 `node scripts/typecheck-gate.mjs --update` 下调基线。')
  } else if (result.exitCode === 0 && !args.includes('--update')) {
    console.log('[typecheck-gate] ✓ 未超基线（棘轮通过）。')
  }
  process.exit(result.exitCode)
}

function isMainModule() {
  if (process.argv[1] === undefined) return false
  try {
    return realpathSync(process.argv[1]) === realpathSync(SCRIPT_PATH)
  } catch {
    return false
  }
}

if (isMainModule()) {
  main().catch((e) => {
    console.error('[typecheck-gate] 未捕获异常：', e)
    process.exit(2)
  })
}
