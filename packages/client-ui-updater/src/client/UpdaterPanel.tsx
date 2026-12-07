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

function formatDay(iso: string | undefined): string {
  if (!iso) return ''
  const parsed = new Date(iso)
  return Number.isNaN(parsed.getTime()) ? '' : parsed.toISOString().slice(0, 10)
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
            const day = formatDay(entry.publishedAt)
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
    try { setState(await fn()) }
    catch (error) { setActionError(error instanceof Error ? error.message : String(error)) }
    finally { setBusy((prev) => ({ ...prev, [key]: false })) }
  }

  const handleApply = async () => {
    if (applyBusyRef.current) return
    applyBusyRef.current = true
    setActionError(undefined)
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
  const publishedDay = formatDay(latest?.publishedAt)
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
            {check?.status === 'ok' && !hasUpdate && !restartRequired && !running && <span className={cx(css.statusText, css.statusTextOk)}>{t('upToDate')}</span>}
            {check?.at !== undefined
              ? <span className={css.statusText}>{t('lastCheck')}: {check.at.slice(0, 19).replace('T', ' ')}</span>
              : check?.status !== 'ok' && <span className={css.statusText}>{t('never')}</span>}
            <button type="button" className={p.btn} disabled={busy.check || running} onClick={() => { void runAction('check', () => requestUpdaterCheck(true)) }}>
              {busy.check ? t('checking') : t('checkNow')}
            </button>
            {actionError !== undefined && (
              <button type="button" className={p.btn} onClick={() => { void runAction('check', () => requestUpdaterCheck(true)) }}>{t('retry')}</button>
            )}
          </div>

          {running && (
            <>
              <div className={css.progressWrap}>
                <span className={css.progressLabel}>
                  <span>{t(PHASE_KEYS[progress?.step ?? 'prepare'])}</span>
                  {progress?.percent !== undefined && <span>{t('progress', { percent: progress.percent })}</span>}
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
            <div className={cx(css.card, css.availableCard)}>
              <p className={css.cardTitle}>{t('available', { version: latest.version })}</p>
              {publishedDay !== '' && <p className={css.meta}>{t('publishedAt', { date: publishedDay })}</p>}
              <NotesSection latest={latest} changelogEntries={changelogEntries} fromVersion={env.familyVersion} toVersion={latest.version} t={t} showEmptyFallback={true} />
              <div className={css.actions}>
                {latest.payloadAvailable && <button type="button" className={cx(p.btn, p.btnPrimary, css.primaryBtn)} onClick={() => { void handleApply() }}>{t('applyNow')}</button>}
                <a className={css.link} href={releasesUrl} target="_blank" rel="noreferrer">{t('viewReleases')}</a>
              </div>
              {!latest.payloadAvailable && (
                <p className={css.meta}>
                  {latest.hostUpgradeRequired && latest.requiredHostVersion ? t('hostUpgradeRequired', { host: latest.requiredHostVersion }) : t('payloadMissing')}
                </p>
              )}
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
              {latest && <NotesSection latest={latest} changelogEntries={changelogEntries} fromVersion={env.familyVersion} toVersion={readyVersion} t={t} showEmptyFallback={false} />}
              <div className={css.actions}>
                {desktopBridge()?.relaunch
                  ? <button type="button" className={cx(p.btn, p.btnPrimary, css.primaryBtn)} onClick={() => desktopBridge()?.relaunch?.()}>{t('restartNow')}</button>
                  : <span className={css.meta}>{t('restartManual')}</span>}
                <a className={css.link} href={releasesUrl} target="_blank" rel="noreferrer">{t('viewReleases')}</a>
              </div>
            </div>
          )}

          {apply?.phase === 'error' && apply.error !== undefined && <p className={css.statusTextError}>{apply.error}</p>}
        </>
      )}

      {(!env || !env.supported) && <a className={css.link} href={releasesUrl} target="_blank" rel="noreferrer">{t('viewReleases')}</a>}
    </div>
  )
}
