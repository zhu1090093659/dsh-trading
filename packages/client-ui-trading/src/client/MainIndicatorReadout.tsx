/**
 * 主图指标读数区（图表页签顶部、图表容器上方）：每个主图指标独占一行，
 * CSS Grid/Subgrid 两列对齐（左列指标标题、右列分量读数与行尾「?」说明按钮）。
 * 配合 `readoutRows` 恒定产出缺值占位与定宽值列，悬停跨锚点不引起行数与图表高度跳动。
 */
import type { ReactElement } from 'react'
import { IndicatorHelpButton, type IndicatorHelpContent } from './IndicatorHelpButton.tsx'
import { readoutRows, type IndicatorReadoutGroup } from './indicator-readout.ts'
import css from './main-indicator-readout.module.css'

export interface MainIndicatorReadoutProps {
  readonly groups: readonly IndicatorReadoutGroup[]
  readonly readoutIndex: number | null
  readonly dark?: boolean | undefined
  readonly helpMap?: ReadonlyMap<string, IndicatorHelpContent> | undefined
  readonly className?: string | undefined
}

export function MainIndicatorReadout(props: MainIndicatorReadoutProps): ReactElement | null {
  const rows = readoutRows(props.groups, props.readoutIndex, props.dark ?? false)
  if (rows.length === 0) return null
  const className = props.className !== undefined && props.className !== ''
    ? `${css.indicatorReadout} ${props.className}`
    : css.indicatorReadout
  return (
    <div className={className} data-dshtrading-main-readout="">
      {rows.map(row => {
        const help = props.helpMap?.get(row.key)
        return (
          <div key={row.key} className={css.indicatorReadoutRow} data-dshtrading-readout-row={row.key}>
            <span className={css.indicatorReadoutTitle} title={row.title}>{row.title}</span>
            <div className={css.indicatorReadoutItems}>
              {row.items.map(item => (
                <span key={item.key} className={css.indicatorReadoutItem} style={{ color: item.color }}>
                  {item.label}:{' '}
                  <span className={css.readoutValue} style={{ minWidth: `${item.width}ch` }}>{item.text}</span>
                </span>
              ))}
              {help !== undefined && <IndicatorHelpButton help={help} />}
            </div>
          </div>
        )
      })}
    </div>
  )
}
