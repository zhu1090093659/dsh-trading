/**
 * Strategy signal picker popover: selects a single strategy from the unified
 * @dshtrading/strategies roster, supports per-symbol or global binding, and
 * allows tuning declared parameters (preserving fractional steps).
 */
import { useState } from 'react'
import {
  clampStrategyParams,
  defaultStrategyParams,
  type ChartSignalBinding,
  type EffectiveChartSignal,
  type StrategyDefinition,
  type StrategyHorizon,
} from '@dshtrading/strategies'
import type { MarketLocaleKey } from './contract.ts'
import { FIVE_DAY_INTERVAL } from './five-day-series.ts'
import {
  localizeStrategyName,
  localizeStrategyParam,
  type StrategyTranslate,
} from './chart-signal-compute.ts'
import css from './quote-stage.module.css'

export type SignalTranslate = (key: MarketLocaleKey, params?: Record<string, unknown>) => string

const HORIZON_ORDER: readonly StrategyHorizon[] = ['short', 'swing', 'long']
const HORIZON_LABEL_KEY: Record<StrategyHorizon, MarketLocaleKey> = {
  short: 'signal.horizon.short',
  swing: 'signal.horizon.swing',
  long: 'signal.horizon.long',
}

export interface SignalPickerProps {
  t: SignalTranslate
  tStrategy?: StrategyTranslate | undefined
  strategies: readonly StrategyDefinition[]
  rosterLoaded: boolean
  rosterError: string | null
  computeError: string | null
  effective: EffectiveChartSignal
  chartInterval: string
  scopeKey?: string | undefined
  symbolLabel?: string | undefined
  onRetryRoster: () => void
  onApplyBinding: (binding: ChartSignalBinding, onlyCurrentSymbol: boolean) => void
  onTurnOff: (onlyCurrentSymbol: boolean) => void
  onResetSymbol: () => void
  onClose: () => void
}

