/**
 * 主图指标读数区（图表页签顶部、图表容器上方）的渲染行与渲染项计算（纯函数，vitest 直测）。
 *
 * 布局契约（2026-09-15 bug 修复 + 一指标一行）：读数区是 flex 流内元素（`flex: none`），
 * 它的**总行数直接决定下方图表容器的高度**——lightweight-charts 随容器尺寸重排+重定标，
 * 于是行数一变，整张图（蜡烛、主图指标线、价格轴）就跳一次并重绘一帧。
 * 因此每组与每项的「有无」及「宽度」都必须与十字光标位置无关：
 *
 * - **一指标一行**：`readoutRows` 按指标组独立输出一行（`key`/`title`/`items`），避免
 *   多个指标混排在同一行并重复拼接指标名前缀；`readoutItems` 保持向后兼容扁平输出。
 * - **恒定产出**：每个可见 output 恒产出 1 项；无值（如 KDAS 关键日锚点之前的
 *   `undefined`）渲染 '—' 占位，不再整项消失。旧实现跳过无值项，悬停跨过
 *   锚点时项数 6→5→4 变化，行数 2→1 跳动（牧原股份 6 条 KDAS 实测：图表高度
 *   1235.6→1212.4px、同一价位 y 360.5→354.1px）。
 * - **值列定宽**：宽度取该 output 全序列格式化后的最大字符数（ch），值/占位同宽，
 *   于是同一标的、同一指标集下行内每项宽度只随数据量级变化，不随悬停变化。
 *
 * 行内每项的宽度还取决于 label（固定字符串）与值列宽度，两者都与
 * readoutIndex 无关，故各组换行位置与总行数与悬停无关。
 */
import type { IndicatorOutput } from '@dshtrading/indicators'
import { resolveOutputColor } from './indicator-color.ts'

/** 缺值占位（与 fmtPrice/fmtChange/fmtPercent 的 '—' 约定一致）。 */
const MISSING = '—'

/** 参与读数区的指标组（QuoteStage 的 TvIndicatorGroup 子集，结构化兼容）。 */
export interface IndicatorReadoutGroup {
  /** 实例 key（indicators.instanceKey）。 */
  key: string
  /** 指标显示名（definition.title）。 */
  title: string
  outputs: readonly IndicatorOutput[]
}

export interface ReadoutItem {
  /** React list key：`${group.key}.${output.key}`。 */
  key: string
  /** 指标显示名。 */
  title: string
  /** 分量名（output.key，如 KDAS_26-09-05）。 */
  label: string
  /** 读数文本；该根无值 = '—'。 */
  text: string
  /** 分量颜色（按主题解析 themeColor，否则回落 output.color）。 */
  color: string
  /** 值列最小宽度（ch）= 全序列格式化后的最大字符数。 */
  width: number
}

export interface ReadoutRow {
  /** 指标组实例 key（用于 React key 与 data-dshtrading-readout-row）。 */
  key: string
  /** 指标显示名（行首组标题）。 */
  title: string
  /** 该组按顺序恒定产出的读数项（已跳过 hideReadout）。 */
  items: readonly ReadoutItem[]
}

/** 值列最小宽度：该 output 全序列里最长的格式化读数（与当前下标无关）。 */
function valueColumnWidth(output: IndicatorOutput): number {
  const precision = output.precision ?? 2
  let width = MISSING.length
  for (const value of output.values) {
    if (value === undefined || !Number.isFinite(value)) continue
    const length = value.toFixed(precision).length
    if (length > width) width = length
  }
  return width
}

/**
 * 分组读数行：readoutIndex 为空（序列未就绪）时整区为空；否则按组独立成行，
 * 组内按 output 顺序恒定产出等量项目——无值项以 '—' 占位。全隐藏组跳过。
 */
export function readoutRows(
  groups: readonly IndicatorReadoutGroup[],
  readoutIndex: number | null,
  dark = false,
): ReadoutRow[] {
  if (readoutIndex === null) return []
  const rows: ReadoutRow[] = []
  for (const group of groups) {
    const items: ReadoutItem[] = []
    for (const output of group.outputs) {
      // 声明了 hideReadout 的输出不进读数区（缺省 false = 存量指标照旧）；判据是
      // output 的静态字段，与十字光标位置无关，布局契约（行数与项数只随数据变化）不受影响。
      if (output.hideReadout === true) continue
      const value = output.values[readoutIndex]
      const precision = output.precision ?? 2
      items.push({
        key: `${group.key}.${output.key}`,
        title: group.title,
        label: output.key,
        text: value === undefined || !Number.isFinite(value) ? MISSING : value.toFixed(precision),
        color: resolveOutputColor(output, dark),
        width: valueColumnWidth(output),
      })
    }
    if (items.length > 0) {
      rows.push({
        key: group.key,
        title: group.title,
        items,
      })
    }
  }
  return rows
}

/**
 * 扁平读数项：兼容既有单行消费方（如 MultiQuoteCell），委托 `readoutRows`。
 */
export function readoutItems(
  groups: readonly IndicatorReadoutGroup[],
  readoutIndex: number | null,
  dark = false,
): ReadoutItem[] {
  return readoutRows(groups, readoutIndex, dark).flatMap(row => row.items)
}
