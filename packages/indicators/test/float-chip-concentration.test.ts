/**
 * 流通市值筹码集中度（日频净吸筹口径）纯引擎与预置用例：
 * 每日比例换算（负值与真值 0 保留）、日 K 精确匹配不填昨日、周/月取周期末不偷看未来、
 * 窗口严格连续预热与遇洞跳过、参数 window 与 smooth 实时生效、工具白名单与存量文案不变。
 */
import { describe, expect, it } from 'vitest'
import type { AuxPoint, Kline } from '../src/index.ts'
import {
  DEFAULT_FLOAT_CHIP_WINDOW,
  FLOAT_CHIP_AUX_KEYS,
  FLOAT_CHIP_MAIN_AUX_KEY,
  FLOAT_CHIP_R0_AUX_KEY,
  alignDailyRatiosToBars,
  computeFloatChipDailyRatios,
  floatChipConcentrationIndicatorDefinition as concDef,
  floatChipDiffIndicatorDefinition as diffDef,
  DEFAULT_FLOAT_CHIP_SHORT_WINDOW,
  rollingWindowMean,
  presetDefinitions,
  rollingWindowSum,
  smoothAverage,
  type DailyFlowInput,
} from '../src/index.ts'
import { createGetIndicatorsTool } from '../src/tool.ts'

const DAY = 86_400_000
const SH8 = 8 * 3_600_000
const dayMs = (d: string): number => Date.parse(d + 'T00:00:00Z')

function flow(date: string, mainNet: number, r0Net: number): DailyFlowInput {
  return { date, mainNet, r0Net }
}

function kline(openTime: number, spanMs = DAY): Kline {
  return { openTime, closeTime: openTime + spanMs - 1, open: 10, high: 11, low: 9, close: 10.5, volume: 1000 }
}

function seriesOf(n: number, mainVal = 0.5, r0Val = 0.2): AuxPoint[] {
  const base = dayMs('2026-12-01')
  return Array.from({ length: n }, (_, i) => ({ date: base + i * DAY, value: i % 2 === 0 ? mainVal : mainVal + 0.2 }))
}

describe('computeFloatChipDailyRatios 每日流通市值比例', () => {
  it('用户给正负与零三种净流入时按不复权收盘价乘股本算比例且真值 0 保留', () => {
    // Given 三天净买入分别为正、负、零，收盘 20 元、流通股 1 亿股（流通市值 20 亿元）
    const bars = [
      { date: '2026-12-03', closeRaw: 20, sharesFloat: 100_000_000 },
      { date: '2026-12-01', closeRaw: 20, sharesFloat: 100_000_000 },
      { date: '2026-12-02', closeRaw: 20, sharesFloat: 100_000_000 },
    ]
    const flows = [
      flow('2026-12-01', 20_000_000, 10_000_000),
      flow('2026-12-02', -10_000_000, -5_000_000),
      flow('2026-12-03', 0, 0),
    ]
    // When 计算日频比例
    const pts = computeFloatChipDailyRatios({ flows, bars })
    // Then 严格按日期升序，净买 2000 万/20 亿 = 1%，负值 -0.5%，真值 0 保留
    expect(pts.map(p => new Date(p.date).toISOString().slice(0, 10))).toEqual(['2026-12-01', '2026-12-02', '2026-12-03'])
    expect(pts[0]?.mainFloatPct).toBeCloseTo(1, 12)
    expect(pts[0]?.r0FloatPct).toBeCloseTo(0.5, 12)
    expect(pts[1]?.mainFloatPct).toBeCloseTo(-0.5, 12)
    expect(pts[2]?.mainFloatPct).toBe(0)
  })

  it('用户流通股本或价格非正或资金流缺失的交易日不产点且日期去重', () => {
    // Given 重复日期、非法股本与缺资金流的 bar
    const bars = [
      { date: '2026-12-01', closeRaw: 10, sharesFloat: 100 },
      { date: '2026-12-01', closeRaw: 20, sharesFloat: 100 },
      { date: '2026-12-02', closeRaw: 0, sharesFloat: 100 },
      { date: '2026-12-03', closeRaw: 10, sharesFloat: 0 },
      { date: '2026-12-04', closeRaw: 10, sharesFloat: 100 },
    ]
    const flows = [flow('2026-12-01', 1000, 500), flow('2026-12-02', 1000, 500), flow('2026-12-03', 1000, 500)]
    // When 计算日频比例
    const pts = computeFloatChipDailyRatios({ flows, bars })
    // Then 只有 12-01 有效且采用后一条 bar 价格 20 计算（1000/(20*100)*100 = 50）
    expect(pts).toHaveLength(1)
    expect(pts[0]?.date).toBe(dayMs('2026-12-01'))
    expect(pts[0]?.mainFloatPct).toBeCloseTo(50, 12)
  })

  it('用户资金流含 NaN 或日期非法的行被剔除而不污染整段序列', () => {
    // Given 一天含 NaN、一天日期非法、一天正常
    const flows = [
      flow('2026-12-01', Number.NaN, 100),
      flow('2026-02-30', 100, 100),
      flow('2026-12-03', 100, 50),
    ]
    const bars = [
      { date: '2026-12-01', closeRaw: 10, sharesFloat: 100 },
      { date: '2026-12-03', closeRaw: 10, sharesFloat: 100 },
    ]
    // When 计算
    const pts = computeFloatChipDailyRatios({ flows, bars })
    // Then 仅 12-03 产出且为有限数
    expect(pts).toHaveLength(1)
    expect(pts[0]?.date).toBe(dayMs('2026-12-03'))
    expect(Number.isFinite(pts[0]?.mainFloatPct ?? Number.NaN)).toBe(true)
  })
})

