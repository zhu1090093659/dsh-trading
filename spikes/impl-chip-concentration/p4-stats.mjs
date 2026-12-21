import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { ChipConcentrationService } from '../../packages/kit-cn/lib/index.js'
import {
  computeStockChipConcentration,
  CHIP_PRICE_GRID_P0,
  CHIP_PRICE_GRID_DELTA,
} from '../../packages/indicators/lib/index.js'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const t0 = Date.now()
const GROUPS = [
  { name: '大盘蓝筹代表', symbols: ['600519.SH', '601318.SH', '600036.SH', '000333.SZ', '600900.SH', '601857.SH', '000858.SZ', '601398.SH'] },
  { name: '成长与高换手代表', symbols: ['300059.SZ', '300750.SZ', '002594.SZ', '600030.SH', '000725.SZ', '002230.SZ', '300308.SZ', '688981.SH'] },
]

function pearson(xs, ys) {
  const n = Math.min(xs.length, ys.length)
  if (n < 20) return null
  let mx = 0, my = 0
  for (let i = 0; i < n; i += 1) { mx += xs[i]; my += ys[i] }
  mx /= n; my /= n
  let sxy = 0, sxx = 0, syy = 0
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx, dy = ys[i] - my
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : null
}
function quantile(sorted, q) {
  if (!sorted.length) return null
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos), hi = Math.ceil(pos)
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo)
}
const r3 = v => v === null || v === undefined || !Number.isFinite(v) ? null : Number(v.toFixed(4))

function triWeights(bar) {
  const a = bar.lowQ, b = bar.highQ
  const m = new Map()
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b < a) return m
  const step = CHIP_PRICE_GRID_DELTA
  const idx = p => Math.floor(Math.log(p / CHIP_PRICE_GRID_P0) / step)
  if (b - a <= 1e-12 * a) { m.set(idx(a), 1); return m }
  let c = typeof bar.vwapRaw === 'number' && Number.isFinite(bar.vwapRaw) ? bar.vwapRaw * (bar.closeQ / bar.closeRaw) : (bar.openQ + bar.highQ + bar.lowQ + bar.closeQ) / 4
  if (!Number.isFinite(c) || c < a || c > b) c = (a + b) / 2
  const cdf = x => {
    if (x <= a) return 0
    if (x >= b) return 1
    const span = b - a
    if (c > a && x <= c) return ((x - a) * (x - a)) / (span * (c - a))
    if (b > c) return 1 - ((b - x) * (b - x)) / (span * (b - c))
    return x >= c ? 1 : 0
  }
  const price = k => CHIP_PRICE_GRID_P0 * Math.exp(k * step)
  let sum = 0
  for (let k = idx(a); k <= idx(b); k += 1) {
    const w = cdf(Math.min(price(k + 1), b)) - cdf(Math.max(price(k), a))
    if (w > 0) { m.set(k, w); sum += w }
  }
  if (sum <= 0) { m.set(idx((a + b) / 2), 1); return m }
  for (const [k, v] of m) m.set(k, v / sum)
  return m
}

function vpvr120Conc70(windowBars) {
  const mass = new Map()
  let totVol = 0
  for (const b of windowBars) {
    const v = Number.isFinite(b.volumeShares) && b.volumeShares > 0 ? b.volumeShares : 0
    totVol += v
    const tw = triWeights(b)
    for (const [k, w] of tw) mass.set(k, (mass.get(k) || 0) + w * v)
  }
  if (totVol <= 0) return null
  const keys = [...mass.keys()].sort((x, y) => x - y)
  const price = k => CHIP_PRICE_GRID_P0 * Math.exp((k + 0.5) * CHIP_PRICE_GRID_DELTA)
  let cum = 0, p15 = null, p85 = null
  for (const k of keys) {
    cum += mass.get(k)
    if (p15 === null && cum >= totVol * 0.15) p15 = price(k)
    if (p85 === null && cum >= totVol * 0.85) { p85 = price(k); break }
  }
  if (p15 === null || p85 === null || p15 + p85 === 0) return null
  return ((p85 - p15) / (p85 + p15)) * 100
}

