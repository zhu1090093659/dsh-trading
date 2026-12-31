/**
 * Software-update dialog body over /dshtrading/api/updater.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import '../../../dsh-i18n/src/ui/tokens.css'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import p from '../../../dsh-i18n/src/ui/primitives.module.css'
import type { UpdaterApplyStep, UpdaterChangelogEntry, UpdaterLatest, UpdaterSnapshot } from '../updater-service.ts'
import { desktopBridge, fetchUpdaterState, requestUpdaterApply, requestUpdaterCheck, requestUpdaterSettings } from './api.ts'
import { UPDATE_AVAILABLE_EVENT, type UpdateBadgeStatus, type UpdaterLocaleKey } from './contract.ts'
import { formatLocalDateTime, formatLocalDay } from './format-time.ts'
import { ReleaseNotesView } from './ReleaseNotesView.tsx'
import css from './updater-panel.module.css'

export type UpdaterPanelProps = PropsLocale<'dshtrading.updater'>

const POLL_IDLE_MS = 30_000
const POLL_RUNNING_MS = 1_200
const DEFAULT_RELEASES_URL = 'https://github.com/zhu1090093659/dsh-trading/releases'
const PHASE_KEYS: Record<UpdaterApplyStep, UpdaterLocaleKey> = {
  prepare: 'phase.prepare',
  download: 'phase.download',
  verify: 'phase.verify',
  install: 'phase.install',
}
const RUNTIME_PHASE_KEYS: Record<UpdaterApplyStep, UpdaterLocaleKey> = {
  prepare: 'phase.prepare',
  download: 'phase.downloadRuntime',
  verify: 'phase.verifyRuntime',
  install: 'phase.installRuntime',
}

function formatMegabytes(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return mb >= 10 ? `${Math.round(mb)} MB` : `${Math.max(0.1, Math.round(mb * 10) / 10).toFixed(1)} MB`
}

function manualNoticeText(
  latest: UpdaterLatest,
  t: (key: UpdaterLocaleKey, params?: Record<string, unknown>) => string,
): string {
  if (latest.hostUpgradeRequired && latest.requiredHostVersion) {
    if (latest.manualReason === 'shell_unsupported') {
      return t('hostUpgradeShellUnsupported', { host: latest.requiredHostVersion })
    }
    if (latest.manualReason === 'node_upgrade') {
      return t('hostUpgradeNodeRequired', { host: latest.requiredHostVersion })
    }
    return t('hostUpgradeRequired', { host: latest.requiredHostVersion })
  }
  if (latest.runtimeUpgradeRequired) {
    if (latest.manualReason === 'shell_unsupported') {
      return t('runtimeShellUnsupported')
    }
    if (latest.manualReason === 'node_upgrade' && latest.requiredHostVersion) {
      return t('hostUpgradeNodeRequired', { host: latest.requiredHostVersion })
    }
    return t('runtimeUpgradeRequired')
  }
  return t('payloadMissing')
}

function NotesSection({
  latest, changelogEntries, fromVersion, toVersion, t, showEmptyFallback,
}: {
  latest: UpdaterLatest
  changelogEntries: readonly UpdaterChangelogEntry[]
  fromVersion: string | undefined
  toVersion: string
  t: (key: UpdaterLocaleKey, params?: Record<string, unknown>) => string
  showEmptyFallback: boolean
}) {
  if (changelogEntries.length > 0) {
    const showVersionHead = changelogEntries.length > 1 || changelogEntries[0]?.version !== latest.version
    const showRange = showVersionHead && Boolean(fromVersion) && fromVersion !== toVersion
    return (
      <>
        <span className={css.notesTitle}>{showRange ? t('notesRangeTitle', { from: fromVersion, to: toVersion }) : t('notesTitle')}</span>
        <div className={css.notesBox}>
          {changelogEntries.map((entry) => {
            const day = formatLocalDay(entry.publishedAt)
            return (
              <section key={entry.tagName} className={css.notesVersionGroup}>
                {showVersionHead && (
                  <div className={css.notesVersionHead}>
                    <span className={css.notesVersionTag}>{entry.tagName}</span>
                    {day !== '' && <span className={css.notesVersionDate}>{day}</span>}
                  </div>
                )}
                <ReleaseNotesView markdown={entry.notes} />
              </section>
            )
          })}
        </div>
      </>
    )
  }
  if (latest.notes.trim() !== '') {
    return (
      <>
        <span className={css.notesTitle}>{t('notesTitle')}</span>
        <div className={css.notesBox}><ReleaseNotesView markdown={latest.notes} /></div>
      </>
    )
  }
  return showEmptyFallback ? <p className={css.meta}>{t('notesEmpty')}</p> : null
}

export function UpdaterPanel({ t }: UpdaterPanelProps) {
  const [state, setState] = useState<UpdaterSnapshot | undefined>(undefined)
  const [actionError, setActionError] = useState<string | undefined>(undefined)
  const [checkFeedback, setCheckFeedback] = useState<'manual' | 'available' | undefined>(undefined)
  const [busy, setBusy] = useState<{ check?: boolean; settings?: boolean }>({})
  const applyBusyRef = useRef(false)

  const running = state?.apply.phase === 'running'
  const readyVersion = state?.pendingVersion ?? (state?.apply.phase === 'done' ? state.apply.targetVersion : undefined)
  const restartRequired = state?.restartRequired === true || state?.apply.phase === 'done'

  const refresh = useCallback(async () => {
    try { setState(await fetchUpdaterState()) } catch {}
  }, [])

  useEffect(() => { void refresh() }, [refresh])
  useEffect(() => {
    const id = setInterval(() => { void refresh() }, running ? POLL_RUNNING_MS : POLL_IDLE_MS)
    return () => { clearInterval(id) }
  }, [refresh, running])

  useEffect(() => {
    if (state === undefined) return
    const status: UpdateBadgeStatus = restartRequired ? 'ready' : running ? 'updating' : state.check.available ? 'available' : 'idle'
    const version = readyVersion ?? state.apply.targetVersion ?? state.check.latest?.version
    window.dispatchEvent(new CustomEvent(UPDATE_AVAILABLE_EVENT, {
      detail: { available: status === 'available' || status === 'ready', status, version },
    }))
  }, [state, running, restartRequired, readyVersion])

  const runAction = async (key: 'check' | 'settings', fn: () => Promise<UpdaterSnapshot>) => {
    setBusy((prev) => ({ ...prev, [key]: true }))
    setActionError(undefined)
    if (key === 'check') setCheckFeedback(undefined)
    try {
      const next = await fn()
      setState(next)
      if (key === 'check' && next.check.status === 'ok' && next.check.available && next.apply.phase !== 'running' && !next.restartRequired) {
        setCheckFeedback(next.check.latest?.payloadAvailable ? 'available' : 'manual')
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error))
    } finally {
      setBusy((prev) => ({ ...prev, [key]: false }))
    }
  }

  const handleApply = async () => {
    if (applyBusyRef.current) return
    applyBusyRef.current = true
    setActionError(undefined)
    setCheckFeedback(undefined)
    try { setState(await requestUpdaterApply()); void refresh() }
    catch (error) { setActionError(error instanceof Error ? error.message : String(error)) }
    finally { applyBusyRef.current = false }
  }

  const env = state?.environment
  const check = state?.check
  const apply = state?.apply
  const progress = state?.progress
  const latest = check?.latest
  const releasesUrl = latest?.url ?? DEFAULT_RELEASES_URL
  const publishedDay = formatLocalDay(latest?.publishedAt)
  const checkedAtLocal = formatLocalDateTime(check?.at)
  const hasUpdate = check?.available === true && !restartRequired
  const changelogEntries = latest?.changelog ?? []

  return (
    <div className={css.root}>
      <p className={css.lead}>{t('lead')}</p>

      <div className={css.versions}>
        <div className={css.versionItem}>
          <span className={css.versionLabel}>{t('currentVersion')}</span>
          <span className={css.versionValue}>{env?.familyVersion ?? '—'}</span>
        </div>
        {env?.appVersion !== undefined && (
          <div className={css.versionItem}>
            <span className={css.versionLabel}>{t('desktopApp')}</span>
            <span className={css.versionValue}>{env.appVersion}</span>
          </div>
        )}
      </div>

      {env !== undefined && !env.supported && <p className={css.statusText}>{t('unsupported')}</p>}

      {env?.supported === true && (
        <>
          <label className={css.settingRow}>
            <span className={css.settingLabel}>{t('autoInstallLabel')}</span>
            <input
              type="checkbox"
              role="switch"
              className={css.switchInput}
              checked={state?.settings.autoInstall ?? true}
              disabled={busy.settings}
              onChange={(e) => { void runAction('settings', () => requestUpdaterSettings({ autoInstall: e.target.checked })) }}
            />
          </label>

          <div className={css.statusRow}>
            {check?.status === 'error' && <span className={cx(css.statusText, css.statusTextError)}>{t('checkError', { message: check.error ?? '' })}</span>}
            {check?.status === 'ok' && actionError === undefined && !hasUpdate && !restartRequired && !running && <span className={cx(css.statusText, css.statusTextOk)}>{t('upToDate')}</span>}
            {checkedAtLocal !== ''
              ? <span className={css.statusText}>{t('lastCheck')}: {checkedAtLocal}</span>
              : check?.status !== 'ok' && <span className={css.statusText}>{t('never')}</span>}
            <button type="button" className={p.btn} disabled={busy.check || running} onClick={() => { void runAction('check', () => requestUpdaterCheck(true)) }}>
              {busy.check ? t('checking') : actionError !== undefined ? t('retry') : t('checkNow')}
            </button>
            {checkFeedback === 'manual' && hasUpdate && !running && (
              <span className={cx(css.statusText, css.statusTextWarn)} role="status">{t('checkedManualRequired')}</span>
            )}
            {checkFeedback === 'available' && hasUpdate && !running && (
              <span className={cx(css.statusText, css.statusTextOk)} role="status">{t('checkedAvailable')}</span>
            )}
          </div>

          {actionError !== undefined && <p className={css.statusTextError} role="alert">{actionError}</p>}

          {running && (
            <>
              <div className={css.progressWrap}>
                <span className={css.progressLabel}>
                  <span>{t((apply?.mode === 'runtime' ? RUNTIME_PHASE_KEYS : PHASE_KEYS)[progress?.step ?? 'prepare'])}</span>
                  {progress?.percent !== undefined && (
                    <span>
                      {progress.total !== undefined && progress.total >= 1024 * 1024 && progress.bytes !== undefined
                        ? t('progressBytes', { percent: progress.percent, loaded: formatMegabytes(progress.bytes), total: formatMegabytes(progress.total) })
                        : t('progress', { percent: progress.percent })}
                    </span>
                  )}
                </span>
                <div className={css.progressTrack} role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress?.percent}>
                  <div
                    className={cx(css.progressFill, progress?.percent === undefined && css.progressIndeterminate)}
                    style={progress?.percent === undefined ? undefined : { transform: `scaleX(${Math.max(0, Math.min(100, progress.percent)) / 100})` }}
                  />
                </div>
              </div>
              {latest && <NotesSection latest={latest} changelogEntries={changelogEntries} fromVersion={env.familyVersion} toVersion={apply?.targetVersion ?? latest.version} t={t} showEmptyFallback={false} />}
            </>
          )}

          {hasUpdate && latest && !running && (
            <div className={cx(
              css.card,
              css.availableCard,
              !latest.payloadAvailable && css.availableCardManual,
              latest.payloadAvailable && latest.updateMode === 'runtime' && css.availableCardRuntime,
            )}>
              <div className={css.cardHeader}>
                <p className={css.cardTitle}>
                  {latest.version === env.familyVersion && latest.runtimeUpgradeRequired
                    ? t('runtimeRepairAvailable', { version: latest.version })
                    : t('available', { version: latest.version })}
                </p>
                {publishedDay !== '' && <span className={css.meta}>{t('publishedAt', { date: publishedDay })}</span>}
              </div>
              {latest.payloadAvailable && latest.updateMode === 'runtime' && (
                <p className={css.runtimeNotice} role="status">
                  {latest.hostUpgradeRequired && latest.requiredHostVersion
                    ? t('runtimeUpgradeNotice', {
                        host: latest.requiredHostVersion,
                        size: formatMegabytes(latest.runtimePayloadBytes ?? 120 * 1024 * 1024),
                      })
                    : t('runtimeChangeNotice', {
                        size: formatMegabytes(latest.runtimePayloadBytes ?? 120 * 1024 * 1024),
                      })}
                </p>
              )}
              {!latest.payloadAvailable && (
                <p className={css.manualNotice} role="status">
                  {manualNoticeText(latest, t)}
                </p>
              )}
              <div className={css.actions}>
                {latest.payloadAvailable ? (
                  <>
                    <button type="button" className={cx(p.btn, p.btnPrimary, css.primaryBtn)} onClick={() => { void handleApply() }}>{t('applyNow')}</button>
                    <a className={css.link} href={releasesUrl} target="_blank" rel="noreferrer">{t('viewReleases')}</a>
                  </>
                ) : latest.installerUrl !== undefined ? (
                  <>
                    <a className={cx(p.btn, p.btnPrimary, css.primaryBtn, css.actionLink)} href={latest.installerUrl} target="_blank" rel="noreferrer">{t('downloadInstaller')}</a>
                    <a className={css.link} href={releasesUrl} target="_blank" rel="noreferrer">{t('viewReleases')}</a>
                  </>
                ) : (
                  <a className={cx(p.btn, p.btnPrimary, css.primaryBtn, css.actionLink)} href={releasesUrl} target="_blank" rel="noreferrer">{t('downloadFullInstaller')}</a>
                )}
              </div>
              <NotesSection latest={latest} changelogEntries={changelogEntries} fromVersion={env.familyVersion} toVersion={latest.version} t={t} showEmptyFallback={true} />
            </div>
          )}

          {check?.status === 'ok' && !hasUpdate && !restartRequired && !running && latest && latest.notes.trim() !== '' && (
            <div className={css.card}>
              <div className={css.currentNotesHead}>
                <span className={css.notesTitle}>{t('currentNotesTitle', { version: latest.version })}</span>
                <a className={css.link} href={releasesUrl} target="_blank" rel="noreferrer">{t('viewReleases')}</a>
              </div>
              <div className={css.notesBox}><ReleaseNotesView markdown={latest.notes} /></div>
            </div>
          )}

          {restartRequired && readyVersion !== undefined && !running && (
            <div className={cx(css.card, css.doneCard)}>
              <p className={cx(css.cardTitle, css.doneTitle)}>{t('readyTitle', { version: readyVersion })}</p>
              <p className={css.meta}>{t('restartHint')}</p>
              <div className={css.actions}>
                {desktopBridge()?.relaunch
                  ? <button type="button" className={cx(p.btn, p.btnPrimary, css.primaryBtn)} onClick={() => desktopBridge()?.relaunch?.()}>{t('restartNow')}</button>
                  : <span className={css.meta}>{t('restartManual')}</span>}
                <a className={css.link} href={releasesUrl} target="_blank" rel="noreferrer">{t('viewReleases')}</a>
              </div>
              {latest && <NotesSection latest={latest} changelogEntries={changelogEntries} fromVersion={env.familyVersion} toVersion={readyVersion} t={t} showEmptyFallback={false} />}
            </div>
          )}

          {apply?.phase === 'error' && apply.error !== undefined && <p className={css.statusTextError}>{apply.error}</p>}
        </>
      )}

      {(!env || !env.supported) && <a className={css.link} href={releasesUrl} target="_blank" rel="noreferrer">{t('viewReleases')}</a>}
    </div>
  )
}
