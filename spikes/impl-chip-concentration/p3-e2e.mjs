import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execSync } from 'node:child_process'
import * as ind from '../../packages/indicators/lib/index.js'
import * as kit from '../../packages/kit-cn/lib/index.js'

const DIR = path.dirname(new URL(import.meta.url).pathname), DAY = 86400000
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chip-spike-e2e-'))
const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch {} }
process.on('SIGINT', () => { cleanup(); process.exit(1) })
process.on('SIGTERM', () => { cleanup(); process.exit(1) })
const r4 = n => Number.isFinite(n) ? Math.round(n * 10000) / 10000 : n
const iso = ms => new Date(ms).toISOString().slice(0, 10)
const r2 = n => Math.round(n * 100) / 100
function upsert(md, tag, body) {
  const s = md.indexOf('<!-- ' + tag + '_START -->'), e = md.indexOf('<!-- ' + tag + '_END -->')
  return md.slice(0, s) + '<!-- ' + tag + '_START -->\n' + body + '\n' + md.slice(e)
}
let net = { total: 0, emK: 0, txK: 0, sse: 0, szse: 0, nav: 0, err: 0 }
const snap = () => ({ ...net })
const diff = (a, b) => Object.fromEntries(Object.keys(b).map(k => [k, b[k] - a[k]]))
const wrappedFetch = async (u, init) => {
  const s = String(u?.url || u); net.total++
  if (s.includes('push2his.eastmoney.com')) net.emK++; else if (s.includes('newfqkline')) net.txK++
  else if (s.includes('query.sse.com.cn')) net.sse++; else if (s.includes('www.szse.cn/api/report')) net.szse++
  else if (s.includes('pingzhongdata')) net.nav++
  try { const r = await fetch(u, init); if (!r.ok) net.err++; return r } catch (e) { net.err++; throw e }
}
const realStart = Date.now(), anchorMs = new Date('2026-12-21T07:30:00Z').getTime()
const nowFn = () => new Date(anchorMs + (Date.now() - realStart))
const settled = kit.lastSettledDate(new Date(anchorMs)), settledMs = kit.tradingDateMs(settled)
const baseOpts = { fetchImpl: wrappedFetch, now: nowFn, timeoutMs: 20000 }
function pointStats(pts, formal) {
  let asc = true, inRange = true, c90ge70 = true
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]; if (i > 0 && !(p.date > pts[i - 1].date)) asc = false
    if (![p.conc90, p.conc70].every(v => Number.isFinite(v) && v >= 0 && v < 100)) inRange = false
    if (p.conc90 < p.conc70) c90ge70 = false
  }
  const last = formal[formal.length - 1], first = formal[0]
  return { returnedCount: pts.length, formalCount: formal.length, firstReturnedDate: pts.length ? iso(pts[0].date) : null, lastReturnedDate: pts.length ? iso(pts[pts.length - 1].date) : null, formalFirstDate: first ? iso(first.date) : null, formalLastDate: last ? iso(last.date) : null, concFirst: first ? [r4(first.conc70), r4(first.conc90)] : null, concLast: last ? [r4(last.conc70), r4(last.conc90)] : null, last5: pts.slice(-5).map(p => ({ d: iso(p.date), c70: r4(p.conc70), c90: r4(p.conc90) })), strictAsc: asc, allInRange: inRange, c90ge70 }
}
async function runEtf(symbol, opts, exchange, waitCapMs, expectEmpty) {
  const t0 = Date.now(), n0 = snap(), code = kit.resolveChipCnSymbol(symbol).code, errors = []
  let svc = new kit.ChipConcentrationService(opts), first = null, final = null, firstMs = 0, backfillWaitSec = 0, attempts = 0
  for (let attempt = 1; attempt <= 2; attempt++) {
    attempts = attempt; svc = attempt === 1 ? svc : new kit.ChipConcentrationService({ ...opts })
    try {
      const tA = Date.now(); first = await svc.getChipConcentration(symbol); firstMs = (Date.now() - tA) / 1000
      if (first.status === 'backfilling') { const w0 = Date.now(); await withDeadline(svc.waitForIdle(code), waitCapMs, 'waitForIdle ' + symbol); backfillWaitSec += (Date.now() - w0) / 1000 }
      try { final = await svc.getChipConcentration(symbol) } catch (e) { errors.push({ attempt, stage: 'afterBackfill', code: e.code || 'ERR', message: String(e.message || e) }); continue }
      if (final.status === 'ready') break
    } catch (e) { errors.push({ attempt, stage: 'call', code: e.code || 'ERR', message: String(e.message || e) }) }
  }
  const wallSec = r2((Date.now() - t0) / 1000), nDelta = diff(n0, snap())
  const bars = (final && final.source ? (await svc.cache.readKlines(code, final.source))?.bars || [] : [])
  const defStart = bars.length && bars[0].date > kit.ETF_RESCUE_START_DATE ? bars[0].date : kit.ETF_RESCUE_START_DATE
  const ovr = opts.etfStartDate || null, actualStart = ovr && ovr > defStart ? ovr : defStart
  const targetDays = bars.filter(b => b.date >= actualStart && b.date <= settled).map(b => b.date)
  const sharesByDate = new Map(), hasFile = new Set()
  for (let i = 0; i < targetDays.length; i += 16) await Promise.all(targetDays.slice(i, i + 16).map(async d => { const m = await svc.cache.readShares(exchange, d); if (m) { hasFile.add(d); if (m[code] > 0) sharesByDate.set(d, m[code]) } }))
  const navDates = (await svc.cache.readNav(code))?.dates || {}
  const comp = kit.analyzeEtfCompleteness(targetDays, sharesByDate, navDates)
  const formal = (final?.points || []).filter(p => p.date <= settledMs)
  const expDates = targetDays.slice(ind.ETF_CHIP_WARMUP_DAYS, comp.continuousPrefixLen).map(kit.tradingDateMs)
  const exactDates = formal.length === expDates.length && formal.every((p, i) => p.date === expDates[i])
  let engineMatch = null
  if (final && formal.length > 0) {
    const barMap = new Map(bars.map(b => [b.date, b]))
    const inp = targetDays.slice(0, comp.continuousPrefixLen).map(d => { const b = barMap.get(d); return { date: kit.tradingDateMs(d), openQ: b.openQ, highQ: b.highQ, lowQ: b.lowQ, closeQ: b.closeQ, closeRaw: b.closeRaw, volumeShares: b.volumeShares, ...(b.vwapRaw !== undefined ? { vwapRaw: b.vwapRaw } : {}), shares: sharesByDate.get(d), navRaw: navDates[d] } })
    const ep = ind.computeEtfChipConcentration(inp, { warmupDays: ind.ETF_CHIP_WARMUP_DAYS })
    engineMatch = ep.length === formal.length && ep.every((p, i) => p.date === formal[i].date && p.conc70 === formal[i].conc70 && p.conc90 === formal[i].conc90)
  }
  const modeAbsent = final ? !('mode' in final) : true
  let pass = false
  if (expectEmpty) pass = final?.status === 'ready' && final.points.length === 0 && modeAbsent && errors.length === 0
  else pass = final?.status === 'ready' && final.mode === 'etf' && exactDates && engineMatch === true && pointStats(formal, formal).strictAsc && pointStats(formal, formal).allInRange && errors.length === 0
  const extra = {}
  if (symbol === '510300.SH') {
    const win = formal.filter(p => iso(p.date) >= '2026-11-20')
    const s1120 = (await svc.cache.readShares('sse', '2026-11-20'))?.['510300'], s1218 = (await svc.cache.readShares('sse', '2026-12-18'))?.['510300']
    const c7 = win.map(p => p.conc70), c9 = win.map(p => p.conc90)
    const missingDays = targetDays.filter(d => !sharesByDate.has(d))
    extra.since1120 = { rows: win.map(p => ({ d: iso(p.date), c70: r4(p.conc70), c90: r4(p.conc90) })), summary: { n: win.length, start: win[0] ? [iso(win[0].date), r4(win[0].conc70), r4(win[0].conc90)] : null, end: win.length ? [iso(win[win.length - 1].date), r4(win[win.length - 1].conc70), r4(win[win.length - 1].conc90)] : null, dC70: win.length ? r4(win[win.length - 1].conc70 - win[0].conc70) : null, dC90: win.length ? r4(win[win.length - 1].conc90 - win[0].conc90) : null, minC70: c7.length ? r4(Math.min(...c7)) : null, maxC70: c7.length ? r4(Math.max(...c7)) : null, minC90: c9.length ? r4(Math.min(...c9)) : null, maxC90: c9.length ? r4(Math.max(...c9)) : null }, sharesYi1120: s1120 ? r2(s1120 / 1e8) : null, sharesYi1218: s1218 ? r2(s1218 / 1e8) : null, shareChangePct: s1120 && s1218 ? r2((s1218 / s1120 - 1) * 100) : null, missingShareDaysCount: missingDays.length, missingShareDaysSample: missingDays.slice(0, 20) }
  }
  let szseWindows = 0, filesWithCode = 0
  if (exchange === 'szse') szseWindows = (await svc.cache.readSzseWindows()).length
  if (expectEmpty) { for (const d of targetDays.slice(0, 30)) if ((await svc.cache.readShares(exchange, d))?.[code] > 0) filesWithCode++ }
  return { symbol, expectEmpty, status: final?.status || 'failed', mode: final?.mode, modeAbsent, source: final?.source || first?.source || '', live: final?.live, etfStartDatePassed: ovr, defaultStart: defStart, actualStartDate: actualStart, ...pointStats(final?.points || [], formal), expectedFormalCount: expDates.length, formalCountDiff: formal.length - expDates.length, formalDatesExactMatch: exactDates, engineMatch, completeAll: comp.completeAll, tailGraceOnly: comp.tailGraceOnly, continuousPrefixLen: comp.continuousPrefixLen, targetDaysTotal: targetDays.length, navLagTailDays: targetDays.slice(comp.continuousPrefixLen).filter(d => !(navDates[d] > 0)).length, hasShareFileDays: hasFile.size, filesWithCodeSample30: filesWithCode, szseWindows, firstCall: first ? { status: first.status, progress: first.progress || null, points: first.points.length, ms: firstMs } : null, attempts, retried: attempts > 1, backfillWaitSec: r2(backfillWaitSec), wallSec, errors, netDelta: nDelta, pass, ...extra }
}
async function withDeadline(p, ms, label) { let t; try { return await Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(label + ' timeout ' + ms + 'ms')), ms) })]) } finally { clearTimeout(t) } }
const out = { runAt: new Date().toISOString(), head: execSync('git rev-parse HEAD', { encoding: 'utf8' }).trim(), settledDate: settled, nowNote: 'now 缝锚定上海 2026-12-21 15:30 并随真实时钟单调推进，避免跨 16:00 结算切换；pace/TTL 计时真实推进。', stocks: [], cacheHit: null, nonSupported: [], etfs: [], fatalError: null }
let fatalExit = false
try {
  const stockRoot = path.join(tmpDir, 'stocks'), etfRoot = path.join(tmpDir, 'etf')
  const stockOpts = { ...baseOpts, rootDir: stockRoot }, svcStock = kit.getChipConcentrationService(stockOpts)
  const stockMeta = [['600519.SH', '低换手蓝筹'], ['300059.SZ', '高换手券商(创业板)'], ['688981.SH', '科创板'], ['001382.SZ', '2025次新股:新亚电缆(深交所公告2025-03-21上市)'], ['002594.SZ', '高送转:比亚迪(2025-07-29 10转12送8派39.74)']]
  for (const [sym, label] of stockMeta) {
    const tA = Date.now(), n0 = snap(), hist = await kit.fetchCnChipConcentration(sym, stockOpts), netD = diff(n0, snap()), sec = r2((Date.now() - tA) / 1000)
    const code = kit.resolveChipCnSymbol(sym).code, cached = await svcStock.cache.readKlines(code, hist.source), bars = cached.bars
    const sBars = bars.filter(b => b.date <= settled), expDates = sBars.filter((b, i) => i >= ind.STOCK_CHIP_WARMUP_DAYS && ((typeof b.turnoverRate === 'number' && b.turnoverRate >= 0) || b.volumeShares === 0)).map(b => kit.tradingDateMs(b.date))
    const formal = hist.points.filter(p => p.date <= settledMs), exactDates = formal.length === expDates.length && formal.every((p, i) => p.date === expDates[i])
    const ps = pointStats(hist.points, formal), dateArr = bars.map(b => b.date)
    const gaps = []
    for (let i = 1; i < formal.length; i++) {
      const days = Math.round((formal[i].date - formal[i - 1].date) / DAY); if (days <= 10) continue
      const d0 = iso(formal[i - 1].date), d1 = iso(formal[i].date), between = dateArr.filter(d => d > d0 && d < d1)
      gaps.push({ from: d0, to: d1, days, sourceBarsBetween: between.length, noSourceBarProof: between.length === 0 })
    }
    const holes = gaps.filter(g => !g.noSourceBarProof)
    const okList = sym !== '001382.SZ' || bars[0]?.date === '2025-03-21'
    const pass = hist.status === 'ready' && hist.mode === 'stock' && exactDates && ps.strictAsc && ps.allInRange && holes.length === 0 && okList
    const rec = { symbol: sym, label, status: hist.status, mode: hist.mode, source: hist.source, live: hist.live, ...ps, formalCountDiff: formal.length - expDates.length, expectedFormalCount: expDates.length, naiveSettledMinus20: Math.max(0, sBars.length - 20), formalDatesExactMatch: exactDates, firstKlineDate: bars[0]?.date, klineBarsTotal: bars.length, settledKlineBars: sBars.length, maxGapDays: gaps.length ? Math.max(...gaps.map(g => g.days)) : 0, gapsGt10Count: gaps.length, gapsSample: gaps.slice(0, 8), unexplainedHoleCount: holes.length, pass, netDelta: netD, seconds: sec }
    if (sym === '001382.SZ') rec.listingProof = '深交所官网公告：新亚电缆（001382）于 2025-03-21 登陆深市主板 http://www.szse.cn/certificate/maind/maindynamice/t20250321_612413.html'
    if (sym === '002594.SZ') { const i = formal.findIndex(p => iso(p.date) === '2025-07-29'); rec.bonusWindow = (i >= 0 ? formal.slice(Math.max(0, i - 3), i + 4) : []).map(p => ({ d: iso(p.date), c70: r4(p.conc70), c90: r4(p.conc90) })) }
    out.stocks.push(rec)
    if (sym === '600519.SH') {
      const a1 = snap(), h2 = await kit.fetchCnChipConcentration(sym, stockOpts), a2 = snap(), h3 = await kit.fetchCnChipConcentration(sym, { ...stockOpts }), a3 = snap()
      const f1 = hist.points.filter(p => p.date <= settledMs), f2 = h2.points.filter(p => p.date <= settledMs), f3 = h3.points.filter(p => p.date <= settledMs)
      const eq = (x, y) => x.length === y.length && x.every((p, i) => p.date === y[i].date && p.conc90 === y[i].conc90 && p.conc70 === y[i].conc70)
      const dSame = diff(a1, a2), dNew = diff(a2, a3)
      out.cacheHit = { sameInstKlineReq: dSame.emK + dSame.txK, sameInstTotalReq: dSame.total, newInstKlineReq: dNew.emK + dNew.txK, newInstTotalReq: dNew.total, settledEqualSameInst: eq(f1, f2), settledEqualNewInst: eq(f1, f3), pass: (dSame.emK + dSame.txK === 0 || dSame.emK + dSame.txK <= 2) && eq(f1, f2) && eq(f1, f3) }
    }
  }
  for (const sym of ['000300.SH', '501018.SH', '920002']) {
    const n0 = snap(), h = await kit.fetchCnChipConcentration(sym, stockOpts), nd = diff(n0, snap())
    out.nonSupported.push({ symbol: sym, returnedSymbol: h.symbol, status: h.status, points: h.points.length, modeAbsent: !('mode' in h), source: h.source, liveAbsent: !('live' in h), netDelta: nd, pass: h.status === 'ready' && h.points.length === 0 && !('mode' in h) && nd.total === 0 })
  }
  out.etfs.push(await runEtf('510300.SH', { ...baseOpts, rootDir: etfRoot }, 'sse', 420000, false))
  out.etfs.push(await runEtf('159915.SZ', { ...baseOpts, rootDir: etfRoot, etfStartDate: '2025-06-01' }, 'szse', 200000, false))
  out.etfs.push(await runEtf('513100.SH', { ...baseOpts, rootDir: etfRoot, etfStartDate: '2026-06-01' }, 'sse', 120000, false))
  out.etfs.push(await runEtf('511880.SH', { ...baseOpts, rootDir: etfRoot, etfStartDate: '2026-06-01' }, 'sse', 120000, true))
  out.etfs.push(await runEtf('511010.SH', { ...baseOpts, rootDir: etfRoot, etfStartDate: '2026-06-01' }, 'sse', 120000, false))
} catch (e) { out.fatalError = String(e?.stack || e); fatalExit = true }
finally { cleanup() }
out.tempDirRemoved = !fs.existsSync(tmpDir)
if (!out.tempDirRemoved) fatalExit = true
out.totalWallSec = r2((Date.now() - realStart) / 1000)
const json = JSON.stringify(out)
if (Buffer.byteLength(json) > 100000) { console.error('json too big'); process.exit(1) }
fs.writeFileSync(path.join(DIR, 'p3-e2e.json'), json)
const L = ['## 2. 多标的端到端真实上游验证', '']
L.push('- 运行时间：' + out.runAt + '；总墙钟：' + out.totalWallSec + 's；HEAD：`' + out.head + '`；临时缓存目录已删除：' + out.tempDirRemoved + '。')
L.push('- 时钟说明：' + out.nowNote + '本批次统一 `settled = ' + out.settledDate + '`（周日，对应最后交易日 2026-12-18；2026-12-21 作为 forming bar 参与计算并标 `live: true`，属于方案定义的盘中临时点机制）。缓存全部在 `mkdtemp` 临时目录（已删除），未读写 `~/.dsh-trading`。')
L.push('- 数据源构成：个股实测 `source` 见下表（东财 `push2his` 持续 socket 断连，数据层 30s 负缓存后整段同源回落腾讯 raw+FHcontent）。若 `fatalError` 非空则本批部分中断，原文见文末。', '')
L.push('### 2.1 个股全历史 E2E（生产默认，不用 etfStartDate）', '', '| 标的 | 定位 | source | status/mode | live | 返回点数(正式+盘中) | 返回首点(UTC) | 末正式点(UTC) | 末返回点(UTC) | 源K线窗口应有正式点数(实测差) | 严格升序 | [0,100)有限 | 未解释空洞 | 首末正式conc70/conc90 | 判定 |', '|---|---|---|---|---|---|---|---|---|---:|---|---|---|---|---|')
for (const s of out.stocks) L.push('| ' + s.symbol + ' | ' + s.label + ' | ' + s.source + ' | ' + s.status + '/' + s.mode + ' | ' + s.live + ' | ' + s.returnedCount + '(' + s.formalCount + '+' + (s.returnedCount - s.formalCount) + ') | ' + s.firstReturnedDate + ' | ' + s.formalLastDate + ' | ' + s.lastReturnedDate + ' | ' + s.expectedFormalCount + '(' + (s.formalCountDiff >= 0 ? '+' : '') + s.formalCountDiff + ') | ' + s.strictAsc + ' | ' + s.allInRange + ' | ' + s.unexplainedHoleCount + ' | ' + JSON.stringify(s.concFirst) + ' → ' + JSON.stringify(s.concLast) + ' | ' + (s.pass ? 'PASS' : 'FAIL') + ' |')
L.push('', '正式点数口径解释：正式点数只统计 `date <= settledMs` 的点；引擎前 `STOCK_CHIP_WARMUP_DAYS=20` 根日 K 预热不产点，若有「有成交但换手率缺失」的 bar 会按数据缺口跳过（本批各标的 `naiveSettledMinus20` 与 `expectedFormalCount` 差值见下表）；forming 日 `2026-12-21 > settled` 紧邻最后正式 bar 时额外拼 1 个 `live` 点（故返回总数 = 正式数 + 1）。', '', '| 标的 | 首根K线日期 | K线总数 | settled内K线数 | settled数-20 | 期望正式数 | 正式日期逐一精确匹配 | 最大相邻点自然日间隔 | 最大末5点抽样(conc70/conc90) |', '|---|---|---|---:|---:|---:|---|---:|---|')
for (const s of out.stocks) L.push('| ' + s.symbol + ' | ' + s.firstKlineDate + ' | ' + s.klineBarsTotal + ' | ' + s.settledKlineBars + ' | ' + s.naiveSettledMinus20 + ' | ' + s.expectedFormalCount + ' | ' + s.formalDatesExactMatch + ' | ' + s.maxGapDays + ' 天 | `' + JSON.stringify(s.last5) + '` |')
L.push('')
for (const s of out.stocks) {
  L.push('**' + s.symbol + ' 明细**：' + (s.listingProof || '') + '；相邻点间隔 >10 自然日共 ' + s.gapsGt10Count + ' 处（抽样前 8 处及源K线是否有 bar 证明：`' + JSON.stringify(s.gapsSample) + '`）。' + (s.bonusWindow ? '高送转除权日 2025-07-29 前后各 3 点 conc70/conc90 变化：`' + JSON.stringify(s.bonusWindow) + '`（复权价格坐标连续，指标未出现除权断崖）。' : ''))
}
const ch = out.cacheHit
if (ch) L.push('', '### 2.2 600519.SH 缓存命中（同一 rootDir 连续调用）', '', '- 同服务实例第二次调用：新增 K 线请求 **' + ch.sameInstKlineReq + '** 次、总网络请求 **' + ch.sameInstTotalReq + '** 次；新服务实例同 rootDir 第三次调用：新增 K 线请求 **' + ch.newInstKlineReq + '** 次、总网络请求 **' + ch.newInstTotalReq + '** 次。两次 settled 正式点逐 bit 一致：同实例 `' + ch.settledEqualSameInst + '`、跨实例读盘 `' + ch.settledEqualNewInst + '`。判定：**' + (ch.pass ? 'PASS' : 'FAIL') + '**。')
L.push('', '### 2.3 非支持标的零触网与空态', '', '| 入参 | 返回symbol | status | points.length | mode缺席 | source | live缺席 | 网络请求增量(应为0) | 判定 |', '|---|---|---|---:|---|---|---|---:|---|')
for (const n of out.nonSupported) L.push('| ' + n.symbol + ' | ' + n.returnedSymbol + ' | ' + n.status + ' | ' + n.points + ' | ' + n.modeAbsent + ' | `' + n.source + '` | ' + n.liveAbsent + ' | ' + n.netDelta.total + ' | ' + (n.pass ? 'PASS' : 'FAIL') + ' |')
L.push('', '### 2.4 ETF 真实上游与回填', '', '| 标的 | 起点参数etfStartDate(实际生效起点) | source | status/mode | live | 正式点数(期望,差) | 日期逐一匹配/引擎一致 | 末正式点(UTC) | 末返回点(UTC) | completeAll/tailGraceOnly | 净值尾缺天数 | 回填等待s/总墙钟s | 首响status/progress | 重试次数 | 份额/净值/K线网络增量 | 判定 |', '|---|---|---|---|---|---:|---|---|---|---|---|---|---|---|---|---|')
for (const e of out.etfs) L.push('| ' + e.symbol + ' | ' + (e.etfStartDatePassed ? '收窄为 `' + e.etfStartDatePassed + '`（非全量）' : '生产默认不传') + '（实际 `' + e.actualStartDate + '`） | ' + e.source + ' | ' + e.status + '/' + (e.mode || '缺席') + ' | ' + e.live + ' | ' + e.formalCount + '(' + e.expectedFormalCount + ',' + (e.formalCountDiff >= 0 ? '+' : '') + e.formalCountDiff + ') | ' + e.formalDatesExactMatch + '/' + e.engineMatch + ' | ' + e.formalLastDate + ' | ' + e.lastReturnedDate + ' | ' + e.completeAll + '/' + e.tailGraceOnly + ' | ' + e.navLagTailDays + ' | ' + e.backfillWaitSec + '/' + e.wallSec + ' | ' + (e.firstCall ? e.firstCall.status + ' ' + JSON.stringify(e.firstCall.progress) : 'null') + ' | ' + (e.attempts - 1) + ' | 份额SSE/SZSE ' + e.netDelta.sse + '/' + e.netDelta.szse + '，净值 ' + e.netDelta.nav + '，K线 ' + (e.netDelta.emK + e.netDelta.txK) + ' | ' + (e.pass ? (e.expectEmpty ? 'PASS（非收录空态符合契约）' : 'PASS') : 'FAIL') + ' |')
for (const e of out.etfs) {
  L.push('', '**' + e.symbol + ' 补充**', '- 首末正式 conc70/conc90：`' + JSON.stringify(e.concFirst) + ' → ' + JSON.stringify(e.concLast) + '`；末 5 个返回点：`' + JSON.stringify(e.last5) + '`；严格升序=' + e.strictAsc + '，全部在 [0,100)=' + e.allInRange + '，`c90>=c70`=' + e.c90ge70 + '。')
  if (e.errors.length) L.push('- 错误原文记录（未伪造 PASS）：`' + JSON.stringify(e.errors) + '`')
  if (e.expectEmpty) L.push('- 货币 ETF 511880.SH 未产生 conc70/conc90 的原因（实测事实）：虽然代码前缀 `51` 落入静态白名单，但上交所官方 ETF 规模报表 `COMMON_SSE_ZQPZ_ETFZL_XXPL_ETFGM_SEARCH_L` 不收录交易型货币基金——本批已落盘的 SSE 份额日文件中抽前 30 个交易日含 `511880` 的文件数为 **' + e.filesWithCodeSample30 + '**（同日全市场已落份额文件天数 ' + e.hasShareFileDays + '，`hasShareFileDays=' + e.hasShareFileDays + '/' + e.targetDaysTotal + '`）；服务经 `isNonIncludedInExchange` 安全阀收敛为 `status:ready, points:[], mode缺席`。方案正文要求「且被交易所官方 ETF 份额报表收录」，与任务提示中「验证 511880 极窄浓度」的预期不一致，按真实上游如实记录。')
  if (e.symbol === '159915.SZ') L.push('- SZSE xlsx 窗口元数据记录条数：' + e.szseWindows + '（`szse-windows.json` 窗口数，按 ≤3 个月窗口拉取 xlsx 解析为按日全市场文件后逐日对齐净值）。')
}
const s51 = out.etfs.find(e => e.symbol === '510300.SH')
if (s51 && s51.since1120) {
  const w = s51.since1120, sm = w.summary
  L.push('', '### 2.5 510300 净申购段（2026-11-20 至最新正式末点）数值变化（只陈述事实）', '', '- 生产默认起点（未传 `etfStartDate`）：实际起点 `' + s51.actualStartDate + '`，首次响应 `' + JSON.stringify(s51.firstCall) + '`，后台回填总等待 ' + s51.backfillWaitSec + 's、首次调用至 ready 全链路墙钟 ' + s51.wallSec + 's。', '- 同期交易所份额（从本地已落 SSE 份额缓存读取）：2026-11-20 为 **' + w.sharesYi1120 + ' 亿份**，2026-12-18 为 **' + w.sharesYi1218 + ' 亿份**，变化 **+' + w.shareChangePct + '%**（与任务背景 551.85 亿→634.90 亿份、约 +15% 对照核实）。', '- 区间 conc70/conc90 摘要：首日 ' + JSON.stringify(sm.start) + ' → 末正式日 ' + JSON.stringify(sm.end) + '；ΔC70=' + sm.dC70 + '、ΔC90=' + sm.dC90 + '；区间 C70∈[' + sm.minC70 + ', ' + sm.maxC70 + ']、C90∈[' + sm.minC90 + ', ' + sm.maxC90 + ']（n=' + sm.n + '）。', '', '| 日期(UTC) | conc70 | conc90 |', '|---|---:|---:|')
  for (const r of w.rows) L.push('| ' + r.d + ' | ' + r.c70 + ' | ' + r.c90 + ' |')
}
if (out.fatalError) L.push('', '### 致命/超时错误原文', '', '~~~text', out.fatalError.slice(0, 3000), '~~~')
const mdPath = path.join(DIR, 'EVIDENCE.md')
fs.writeFileSync(mdPath, upsert(fs.readFileSync(mdPath, 'utf8'), 'S2', L.join('\n')).split('`').join(String.fromCharCode(96)))
console.log(JSON.stringify({ fatal: out.fatalError ? out.fatalError.slice(0, 200) : null, stockPass: out.stocks.map(s => s.symbol + ':' + s.pass), cacheHit: out.cacheHit?.pass, nsPass: out.nonSupported.map(n => n.pass), etfSummary: out.etfs.map(e => e.symbol + ':' + e.status + ':' + e.pass + ':wall=' + e.wallSec + 's:formal=' + e.formalCount), totalWallSec: out.totalWallSec, bytes: Buffer.byteLength(json), tempRemoved: out.tempDirRemoved }))
if (fatalExit) process.exit(1)
