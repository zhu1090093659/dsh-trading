/**
 * 主图指标 K 线标记采集与 readoutOnly（仅读数跳过建线）契约单测：
 * - syncIndicators 跳过 readoutOnly 输出（Z / VSI / 已投% 不建价格轴序列）
 * - collectChartMarkers 汇总主图指标 markers、按主题取色、忽略越界下标并按时间升序排列
 * - readoutItems 正常展示 readoutOnly 项并跳过 hideReadout 项
 */
import { describe, expect, it } from 'vitest'
import { LineStyle } from 'lightweight-charts'
import type { IChartApi, ISeriesApi, SeriesType, UTCTimestamp } from 'lightweight-charts'
import type { IndicatorOutput } from '@dshtrading/indicators'
import { collectChartMarkers, syncIndicators, type TvBar, type TvIndicatorGroup } from '../src/client/TvChart.tsx'
import { readoutItems } from '../src/client/indicator-readout.ts'

interface FakeSeriesRecord {
  pane: number
  options: Record<string, unknown>
}

function createFakeChart(): { chart: IChartApi; created: FakeSeriesRecord[] } {
  const created: FakeSeriesRecord[] = []
  const chart = {
    addSeries: (_definition: unknown, options: Record<string, unknown> = {}, paneIndex = 0): ISeriesApi<SeriesType> => {
      const record: FakeSeriesRecord = { pane: paneIndex, options: { ...options } }
      const api = {
        applyOptions: (next: Record<string, unknown>): void => { record.options = { ...record.options, ...next } },
        options: (): Record<string, unknown> => ({ ...record.options }),
        setData: (): void => undefined,
      } as unknown as ISeriesApi<SeriesType>
      created.push(record)
      return api
    },
    removeSeries: (): void => undefined,
  }
  return { chart: chart as unknown as IChartApi, created }
}

const BARS: TvBar[] = [
  { time: 1_700_000_000 as UTCTimestamp, open: 100, high: 102, low: 98, close: 101 },
  { time: 1_700_086_400 as UTCTimestamp, open: 101, high: 103, low: 95, close: 96 },
  { time: 1_700_172_800 as UTCTimestamp, open: 96, high: 99, low: 94, close: 98 },
]

describe('主图指标标记与 readoutOnly 渲染契约', () => {
  it('用户挂载带 readoutOnly 的主图指标时，只对价格线建图序列，Z/VSI 等不进价格轴', () => {
    // Given 包含价格线（均价锚、低吸线）和两条 readoutOnly（Z、已投%）的主图组
    const fake = createFakeChart()
    const refs = new Map<string, Map<string, ISeriesApi<SeriesType>>>()
    const group: TvIndicatorGroup = {
      key: 'dv-zscore:100000,120,20,0,0',
      title: 'DV-ZScore',
      outputs: [
        { key: '均价锚', kind: 'line', color: '#d97706', values: [100, 99.5, 99.2] },
        { key: '低吸线', kind: 'line', color: '#2563eb', lineStyle: 'dashed', showLastValue: true, values: [96, 95.5, 95] },
        { key: 'Z', kind: 'line', color: '#475569', readoutOnly: true, values: [0.2, -1.3, -0.5] },
        { key: '已投%', kind: 'line', color: '#0d9488', readoutOnly: true, values: [0, 5, 5], precision: 1 },
      ],
    }

    // When 同步主图叠加序列
    syncIndicators(fake.chart, refs, [group], BARS.map(b => b.time), false, 0, false)

    // Then 仅两条价格线建立了序列（readoutOnly 跳过），且低吸线保留虚线与轴价签
    expect(fake.created).toHaveLength(2)
    expect(fake.created[1]?.options.lineStyle).toBe(LineStyle.Dashed)
    expect(fake.created[1]?.options.lastValueVisible).toBe(true)
    expect([...(refs.get(group.key)?.keys() ?? [])]).toEqual(['均价锚', '低吸线'])
  })

  it('用户鼠标悬停主图指标标记时，collectChartMarkers 正确提取双主题颜色、跳过越界下标并按时间升序输出', () => {
    // Given 主图指标输出两条标记（含一条越界 barIndex=99 与 darkColor）+ 一条策略信号
    const outputs: IndicatorOutput[] = [
      {
        key: '建仓均价',
        kind: 'line',
        color: '#0d9488',
        values: [undefined, 96, 96],
        markers: [
          {
            barIndex: 1,
            position: 'belowBar',
            shape: 'arrowUp',
            color: '#2563eb',
            darkColor: '#60a5fa',
            text: 'T1 5k',
            title: 'T1 试探建仓',
            rows: [{ label: '建仓均价', value: '96.00' }],
          },
          {
            barIndex: 99,
            position: 'belowBar',
            shape: 'arrowUp',
            color: '#dc2626',
            text: 'GHOST',
          },
        ],
      },
    ]

    // When 在亮色与暗色下分别采集标记
    const light = collectChartMarkers({
      bars: BARS,
      mainOverlays: [{ key: 'dv', title: 'DV-ZScore', outputs }],
      dark: false,
    })
    const dark = collectChartMarkers({
      bars: BARS,
      mainOverlays: [{ key: 'dv', title: 'DV-ZScore', outputs }],
      dark: true,
    })

    // Then 越界下标被跳过，有效标记按主题取色并携带结构化卡片数据
    expect(light.markers).toHaveLength(1)
    expect(light.markers[0]?.color).toBe('#2563eb')
    expect(light.markers[0]?.text).toBe('T1 5k')
    expect(dark.markers[0]?.color).toBe('#60a5fa')
    expect(dark.meta[0]?.indicator?.indicatorTitle).toBe('DV-ZScore')
    expect(dark.meta[0]?.indicator?.title).toBe('T1 试探建仓')
    expect(dark.meta[0]?.indicator?.rows).toEqual([{ label: '建仓均价', value: '96.00' }])
  })

  it('用户在主图顶部读数行查看 DV-ZScore 时，readoutOnly 正常显示而 hideReadout 隐藏', () => {
    // Given 包含普通线、hideReadout 线和 readoutOnly 线的主图组
    const group = {
      key: 'dv',
      title: 'DV-ZScore',
      outputs: [
        { key: '均价锚', kind: 'line', color: '#d97706', values: [100, 99.5, 99.2], precision: 2 } as IndicatorOutput,
        { key: '深跌线', kind: 'line', color: '#7c3aed', values: [90, 89, 88], hideReadout: true } as IndicatorOutput,
        { key: 'Z', kind: 'line', color: '#475569', values: [0.2, -1.35, -0.5], readoutOnly: true, precision: 2 } as IndicatorOutput,
        { key: '已投%', kind: 'line', color: '#0d9488', values: [undefined, 5, 12.5], readoutOnly: true, precision: 1 } as IndicatorOutput,
      ],
    }

    // When 计算各下标读数项
    const items0 = readoutItems([group], 0)
    const items2 = readoutItems([group], 2)

    // Then readoutOnly 项进读数行、hideReadout 项不进读数行，且全下标项数与列宽恒定
    expect(items2.map(i => i.label)).toEqual(['均价锚', 'Z', '已投%'])
    expect(items2.map(i => i.text)).toEqual(['99.20', '-0.50', '12.5'])
    expect(items0.map(i => i.text)).toEqual(['100.00', '0.20', '—'])
    expect(items0.map(i => i.width)).toEqual(items2.map(i => i.width))
  })
})
