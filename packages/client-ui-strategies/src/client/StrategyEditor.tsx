/**
 * Shared modal code editor for custom strategies and screeners.
 */
import { useMemo, useState, type ReactNode } from 'react'
import {
  BUILTIN_STRATEGY_IDS,
  validateCustomStrategy,
  type CustomStrategyRecord,
  type StrategyHorizon,
  type StrategyParamSpec,
} from '@dshtrading/strategies'
import prim from '../../../dsh-i18n/src/ui/primitives.module.css'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import type { StrategyLocaleKey } from './contract.ts'
import { IconClose } from './icons.tsx'
import css from './StrategyEditor.module.css'

export interface ParamRow {
  key: string
  label: string
  default: string
  min: string
  max: string
  step: string
}

export function rowsFromParamsJson(paramsJson: string): ParamRow[] {
  try {
    const parsed = JSON.parse(paramsJson) as StrategyParamSpec[]
    if (!Array.isArray(parsed)) return []
    return parsed.map((p) => ({
      key: String(p.key ?? ''),
      label: String(p.label ?? ''),
      default: String(p.default ?? ''),
      min: String(p.min ?? ''),
      max: String(p.max ?? ''),
      step: String(p.step ?? 1),
    }))
  } catch {
    return []
  }
}

export function serializeParamRows(
  rows: readonly ParamRow[],
  t: (key: StrategyLocaleKey, params?: Record<string, unknown>) => string,
): { params: StrategyParamSpec[] } | { error: string } {
  const params: StrategyParamSpec[] = []
  for (const row of rows) {
    const key = row.key.trim()
    if (!key) continue
    const def = Number(row.default)
    const min = Number(row.min)
    const max = Number(row.max)
    const step = Number(row.step)
    if (!Number.isFinite(def) || !Number.isFinite(min) || !Number.isFinite(max)) {
      return { error: `${t('sv.mgmt.field.params')} [${key}]: ${t('sv.mgmt.fieldRequired')}` }
    }
    params.push({
      key,
      label: row.label.trim() || key,
      default: def,
      min,
      max,
      step: Number.isFinite(step) && step > 0 ? step : 1,
    })
  }
  return { params }
}

export interface CustomCodeEditorProps {
  t: (key: StrategyLocaleKey, params?: Record<string, unknown>) => string
  titleKey: StrategyLocaleKey
  idPlaceholder: string
  sourceLabelKey: StrategyLocaleKey
  okKey: StrategyLocaleKey
  confirmOverrideKey: StrategyLocaleKey
  builtinIds: ReadonlySet<string>
  initialId: string | null
  initialTitle: string
  initialSummary: string
  initialParamsJson: string
  initialSource: string
  extraHeaderField?: ReactNode
  extraSection?: ReactNode
  onValidate: (draft: { id: string; title: string; summary: string; paramsJson: string; source: string; isBuiltin: boolean }) => Promise<string | undefined>
  onSubmit: (draft: { id: string; title: string; summary: string; paramsJson: string; source: string; isBuiltin: boolean }) => Promise<{ ok: true } | { ok: false; reason: string } | null>
  onClose: () => void
  onSaved: () => void
}

