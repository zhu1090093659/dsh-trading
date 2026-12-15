/**
 * Settings navigation entry that launches the official DSH PluginManagerPage
 * global panel when the host omits its own settings.section link (DSH 0.3.0+).
 *
 * When rendered inside PluginManagerPage's embedded [data-plugin-config] detail
 * view for @dshtrading/client-ui-settings, renders nothing and never calls close().
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { InjectFace, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import css from './plugins-launcher.module.css'

export interface PluginsLauncherInjected {
  /** Open the official Plugins global panel; returns false if host lacks it. */
  openPlugins(): boolean
}

export type PluginsLauncherSectionProps =
  PropsRuntime<'settings.section'>
  & PropsLocale<'dshtrading.settings'>
  & InjectFace<PluginsLauncherInjected>

export function PluginsLauncherIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 16 16"
      width={size}
      height={size}
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.5 4.25h11M2.5 8h11M2.5 11.75h11" />
      <circle cx="5.5" cy="4.25" r="1.4" fill="currentColor" />
      <circle cx="10.5" cy="8" r="1.4" fill="currentColor" />
      <circle cx="6.5" cy="11.75" r="1.4" fill="currentColor" />
    </svg>
  )
}

export function PluginsLauncherSection({ t, close, openPlugins }: PluginsLauncherSectionProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [phase, setPhase] = useState<'pending' | 'embedded' | 'unavailable'>('pending')

  const launch = useCallback(() => {
    if (openPlugins()) {
      close()
      return
    }
    setPhase('unavailable')
  }, [close, openPlugins])

  useEffect(() => {
    if (hostRef.current?.closest('[data-plugin-config]') !== null) {
      setPhase('embedded')
      return
    }
    launch()
  }, [launch])

  if (phase === 'embedded') return null
  if (phase === 'pending') return <div ref={hostRef} className={css.pending} />

  return (
    <div ref={hostRef} className={css.unavailable} role="status">
      <p className={css.message}>{t('plugins.unavailable')}</p>
      <button type="button" className={css.retryBtn} onClick={launch}>{t('plugins.retry')}</button>
    </div>
  )
}
