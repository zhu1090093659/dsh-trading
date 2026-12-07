/**
 * @dshtrading/client-ui-bot-gui 终端内嵌多机器人控制台主视图。
 */
import type React from 'react'
import { useCallback, useEffect, useState } from 'react'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import p from '../../../dsh-i18n/src/ui/primitives.module.css'
import type { ActionKind, Card, CardAction } from './contract.ts'
import { confirmLevelFor } from './contract.ts'
import {
  DecisionFeed, DeskHome, EscalationInbox, MandateAndLedger, PositionsAndOrders,
  SystemNotices, UnknownCards, detectRunMode, freshnessText,
  type CockpitCard, type RunMode,
} from './blocks.tsx'
import styles from './cockpit.module.css'

export interface BotInfo {
  readonly name: string
  readonly configured: boolean
}

export interface StatusResponse {
  readonly bots: readonly BotInfo[]
  readonly activeBot?: string | undefined
}

export interface CardsResponse {
  readonly cards: readonly Card[]
  readonly truncated?: boolean | undefined
  readonly caps?: readonly string[] | undefined
  readonly downgraded?: readonly string[] | undefined
}

export interface BotGuiViewProps {
  readonly t: (key: string, params?: Record<string, unknown>) => string
  readonly view: string
}

const STORAGE_KEY_SELECTED_BOT = 'dshtrading.bot-gui.selected-bot.v1'
export const CONTROL_ACTIONS = ['pause', 'resume', 'kill', 'flatten'] as const
const CARD_SECTIONS = [DeskHome, DecisionFeed, PositionsAndOrders, MandateAndLedger, EscalationInbox, SystemNotices] as const

const readStoredBot = (): string => {
  try { return localStorage.getItem(STORAGE_KEY_SELECTED_BOT) ?? '' } catch { return '' }
}
const writeStoredBot = (name: string): void => {
  try { localStorage.setItem(STORAGE_KEY_SELECTED_BOT, name) } catch {}
}

