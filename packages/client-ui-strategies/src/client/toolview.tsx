/**
 * Toolview rich cards for strategy_backtest and strategy_author tool calls.
 */
import type { ToolCallOwnerProps } from '@deepseek-ai/dsh-client-ui-tool/client'
import { parseStrategyBacktestPayload, parseStrategyAuthorText, type ParsedBacktestCard } from './toolview-parse.ts'
import type { StrategyLocaleKey } from './contract.ts'
import css from './toolview.module.css'

type CardProps = ToolCallOwnerProps & { t?: (key: StrategyLocaleKey) => string }

function readCall(block: ToolCallOwnerProps['block']): { resultText: string | null; isError: boolean } {
  if (block.kind === 'tool-result') {
    const text = block.content
      .map((part) => (typeof part === 'object' && part !== null && 'text' in part ? String((part as { text?: unknown }).text ?? '') : ''))
      .join('')
    return { resultText: text, isError: block.isError }
  }
  return { resultText: null, isError: false }
}

const fmt = (value: number | null, suffix = '', plus = false): string =>
  value === null ? '--' : `${value > 0 && plus ? '+' : ''}${value.toFixed(2)}${suffix}`

function EquitySparkline({ values, isPositive }: { values: number[]; isPositive: boolean }) {
  if (values.length < 2) return null
  let min = values[0]!
  let max = values[0]!
  for (const v of values) { if (v < min) min = v; if (v > max) max = v }
  const width = 560
  const height = 72
  const span = max - min
  const step = width / (values.length - 1)
  const points = values.map((v, i) => `${(i * step).toFixed(1)},${(span === 0 ? height / 2 : (1 - (v - min) / span) * (height - 6) + 3).toFixed(1)}`).join(' ')
  return (
    <svg className={css.spark} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      <polyline points={points} fill="none" stroke={isPositive ? 'var(--dsw-futu-up)' : 'var(--dsw-futu-down)'} strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

const METRIC_CELL: ReadonlyArray<{ key: keyof ParsedBacktestCard; labelKey: StrategyLocaleKey; suffix?: string; plus?: boolean }> = [
  { key: 'totalReturn', labelKey: 'sv.metrics.totalReturn', suffix: '%', plus: true },
  { key: 'cagr', labelKey: 'sv.metrics.cagr', suffix: '%', plus: true },
  { key: 'maxDrawdown', labelKey: 'sv.metrics.maxDrawdown', suffix: '%' },
  { key: 'sharpe', labelKey: 'sv.metrics.sharpe' },
  { key: 'winRate', labelKey: 'sv.metrics.winRate', suffix: '%' },
  { key: 'profitFactor', labelKey: 'sv.metrics.profitFactor' },
  { key: 'tradeCount', labelKey: 'sv.metrics.tradeCount' },
  { key: 'exposure', labelKey: 'sv.metrics.exposure', suffix: '%' },
]

export function StrategyBacktestCard({ block, t }: CardProps) {
  const call = readCall(block)
  if (call.isError || call.resultText === null) return null
  const payload = parseStrategyBacktestPayload(call.resultText)
  if (payload === null) return null

  return (
    <div className={css.card} data-dshtrading-toolview="strategy-backtest">
      <div className={css.head}>
        <span className={css.title}>{payload.name}</span>
        <span className={css.chip}>{payload.symbol}</span>
        <span className={css.chip}>{payload.market}</span>
        <span className={css.chip}>{payload.interval}</span>
        {payload.barsTested !== null ? <span className={css.meta}>{payload.barsTested} bars</span> : null}
      </div>
      <EquitySparkline values={payload.equityValues} isPositive={payload.isPositive} />
      <div className={css.metrics}>
        {METRIC_CELL.map((cell) => {
          const val = payload[cell.key] as number | null
          const tone = (cell.key === 'totalReturn' || cell.key === 'cagr') && val !== null ? (val >= 0 ? 'up' : 'down') : undefined
          return (
            <div key={cell.key} className={css.metric}>
              <span className={css.metricLabel}>{t !== undefined ? t(cell.labelKey) : cell.labelKey}</span>
              <span className={css.metricValue} data-tone={tone}>{fmt(val, cell.suffix ?? '', cell.plus === true)}</span>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function StrategyAuthorCard({ block, t }: CardProps) {
  const call = readCall(block)
  if (call.resultText === null) return null
  const parsed = parseStrategyAuthorText(call.resultText)
  if (parsed === null) return null

  if (!parsed.ok) {
    return (
      <div className={css.card} data-dshtrading-toolview="strategy-author" data-ok="false">
        <div className={css.head}><span className={css.title}>{t !== undefined ? t('sv.author.failed') : 'Validation failed'}</span></div>
        <div className={css.reason}>{parsed.reason}</div>
      </div>
    )
  }
  return (
    <div className={css.card} data-dshtrading-toolview="strategy-author" data-ok="true">
      <div className={css.head}>
        <span className={css.title}>{parsed.title}</span>
        <span className={css.chip}>{parsed.id}</span>
        <span className={css.chip}>{parsed.horizon}</span>
      </div>
      {parsed.params !== '' ? <div className={css.params}>{parsed.params}</div> : null}
    </div>
  )
}
