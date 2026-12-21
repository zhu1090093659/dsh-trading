/**
 * 筹码集中度（chip-concentration）纯引擎、预置契约与工具 resolveAux 缝单测。
 * 全部用显式 DI（普通对象/闭包桩函数）注入，零 mock 框架、零等待。 
 */
import { describe, expect, it } from 'vitest'
import {
  CHIP_CONC70_AUX_KEY, CHIP_CONC90_AUX_KEY, CHIP_CONCENTRATION_ALGO_VERSION,
  CHIP_CONCENTRATION_AUX_KEYS, CHIP_PRICE_GRID_DELTA, ETF_CHIP_WARMUP_DAYS, STOCK_CHIP_WARMUP_DAYS,
  alignChipPointsToBars as alignFromModule, chipBinMidPrice, chipPriceToBin,
  computeEtfChipConcentration, computeStockChipConcentration, smoothChipPoints,
  type ChipEtfDayInput, type ChipMassSample, type ChipStockDayInput,
} from '../src/chip-concentration.ts'
import type { AuxPoint } from '../src/aux-series.ts'
import { alignChipPointsToBars as alignFromIndex, isDefinitionAvailableOn, presetDefinitions } from '../src/index.ts'
import { chipConcentrationDefinition } from '../src/presets.ts'
import { createGetIndicatorsTool } from '../src/tool.ts'
import type { Kline } from '../src/types.ts'

const DAY = 86_400_000
const T0 = Date.UTC(2020, 0, 1)

function dailyKlines(count: number, startPrice = 100): Kline[] {
  return Array.from({ length: count }, (_, i) => {
    const openTime = T0 + i * DAY
    const close = startPrice + i
    return {
      openTime, closeTime: openTime + DAY - 1,
      open: close - 1, high: close + 2, low: close - 2, close, volume: 10_000 + i * 10,
    }
  })
}

function spanKline(startDayMs: number, endDayMs: number): Kline {
  return {
    openTime: startDayMs, closeTime: endDayMs + DAY - 1,
    open: 10, high: 11, low: 9, close: 10.5, volume: 1000,
  }
}

function makeStockBars(count: number): ChipStockDayInput[] {
  const out: ChipStockDayInput[] = []
  for (let i = 0; i < count; i += 1) {
    const base = 20 + i * 0.015 + 4 * Math.sin(i / 11) + 2 * Math.cos(i / 5)
    const openQ = base * 0.99
    const closeQ = base * 1.01
    const highQ = Math.max(openQ, closeQ) * 1.02
    const lowQ = Math.min(openQ, closeQ) * 0.98
    const f = i < 120 ? 0.8 : 1
    const closeRaw = closeQ / f
    const turnoverRate = i % 17 === 0 ? 0 : 0.3 + ((i * 37) % 700) / 100
    out.push({
      date: T0 + i * DAY, openQ, highQ, lowQ, closeQ, closeRaw,
      volumeShares: 1_000_000 + (i % 23) * 50_000,
      vwapRaw: (closeRaw + closeRaw * 0.995) / 2,
      turnoverRate,
    })
  }
  return out
}

function makeEtfBars(count: number): ChipEtfDayInput[] {
  const out: ChipEtfDayInput[] = []
  let shares = 5_000_000_000
  for (let i = 0; i < count; i += 1) {
    if (i > 0 && i % 9 === 0) shares *= 1.08
    if (i > 0 && i % 14 === 0) shares *= 0.85
    const navRaw = 3 + i * 0.002 + 0.15 * Math.sin(i / 7)
    const f = i < 90 ? 0.95 : 1
    const closeQ = navRaw
    const closeRaw = closeQ / f
    const openQ = closeQ * 0.997
    const highQ = closeQ * 1.012
    const lowQ = closeQ * 0.988
    out.push({
      date: T0 + i * DAY, openQ, highQ, lowQ, closeQ, closeRaw,
      volumeShares: shares * (0.02 + (i % 11) * 0.01),
      vwapRaw: closeRaw, shares, navRaw,
    })
  }
  return out
}

