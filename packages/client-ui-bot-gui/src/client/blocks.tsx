/**
 * @dshtrading/client-ui-bot-gui 纯卡片展示块，复用共享 primitives.module.css 与 cx。
 */
import type React from 'react'
import { useMemo, useState } from 'react'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import p from '../../../dsh-i18n/src/ui/primitives.module.css'
import { CARD_TYPES, type Card, type CardAction, type CardField, type CardType } from './contract.ts'
import styles from './cockpit.module.css'

export const DECISION_PAGE_SIZE = 5
export type RunMode = 'paper' | 'dry-run' | 'unknown'

export interface CockpitCard extends Card {
  readonly operable?: boolean | undefined
  readonly problems?: readonly string[] | undefined
}

export type CardActionHandler = (action: CardAction, card: CockpitCard) => void

export interface BlockRenderProps {
  readonly onAction?: CardActionHandler | undefined
  readonly disabled?: boolean | undefined
  readonly t: (key: string, params?: Record<string, unknown>) => string
}

export function detectRunMode(cards: readonly CockpitCard[]): RunMode {
  let latest: { readonly freshness: number; readonly paper: boolean } | undefined
  for (const card of cards) {
    if (card.cardType !== 'trigger-trace') continue
    const ch = card.fields.find((f) => f.key === 'channel' || f.key === 'mode')
    if (!ch) continue
    const v = String(ch.value)
    const paper = v === 'demo' || v === 'paper'
    if (!paper && v !== 'dry-run' && v !== 'shadow') continue
    const freshness = card.freshnessMs ?? Number.MAX_SAFE_INTEGER
    if (latest === undefined || freshness <= latest.freshness) latest = { freshness, paper }
  }
  return latest === undefined ? 'unknown' : latest.paper ? 'paper' : 'dry-run'
}

export function fieldValueText(field: CardField, t: (key: string) => string): string {
  const raw = field.value
  if (field.kind === 'timestamp') return typeof raw === 'number' ? new Date(raw).toISOString() : String(raw)
  if (field.kind === 'duration') return typeof raw === 'number' ? `${raw}${field.unit ?? 'ms'}` : String(raw)
  if (field.kind === 'bool') return raw === true ? t('bot.boolean.true') : raw === false ? t('bot.boolean.false') : String(raw)
  if (field.kind === 'currency') return `${raw}${field.unit ?? ''}`
  if (field.kind === 'percent') return `${raw}${field.unit ?? '%'}`
  return String(raw)
}

export function freshnessText(fetchedAtMs: number | undefined, nowMs: number, t: (key: string, params?: Record<string, unknown>) => string): string {
  if (fetchedAtMs === undefined) return t('bot.noData')
  const sec = Math.max(0, Math.round((nowMs - fetchedAtMs) / 1000))
  if (sec < 5) return t('bot.dataFresh', { sec })
  if (sec < 60) return t('bot.dataRecent', { sec })
  return t('bot.dataStale', { min: Math.round(sec / 60) })
}

export function CardView({ card, onAction, disabled = false, t }: { readonly card: CockpitCard } & BlockRenderProps): React.JSX.Element {
  const operable = card.operable !== false
  return (
    <li
      className={cx(p.surfaceCard, !operable && styles.cardInoperable)}
      data-card-id={card.cardId}
      data-card-type={card.cardType}
      data-operable={operable ? 'true' : 'false'}
    >
      <strong>{card.cardType}</strong>
      <span className={styles.meta}> · rev {card.revision}</span>
      <p className={styles.cardBody}>{card.fallbackText}</p>
      {card.fields.length > 0 && (
        <ul className={styles.fields}>
          {card.fields.map((field) => (
            <li key={field.key} className={styles.fieldRow} data-field-kind={field.kind}>
              <span className={styles.fieldLabel}>{field.label}</span>
              <span className={styles.fieldValue}>{fieldValueText(field, t)}</span>
            </li>
          ))}
        </ul>
      )}
      <div className={styles.actions} role="group" aria-label="card actions">
        {card.actions.length === 0 ? (
          <span className={styles.note}>{t('bot.noActions')}</span>
        ) : (
          <>
            <span className={styles.fieldLabel}>{t('bot.quickAction')}</span>
            {card.actions.map((action) => (
              <button key={action.kind} type="button" className={cx(p.btn, p.btnSm)} disabled={disabled || !operable} onClick={() => onAction?.(action, card)}>
                {action.label}
              </button>
            ))}
          </>
        )}
      </div>
      {!operable && <p className={styles.warning} role="status">{t('bot.upgradePrompt')}</p>}
    </li>
  )
}

