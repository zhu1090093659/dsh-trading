import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from './contract/slots.ts'
import type {} from './contract/locale-keys.ts'
import prim from '../../../dsh-i18n/src/ui/primitives.module.css'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import {
  NEWS_SOURCE_CATALOG,
  PROVIDER_CREDENTIAL_SPECS,
  PROVIDER_LABELS,
  type CredentialField,
  type NewsSourceMeta,
  type TradingSettingsState,
} from './trading-settings-controller.ts'
import css from './market-provider-panel.module.css'

export interface MarketPanelStateStore {
  getSnapshot: () => TradingSettingsState
  subscribe: (listener: () => void) => () => void
}

export interface MarketProviderPanelInjected {
  hooks: { controller: MarketPanelStateStore }
  market: string
  setProvider: (market: string, provider: string) => Promise<void>
  resetProvider: (market: string) => Promise<void>
  setCredential: (provider: string, fields: Record<string, string>) => Promise<void>
  deleteCredential: (provider: string) => Promise<void>
  setNewsKey: (value: string) => Promise<void>
  resetNewsKey: () => Promise<void>
  setNewsSources: (market: string, ids: readonly string[]) => Promise<void>
  resetNewsSources: (market: string) => Promise<void>
}

export type MarketProviderPanelProps =
  PropsRuntime<'dshtrading.market.tab'>
  & PropsLocale<'dshtrading.settings'>
  & InjectFace<MarketProviderPanelInjected>

type PanelT = (key: string, params?: Record<string, unknown>) => string

const TYPE_LABEL: Record<string, string> = {
  public: 'type.public',
  gateway: 'type.gateway',
  commercial: 'type.commercial',
}

const EMPTY_RECORD: Record<string, string> = {}
const PROVIDER_KEY_BY_ID = new Map(PROVIDER_LABELS.map((entry) => [entry.id, entry.label] as const))

/** Return true only when external credential values actually changed (preserves user draft across identical re-renders). */
export function shouldSyncCredentialDraft(
  prev: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
): boolean {
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)])
  for (const key of keys) {
    if ((prev[key] ?? '') !== (next[key] ?? '')) return true
  }
  return false
}

function providerLabelOf(t: PanelT, id: string | undefined): string {
  if (id === undefined) return t('default')
  const key = PROVIDER_KEY_BY_ID.get(id)
  return key !== undefined ? t(key) : id
}