describe('筹码集中度纯引擎与常量契约', () => {
  it('用户读取冻结常量与对数价格格时，版本、aux 键字面量与 bin 中值往返关系准确', () => {
    // Given 引擎导出的冻结常量与若干 bin 编号
    const bins = [-500, 0, 500, 2300, 7000]
    // When 读取常量并对每个 bin 的中值价格反算 bin 编号
    const roundTrips = bins.map(k => chipPriceToBin(chipBinMidPrice(k)))
    // Then 常量逐字符合冻结规格，bin 中值稳定落回本 bin
    expect(CHIP_CONCENTRATION_ALGO_VERSION).toBe(1)
    expect(CHIP_CONC90_AUX_KEY).toBe('cn-chip-conc90')
    expect(CHIP_CONC70_AUX_KEY).toBe('cn-chip-conc70')
    expect(CHIP_CONCENTRATION_AUX_KEYS).toEqual(['cn-chip-conc90', 'cn-chip-conc70'])
    expect(CHIP_PRICE_GRID_DELTA).toBeCloseTo(Math.log(1.002), 15)
    expect(STOCK_CHIP_WARMUP_DAYS).toBe(20)
    expect(ETF_CHIP_WARMUP_DAYS).toBe(60)
    expect(roundTrips).toEqual(bins)
  })

  it('用户对个股序列做任意前缀截断时，产出点与全量序列对应前缀逐 bit 相等', () => {
    // Given 含复权因子切换与零换手日的 900 根个股日输入
    const bars = makeStockBars(900)
    // When 全量计算并分别截取多个前缀长度计算
    const full = computeStockChipConcentration(bars)
    const cuts = [1, 19, 20, 21, 119, 121, 377, 899]
    const matches = cuts.map((n) => {
      const prefix = computeStockChipConcentration(bars.slice(0, n))
      const expected = full.filter(p => p.date <= (bars[n - 1]?.date ?? 0))
      return JSON.stringify(prefix) === JSON.stringify(expected)
    })
    // Then 每个前缀截断结果都与全量前缀逐 bit 一致，且第 20 根下标才开始出点
    expect(full.length).toBeGreaterThan(800)
    expect(full[0]?.date).toBe(bars[20]?.date)
    expect(matches.every(Boolean)).toBe(true)
  })

  it('用户对 ETF 序列做任意前缀截断时，申赎递推结果与全量序列前缀逐 bit 相等', () => {
    // Given 含多轮净申购与净赎回的 400 根 ETF 日输入
    const bars = makeEtfBars(400)
    // When 全量计算并截取多个前缀
    const full = computeEtfChipConcentration(bars)
    const cuts = [1, 59, 60, 61, 150, 399]
    const matches = cuts.map((n) => {
      const prefix = computeEtfChipConcentration(bars.slice(0, n))
      const expected = full.filter(p => p.date <= (bars[n - 1]?.date ?? 0))
      return JSON.stringify(prefix) === JSON.stringify(expected)
    })
    // Then 前缀逐 bit 不变，且第 60 根下标（第 61 个交易日）才开始出点
    expect(full[0]?.date).toBe(bars[60]?.date)
    expect(matches.every(Boolean)).toBe(true)
  })

  it('用户运行个股与 ETF 全历史递推时，每日总质量守恒相对误差小于 1e-12 且浓度落在 [0, 100)', () => {
    // Given 个股（含极端换手交替）与 ETF（含大额申赎）各 700 根序列
    const stockBars = makeStockBars(700).map((b, i) => ({ ...b, turnoverRate: i % 5 === 0 ? 99.5 : 0.001 }))
    const etfBars = makeEtfBars(700).map((b, i) => ({ ...b, shares: b.shares! * (i % 7 === 0 ? 3 : 1) }))
    const stockMass: ChipMassSample[] = []
    const etfMass: ChipMassSample[] = []
    // When 开启质量观测回调跑完整递推
    const sp = computeStockChipConcentration(stockBars, { onMass: s => stockMass.push(s) })
    const ep = computeEtfChipConcentration(etfBars, { onMass: s => etfMass.push(s) })
    // Then 每日质量误差均 < 1e-12，浓度有限且满足 0 <= C70 <= C90 < 100
    expect(stockMass).toHaveLength(700)
    expect(etfMass).toHaveLength(700)
    expect(stockMass.every(s => Math.abs(s.totalMass - s.expectedMass) < 1e-12)).toBe(true)
    expect(etfMass.every(s => Math.abs(s.totalMass - s.expectedMass) / s.expectedMass < 1e-12)).toBe(true)
    for (const p of [...sp, ...ep]) {
      expect(Number.isFinite(p.conc90) && Number.isFinite(p.conc70)).toBe(true)
      expect(p.conc90).toBeGreaterThanOrEqual(0)
      expect(p.conc90).toBeLessThan(100)
      expect(p.conc70).toBeGreaterThanOrEqual(0)
      expect(p.conc70).toBeLessThan(100)
      expect(p.conc90).toBeGreaterThanOrEqual(p.conc70)
    }
    expect(sp.length).toBeGreaterThan(0)
    expect(ep.length).toBeGreaterThan(0)
  })

  it('用户缩放不复权价格与均价尺度时，前复权因子吸收尺度变化使结果逐 bit 不变', () => {
    // Given 同一前复权价格路径下两组相差 4 倍（2 的幂，二进制浮点精确缩放）的不复权价格与均价
    const base = makeStockBars(120)
    const scaledRaw = base.map(b => ({ ...b, closeRaw: b.closeRaw * 4, vwapRaw: b.vwapRaw! * 4 }))
    // When 分别计算两条序列
    const p1 = computeStockChipConcentration(base)
    const p2 = computeStockChipConcentration(scaledRaw)
    // Then f_t 与 vwapQ 同步吸收尺度，产出逐 bit 完全一致
    expect(p2).toEqual(p1)
    expect(p1.length).toBe(100)
  })

  it('用户整体缩放名义价格水平时，浓度比值在固定对数格分辨率内保持稳定', () => {
    // Given 同一序列按原价与整体放大 10 倍两种名义尺度表示（OHLC、raw 与均价同步乘 10）
    const base = makeStockBars(200)
    const scaledAll = base.map(b => ({
      ...b, openQ: b.openQ * 10, highQ: b.highQ * 10, lowQ: b.lowQ * 10,
      closeQ: b.closeQ * 10, closeRaw: b.closeRaw * 10, vwapRaw: b.vwapRaw! * 10,
    }))
    // When 分别计算浓度
    const p1 = computeStockChipConcentration(base)
    const p2 = computeStockChipConcentration(scaledAll)
    // Then 值域与点数一致，浓度差异远小于单格相对宽度（0.2% 格相位差量级）
    expect(p2).toHaveLength(p1.length)
    const maxDiff = Math.max(...p1.map((p, i) => Math.abs(p.conc90 - p2[i]!.conc90)))
    expect(maxDiff).toBeLessThan(0.5)
  })

  it('用户遇到一字板连续交易日时，全部质量落单一 bin 且两种集中度归零', () => {
    // Given 40 根 open=high=low=close 的一字板，价格相同但换手率不为零
    const bars: ChipStockDayInput[] = Array.from({ length: 40 }, (_, i) => ({
      date: T0 + i * DAY, openQ: 50, highQ: 50, lowQ: 50, closeQ: 50, closeRaw: 50,
      volumeShares: 100_000, vwapRaw: 50, turnoverRate: 5 + (i % 10),
    }))
    // When 计算个股筹码集中度
    const points = computeStockChipConcentration(bars)
    // Then 预热后每根 conc90 与 conc70 都严格为 0
    expect(points).toHaveLength(20)
    expect(points.every(p => p.conc90 === 0 && p.conc70 === 0)).toBe(true)
  })

  it('用户遇到零换手与停牌零成交时，筹码分布保持不变且不当作数据缺口', () => {
    // Given 前 30 天正常交易形成分布，之后交替给 turnoverRate=0 与 volume=0/换手缺失的停牌日
    const bars = makeStockBars(60).map((b, i) => i < 30 ? b : (
      i % 2 === 0 ? { ...b, turnoverRate: 0 } : { ...b, volumeShares: 0, turnoverRate: undefined }
    ))
    // When 计算个股浓度
    const points = computeStockChipConcentration(bars)
    // Then 第 30 根之后每个交易日都有点且浓度与第 30 根完全相同（分布不动、停牌不丢点）
    expect(points).toHaveLength(40)
    const anchor = points.find(p => p.date === bars[29]!.date)
    expect(anchor).toBeDefined()
    for (const p of points.filter(p => p.date >= bars[29]!.date)) {
      expect(p.conc90).toBe(anchor!.conc90)
      expect(p.conc70).toBe(anchor!.conc70)
    }
  })

  it('用户遇到有成交但换手率缺失时，当日视为数据缺口不出点而不把缺失当作 0', () => {
    // Given 对照组全序列换手齐全，实验组第 35 根有成交量但 turnoverRate 为 undefined
    const base = makeStockBars(60)
    const missing = base.map((b, i) => i === 35 ? { ...b, turnoverRate: undefined } : b)
    // When 分别计算
    const basePoints = computeStockChipConcentration(base)
    const gapPoints = computeStockChipConcentration(missing)
    // Then 对照组第 35 天有点，实验组第 35 天无点（曲线断开），其余已有点完全不受未来缺口影响
    const gapDate = base[35]!.date
    expect(basePoints.some(p => p.date === gapDate)).toBe(true)
    expect(gapPoints.some(p => p.date === gapDate)).toBe(false)
    expect(gapPoints.filter(p => p.date < gapDate)).toEqual(basePoints.filter(p => p.date < gapDate))
    expect(gapPoints.length).toBe(basePoints.length - 1)
  })

  it('用户遇到超过 100% 的超大换手时，tau 收敛到 1 并在一日内完全替换旧筹码', () => {
    // Given 两条前 60 天价格完全不同的历史，第 61 天为同一根大换手 K 线
    const lowHist = makeStockBars(61)
    const highHist = makeStockBars(61).slice(0, 60).map((b, i) => ({
      ...b, openQ: 500 + i, highQ: 510 + i, lowQ: 490 + i, closeQ: 505 + i, closeRaw: 505 + i, vwapRaw: 505 + i,
    }))
    const bigDay: ChipStockDayInput = {
      date: T0 + 60 * DAY, openQ: 40, highQ: 42, lowQ: 38, closeQ: 41, closeRaw: 41,
      volumeShares: 5_000_000, vwapRaw: 40.5, turnoverRate: 260,
    }
    const at100: ChipStockDayInput = { ...bigDay, turnoverRate: 100 }
    // When 拼接计算
    const pA = computeStockChipConcentration([...lowHist.slice(0, 60), bigDay])
    const pB = computeStockChipConcentration([...highHist, bigDay])
    const p100 = computeStockChipConcentration([...highHist, at100])
    // Then 当日产出逐 bit 相同（260% 与 100% 等价，旧筹码清零）
    const lastA = pA[pA.length - 1]
    expect(lastA?.date).toBe(bigDay.date)
    expect(pB[pB.length - 1]).toEqual(lastA)
    expect(p100[p100.length - 1]).toEqual(lastA)
  })

  it('用户经历 10 送 10 与现金分红除权时，前复权坐标保证成本宽度不跳变', () => {
    // Given 参考连续序列与两条分别含 10 送 10（拆股因子 2）、含现金分红的等价复权序列
    const ref = makeStockBars(120).map(b => ({ ...b, closeRaw: b.closeQ, vwapRaw: (b.lowQ + b.highQ) / 2 }))
    const splitBars = ref.map((b, i) => i >= 55
      ? { ...b, closeRaw: b.closeRaw / 2, vwapRaw: b.vwapRaw! / 2 }
      : b)
    const divFactor = 0.975
    // 现金分红场景：除息前不复权价与均价更高（含息），前复权价已下调 divFactor 保持连续；
    // f_t = closeQ/closeRaw = divFactor 会把真实均价正确折算回前复权区间。
    const divAdjusted = ref.map((b, i) => i < 55
      ? { ...b, closeRaw: b.closeRaw / divFactor, vwapRaw: b.vwapRaw! / divFactor }
      : b)
    // When 分别计算
    const refPoints = computeStockChipConcentration(ref)
    const splitPoints = computeStockChipConcentration(splitBars)
    const divPoints = computeStockChipConcentration(divAdjusted)
    // Then 10 送 10（2 的幂因子）逐 bit 一致；现金分红非 2 幂因子误差在 1e-12 以内
    expect(splitPoints).toEqual(refPoints)
    expect(divPoints).toHaveLength(refPoints.length)
    for (let i = 0; i < refPoints.length; i += 1) {
      expect(Math.abs(divPoints[i]!.conc90 - refPoints[i]!.conc90)).toBeLessThan(1e-10)
      expect(Math.abs(divPoints[i]!.conc70 - refPoints[i]!.conc70)).toBeLessThan(1e-10)
    }
  })

  it('用户在 ETF 净申购日以远离二级区间的净值入账新增份额时，新增筹码不摊入二级市场区间', () => {
    // Given 前 70 天在极窄价格区间 4.00 附近微幅波动且份额不变，第 71 天实验组份额翻倍且净值在 6.0
    const base: ChipEtfDayInput[] = Array.from({ length: 70 }, (_, i) => ({
      date: T0 + i * DAY, openQ: 4, highQ: 4.004, lowQ: 3.996, closeQ: 4, closeRaw: 4,
      volumeShares: 100_000_000, vwapRaw: 4, shares: 10_000_000_000, navRaw: 4,
    }))
    const subDay: ChipEtfDayInput = {
      ...base[69]!, date: T0 + 70 * DAY, shares: 20_000_000_000, navRaw: 6.0, vwapRaw: 4, volumeShares: 50_000_000,
    }
    const flatDay: ChipEtfDayInput = { ...subDay, shares: 10_000_000_000, navRaw: 4 }
    // When 对比净申购日与份额不变日
    const withSub = computeEtfChipConcentration([...base, subDay], { warmupDays: 60 })
    const withoutSub = computeEtfChipConcentration([...base, flatDay], { warmupDays: 60 })
    // Then 份额不变组仍极度集中（conc90 很小），净申购组一半筹码落在 5.0 净值格使 conc90 显著拉大
    const lastSub = withSub[withSub.length - 1]
    const lastFlat = withoutSub[withoutSub.length - 1]
    expect(lastSub?.date).toBe(subDay.date)
    expect(lastFlat!.conc90).toBeLessThan(1)
    expect(lastSub!.conc90).toBeGreaterThan(15)
  })

  it('用户在完整 6068 根全历史个股规模下运行时，计算保持在毫秒到百毫秒级且值全部有效', () => {
    // Given 6068 根（对标 600519 全上市根数）合成日线
    const bars = makeStockBars(6068)
    // When 计时运行纯函数引擎
    const start = Date.now()
    const points = computeStockChipConcentration(bars)
    const elapsedMs = Date.now() - start
    // Then 产出根数正确、值域合法、耗时宽松上限内（避免 O(N×全价格域) 暴力扫描）
    expect(points).toHaveLength(6068 - STOCK_CHIP_WARMUP_DAYS)
    expect(points.every(p => p.conc90 >= 0 && p.conc90 < 100)).toBe(true)
    expect(elapsedMs).toBeLessThan(3000)
  })
})

