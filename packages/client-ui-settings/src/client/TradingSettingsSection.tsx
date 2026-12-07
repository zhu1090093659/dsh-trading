/**
 * Trading settings section (tab container): hosts General preferences (color mode,
 * market flash token, network proxy) above per-market provider tabs.
 */
import { useEffect, useId, useRef, useState } from 'react'
import type {} from './contract/locale-keys.ts'
import type {
  HostObservable, InjectFace, PropsLocale, PropsRenderSlots, PropsRuntime,
} from '@deepseek-ai/dsh-client-ui-slots'
import '../../../dsh-i18n/src/ui/tokens.css'
import prim from '../../../dsh-i18n/src/ui/primitives.module.css'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import { resolveTabKeyIndex } from '../../../dsh-i18n/src/ui/ui-primitives.ts'
import type { SettingsLocaleKey } from './locales.ts'
import {
  redactClientProxyUrl,
  validateCustomProxyUrl,
  type TradingProxyMode,
  type TradingSettingsState,
} from './trading-settings-controller.ts'
import {
  fetchProxyStatus,
  requestProxyTest,
  type ProxyStatusSnapshot,
  type ProxyTestTarget,
} from './proxy-api.ts'
import css from './trading-settings.module.css'

export interface TradingMarketTabEntry { id: string; order: number; label: string }

interface ControllerStore {
  getSnapshot: () => TradingSettingsState
  subscribe: (listener: () => void) => () => void
}

export interface TradingSettingsSectionInjected {
  hooks: {
    tabs: HostObservable<readonly TradingMarketTabEntry[]>
    controller: ControllerStore
  }
  setColorMode: (mode: 'red-up' | 'green-up') => Promise<void>
  setJin10Token: (value: string) => Promise<void>
  clearJin10Token: () => Promise<void>
  setProxy: (next: { mode: TradingProxyMode; url: string; noProxy: string }) => Promise<void>
  resetProxy: () => Promise<void>
  fetchProxyStatus?: typeof fetchProxyStatus
  requestProxyTest?: typeof requestProxyTest
}

export type TradingSettingsSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'dshtrading.settings'>
  & PropsRenderSlots<'dshtrading.market.tab'>
  & InjectFace<TradingSettingsSectionInjected>

const PROXY_SOURCE_KEYS: Record<string, SettingsLocaleKey> = {
  env: 'proxy.source.env',
  'macos-scutil': 'proxy.source.macos-scutil',
  'windows-registry': 'proxy.source.windows-registry',
  'linux-gsettings': 'proxy.source.linux-gsettings',
  'linux-kde': 'proxy.source.linux-kde',
  'desktop-system': 'proxy.source.desktop-system',
  custom: 'proxy.source.custom',
  direct: 'proxy.source.direct',
  none: 'proxy.source.none',
}

const PROXY_URL_ERROR_KEYS = {
  empty: 'proxy.urlError.empty',
  socks4: 'proxy.urlError.socks4',
  unsupported: 'proxy.urlError.unsupported',
  invalid: 'proxy.urlError.invalid',
} as const satisfies Record<NonNullable<ReturnType<typeof validateCustomProxyUrl>>, SettingsLocaleKey>

const PROXY_TARGETS: ReadonlyArray<{ id: ProxyTestTarget; label: string }> = [
  { id: 'okx', label: 'OKX' },
  { id: 'binance', label: 'Binance' },
  { id: 'yahoo', label: 'Yahoo Finance' },
  { id: 'github', label: 'GitHub' },
]

const COLOR_MODES: ReadonlyArray<{
  id: 'red-up' | 'green-up'
  label: SettingsLocaleKey
  first: 'red' | 'green'
  second: 'red' | 'green'
}> = [
  { id: 'red-up', label: 'colorMode.redUp', first: 'red', second: 'green' },
  { id: 'green-up', label: 'colorMode.greenUp', first: 'green', second: 'red' },
]