function ProviderCredentialCard(props: {
  providerId: string
  spec: readonly CredentialField[]
  currentValues?: Record<string, string> | undefined
  writable: boolean
  onSave: (fields: Record<string, string>) => Promise<void>
  onDelete: () => Promise<void>
  t: PanelT
}) {
  const { spec, writable, onSave, onDelete, t } = props
  const currentValues = props.currentValues ?? EMPTY_RECORD
  const drawerId = useId()
  const [open, setOpen] = useState(false)
  const [fields, setFields] = useState<Record<string, string>>(() => ({ ...currentValues }))
  const [showSecret, setShowSecret] = useState<Record<string, boolean>>({})
  const [saving, setSaving] = useState(false)
  const [msg, setMsg] = useState<string | null>(null)
  const lastSyncedRef = useRef<Record<string, string>>(currentValues)

  useEffect(() => {
    if (shouldSyncCredentialDraft(lastSyncedRef.current, currentValues)) {
      lastSyncedRef.current = currentValues
      setFields({ ...currentValues })
    }
  }, [currentValues])

  const isConfigured = Object.values(currentValues).some((v) => Boolean(v && v.trim()))
  const isDirty = spec.some((s) => (fields[s.key] ?? '') !== (currentValues[s.key] ?? ''))

  async function runCredAction(
    e: React.MouseEvent | React.KeyboardEvent | undefined,
    fn: () => Promise<void>,
    onOk: () => void,
    okKey: string,
    failKey: string,
  ): Promise<void> {
    e?.stopPropagation()
    setSaving(true)
    setMsg(null)
    try {
      await fn()
      onOk()
      setMsg(t(okKey))
    } catch (err) {
      setMsg(`${t(failKey)}: ${String(err)}`)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className={css.credentialBlock} onClick={(e) => e.stopPropagation()}>
      <div className={css.credentialHeader}>
        <span className={css.credentialStatus} data-configured={isConfigured ? 'true' : 'false'}>
          <span className={css.statusDot} aria-hidden="true" />
          <span>{isConfigured ? t('credential.configured') : t('credential.notConfigured')}</span>
        </span>
        <button
          type="button"
          className={cx(prim.btn, prim.btnSm)}
          aria-expanded={open}
          aria-controls={drawerId}
          onClick={() => { setOpen(!open); setMsg(null) }}
        >{open ? t('credential.btnFold') : t('credential.btn')}</button>
      </div>

      <div className={css.credentialDrawer} data-open={open ? 'true' : undefined}>
        <div id={drawerId} className={css.credentialDrawerInner}>
          <div className={css.credentialFields}>
            {spec.map((field) => {
              const revealed = showSecret[field.key] === true
              const inputId = `${drawerId}-${field.key}`
              return (
                <div key={field.key} className={prim.field}>
                  <label className={prim.fieldLabel} htmlFor={inputId}>{t(field.label)}</label>
                  <div className={css.inputWrapper}>
                    <input
                      id={inputId}
                      type={field.secret && !revealed ? 'password' : 'text'}
                      className={cx(prim.input, css.credInput)}
                      value={fields[field.key] ?? ''}
                      placeholder={field.placeholder !== undefined ? t(field.placeholder) : undefined}
                      disabled={!writable || saving || !open}
                      autoComplete="off"
                      spellCheck={false}
                      onChange={(e) => setFields({ ...fields, [field.key]: e.target.value })}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && isDirty && !saving && writable) {
                          e.preventDefault()
                          void runCredAction(e, () => onSave(fields), () => { lastSyncedRef.current = { ...fields } }, 'credential.saved', 'credential.saveFailed')
                        }
                      }}
                    />
                    {field.secret ? (
                      <button
                        type="button"
                        className={css.eyeBtn}
                        disabled={!open}
                        onClick={() => setShowSecret((prev) => ({ ...prev, [field.key]: !prev[field.key] }))}
                        aria-label={revealed ? t('field.action.hide') : t('field.action.show')}
                      >{revealed ? t('field.action.hide') : t('field.action.show')}</button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
          <div className={css.credActions}>
            <button
              type="button"
              className={cx(prim.btn, prim.btnPrimary, prim.btnSm)}
              disabled={!isDirty || saving || !writable || !open}
              onClick={(e) => { void runCredAction(e, () => onSave(fields), () => { lastSyncedRef.current = { ...fields } }, 'credential.saved', 'credential.saveFailed') }}
            >{t('credential.save')}</button>
            {isConfigured ? (
              <button
                type="button"
                className={cx(prim.btn, prim.btnDanger, prim.btnSm)}
                disabled={saving || !writable || !open}
                onClick={(e) => { void runCredAction(e, onDelete, () => { lastSyncedRef.current = EMPTY_RECORD; setFields({}) }, 'credential.deleted', 'credential.deleteFailed') }}
              >{t('credential.delete')}</button>
            ) : null}
            {msg !== null ? <span className={css.credMsg} role="status">{msg}</span> : null}
          </div>
        </div>
      </div>
    </div>
  )
}

function NewsSourceGrid(props: {
  market: string
  catalog: readonly NewsSourceMeta[]
  selected: readonly string[]
  disabled: boolean
  onToggle: (id: string) => void
  t: PanelT
}) {
  if (props.catalog.length === 0) return null
  return (
    <div className={css.newsGrid}>
      {props.catalog.map((source) => (
        <label key={`${props.market}-${source.id}`} className={css.newsSourceItem}>
          <input
            type="checkbox"
            checked={props.selected.includes(source.id)}
            disabled={props.disabled}
            onChange={() => props.onToggle(source.id)}
          />
          <span>{props.t(source.label)}</span>
        </label>
      ))}
    </div>
  )
}

export function MarketProviderPanel({
  t: tProp,
  useController,
  market,
  setProvider,
  resetProvider,
  setCredential,
  deleteCredential,
  setNewsKey,
  resetNewsKey,
  setNewsSources,
  resetNewsSources,
}: MarketProviderPanelProps) {
  const t = tProp as unknown as PanelT
  const state = useController((value: TradingSettingsState) => value)
  const writable = state.writable
  const resolved = state.resolved[market]
  const overridden = state.overridden[market]

  const [draft, setDraft] = useState<string | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | undefined>(undefined)
  const [newsDraft, setNewsDraft] = useState<string | undefined>(undefined)
  const [sourcesDraft, setSourcesDraft] = useState<readonly string[] | undefined>(undefined)

  const providerSelected = draft ?? resolved
  const providerDirty = (draft ?? resolved) === undefined ? overridden : (draft ?? resolved) !== resolved
  const newsValue = newsDraft ?? state.newsKey ?? ''
  const newsKeyDirty = market === 'crypto' && newsDraft !== undefined && newsDraft.trim() !== (state.newsKey ?? '')

  const catalog = NEWS_SOURCE_CATALOG[market] ?? []
  const resolvedSources = state.newsSources[market]
  const sourcesCurrent = useMemo(() => resolvedSources ?? catalog.map((s) => s.id), [resolvedSources, catalog])
  const sourcesSelected = sourcesDraft ?? sourcesCurrent
  const sourcesDirty = useMemo(
    () => sourcesDraft !== undefined && [...sourcesDraft].sort().join(',') !== [...sourcesCurrent].sort().join(','),
    [sourcesDraft, sourcesCurrent],
  )
  const anyDirty = providerDirty || newsKeyDirty || sourcesDirty

  const options = useMemo(() => {
    const matched = PROVIDER_LABELS.filter((p) => p.markets.includes(market))
    const known = new Set(matched.map((p) => p.id))
    const extras: Array<{ id: string; label: string; url?: string; env?: string; configField?: string; type?: string }> = []
    for (const slug of [resolved, draft]) {
      if (slug !== undefined && !known.has(slug) && !extras.some((e) => e.id === slug)) {
        extras.push({ id: slug, label: t('custom', { provider: slug }) })
      }
    }
    return [...matched, ...extras]
  }, [market, resolved, draft, t])

  const toggleSource = (id: string): void => {
    const base = sourcesDraft ?? sourcesCurrent
    setSourcesDraft(base.includes(id) ? base.filter((x) => x !== id) : [...base, id])
  }

  async function saveAll(): Promise<void> {
    setSaving(true)
    setMessage(undefined)
    try {
      if (providerDirty) {
        const chosen = draft ?? resolved
        if (chosen === undefined) { if (overridden) await resetProvider(market) }
        else await setProvider(market, chosen)
      }
      if (newsKeyDirty) {
        const next = (newsDraft ?? '').trim()
        if (next !== (state.newsKey ?? '')) await setNewsKey(next)
        else if (state.newsOverridden) await resetNewsKey()
      }
      if (sourcesDirty && sourcesDraft !== undefined) await setNewsSources(market, sourcesDraft)
      setMessage(t('saved'))
    } catch (error) {
      setMessage(`${t('saveFailed')}: ${String((error as { message?: string })?.message ?? error)}`)
    } finally {
      setSaving(false)
    }
  }

  async function resetSourcesNow(): Promise<void> {
    setSaving(true)
    setMessage(undefined)
    try {
      await resetNewsSources(market)
      setSourcesDraft(undefined)
      setMessage(t('newsSaved'))
    } catch (error) {
      setMessage(`${t('newsSaveFailed')}: ${String((error as { message?: string })?.message ?? error)}`)
    } finally {
      setSaving(false)
    }
  }

  const newsKeyId = useId()

  return (
    <div className={css.panel}>
      <section className={css.subSection}>
        <div className={css.subHead}>
          <div className={css.subHeadText}>
            <h4 className={css.subTitle}>{t('providerSectionTitle')}</h4>
            <p className={css.subHint}>{t('providerSectionHint')}</p>
          </div>
          <div className={css.currentBox}>
            <span>{t('current', { provider: providerLabelOf(t, resolved) })}</span>
            {resolved !== undefined && !overridden ? <span className={css.defaultTag}>{t('default')}</span> : null}
          </div>
        </div>

        <div className={css.grid}>
          {options.map((provider) => {
            const selected = providerSelected === provider.id
            const credSpec = PROVIDER_CREDENTIAL_SPECS[provider.id]
            return (
              <div
                key={`${market}-${provider.id}`}
                className={css.card}
                data-selected={selected ? 'true' : undefined}
                onClick={() => { if (writable && !saving) setDraft(provider.id) }}
              >
                <div className={css.cardHeader}>
                  <input
                    type="radio"
                    name={`provider-${market}`}
                    checked={selected}
                    disabled={!writable || saving}
                    onChange={() => setDraft(provider.id)}
                    aria-label={t(provider.label)}
                  />
                  <span className={css.cardTitle}>{t(provider.label)}</span>
                  {provider.type ? <span className={prim.badge}>{t(TYPE_LABEL[provider.type] ?? provider.type)}</span> : null}
                </div>

                {(provider.url || provider.env || provider.configField) ? (
                  <div className={css.cardMeta}>
                    {provider.url ? (
                      <a href={provider.url} target="_blank" rel="noreferrer" className={css.link} onClick={(e) => e.stopPropagation()}>
                        {t('provider.docsLink')}
                      </a>
                    ) : null}
                    {provider.env ? <div className={css.envBox}>{t('provider.envPrefix')}<code>{provider.env}</code></div> : null}
                    {provider.configField ? <div className={css.envBox}>{t('provider.configFieldPrefix')}<code>{provider.configField}</code></div> : null}
                  </div>
                ) : null}

                {credSpec !== undefined && credSpec.length > 0 ? (
                  <ProviderCredentialCard
                    providerId={provider.id}
                    spec={credSpec}
                    currentValues={state.credentials?.[provider.id]}
                    writable={writable}
                    onSave={(fields) => setCredential(provider.id, fields)}
                    onDelete={() => deleteCredential(provider.id)}
                    t={t}
                  />
                ) : null}
              </div>
            )
          })}
        </div>
      </section>

      {(market === 'crypto' || catalog.length > 0) ? (
        <section className={css.subSection}>
          <div className={css.subHead}>
            <div className={css.subHeadText}>
              <h4 className={css.subTitle}>{t('newsSourcesTitle')}</h4>
              <p className={css.subHint}>{t('newsSourcesHint')}</p>
            </div>
            {state.newsSourcesOverridden[market] === true ? (
              <button type="button" className={css.btnLink} disabled={saving || !writable} onClick={() => { void resetSourcesNow() }}>
                {t('newsSourcesReset')}
              </button>
            ) : null}
          </div>

          {market === 'crypto' ? (
            <div className={prim.field}>
              <label className={prim.fieldLabel} htmlFor={newsKeyId}>{t('newsKeyTitle')}</label>
              <input
                id={newsKeyId}
                type="password"
                className={cx(prim.input, css.newsInput)}
                value={newsValue}
                disabled={!writable || saving}
                onChange={(e) => setNewsDraft(e.target.value)}
                placeholder={t('newsKeyPlaceholder')}
                autoComplete="off"
                spellCheck={false}
              />
              <p className={css.subHint}>{t('newsKeyLabel')}</p>
            </div>
          ) : null}

          <NewsSourceGrid market={market} catalog={catalog} selected={sourcesSelected} disabled={!writable || saving} onToggle={toggleSource} t={t} />
        </section>
      ) : null}

      <div className={css.actionBar}>
        <span className={css.actionStatus} data-dirty={anyDirty ? 'true' : undefined} role="status">
          {anyDirty ? t('unsavedChanges') : (message ?? '')}
        </span>
        <div className={css.actionButtons}>
          <button
            type="button"
            className={cx(prim.btn, css.actionBtn)}
            disabled={!anyDirty || saving || !writable}
            onClick={() => { setDraft(undefined); setNewsDraft(undefined); setSourcesDraft(undefined); setMessage(undefined) }}
          >{t('discard')}</button>
          <button
            type="button"
            className={cx(prim.btn, prim.btnPrimary, css.actionBtn)}
            disabled={!anyDirty || saving || !writable}
            onClick={() => { void saveAll() }}
          >{t('save')}</button>
        </div>
      </div>
    </div>
  )
}