export function SignalPicker(props: SignalPickerProps): React.JSX.Element {
  const {
    t,
    tStrategy,
    strategies,
    rosterLoaded,
    rosterError,
    computeError,
    effective,
    chartInterval,
    scopeKey,
    symbolLabel,
    onRetryRoster,
    onApplyBinding,
    onTurnOff,
    onResetSymbol,
    onClose,
  } = props

  const [onlyCurrentSymbol, setOnlyCurrentSymbol] = useState<boolean>(
    () => symbolLabel !== undefined && effective.source === 'symbol',
  )
  const [editingId, setEditingId] = useState<string | null>(null)

  const activeStrategy = effective.strategyId !== null
    ? strategies.find(s => s.id === effective.strategyId)
    : undefined
  const isFiveDay = chartInterval === FIVE_DAY_INTERVAL
  const isMissingBoundStrategy = effective.enabled && effective.strategyId !== null && activeStrategy === undefined && rosterLoaded
  const useSymbolScope = symbolLabel !== undefined && onlyCurrentSymbol

  const handleToggleStrategy = (def: StrategyDefinition): void => {
    const isSelected = effective.enabled && effective.strategyId === def.id
    if (isSelected) {
      onApplyBinding({ enabled: false, strategyId: def.id, params: effective.params }, useSymbolScope)
      setEditingId(null)
      return
    }
    const nextParams = effective.strategyId === def.id
      ? clampStrategyParams(def.params, effective.params)
      : defaultStrategyParams(def.params)
    onApplyBinding({ enabled: true, strategyId: def.id, params: nextParams }, useSymbolScope)
  }

  return (
    <>
      <div className={css.pickerBackdrop} onClick={onClose} aria-hidden="true" />
      <div className={css.pickerPanel} role="dialog" aria-label={t('signal.picker.title')}>
        <div className={css.pickerHeaderRow}>
          <span className={css.pickerTitle}>{t('signal.picker.title')}</span>
          <div className={css.pickerHeaderActions}>
            {effective.source === 'symbol' && scopeKey !== undefined && (
              <button type="button" className={css.pickerParams} onClick={onResetSymbol}>
                {t('indicator.symbolScopeReset')}
              </button>
            )}
            {effective.enabled && (
              <button type="button" className={css.pickerParams} onClick={() => { onTurnOff(useSymbolScope); setEditingId(null) }}>
                {t('signal.picker.turnOff')}
              </button>
            )}
          </div>
        </div>

        {symbolLabel !== undefined && (
          <div className={css.paramScopeRow}>
            <label className={css.paramScopeLabel}>
              <input
                type="checkbox"
                checked={onlyCurrentSymbol}
                onChange={e => setOnlyCurrentSymbol(e.target.checked)}
              />
              <span>{t('indicator.symbolScopeToggle', { symbol: symbolLabel })}</span>
            </label>
          </div>
        )}

        {isFiveDay && (
          <div className={css.pickerLoadFailure} role="status">
            <span className={css.pickerLoadFailureText}>{t('signal.picker.fiveDayUnsupported')}</span>
          </div>
        )}

        {isMissingBoundStrategy && effective.strategyId !== null && (
          <div className={css.pickerLoadFailure} role="status">
            <span className={css.pickerLoadFailureText}>
              {t('signal.picker.missingStrategy', { id: effective.strategyId })}
            </span>
          </div>
        )}

        {computeError !== null && (
          <div className={css.pickerLoadFailure} role="status">
            <span className={css.pickerLoadFailureText}>
              {t('signal.picker.computeFailed', { reason: computeError })}
            </span>
          </div>
        )}

        {rosterError !== null && (
          <div className={css.pickerLoadFailure} role="status">
            <span className={css.pickerLoadFailureText}>
              {t('signal.picker.rosterLoadFailed', { reason: rosterError })}
            </span>
            <button type="button" className={css.pickerLoadRetry} onClick={onRetryRoster}>
              {t('indicator.loadRetry')}
            </button>
          </div>
        )}

        {strategies.length === 0 ? (
          <div className={css.pickerGroupTitle}>{t('signal.picker.empty')}</div>
        ) : (
          HORIZON_ORDER.map(horizon => {
            const items = strategies.filter(s => s.horizon === horizon)
            if (items.length === 0) return null
            return (
              <div key={horizon} className={css.pickerGroup}>
                <div className={css.pickerGroupTitle}>{t(HORIZON_LABEL_KEY[horizon])}</div>
                {items.map(def => {
                  const selected = effective.enabled && effective.strategyId === def.id
                  const editing = editingId === def.id && selected
                  const displayName = localizeStrategyName(def, tStrategy)
                  return (
                    <div key={def.id} className={css.pickerRow}>
                      <label className={css.pickerLabel}>
                        <input
                          type="checkbox"
                          checked={selected}
                          onChange={() => handleToggleStrategy(def)}
                        />
                        <span>{displayName}</span>
                      </label>
                      {selected && def.params.length > 0 && (
                        <button
                          type="button"
                          className={css.pickerParams}
                          data-open={editing ? 'true' : undefined}
                          onClick={() => setEditingId(c => (c === def.id ? null : def.id))}
                        >
                          {t('indicator.params')}
                        </button>
                      )}
                      {editing && (
                        <SignalParamEditor
                          key={`${def.id}:${scopeKey ?? 'global'}`}
                          definition={def}
                          initial={clampStrategyParams(def.params, effective.params)}
                          t={t}
                          tStrategy={tStrategy}
                          onCancel={() => setEditingId(null)}
                          onApply={nextParams => {
                            onApplyBinding({ enabled: true, strategyId: def.id, params: nextParams }, useSymbolScope)
                            setEditingId(null)
                          }}
                        />
                      )}
                    </div>
                  )
                })}
              </div>
            )
          })
        )}

        <div className={css.scopeHint}>{t('signal.picker.caliberHint')}</div>
      </div>
    </>
  )
}

function SignalParamEditor(props: {
  definition: StrategyDefinition
  initial: Record<string, number>
  t: SignalTranslate
  tStrategy?: StrategyTranslate | undefined
  onCancel: () => void
  onApply: (params: Record<string, number>) => void
}): React.JSX.Element {
  const { definition, initial, t, tStrategy, onCancel, onApply } = props
  const [draft, setDraft] = useState<Record<string, number>>(() => (
    Object.fromEntries(definition.params.map(spec => [spec.key, initial[spec.key] ?? spec.default]))
  ))

  return (
    <div className={css.paramEditor}>
      {definition.params.map(spec => {
        const rawVal = draft[spec.key]
        const current = rawVal !== undefined && Number.isFinite(rawVal) ? rawVal : spec.default
        return (
          <label key={spec.key} className={css.paramRow}>
            <span>{localizeStrategyParam(definition, spec, tStrategy)}</span>
            <input
              type="number"
              min={spec.min}
              max={spec.max}
              step={spec.step}
              value={current}
              onChange={e => {
                const n = Number(e.target.value)
                setDraft(prev => ({ ...prev, [spec.key]: Number.isFinite(n) ? n : spec.default }))
              }}
            />
          </label>
        )
      })}
      <div className={css.paramActions}>
        <button type="button" className={css.paramButton} onClick={onCancel}>{t('indicator.cancel')}</button>
        <button
          type="button"
          className={`${css.paramButton} ${css.paramApply}`}
          onClick={() => onApply(clampStrategyParams(definition.params, draft))}
        >
          {t('indicator.apply')}
        </button>
      </div>
    </div>
  )
}