describe('alignDailyRatiosToBars 时间戳与级别对齐', () => {
  it('用户用腾讯和东财真实时间戳日 K 时精确匹配当日值且缺点日不填昨日', () => {
    // Given 12-01 与 12-03 两天有点、12-02 无点
    const points = [
      { date: dayMs('2026-12-01'), value: 0.3 },
      { date: dayMs('2026-12-03'), value: -0.7 },
    ]
    const bars = [
      kline(dayMs('2026-12-01')),
      kline(dayMs('2026-12-02')),
      kline(dayMs('2026-12-03')),
      kline(dayMs('2026-12-01') - SH8),
      kline(dayMs('2026-12-03') - SH8),
    ]
    // When 对齐（前 3 根腾讯 UTC 零点、后 2 根东财前一日 16:00Z）
    const out = alignDailyRatiosToBars(bars, points)
    // Then 12-02 为 undefined 而非 0.3；东财时间戳精确落到同一交易日
    expect(out).toEqual([0.3, undefined, -0.7, 0.3, -0.7])
    expect(out).toHaveLength(bars.length)
  })

  it('用户用周 K 时按周期末交易日取该周末前最新值且不吃下一周未来点', () => {
    // Given 点落在周一 12-07 与下周一 12-14
    const points = [
      { date: dayMs('2026-12-07'), value: 1.5 },
      { date: dayMs('2026-12-14'), value: 9.9 },
    ]
    // When 构造第一根周末 12-11 与第二根周末 12-18 的周 K（openTime=周五、closeTime=open+7d-1）
    const w1 = kline(dayMs('2026-12-11'), 7 * DAY)
    const w2 = kline(dayMs('2026-12-18'), 7 * DAY)
    const out = alignDailyRatiosToBars([w1, w2], points)
    // Then 历史周 w1 只取 1.5，绝不吃下一周 12-14 的 9.9
    expect(out).toEqual([1.5, 9.9])
  })

  it('用户乱序传入点数组时先排序再对齐得到一致结果', () => {
    // Given 乱序点
    const points = [
      { date: dayMs('2026-12-03'), value: 3 },
      { date: dayMs('2026-12-01'), value: 1 },
      { date: dayMs('2026-12-02'), value: 2 },
    ]
    // When 周 K 对齐
    const wk = kline(dayMs('2026-12-04'), 7 * DAY)
    // Then 取 12-04 前最后的 3
    expect(alignDailyRatiosToBars([wk], points)).toEqual([3])
  })
})