function CardSection({
  cards, types, ariaLabel, titleKey, emptyKey, onAction, disabled, t,
}: {
  readonly cards: readonly CockpitCard[]
  readonly types: readonly CardType[]
  readonly ariaLabel: string
  readonly titleKey: string
  readonly emptyKey: string
} & BlockRenderProps): React.JSX.Element {
  const rows = cards.filter((c) => types.includes(c.cardType))
  return (
    <section className={styles.section} aria-label={ariaLabel}>
      <h2 className={styles.sectionTitle}>{t(titleKey)}</h2>
      {rows.length === 0
        ? <p className={styles.note}>{t(emptyKey)}</p>
        : <ul className={styles.list}>{rows.map((card) => <CardView key={card.cardId} card={card} onAction={onAction} disabled={disabled} t={t} />)}</ul>}
    </section>
  )
}

type SectionProps = { readonly cards: readonly CockpitCard[] } & BlockRenderProps

export const DeskHome = (props: SectionProps): React.JSX.Element =>
  <CardSection {...props} types={['desk-summary', 'risk-state', 'freshness']} ariaLabel="desk-home" titleKey="bot.deskHome" emptyKey="bot.deskEmpty" />

export const PositionsAndOrders = (props: SectionProps): React.JSX.Element =>
  <CardSection {...props} types={['position', 'order']} ariaLabel="positions-and-orders" titleKey="bot.positions" emptyKey="bot.positionsEmpty" />

export const EscalationInbox = (props: SectionProps): React.JSX.Element =>
  <CardSection {...props} types={['escalation']} ariaLabel="escalation-inbox" titleKey="bot.escalation" emptyKey="bot.escalationEmpty" />

export const MandateAndLedger = (props: SectionProps): React.JSX.Element =>
  <CardSection {...props} types={['mandate-status', 'journal-gap']} ariaLabel="mandate-and-ledger" titleKey="bot.mandate" emptyKey="bot.mandateEmpty" />

export const SystemNotices = (props: SectionProps): React.JSX.Element =>
  <CardSection {...props} types={['system-notice', 'control-panel']} ariaLabel="system-notices" titleKey="bot.notices" emptyKey="bot.noticesEmpty" />

export function DecisionFeed({ cards, onAction, disabled, t }: SectionProps): React.JSX.Element {
  const feed = useMemo(
    () => cards.filter((c) => c.cardType === 'decision' || c.cardType === 'trigger-trace').reverse(),
    [cards],
  )
  const totalPages = Math.max(1, Math.ceil(feed.length / DECISION_PAGE_SIZE))
  const [requestedPage, setPage] = useState(1)
  const current = Math.min(requestedPage, totalPages)
  const visible = feed.slice((current - 1) * DECISION_PAGE_SIZE, current * DECISION_PAGE_SIZE)
  return (
    <section className={styles.section} aria-label="decision-feed">
      <h2 className={styles.sectionTitle}>{t('bot.decisionFeed')}</h2>
      {feed.length === 0 ? (
        <p className={styles.note}>{t('bot.decisionEmpty')}</p>
      ) : (
        <>
          <ul className={styles.list}>{visible.map((card) => <CardView key={card.cardId} card={card} onAction={onAction} disabled={disabled} t={t} />)}</ul>
          {totalPages > 1 && (
            <nav className={styles.pager} aria-label="decision-feed-pager">
              <button type="button" className={cx(p.btn, p.btnSm)} disabled={current <= 1} onClick={() => setPage(Math.max(1, current - 1))}>{t('bot.page.prev')}</button>
              <span className={styles.meta}>{t('bot.page.status', { page: current, total: totalPages })}</span>
              <button type="button" className={cx(p.btn, p.btnSm)} disabled={current >= totalPages} onClick={() => setPage(Math.min(totalPages, current + 1))}>{t('bot.page.next')}</button>
            </nav>
          )}
        </>
      )}
    </section>
  )
}

export function UnknownCards({ cards, t }: { readonly cards: readonly CockpitCard[]; readonly t: (key: string) => string }): React.JSX.Element | null {
  const known = new Set<string>(CARD_TYPES)
  const unknown = cards.filter((c) => !known.has(c.cardType))
  if (unknown.length === 0) return null
  return (
    <section className={styles.section} aria-label="unknown-cards">
      <h2 className={styles.sectionTitle}>{t('bot.unknownCards')}</h2>
      <p className={styles.note}>{t('bot.unknownCardsNote')}</p>
      <ul className={styles.list}>
        {unknown.map((c) => (
          <li key={c.cardId} className={cx(p.surfaceCard, styles.cardInoperable)} data-card-id={c.cardId} data-card-type={c.cardType} data-operable="false">
            <strong>{c.cardType}</strong>
            <span className={styles.meta}> · rev {c.revision}</span>
            <p className={styles.cardBody}>{c.fallbackText}</p>
          </li>
        ))}
      </ul>
    </section>
  )
}
