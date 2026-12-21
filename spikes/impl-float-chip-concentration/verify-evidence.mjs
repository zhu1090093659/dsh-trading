import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createGetIndicatorsTool } from '../../packages/indicators/lib/tool.js'
import { floatChipConcentrationIndicatorDefinition as concDef, floatChipDiffIndicatorDefinition as diffDef, FLOAT_CHIP_AUX_KEYS, presetDefinitions } from '../../packages/indicators/lib/index.js'
import { fetchFloatChipConcentration } from '../../packages/kit-cn/lib/index.js'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const DAY = 86400000
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36'
const t0 = Date.now()
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'float-chip-ma-evidence-'))
const opts = { rootDir: tmpDir, timeoutMs: 20000, minIntervalMs: 200 }
const r4 = n => Math.round(n * 10000) / 10000
const isoOf = ms => new Date(ms).toISOString().slice(0, 10)
const shToday = isoOf(Date.now() + 8 * 3600000)
const sinaUrl = wire => 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/MoneyFlow.ssl_qsfx_zjlrqs?daima=' + wire

const out = {
  runAt: new Date().toISOString(),
  shanghaiToday: shToday,
  checks: {},
  panel: [],
  shareCrossChecks: [],
  etfDepthNotes: [],
  sensitivityProof: {},
  toolEvidence: {},
  tempRemoved: false,
  durationSec: 0,
}

async function getJson(u, ref) {
  const r = await fetch(u, { headers: { 'User-Agent': UA, Referer: ref }, signal: AbortSignal.timeout(20000) })
  if (!r.ok) throw new Error('HTTP ' + r.status)
  return r.json()
}

