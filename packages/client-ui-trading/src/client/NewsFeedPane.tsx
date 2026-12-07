/**
 * Symbol news & official announcements feed pane.
 */
import { useEffect, useState } from 'react'
import type { MarketLocaleKey } from './contract.ts'
import { isAnnouncementSource } from './news-source.ts'
import { cx } from './ui-kit.tsx'
import css from './news-feed-pane.module.css'

export interface ClientNewsItem {
  source: string
  title: string
  url: string
  publishedAt: string
  hot?: string
}

export interface NewsFeedPaneProps {
  items: readonly ClientNewsItem[] | null
  unavailable?: readonly string[] | undefined
  fullHeight?: boolean | undefined
  filterType?: 'exchange' | 'media' | 'all' | undefined
  t: (key: MarketLocaleKey, params?: Record<string, unknown>) => string
}

function openExternal(url: string): void {
  if (/^https?:\/\//i.test(url)) window.open(url, '_blank', 'noopener')
}

function relativeTime(isoString: string, t: NewsFeedPaneProps['t']): string {
  const time = new Date(isoString).getTime()
  if (Number.isNaN(time)) return ''
  const mins = Math.floor((Date.now() - time) / 60000)
  if (mins < 1) return t('news.time.justNow')
  if (mins < 60) return t('news.time.minutesAgo', { n: String(mins) })
  const hrs = Math.floor(mins / 60)
  if (hrs < 24) return t('news.time.hoursAgo', { n: String(hrs) })
  const days = Math.floor(hrs / 24)
  if (days < 30) return t('news.time.daysAgo', { n: String(days) })
  const mos = Math.floor(days / 30)
  return mos < 12 ? t('news.time.monthsAgo', { n: String(mos) }) : t('news.time.yearsAgo', { n: String(Math.floor(mos / 12)) })
}

const getSourceType = (source: string): string => (isAnnouncementSource(source) ? 'exchange' : source.toLowerCase().includes('rss') ? 'rss' : 'media')

const SOURCE_LABEL_KEY: Record<string, MarketLocaleKey> = {
  'eastmoney-announcement': 'news.source.eastmoneyAnnouncement',
  'eastmoney-fund-announcement': 'news.source.eastmoneyFundAnnouncement',
  eastmoney: 'news.source.eastmoney',
  'eastmoney-symbol-news': 'news.source.eastmoneySymbolNews',
  'hkex-announcement': 'news.source.hkexAnnouncement',
  'cninfo-announcement': 'news.source.cninfoAnnouncement',
  'sec-edgar': 'news.source.secEdgar',
  binance: 'news.source.binance',
  okx: 'news.source.okx',
  coindesk: 'news.source.coindesk',
  theblock: 'news.source.theblock',
  cointelegraph: 'news.source.cointelegraph',
  decrypt: 'news.source.decrypt',
  jin10: 'news.source.jin10',
}

function formatSourceLabel(source: string, t: NewsFeedPaneProps['t']): string {
  const key = SOURCE_LABEL_KEY[source]
  if (key !== undefined) return t(key)
  const lower = source.toLowerCase()
  if (lower.includes('yahoo')) return t('news.source.yahoo')
  if (lower.includes('google')) return t('news.source.google')
  return source
}

export function NewsFeedPane({ items, unavailable, fullHeight = false, filterType = 'all', t }: NewsFeedPaneProps): React.JSX.Element {
  const [, setNow] = useState(Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000)
    return () => clearInterval(timer)
  }, [])

  const filtered = items === null ? null
    : filterType === 'exchange' ? items.filter(it => getSourceType(it.source) === 'exchange')
      : filterType === 'media' ? items.filter(it => getSourceType(it.source) !== 'exchange') : items
  const rootClass = cx(css.pane, fullHeight && css.fullHeight)

  if (filtered === null || filtered.length === 0) {
    const key: MarketLocaleKey = filtered === null
      ? (filterType === 'exchange' ? 'news.empty.exchangeNotReady' : 'news.empty.mediaNotActive')
      : (filterType === 'exchange' ? 'news.empty.noAnnouncements' : 'news.empty.noNews')
    return <div className={rootClass} data-dshtrading-news-feed=""><div className={css.empty}>{t(key)}</div></div>
  }

  return (
    <div className={rootClass} data-dshtrading-news-feed="">
      <ul className={css.list}>
        {filtered.map((item, idx) => (
          <li key={`${item.url}-${idx}`} className={css.item} onClick={() => openExternal(item.url)}>
            <span className={css.source} data-type={getSourceType(item.source)}>{formatSourceLabel(item.source, t)}</span>
            {item.hot ? <span className={css.hotBadge} data-hot={item.hot}>{item.hot}</span> : null}
            <span className={css.title} title={item.title}>{item.title}</span>
            <span className={css.time}>{relativeTime(item.publishedAt, t)}</span>
          </li>
        ))}
      </ul>
      {unavailable && unavailable.length > 0 && (
        <div className={css.degraded}>{t('news.degraded', { sources: unavailable.join(', ') })}</div>
      )}
    </div>
  )
}
