#!/usr/bin/env node
/**
 * 拓扑感知 + 内容哈希缓存 + 持久 worker 池的 workspace 构建入口。
 *
 * 定位：替换根 `pnpm build` 的 `pnpm sync:skills && pnpm -r build` 串行/低并发冷启动路径，
 * 同时保持各包 `package.json` 的 `build` 脚本与 `pnpm -r build`（CI 矩阵）完全兼容。
 *
 * 正确性不变量：
 *   1. 输入哈希为纯 SHA-256 内容哈希（不信赖 mtime）：覆盖根构建/TS 配置、lockfile、
 *      工具版本、NODE_ENV、包自身 `package.json` / `tsconfig*.json` / `tsdown*` /
 *      `cordis.patch.yml` / `src/**` / `assets/**`，以及全部上游 workspace 依赖的
 *      输入哈希与 `lib/**` 产物哈希（含 `.d.ts` 与 `.js`）。
 *   2. 缓存命中不仅校验 `inputHash`，还校验当前磁盘上本包 `lib/**` 的 `outputHash`
 *      非空且与上次落盘一致——手动删除或篡改 `lib/` 会自动触发重建。
 *   3. 11 个含浏览器半的包严格按 `tsdown.config.ts`（清空并构建 node 半）→
 *      `tsdown.client.config.mjs`（`clean: false` 追加 `lib/client.js`）顺序在同一次
 *      包任务内串行执行。
 *   4. 任何子任务失败即 fail-closed 退出 1，失败包绝不写入缓存清单，且全部 worker
 *      进程在退出前可靠回收（零孤儿进程）。
 *
 * 用法：
 *   node scripts/cached-build.mjs
 *   node scripts/cached-build.mjs --no-cache
 *   node scripts/cached-build.mjs --only=api,base
 *   node scripts/cached-build.mjs --root=<dir> --cache-dir=<dir> --no-sync-skills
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
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const DEFAULT_ROOT = join(dirname(SCRIPT_PATH), '..')
const CACHE_SCHEMA_VERSION = 'cached-build-v1'

const ROOT_CONFIG_FILES = [
  'tsconfig.base.json',
  'tsconfig.package.json',
  'tsdown.package.config.ts',
  'tsdown.client.preset.mjs',
  'tsdown.client.package.buffer.mjs',
  'tsdown.client.package.string.mjs',
  'pnpm-lock.yaml',
]

const SKILL_TARGET_PACKAGES = [
  'kit-crypto',
  'kit-us',
  'kit-cn',
  'kit-hk',
  'kit-futures',
  'kit-global',
  'base',
]

const SKIP_WALK_DIRS = new Set(['node_modules', '.git', '.coverage', 'coverage', '.cache'])

/** 持久构建 worker 模式：只加载一次 tsdown，按序构建分配到的包。 */
async function runWorkerLoop() {
  let tsdownModule = null
  async function getTsdown() {
    if (tsdownModule === null) tsdownModule = await import('tsdown')
    return tsdownModule
  }

  process.on('message', async (msg) => {
    if (!msg || typeof msg !== 'object') return
    if (msg.type === 'shutdown') {
      process.exit(0)
      return
    }
    if (msg.type !== 'build') return
    const { id, pkgDir, configs, buildScript, customCommand } = msg
    try {
      process.chdir(pkgDir)
      if (customCommand) {
        await execShellScript(buildScript, pkgDir)
      } else {
        const { build } = await getTsdown()
        for (const cfg of configs) {
          await build({
            cwd: pkgDir,
            config: join(pkgDir, cfg),
            logLevel: 'error',
          })
        }
      }
      process.send?.({ type: 'done', id, ok: true })
    } catch (err) {
      const detail = err instanceof Error ? (err.stack ?? err.message) : String(err)
      process.send?.({ type: 'done', id, ok: false, error: detail })
    }
  })
}