try {
  assert.ok(presetDefinitions().some(p => p.id === 'float-chip-concentration'))
  assert.ok(presetDefinitions().some(p => p.id === 'float-chip-diff'))
  out.checks.bothPresetsRegistered = true
  const symbols = [
    ['600519.SH', 'stock'],
    ['001201.SZ', 'stock'],
    ['002594.SZ', 'stock'],
    ['300750.SZ', 'stock'],
    ['000001.SZ', 'stock'],
    ['600036.SH', 'stock'],
    ['688981.SH', 'stock'],
    ['510300.SH', 'etf'],
    ['159915.SZ', 'etf'],
  ]
  for (const [sym, kind] of symbols) {
    const h = await fetchFloatChipConcentration(sym, opts)
    assert.equal(h.status, 'ready', sym + ' expected ready')
    assert.ok(h.points.length >= 400)
    const lastIso = isoOf(h.points[h.points.length - 1].date)
    const bars = h.points.map(p => ({ openTime: p.date, closeTime: p.date + DAY - 1, open: 1, high: 1, low: 1, close: 1, volume: 1 }))
    const aux = {
      [FLOAT_CHIP_AUX_KEYS[0]]: h.points.map(p => ({ date: p.date, value: p.mainFloatPct })),
      [FLOAT_CHIP_AUX_KEYS[1]]: h.points.map(p => ({ date: p.date, value: p.r0FloatPct })),
    }
    const cOut = concDef.computeAux(bars, {}, aux)
    const dOut = diffDef.computeAux(bars, {}, aux)
    assert.equal(cOut.length, 4)
    assert.equal(dOut.length, 2)
    assert.deepEqual(cOut.map(o => o.key), ['主力20', '超大20', '主短5', '超短5'])
    assert.deepEqual(dOut.map(o => o.key), ['主力diff', '超大diff'])
    // Independent mean sums check on last point
    const pts = h.points
    const meanN = (arr, k) => arr.slice(-k).reduce((s, x) => s + x, 0) / k
    const m20 = meanN(pts.map(p => p.mainFloatPct), 20), m5 = meanN(pts.map(p => p.mainFloatPct), 5)
    const r20 = meanN(pts.map(p => p.r0FloatPct), 20), r5 = meanN(pts.map(p => p.r0FloatPct), 5)
    const li = bars.length - 1
    assert.ok(Math.abs(cOut[0].values[li] - m20) < 1e-12)
    assert.ok(Math.abs(cOut[2].values[li] - m5) < 1e-12)
    assert.ok(Math.abs(cOut[1].values[li] - r20) < 1e-12)
    assert.ok(Math.abs(cOut[3].values[li] - r5) < 1e-12)
    let crossChecks = 0
    for (let i = 0; i < bars.length; i += 1) {
      for (const [liIdx, siIdx, diIdx] of [[0, 2, 0], [1, 3, 1]]) {
        const lv = cOut[liIdx].values[i], sv = cOut[siIdx].values[i], dv = dOut[diIdx].values[i]
        if (lv === undefined || sv === undefined) { assert.equal(dv, undefined); continue }
        assert.ok(dv !== undefined && Math.abs(dv - (sv - lv)) < 1e-12)
        crossChecks += 1
      }
    }
    out.panel.push({
      symbol: sym, kind, points: pts.length, lastDate: lastIso, lastIsShanghaiToday: lastIso === shToday,
      ma20Main: r4(m20), ma5Main: r4(m5), diffMain: r4(m5 - m20),
      ma20R0: r4(r20), ma5R0: r4(r5), diffR0: r4(r5 - r20),
      crossChecksPerSymbol: crossChecks,
    })

    if (sym === '001201.SZ') {
      // Sensitivity proof on real Dongrui: shock TODAY mainFloatPct by +10% and recompute diff preset
      const shockedAux = { ...aux, [FLOAT_CHIP_AUX_KEYS[0]]: aux[FLOAT_CHIP_AUX_KEYS[0]].map((p, i) => (i === aux[FLOAT_CHIP_AUX_KEYS[0]].length - 1 ? { ...p, value: p.value + 10 } : p)) }
      const dShock = diffDef.computeAux(bars, {}, shockedAux)
      const deltaDiff = dShock[0].values[li] - dOut[0].values[li]
      assert.ok(Math.abs(deltaDiff - 10 * (1 / 5 - 1 / 20)) < 1e-9)
      out.sensitivityProof = { symbol: sym, todayShockPct: 10, expectedDelta: 1.5, measuredDelta: deltaDiff, legacySumDiffDelta: 0 }
    }

    if (kind === 'etf') {
      const wire = sym.startsWith('51') || sym.startsWith('56') || sym.startsWith('58') ? 'sh' + sym.slice(0, 6) : 'sz' + sym.slice(0, 6)
      const rawSina = await getJson(sinaUrl(wire), 'https://finance.sina.com.cn/')
      out.etfDepthNotes.push({ symbol: sym, rawSinaRows: rawSina.length, rawSinaOldestDate: rawSina.length ? rawSina[rawSina.length - 1].opendate : null, alignedPoints: h.points.length, coverageStartLimitedBySinaFlow: rawSina.length === h.points.length })
    }
    console.log('ok ' + sym + ' MA20m=' + r4(m20) + ' MA5r0=' + r4(r5) + ' MA5m=' + r4(m5) + ' diffM=' + r4(m5 - m20) + ' diffR0=' + r4(r5 - r20))
  }
  out.checks.movingAverageFourLinesAndDiffCrossPresetExactIdentity = true
  out.checks.todayFlowShockReflectedInDiffNonZero = true

  const qtTxt = await (await fetch('https://qt.gtimg.cn/q=sh600519,sz002594,sz300750', { headers: { Referer: 'https://gu.qq.com/' } })).text()
  for (const line of qtTxt.split(';').map(s => s.trim()).filter(Boolean)) {
    const f = line.split('~')
    if (f.length < 73) continue
    const code6 = f[2]
    const sym = code6 + (line.includes('sh') || line.startsWith('v_sh') ? '.SH' : '.SZ')
    const eqRaw = JSON.parse(fs.readFileSync(path.join(tmpDir, 'equity', code6 + '.json'), 'utf8'))
    const f10Shares = eqRaw.items[eqRaw.items.length - 1].shares
    const txShares = Number(f[72])
    out.shareCrossChecks.push({ symbol: sym, f10ListedAShares: f10Shares, tencentField72FloatShares: txShares, exactIntegerMatch: f10Shares === txShares })
  }
  assert.ok(out.shareCrossChecks.length === 3 && out.shareCrossChecks.every(c => c.exactIntegerMatch))
  out.checks.f10SharesMatchTencentFloatSharesExactInteger = true

  let calls = 0
  const cf = async (...args) => { calls += 1; return fetch(...args) }
  for (const sym of ['000300.SH', '000001.SH', '399001.SZ', '501018.SH', '160119.SZ', 'AAPL', '']) {
    const h = await fetchFloatChipConcentration(sym, { rootDir: tmpDir + '-ns', fetchImpl: cf })
    assert.equal(h.status, 'unavailable')
    assert.equal(h.reason, 'unsupported-symbol')
  }
  const bare = await fetchFloatChipConcentration('000300', { rootDir: tmpDir + '-bare', timeoutMs: 15000 })
  assert.equal(bare.status, 'unavailable')
  assert.equal(bare.reason, 'no-valid-history')
  fs.rmSync(tmpDir + '-ns', { recursive: true, force: true })
  fs.rmSync(tmpDir + '-bare', { recursive: true, force: true })
  assert.equal(calls, 0)
  out.checks.nonWhitelistZeroNetworkAndBareSymbolTerminal = true

  const h = await fetchFloatChipConcentration('001201.SZ', opts)
  const bars = h.points.slice(-400).map(p => ({ openTime: p.date, closeTime: p.date + DAY - 1, open: 19.5, high: 20, low: 19, close: 19.75, volume: 10000 }))
  const resolveAux = async (keys, market, symbol) => {
    if (market !== 'cn') return undefined
    const hh = await fetchFloatChipConcentration(symbol, opts)
    if (hh.status !== 'ready' || hh.points.length === 0) return undefined
    return {
      [FLOAT_CHIP_AUX_KEYS[0]]: hh.points.map(p => ({ date: p.date, value: p.mainFloatPct })),
      [FLOAT_CHIP_AUX_KEYS[1]]: hh.points.map(p => ({ date: p.date, value: p.r0FloatPct })),
    }
  }
  const tool = createGetIndicatorsTool({ marketData: { getKlines: async () => bars }, market: 'cn', resolveAux, resolveAuxKeys: [...FLOAT_CHIP_AUX_KEYS] })
  const t1d = String(await tool.execute({ symbol: '001201.SZ', interval: '1d', indicators: 'float-chip-concentration,float-chip-diff', points: 3 }))
  const tLegacy = String(await tool.execute({ symbol: '001201.SZ', interval: '1d', indicators: 'cn-etf-rescue', points: 3 }))
  const baseTool = createGetIndicatorsTool({ marketData: { getKlines: async () => bars }, market: 'cn' })
  const tLegacyBase = String(await baseTool.execute({ symbol: '001201.SZ', interval: '1d', indicators: 'cn-etf-rescue', points: 3 }))
  assert.ok(t1d.includes('流通市值筹码集中度 (window=20 shortWindow=5 smooth=1):'))
  assert.ok(t1d.includes('净吸筹diff (window=20 shortWindow=5 smooth=1):'))
  for (const k of ['主力20', '超大20', '主短5', '超短5', '主力diff', '超大diff']) assert.ok(t1d.includes('  ' + k + ' latest='), k + ' missing')
  assert.equal(tLegacy, tLegacyBase)
  out.toolEvidence = { symbol: '001201.SZ', t1d }
  out.checks.toolTwoPresetsFourPlusTwoLinesAndLegacyUnchanged = true
  out.pass = Object.values(out.checks).every(Boolean)
} catch (err) {
  out.pass = false
  out.fatalError = String((err && err.stack) || err).slice(0, 1500)
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true })
  fs.rmSync(tmpDir + '-ns', { recursive: true, force: true })
  fs.rmSync(tmpDir + '-bare', { recursive: true, force: true })
  out.tempRemoved = !fs.existsSync(tmpDir) && !fs.existsSync(tmpDir + '-ns') && !fs.existsSync(tmpDir + '-bare')
  out.durationSec = Math.round((Date.now() - t0) / 100) / 10
}