describe('rollingWindowSum 与 smoothAverage 窗口纪律', () => {
  it('用户滚动窗口前 W-1 天预热不出点且窗口内遇 undefined 洞时不跨洞求和', () => {
    // Given 长度 8 的序列在第 5 个位置（下标 4）有一个 undefined
    const values: Array<number | undefined> = [1, 1, 1, 1, undefined, 1, 1, 1]
    // When window=3 求和
    const out = rollingWindowSum(values, 3)
    // Then 下标 0-1 预热 undefined，下标 2、3 窗口不含洞出值 3，含洞下标 4（下标 4）的窗口 4、5、6 不出值，下标 7 窗口 [5,6,7] 恢复出值 3
    expect(out).toEqual([undefined, undefined, 3, 3, undefined, undefined, undefined, 3])
  })

  it('用户窗口值全为负数或包含 0 时如实求和而不丢弃零与负值', () => {
    // Given 负值与零序列
    const out = rollingWindowSum([-0.5, 0, -0.25, 0.75], 3)
    // Then 第 3 根 -0.75、第 4 根 -0.25 或 -0.5+0-0.25=-0.75 与 0-0.25+0.75=0.5
    expect(out).toEqual([undefined, undefined, -0.75, 0.5])
  })

  it('用户平滑周期为 3 时取因果均值且在窗口不足或断档时不产均值', () => {
    // Given 5 个点中间含 undefined
    const out = smoothAverage([3, 6, 9, undefined, 12, 15], 3)
    // Then 下标 2 为 (3+6+9)/3=6，下标 3-4 因含 undefined 不出均值，下标 5 因 [undefined,12,15] 也不出
    expect(out).toEqual([undefined, undefined, 6, undefined, undefined, undefined])
  })
})