function toStockInput(b) {
  return {
    date: Date.parse(b.date + 'T00:00:00Z'),
    openQ: b.openQ, highQ: b.highQ, lowQ: b.lowQ, closeQ: b.closeQ, closeRaw: b.closeRaw,
    volumeShares: b.volumeShares,
    ...(b.vwapRaw !== undefined ? { vwapRaw: b.vwapRaw } : {}),
    ...(b.turnoverRate !== undefined ? { turnoverRate: b.turnoverRate } : {}),
  }
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chip-spike-stats-'))
const out = { runAt: new Date().toISOString(), head: execSync('git rev-parse HEAD').toString().trim(), durationSec: 0, groups: [], rows: [], tempDirRemoved: false }
let md = ''
try {
  for (const g of GROUPS) {
    const gOut = { name: g.name, items: [] }
    for (const symbol of g.symbols) {
      try {
        const opts = { rootDir: tmpDir, timeoutMs: 20000 }
        const svc = new ChipConcentrationService(opts)
        const h = await svc.getChipConcentration(symbol)
        if (h.status !== 'ready' || !h.mode) throw new Error('unexpected status ' + h.status)
        const code6 = symbol.slice(0, 6)
        const cached = await svc.cache.readKlines(code6, h.source)
        const barByDate = new Map((cached?.bars || []).map(b => [Date.parse(b.date + 'T00:00:00Z'), b]))
        const formal = h.points.filter(p => p.conc70 > 0 && barByDate.has(p.date)).slice(-501)
        const turn = [], ma20 = [], c70 = [], c90 = [], vpvr = []
        for (let i = 0; i < formal.length; i += 1) {
          const p = formal[i]
          const b = barByDate.get(p.date)
          const t = typeof b.turnoverRate === 'number' ? b.turnoverRate : 0
          turn.push(t); c70.push(p.conc70); c90.push(p.conc90)
          const start = Math.max(0, i - 19)
          let ts = 0, cnt = 0
          for (let j = start; j <= i; j += 1) { const tb = formal[j] && barByDate.get(formal[j].date); if (tb && typeof tb.turnoverRate === 'number') { ts += tb.turnoverRate; cnt += 1 } }
          ma20.push(cnt > 0 ? ts / cnt : t)
          const wStart = Math.max(0, i - 119)
          const win = formal.slice(wStart, i + 1).map(q => barByDate.get(q.date)).filter(Boolean)
          vpvr.push(win.length > 0 ? vpvr120Conc70(win) : null)
        }
        const tailN = 500
        const sl = arr => arr.slice(Math.max(0, arr.length - tailN))
        const vpIdx = vpvr.map((v, i) => v !== null ? i : -1).filter(i => i >= 0).slice(-tailN)
        const modelV = vpIdx.map(i => c70[i]), vpVal = vpIdx.map(i => vpvr[i])
        // 120 日窗口截断基线：最后 120 个正式点日期逐点用近 120 根重算（warmupDays=0）
        const fullInputs = formal.map(q => toStockInput(barByDate.get(q.date)))
        const diffs = []
        for (let i = Math.max(0, formal.length - 120); i < formal.length; i += 1) {
          const winIn = fullInputs.slice(Math.max(0, i - 119), i + 1)
          const pts = computeStockChipConcentration(winIn, { warmupDays: 0 })
          const lp = pts[pts.length - 1]
          if (lp) diffs.push(Math.abs(c70[i] - lp.conc70))
        }
        diffs.sort((a, b) => a - b)
        const row = {
          symbol, group: g.name, source: h.source, sampleN: vpIdx.length,
          latestConc70: r3(c70[c70.length - 1]), latestConc90: r3(c90[c90.length - 1]),
          corrTurn: r3(pearson(sl(turn), sl(c70))), corrMa20Turn: r3(pearson(sl(ma20), sl(c70))), corrVpvr120: r3(pearson(modelV, vpVal)),
          absDiff120WinMedian: r3(quantile(diffs, 0.5)), absDiff120WinP90: r3(quantile(diffs, 0.9)),
        }
        out.rows.push(row)
        gOut.items.push(row)
      } catch (err) {
        out.rows.push({ symbol, group: g.name, error: String(err && err.message || err).slice(0, 200) })
      }
    }
    out.groups.push(gOut)
  }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
  out.tempDirRemoved = !fs.existsSync(tmpDir)
  out.durationSec = Number(((Date.now() - t0) / 1000).toFixed(1))
}

const valid = out.rows.filter(r => !r.error)
const cs70 = valid.map(r => r.latestConc70).sort((a, b) => a - b)
const cs90 = valid.map(r => r.latestConc90).sort((a, b) => a - b)
const med = arr => { const s = arr.filter(v => typeof v === 'number').sort((a, b) => a - b); return r3(quantile(s, 0.5)) }
const groupStats = out.groups.map(g => ({
  name: g.name, n: g.items.length,
  medianCorrTurn: med(g.items.map(r => r.corrTurn)), medianCorrMa20Turn: med(g.items.map(r => r.corrMa20Turn)), medianCorrVpvr120: med(g.items.map(r => r.corrVpvr120)),
  medianOfAbsDiff120WinMedian: med(g.items.map(r => r.absDiff120WinMedian)), medianOfAbsDiff120WinP90: med(g.items.map(r => r.absDiff120WinP90)),
}))
out.summary = { validN: valid.length, totalN: out.rows.length, cross70: [r3(quantile(cs70, 0)), r3(quantile(cs70, 0.25)), r3(quantile(cs70, 0.5)), r3(quantile(cs70, 0.75)), r3(quantile(cs70, 1))], cross90: [r3(quantile(cs90, 0)), r3(quantile(cs90, 0.25)), r3(quantile(cs90, 0.5)), r3(quantile(cs90, 0.75)), r3(quantile(cs90, 1))], groupStats }
fs.writeFileSync(path.join(DIR, 'p4-stats.json'), JSON.stringify(out, null, 1))

const L = ['## 4. 截面分布、换手率相关性与基线对照', '']
L.push('- 运行时间：' + out.runAt + '；HEAD：`' + out.head + '`；耗时 ' + out.durationSec + 's；临时目录已清理：' + out.tempDirRemoved + '。')
L.push('- 样本口径：固定分组清单（8 只大盘蓝筹代表 + 8 只成长/高换手代表，非宣称指数成分抽样），每标的取最近最多 500 个正式交易日计算 Pearson 相关系数；全部通过生产 `ChipConcentrationService` 同源取数。')
L.push('- 截面 C70 min/p25/p50/p75/max（%）：`' + JSON.stringify(out.summary.cross70) + '`；截面 C90（%）：`' + JSON.stringify(out.summary.cross90) + '`（有效样本 ' + valid.length + '/' + out.rows.length + '）。', '')
L.push('| 标的 | 分组 | source | 样本天数 | 最新 C70/C90 | corr(C70,日换手) | corr(C70,20日均换手) | corr(C70,120日无衰减VPVR) | 全历史vs120日窗|ΔC70|中位 | |ΔC70| p90 |', '|---|---|---|---|---|---|---|---|---|---|')
for (const r of out.rows) {
  if (r.error) { L.push('| ' + r.symbol + ' | ' + r.group + ' | 取数失败 | - | - | - | - | - | `' + r.error + '` | - |'); continue }
  L.push('| ' + r.symbol + ' | ' + r.group + ' | ' + r.source + ' | ' + r.sampleN + ' | ' + r.latestConc70 + ' / ' + r.latestConc90 + ' | ' + r.corrTurn + ' | ' + r.corrMa20Turn + ' | ' + r.corrVpvr120 + ' | ' + r.absDiff120WinMedian + ' | ' + r.absDiff120WinP90 + ' |')
}
L.push('', '分组汇总（各组内中位数）：', '', '| 分组 | 有效数 | 日换手相关中位 | 20日均换手相关中位 | 120日VPVR相关中位 | 与120日窗|ΔC70|中位的中位 | p90的中位 |', '|---|---|---|---|---|---|---|')
for (const g of groupStats) L.push('| ' + g.name + ' | ' + g.n + ' | ' + g.medianCorrTurn + ' | ' + g.medianCorrMa20Turn + ' | ' + g.medianCorrVpvr120 + ' | ' + g.medianOfAbsDiff120WinMedian + ' | ' + g.medianOfAbsDiff120WinP90 + ' |')
L.push('', '- 判读纪律：相关系数衡量线性同步程度，不直接证明涨跌预测力；若 C70 与日换手/VPVR 高相关，说明成本集中度部分反映换手结构，解读时需结合价格位置；120 日窗基线用同引擎 warmupDays=0 在近 120 根重算，衡量硬截断丢弃旧筹码的影响。')

const mdPath = path.join(DIR, 'EVIDENCE.md')
const body = fs.readFileSync(mdPath, 'utf8')
const startTag = '<!-- S4_START -->', endTag = '<!-- S4_END -->'
const i = body.indexOf(startTag), j = body.indexOf(endTag)
const block = startTag + '\n' + L.join('\n') + '\n' + endTag
fs.writeFileSync(mdPath, i >= 0 && j > i ? body.slice(0, i) + block + body.slice(j + endTag.length) : body + '\n' + block + '\n')
console.log(JSON.stringify({ validN: out.summary.validN, totalN: out.summary.totalN, summary: out.summary, tempRemoved: out.tempDirRemoved, durationSec: out.durationSec }))
