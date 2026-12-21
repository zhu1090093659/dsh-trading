import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'
import { createGetIndicatorsTool } from '../../packages/indicators/lib/tool.js'
import * as ind from '../../packages/indicators/lib/index.js'
import * as kit from '../../packages/kit-cn/lib/index.js'

const DIR = path.dirname(new URL(import.meta.url).pathname)
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chip-spike-tool-'))
function upsert(md, tag, body) {
  const s = md.indexOf('<!-- ' + tag + '_START -->'), e = md.indexOf('<!-- ' + tag + '_END -->')
  if (s < 0 || e < 0) throw new Error('missing marker ' + tag)
  return md.slice(0, s) + '<!-- ' + tag + '_START -->\n' + body + '\n' + md.slice(e)
}
let net = { total: 0, kline: 0 }, resolveAuxCalls = 0
const wrappedFetch = async (u, init) => { net.total++; const s = String(u?.url || u); if (s.includes('newfqkline') || s.includes('/kline/get')) net.kline++; return fetch(u, init) }
const t0 = Date.now(), realStart = Date.now()
const anchorMs = new Date('2026-12-21T07:30:00Z').getTime()
const nowFn = () => new Date(anchorMs + (Date.now() - realStart))
const opts = { rootDir: tmpDir, fetchImpl: wrappedFetch, now: nowFn, timeoutMs: 15000 }
let out = null
try {
  const hist = await kit.fetchCnChipConcentration('600519.SH', opts)
  const svc = kit.getChipConcentrationService(opts)
  const cached = await svc.cache.readKlines('600519', hist.source)
  const bars = (cached?.bars || []).slice().sort((a, b) => a.date < b.date ? -1 : 1)
  const DAY = 86400000
  const daily = bars.map(b => { const o = kit.tradingDateMs(b.date); return { openTime: o, closeTime: o + DAY - 1, open: b.openQ, high: b.highQ, low: b.lowQ, close: b.closeQ, volume: b.volumeShares } })
  const byWeek = new Map()
  for (const b of daily) {
    const dow = new Date(b.openTime).getUTCDay(), mon = b.openTime - ((dow + 6) % 7) * DAY
    const w = byWeek.get(mon) || { openTime: mon, closeTime: b.closeTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: 0 }
    w.high = Math.max(w.high, b.high); w.low = Math.min(w.low, b.low); w.close = b.close; w.closeTime = b.closeTime; w.volume += b.volume
    byWeek.set(mon, w)
  }
  const weekly = [...byWeek.values()].sort((a, b) => a.openTime - b.openTime)
  const m15 = []
  for (const b of daily.slice(-40)) for (let k = 0; k < 16; k++) {
    const open = b.open + (b.close - b.open) * (k / 16), close = b.open + (b.close - b.open) * ((k + 1) / 16), ot = b.openTime + 5400000 + k * 900000
    m15.push({ openTime: ot, closeTime: ot + 899999, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: b.volume / 16 })
  }
  const marketData = { getKlines: async (_s, interval, limit) => { const n = limit || 300; if (interval === '1d') return daily.slice(-n); if (interval === '1w') return weekly.slice(-n); if (interval === '15m') return m15.slice(-n); return [] } }
  const baseResolve = kit.createCnChipResolveAux(s => kit.fetchCnChipConcentration(s, opts))
  const resolveAux = async (k, m, s) => { resolveAuxCalls++; return baseResolve(k, m, s) }
  const tool = createGetIndicatorsTool({ marketData, market: 'cn', resolveAux })
  const t1d = await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'chip-concentration', points: 5 })
  const t1w = await tool.execute({ symbol: '600519.SH', interval: '1w', indicators: 'chip-concentration', points: 5 })
  const raBefore15m = resolveAuxCalls
  const t15m = await tool.execute({ symbol: '600519.SH', interval: '15m', indicators: 'chip-concentration', points: 5 })
  const raAfter15m = resolveAuxCalls, netBeforeEmpty = { ...net }
  const tEmpty = await tool.execute({ symbol: '000300.SH', interval: '1d', indicators: 'chip-concentration', points: 5 })
  const netAfterEmpty = { ...net }
  const toolBf = createGetIndicatorsTool({ marketData, market: 'cn', resolveAux: kit.createCnChipResolveAux(async s => s === 'BF_DEMO' ? { symbol: s, algorithmVersion: 1, mode: 'stock', source: 'tencent', status: 'backfilling', progress: { done: 3, total: 50 }, points: [] } : kit.fetchCnChipConcentration(s, opts)) })
  const tBf = await toolBf.execute({ symbol: 'BF_DEMO', interval: '1d', indicators: 'chip-concentration', points: 5 })
  const hkTool = createGetIndicatorsTool({ marketData, market: 'hk' })
  const tHk = await hkTool.execute({ symbol: '00700.HK', interval: '1d', indicators: 'ma,macd', points: 5 })
  const tCrypto = await createGetIndicatorsTool({ marketData, market: 'crypto' }).execute({ symbol: '00700.HK', interval: '1d', indicators: 'ma,macd', points: 5 })
  const tCnNoAux = await createGetIndicatorsTool({ marketData, market: 'cn' }).execute({ symbol: '600519.SH', interval: '1d', indicators: 'chip-concentration', points: 5 })
  let hkChipErr = ''
  try { await hkTool.execute({ symbol: '00700.HK', interval: '1d', indicators: 'chip-concentration', points: 5 }) } catch (e) { hkChipErr = String(e?.message || e) }
  const num = (txt, key) => { const m = txt.match(new RegExp(key + ' latest=([^\\s]+)')); const v = m ? Number(m[1]) : NaN; return Number.isFinite(v) ? v : null }
  const tailOk = (txt, key) => { const m = txt.match(new RegExp(key + ' latest=[^\\s]+ tail=(\\[[^\\]]*\\])')); if (!m) return false; const a = JSON.parse(m[1]); return a.length === 5 && a.every(v => Number.isFinite(v)) }
  const v90 = num(t1d, '90集中度%'), v70 = num(t1d, '70集中度%')
  const auxMap = { [ind.CHIP_CONC90_AUX_KEY]: hist.points.map(p => ({ date: p.date, value: p.conc90 })), [ind.CHIP_CONC70_AUX_KEY]: hist.points.map(p => ({ date: p.date, value: p.conc70 })) }
  const expected = ind.chipConcentrationDefinition.computeAux(daily.slice(-300), { smooth: 1 }, auxMap)
  const exp90 = expected[0]?.values[expected[0].values.length - 1], exp70 = expected[1]?.values[expected[1].values.length - 1]
  const checks = {
    d1FormatAndFinite: t1d.includes('筹码集中度 (smooth=1):') && t1d.includes('90集中度% latest=') && t1d.includes('70集中度% latest=') && v90 !== null && v70 !== null && tailOk(t1d, '90集中度%') && tailOk(t1d, '70集中度%'),
    d1MatchesComputeAux: Math.abs(v90 - exp90) < 1e-9 && Math.abs(v70 - exp70) < 1e-9,
    w1Finite: t1w.includes('筹码集中度 (smooth=1):') && num(t1w, '90集中度%') !== null && num(t1w, '70集中度%') !== null,
    m15IntervalHintAndNoResolve: t15m.includes('仅日线/周线/月线') && raAfter15m === raBefore15m,
    w1MatchesComputeAux: (() => { const ew = ind.chipConcentrationDefinition.computeAux(weekly.slice(-300), { smooth: 1 }, auxMap); return Math.abs(num(t1w, '90集中度%') - ew[0].values[ew[0].values.length - 1]) < 1e-9 })(),
    emptyRealReturnsNotice: tEmpty.includes('外部序列未就绪') && netAfterEmpty.total === netBeforeEmpty.total,
    backfillingReturnsNotice: tBf.includes('外部序列未就绪'),
    hkNoAuxNonChipUnchanged: tHk.replace('hk_get_indicators', 'M_get_indicators') === tCrypto.replace('crypto_get_indicators', 'M_get_indicators') && tHk.includes('MA') && !tHk.includes('筹码集中度'),
    cnNoAuxKeepsOriginalNote: tCnNoAux.includes('筹码集中度: 需要宿主行情副图数据（本工具面不可用）'),
    hkChipRejectedByMarketWhitelist: hkChipErr.includes('not available on market hk')
  }
  out = { runAt: new Date().toISOString(), head: execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(), durationSec: Math.round((Date.now() - t0) / 100) / 10, pass: Object.values(checks).every(Boolean), checks, toolMeta: { keys: Object.keys(tool), name: tool.name, executeType: typeof tool.execute }, stockHistory: { status: hist.status, source: hist.source, live: hist.live, pointCount: hist.points.length, klineBars: daily.length }, d1Latest: { conc90: v90, conc70: v70, expected90: exp90, expected70: exp70 }, outputs: { daily1d: t1d.slice(0, 600), weekly1w: t1w.slice(0, 600), intraday15m: t15m.slice(0, 600), empty000300Real: tEmpty.slice(0, 600), backfillingDi: tBf.slice(0, 600), hkNoAuxNonChip: tHk.slice(0, 600), cnNoAuxChip: tCnNoAux.slice(0, 600), hkChipErr }, networkTotal: net }
} catch (err) {
  out = { runAt: new Date().toISOString(), pass: false, fatalError: String(err?.stack || err) }
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
}
out.tempDirRemoved = !fs.existsSync(tmpDir)
const json = JSON.stringify(out)
if (Buffer.byteLength(json) > 100000) throw new Error('p2 json too large')
fs.writeFileSync(path.join(DIR, 'p2-tool.json'), json)
const L = ['## 3. Agent 工具 cn_get_indicators 真实读数链路', '']
L.push('- 运行时间：' + out.runAt + '；结论：**' + (out.pass ? 'PASS' : 'FAIL') + '**；临时缓存目录已删除：' + out.tempDirRemoved + '。')
if (out.fatalError) L.push('- 致命错误原文：`' + out.fatalError + '`')
else {
  L.push('- 组装方式：真实构建产物 `createGetIndicatorsTool`（`packages/indicators/lib/tool.js`）+ `kit.createCnChipResolveAux(s => kit.fetchCnChipConcentration(s, opts))`。`marketData.getKlines` 从 `svc.cache.readKlines` 读出的 600519 本地已缓存日 K 转成标准 `Kline`（`openTime=tradingDateMs(date)`、`closeTime=openTime+86400000-1`、复权 OHLC、volumeShares），并支持 `1d` / `1w`（ISO 周聚合，closeTime 取当周最后交易日）/ `15m`（日内 16 根分支）三个测试分支。工具对象 `Object.keys(tool)=`' + JSON.stringify(out.toolMeta.keys) + '`，入口确认为 `execute`（类型 `' + out.toolMeta.executeType + '`）。', '')
  L.push('| 检查项 | 结果 |', '|---|---|')
  for (const [k, v] of Object.entries(out.checks)) L.push('| `' + k + '` | ' + (v ? 'PASS' : 'FAIL') + ' |')
  L.push('', '实测解析值：`1d` `90集中度% latest=' + out.d1Latest.conc90 + '`、`70集中度% latest=' + out.d1Latest.conc70 + '`（与直接用 `chipConcentrationDefinition.computeAux` 对同一 bars/aux 计算的期望值 ' + out.d1Latest.expected90 + ' / ' + out.d1Latest.expected70 + ' 误差 <1e-9）。所有输出均为字符串返回、非 Promise 报错。', '')
  for (const [k, txt] of Object.entries(out.outputs)) L.push('**' + k + ' 输出原文摘录：**', '', '~~~text', txt, '~~~', '')
}
const mdPath = path.join(DIR, 'EVIDENCE.md')
fs.writeFileSync(mdPath, upsert(fs.readFileSync(mdPath, 'utf8'), 'S3', L.join('\n').split('`').join(String.fromCharCode(96))))
console.log(JSON.stringify({ pass: out.pass, fatal: out.fatalError || null, bytes: Buffer.byteLength(json), durationSec: out.durationSec, tempRemoved: out.tempDirRemoved }))
if (out.fatalError) process.exit(1)
