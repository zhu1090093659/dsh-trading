/**
 * 富途式市场/自选面板（内容组件，由 MarketDock 停靠在左缘）：
 * 顶部自选分组下拉（全部/自定义分组/创建分组/自选管理，issue #82）+ 折叠按钮 +
 * 胶囊市场页签 + 表头 + 三段式自选标的列表 + 底部动作栏（软件更新 + 设置）。
 * 点击行 = 选中标的并切到行情模式（QuotePane 消费）；行内嵌迷你面积走势 +
 * 最新价 + 涨跌幅（红涨绿跌）。行情批量轮询、页面隐藏时暂停。
 * 分组视图（issue #82）：标题下拉选分组后列表按归属过滤（跨市场）；添加标的
 * 直落入组；行 ✕ 仅移出分组；行 hover 分组按钮可勾选切换多归属。
 */
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { InjectFace, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots'
import { fetchKlines, fetchMarkets, fetchSymbols, fetchTickers, subscribeTradingEvents, type UpdateBadgeState } from './api.ts'
import { searchAllMarkets, searchSymbols, setDynamicCatalog, updateDynamicCatalog } from './symbol-catalog.ts'
import type { MarketLocaleKey } from './contract.ts'
import type { Observable, SelectionState, WatchlistGroupOpResult, WatchlistGroupsState, WatchlistSortMode, WatchlistSortPrefs, WatchlistSortZone, Watchlists } from './store.ts'
import { rowsFor } from './store.ts'
import { orderWatchlistRows } from './watchlist-order.ts'
import { changePercent, directionColor, fmtPercent, fmtPrice } from './format.ts'
import { TICKERS_CHUNK } from './holdings-store.ts'
import { intradayCandidates, intradayRequest, selectIntradaySeries } from './intraday-series.ts'
import { publishMarketProviders } from './market-providers.ts'
import { colorModeStore } from './color-mode.ts'
import { entryForm, entryMeta, formBadgeKey, resolveAssetClass, type InstrumentMeta } from './instrument-meta.ts'
import { MARKET_TAB_KEY, normalizeSymbolInput } from './market-vocab.ts'
import { Sparkline } from './Sparkline.tsx'
import { IconChevronDown, IconFolder, IconFoldPanel, IconPin, IconSettings, IconUpdate } from './icons.tsx'
import { GroupMenu, GroupMembershipPopover, type GroupCreateOutcome, type GroupPopoverAnchor } from './WatchlistGroups.tsx'
import { WatchlistManager } from './WatchlistManager.tsx'
import type { InstrumentForm } from '@dshtrading/api'
import type { Instrument, MarketId, MarketInfo, ReferenceSeries, Ticker } from './types.ts'
import { usePoll } from './usePoll.ts'
import { isResidentPollMarket } from './quote-budget.ts'
import css from './market-sidebar.module.css'

export type MarketTab = MarketId | 'watch'

/** Registration-side business face. */
export interface MarketSidebarInjected {
  hooks: {
    selection: Observable<SelectionState>
    watchlists: Observable<Watchlists>
    /** 自定义分组（issue #82）：注册表镜像 + activeGroupId UI 态。 */
    groups: Observable<WatchlistGroupsState>
    /** 排序偏好（列表区/置顶区各一份三态；纯本地 UI 态，不进 host）。 */
    sortPrefs: Observable<WatchlistSortPrefs>
  }
  /** 写路径：加入某市场自选（instrument.groups 直落归属）。 */
  addInstrument(market: MarketId, instrument: Instrument): void
  /** 写路径：移除。 */
  removeInstrument(market: MarketId, symbol: string): void
  /** 写路径：选中标的（中栏 QuotePane 消费）。 */
  selectInstrument(instrument: Instrument): void
  /** 打开官方设置弹层（3.0 起入口在本面板底部；MarketDock 注入转发）。 */
  openSettings(): void
  /** 分组写路径（issue #82，host-first 由 wireHostWatchlistSync 接管）。 */
  createGroup(name: string): Promise<WatchlistGroupOpResult>
  renameGroup(id: string, name: string): Promise<WatchlistGroupOpResult>
  deleteGroup(id: string): Promise<boolean>
  assignGroupMember(id: string, market: string, symbol: string, member: boolean, name?: string): Promise<boolean>
  /** 切活动分组过滤（null = 全部；本地 UI 态，localStorage 持久化）。 */
  setActiveGroup(id: string | null): void
  /** 置顶/取消置顶（键 = `market:symbol`；host-first 由 wireHostWatchlistSync 接管）。 */
  setPinned(key: string, pinned: boolean): Promise<boolean>
  /** 该区三态排序循环（rows = 列表区，pinned = 置顶区），返回切换后的模式。 */
  cycleSort(zone: WatchlistSortZone): WatchlistSortMode
}

export type MarketSidebarProps =
  PropsLocale<'dshtrading.market'>
  & InjectFace<MarketSidebarInjected>
  & {
    onFold?: () => void
    updateAvailable?: boolean
    updateBadge?: UpdateBadgeState
    onOpenUpdater?: () => void
    onRestartToUpdate?: (() => void) | undefined
  }

/** 日 K 降级序列的复用窗口：分钟内不重复打必失败的分钟线，TTL 过后重试。 */
const SERIES_TTL_MS = 10 * 60 * 1000
const PRICE_POLL_MS = 8000
/** 日内走势序列轮询节拍：分钟 bar 粒度下 60s 足够「活」，又对公共端温和。 */
const SERIES_POLL_MS = 60 * 1000
const DAILY_FALLBACK_LIMIT = 32

/** 标的行键（market:symbol）。 */
export function rowKey(market: string, symbol: string): string {
  return `${market}:${symbol}`
}

/**
 * 回收 record 中不在 live 键集里的条目（长生命周期宿主的无界 Map 收敛为
 * O(当前自选数)）。无条目被删时返回原引用，避免 setState 触发多余重渲染。
 */
export function pruneRecord<T>(current: Record<string, T>, live: ReadonlySet<string>): Record<string, T> {
  let changed = false
  const next: Record<string, T> = {}
  for (const [key, value] of Object.entries(current)) {
    if (live.has(key)) next[key] = value
    else changed = true
  }
  return changed ? next : current
}

/** 无序列行共用的空数组（模块常量保证引用稳定，Sparkline 的 memo 才有意义）。 */
const EMPTY_CLOSES: readonly number[] = []

/** 面板展示的价格字段是否等价（timestamp 等非展示字段不参与，避免静止行情空转）。 */
export function displayTickerEqual(prev: Ticker | undefined, next: Ticker): boolean {
  return prev !== undefined
    && prev.symbol === next.symbol
    && prev.name === next.name
    && prev.price === next.price
    && prev.prevClose === next.prevClose
    && prev.changePercent === next.changePercent
}

/** 三态排序的提示/读屏文案键（表头排序按钮的 aria-label 与 title 同源）。 */
const SORT_LABEL_KEY: Record<WatchlistSortMode, MarketLocaleKey> = {
  default: 'sort.default',
  'pct-desc': 'sort.pctDesc',
  'pct-asc': 'sort.pctAsc',
}

/**
 * 行涨跌幅（未知 → undefined）：渲染与排序共用这一条判据。昨收优先用快照官方
 * 锚点，日 K 推算仅作快照缺 prevClose 时的兜底（日 K 序列可能缺最新收盘 bar，
 * 倒数第二根会错位一个交易日）。
 */
function pctOfRow(row: Instrument, prices: Record<string, Ticker>, series: Record<string, ReferenceSeries>): number | undefined {
  const key = rowKey(row.market, row.symbol)
  const ticker = prices[key]
  const ref = series[key]
  return changePercent(ticker?.price, ticker?.prevClose ?? ref?.prevClose)
}

/** 行内归属弹层的打开态：哪一行 + 打开那一刻快照的分组按钮视口矩形（锚点与行键同存一份，不会错位）。 */
interface RowGroupMenu {
  key: string
  anchor: GroupPopoverAnchor
}

export function MarketSidebar({
  t, useSelection, useWatchlists, useGroups, useSortPrefs, addInstrument, removeInstrument, selectInstrument, onFold, openSettings,
  createGroup, renameGroup, deleteGroup, assignGroupMember, setActiveGroup, cycleSort, setPinned,
  updateAvailable, updateBadge, onOpenUpdater, onRestartToUpdate,
}: MarketSidebarProps) {
  const effectiveBadge: UpdateBadgeState = updateBadge
    ?? (updateAvailable === true ? { status: 'available', available: true } : { status: 'idle', available: false })
  const selection = useSelection(value => value.instrument)
  const watchlists = useWatchlists(value => value)
  const groupState = useGroups(value => value)
  const sortPrefs = useSortPrefs(value => value)
  const [tab, setTab] = useState<MarketTab>('watch')
  const [markets, setMarkets] = useState<MarketInfo[] | null>(null)
  const [loadError, setLoadError] = useState(false)
  const [prices, setPrices] = useState<Record<string, Ticker>>({})
  const [series, setSeries] = useState<Record<string, ReferenceSeries>>({})
  const [draft, setDraft] = useState('')
  const [addMarket, setAddMarket] = useState<MarketId>('crypto')
  /** 形态过滤（2026-10-08 加密永续 P5）：仅 crypto 目标市场生效，缺省「全部」= 不过滤。 */
  const [formFilter, setFormFilter] = useState<'all' | InstrumentForm>('all')
  const [catalogVersion, setCatalogVersion] = useState(0)
  const [groupMenuOpen, setGroupMenuOpen] = useState(false)
  const [managerOpen, setManagerOpen] = useState(false)
  const [rowGroupMenu, setRowGroupMenu] = useState<RowGroupMenu | null>(null)
  const colorMode = useSyncExternalStore(colorModeStore.subscribe, colorModeStore.getSnapshot)
  /** 已回灌动态字典的名称（market:symbol → name）：名称未变就不再重建整表。 */
  const syncedNames = useRef(new Map<string, string>())
  /** 当前选中行：选中态变化时把它滚入视野（点击以外的选中来源不会自动可见）。 */
  const selectedRowRef = useRef<HTMLButtonElement | null>(null)
  /**
   * 本次由键盘激活的置顶开关（键 = market:symbol + 它要切到的目标态）：置顶/取消置顶
   * 会让该行在置顶区与列表区之间搬动，React 按位置重建 DOM，被聚焦的开关随之销毁、
   * 焦点掉回 body。鼠标点击不记（不抢鼠标用户的焦点）。
   */
  const keyboardPinRef = useRef<{ key: string; pinned: boolean } | null>(null)

  const activeGroupId = groupState.activeGroupId
  const activeGroup = activeGroupId !== null ? groupState.groups.find(group => group.id === activeGroupId) ?? null : null

  const reloadMarkets = useRef((): void => {})
  reloadMarkets.current = () => {
    fetchMarkets()
      .then((infos) => { setMarkets(infos); setLoadError(false); publishMarketProviders(infos) })
      .catch(() => { setLoadError(true) })
  }
  useEffect(() => { reloadMarkets.current() }, [])

  // 路由失效信号（router 在 volatile 提交真换了 provider 时 emit 'routing'）：
  // 另一标签页/会话改了数据源也要让本页的页签与激活源跟上，故重拉 /markets。
  // EventSource 不可用或桥 503 时订阅退化为无信号，页面维持改动前的首拉 + 手动刷新。
  useEffect(() => subscribeTradingEvents({ routing: () => { reloadMarkets.current() } }), [])

  // 动态标的全集预取（Issue #15）：切页签或挂载时触发，成功后注入 catalog 并刷新联想
  useEffect(() => {
    const targetMarkets: MarketId[] = tab === 'watch' ? ['crypto', 'us', 'cn', 'hk', 'futures', 'global'] : [tab]
    let cancelled = false
    for (const m of targetMarkets) {
      fetchSymbols(m)
        .then((symbols) => {
          if (cancelled || symbols.length === 0) return
          setDynamicCatalog(m, symbols)
          setCatalogVersion((v) => v + 1)
        })
        .catch(() => { /* 桥不可用/无全集静默回退纯静态 */ })
    }
    return () => { cancelled = true }
  }, [tab])

  const availableMarkets = markets ?? []
  // 全量行（市场页签与分组视图共用基数；分组计数也基于它）。
  const allRows = useMemo(() => {
    const all: Instrument[] = []
    for (const info of availableMarkets) all.push(...rowsFor(watchlists, info.id))
    return all
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [markets, watchlists])

  const rows = useMemo(() => {
    // 分组视图：跨市场按归属过滤（issue #82）。
    if (activeGroupId !== null) return allRows.filter(row => row.groups?.includes(activeGroupId))
    if (tab === 'watch') return allRows
    return rowsFor(watchlists, tab)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allRows, tab, activeGroupId, watchlists])

  // 置顶分区 + 列表区（2026-11-05）：分区、两区各自的排序、未知涨跌幅排末尾全部由
  // watchlist-order.ts 判定，本组件只消费结果——市场页签与分组视图共用同一条路径。
  const { pinned: pinnedRows, rest: restRows } = useMemo(
    () => orderWatchlistRows({
      rows,
      pinned: groupState.pinned,
      sort: sortPrefs,
      pctOf: row => pctOfRow(row, prices, series),
      keyOf: row => rowKey(row.market, row.symbol),
    }),
    [rows, groupState.pinned, sortPrefs, prices, series],
  )

  // 有界化：prices/series 只保有「当前自选全集」的键，移出自选的标的即时回收。
  // 用 allRows 而非 rows——页签/分组只是视图过滤，丢弃其它市场的行情会让切回
  // 页签时重拉（series 每个键带着分钟线数组，是这两个 Map 里较大的一个）。
  useEffect(() => {
    const live = new Set(allRows.map(row => rowKey(row.market, row.symbol)))
    setPrices(current => pruneRecord(current, live))
    setSeries(current => pruneRecord(current, live))
    for (const key of syncedNames.current.keys()) {
      if (!live.has(key)) syncedNames.current.delete(key)
    }
  }, [allRows])

  // 选中来源可能是搜索添加/宿主同步（目标行不在可视区）——把选中行滚入视野。
  useEffect(() => {
    selectedRowRef.current?.scrollIntoView?.({ block: 'nearest' })
  }, [selection?.market, selection?.symbol])

  // 键盘置顶后把焦点还给同一行的开关：行搬区重建，旧按钮已销毁。只在目标态真的落地
  // 时恢复——写入失败的激活既不重建行，也不该把焦点从用户手上抢走。
  useEffect(() => {
    const activated = keyboardPinRef.current
    if (activated === null) return
    keyboardPinRef.current = null
    if (groupState.pinned.includes(activated.key) !== activated.pinned) return
    // 焦点真的掉回 body（= 行确实被重建过）才恢复：写入往返期间用户可能已经移走焦点。
    if (document.activeElement !== document.body) return
    // 先按 data-row-key 精确匹配行、再取开关：键里可能有引号/反斜杠，不拼进选择器。
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-row-key]'))
      .find(element => element.dataset.rowKey === activated.key)
    row?.querySelector<HTMLElement>('[data-pin-toggle]')?.focus()
  }, [groupState.pinned])

  const groupCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const row of allRows) {
      for (const id of row.groups ?? []) counts.set(id, (counts.get(id) ?? 0) + 1)
    }
    return counts
  }, [allRows])

  const rowsKey = rows.map(row => rowKey(row.market, row.symbol)).join('|')

  // 轮询预算（见 quote-budget.ts）：无常驻预算的市场（global/金十）只在 rowsKey
  // 变化时按需取一次，常驻轮询只覆盖允许常驻的市场——`*OnDemandKeyRef` 记住本
  // 轮 rowsKey 是否已按需取过，避免每拍都重拉。
  const residentRows = useMemo(() => rows.filter(row => isResidentPollMarket(row.market)), [rows])
  const seriesOnDemandKeyRef = useRef('')
  const pricesOnDemandKeyRef = useRef('')

  // 添加表单的目标市场：自选页签由市场切换按钮决定，市场页签即本市场。
  const addTarget: MarketId | null = tab === 'watch' ? addMarket : tab
  // 形态过滤只在 crypto 目标市场生效（其它市场没有永续，过滤只会得到空结果）。
  const activeForm: InstrumentForm | undefined = addTarget === 'crypto' && formFilter !== 'all' ? formFilter : undefined

  // 联想候选：自选页签跨市场全局搜索（候选自带市场）；市场页签只搜本市场字典（显式注入当前市场）。
  // 形态过滤按 crypto 生效（2026-10-08 P5）：catalog 的 searchSymbols/searchAllMarkets 同参。
  const suggestions = useMemo(
    () => (tab === 'watch'
      ? searchAllMarkets(draft, 8, activeForm)
      : searchSymbols(tab, draft, 8, activeForm).map(entry => ({ ...entry, market: tab }))),
    [tab, draft, catalogVersion, activeForm],
  )

  // 真实在线联想：当用户输入关键词时，防抖向上游真实检索标的
  // 只有上游确认真实存在的股票才会被注入动态字典，彻底杜绝本地盲目推造虚假代码
  useEffect(() => {
    const raw = draft.trim()
    if (raw.length < 1) return

    let cancelled = false
    const timer = setTimeout(() => {
      const targetMarkets: MarketId[] = tab === 'watch' ? ['cn', 'hk', 'us', 'crypto', 'futures', 'global'] : [tab]
      for (const m of targetMarkets) {
        fetchSymbols(m, raw)
          .then((items) => {
            if (cancelled || items.length === 0) return
            const valid = items.filter(it =>
              it.symbol && it.name && !/\(A股\)|\(港股\)/.test(it.name) // i18n-allow: 数据源占位名匹配谓词，非 UI 文案
              && (activeForm === undefined || entryForm(it) === activeForm))
            if (valid.length > 0) {
              // 形态/资产类别随行注入动态字典（TradFi 归属只信交易所元数据，不按符号猜）。
              updateDynamicCatalog(m, valid)
              setCatalogVersion(v => v + 1)
            }
          })
          .catch(() => {})
      }
    }, 200)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [draft, tab, activeForm])

  // 参考序列（迷你走势 + 昨收兜底）：日内分钟线 60s 轮询；分钟线不可用（如腾讯
  // 公开端港股）降级日 K，TTL 内复用后再重试分钟线。prevClose 仅为快照缺官方锚点
  // 时的兜底（日 K 序列可能缺最新收盘 bar，倒数第二根会错位一个交易日，故永远让位于
  // ticker.prevClose）：ticker 已带官方锚点就不再补拉，首拍报价拍未落地时也先不补。
  usePoll(async () => {
    const onDemand = seriesOnDemandKeyRef.current !== rowsKey
    seriesOnDemandKeyRef.current = rowsKey
    const targets = onDemand ? rows : residentRows
    if (targets.length === 0) return
    const now = Date.now()
    await Promise.all(targets.map(async (row) => {
      const key = rowKey(row.market, row.symbol)
      const cached = series[key]
      if (cached?.mode === 'daily' && now - cached.fetchedAt < SERIES_TTL_MS) return
      // 粒度自适应：已学过用学过的一档；否则按候选顺序试（腾讯 A 股无 1m 只有 5m）。
      const candidates = cached?.mode === 'intraday' && cached.interval !== undefined
        ? [cached.interval]
        : intradayCandidates(row.market)
      let storedIntraday = false
      for (const interval of candidates) {
        try {
          const req = intradayRequest(row.market, interval)
          const klines = await fetchKlines(row.market, row.symbol, req.interval, req.limit)
          const picked = selectIntradaySeries(row.market, klines)
          if (picked.closes.length === 0) throw new Error('empty intraday series')
          setSeries((current) => ({
            ...current,
            [key]: {
              closes: picked.closes,
              ...(picked.xFractions !== undefined ? { xFractions: picked.xFractions } : {}),
              prevClose: current[key]?.prevClose,
              fetchedAt: Date.now(),
              mode: 'intraday',
              interval,
            },
          }))
          storedIntraday = true
          break
        } catch { /* 试下一档粒度 */ }
      }
      if (!storedIntraday) {
        try {
          const daily = await fetchKlines(row.market, row.symbol, '1d', DAILY_FALLBACK_LIMIT)
          if (daily.length === 0) return
          setSeries((current) => ({
            ...current,
            [key]: {
              closes: daily.map(candle => candle.close),
              prevClose: daily.length >= 2 ? daily[daily.length - 2]?.close : current[key]?.prevClose,
              fetchedAt: Date.now(),
              mode: 'daily',
            },
          }))
        } catch { /* 序列失败不影响报价行 */ }
      }
      // prevClose 兜底补拉：只在「ticker 快照确实没有官方昨收」且「本序列也还没有」时补一次。
      // 报价拍尚未落地（首拍 prices 必为空）就先不抢发这次日 K——渲染侧本来就
      // ticker.prevClose 优先，等下一拍按 ticker 实际缺省与否再决定，首拍因此少 N 次必废请求。
      const ticker = prices[key]
      if (ticker === undefined || ticker.prevClose !== undefined) return
      if (series[key]?.prevClose !== undefined) return
      try {
        const pair = await fetchKlines(row.market, row.symbol, '1d', 2)
        const prevClose = pair.length >= 2 ? pair[pair.length - 2]?.close : undefined
        if (prevClose !== undefined) {
          setSeries((current) => current[key] === undefined ? current : ({
            ...current,
            [key]: { ...(current[key] as ReferenceSeries), prevClose },
          }))
        }
      } catch { /* 下轮再试 */ }
    }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, SERIES_POLL_MS, [rowsKey])

  // 最新价批量轮询：按市场分组、每市场按 TICKERS_CHUNK 分块，每拍每块一次请求，
  // 并自动回填标的真实中文名称。块之间互相独立：一块失败不影响其它块落地。
  // 静止行情（休市/无成交）下不 setState、不重建动态字典：整表保持不重渲染。
  usePoll(async () => {
    const onDemand = pricesOnDemandKeyRef.current !== rowsKey
    pricesOnDemandKeyRef.current = rowsKey
    const targets = onDemand ? rows : residentRows
    if (targets.length === 0) return
    const byMarket = new Map<MarketId, string[]>()
    const rowByKey = new Map<string, Instrument>()
    for (const row of targets) {
      rowByKey.set(rowKey(row.market, row.symbol), row)
      const list = byMarket.get(row.market) ?? []
      list.push(row.symbol)
      byMarket.set(row.market, list)
    }
    const next: Record<string, Ticker> = {}
    const dynamicUpdates: Map<MarketId, Array<{ symbol: string; name: string }>> = new Map()

    // 按块展开成扁平的并行批次（市场数 × 块数），每块各自 try/catch：块级失败隔离，
    // 语义仍是「失败静默、下轮再试」。
    const batches: Array<{ market: MarketId; symbols: string[] }> = []
    for (const [market, symbols] of byMarket.entries()) {
      for (let offset = 0; offset < symbols.length; offset += TICKERS_CHUNK) {
        batches.push({ market, symbols: symbols.slice(offset, offset + TICKERS_CHUNK) })
      }
    }

    await Promise.all(batches.map(async ({ market, symbols }) => {
      try {
        const outcome = await fetchTickers(market, symbols)
        for (const [symbol, result] of Object.entries(outcome)) {
          if (!result.ok) continue
          const key = rowKey(market, symbol)
          next[key] = result.ticker
          const name = result.ticker.name
          if (!name || name === symbol || /\(A股\)|\(港股\)/.test(name)) continue // i18n-allow: 数据源占位名匹配谓词（"xx (A股)"），非 UI 文案
          // 名称没变就不再回灌动态字典：否则每拍都重建整表并触发一次重渲染。
          if (syncedNames.current.get(key) === name) continue
          syncedNames.current.set(key, name)
          const list = dynamicUpdates.get(market) ?? []
          list.push({ symbol, name })
          dynamicUpdates.set(market, list)

          // 若自选列表中此标的名字为空或为占位符，自动更新自选名称
          const existingRow = rowByKey.get(key)
          if (existingRow && (!existingRow.name || existingRow.name === symbol || /\(A股\)|\(港股\)/.test(existingRow.name))) { // i18n-allow: 数据源占位名匹配谓词（"xx (A股)"），非 UI 文案
            addInstrument(market, { market, symbol, name })
          }
        }
      } catch { /* 桥暂不可用，下轮再试 */ }
    }))

    if (Object.keys(next).length > 0) {
      setPrices(current => {
        let changed = false
        const merged = { ...current }
        for (const [key, ticker] of Object.entries(next)) {
          if (displayTickerEqual(current[key], ticker)) continue
          merged[key] = ticker
          changed = true
        }
        return changed ? merged : current
      })
    }

    if (dynamicUpdates.size > 0) {
      for (const [m, entries] of dynamicUpdates.entries()) {
        updateDynamicCatalog(m, entries)
      }
      setCatalogVersion((v) => v + 1)
    }
  }, PRICE_POLL_MS, [rowsKey])

  const tabs: { id: MarketTab; label: string }[] = [
    { id: 'watch', label: t('tab.watch') },
    ...availableMarkets.map(info => ({ id: info.id as MarketTab, label: t(MARKET_TAB_KEY[info.id]) })),
  ]

  const selectTab = (next: MarketTab): void => {
    setTab(next)
    setDraft('')
    // 分组视图与市场页签互斥：点页签即回到市场视图（清活动分组）。
    if (activeGroupId !== null) setActiveGroup(null)
  }

  const createGroupFromMenu = async (name: string): Promise<GroupCreateOutcome> => {
    const result = await createGroup(name)
    if (result.ok) {
      setActiveGroup(result.group.id)
      setTab('watch')
      return 'created'
    }
    return result.reason === 'duplicate' ? 'duplicate' : 'failed'
  }

  /** 表头三态排序开关（列表区与置顶区同款，仅 data-sort-zone 与该区当前模式不同）。 */
  const renderSortButton = (zone: WatchlistSortZone, mode: WatchlistSortMode) => (
    <button
      type="button"
      className={css.sortBtn}
      data-sort-zone={zone}
      data-sort-mode={mode}
      aria-label={t(SORT_LABEL_KEY[mode])}
      title={t(SORT_LABEL_KEY[mode])}
      onClick={() => { cycleSort(zone) }}
    >
      <span className={css.sortBtnLabel}>{t('header.priceChange')}</span>
      {mode !== 'default' && <IconChevronDown size={10} />}
    </button>
  )

  /** 一行自选（置顶区与列表区同款渲染；置顶行多一个 data-pinned 标记）。 */
  const renderRow = (row: Instrument, isPinned: boolean) => {
    const key = rowKey(row.market, row.symbol)
    const ticker = prices[key]
    const ref = series[key]
    const price = ticker?.price
    const pct = pctOfRow(row, prices, series)
    const up = (pct ?? 0) >= 0
    const selected = selection !== null && selection.market === row.market && selection.symbol === row.symbol
    const memberOf = row.groups ?? []
    // 本行的归属弹层只在本行开着时渲染（锚点与行键同存一份状态，见 RowGroupMenu）；
    // 同一个布尔也喂给触发器的 aria-expanded——弹层浮在 body 上，已不在触发器的
    // DOM 邻位，读屏只能靠这个属性知道展开态。
    const rowGroupOpen = rowGroupMenu !== null && rowGroupMenu.key === key
    const rowGroupAnchor = rowGroupOpen ? rowGroupMenu.anchor : null
    // 形态徽标（2026-10-08 P5）：现货不挂徽标（默认形态），永续按资产类别细分。
    const formBadge = formBadgeKey(row, resolveAssetClass(row.market, row))
    return (
      <button
        key={key}
        ref={selected ? selectedRowRef : undefined}
        type="button"
        role="option"
        aria-selected={selected}
        className={css.row}
        data-row-key={key}
        data-pinned={isPinned ? 'true' : undefined}
        data-selected={selected ? 'true' : undefined}
        title={t('row.select')}
        onClick={() => { selectInstrument(row) }}
      >
        <span className={css.idents}>
          <span className={css.name}>
            {(() => {
              const rowRaw = row.name
              const isPlaceholder = !rowRaw || rowRaw === row.symbol || /\(A股\)|\(港股\)/.test(rowRaw) // i18n-allow: 数据源占位名匹配谓词（"xx (A股)"），非 UI 文案
              const tickName = (ticker as { name?: string })?.name
              return !isPlaceholder ? rowRaw : (tickName || rowRaw || row.symbol)
            })()}
          </span>
          <span className={css.codeRow}>
            <span className={css.code}>{row.symbol}</span>
            {formBadge !== null && <span className={css.formBadge}>{t(formBadge)}</span>}
            {(tab === 'watch' || activeGroupId !== null) && <span className={css.marketTag}>{t(MARKET_TAB_KEY[row.market])}</span>}
          </span>
        </span>
        <span className={css.spark}>
          <Sparkline values={ref?.closes ?? EMPTY_CLOSES} {...(ref?.xFractions !== undefined ? { xFractions: ref.xFractions } : {})} width={56} height={22} up={up} colorMode={colorMode} />
        </span>
        <span className={css.quote}>
          <span className={css.price} style={{ color: directionColor(pct ?? 0, colorMode) }}>{fmtPrice(price)}</span>
          <span className={css.pct} style={{ color: directionColor(pct ?? 0, colorMode) }}>{fmtPercent(pct)}</span>
        </span>
        <span
          role="button"
          tabIndex={0}
          data-pin-toggle="true"
          aria-pressed={isPinned}
          aria-label={t(isPinned ? 'row.unpin' : 'row.pin')}
          title={t(isPinned ? 'row.unpin' : 'row.pin')}
          className={css.pinBtn}
          onClick={(event) => {
            event.stopPropagation()
            void setPinned(key, !isPinned)
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            // 只有键盘激活才记：行马上搬区，被聚焦的开关要重建。
            keyboardPinRef.current = { key, pinned: !isPinned }
            void setPinned(key, !isPinned)
          }}
        >
          <IconPin size={13} pressed={isPinned} />
        </span>
        <span
          role="button"
          aria-haspopup="menu"
          aria-expanded={rowGroupOpen}
          aria-label={t('row.group')}
          title={t('row.group')}
          className={css.rowGroupBtn}
          onClick={(event) => {
            event.stopPropagation()
            setGroupMenuOpen(false)
            // 开合切换，打开时快照按钮的视口矩形当锚点：弹层据此 portal 到 body 定位
            // （行本身是 <button>，弹层自带 <button>，内联即非法嵌套；浮到 body 后
            // 也不再吃列表 overflow-y 的裁剪）。收起时锚点随行键一起置空。
            const rect = event.currentTarget.getBoundingClientRect()
            const anchor: GroupPopoverAnchor = { top: rect.top, bottom: rect.bottom, right: rect.right }
            setRowGroupMenu(current => (current !== null && current.key === key ? null : { key, anchor }))
          }}
        >
          <IconFolder size={13} />
        </span>
        {rowGroupAnchor !== null && (
          <GroupMembershipPopover
            t={t}
            groups={groupState.groups}
            memberOf={memberOf}
            anchor={rowGroupAnchor}
            onToggle={(gid, member) => { void assignGroupMember(gid, row.market, row.symbol, member, row.name) }}
            onClose={() => setRowGroupMenu(null)}
          />
        )}
        <span
          role="button"
          aria-label={activeGroupId !== null ? t('group.remove') : t('row.remove')}
          title={activeGroupId !== null ? t('group.remove') : t('row.remove')}
          className={css.remove}
          onClick={(event) => {
            event.stopPropagation()
            if (activeGroupId !== null) {
              // 分组视图：✕ 仅移出分组（标的保留在自选）。
              void assignGroupMember(activeGroupId, row.market, row.symbol, false, row.name)
            } else {
              removeInstrument(row.market, row.symbol)
            }
          }}
        >
          ✕
        </span>
      </button>
    )
  }

  return (
    <div className={css.root} data-dshtrading-market-sidebar="">
      {/* 顶部标题区：分组下拉（issue #82）+ 折叠按钮 */}
      <div className={css.topBar}>
        <button
          type="button"
          className={css.titleGroup}
          title={activeGroup !== null ? activeGroup.name : t('tab.watch')}
          aria-haspopup="menu"
          aria-expanded={groupMenuOpen}
          onClick={() => { setGroupMenuOpen(open => !open); setRowGroupMenu(null) }}
        >
          <span>{activeGroup !== null ? activeGroup.name : t('tab.watch')}</span>
          <IconChevronDown size={12} />
        </button>
        {onFold !== undefined && (
          <button
            type="button"
            className={css.foldBtn}
            aria-label={t('sidebar.fold')}
            title={t('sidebar.fold')}
            onClick={onFold}
          >
            <IconFoldPanel size={15} />
          </button>
        )}
      </div>
      {groupMenuOpen && (
        <GroupMenu
          t={t}
          groups={groupState.groups}
          activeGroupId={activeGroupId}
          allCount={allRows.length}
          countOf={id => groupCounts.get(id) ?? 0}
          onSelect={(id) => {
            setActiveGroup(id)
            setTab('watch')
            setDraft('')
          }}
          onCreate={createGroupFromMenu}
          onOpenManager={() => { setManagerOpen(true); setRowGroupMenu(null) }}
          onClose={() => setGroupMenuOpen(false)}
        />
      )}

      {/* 市场胶囊 Tab 条（分组视图下置灰，点任一页签回到市场视图） */}
      <div className={css.tabs} role="tablist" aria-label={t('sidebar.markets')} data-muted={activeGroupId !== null ? 'true' : undefined}>
        {tabs.map(entry => (
          <button
            key={entry.id}
            type="button"
            role="tab"
            aria-selected={entry.id === tab && activeGroupId === null}
            className={css.tab}
            data-active={entry.id === tab && activeGroupId === null ? 'true' : undefined}
            onClick={() => { selectTab(entry.id); setRowGroupMenu(null) }}
          >
            {entry.label}
          </button>
        ))}
      </div>

      {loadError && (
        <div className={css.error}>
          <div>{t('sidebar.loadFailed')}</div>
          <button type="button" onClick={() => { reloadMarkets.current() }}>{t('sidebar.retry')}</button>
        </div>
      )}

      {/* 添加标的表单（分组视图下添加直落入组，issue #82） */}
      {addTarget === null
        ? null
        : (() => {
          const target: MarketId = addTarget
          /** 形态/资产类别随行直落（取自字典/名册条目；手输行只知形态，资产类别未知即留空）。 */
          const submitAdd = (
            market: MarketId,
            symbol: string,
            name: string | undefined,
            meta: InstrumentMeta = {},
          ): void => {
            const item: Instrument = {
              market,
              symbol,
              ...(name !== undefined ? { name } : {}),
              ...(meta.form !== undefined ? { form: meta.form } : {}),
              ...(meta.assetClass !== undefined ? { assetClass: meta.assetClass } : {}),
              ...(activeGroupId !== null ? { groups: [activeGroupId] } : {}),
            }
            addInstrument(market, item)
            // 标的已在自选时 addInstrument 去重不落 groups——幂等补挂保证入组。
            if (activeGroupId !== null) {
              void assignGroupMember(activeGroupId, market, symbol, true, name)
            }
            selectInstrument(item)
            if (activeGroupId === null && tab !== 'watch' && tab !== market) {
              setTab(market)
            }
            setDraft('')
          }
          return (
            <form className={css.addRow} onSubmit={(event) => {
              event.preventDefault()
              const rawDraft = draft.trim()
              if (rawDraft === '') return
              const raw = rawDraft.toUpperCase()
              const match = suggestions.find(s =>
                s.symbol.toUpperCase() === raw ||
                (s.name && s.name.toUpperCase() === raw)
              ) ?? suggestions.find(s =>
                s.symbol.toUpperCase().startsWith(raw) ||
                (s.name && s.name.toUpperCase().startsWith(raw))
              ) ?? (suggestions.length > 0 ? suggestions[0] : undefined)

              if (match) {
                submitAdd(match.market ?? target, match.symbol, match.name, entryMeta(match.market ?? target, match))
                return
              }
              // 防呆：若输入包含中文但未在任何市场字典或在线检索中找到标的，杜绝将纯中文当作 symbol 提交导致后端报错
              if (/[\u4e00-\u9fa5]/.test(rawDraft)) return
              const symbol = normalizeSymbolInput(target, rawDraft)
              submitAdd(target, symbol, undefined, entryMeta(target, { symbol }))
            }}>
              {tab === 'watch' && (
                <button
                  type="button"
                  className={css.addMarketToggle}
                  title={t('sidebar.addMarketHint')}
                  onClick={() => {
                    const order: MarketId[] = ['crypto', 'us', 'cn', 'hk', 'futures', 'global']
                    const index = order.indexOf(addMarket)
                    setAddMarket(order[(index + 1) % order.length] ?? 'crypto')
                  }}
                >
                  {t(MARKET_TAB_KEY[addMarket])}
                </button>
              )}
              {target === 'crypto' && (
                <button
                  type="button"
                  className={css.addMarketToggle}
                  data-form-filter={formFilter}
                  aria-label={t('form.filter.aria')}
                  title={t('form.filter.hint')}
                  onClick={() => { setFormFilter(current => (current === 'all' ? 'spot' : current === 'spot' ? 'perp' : 'all')) }}
                >
                  {t(formFilter === 'all' ? 'form.filter.all' : formFilter === 'spot' ? 'form.filter.spot' : 'form.filter.perp')}
                </button>
              )}
              <input
                className={css.addInput}
                value={draft}
                placeholder={t('sidebar.addPlaceholder')}
                onChange={event => { setDraft(event.target.value) }}
              />
              <button className={css.addButton} type="submit" disabled={draft.trim() === ''}>{t('sidebar.add')}</button>
              {suggestions.length > 0 && (
                <div className={css.suggestions} role="listbox" aria-label={t('sidebar.addPlaceholder')}>
                  {suggestions.map((entry) => {
                    const badge = formBadgeKey(entry, resolveAssetClass(entry.market, entry))
                    return (
                      <button
                        key={entry.market + ':' + entry.symbol}
                        type="button"
                        role="option"
                        aria-selected={false}
                        className={css.suggestion}
                        onMouseDown={(e) => { e.preventDefault() }}
                        onClick={() => { submitAdd(entry.market, entry.symbol, entry.name, entryMeta(entry.market, entry)) }}
                      >
                        <span className={css.suggestionSymbol}>{entry.symbol}</span>
                        {badge !== null && <span className={css.formBadge}>{t(badge)}</span>}
                        <span className={css.suggestionName}>{entry.name}</span>
                        <span className={css.suggestionMarket}>{t(MARKET_TAB_KEY[entry.market])}</span>
                      </button>
                    )
                  })}
                </div>
              )}
            </form>
          )
        })()}

      {/* 列表表头（第三列是排序开关：默认顺序 → 涨幅从高到低 → 涨幅从低到高） */}
      <div className={css.listHeader}>
        <span>{t('header.symbol')}</span>
        <span className={css.listHeaderColCenter}>{t('header.trend')}</span>
        {renderSortButton('rows', sortPrefs.rows)}
      </div>

      {/* 三段式标的列表：置顶分区（自带排序开关）+ 分隔线 + 列表区 */}
      {rows.length === 0 && !loadError
        ? (
            <div className={css.empty}>
              {activeGroupId !== null ? t('group.emptyHint') : (tab === 'watch' ? t('sidebar.emptyHint') : t('sidebar.empty'))}
            </div>
          )
        : (
            <div className={css.list} role="listbox" aria-label={t('sidebar.markets')}>
              {pinnedRows.length > 0 && (
                <div role="group" aria-label={t('pinned.title')}>
                  <div className={css.listHeader + ' ' + css.pinnedHeader} data-pinned-header="true">
                    <span className={css.pinnedTitle}>{t('pinned.title')}</span>
                    {renderSortButton('pinned', sortPrefs.pinned)}
                  </div>
                  {pinnedRows.map(row => renderRow(row, true))}
                </div>
              )}
              {pinnedRows.length > 0 && restRows.length > 0 && (
                <div className={css.pinnedDivider} data-pinned-divider="true" aria-hidden="true" />
              )}
              {restRows.map(row => renderRow(row, false))}
            </div>
          )}

      {/* 自选管理弹窗（issue #82，富途参考图 2） */}
      {managerOpen && (
        <WatchlistManager
          t={t}
          useWatchlists={useWatchlists}
          useWatchlistGroups={useGroups}
          addInstrument={addInstrument}
          removeInstrument={removeInstrument}
          createGroup={createGroup}
          renameGroup={renameGroup}
          deleteGroup={deleteGroup}
          assignGroupMember={assignGroupMember}
          onClose={() => setManagerOpen(false)}
        />
      )}

      {/* 后台自动安装完成后贴底提示条：左击看说明，右击「重启」一键生效。 */}
      {effectiveBadge.status === 'ready' && (
        <div className={css.updateReadyBar}>
          <button
            type="button"
            className={css.updateReadyInfo}
            title={t('entry.updateReadyTitle')}
            onClick={() => { onOpenUpdater?.() }}
          >
            <IconUpdate size={14} />
            <span className={css.updateReadyText}>
              {effectiveBadge.version !== undefined
                ? t('entry.updateReady', { version: effectiveBadge.version })
                : t('entry.updateReadyGeneric')}
            </span>
          </button>
          {onRestartToUpdate !== undefined && (
            <button
              type="button"
              className={css.updateReadyBtn}
              onClick={() => { onRestartToUpdate() }}
            >
              {t('entry.restartNow')}
            </button>
          )}
        </div>
      )}

      {/* 底部动作栏（3.0 自右缘竖条迁入）：软件更新 + 设置并排沉底。 */}
      <div className={css.footBar}>
        <button
          type="button"
          className={css.footBtn + ' ' + css.updateBtn}
          data-available={effectiveBadge.status === 'available' ? 'true' : undefined}
          data-status={effectiveBadge.status}
          aria-label={t('entry.update')}
          title={
            effectiveBadge.status === 'updating'
              ? t('entry.updating')
              : effectiveBadge.status === 'available'
                ? t('entry.updateAvailable')
                : effectiveBadge.status === 'ready'
                  ? t('entry.updateReadyTitle')
                  : t('entry.update')
          }
          onClick={() => { onOpenUpdater?.() }}
        >
          <IconUpdate size={15} />
          <span>
            {effectiveBadge.status === 'updating'
              ? t('entry.updating')
              : effectiveBadge.status === 'available'
                ? t('entry.updateAvailable')
                : t('entry.update')}
          </span>
        </button>
        <button
          type="button"
          className={css.footBtn}
          aria-label={t('entry.settings')}
          title={t('entry.settings')}
          onClick={() => { openSettings() }}
        >
          <IconSettings size={15} />
          <span>{t('entry.settings')}</span>
        </button>
      </div>
    </div>
  )
}
