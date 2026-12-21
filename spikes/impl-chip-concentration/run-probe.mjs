#!/usr/bin/env node
// 薄入口：按分段顺序调用独立小脚本，全部导入最终构建产物 ../../packages/*/lib/。
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = path.dirname(fileURLToPath(import.meta.url))
const arg = (process.argv.find(a => a.startsWith('--part=')) || '--part=all').slice('--part='.length)
const map = { adjust: 'p1-adjust.mjs', tool: 'p2-tool.mjs', e2e: 'p3-e2e.mjs', stats: 'p4-stats.mjs' }
const order = arg === 'all' ? ['adjust', 'tool', 'e2e', 'stats'] : [arg]
for (const key of order) {
  const file = map[key]
  if (!file) { console.error('unknown --part: ' + key); process.exit(2) }
  const r = spawnSync(process.execPath, [path.join(dir, file)], { stdio: 'inherit', cwd: path.resolve(dir, '../..') })
  if (r.status !== 0) process.exit(r.status ?? 1)
}