function execShellScript(command, cwd) {
  return new Promise((resolve, reject) => {
    const shell = process.platform === 'win32' ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh'
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', command] : ['-c', command]
    execFile(shell, args, { cwd, env: process.env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${err.message}\n${stdout}${stderr}`))
      } else {
        resolve()
      }
    })
  })
}

function execNodeScript(scriptPath, cwd) {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, [scriptPath], { cwd, env: process.env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error(`${err.message}\n${stdout}${stderr}`))
      } else {
        resolve({ stdout, stderr })
      }
    })
  })
}

/** 递归收集目录下所有文件的相对路径（按 POSIX 字典序排列）。 */
function collectFilesSorted(baseDir, currentDir = baseDir, out = [], options = {}) {
  if (!existsSync(currentDir)) return out
  const entries = readdirSync(currentDir).sort()
  for (const name of entries) {
    if (options.skipDotfiles && name.startsWith('.')) continue
    if (SKIP_WALK_DIRS.has(name)) continue
    const full = join(currentDir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      collectFilesSorted(baseDir, full, out, options)
    } else if (st.isFile()) {
      out.push({ full, rel: relative(baseDir, full).split(sep).join('/') })
    }
  }
  return out
}

/** 计算目录内全部文件的内容哈希；目录不存在或无文件返回 null。 */
export function computeDirHash(dir, options = {}) {
  if (!existsSync(dir)) return null
  const files = collectFilesSorted(dir, dir, [], options)
  if (files.length === 0) return null
  const h = createHash('sha256')
  for (const f of files) {
    h.update('F\0')
    h.update(f.rel)
    h.update('\0')
    h.update(readFileSync(f.full))
    h.update('\0')
  }
  return h.digest('hex')
}

function hashFileInto(h, label, filePath) {
  h.update('FILE\0')
  h.update(label)
  h.update('\0')
  if (!existsSync(filePath)) {
    h.update('MISSING\0')
    return
  }
  h.update(readFileSync(filePath))
  h.update('\0')
}

function readPackageVersion(root, pkgName) {
  const pkgPath = join(root, 'node_modules', pkgName, 'package.json')
  if (!existsSync(pkgPath)) return 'unknown'
  try {
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? 'unknown'
  } catch {
    return 'unknown'
  }
}

/** 计算全仓共享上下文哈希（工具版本 + NODE_ENV + 根构建/TS 配置 + lockfile）。 */
export function computeGlobalHash(root, env = process.env) {
  const h = createHash('sha256')
  h.update(CACHE_SCHEMA_VERSION)
  h.update('\0')
  h.update(`node_env=${env.NODE_ENV ?? 'production'}\0`)
  for (const tool of ['tsdown', 'typescript', 'lightningcss']) {
    h.update(`${tool}=${readPackageVersion(root, tool)}\0`)
  }
  for (const rel of ROOT_CONFIG_FILES) {
    hashFileInto(h, rel, join(root, rel))
  }
  return h.digest('hex')
}

/** 解析包的 build 命令：识别标准 tsdown 单/双配置，其余回退 shell 执行。 */
function parseBuildSpec(pkgDir, buildScript) {
  const normalized = buildScript.trim()
  if (normalized === 'tsdown' && existsSync(join(pkgDir, 'tsdown.config.ts'))) {
    return { customCommand: false, configs: ['tsdown.config.ts'] }
  }
  if (
    normalized === 'tsdown && tsdown --config tsdown.client.config.mjs' &&
    existsSync(join(pkgDir, 'tsdown.config.ts')) &&
    existsSync(join(pkgDir, 'tsdown.client.config.mjs'))
  ) {
    return { customCommand: false, configs: ['tsdown.config.ts', 'tsdown.client.config.mjs'] }
  }
  return { customCommand: true, configs: [] }
}

/** 发现 packages/* 下全部带 build 脚本的 workspace 包与依赖 DAG。 */
export function discoverWorkspacePackages(root) {
  const packagesDir = join(root, 'packages')
  if (!existsSync(packagesDir)) return new Map()
  const raw = []
  const byName = new Map()

  for (const dirName of readdirSync(packagesDir).sort()) {
    const dir = join(packagesDir, dirName)
    const pkgPath = join(dir, 'package.json')
    if (!existsSync(pkgPath)) continue
    const pkgJson = JSON.parse(readFileSync(pkgPath, 'utf8'))
    const name = pkgJson.name ?? dirName
    const entry = {
      dirName,
      dir,
      name,
      pkgJson,
      buildScript: typeof pkgJson.scripts?.build === 'string' ? pkgJson.scripts.build : null,
      deps: [],
    }
    raw.push(entry)
    byName.set(name, entry)
  }

  for (const entry of raw) {
    const depNames = new Set()
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const bag = entry.pkgJson[field]
      if (!bag || typeof bag !== 'object') continue
      for (const depName of Object.keys(bag)) {
        if (depName !== entry.name && byName.has(depName)) {
          depNames.add(depName)
        }
      }
    }
    entry.deps = [...depNames].sort()
  }

  // 只返回有 build 脚本的包，同时保留其对同仓 build 包的依赖边。
  const buildable = new Map()
  for (const entry of raw) {
    if (entry.buildScript === null) continue
    const spec = parseBuildSpec(entry.dir, entry.buildScript)
    buildable.set(entry.name, {
      ...entry,
      ...spec,
      deps: entry.deps.filter((d) => byName.get(d)?.buildScript !== null),
      allWorkspaceDeps: entry.deps,
    })
  }

  // 环检测（fail-closed）
  validateAcyclic(buildable)
  return buildable
}

function validateAcyclic(packagesMap) {
  const state = new Map() // 0=unvisited, 1=visiting, 2=done
  function visit(name, trail) {
    const s = state.get(name) ?? 0
    if (s === 2) return
    if (s === 1) {
      throw new Error(`workspace dependency cycle detected: ${[...trail, name].join(' -> ')}`)
    }
    state.set(name, 1)
    const pkg = packagesMap.get(name)
    if (pkg) {
      for (const dep of pkg.deps) {
        if (packagesMap.has(dep)) visit(dep, [...trail, name])
      }
    }
    state.set(name, 2)
  }
  for (const name of packagesMap.keys()) visit(name, [])
}

/** 计算单个包的完整输入内容哈希（含上游 workspace 依赖的输入与 lib/** 产物哈希）。 */
export function computePackageInputHash(pkg, globalHash, upstreamStates, root) {
  const h = createHash('sha256')
  h.update('PKG\0')
  h.update(pkg.name)
  h.update('\0')
  h.update(globalHash)
  h.update('\0')

  // 1. package.json / cordis.patch.yml / tsconfig*.json / tsdown*
  hashFileInto(h, 'package.json', join(pkg.dir, 'package.json'))
  hashFileInto(h, 'cordis.patch.yml', join(pkg.dir, 'cordis.patch.yml'))

  const rootEntries = readdirSync(pkg.dir).sort()
  for (const entry of rootEntries) {
    if (/^tsconfig[^/]*\.json$/.test(entry) || /^tsdown[^/]*\.(?:[cm]?[jt]s)$/.test(entry)) {
      hashFileInto(h, entry, join(pkg.dir, entry))
    }
  }

  // 2. src/** 与 assets/** 完整内容哈希
  h.update('SRC\0')
  h.update(computeDirHash(join(pkg.dir, 'src')) ?? 'EMPTY')
  h.update('\0ASSETS\0')
  h.update(computeDirHash(join(pkg.dir, 'assets')) ?? 'EMPTY')
  h.update('\0')

  // 3. 上游 workspace 依赖（输入哈希 + lib/** 产物哈希 + package.json）
  for (const depName of pkg.allWorkspaceDeps ?? pkg.deps) {
    const up = upstreamStates.get(depName)
    h.update('DEP\0')
    h.update(depName)
    h.update('\0')
    if (up) {
      h.update(up.inputHash ?? 'NONE')
      h.update('\0')
      h.update(up.outputHash ?? 'NONE')
      h.update('\0')
    } else {
      // 无 build 脚本的同仓依赖（若有）：仍哈希其 package.json 与 lib/**
      const depDirName = depName.replace(/^@[^/]+\//, '')
      const depDir = join(root, 'packages', depDirName)
      hashFileInto(h, `${depName}/package.json`, join(depDir, 'package.json'))
      h.update(computeDirHash(join(depDir, 'lib')) ?? 'EMPTY')
      h.update('\0')
    }
  }

  return h.digest('hex')
}

function computeSyncSkillsHash(root) {
  const h = createHash('sha256')
  h.update(CACHE_SCHEMA_VERSION)
  h.update('\0sync-skills\0')
  hashFileInto(h, 'scripts/sync-skills.mjs', join(root, 'scripts', 'sync-skills.mjs'))
  h.update('AGENTS_SKILLS\0')
  h.update(computeDirHash(join(root, '.agents', 'skills'), { skipDotfiles: true }) ?? 'EMPTY')
  h.update('\0TARGETS\0')
  for (const pkg of SKILL_TARGET_PACKAGES) {
    h.update(pkg)
    h.update('\0')
    h.update(computeDirHash(join(root, 'packages', pkg, 'assets', 'skills')) ?? 'EMPTY')
    h.update('\0')
  }
  return h.digest('hex')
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

function resolveConcurrency(override) {
  if (override !== undefined && override !== null) {
    const n = Number(override)
    if (Number.isInteger(n) && n >= 1) return n
  }
  const envVal = process.env.BUILD_CONCURRENCY
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal)
    if (Number.isInteger(n) && n >= 1) return n
  }
  const cpus = os.availableParallelism?.() ?? os.cpus().length
  const memCap = Math.max(2, Math.floor(os.totalmem() / (1024 * 1024 * 1024)))
  return Math.max(1, Math.min(cpus, memCap, 16))
}

async function runCachedSyncSkills(root, cacheDir, noCache) {
  const scriptPath = join(root, 'scripts', 'sync-skills.mjs')
  if (!existsSync(scriptPath)) return { ran: false, skipped: true }
  const cacheFile = join(cacheDir, 'sync-skills.json')
  const beforeHash = computeSyncSkillsHash(root)
  const cached = readJsonSafe(cacheFile)
  if (!noCache && cached?.hash === beforeHash) {
    return { ran: false, skipped: false }
  }
  await execNodeScript(scriptPath, root)
  const afterHash = computeSyncSkillsHash(root)
  writeJsonAtomic(cacheFile, { hash: afterHash })
  return { ran: true, skipped: false }
}

/** 展开 --only 子集，自动包含其全部上游 workspace 依赖。 */
function filterWithTransitiveDeps(allPackages, onlyList) {
  if (onlyList === null) return allPackages
  const byDir = new Map()
  for (const pkg of allPackages.values()) byDir.set(pkg.dirName, pkg.name)

  const needed = new Set()
  const stack = []
  for (const token of onlyList) {
    const resolved = allPackages.has(token) ? token : byDir.get(token)
    if (!resolved) {
      throw new Error(`unknown package in --only: ${token}`)
    }
    stack.push(resolved)
  }
  while (stack.length > 0) {
    const cur = stack.pop()
    if (needed.has(cur)) continue
    needed.add(cur)
    const pkg = allPackages.get(cur)
    for (const dep of pkg.deps) {
      if (allPackages.has(dep) && !needed.has(dep)) stack.push(dep)
    }
  }
  const subset = new Map()
  for (const name of [...needed].sort()) {
    const pkg = allPackages.get(name)
    subset.set(name, { ...pkg, deps: pkg.deps.filter((d) => needed.has(d)) })
  }
  return subset
}

/** 构建持久 worker 池，延迟启动，确保全部退出零残留。 */
function createWorkerPool(maxWorkers) {
  const workers = []
  const idle = []
  const pending = new Map()
  let nextId = 1
  let closed = false

  function spawnWorker() {
    const child = fork(SCRIPT_PATH, ['--worker'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: process.env,
    })
    let stderrBuf = ''
    child.stderr?.on('data', (chunk) => {
      stderrBuf += String(chunk)
    })
    const slot = { child, busy: false, currentJobId: null }
    workers.push(slot)

    child.on('message', (msg) => {
      if (!msg || msg.type !== 'done') return
      const job = pending.get(msg.id)
      if (!job) return
      pending.delete(msg.id)
      slot.busy = false
      slot.currentJobId = null
      if (!closed) idle.push(slot)
      if (msg.ok) {
        job.resolve()
      } else {
        job.reject(new Error(msg.error ?? 'tsdown worker failed'))
      }
      job.onSlotFree?.()
    })

    child.on('exit', (code, signal) => {
      const jobId = slot.currentJobId
      if (jobId !== null && pending.has(jobId)) {
        const job = pending.get(jobId)
        pending.delete(jobId)
        slot.busy = false
        slot.currentJobId = null
        job.reject(new Error(`build worker exited unexpectedly (code=${code}, signal=${signal})\n${stderrBuf}`))
        job.onSlotFree?.()
      }
    })

    return slot
  }

  function acquireSlot() {
    while (idle.length > 0) {
      const slot = idle.pop()
      if (slot.child.connected && !slot.child.killed) return slot
    }
    if (workers.length < maxWorkers) return spawnWorker()
    return null
  }

  function runJob(pkg, onSlotFree) {
    const slot = acquireSlot()
    if (!slot) return null
    slot.busy = true
    const id = nextId++
    slot.currentJobId = id
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, onSlotFree })
      slot.child.send({
        type: 'build',
        id,
        pkgDir: pkg.dir,
        configs: pkg.configs,
        buildScript: pkg.buildScript,
        customCommand: pkg.customCommand,
      })
    })
  }

  async function shutdown() {
    closed = true
    await Promise.all(
      workers.map(
        (slot) =>
          new Promise((resolve) => {
            if (slot.child.exitCode !== null || slot.child.signalCode !== null) {
              resolve()
              return
            }
            const timer = setTimeout(() => {
              try {
                slot.child.kill('SIGKILL')
              } catch {
                // ignore
              }
              resolve()
            }, 3000)
            slot.child.once('exit', () => {
              clearTimeout(timer)
              resolve()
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

  return { runJob, shutdown, getWorkerCount: () => workers.length }
}

/** 执行完整缓存构建，返回统计与每包决策（供 CLI 与单测共用）。 */
export async function runCachedBuild(options = {}) {
  const startedAt = performance.now()
  const root = options.root ?? DEFAULT_ROOT
  const cacheDir = options.cacheDir ?? join(root, '.cache', 'build')
  const noCache = options.noCache ?? (process.env.BUILD_NO_CACHE === '1' || process.env.BUILD_NO_CACHE === 'true')
  const skipSyncSkills = options.noSyncSkills ?? false
  const only = options.only ?? null
  const concurrency = resolveConcurrency(options.concurrency)

  let syncSkills = { ran: false, skipped: true }
  if (!skipSyncSkills) {
    syncSkills = await runCachedSyncSkills(root, cacheDir, noCache)
  }

  const allPackages = discoverWorkspacePackages(root)
  const packages = filterWithTransitiveDeps(allPackages, only)
  const globalHash = computeGlobalHash(root, options.env ?? process.env)
  const manifestPath = join(cacheDir, 'manifest.json')
  const prevManifest = readJsonSafe(manifestPath) ?? {}
  const nextManifest = { ...prevManifest }

  // 构造动态拓扑 DAG + 关键路径高度（优先调度阻塞最多下游层的包）
  const inDegree = new Map()
  const dependents = new Map()
  for (const [name, pkg] of packages) {
    inDegree.set(name, pkg.deps.length)
    for (const dep of pkg.deps) {
      if (!dependents.has(dep)) dependents.set(dep, [])
      dependents.get(dep).push(name)
    }
  }

  const heightMemo = new Map()
  function criticalHeight(name) {
    if (heightMemo.has(name)) return heightMemo.get(name)
    const outs = dependents.get(name) ?? []
    const h = outs.length === 0 ? 0 : 1 + Math.max(...outs.map(criticalHeight))
    heightMemo.set(name, h)
    return h
  }
  for (const name of packages.keys()) criticalHeight(name)

  const priorityOf = (name) => (heightMemo.get(name) ?? 0) * 1000 + (dependents.get(name)?.length ?? 0)
  const comparePriority = (a, b) => priorityOf(b) - priorityOf(a) || a.localeCompare(b)

  const readyCheck = []
  for (const [name, deg] of inDegree) {
    if (deg === 0) readyCheck.push(name)
  }
  readyCheck.sort(comparePriority)

  const pkgStates = new Map() // name -> { inputHash, outputHash }
  const built = []
  const cached = []
  const errors = []
  const buildQueue = []
  const pool = createWorkerPool(concurrency)
  let inFlight = 0
  let finished = 0
  const total = packages.size

  function onPackageReady(name, state) {
    pkgStates.set(name, state)
    finished += 1
    const outs = dependents.get(name) ?? []
    for (const child of outs) {
      const nextDeg = inDegree.get(child) - 1
      inDegree.set(child, nextDeg)
      if (nextDeg === 0) readyCheck.push(child)
    }
  }

  try {
    await new Promise((resolveAll) => {
      function pump() {
        // 优先消耗已就绪节点：缓存命中零开销推进，未命中入 buildQueue
        while (readyCheck.length > 0 && errors.length === 0) {
          const name = readyCheck.shift()
          const pkg = packages.get(name)
          const inputHash = computePackageInputHash(pkg, globalHash, pkgStates, root)
          const prev = prevManifest[name]
          if (!noCache && prev && prev.inputHash === inputHash) {
            const currentOutputHash = computeDirHash(join(pkg.dir, 'lib'))
            if (currentOutputHash !== null && currentOutputHash === prev.outputHash) {
              cached.push(pkg.dirName)
              onPackageReady(name, { inputHash, outputHash: currentOutputHash })
              continue
            }
          }
          buildQueue.push({ pkg, inputHash })
        }
        if (buildQueue.length > 1) {
          buildQueue.sort((a, b) => comparePriority(a.pkg.name, b.pkg.name))
        }

        // 将脏包分发给 worker 池
        while (buildQueue.length > 0 && errors.length === 0) {
          const item = buildQueue[0]
          const promise = pool.runJob(item.pkg, () => pump())
          if (promise === null) break
          buildQueue.shift()
          inFlight += 1
          promise
            .then(() => {
              inFlight -= 1
              const outputHash = computeDirHash(join(item.pkg.dir, 'lib'))
              nextManifest[item.pkg.name] = { inputHash: item.inputHash, outputHash }
              built.push(item.pkg.dirName)
              onPackageReady(item.pkg.name, { inputHash: item.inputHash, outputHash })
              pump()
            })
            .catch((err) => {
              inFlight -= 1
              // 失败包绝不保留旧缓存，防下次误命中
              delete nextManifest[item.pkg.name]
              errors.push({ package: item.pkg.dirName, error: err instanceof Error ? err.message : String(err) })
              pump()
            })
        }

        if (inFlight === 0 && (finished === total || errors.length > 0)) {
          resolveAll()
        }
      }
      pump()
    })
  } finally {
    await pool.shutdown()
  }

  // 只清理已不存在包的陈旧清单键（仅全量构建时）
  if (only === null && errors.length === 0) {
    for (const key of Object.keys(nextManifest)) {
      if (!allPackages.has(key)) delete nextManifest[key]
    }
  }
  writeJsonAtomic(manifestPath, nextManifest)

  const elapsedMs = Math.round(performance.now() - startedAt)
  return {
    ok: errors.length === 0,
    total,
    built: built.sort(),
    cached: cached.sort(),
    errors,
    syncSkills,
    workersUsed: pool.getWorkerCount(),
    elapsedMs,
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

  const onlyRaw = optionValue(args, 'only')
  const result = await runCachedBuild({
    root: optionValue(args, 'root') ?? DEFAULT_ROOT,
    cacheDir: optionValue(args, 'cache-dir'),
    noCache: args.includes('--no-cache'),
    noSyncSkills: args.includes('--no-sync-skills'),
    only: onlyRaw === undefined ? null : onlyRaw.split(',').map((s) => s.trim()).filter(Boolean),
    concurrency: optionValue(args, 'concurrency'),
  })

  const skillNote = result.syncSkills.skipped
    ? ''
    : result.syncSkills.ran
      ? ', sync:skills=ran'
      : ', sync:skills=cached'

  if (!result.ok) {
    for (const e of result.errors) {
      process.stderr.write(`[cached-build] FAIL ${e.package}:\n${e.error}\n`)
    }
    process.stderr.write(
      `[cached-build] failed (${result.errors.length} error(s), ${result.built.length} built, ${result.cached.length} cached in ${result.elapsedMs}ms)\n`,
    )
    process.exit(1)
  }

  process.stdout.write(
    `[cached-build] ${result.total} packages: ${result.built.length} built, ${result.cached.length} cached${skillNote} (${result.elapsedMs}ms)\n`,
  )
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
  main().catch((err) => {
    process.stderr.write(`[cached-build] uncaught error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`)
    process.exit(1)
  })
}