export function BotGuiView({ t }: BotGuiViewProps): React.JSX.Element {
  const [bots, setBots] = useState<readonly BotInfo[]>([])
  const [selectedBot, setSelectedBot] = useState<string>(readStoredBot)
  const [cards, setCards] = useState<readonly CockpitCard[]>([])
  const [loading, setLoading] = useState(false)
  const [pending, setPending] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [fetchedAtMs, setFetchedAtMs] = useState<number | undefined>(undefined)

  const requestJson = useCallback(async <T,>(url: string, errorKey: string, init?: RequestInit): Promise<T | undefined> => {
    try {
      const res = await fetch(url, init)
      if (!res.ok) {
        setError(t(errorKey, { status: res.status, message: await res.text() }))
        return undefined
      }
      return (await res.json()) as T
    } catch (err) {
      setError(t('bot.error.network', { message: err instanceof Error ? err.message : String(err) }))
      return undefined
    }
  }, [t])

  useEffect(() => {
    void (async () => {
      const data = await requestJson<StatusResponse>('/dshtrading/api/bot-gui/status', 'bot.error.fetch')
      if (!data) return
      const list = data.bots ?? []
      setBots(list)
      if (list.length > 0) {
        setSelectedBot((prev) => {
          if (prev && list.some((b) => b.name === prev)) return prev
          const next = data.activeBot || list[0]?.name || ''
          writeStoredBot(next)
          return next
        })
      }
    })()
  }, [requestJson])

  const loadCards = useCallback(async (botName: string) => {
    if (!botName) return
    setLoading(true)
    setError(undefined)
    try {
      const data = await requestJson<CardsResponse>(`/dshtrading/api/bot-gui/${encodeURIComponent(botName)}/cards`, 'bot.error.fetch')
      if (data) {
        setCards((data.cards ?? []) as readonly CockpitCard[])
        setFetchedAtMs(Date.now())
      }
    } finally {
      setLoading(false)
    }
  }, [requestJson])

  useEffect(() => {
    if (selectedBot) void loadCards(selectedBot)
    else setCards([])
  }, [selectedBot, loadCards])

  const executeCommand = useCallback(async (action: string, params?: Record<string, unknown>) => {
    if (!selectedBot) return
    const level = confirmLevelFor(action as ActionKind)
    if (level === 'biometric' || level === 'confirm') {
      const ok = typeof window !== 'undefined' && typeof window.confirm === 'function'
        ? window.confirm(t('bot.confirmAction', { action }))
        : true
      if (!ok) return
    }
    setPending(action)
    setError(undefined)
    try {
      const res = await fetch(`/dshtrading/api/bot-gui/${encodeURIComponent(selectedBot)}/commands`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ clientRequestId: `gui-${Date.now()}-${action}`, action, params: params ?? {} }),
      })
      if (!res.ok) setError(t('bot.error.command', { status: res.status, message: await res.text() }))
      else await loadCards(selectedBot)
    } catch (err) {
      setError(t('bot.error.network', { message: err instanceof Error ? err.message : String(err) }))
    } finally {
      setPending(undefined)
    }
  }, [selectedBot, t, loadCards])

  const onCardAction = useCallback((action: CardAction, card: CockpitCard) => {
    void executeCommand(action.kind, { cardId: card.cardId, ...(action.params ?? {}) })
  }, [executeCommand])

  const runMode: RunMode = detectRunMode(cards)
  if (bots.length === 0) {
    return (
      <main className={cx(p.panel, styles.page)}>
        <div className={p.emptyState}>
          <h2 className={styles.sectionTitle}>{t('bot.unconfigured.title')}</h2>
          <p className={styles.note}>{t('bot.unconfigured.hint')}</p>
        </div>
      </main>
    )
  }

  return (
    <main className={cx(p.panel, styles.page)}>
      <header className={styles.header}>
        <div className={styles.headerTop}>
          <div className={p.row}>
            <h1 className={styles.title}>{t('bot.title')}</h1>
            <div className={styles.botSelector}>
              <label htmlFor="bot-select">{t('bot.selectBot')}:</label>
              <select
                id="bot-select"
                className={cx(p.select, styles.botSelect)}
                value={selectedBot}
                onChange={(e) => { setSelectedBot(e.target.value); writeStoredBot(e.target.value) }}
              >
                {bots.map((b) => <option key={b.name} value={b.name}>{b.name}</option>)}
              </select>
            </div>
          </div>
          <div className={p.row}>
            <span
              className={cx(p.badge, runMode === 'paper' ? p.badgeDown : runMode === 'unknown' ? styles.runModeUnknown : undefined)}
              data-run-mode={runMode}
              title={t('bot.runMode.' + runMode)}
            >
              {t('bot.runMode.label')}: {t('bot.runMode.' + runMode)}
            </span>
            <button type="button" className={cx(p.btn, p.btnSm)} disabled={loading || !selectedBot} onClick={() => void loadCards(selectedBot)}>
              {loading ? t('bot.refreshing') : t('bot.refresh')}
            </button>
          </div>
        </div>
        <p className={styles.meta}>{t('bot.stateDriven')} {freshnessText(fetchedAtMs, Date.now(), t)}</p>
      </header>

      <section className={cx(p.surfaceCard, styles.controlSection)} aria-label="control">
        <h2 className={styles.sectionTitle}>{t('bot.controlSection')}</h2>
        <p className={styles.note}>{t('bot.controlNote')}</p>
        <div className={styles.controlActions}>
          {CONTROL_ACTIONS.map((action) => (
            <button
              key={action}
              type="button"
              className={cx(p.btn, p.btnSm, action === 'kill' || action === 'flatten' ? p.btnDanger : styles.btnControl)}
              disabled={pending !== undefined || !selectedBot}
              onClick={() => void executeCommand(action)}
            >
              {pending === action ? t('bot.executing') : action}
            </button>
          ))}
        </div>
      </section>

      {error !== undefined && <div className={cx(p.banner, p.bannerError)} role="alert">{error}</div>}
      <UnknownCards cards={cards} t={t} />
      {CARD_SECTIONS.map((Section, i) => <Section key={i} cards={cards} onAction={onCardAction} disabled={pending !== undefined} t={t} />)}
    </main>
  )
}
