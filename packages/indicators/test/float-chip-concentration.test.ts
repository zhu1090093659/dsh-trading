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
  floatChipConcentrationIndicatorDefinition as def,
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

describe('floatChipConcentrationIndicatorDefinition 预置契约与参数', () => {
  it('用户读取预置元数据时 id 标题市场级别参数与双 aux 键符合契约', () => {
    // Given 生产定义
    // When 读取字段
    // Then 全部冻结字面量正确且无 defaultActive
    expect(def.id).toBe('float-chip-concentration')
    expect(def.title).toBe('流通市值筹码集中度')
    expect(def.pane).toBe('sub')
    expect(def.markets).toEqual(['cn'])
    expect(def.defaultActive).toBeUndefined()
    expect(def.defaultApplyScope).toEqual({ cn: { enabled: true, intervals: ['1d', '1w', '1M'] } })
    expect(def.aux).toEqual(FLOAT_CHIP_AUX_KEYS)
    expect(def.params.map(p => [p.key, p.default, p.min, p.max])).toEqual([
      ['window', 20, 5, 120],
      ['shortWindow', 5, 1, 120],
      ['smooth', 1, 1, 20],
    ])
    expect(def.compute({} as never, {})).toEqual([])
  })

  it('用户调整 window 参数时同一 aux 输入实时产出不同窗口累计值而不需要重拉数据', () => {
    // Given 12 根连续日 K 和固定日频基础点（每天 main=0.1、r0=0.05）
    const base = dayMs('2026-11-02')
    const bars = Array.from({ length: 12 }, (_, i) => kline(base + i * DAY))
    const mainPts = bars.map(b => ({ date: b.openTime, value: 0.1 }))
    const r0Pts = bars.map(b => ({ date: b.openTime, value: 0.05 }))
    const aux = { [FLOAT_CHIP_MAIN_AUX_KEY]: mainPts, [FLOAT_CHIP_R0_AUX_KEY]: r0Pts }
    // When 分别用 window=5 与 window=10 计算
    const out5 = def.computeAux(bars, { window: 5, smooth: 1 }, aux)
    const out10 = def.computeAux(bars, { window: 10, smooth: 1 }, aux)
    // Then 长窗口主力在下标 0 对应，长窗口=5 时第 5 根（下标 4）为 0.5；参数缺 shortWindow 时按默认 5 出短窗口虚线
    expect(out5).toHaveLength(6)
    expect(out5.map(o => o.key)).toEqual(['主力5', '超大5', '主短5', '超短5', '主力diff', '超大diff'])
    expect(out5[0]?.lineStyle).toBe('solid')
    expect(out5[2]?.lineStyle).toBe('dashed')
    expect(out5[0]?.values[4]).toBeCloseTo(0.5, 12)
    expect(out10[0]?.key).toBe('主力10')
    expect(out10[0]?.values[4]).toBeUndefined()
    expect(out10[0]?.values[9]).toBeCloseTo(1.0, 12)
    // shortWindow 参数独立生效：shortWindow=3 时短窗口 3 根和为 0.3
    const outSW3 = def.computeAux(bars, { window: 10, shortWindow: 3, smooth: 1 }, aux)
    expect(outSW3[2]?.key).toBe('主短3')
    expect(outSW3[2]?.values[2]).toBeCloseTo(0.3, 12)
    expect(outSW3[4]?.values[9]).toBeCloseTo(0.3 - 1.0, 12)
    expect(out5[0]?.values).toHaveLength(bars.length)
    expect(DEFAULT_FLOAT_CHIP_WINDOW).toBe(20)
  })

  it('用户缺任一声明 aux 键或键为空数组时 computeAux 返回空数组不画半块副图', () => {
    // Given 只有 main 键
    const onlyMain = { [FLOAT_CHIP_MAIN_AUX_KEY]: [{ date: dayMs('2026-12-01'), value: 1 }] }
    // When computeAux
    // Then 返回 []
    expect(def.computeAux([kline(dayMs('2026-12-01'))], {}, onlyMain)).toEqual([])
    expect(def.computeAux([kline(dayMs('2026-12-01'))], {}, {})).toEqual([])
  })

  it('用户开 smooth=3 平滑后输出均值且值全为有限数或 undefined 无 NaN', () => {
    // Given 10 根日 K 与交替正负点
    const base = dayMs('2026-11-02')
    const bars = Array.from({ length: 10 }, (_, i) => kline(base + i * DAY))
    const mainPts = bars.map((b, i) => ({ date: b.openTime, value: i % 2 === 0 ? 1 : -1 }))
    const r0Pts = bars.map((b, i) => ({ date: b.openTime, value: i % 2 === 0 ? 0.5 : -0.5 }))
    const out = def.computeAux(bars, { window: 2, smooth: 3 }, { [FLOAT_CHIP_MAIN_AUX_KEY]: mainPts, [FLOAT_CHIP_R0_AUX_KEY]: r0Pts })
    // Then 所有 6 条输出的 values 非 undefined 处均为有限数
    expect(out).toHaveLength(6)
    for (const o of out) {
      expect(o.values).toHaveLength(bars.length)
      for (const v of o.values) {
        if (v !== undefined) expect(Number.isFinite(v)).toBe(true)
      }
    }
  })
})