describe('rollingWindowMean 与双预置契约（均值4线副图 + 独立2线 diff 副图）', () => {
  it('用户计算窗口均值时结果尺度与窗口长短无关且遇洞严格留空', () => {
    // Given 恒定值 0.1 的序列与含洞序列
    const a = [0.1, 0.1, 0.1, 0.1]
    const withHole: Array<number | undefined> = [1, undefined, 1, 1]
    // When 分别算 w=2 与 w=4 的均值
    const m2 = rollingWindowMean(a, 2)
    const m4 = rollingWindowMean(a, 4)
    const hole = rollingWindowMean(withHole, 2)
    // Then 均值恒为 0.1（不会像求和那样 5 根给 0.5、20 根给 2.0 尺度不一）且含洞窗口为空
    expect(m2[1]).toBeCloseTo(0.1, 12)
    expect(m4[3]).toBeCloseTo(0.1, 12)
    expect(m2[0]).toBeUndefined()
    expect(hole).toEqual([undefined, undefined, undefined, 1])
  })

  it('用户读取两个预置元数据时集中度保留原id且新diff预置已注册默认参数同为20和5', () => {
    // Given 生产注册表 presetDefinitions
    const all = presetDefinitions()
    const conc = all.find(d => d.id === 'float-chip-concentration')
    const diff = all.find(d => d.id === 'float-chip-diff')
    // When / Then 两预置都存在、元数据一致风格、参数默认 20/5/1、aux 相同、无 defaultActive
    expect(conc?.title).toBe('流通市值筹码集中度')
    expect(diff?.title).toBe('净吸筹diff')
    expect(diff?.id).toBe('float-chip-diff')
    expect(diff?.pane).toBe('sub')
    expect(diff?.markets).toEqual(['cn'])
    expect(diff?.defaultActive).toBeUndefined()
    expect(diff?.defaultApplyScope).toEqual({ cn: { enabled: true, intervals: ['1d', '1w', '1M'] } })
    for (const d of [conc, diff]) {
      expect(d?.params.map(p => [p.key, p.default, p.min, p.max])).toEqual([
        ['window', 20, 5, 120],
        ['shortWindow', 5, 1, 120],
        ['smooth', 1, 1, 20],
      ])
      expect(d?.aux).toEqual(FLOAT_CHIP_AUX_KEYS)
      expect(d?.compute({} as never, {})).toEqual([])
    }
    expect(DEFAULT_FLOAT_CHIP_WINDOW).toBe(20)
    expect(DEFAULT_FLOAT_CHIP_SHORT_WINDOW).toBe(5)
  })

  it('用户调用集中度副图默认只返回四条均值线且短窗口线先行预热出值', () => {
    // Given 30 根日 K 每天值 i*0.1
    const base = dayMs('2026-11-01')
    const bars = Array.from({ length: 30 }, (_, i) => kline(base + i * DAY))
    const aux = { [FLOAT_CHIP_MAIN_AUX_KEY]: bars.map((b, i) => ({ date: b.openTime, value: i * 0.1 })), [FLOAT_CHIP_R0_AUX_KEY]: bars.map(b => ({ date: b.openTime, value: 0.2 })) }
    // When 空参数调用 computeAux
    const out = concDef.computeAux(bars, {}, aux)
    // Then 只 4 条线：前 4 根全空、第 4..18 根只有两条短窗口虚线出值（w=5 均值）、第 19 起 4 条全有值
    expect(out.map(o => o.key)).toEqual(['主力20', '超大20', '主短5', '超短5'])
    expect(out.map(o => o.lineStyle)).toEqual(['solid', 'solid', 'dashed', 'dashed'])
    expect(out.map(o => o.lineWidth)).toEqual([2, 2, 1, 1])
    expect(out.every(o => o.precision === 3 && o.color === (o.key.startsWith('主') ? '#3b82f6' : '#e6a23c'))).toBe(true)
    expect(out.every(o => o.values.length === 30)).toBe(true)
    for (let i = 0; i < 4; i += 1) for (const o of out) expect(o.values[i]).toBeUndefined()
    for (let i = 4; i < 19; i += 1) {
      expect(out[0]?.values[i]).toBeUndefined()
      expect(out[2]?.values[i]).toBeCloseTo(0.1 * (i - 2), 12)
    }
    for (let i = 19; i < 30; i += 1) {
      expect(out[0]?.values[i]).toBeDefined()
      expect(out[2]?.values[i]).toBeDefined()
    }
  })

  it('用户面对恒定每日净流入稳态时长短均值相等且独立diff副图严格归零不造假偏离', () => {
    // Given 每日净流入恒为 0.1%/日（完全平稳吸筹），持续 40 天
    const base = dayMs('2026-11-01')
    const bars = Array.from({ length: 40 }, (_, i) => kline(base + i * DAY))
    const aux = { [FLOAT_CHIP_MAIN_AUX_KEY]: bars.map(b => ({ date: b.openTime, value: 0.1 })), [FLOAT_CHIP_R0_AUX_KEY]: bars.map(b => ({ date: b.openTime, value: -0.05 })) }
    // When 默认参数分别算两预置
    const l = concDef.computeAux(bars, {}, aux)
    const d = diffDef.computeAux(bars, {}, aux)
    // Then 长短线均值分别稳定为 +0.1 与 -0.05，两个 diff 从可出点起全部精确等于 0（若用求和会误报 0.5-2=-1.5）
    expect(l[0]?.values[19]).toBeCloseTo(0.1, 12)
    expect(l[2]?.values[19]).toBeCloseTo(0.1, 12)
    for (let i = 19; i < 40; i += 1) {
      expect(d[0]?.values[i]).toBeCloseTo(0, 12)
      expect(d[1]?.values[i]).toBeCloseTo(0, 12)
    }
    expect(d.map(o => o.key)).toEqual(['主力diff', '超大diff'])
  })

  it('用户给最后一天加资金冲击时diff立即按短窗口权重反映而不再被窗口求和抵消', () => {
    // Given 40 根正弦波动日数据与 aux
    const base = dayMs('2026-11-01')
    const bars = Array.from({ length: 40 }, (_, i) => kline(base + i * DAY))
    const vals = bars.map((_, i) => Math.sin(i) * 0.2)
    const mkAux = (arr: number[]) => ({ [FLOAT_CHIP_MAIN_AUX_KEY]: arr.map((v, i) => ({ date: bars[i]?.openTime ?? 0, value: v })), [FLOAT_CHIP_R0_AUX_KEY]: bars.map(b => ({ date: b.openTime, value: 0.1 })) })
    const before = diffDef.computeAux(bars, {}, mkAux(vals))
    // When 只对最后一天（12-21 之类当日）加 +2.5 净流入冲击
    const shocked = vals.slice()
    shocked[shocked.length - 1] = (shocked[shocked.length - 1] ?? 0) + 2.5
    const after = diffDef.computeAux(bars, {}, mkAux(shocked))
    const bLast = before[0]?.values[39] ?? 0
    const aLast = after[0]?.values[39] ?? 0
    // Then 主力diff 变化精确等于 2.5*(1/5 - 1/20) = +0.375（上版求和相减口径变化为 0），超大diff 完全不受影响
    expect(aLast - bLast).toBeCloseTo(2.5 * (1 / 5 - 1 / 20), 12)
    expect(after[1]?.values[39]).toBe(before[1]?.values[39])
  })

  it('用户给两预置传相同参数时独立diff逐点严格等于集中度短窗口线减去长窗口线', () => {
    // Given 50 根日 K 中间缺一天制造洞，分别测默认 20/5/1 与 30/10/3 参数组合
    const base = dayMs('2026-10-01')
    const bars = Array.from({ length: 50 }, (_, i) => kline(base + i * DAY))
    const mainPts = bars.filter(b => b.openTime !== base + 25 * DAY).map((b, i) => ({ date: b.openTime, value: Math.sin(i * 0.7) * 0.4 }))
    const r0Pts = bars.map((b, i) => ({ date: b.openTime, value: Math.cos(i * 0.5) * 0.25 }))
    const aux = { [FLOAT_CHIP_MAIN_AUX_KEY]: mainPts, [FLOAT_CHIP_R0_AUX_KEY]: r0Pts }
    for (const p of [{}, { window: 30, shortWindow: 10, smooth: 3 }]) {
      const c = concDef.computeAux(bars, p, aux)
      const d = diffDef.computeAux(bars, p, aux)
      // Then 对应短窗口线（索引 2/3）减长窗口线（索引 0/1）与 d（索引 0/1）逐点一致（含 undefined 同步）
      expect(c).toHaveLength(4)
      expect(d).toHaveLength(2)
      for (let i = 0; i < 50; i += 1) {
        for (const [li, si, di] of [[0, 2, 0], [1, 3, 1]]) {
          const lv = c[li]?.values[i], sv = c[si]?.values[i], dv = d[di]?.values[i]
          if (lv === undefined || sv === undefined) expect(dv).toBeUndefined()
          else { expect(dv).toBeDefined(); expect(Math.abs((dv ?? 0) - (sv - lv))).toBeLessThan(1e-12) }
        }
      }
    }
  })

  it('用户把长短窗口调相等时diff全为0且集中度四键不重复样式无readoutOnly', () => {
    // Given 25 根日 K 与 window=10 shortWindow=10
    const base = dayMs('2026-11-01')
    const bars = Array.from({ length: 25 }, (_, i) => kline(base + i * DAY))
    const aux = { [FLOAT_CHIP_MAIN_AUX_KEY]: bars.map((b, i) => ({ date: b.openTime, value: (i % 3) * 0.2 })), [FLOAT_CHIP_R0_AUX_KEY]: bars.map(b => ({ date: b.openTime, value: 0.05 })) }
    // When 调用两预置
    const c = concDef.computeAux(bars, { window: 10, shortWindow: 10 }, aux)
    const d = diffDef.computeAux(bars, { window: 10, shortWindow: 10 }, aux)
    // Then 集中度 4 键唯一、d 两线从第 9 根起全 0、所有输出非 readoutOnly 且颜色仅蓝/橙
    expect(new Set(c.map(o => o.key)).size).toBe(4)
    expect(d.every(o => o.readoutOnly === undefined || o.readoutOnly === false)).toBe(true)
    expect(d.map(o => o.color)).toEqual(['#3b82f6', '#e6a23c'])
    for (let i = 9; i < 25; i += 1) {
      expect(d[0]?.values[i]).toBe(0)
      expect(d[1]?.values[i]).toBe(0)
    }
  })

  it('用户缺任一aux键或键为空数组时两个预置都返回空数组不出残缺图', () => {
    // Given 只有一条 aux 键
    const one = { [FLOAT_CHIP_MAIN_AUX_KEY]: [{ date: dayMs('2026-12-01'), value: 1 }] }
    const b = [kline(dayMs('2026-12-01'))]
    // When / Then 两预置均返回 []
    expect(concDef.computeAux(b, {}, one)).toEqual([])
    expect(diffDef.computeAux(b, {}, one)).toEqual([])
    expect(concDef.computeAux(b, {}, {})).toEqual([])
    expect(diffDef.computeAux(b, {}, {})).toEqual([])
  })
})