describe('筹码集中度预置与共享对齐函数', () => {
  it('用户在预置名册中读取筹码集中度时，元数据、参数、aux 键与默认适用范围逐项符合冻结规格', () => {
    // Given 预置列表与 chipConcentrationDefinition
    const fromList = presetDefinitions().find(d => d.id === 'chip-concentration')
    // When 读取元数据与多市场可用性
    const def = chipConcentrationDefinition
    // Then 全部字段与冻结契约一致，不设 defaultActive，compute 返回空
    expect(fromList).toBe(def)
    expect(def.title).toBe('筹码集中度')
    expect(def.pane).toBe('sub')
    expect(def.markets).toEqual(['cn'])
    expect(def.defaultActive).toBeUndefined()
    expect(def.defaultApplyScope).toEqual({ cn: { enabled: true, intervals: ['1d', '1w', '1M'] } })
    expect(def.params).toEqual([{ key: 'smooth', label: '平滑周期', default: 1, min: 1, max: 60 }])
    expect(def.aux).toEqual(['cn-chip-conc90', 'cn-chip-conc70'])
    expect(isDefinitionAvailableOn(def, 'cn')).toBe(true)
    expect(isDefinitionAvailableOn(def, 'hk')).toBe(false)
    expect(isDefinitionAvailableOn(def, 'crypto')).toBe(false)
    expect(def.compute(dailyKlines(30), { smooth: 1 })).toEqual([])
  })

  it('用户对日频点序列先做 smooth 日 SMA 再按因果交易日对齐时，前 smooth-1 天不产点且周 K 不取下周值', () => {
    // Given 连续 6 个交易日的日频序列（conc90 值 10..60）与日线 + 跨区间周 K
    const days = Array.from({ length: 6 }, (_, i) => T0 + i * DAY)
    const c90: AuxPoint[] = days.map((d, i) => ({ date: d, value: (i + 1) * 10 }))
    const c70: AuxPoint[] = days.map((d, i) => ({ date: d, value: (i + 1) * 5 }))
    const dailyBars = days.map(d => spanKline(d, d))
    // When smooth=3 计算日线与两根周 K（第 2 根周 K 覆盖第 5~8 天，区间内有 d4/d5 点）
    const dailyOut = chipConcentrationDefinition.computeAux!(dailyBars, { smooth: 3 }, {
      [CHIP_CONC90_AUX_KEY]: c90, [CHIP_CONC70_AUX_KEY]: c70,
    })
    const wkStarts = [Date.UTC(2026, 7, 14), Date.UTC(2026, 7, 21), Date.UTC(2026, 7, 28), Date.UTC(2026, 8, 4)]
    const weekBars: Kline[] = wkStarts.map(openTime => ({
      openTime, closeTime: openTime + 7 * DAY - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 100,
    }))
    const wkPoints: AuxPoint[] = [
      { date: Date.UTC(2026, 7, 12), value: 12 }, { date: Date.UTC(2026, 7, 14), value: 14 },
      { date: Date.UTC(2026, 7, 20), value: 20 }, { date: Date.UTC(2026, 7, 21), value: 21 },
      { date: Date.UTC(2026, 7, 27), value: 27 },
    ]
    const weekOut = chipConcentrationDefinition.computeAux!(weekBars, { smooth: 1 }, {
      [CHIP_CONC90_AUX_KEY]: wkPoints, [CHIP_CONC70_AUX_KEY]: wkPoints,
    })
    // Then 日线前 2 根 undefined，其后为 SMA3 值 20/30/40/50；周 K 取区间内最新 SMA2 值
    expect(dailyOut).toHaveLength(2)
    expect(dailyOut[0]).toMatchObject({ key: '90集中度%', kind: 'line', color: '#3b82f6', precision: 2 })
    expect(dailyOut[1]).toMatchObject({ key: '70集中度%', kind: 'line', color: '#e6a23c', precision: 2 })
    expect(dailyOut[0]!.values).toEqual([undefined, undefined, 20, 30, 40, 50])
    expect(dailyOut[1]!.values).toEqual([undefined, undefined, 10, 15, 20, 25])
    expect(dailyOut[0]!.values).toHaveLength(dailyBars.length)
    // 真实周 K 取各自周期末交易日(08-14/08-21/08-28)及上周之后的新点：14 / 21 / 27，最后一周区间内无点留 undefined
    expect(weekOut[0]!.values).toEqual([14, 21, 27, undefined])
    expect(weekOut[0]!.values).toHaveLength(weekBars.length)
  })

  it('用户缺任一声明序列键或某键为空时，computeAux 返回空数组而不画半块', () => {
    // Given 合法日线与若干缺键组合
    const bars = dailyKlines(4)
    const pts: AuxPoint[] = [{ date: bars[0]!.openTime, value: 12 }]
    // When 分别缺 c70、缺 c90、c70 为空数组
    const missing70 = chipConcentrationDefinition.computeAux!(bars, { smooth: 1 }, { [CHIP_CONC90_AUX_KEY]: pts })
    const missing90 = chipConcentrationDefinition.computeAux!(bars, { smooth: 1 }, { [CHIP_CONC70_AUX_KEY]: pts })
    const empty70 = chipConcentrationDefinition.computeAux!(bars, { smooth: 1 }, { [CHIP_CONC90_AUX_KEY]: pts, [CHIP_CONC70_AUX_KEY]: [] })
    // Then 全部返回空输出
    expect(missing70).toEqual([])
    expect(missing90).toEqual([])
    expect(empty70).toEqual([])
  })

  it('用户在外部序列含非有限脏数据时，values 只含有限数或 undefined 绝不泄漏 NaN', () => {
    // Given 含 NaN 与 Infinity 的日频点
    const bars = dailyKlines(5)
    const dirty: AuxPoint[] = bars.map((b, i) => ({ date: b.openTime, value: i === 1 ? Number.NaN : i === 2 ? Number.POSITIVE_INFINITY : 20 }))
    // When smooth=1 计算
    const out = chipConcentrationDefinition.computeAux!(bars, { smooth: 1 }, {
      [CHIP_CONC90_AUX_KEY]: dirty, [CHIP_CONC70_AUX_KEY]: dirty,
    })
    // Then 输出长度严格等于 bars.length，每个值是有限数或 undefined
    expect(out).toHaveLength(2)
    for (const o of out) {
      expect(o.values).toHaveLength(bars.length)
      expect(o.values.every(v => v === undefined || (typeof v === 'number' && Number.isFinite(v)))).toBe(true)
    }
  })

  it('用户读取筹码专用对齐函数时，引擎模块与包入口导出同一函数且日线严格当日匹配不前向填充', () => {
    // Given 模块与桶文件两个导入路径与相邻两根日线
    const bars = [spanKline(T0, T0), spanKline(T0 + DAY, T0 + DAY)]
    const points: AuxPoint[] = [{ date: T0, value: 3 }]
    // When 调用 alignChipPointsToBars
    const aligned = alignFromModule(bars, points)
    // Then 两条导入路径同一引用，第 2 根日线当日无点即为 undefined，绝不沿用昨日值
    expect(alignFromIndex).toBe(alignFromModule)
    expect(aligned).toEqual([3, undefined])
    expect(aligned).toHaveLength(bars.length)
  })

  it('用户对参数 smooth 调用日频 SMA 辅助函数时，前 period-1 天不产点且 smooth=1 原样透传', () => {
    // Given 5 条日频点与 period=2、period=1、period=8
    const points: AuxPoint[] = [10, 20, 30, 40, 50].map((v, i) => ({ date: T0 + i * DAY, value: v }))
    // When 计算不同周期 SMA
    const p2 = smoothChipPoints(points, 2)
    const p1 = smoothChipPoints(points, 1)
    const p8 = smoothChipPoints(points, 8)
    // Then p2 长度 4 值为 15/25/35/45，p1 等值同序，p8 为空
    expect(p2).toEqual([
      { date: T0 + DAY, value: 15 }, { date: T0 + 2 * DAY, value: 25 },
      { date: T0 + 3 * DAY, value: 35 }, { date: T0 + 4 * DAY, value: 45 },
    ])
    expect(p1).toEqual(points)
    expect(p8).toEqual([])
  })
})