fs.writeFileSync(path.join(DIR, 'summary.json'), JSON.stringify(out, null, 1))
const L = []
L.push('# 流通市值筹码集中度（均值口径双副图：4 条趋势均线 + 独立 2 线净吸筹diff）真实上游验证证据', '')
L.push('- 运行时间：' + out.runAt + '；上海日期：' + out.shanghaiToday + '；脚本耗时：' + out.durationSec + 's。')
L.push('- 验证对象：packages/indicators/lib 与 packages/kit-cn/lib 最终构建产物（真实请求新浪资金流、腾讯不复权日 K 与东财 F10 股本表）。')
L.push('- 总判定：**' + (out.pass ? 'PASS' : 'FAIL') + '**；检查项：' + Object.entries(out.checks).map(([k, v]) => k + '=' + v).join('，') + '；临时目录已清理：' + out.tempRemoved + '。')
if (out.fatalError) L.push('- 失败详情：' + out.fatalError)
L.push('', '## 1. 默认参数（20/5/1）双预置四均值线与双差值线实证', '')
L.push('单位均为日均强度 %/日（每日净流入占流通市值 % 后按窗口取均值）。集中度副图返回 4 条线（MA20 与 MA5 主力/超大），独立 diff 副图返回 2 条线（MA5 − MA20）；脚本对全历史每个非空点断言 diff 严格等于上方短窗口线减长窗口线（误差 <1e-12）。', '')
L.push('| 标的 | 类型 | 日频点数 | 末日 | 末日即今天 | 主力MA20%/日 | 主力MA5%/日 | 主力diff(5-20)%/日 | 超大MA20%/日 | 超大MA5%/日 | 超大diff(5-20)%/日 | 全历史逐点核对数 |', '|---|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|')
for (const r of out.panel) {
  L.push('| ' + [r.symbol, r.kind, r.points, r.lastDate, r.lastIsShanghaiToday, r.ma20Main, r.ma5Main, r.diffMain, r.ma20R0, r.ma5R0, r.diffR0, r.crossChecksPerSymbol].join(' | ') + ' |')
}
L.push('', '## 2. 当日冲击敏感性实证（证明均值差不再像求和差那样抵消最近 5 天）', '')
if (out.sensitivityProof && out.sensitivityProof.measuredDelta !== undefined) {
  const s = out.sensitivityProof
  L.push('在东瑞真实序列最后一天叠加 +' + s.todayShockPct + '% 单日主力净流入冲击：新均值差 diff 立即变化 **+' + s.measuredDelta.toFixed(4) + ' %/日**（理论值 ' + s.todayShockPct + '*(1/5 − 1/20) = ' + s.expectedDelta + '），而上版求和差的变化为 **' + s.legacySumDiffDelta + '**（完全被窗口抵消）。')
}
L.push('', '## 3. 流通股本对数、ETF 起点与工具端到端', '')
L.push('| 标的 | F10 LISTED_A_SHARES（股） | 腾讯 qt[72] 流通股本（股） | 一致 |', '|---|---:|---:|---|')
for (const c of out.shareCrossChecks) L.push('| ' + c.symbol + ' | ' + c.f10ListedAShares + ' | ' + c.tencentField72FloatShares + ' | ' + c.exactIntegerMatch + ' |')
for (const n of out.etfDepthNotes) L.push('- ' + n.symbol + '：新浪原始资金流 ' + n.rawSinaRows + ' 条（最早 ' + n.rawSinaOldestDate + '），起点为上游覆盖起点：' + n.coverageStartLimitedBySinaFlow + '。')
if (out.toolEvidence && out.toolEvidence.t1d) {
  L.push('', '**cn_get_indicators 一次同时查询两预置（' + out.toolEvidence.symbol + '）**：', '', '~~~text', out.toolEvidence.t1d, '~~~', '')
}
fs.writeFileSync(path.join(DIR, 'EVIDENCE.md'), L.join('\n') + '\n')
console.log(JSON.stringify({ pass: out.pass, checks: out.checks, tempRemoved: out.tempRemoved, durationSec: out.durationSec }))
process.exit(out.pass ? 0 : 1)