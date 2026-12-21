import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { createGetIndicatorsTool } from '../../packages/indicators/lib/tool.js'
import {
  floatChipConcentrationIndicatorDefinition as def,
  FLOAT_CHIP_AUX_KEYS,
} from '../../packages/indicators/lib/index.js'
import { fetchFloatChipConcentration } from '../../packages/kit-cn/lib/index.js'

const DIR = path.dirname(fileURLToPath(import.meta.url))
const DAY = 86400000
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36'
const t0 = Date.now()
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'float-chip-evidence-'))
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
  liveClockCheck: {},
  unsupportedChecks: [],
  toolEvidence: {},
  tempRemoved: false,
  durationSec: 0,
}

async function getJson(u, ref) {
  const r = await fetch(u, { headers: { 'User-Agent': UA, Referer: ref }, signal: AbortSignal.timeout(20000) })
  if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + u.slice(0, 60))
  return r.json()
}

try {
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
    assert.ok(h.points.length >= 400, sym + ' expected >=400 daily points, got ' + h.points.length)
    for (let i = 0; i < h.points.length; i += 1) {
      const p = h.points[i]
      if (i > 0) assert.ok(p.date > h.points[i - 1].date, sym + ' not ascending')
      assert.ok(Number.isFinite(p.mainFloatPct) && Number.isFinite(p.r0FloatPct))
    }
    const lastP = h.points[h.points.length - 1]
    const lastIso = isoOf(lastP.date)
    const sum20M = h.points.slice(-20).reduce((s, p) => s + p.mainFloatPct, 0)
    const sum20R = h.points.slice(-20).reduce((s, p) => s + p.r0FloatPct, 0)
    const sum5M = h.points.slice(-5).reduce((s, p) => s + p.mainFloatPct, 0)
    const sum5R = h.points.slice(-5).reduce((s, p) => s + p.r0FloatPct, 0)
    const bars = h.points.map(p => ({ openTime: p.date, closeTime: p.date + DAY - 1, open: 1, high: 1, low: 1, close: 1, volume: 1 }))
    const aux = {
      [FLOAT_CHIP_AUX_KEYS[0]]: h.points.map(p => ({ date: p.date, value: p.mainFloatPct })),
      [FLOAT_CHIP_AUX_KEYS[1]]: h.points.map(p => ({ date: p.date, value: p.r0FloatPct })),
    }
    // 按预置真实默认参数 {}（不写死 window/shortWindow）调用，验证默认 20/5 契约
    const outD = def.computeAux(bars, {}, aux)
    assert.equal(outD.length, 6)
    assert.deepEqual(outD.map(o => o.key), ['主力20', '超大20', '主短5', '超短5', '主力diff', '超大diff'])
    const lastIdx = bars.length - 1
    assert.ok(Math.abs(outD[0].values[lastIdx] - sum20M) < 1e-9)
    assert.ok(Math.abs(outD[1].values[lastIdx] - sum20R) < 1e-9)
    assert.ok(Math.abs(outD[2].values[lastIdx] - sum5M) < 1e-9)
    assert.ok(Math.abs(outD[3].values[lastIdx] - sum5R) < 1e-9)
    assert.ok(Math.abs(outD[4].values[lastIdx] - (sum5M - sum20M)) < 1e-9)
    assert.ok(Math.abs(outD[5].values[lastIdx] - (sum5R - sum20R)) < 1e-9)
    // 逐点恒等式 diff == short - long（全历史所有非 undefined 位置）
    let diffChecks = 0
    for (let i = 0; i < bars.length; i += 1) {
      for (const [li, si, di] of [[0, 2, 4], [1, 3, 5]]) {
        const lv = outD[li].values[i], sv = outD[si].values[i], dv = outD[di].values[i]
        if (lv === undefined || sv === undefined) { assert.equal(dv, undefined); continue }
        assert.ok(dv !== undefined && Math.abs(dv - (sv - lv)) < 1e-9)
        diffChecks += 1
      }
    }
    const out60 = def.computeAux(bars, { window: 60, smooth: 1 }, aux)
    const w20 = outD[0].values.slice(-120).filter(v => v !== undefined)
    let crossings = 0
    for (let i = 1; i < w20.length; i += 1) if ((w20[i] >= 0) !== (w20[i - 1] >= 0)) crossings += 1
    out.panel.push({
      symbol: sym, kind, points: h.points.length, firstDate: isoOf(h.points[0].date), lastDate: lastIso,
      lastIsShanghaiToday: lastIso === shToday,
      main20: r4(sum20M), r0_20: r4(sum20R),
      main5: r4(sum5M), r0_5: r4(sum5R),
      diffMain: r4(sum5M - sum20M), diffR0: r4(sum5R - sum20R),
      main60: r4(out60[0].values[out60[0].values.length - 1]),
      crossingsInLast120: crossings, diffPointChecks: diffChecks,
    })

    if (kind === 'etf') {
      const wire = sym.startsWith('51') || sym.startsWith('56') || sym.startsWith('58') ? 'sh' + sym.slice(0, 6) : 'sz' + sym.slice(0, 6)
      const rawSina = await getJson(sinaUrl(wire), 'https://finance.sina.com.cn/')
      const rawKline = await getJson('https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get?param=' + wire + ',day,,2026-12-21,640,', 'https://gu.qq.com/')
      const kRows = rawKline.data[wire].day || []
      out.etfDepthNotes.push({
        symbol: sym, rawSinaRows: rawSina.length,
        rawSinaOldestDate: rawSina.length ? rawSina[rawSina.length - 1].opendate : null,
        latestTencentPageKRows: kRows.length, alignedPoints: h.points.length,
        coverageStartLimitedBySinaFlow: rawSina.length === h.points.length,
      })
    }
    console.log('ok ' + sym + ' days=' + h.points.length + ' W20M=' + r4(sum20M) + ' W5M=' + r4(sum5M) + ' diffM=' + r4(sum5M - sum20M))
  }
  out.checks.dailyHistorySixOutputsDiffIdentityExact = true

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

  const intradayOpts = { rootDir: tmpDir, timeoutMs: 20000, cacheTtlMs: 3600000, now: () => new Date('2026-12-21T10:30:00+08:00') }
  const hLive = await fetchFloatChipConcentration('600519.SH', intradayOpts)
  assert.equal(hLive.status, 'ready')
  assert.equal(hLive.live, true)
  out.liveClockCheck = { note: '同一批真实缓存数据注入上海时钟 2026-12-21 10:30 验证 live 分支', lastDate: isoOf(hLive.points[hLive.points.length - 1].date), live: hLive.live }
  out.checks.intradayClockLiveFlagVerifiedOnRealData = true

  let calls = 0
  const cf = async (...args) => { calls += 1; return fetch(...args) }
  for (const sym of ['000300.SH', '000001.SH', '399001.SZ', '501018.SH', '160119.SZ', 'AAPL', '']) {
    const h = await fetchFloatChipConcentration(sym, { rootDir: tmpDir + '-ns', fetchImpl: cf })
    assert.equal(h.status, 'unavailable')
    assert.equal(h.reason, 'unsupported-symbol')
    out.unsupportedChecks.push({ symbol: sym || '(empty)', status: h.status, reason: h.reason })
  }
  const bare = await fetchFloatChipConcentration('000300', { rootDir: tmpDir + '-bare', timeoutMs: 15000 })
  assert.equal(bare.status, 'unavailable')
  assert.equal(bare.reason, 'no-valid-history')
  out.bareIndexCheck = { symbol: '000300', status: bare.status, reason: bare.reason }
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
  const t1d = String(await tool.execute({ symbol: '001201.SZ', interval: '1d', indicators: 'float-chip-concentration', points: 3 }))
  const t15m = String(await tool.execute({ symbol: '001201.SZ', interval: '15m', indicators: 'float-chip-concentration', points: 3 }))
  const tLegacy = String(await tool.execute({ symbol: '001201.SZ', interval: '1d', indicators: 'cn-etf-rescue', points: 3 }))
  const baseTool = createGetIndicatorsTool({ marketData: { getKlines: async () => bars }, market: 'cn' })
  const tLegacyBase = String(await baseTool.execute({ symbol: '001201.SZ', interval: '1d', indicators: 'cn-etf-rescue', points: 3 }))
  assert.ok(t1d.includes('流通市值筹码集中度 (window=20 shortWindow=5 smooth=1):'))
  for (const k of ['主力20', '超大20', '主短5', '超短5', '主力diff', '超大diff']) assert.ok(t1d.includes('  ' + k + ' latest='), k + ' missing in tool output')
  assert.ok(t15m.includes('1d/1w/1M'))
  assert.equal(tLegacy, tLegacyBase)
  out.toolEvidence = { symbol: '001201.SZ', t1d, t15m }
  out.checks.toolSixLinesEndToEndAndLegacyUnchanged = true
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
L.push('# 流通市值筹码集中度（日频净吸筹，20/5 双窗口 + 双 diff 六线）真实上游验证证据', '')
L.push('- 运行时间：' + out.runAt + '；上海日期：' + out.shanghaiToday + '；脚本耗时：' + out.durationSec + 's。')
L.push('- 验证对象：packages/indicators/lib 与 packages/kit-cn/lib 最终构建产物（真实请求新浪资金流、腾讯不复权日 K 与东财 F10 股本表）。')
L.push('- 总判定：**' + (out.pass ? 'PASS' : 'FAIL') + '**；检查项：' + Object.entries(out.checks).map(([k, v]) => k + '=' + v).join('，') + '；临时目录已清理：' + out.tempRemoved + '。')
if (out.fatalError) L.push('- 失败详情：' + out.fatalError)
L.push('', '## 1. 默认参数（20/5/1）六输出与 diff=短-长 逐点恒等实证', '')
L.push('脚本直接以空 params 调用预置 computeAux（验证默认值本身为 20 与 5），核对 W20、W5 独立 sum 及 diff，并逐点校验全历史所有非空位置 diff 严格等于短窗口线减长窗口线（误差 <1e-9）。', '')
L.push('| 标的 | 类型 | 日频点数 | 末日 | 末日即今天 | 主力W20% | 主力W5% | 主力diff%(5-20) | 超大W20% | 超短W5% | 超大diff%(5-20) | 全历史diff逐点核对数 |', '|---|---|---:|---|---|---:|---:|---:|---:|---:|---:|---:|')
for (const r of out.panel) {
  L.push('| ' + [r.symbol, r.kind, r.points, r.lastDate, r.lastIsShanghaiToday, r.main20, r.main5, r.diffMain, r.r0_20, r.r0_5, r.diffR0, r.diffPointChecks].join(' | ') + ' |')
}
L.push('', '## 2. ETF 历史起点归因与流通股本字段对数', '')
for (const n of out.etfDepthNotes) {
  L.push('- ' + n.symbol + '：新浪原始资金流返回 ' + n.rawSinaRows + ' 条（最早 ' + n.rawSinaOldestDate + '），对齐后 ' + n.alignedPoints + ' 点；起点受新浪 ETF 资金流覆盖起始限制：' + n.coverageStartLimitedBySinaFlow + '。')
}
L.push('')
L.push('| 标的 | F10 LISTED_A_SHARES（股） | 腾讯实时行情 qt[72] 流通股本（股） | 个位股精确一致 |', '|---|---:|---:|---|')
for (const c of out.shareCrossChecks) {
  L.push('| ' + c.symbol + ' | ' + c.f10ListedAShares + ' | ' + c.tencentField72FloatShares + ' | ' + c.exactIntegerMatch + ' |')
}
L.push('', '## 3. 东瑞股份 cn_get_indicators 六线端到端输出与终态', '')
L.push('- 非支持标的零 HTTP 请求返回 unsupported-symbol；裸代码 000300 返回 ' + (out.bareIndexCheck && out.bareIndexCheck.reason) + ' 终态；盘中时钟 live 分支 live=' + out.liveClockCheck.live + '。')
if (out.toolEvidence && out.toolEvidence.t1d) {
  L.push('', '**t1d（' + out.toolEvidence.symbol + '）**：', '', '~~~text', out.toolEvidence.t1d, '~~~', '')
}
fs.writeFileSync(path.join(DIR, 'EVIDENCE.md'), L.join('\n') + '\n')
console.log(JSON.stringify({ pass: out.pass, checks: out.checks, tempRemoved: out.tempRemoved, durationSec: out.durationSec }))
process.exit(out.pass ? 0 : 1)