export function TradingSettingsSection({
  t,
  renderSlot,
  useTabs,
  useController,
  setColorMode,
  setJin10Token,
  clearJin10Token,
  setProxy,
  resetProxy,
  fetchProxyStatus: fetchProxyStatusProp,
  requestProxyTest: requestProxyTestProp,
}: TradingSettingsSectionProps) {
  const tabsId = useId()
  const tokenInputId = useId()
  const proxyUrlInputId = useId()
  const proxyNoProxyInputId = useId()
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([])

  const rows = useTabs(value => value)
  const state = useController((value: TradingSettingsState) => value)
  const [activeId, setActiveId] = useState<string>()
  const [visitedIds, setVisitedIds] = useState<ReadonlySet<string>>(() => new Set())
  const active = rows.find(row => row.id === activeId)?.id ?? rows[0]?.id

  useEffect(() => {
    if (active === undefined) return
    setVisitedIds((prev) => (prev.has(active) ? prev : new Set([...prev, active])))
  }, [active])

  const currentColorMode = state.colorMode ?? 'red-up'
  const jin10Token = state.credentials.jin10?.token
  const jin10Configured = jin10Token !== undefined
  const [tokenDraft, setTokenDraft] = useState<string | undefined>(undefined)
  const [tokenSaving, setTokenSaving] = useState(false)
  const [tokenMessage, setTokenMessage] = useState<string | undefined>(undefined)
  const tokenValue = tokenDraft ?? jin10Token ?? ''
  const tokenDirty = tokenValue.trim() !== (jin10Token ?? '')

  async function runTokenAction(fn: () => Promise<void>, okKey: 'flashSourceSaved' | 'flashSourceCleared'): Promise<void> {
    setTokenSaving(true)
    try {
      await fn()
      setTokenDraft(undefined)
      setTokenMessage(t(okKey))
    } catch {
      setTokenMessage(t('flashSourceFailed'))
    } finally {
      setTokenSaving(false)
    }
  }

  const readProxyStatus = fetchProxyStatusProp ?? fetchProxyStatus
  const runProxyTest = requestProxyTestProp ?? requestProxyTest
  const [proxyModeDraft, setProxyModeDraft] = useState<TradingProxyMode | undefined>(undefined)
  const [proxyUrlDraft, setProxyUrlDraft] = useState<string | undefined>(undefined)
  const [proxyNoProxyDraft, setProxyNoProxyDraft] = useState<string | undefined>(undefined)
  const [proxyUrlTouched, setProxyUrlTouched] = useState(false)
  const [proxyBusy, setProxyBusy] = useState<'save' | 'refresh' | 'test' | undefined>(undefined)
  const [proxyTestTarget, setProxyTestTarget] = useState<ProxyTestTarget>('okx')
  const [proxyMsg, setProxyMsg] = useState<{ text: string; tone: 'info' | 'ok' | 'error' } | undefined>(undefined)
  const [proxyStatus, setProxyStatus] = useState<ProxyStatusSnapshot | undefined>(undefined)

  useEffect(() => {
    let alive = true
    void readProxyStatus(false)
      .then((snap) => { if (alive) setProxyStatus(snap) })
      .catch(() => { /* Host proxy bridge may be absent in unit tests or headless mode. */ })
    return () => { alive = false }
  }, [readProxyStatus])

  const draftMode = proxyModeDraft ?? state.proxyMode
  const draftUrl = proxyUrlDraft ?? state.proxyUrl
  const draftNoProxy = proxyNoProxyDraft ?? state.proxyNoProxy
  const proxyDirty =
    draftMode !== state.proxyMode
    || draftUrl.trim() !== state.proxyUrl.trim()
    || draftNoProxy.trim() !== state.proxyNoProxy.trim()
  const urlValidationError = draftMode === 'custom' ? validateCustomProxyUrl(draftUrl) : undefined
  const showUrlError = draftMode === 'custom' && urlValidationError !== undefined && (urlValidationError !== 'empty' || proxyUrlTouched)

  const activeProxyAddress = proxyStatus?.httpsProxy ?? proxyStatus?.httpProxy
  let proxyChipOn = false
  let proxyChipText = t('proxy.status.systemEmpty')
  if (state.proxyMode === 'direct') {
    proxyChipText = t('proxy.status.direct')
  } else if (state.proxyMode === 'custom') {
    const display = activeProxyAddress ?? redactClientProxyUrl(state.proxyUrl)
    if (display !== undefined) {
      proxyChipOn = true
      proxyChipText = t('proxy.status.activeCustom', { proxy: display })
    }
  } else if (proxyStatus?.active && activeProxyAddress !== undefined) {
    proxyChipOn = true
    proxyChipText = t('proxy.status.activeSystem', { proxy: activeProxyAddress })
  }

  const detectedProxyAddress = proxyStatus?.detectedSystem?.httpsProxy ?? proxyStatus?.detectedSystem?.httpProxy
  const detectedSourceKey = PROXY_SOURCE_KEYS[proxyStatus?.detectedSystem?.source ?? 'none'] ?? 'proxy.source.none'

  function clearProxyDrafts(): void {
    setProxyModeDraft(undefined)
    setProxyUrlDraft(undefined)
    setProxyNoProxyDraft(undefined)
    setProxyUrlTouched(false)
    void readProxyStatus(false).then((snap) => setProxyStatus(snap)).catch(() => { /* ignore */ })
  }

  async function runProxyMutation(fn: () => Promise<void>, okKey: 'proxy.saved' | 'proxy.resetDone', tone: 'ok' | 'info'): Promise<void> {
    setProxyBusy('save')
    try {
      await fn()
      clearProxyDrafts()
      setProxyMsg({ text: t(okKey), tone })
    } catch {
      setProxyMsg({ text: t('proxy.saveFailed'), tone: 'error' })
    } finally {
      setProxyBusy(undefined)
    }
  }

  async function handleRefreshSystemProxy(): Promise<void> {
    setProxyBusy('refresh')
    try {
      setProxyStatus(await readProxyStatus(true))
      setProxyMsg({ text: t('proxy.refreshed'), tone: 'info' })
    } catch {
      setProxyMsg({ text: t('proxy.statusUnavailable'), tone: 'error' })
    } finally {
      setProxyBusy(undefined)
    }
  }

  async function handleTestProxy(): Promise<void> {
    if (draftMode === 'custom' && urlValidationError !== undefined) { setProxyUrlTouched(true); return }
    setProxyBusy('test')
    try {
      const res = await runProxyTest({
        target: proxyTestTarget,
        override: {
          mode: draftMode,
          ...(draftUrl.trim() !== '' ? { url: draftUrl.trim() } : {}),
          ...(draftNoProxy.trim() !== '' ? { noProxy: draftNoProxy.trim() } : {}),
        },
      })
      if (res.ok) {
        const text = res.proxied && res.proxy !== undefined
          ? t('proxy.testOkProxied', { status: String(res.status ?? 200), ms: String(res.latencyMs), proxy: res.proxy })
          : t('proxy.testOkDirect', { status: String(res.status ?? 200), ms: String(res.latencyMs) })
        setProxyMsg({ text, tone: 'ok' })
      } else {
        setProxyMsg({ text: t('proxy.testFail', { ms: String(res.latencyMs), error: res.error ?? 'unknown error' }), tone: 'error' })
      }
    } catch (error) {
      setProxyMsg({ text: t('proxy.testFail', { ms: '0', error: error instanceof Error ? error.message : String(error) }), tone: 'error' })
    } finally {
      setProxyBusy(undefined)
    }
  }

  const proxySaving = proxyBusy === 'save'
  const proxyRefreshing = proxyBusy === 'refresh'
  const proxyTesting = proxyBusy === 'test'

  return (
    <div className={css.root}>
      <p className={css.lead}>{t('lead')}</p>

      <section className={css.group}>
        <header className={css.groupHead}>
          <h3 className={css.groupTitle}>{t('groupGeneral')}</h3>
          <p className={css.groupHint}>{t('groupGeneralHint')}</p>
        </header>

        <div className={css.cards}>
          <div className={css.card}>
            <div className={css.cardHead}><h4 className={css.cardTitle}>{t('colorMode.label')}</h4></div>
            <p className={css.cardHint}>{t('colorMode.hint')}</p>
            <div className={css.optionRow}>
              {COLOR_MODES.map((opt) => (
                <label key={opt.id} className={css.optionCard} data-active={currentColorMode === opt.id ? 'true' : undefined}>
                  <input
                    type="radio"
                    name="dshtrading-color-mode"
                    value={opt.id}
                    checked={currentColorMode === opt.id}
                    onChange={() => { void setColorMode(opt.id) }}
                    className={css.srRadio}
                  />
                  <span className={cx(css.swatch, opt.first === 'red' ? css.swatchRed : css.swatchGreen)} />
                  <span className={cx(css.swatch, opt.second === 'red' ? css.swatchRed : css.swatchGreen)} />
                  <span>{t(opt.label)}</span>
                </label>
              ))}
            </div>
          </div>

          <div className={css.card}>
            <div className={css.cardHead}>
              <h4 className={css.cardTitle}>{t('flashSourceTitle')}</h4>
              <span className={cx(prim.badge, css.statusChip)} data-on={jin10Configured ? 'true' : 'false'}>
                {jin10Configured ? t('flashSourceChipOn') : t('flashSourceChipOff')}
              </span>
            </div>
            <p className={css.cardHint}>{t('flashSourceLabel')}</p>
            <div className={prim.field}>
              <label className={prim.fieldLabel} htmlFor={tokenInputId}>{t('field.label.mcpToken')}</label>
              <input
                id={tokenInputId}
                type="password"
                className={cx(prim.input, css.monoInput)}
                value={tokenValue}
                disabled={!state.writable || tokenSaving}
                onChange={(e) => setTokenDraft(e.target.value)}
                placeholder={t('flashSourcePlaceholder')}
                autoComplete="off"
                spellCheck={false}
              />
            </div>
            <div className={css.cardActions}>
              <button
                type="button"
                className={cx(prim.btn, prim.btnPrimary, css.actionBtn, css.actionBtnPrimary)}
                disabled={!tokenDirty || tokenSaving || !state.writable}
                onClick={() => { void runTokenAction(() => setJin10Token(tokenValue), 'flashSourceSaved') }}
              >{t('save')}</button>
              <button
                type="button"
                className={cx(prim.btn, css.actionBtn)}
                disabled={tokenSaving || !state.writable || jin10Token === undefined}
                onClick={() => { void runTokenAction(() => clearJin10Token(), 'flashSourceCleared') }}
              >{t('flashSourceClear')}</button>
              {tokenMessage !== undefined ? <span className={css.actionMsg} role="status">{tokenMessage}</span> : null}
            </div>
            <p className={css.cardHint}>{t('flashSourceHint')}</p>
          </div>

          <div className={cx(css.card, css.cardWide)}>
            <div className={css.cardHead}>
              <h4 className={css.cardTitle}>{t('proxy.title')}</h4>
              <span className={cx(prim.badge, css.statusChip)} data-on={proxyChipOn ? 'true' : 'false'}>{proxyChipText}</span>
            </div>

            <div className={prim.field}>
              <span className={prim.fieldLabel}>{t('proxy.modeLabel')}</span>
              <div className={css.optionRow} role="radiogroup" aria-label={t('proxy.modeLabel')}>
                {(['system', 'custom', 'direct'] as const).map((mode) => (
                  <label key={mode} className={css.optionCard} data-active={draftMode === mode ? 'true' : undefined}>
                    <input
                      type="radio"
                      name="dshtrading-proxy-mode"
                      value={mode}
                      checked={draftMode === mode}
                      disabled={!state.writable || proxySaving}
                      onChange={() => { setProxyModeDraft(mode); setProxyMsg(undefined) }}
                      className={css.srRadio}
                    />
                    <span>{t(`proxy.mode.${mode}`)}</span>
                  </label>
                ))}
              </div>
            </div>

            {draftMode === 'system' ? (
              <div className={css.proxySystemRow}>
                <p className={css.cardHint}>
                  {proxyStatus?.detectedSystem?.source !== undefined
                    && proxyStatus.detectedSystem.source !== 'none'
                    && detectedProxyAddress !== undefined
                    ? t('proxy.detectedLabel', { source: t(detectedSourceKey), proxy: detectedProxyAddress })
                    : t('proxy.detectedNone')}
                </p>
                <button
                  type="button"
                  className={cx(prim.btn, css.actionBtn)}
                  disabled={proxyRefreshing || proxySaving}
                  onClick={() => { void handleRefreshSystemProxy() }}
                >{t('proxy.refresh')}</button>
              </div>
            ) : null}

            {draftMode === 'system' && proxyStatus?.detectedSystem?.pacUrl !== undefined ? (
              <p className={css.cardHint}>{t('proxy.pacNotice', { pacUrl: proxyStatus.detectedSystem.pacUrl })}</p>
            ) : null}

            {draftMode !== 'direct' ? (
              <div className={css.proxyFieldsGrid}>
                {draftMode === 'custom' ? (
                  <div className={prim.field}>
                    <label className={prim.fieldLabel} htmlFor={proxyUrlInputId}>{t('proxy.urlLabel')}</label>
                    <input
                      id={proxyUrlInputId}
                      type="text"
                      className={cx(prim.input, css.monoInput)}
                      value={draftUrl}
                      disabled={!state.writable || proxySaving}
                      onChange={(e) => { setProxyUrlDraft(e.target.value); setProxyMsg(undefined) }}
                      onBlur={() => setProxyUrlTouched(true)}
                      placeholder={t('proxy.urlPlaceholder')}
                      autoComplete="off"
                      spellCheck={false}
                    />
                    {showUrlError ? (
                      <p className={css.fieldError} role="alert">{t(PROXY_URL_ERROR_KEYS[urlValidationError])}</p>
                    ) : null}
                  </div>
                ) : null}

                <div className={prim.field}>
                  <label className={prim.fieldLabel} htmlFor={proxyNoProxyInputId}>{t('proxy.noProxyLabel')}</label>
                  <input
                    id={proxyNoProxyInputId}
                    type="text"
                    className={cx(prim.input, css.monoInput)}
                    value={draftNoProxy}
                    disabled={!state.writable || proxySaving}
                    onChange={(e) => { setProxyNoProxyDraft(e.target.value); setProxyMsg(undefined) }}
                    placeholder={t('proxy.noProxyPlaceholder')}
                    autoComplete="off"
                    spellCheck={false}
                  />
                </div>
              </div>
            ) : null}

            <div className={css.cardActions}>
              <button
                type="button"
                className={cx(prim.btn, prim.btnPrimary, css.actionBtn, css.actionBtnPrimary)}
                disabled={!proxyDirty || proxySaving || !state.writable || (draftMode === 'custom' && urlValidationError !== undefined)}
                onClick={() => {
                  if (draftMode === 'custom' && urlValidationError !== undefined) { setProxyUrlTouched(true); return }
                  void runProxyMutation(() => setProxy({ mode: draftMode, url: draftUrl, noProxy: draftNoProxy }), 'proxy.saved', 'ok')
                }}
              >{t('save')}</button>
              <select
                className={cx(prim.select, css.proxySelect)}
                aria-label={t('proxy.testTargetLabel')}
                value={proxyTestTarget}
                disabled={proxyTesting}
                onChange={(e) => setProxyTestTarget(e.target.value as ProxyTestTarget)}
              >
                {PROXY_TARGETS.map((opt) => <option key={opt.id} value={opt.id}>{opt.label}</option>)}
              </select>
              <button
                type="button"
                className={cx(prim.btn, css.actionBtn)}
                disabled={proxyTesting || (draftMode === 'custom' && urlValidationError !== undefined)}
                onClick={() => { void handleTestProxy() }}
              >{proxyTesting ? t('proxy.testing') : t('proxy.testBtn')}</button>
              <button
                type="button"
                className={cx(prim.btn, css.actionBtn)}
                disabled={proxySaving || !state.writable || !state.proxyOverridden}
                onClick={() => { void runProxyMutation(() => resetProxy(), 'proxy.resetDone', 'info') }}
              >{t('proxy.reset')}</button>
              {proxyMsg !== undefined ? (
                <span className={css.actionMsg} data-tone={proxyMsg.tone} role="status">{proxyMsg.text}</span>
              ) : null}
            </div>
          </div>
        </div>
      </section>

      <section className={css.group}>
        <header className={css.groupHead}>
          <h3 className={css.groupTitle}>{t('groupMarket')}</h3>
          <p className={css.groupHint}>{t('groupMarketHint')}</p>
        </header>

        {rows.length === 0 ? <p className={css.empty}>{t('empty')}</p> : (
          <>
            <div className={cx(prim.tabBar, css.tabList)} role="tablist" aria-label={t('tabs')}>
              {rows.map((row, index) => {
                const selected = row.id === active
                return (
                  <button
                    key={row.id}
                    ref={(el) => { tabRefs.current[index] = el }}
                    id={`${tabsId}-tab-${row.id}`}
                    type="button"
                    role="tab"
                    aria-selected={selected}
                    aria-controls={`${tabsId}-panel-${row.id}`}
                    data-active={selected ? 'true' : undefined}
                    tabIndex={selected ? 0 : -1}
                    className={cx(prim.tabBtn, css.tab)}
                    onClick={() => setActiveId(row.id)}
                    onKeyDown={(e) => {
                      const nextIndex = resolveTabKeyIndex(e, index, rows.length)
                      if (nextIndex === undefined) return
                      const nextRow = rows[nextIndex]
                      if (nextRow !== undefined) setActiveId(nextRow.id)
                      tabRefs.current[nextIndex]?.focus()
                    }}
                  >{row.label}</button>
                )
              })}
            </div>
            <div className={css.panelWrap}>
              {rows
                .filter(row => row.id === active || visitedIds.has(row.id))
                .map((row) => (
                  <div
                    key={row.id}
                    id={`${tabsId}-panel-${row.id}`}
                    role="tabpanel"
                    aria-labelledby={`${tabsId}-tab-${row.id}`}
                    className={css.tabPanel}
                    hidden={row.id !== active}
                  >{renderSlot('dshtrading.market.tab', {}, { only: row.id })}</div>
                ))}
            </div>
          </>
        )}
      </section>
    </div>
  )
}

export type { TradingSettingsSectionProps as TradingSettingsSectionPropsType }
