/**
 * 超级趋势（社区指标示例/spike，client 半）：证明第三方指标插件可以只经
 * tradingIndicators 服务接入——本包不依赖 @dshtrading/indicators 的运行时
 * （ATR 与超级趋势单遍标量融合实现，类型 type-only import），不注册任何 slot，与行情壳零耦合。
 *
 * 接入方式 = ctx.inject(['tradingIndicators'], …)（服务可用时回调才触发；
 * cordis 依赖解析保证晚于提供方 provide）→ register(definition) 上榜。
 *
 * i18n-allow: 独立示例插件，指标标题/参数文案本期不进词典（与预置指标中文 title 同口径）。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IndicatorDefinition, Kline } from '@dshtrading/indicators'

/** 超级趋势 definition：多空分段双色 Area 趋势带（上升趋势多头绿带 + 向上淡绿阴影，下降趋势空头红带 + 向下淡红阴影）。 */
export function supertrendDefinition(): IndicatorDefinition {
  return {
    id: 'supertrend',
    pane: 'main',
    title: '超级趋势',
    params: [
      { key: 'period', label: '周期', default: 10, min: 2, max: 100 },
      { key: 'mult', label: '倍数', default: 3, min: 1, max: 10 },
    ],
    compute(bars: readonly Kline[], params: Readonly<Record<string, number>>) {
      const n = bars.length
      const period = params.period ?? 10
      const mult = params.mult ?? 3
      const upValues: Array<number | undefined> = new Array(n)
      const downValues: Array<number | undefined> = new Array(n)

      if (!Number.isInteger(period) || period < 1 || !Number.isFinite(mult) || n < period) {
        upValues.fill(undefined)
        downValues.fill(undefined)
      } else {
        const pMinus1 = period - 1
        const invP = 1 / period
        const b0 = bars[0]!
        let prevClose = b0.close
        let trSum = b0.high - b0.low
        for (let i = 0; i < pMinus1; i++) {
          upValues[i] = undefined
          downValues[i] = undefined
        }
        for (let i = 1; i < period; i++) {
          const b = bars[i]!
          const h = b.high
          const l = b.low
          const hl = h - l
          const hc = h >= prevClose ? h - prevClose : prevClose - h
          const lc = l >= prevClose ? l - prevClose : prevClose - l
          trSum += hl > hc ? (hl > lc ? hl : lc) : (hc > lc ? hc : lc)
          prevClose = b.close
        }

        // 种子落在 index = period - 1（前 period 根 TR 均值），从 index = period 起逐根计入 tr[period]。
        let atr = trSum * invP
        const seedBar = bars[pMinus1]!
        const seedMid = (seedBar.high + seedBar.low) * 0.5
        let finalUpper = seedMid + mult * atr
        let finalLower = seedMid - mult * atr
        let trend = 1
        upValues[pMinus1] = finalLower
        downValues[pMinus1] = undefined

        for (let i = period; i < n; i++) {
          const b = bars[i]!
          const h = b.high
          const l = b.low
          const c = b.close
          const hl = h - l
          const hc = h >= prevClose ? h - prevClose : prevClose - h
          const lc = l >= prevClose ? l - prevClose : prevClose - l
          const tr = hl > hc ? (hl > lc ? hl : lc) : (hc > lc ? hc : lc)
          atr = (atr * pMinus1 + tr) * invP

          const mid = (h + l) * 0.5
          const upper = mid + mult * atr
          const lower = mid - mult * atr
          // band 收敛规则：新带更紧或前收已破旧带时更新轨道（标准 SuperTrend）。
          finalUpper = (upper < finalUpper || prevClose > finalUpper) ? upper : finalUpper
          finalLower = (lower > finalLower || prevClose < finalLower) ? lower : finalLower
          if (trend === 1 && c < finalLower) trend = -1
          else if (trend === -1 && c > finalUpper) trend = 1

          if (trend === 1) {
            upValues[i] = finalLower
            downValues[i] = undefined
          } else {
            upValues[i] = undefined
            downValues[i] = finalUpper
          }
          prevClose = c
        }
      }

      return [
        {
          key: 'UP',
          kind: 'area' as const,
          color: '#2ba471',
          topColor: 'rgba(43, 164, 113, 0.00)',
          bottomColor: 'rgba(43, 164, 113, 0.18)',
          invertFilledArea: true,
          lineWidth: 1.5,
          values: upValues,
        },
        {
          key: 'DN',
          kind: 'area' as const,
          color: '#e64545',
          topColor: 'rgba(230, 69, 69, 0.18)',
          bottomColor: 'rgba(230, 69, 69, 0.00)',
          invertFilledArea: false,
          lineWidth: 1.5,
          values: downValues,
        },
      ]
    },
  }
}

export function apply(ctx: Context): void {
  ctx.inject(['tradingIndicators'] as never, (scope) => {
    const service = (scope as unknown as {
      tradingIndicators: { register(definition: IndicatorDefinition): void }
    }).tradingIndicators
    service.register(supertrendDefinition())
    console.info('[indicator-supertrend] registered via tradingIndicators service')
  })
}
