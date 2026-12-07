/**
 * Screener modal editor: thin wrapper over shared CustomCodeEditor adding columns table.
 */
import { useState } from 'react'
import {
  BUILTIN_SCREENER_IDS,
  validateCustomScreener,
  type CustomScreenerRecord,
  type ScreenerColumnSpec,
} from '@dshtrading/strategies'
import prim from '../../../dsh-i18n/src/ui/primitives.module.css'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import type { StrategyLocaleKey } from './contract.ts'
import { CustomCodeEditor } from './StrategyEditor.tsx'
import { IconClose } from './icons.tsx'
import css from './StrategyEditor.module.css'

export interface ScreenerEditorSaveInput {
  id: string
  title: string
  summary: string
  paramsJson: string
  columnsJson: string
  evaluateSource: string
  overridesScreener: boolean
}

export interface ScreenerEditorProps {
  t: (key: StrategyLocaleKey, params?: Record<string, unknown>) => string
  initial: CustomScreenerRecord | null
  onSave: (input: ScreenerEditorSaveInput) => Promise<{ ok: true } | { ok: false; reason: string } | null>
  onClose: () => void
  onSaved: () => void
}

interface ColumnRow { key: string; label: string; format: '' | 'percent' | 'number' }

function rowsFromColumnsJson(columnsJson: string): ColumnRow[] {
  try {
    const parsed = JSON.parse(columnsJson) as ScreenerColumnSpec[]
    if (!Array.isArray(parsed)) return []
    return parsed.map((c) => ({
      key: String(c.key ?? ''),
      label: String(c.label ?? ''),
      format: c.format === 'percent' || c.format === 'number' ? c.format : '',
    }))
  } catch {
    return []
  }
}

export function ScreenerEditor({ t, initial, onSave, onClose, onSaved }: ScreenerEditorProps) {
  const [cols, setCols] = useState<ColumnRow[]>(() => rowsFromColumnsJson(initial?.columnsJson ?? '[]'))

  const serializeColumns = (): { json: string } | { error: string } => {
    const columns: ScreenerColumnSpec[] = []
    for (const col of cols) {
      const key = col.key.trim()
      if (!key) continue
      const label = col.label.trim() || key
      columns.push(col.format === '' ? { key, label } : { key, label, format: col.format })
    }
    if (columns.length === 0) return { error: `${t('sv.mgmt.field.columns')}: ${t('sv.mgmt.fieldRequired')}` }
    return { json: JSON.stringify(columns) }
  }

  const updateCol = (index: number, patch: Partial<ColumnRow>) => {
    setCols((prev) => prev.map((col, i) => (i === index ? { ...col, ...patch } : col)))
  }

  return (
    <CustomCodeEditor
      t={t}
      titleKey="sv.mgmt.editorTitleScreener"
      idPlaceholder="scr.custom-momentum"
      sourceLabelKey="sv.mgmt.field.evaluate"
      okKey="sv.mgmt.validationOkScreener"
      confirmOverrideKey="sv.mgmt.confirmOverrideScreener"
      builtinIds={BUILTIN_SCREENER_IDS}
      initialId={initial?.id ?? null}
      initialTitle={initial?.title ?? ''}
      initialSummary={initial?.summary ?? ''}
      initialParamsJson={initial?.paramsJson ?? '[]'}
      initialSource={initial?.evaluateSource ?? ''}
      extraSection={(
        <div className={prim.field}>
          <span className={prim.fieldLabel}>{t('sv.mgmt.field.columns')}</span>
          <div className={css.paramTable}>
            <div className={css.columnHeadRow}>
              <span>{t('sv.mgmt.param.key')}</span>
              <span>{t('sv.mgmt.param.label')}</span>
              <span>{t('sv.mgmt.column.format')}</span>
              <span />
            </div>
            {cols.map((col, index) => (
              <div key={index} className={css.columnRow}>
                <input className={cx(prim.input, css.paramCell)} value={col.key} onChange={(e) => updateCol(index, { key: e.target.value })} />
                <input className={cx(prim.input, css.paramCell)} value={col.label} onChange={(e) => updateCol(index, { label: e.target.value })} />
                <select className={cx(prim.select, css.paramCell)} value={col.format} onChange={(e) => updateCol(index, { format: e.target.value as ColumnRow['format'] })}>
                  <option value="">number</option>
                  <option value="percent">percent</option>
                </select>
                <button
                  type="button"
                  className={prim.iconBtn}
                  title={t('sv.mgmt.removeParam')}
                  aria-label={t('sv.mgmt.removeParam')}
                  onClick={() => setCols((prev) => prev.filter((_, i) => i !== index))}
                >
                  <IconClose />
                </button>
              </div>
            ))}
            <button
              type="button"
              className={cx(prim.btn, prim.btnSm, css.addParamBtn)}
              onClick={() => setCols((prev) => [...prev, { key: '', label: '', format: '' }])}
            >+ {t('sv.mgmt.addColumn')}</button>
          </div>
        </div>
      )}
      onValidate={async (draft) => {
        const ser = serializeColumns()
        if ('error' in ser) return ser.error
        const res = await validateCustomScreener({
          id: draft.id, title: draft.title, horizon: 'swing', summary: draft.summary,
          paramsJson: draft.paramsJson, columnsJson: ser.json, evaluateSource: draft.source,
          createdAt: initial?.createdAt ?? Date.now(),
        })
        return res.ok ? undefined : res.reason
      }}
      onSubmit={async (draft) => {
        const ser = serializeColumns()
        if ('error' in ser) return { ok: false, reason: ser.error }
        return onSave({
          id: draft.id, title: draft.title, summary: draft.summary,
          paramsJson: draft.paramsJson, columnsJson: ser.json, evaluateSource: draft.source,
          overridesScreener: draft.isBuiltin,
        })
      }}
      onClose={onClose}
      onSaved={onSaved}
    />
  )
}