describe('cn_get_indicators 工具面对本指标与存量指标的白名单隔离', () => {
  it('用户传 resolveAux 与白名单时日线输出双档窗口数值且 15m 给级别提示', async () => {
    // Given 300 根连续工作日夹具 bars 与 resolveAux 返回两条固定序列
    const bars: Kline[] = []
    for (let t = dayMs('2025-10-01'); bars.length < 300; t += DAY) {
      const dow = new Date(t).getUTCDay()
      if (dow !== 0 && dow !== 6) bars.push(kline(t))
    }
    const lastDay = bars[bars.length - 1]?.openTime ?? 0
    const last30 = bars.slice(-30).map(b => ({ date: b.openTime, value: 0.2 }))
    void lastDay
    const marketData = { getKlines: async () => bars }
    const resolveAux = async () => ({
      [FLOAT_CHIP_MAIN_AUX_KEY]: last30,
      [FLOAT_CHIP_R0_AUX_KEY]: last30.map(p => ({ ...p, value: 0.1 })),
    })
    const tool = createGetIndicatorsTool({ market: 'cn', marketData, resolveAux, resolveAuxKeys: [...FLOAT_CHIP_AUX_KEYS] })
    // When 请求 1d 与 15m
    const t1d = String(await tool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'float-chip-concentration', points: 3 }))
    const t15m = String(await tool.execute({ symbol: '600519.SH', interval: '15m', indicators: 'float-chip-concentration', points: 3 }))
    // Then 输出预置标题与三参数格式、六条 key 的 latest 与 tail
    expect(t1d).toContain('流通市值筹码集中度 (window=20 shortWindow=5 smooth=1):')
    for (const k of ['主力20', '超大20', '主短5', '超短5', '主力diff', '超大diff']) {
      expect(t1d).toContain('  ' + k + ' latest=')
      expect(t1d).toContain(' tail=')
    }
    expect(t15m).toContain('1d/1w/1M')
  })

  it('用户未命中白名单的存量 aux 指标在注入与未注入 resolveAux 时输出逐字相等', async () => {
    // Given 两组工具实例，一组带 resolveAux 白名单
    const bars = [kline(dayMs('2026-12-01'))]
    const marketData = { getKlines: async () => bars }
    const baseTool = createGetIndicatorsTool({ market: 'cn', marketData })
    const newTool = createGetIndicatorsTool({ market: 'cn', marketData, resolveAux: async () => ({}), resolveAuxKeys: [...FLOAT_CHIP_AUX_KEYS] })
    // When 分别请求 1d 的 cn-etf-rescue
    const a = String(await baseTool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'cn-etf-rescue', points: 5 }))
    const b = String(await newTool.execute({ symbol: '600519.SH', interval: '1d', indicators: 'cn-etf-rescue', points: 5 }))
    // Then 逐字相等
    expect(b).toBe(a)
    expect(seriesOf(3)).toHaveLength(3)
  })
})
describe('5 减 20 双差值契约（六输出）', () => {
  it('用户用默认 20 与 5 时六个输出顺序正确且差值在 20 根预热完成后等于短减长', () => {
    // Given 30 根日 K，每天主力值线性递增（i*0.1）便于独立手算窗口和
    const base = dayMs('2026-11-01')
    const bars = Array.from({ length: 30 }, (_, i) => kline(base + i * DAY))
    const mainPts = bars.map((b, i) => ({ date: b.openTime, value: i * 0.1 }))
    const r0Pts = bars.map((b, i) => ({ date: b.openTime, value: -i * 0.05 }))
    // When 默认参数（不传 window 与 shortWindow）计算
    const out = def.computeAux(bars, {}, { [FLOAT_CHIP_MAIN_AUX_KEY]: mainPts, [FLOAT_CHIP_R0_AUX_KEY]: r0Pts })
    // Then 0..3 六根全空；4..18 短窗口两条虚线先出值（5 根预热够）而长窗口与 diff 仍空；19 起六条全齐且 diff=短-长
    expect(out).toHaveLength(6)
    for (let i = 0; i < 4; i += 1) {
      for (const o of out) expect(o.values[i]).toBeUndefined()
    }
    for (let i = 4; i < 19; i += 1) {
      expect(out[0]?.values[i]).toBeUndefined()
      expect(out[2]?.values[i]).toBeCloseTo([i - 4, i - 3, i - 2, i - 1, i].reduce((s, j) => s + j * 0.1, 0), 12)
      expect(out[4]?.values[i]).toBeUndefined()
      expect(out[5]?.values[i]).toBeUndefined()
    }
    for (let i = 19; i < 30; i += 1) {
      expect(out[4]?.values[i]).toBeCloseTo((out[2]?.values[i] ?? 0) - (out[0]?.values[i] ?? 0), 12)
      expect(out[5]?.values[i]).toBeCloseTo((out[3]?.values[i] ?? 0) - (out[1]?.values[i] ?? 0), 12)
    }
    expect(out[4]?.values[19]).toBeDefined()
  })

  it('用户把长窗口与短窗口调成相等时两个diff全为0且六个键名仍互不重复', () => {
    // Given 25 根日 K 与随机形态点，参数 window=10、shortWindow=10
    const base = dayMs('2026-11-01')
    const bars = Array.from({ length: 25 }, (_, i) => kline(base + i * DAY))
    const mainPts = bars.map((b, i) => ({ date: b.openTime, value: (i % 4) - 1.5 }))
    const r0Pts = bars.map((b, i) => ({ date: b.openTime, value: (i % 3) - 1 }))
    // When 计算
    const out = def.computeAux(bars, { window: 10, shortWindow: 10, smooth: 1 }, { [FLOAT_CHIP_MAIN_AUX_KEY]: mainPts, [FLOAT_CHIP_R0_AUX_KEY]: r0Pts })
    // Then 六个键名集合大小为 6，两个 diff 全部精确为 0
    expect(out).toHaveLength(6)
    expect(new Set(out.map(o => o.key)).size).toBe(6)
    for (let i = 9; i < 25; i += 1) {
      expect(out[4]?.values[i]).toBe(0)
      expect(out[5]?.values[i]).toBe(0)
    }
  })

  it('用户在开启平滑且有缺失日时所有差值严格跟随已平滑的图上短长线之差并在断档处留空', () => {
    // Given 40 根日 K 下标 20 缺一天数据（制造洞）且 smooth=3
    const base = dayMs('2026-11-01')
    const bars = Array.from({ length: 40 }, (_, i) => kline(base + i * DAY))
    const mainPts = bars.filter(b => b.openTime !== base + 20 * DAY).map((b, i) => ({ date: b.openTime, value: Math.sin(i) * 0.5 }))
    const r0Pts = bars.map((b, i) => ({ date: b.openTime, value: Math.cos(i) * 0.3 }))
    const out = def.computeAux(bars, { window: 20, shortWindow: 5, smooth: 3 }, { [FLOAT_CHIP_MAIN_AUX_KEY]: mainPts, [FLOAT_CHIP_R0_AUX_KEY]: r0Pts })
    // Then 逐点检查：任一母线 undefined 则 diff 必 undefined，否则 diff 与短-长差 <1e-12
    for (let i = 0; i < 40; i += 1) {
      const ml = out[0]?.values[i], ms = out[2]?.values[i], md = out[4]?.values[i]
      const rl = out[1]?.values[i], rs = out[3]?.values[i], rd = out[5]?.values[i]
      if (ml === undefined || ms === undefined) expect(md).toBeUndefined()
      else { expect(md).toBeDefined(); expect(md).toBeCloseTo(ms - ml, 12) }
      if (rl === undefined || rs === undefined) expect(rd).toBeUndefined()
      else { expect(rd).toBeDefined(); expect(rd).toBeCloseTo(rs - rl, 12) }
    }
    expect(out[4]?.values[20]).toBeUndefined()
  })
})