describe('cn_get_indicators 工具面对双预置与存量指标的白名单隔离', () => {
  it('用户同时请求集中度与净吸筹diff时按预置分块输出六行读数且15m给级别提示', async () => {
    // Given 300 根工作日 K 与固定 aux
    const bars: Kline[] = []
    for (let t = dayMs('2025-10-01'); bars.length < 300; t += DAY) {
      const dow = new Date(t).getUTCDay()
      if (dow !== 0 && dow !== 6) bars.push(kline(t))
    }
    const last30 = bars.slice(-30).map(b => ({ date: b.openTime, value: 0.2 }))
    const marketData = { getKlines: async () => bars }
    const resolveAux = async () => ({ [FLOAT_CHIP_MAIN_AUX_KEY]: last30, [FLOAT_CHIP_R0_AUX_KEY]: last30.map(p => ({ ...p, value: 0.1 })) })
    const tool = createGetIndicatorsTool({ market: 'cn', marketData, resolveAux, resolveAuxKeys: [...FLOAT_CHIP_AUX_KEYS] })
    // When 一次请求两个指标 id
    const t1d = String(await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'float-chip-concentration,float-chip-diff', points: 3 }))
    const t15m = String(await tool.execute({ symbol: '600519.SH', interval: '15m', indicators: 'float-chip-concentration,float-chip-diff', points: 3 }))
    // Then 第一块为集中度标题+4行，第二块为 diff 标题+2行，顺序严格递增；15m 出现两条级别提示
    const marks = [
      '流通市值筹码集中度 (window=20 shortWindow=5 smooth=1):',
      '  主力20 latest=',
      '  超大20 latest=',
      '  主短5 latest=',
      '  超短5 latest=',
      '净吸筹diff (window=20 shortWindow=5 smooth=1):',
      '  主力diff latest=',
      '  超大diff latest=',
    ]
    let prev = -1
    for (const m of marks) {
      const pos = t1d.indexOf(m)
      expect(pos).toBeGreaterThan(prev)
      prev = pos
    }
    expect(t15m.split('1d/1w/1M').length - 1).toBe(2)
  })

  it('用户未命中白名单的存量 aux 指标在注入与未注入 resolveAux 时输出逐字相等', async () => {
    // Given 两组工具实例
    const bars = [kline(dayMs('2026-12-01'))]
    const marketData = { getKlines: async () => bars }
    const baseTool = createGetIndicatorsTool({ market: 'cn', marketData })
    const newTool = createGetIndicatorsTool({ market: 'cn', marketData, resolveAux: async () => ({}), resolveAuxKeys: [...FLOAT_CHIP_AUX_KEYS] })
    // When 请求 cn-etf-rescue
    const a = String(await baseTool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'cn-etf-rescue', points: 5 }))
    const b = String(await newTool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'cn-etf-rescue', points: 5 }))
    // Then 逐字相等
    expect(b).toBe(a)
    expect(seriesOf(3)).toHaveLength(3)
  })
})