describe('cn_get_indicators 的 resolveAux 缝', () => {
  const chipPoints = (bars: readonly Kline[]): AuxPoint[] => bars.map((b, i) => ({ date: b.openTime, value: 5 + (i % 7) * 1.5 }))

  function auxMapFor(bars: readonly Kline[]) {
    const pts = chipPoints(bars)
    return { [CHIP_CONC90_AUX_KEY]: pts, [CHIP_CONC70_AUX_KEY]: pts.map(p => ({ date: p.date, value: p.value / 2 })) }
  }

  it('用户在未传 resolveAux 的 cn 与 hk 工具中查询 aux 指标时，保持原不可用说明逐字不变', async () => {
    // Given 不传 resolveAux 的 cn 与 hk 工具
    const bars = dailyKlines(80)
    const cnTool = createGetIndicatorsTool({ marketData: { getKlines: async () => bars }, market: 'cn' })
    const hkTool = createGetIndicatorsTool({ marketData: { getKlines: async () => bars }, market: 'hk' })
    // When 请求筹码集中度 / 港股通持股比例
    const cnText = await cnTool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'chip-concentration' }) as string
    const hkText = await hkTool.execute({ symbol: '00700.HK', interval: '1d', indicators: 'hk-connect-holding' }) as string
    // Then 原说明行逐字不变且不产出空标题
    expect(cnText).toContain('筹码集中度: 需要宿主行情副图数据（本工具面不可用）')
    expect(hkText).toContain('港股通持股比例: 需要宿主行情副图数据（本工具面不可用）')
    expect(cnText).not.toContain('筹码集中度 (')
  })

  it('用户传入 resolveAux 并在日/周/月级别请求筹码集中度时，输出 smooth=1 的 latest 与 tail 读数', async () => {
    // Given 注入记录参数并返回两条序列的 resolveAux，工具默认参数 smooth=1
    const bars = dailyKlines(100)
    const calls: Array<{ keys: readonly string[]; market: string; symbol: string }> = []
    const tool = createGetIndicatorsTool({
      marketData: { getKlines: async () => bars }, market: 'cn',
      resolveAux: async (keys, market, symbol) => {
        calls.push({ keys, market, symbol })
        return auxMapFor(bars)
      },
    })
    // When 请求 chip-concentration，points=5
    const text = await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'chip-concentration', points: 5 }) as string
    const expected = chipConcentrationDefinition.computeAux!(bars, { smooth: 1 }, auxMapFor(bars))
    const expected90 = expected[0]!.values
    const last90 = expected90[expected90.length - 1]
    // Then 调用参数为两条冻结键与 cn/symbol，正文按 latest=/tail= 输出两条读数
    expect(calls).toEqual([{ keys: [CHIP_CONC90_AUX_KEY, CHIP_CONC70_AUX_KEY], market: 'cn', symbol: '600519.SH' }])
    expect(text).toContain('筹码集中度 (smooth=1):')
    expect(text).toContain('  90集中度% latest=' + String(last90) + ' tail=' + JSON.stringify(expected90.slice(-5)))
    expect(text).toContain('  70集中度% latest=')
    expect(text).not.toContain('需要宿主行情副图数据')
  })

  it('用户在分钟级别请求筹码集中度且已传 resolveAux 时，给明确级别提示且不影响同次其它指标', async () => {
    // Given resolveAux 可用，但请求 interval=15m
    let auxCalls = 0
    const bars = dailyKlines(60)
    const tool = createGetIndicatorsTool({
      marketData: { getKlines: async () => bars }, market: 'cn',
      resolveAux: async () => { auxCalls += 1; return auxMapFor(bars) },
    })
    // When 同时请求 chip-concentration 与 ma
    const text = await tool.execute({ symbol: '600519.SH', interval: '15m', indicators: 'chip-concentration,ma' }) as string
    // Then 输出明确级别提示，未打 resolveAux，MA 照常出读数
    expect(text).toContain('筹码集中度: 仅日线/周线/月线（1d/1w/1M）适用，当前级别 15m')
    expect(auxCalls).toBe(0)
    expect(text).toContain('MA5 latest=')
  })

  it('用户在 resolveAux 返回未就绪或抛错时，工具给一行如实说明且绝不中断同次其它指标', async () => {
    // Given 四种异常/未就绪返回：undefined、空键、缺一键、抛错
    const bars = dailyKlines(60)
    const full = auxMapFor(bars)
    const cases: Array<() => Promise<Record<string, readonly AuxPoint[]> | undefined>> = [
      async () => undefined,
      async () => ({ ...full, [CHIP_CONC70_AUX_KEY]: [] }),
      async () => ({ [CHIP_CONC90_AUX_KEY]: full[CHIP_CONC90_AUX_KEY]! }),
      async () => { throw new Error('upstream down') },
    ]
    // When 逐个执行同时包含 chip-concentration 与 ma 的请求
    const results: string[] = []
    for (const run of cases) {
      const tool = createGetIndicatorsTool({
        marketData: { getKlines: async () => bars }, market: 'cn', resolveAux: run,
      })
      results.push(await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'chip-concentration,ma' }) as string)
    }
    // Then 四次都输出未就绪说明行、不抛错，MA 均正常出值
    expect(results).toHaveLength(4)
    for (const text of results) {
      expect(text).toContain('筹码集中度: 外部序列未就绪（仍在回填或未取到数据），本工具面未产出数值')
      expect(text).toContain('MA5 latest=')
    }
  })
})