export function CustomCodeEditor({
  t,
  titleKey,
  idPlaceholder,
  sourceLabelKey,
  okKey,
  confirmOverrideKey,
  builtinIds,
  initialId,
  initialTitle,
  initialSummary,
  initialParamsJson,
  initialSource,
  extraHeaderField,
  extraSection,
  onValidate,
  onSubmit,
  onClose,
  onSaved,
}: CustomCodeEditorProps) {
  const isEdit = initialId !== null
  const [id, setId] = useState(initialId ?? '')
  const [title, setTitle] = useState(initialTitle)
  const [summary, setSummary] = useState(initialSummary)
  const [rows, setRows] = useState<ParamRow[]>(() => rowsFromParamsJson(initialParamsJson))
  const [source, setSource] = useState(initialSource)
  const [busy, setBusy] = useState<'' | 'validating' | 'saving'>('')
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const idIsBuiltin = useMemo(() => builtinIds.has(id.trim().toLowerCase()), [builtinIds, id])

  const buildDraft = () => {
    const trimmedId = id.trim().toLowerCase()
    if (!trimmedId) return { error: `${t('sv.mgmt.field.id')}: ${t('sv.mgmt.fieldRequired')}` }
    const serialized = serializeParamRows(rows, t)
    if ('error' in serialized) return serialized
    return {
      id: trimmedId,
      title: title.trim(),
      summary: summary.trim(),
      paramsJson: JSON.stringify(serialized.params),
      source,
      isBuiltin: idIsBuiltin,
    }
  }

  const handleValidate = async () => {
    const draft = buildDraft()
    if ('error' in draft) { setNotice({ kind: 'error', text: draft.error }); return }
    setBusy('validating')
    setNotice(null)
    try {
      const reason = await onValidate(draft)
      setNotice(reason !== undefined ? { kind: 'error', text: reason } : { kind: 'ok', text: t(okKey) })
    } finally {
      setBusy('')
    }
  }

  const handleSave = async () => {
    const draft = buildDraft()
    if ('error' in draft) { setNotice({ kind: 'error', text: draft.error }); return }
    if (!isEdit && draft.isBuiltin && !window.confirm(t(confirmOverrideKey))) return
    setBusy('saving')
    setNotice(null)
    try {
      const reason = await onValidate(draft)
      if (reason !== undefined) { setNotice({ kind: 'error', text: reason }); return }
      const result = await onSubmit(draft)
      if (result === null) { setNotice({ kind: 'error', text: t('sv.mgmt.saveFailed') }); return }
      if (!result.ok) { setNotice({ kind: 'error', text: `${t('sv.mgmt.saveFailed')}: ${result.reason}` }); return }
      onSaved()
      onClose()
    } finally {
      setBusy('')
    }
  }

  const updateRow = (index: number, patch: Partial<ParamRow>) => {
    setRows((prev) => prev.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  const paramFields: ReadonlyArray<{ key: keyof ParamRow; type?: 'number' }> = [
    { key: 'key' },
    { key: 'label' },
    { key: 'default', type: 'number' },
    { key: 'min', type: 'number' },
    { key: 'max', type: 'number' },
    { key: 'step', type: 'number' },
  ]

  return (
    <div className={prim.modalOverlay} role="dialog" aria-modal="true">
      <div className={cx(prim.modalDialog, css.panel)}>
        <div className={css.panelHeader}>
          <span className={css.panelTitle}>{t(titleKey)}{isEdit ? ` · ${initialId}` : ''}</span>
          <button type="button" className={prim.iconBtn} aria-label={t('sv.mgmt.cancel')} onClick={onClose}><IconClose /></button>
        </div>

        <div className={css.formGrid}>
          <label className={prim.field}>
            <span className={prim.fieldLabel}>{t('sv.mgmt.field.id')}</span>
            <input className={prim.input} value={id} disabled={isEdit} onChange={(e) => setId(e.target.value)} placeholder={idPlaceholder} />
          </label>
          <label className={prim.field}>
            <span className={prim.fieldLabel}>{t('sv.mgmt.field.title')}</span>
            <input className={prim.input} value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          {extraHeaderField ?? <span />}
        </div>

        <label className={prim.field}>
          <span className={prim.fieldLabel}>{t('sv.mgmt.field.summary')}</span>
          <input className={prim.input} value={summary} onChange={(e) => setSummary(e.target.value)} />
        </label>

        <div className={prim.field}>
          <span className={prim.fieldLabel}>{t('sv.mgmt.field.params')}</span>
          <div className={css.paramTable}>
            <div className={css.paramHeadRow}>
              <span>{t('sv.mgmt.param.key')}</span>
              <span>{t('sv.mgmt.param.label')}</span>
              <span>{t('sv.mgmt.param.default')}</span>
              <span>{t('sv.mgmt.param.min')}</span>
              <span>{t('sv.mgmt.param.max')}</span>
              <span>{t('sv.mgmt.param.step')}</span>
              <span />
            </div>
            {rows.map((row, index) => (
              <div key={index} className={css.paramRow}>
                {paramFields.map((f) => (
                  <input
                    key={f.key}
                    type={f.type}
                    className={cx(prim.input, css.paramCell)}
                    value={row[f.key]}
                    onChange={(e) => updateRow(index, { [f.key]: e.target.value })}
                  />
                ))}
                <button
                  type="button"
                  className={prim.iconBtn}
                  title={t('sv.mgmt.removeParam')}
                  aria-label={t('sv.mgmt.removeParam')}
                  onClick={() => setRows((prev) => prev.filter((_, i) => i !== index))}
                >
                  <IconClose />
                </button>
              </div>
            ))}
            <button
              type="button"
              className={cx(prim.btn, prim.btnSm, css.addParamBtn)}
              onClick={() => setRows((prev) => [...prev, { key: '', label: '', default: '0', min: '0', max: '100', step: '1' }])}
            >+ {t('sv.mgmt.addParam')}</button>
          </div>
        </div>

        {extraSection}

        <label className={prim.field}>
          <span className={prim.fieldLabel}>{t(sourceLabelKey)}</span>
          <textarea className={cx(prim.textarea, css.sourceArea)} value={source} spellCheck={false} onChange={(e) => setSource(e.target.value)} rows={12} />
        </label>

        {notice !== null ? (
          <div className={cx(prim.banner, notice.kind === 'ok' ? css.noticeOk : cx(prim.bannerError, css.noticeError))} role="status">
            {notice.text}
          </div>
        ) : null}

        <div className={css.actionBar}>
          <button type="button" className={prim.btn} disabled={busy !== ''} onClick={() => { void handleValidate() }}>
            {busy === 'validating' ? t('sv.mgmt.validating') : t('sv.mgmt.validate')}
          </button>
          <div className={prim.spacer} />
          <button type="button" className={prim.btn} onClick={onClose}>{t('sv.mgmt.cancel')}</button>
          <button type="button" className={cx(prim.btn, prim.btnPrimary)} disabled={busy !== ''} onClick={() => { void handleSave() }}>
            {busy === 'saving' ? t('sv.mgmt.validating') : t('sv.mgmt.save')}
          </button>
        </div>
      </div>
    </div>
  )
}

export interface StrategyEditorSaveInput {
  id: string
  title: string
  horizon: StrategyHorizon
  summary: string
  paramsJson: string
  computeSource: string
  overridesBuiltin: boolean
}

export interface StrategyEditorProps {
  t: (key: StrategyLocaleKey, params?: Record<string, unknown>) => string
  initial: CustomStrategyRecord | null
  onSave: (input: StrategyEditorSaveInput) => Promise<{ ok: true } | { ok: false; reason: string } | null>
  onClose: () => void
  onSaved: () => void
}

const HORIZONS: readonly StrategyHorizon[] = ['short', 'swing', 'long']

export function StrategyEditor({ t, initial, onSave, onClose, onSaved }: StrategyEditorProps) {
  const [horizon, setHorizon] = useState<StrategyHorizon>(initial?.horizon ?? 'short')
  return (
    <CustomCodeEditor
      t={t}
      titleKey="sv.mgmt.editorTitle"
      idPlaceholder="ema-stop-takeprofit"
      sourceLabelKey="sv.mgmt.field.source"
      okKey="sv.mgmt.validationOk"
      confirmOverrideKey="sv.mgmt.confirmOverride"
      builtinIds={BUILTIN_STRATEGY_IDS}
      initialId={initial?.id ?? null}
      initialTitle={initial?.title ?? ''}
      initialSummary={initial?.summary ?? ''}
      initialParamsJson={initial?.paramsJson ?? '[]'}
      initialSource={initial?.computeSource ?? ''}
      extraHeaderField={(
        <label className={prim.field}>
          <span className={prim.fieldLabel}>{t('sv.mgmt.field.horizon')}</span>
          <select className={prim.select} value={horizon} onChange={(e) => setHorizon(e.target.value as StrategyHorizon)}>
            {HORIZONS.map((h) => <option key={h} value={h}>{t(`sv.horizon.${h}` as StrategyLocaleKey)}</option>)}
          </select>
        </label>
      )}
      onValidate={async (draft) => {
        const res = await validateCustomStrategy({
          id: draft.id, title: draft.title, horizon, summary: draft.summary,
          paramsJson: draft.paramsJson, computeSource: draft.source, createdAt: initial?.createdAt ?? Date.now(),
        })
        return res.ok ? undefined : res.reason
      }}
      onSubmit={(draft) => onSave({
        id: draft.id, title: draft.title, horizon, summary: draft.summary,
        paramsJson: draft.paramsJson, computeSource: draft.source, overridesBuiltin: draft.isBuiltin,
      })}
      onClose={onClose}
      onSaved={onSaved}
    />
  )
}