describe('筹码集中度因果对齐真实时间戳向量与工具白名单', () => {
  const D = 86_400_000
  function realBar(openTime: number, durationDays: number): Kline {
    return { openTime, closeTime: openTime + durationDays * D - 1, open: 10, high: 11, low: 9, close: 10, volume: 100 }
  }
  const dayMs = (s: string): number => Date.parse(s + 'T00:00:00Z')

  it('用户用真实腾讯与东财 K 线时间戳对齐时，周/月不吃下一周期值且日线当日缺点不填昨日', () => {
    // Given Lead 给定的真实时间戳向量：1w/1M 周期末交易日 open 与跨区间干扰点
    const pW: AuxPoint[] = [{ date: dayMs('2026-08-21'), value: 21 }, { date: dayMs('2026-08-27'), value: 27 }]
    const txW = alignFromModule([
      realBar(Date.UTC(2026, 7, 14), 7), realBar(Date.UTC(2026, 7, 21), 7),
    ], pW)
    const emW = alignFromModule([
      realBar(Date.UTC(2026, 7, 13, 16, 0), 7), realBar(Date.UTC(2026, 7, 20, 16, 0), 7),
    ], pW)
    const pM: AuxPoint[] = [{ date: dayMs('2026-07-31'), value: 731 }, { date: dayMs('2026-08-28'), value: 828 }]
    const txM = alignFromModule([
      realBar(Date.UTC(2026, 5, 30), 30), realBar(Date.UTC(2026, 6, 31), 30),
    ], pM)
    const pD1: AuxPoint[] = [{ date: dayMs('2026-08-20'), value: 20 }]
    const emBarsD = [realBar(Date.UTC(2026, 7, 20, 16, 0), 1)]
    const txBarsD = [realBar(Date.UTC(2026, 7, 21), 1)]
    const emDMiss = alignFromModule(emBarsD, pD1)
    const txDMiss = alignFromModule(txBarsD, pD1)
    const pD2: AuxPoint[] = [...pD1, { date: dayMs('2026-08-21'), value: 21 }]
    const emDFull = alignFromModule(emBarsD, pD2)
    const txDFull = alignFromModule(txBarsD, pD2)
    // Then 核心向量精确为 21 / 21 / 731 / undefined，补上 08-21 后两种日线都为 21
    expect(txW[1]).toBe(21)
    expect(emW[1]).toBe(21)
    expect(txM[1]).toBe(731)
    expect(emDMiss[0]).toBeUndefined()
    expect(txDMiss[0]).toBeUndefined()
    expect(emDFull[0]).toBe(21)
    expect(txDFull[0]).toBe(21)
    expect(txW[0]).toBeUndefined()
    expect(txW).toHaveLength(2)
  })

  it('用户在 1w 工具调用走 computeAux 因果对齐时，末根周 K 读到本周五 21 而非下周 27', async () => {
    // Given 两根真实腾讯周 K（08-14 与 08-21）与含下周 08-27 干扰点的 aux
    const bars = [
      realBar(Date.UTC(2026, 7, 14), 7), realBar(Date.UTC(2026, 7, 21), 7),
    ]
    const pts: AuxPoint[] = [{ date: dayMs('2026-08-21'), value: 21 }, { date: dayMs('2026-08-27'), value: 27 }]
    const tool = createGetIndicatorsTool({
      marketData: { getKlines: async () => bars },
      market: 'cn',
      resolveAux: async () => ({ [CHIP_CONC90_AUX_KEY]: pts, [CHIP_CONC70_AUX_KEY]: pts }),
    })
    // When 请求 chip-concentration @ 1w
    const text = await tool.execute({ symbol: '510300.SH', interval: '1w', indicators: 'chip-concentration' }) as string
    // Then 输出 90/70 读数末点为 21 而非 27，且首根预热/窗口前无点序列化为 null
    expect(text).toContain('  90集中度% latest=21 tail=')
    expect(text).toContain('  70集中度% latest=21 tail=')
    expect(text).toContain('tail=[null,21]')
    expect(text).not.toContain('latest=27')
  })

  it('用户给工具配 resolveAuxKeys 白名单时，未接管的 cn-etf-rescue 在 1d 与 15m 都与无 resolveAux 基线逐字相等', async () => {
    // Given 同一 bars 下的基线工具与注入筹码 resolveAux + resolveAuxKeys 的工具
    const bars = Array.from({ length: 40 }, (_, i) => realBar(Date.UTC(2026, 0, 5) + i * D, 1))
    const baseline = createGetIndicatorsTool({ marketData: { getKlines: async () => bars }, market: 'cn' })
    const withKeys = createGetIndicatorsTool({
      marketData: { getKlines: async () => bars },
      market: 'cn',
      resolveAux: async () => ({
        [CHIP_CONC90_AUX_KEY]: bars.map(b => ({ date: Math.floor((b.openTime + 8 * 3_600_000) / D) * D, value: 12 })),
        [CHIP_CONC70_AUX_KEY]: bars.map(b => ({ date: Math.floor((b.openTime + 8 * 3_600_000) / D) * D, value: 8 })),
      }),
      resolveAuxKeys: [CHIP_CONC90_AUX_KEY, CHIP_CONC70_AUX_KEY],
    })
    // When 在 1d 与 15m 请求 cn-etf-rescue，并在 1d 请求 chip-concentration
    const base1d = await baseline.execute({ symbol: '510300.SH', interval: '1d', indicators: 'cn-etf-rescue' }) as string
    const wh1d = await withKeys.execute({ symbol: '510300.SH', interval: '1d', indicators: 'cn-etf-rescue' }) as string
    const base15m = await baseline.execute({ symbol: '510300.SH', interval: '15m', indicators: 'cn-etf-rescue' }) as string
    const wh15m = await withKeys.execute({ symbol: '510300.SH', interval: '15m', indicators: 'cn-etf-rescue' }) as string
    const chipText = await withKeys.execute({ symbol: '510300.SH', interval: '1d', indicators: 'chip-concentration' }) as string
    // Then 未接管的 aux 指标两实例输出逐字相等且为原文案，chip-concentration 正常出数值
    expect(wh1d).toBe(base1d)
    expect(wh15m).toBe(base15m)
    expect(wh1d).toContain('ETF托底: 需要宿主行情副图数据（本工具面不可用）')
    expect(chipText).toContain('90集中度% latest=12')
  })

  it('用户在早段含 2 个被跳过缺口行时，预热按有效处理天数计满后才出点（个股与 ETF 同口径）', () => {
    // Given 前 6 根中第 0、2 根为有量缺换手的跳过行，其余 4 根有效，warmup 设为 3
    const base = makeStockBars(6)
    const stockBars: ChipStockDayInput[] = base.map((b, i) => (i === 0 || i === 2) ? { ...b, turnoverRate: undefined } : b)
    const etfBase = makeEtfBars(6)
    const etfBars: ChipEtfDayInput[] = etfBase.map((b, i) => (i === 0 || i === 2) ? { ...b, shares: undefined } : b)
    // When 以 warmupDays=3 计算两条序列
    const sp = computeStockChipConcentration(stockBars, { warmupDays: 3 })
    const ep = computeEtfChipConcentration(etfBars, { warmupDays: 3 })
    // Then 有效处理日为下标 1/3/4/5，第 4 个有效日（下标 5）才出首点；ETF 同理在下标 5 出首点
    expect(sp.map(p => p.date)).toEqual([stockBars[5]!.date])
    expect(ep.map(p => p.date)).toEqual([etfBars[5]!.date])
  })
})

