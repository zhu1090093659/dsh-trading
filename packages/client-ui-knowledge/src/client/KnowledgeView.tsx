/**
 * 知识库主视图组件（工具栏 + 力导图谱 + 详情抽屉 + 导入导出预览）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import {
  KNOWLEDGE_BUNDLE_MAX_BYTES,
  KNOWLEDGE_BUNDLE_MAX_CARDS,
  buildGraph,
  planKnowledgeImport,
  type KnowledgeBundle,
  type KnowledgeCard,
  type KnowledgeGraphData,
  type KnowledgeImportMode,
} from '@dshtrading/knowledge'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import p from '../../../dsh-i18n/src/ui/primitives.module.css'
import { shouldCloseModalOnKey } from '../../../dsh-i18n/src/ui/ui-primitives.ts'
import { readJson, writeJson } from './shell-faces.ts'
import {
  CREDIBILITY_OPTIONS,
  SOURCE_TYPE_OPTIONS,
  staleFilterFields,
  type KnowledgeViewFilterValues,
} from './filter-state.ts'
import { exportKnowledgeFileName, exportKnowledgeText, importPlanSummary, parseImportFileText } from './import-export.ts'
import { IconKnowledge, IconSearch } from './icons.tsx'
import { KnowledgeGraph, type KnowledgeGraphHandle } from './KnowledgeGraph.tsx'
import type { KnowledgeLocaleKey } from './contract.ts'
import css from './KnowledgeView.module.css'

interface KnowledgeViewStored extends KnowledgeViewFilterValues {
  query: string
}

const STORE_KEY = 'dshtrading.knowledge.view.v1'
const DEFAULT_STORED: KnowledgeViewStored = {
  query: '', selectedTag: '', selectedAuthor: '', selectedCredibility: '', selectedSourceType: '',
}

export interface KnowledgeImportOutcome {
  ok: boolean
  created: number
  updated: number
  skipped: number
  error?: string
}

interface ImportDraft {
  fileName: string
  text: string
  bundle: KnowledgeBundle | null
  mode: KnowledgeImportMode
}

export interface KnowledgeViewProps {
  t: (key: KnowledgeLocaleKey) => string
  bridge: {
    fetchKnowledgeCards: () => Promise<KnowledgeCard[]>
    subscribeTradingEvents: (handlers: { knowledge?: () => void }) => () => void
    importKnowledgeBundle: (input: { mode: KnowledgeImportMode; bundle: string }) => Promise<KnowledgeImportOutcome>
  }
}

const FACT_BUCKETS: ReadonlyArray<{
  key: 'verified' | 'discrepancies' | 'unverifiable'
  labelKey: KnowledgeLocaleKey
  cls: string
}> = [
  { key: 'verified', labelKey: 'kv.drawer.verified', cls: css.factVerified ?? '' },
  { key: 'discrepancies', labelKey: 'kv.drawer.discrepancies', cls: css.factDiscrepancies ?? '' },
  { key: 'unverifiable', labelKey: 'kv.drawer.unverifiable', cls: css.factUnverifiable ?? '' },
]

const IMPORT_COUNT_FIELDS: ReadonlyArray<{
  key: 'create' | 'update' | 'skip' | 'dropped' | 'invalid'
  labelKey: KnowledgeLocaleKey
}> = [
  { key: 'create', labelKey: 'kv.io.planCreate' },
  { key: 'update', labelKey: 'kv.io.planUpdate' },
  { key: 'skip', labelKey: 'kv.io.planSkip' },
  { key: 'dropped', labelKey: 'kv.io.planDropped' },
  { key: 'invalid', labelKey: 'kv.io.planInvalid' },
]

export function KnowledgeView({ t, bridge }: KnowledgeViewProps) {
  const [filters, setFilters] = useState<KnowledgeViewStored>(() => ({
    ...DEFAULT_STORED,
    ...readJson<Partial<KnowledgeViewStored>>(STORE_KEY, DEFAULT_STORED),
  }))
  const [cards, setCards] = useState<KnowledgeCard[]>([])
  const [selectedCard, setSelectedCard] = useState<KnowledgeCard | null>(null)
  const [loading, setLoading] = useState(true)
  const [draft, setDraft] = useState<ImportDraft | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [applied, setApplied] = useState<{ created: number; updated: number; skipped: number } | null>(null)
  const [importing, setImporting] = useState(false)
  const [exportTooLarge, setExportTooLarge] = useState(false)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const graphRef = useRef<KnowledgeGraphHandle | null>(null)
  const bridgeRef = useRef(bridge)
  const stableBridge = bridgeRef.current

  useEffect(() => { writeJson(STORE_KEY, filters) }, [filters])

  const loadCards = useCallback(async () => {
    try {
      setLoading(true)
      setCards(await stableBridge.fetchKnowledgeCards())
    } catch (e) {
      console.warn('[dsh-trading/knowledge-ui] failed to load cards:', e)
    } finally {
      setLoading(false)
    }
  }, [stableBridge])

  useEffect(() => { void loadCards() }, [loadCards])
  useEffect(() => stableBridge.subscribeTradingEvents({ knowledge: () => { void loadCards() } }), [stableBridge, loadCards])

  const { allTags, allAuthors } = useMemo(() => {
    const tags = new Set<string>()
    const authors = new Set<string>()
    for (const c of cards) {
      if (c.source.author) authors.add(c.source.author)
      if (Array.isArray(c.tags)) for (const tag of c.tags) tags.add(tag)
    }
    return { allTags: [...tags].sort(), allAuthors: [...authors].sort() }
  }, [cards])

  // Stale persisted filter self-healing (BUG-256).
  useEffect(() => {
    if (cards.length === 0) return
    const stale = staleFilterFields(filters, { tags: allTags, authors: allAuthors })
    if (stale.length === 0) return
    setFilters((prev) => {
      const next = { ...prev }
      for (const field of stale) next[field] = ''
      return next
    })
  }, [cards, allTags, allAuthors, filters])

  const filteredCards = useMemo(() => {
    const q = filters.query.trim().toLowerCase()
    return cards.filter((c) => {
      if (filters.selectedTag && !c.tags.includes(filters.selectedTag)) return false
      if (filters.selectedAuthor && c.source.author !== filters.selectedAuthor) return false
      if (filters.selectedCredibility && c.credibility !== filters.selectedCredibility) return false
      if (filters.selectedSourceType && c.source.type !== filters.selectedSourceType) return false
      if (!q) return true
      return [c.title, c.summary, c.source.author, ...c.coreClaims, ...c.tags].some((s) => s.toLowerCase().includes(q))
    })
  }, [cards, filters])

  const graphData = useMemo<KnowledgeGraphData>(
    () => buildGraph(filteredCards, { tagHubs: true, coTag: false, coAuthor: false }),
    [filteredCards],
  )
  const importPlan = useMemo(
    () => (draft?.bundle ? planKnowledgeImport(cards, draft.bundle.cards, draft.mode) : null),
    [draft, cards],
  )
  const importCounts = useMemo(() => (importPlan ? importPlanSummary(importPlan) : null), [importPlan])

  const setFilter = <K extends keyof KnowledgeViewStored>(key: K, value: KnowledgeViewStored[K]) =>
    setFilters((prev) => ({ ...prev, [key]: value }))
  const resetFilters = () => setFilters(DEFAULT_STORED)
  const hasActiveFilters = Object.values(filters).some(Boolean)

  const handleExport = () => {
    const now = new Date()
    const text = exportKnowledgeText(filteredCards, now)
    if (filteredCards.length > KNOWLEDGE_BUNDLE_MAX_CARDS || new TextEncoder().encode(text).length > KNOWLEDGE_BUNDLE_MAX_BYTES) {
      setExportTooLarge(true)
      return
    }
    setExportTooLarge(false)
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url
    a.download = exportKnowledgeFileName(now)
    a.click()
    URL.revokeObjectURL(url)
  }

  const closeImportPanel = useCallback(() => {
    setDraft(null)
    setImportError(null)
    setApplied(null)
    setImporting(false)
    if (fileInputRef.current) fileInputRef.current.value = ''
  }, [])

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.currentTarget.files?.[0] ?? null
    event.currentTarget.value = ''
    if (!file) return
    setApplied(null)
    try {
      const text = await file.text()
      const parsed = parseImportFileText(text)
      setImportError(parsed.ok ? null : parsed.error)
      setDraft({ fileName: file.name, text, bundle: parsed.ok ? parsed.bundle : null, mode: 'skip' })
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error))
      setDraft({ fileName: file.name, text: '', bundle: null, mode: 'skip' })
    }
  }

  const handleConfirmImport = async () => {
    if (!draft?.bundle || importing || applied !== null) return
    setImporting(true)
    setImportError(null)
    try {
      const res = await stableBridge.importKnowledgeBundle({ mode: draft.mode, bundle: draft.text })
      if (!res.ok) { setImportError(res.error ?? ''); return }
      setApplied({ created: res.created, updated: res.updated, skipped: res.skipped })
      await loadCards()
    } catch (error) {
      setImportError(error instanceof Error ? error.message : String(error))
    } finally {
      setImporting(false)
    }
  }

  useEffect(() => {
    if (draft === null) return
    const onKeyDown = (event: KeyboardEvent) => { if (shouldCloseModalOnKey(event)) closeImportPanel() }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [draft, closeImportPanel])

  const handleSelectCard = useCallback((card: KnowledgeCard) => setSelectedCard(card), [])
  const handleTagClick = useCallback((tag: string) => {
    setFilters((prev) => ({ ...prev, selectedTag: prev.selectedTag === tag ? '' : tag }))
  }, [])

  const clusterCount = useMemo(() => new Set(filteredCards.map((c) => c.tags[0] ?? 'untagged')).size, [filteredCards])
  const exportTitle = filteredCards.length === 0
    ? t('kv.io.exportEmpty')
    : exportTooLarge || filteredCards.length > KNOWLEDGE_BUNDLE_MAX_CARDS
      ? t('kv.io.exportTooLarge')
      : t('kv.io.export')

  const selectConfigs: ReadonlyArray<{
    key: keyof KnowledgeViewFilterValues
    allKey: KnowledgeLocaleKey
    options: ReadonlyArray<{ value: string; label: string }>
  }> = [
    { key: 'selectedTag', allKey: 'kv.filter.allTags', options: allTags.map((v) => ({ value: v, label: v })) },
    { key: 'selectedAuthor', allKey: 'kv.filter.allAuthors', options: allAuthors.map((v) => ({ value: v, label: v })) },
    { key: 'selectedCredibility', allKey: 'kv.filter.allCredibility', options: CREDIBILITY_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) })) },
    { key: 'selectedSourceType', allKey: 'kv.filter.allSourceTypes', options: SOURCE_TYPE_OPTIONS.map((o) => ({ value: o.value, label: t(o.labelKey) })) },
  ]

  const drawerLists: ReadonlyArray<{ labelKey: KnowledgeLocaleKey; items: readonly string[]; always?: boolean }> = selectedCard
    ? [
        { labelKey: 'kv.drawer.coreClaims', items: selectedCard.coreClaims, always: true },
        { labelKey: 'kv.drawer.takeaways', items: selectedCard.takeaways },
        { labelKey: 'kv.drawer.boundaries', items: selectedCard.boundaries },
      ]
    : []

  return (
    <div className={cx(p.panel, css.root)} data-dshtrading-knowledge-view="">
      <div className={cx(p.toolbar, css.toolbar)}>
        <div className={css.filtersGroup}>
          <div className={css.searchBox}>
            <span className={css.searchIcon}><IconSearch size={13} /></span>
            <input
              type="text"
              className={css.searchInput}
              placeholder={t('kv.search.placeholder')}
              value={filters.query}
              onChange={(e) => setFilter('query', e.target.value)}
            />
          </div>
          {selectConfigs.map((cfg) => (
            <select key={cfg.key} className={cx(p.select, css.filterSelect)} value={filters[cfg.key]} onChange={(e) => setFilter(cfg.key, e.target.value)}>
              <option value="">{t(cfg.allKey)}</option>
              {cfg.options.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
            </select>
          ))}
          {hasActiveFilters && <button type="button" className={cx(p.btn, p.btnSm, p.btnGhost)} onClick={resetFilters}>{t('kv.filter.reset')}</button>}
        </div>

        <div className={p.row}>
          <button type="button" className={cx(p.btn, p.btnSm)} onClick={handleExport} disabled={filteredCards.length === 0} title={exportTitle}>{t('kv.io.export')}</button>
          <button type="button" className={cx(p.btn, p.btnSm)} onClick={() => fileInputRef.current?.click()}>{t('kv.io.import')}</button>
          <input ref={fileInputRef} type="file" accept="application/json,.json" className={css.ioFileInput} aria-label={t('kv.io.import')} onChange={(e) => { void handleFileChange(e) }} />
          <div className={css.statsText}>{filteredCards.length} {t('kv.stats.cards')} · {clusterCount} {t('kv.stats.clusters')}</div>
        </div>
      </div>

      {exportTooLarge && <div className={cx(p.banner, p.bannerError, css.ioBanner)} role="status">{t('kv.io.exportTooLarge')}</div>}

      <div className={css.mainArea}>
        {!loading && (cards.length === 0 || filteredCards.length === 0) ? (
          <div className={cx(p.emptyState, css.emptyWrap)}>
            <IconKnowledge size={cards.length === 0 ? 40 : 32} />
            <div className={css.emptyHint}>{t(cards.length === 0 ? 'kv.empty.hint' : 'kv.empty.filtered')}</div>
            {cards.length > 0 && <button type="button" className={cx(p.btn, p.btnSm)} onClick={resetFilters}>{t('kv.filter.reset')}</button>}
          </div>
        ) : (
          <div className={css.graphCanvas}>
            <KnowledgeGraph ref={graphRef} data={graphData} selectedCardId={selectedCard?.id} onSelectCard={handleSelectCard} onTagClick={handleTagClick} />
          </div>
        )}

        {selectedCard && (
          <div className={css.drawer} role="dialog" aria-modal="false" aria-label={selectedCard.title}>
            <div className={p.modalHeader}>
              <div>
                <div className={css.drawerTitle}>{selectedCard.title}</div>
                <div className={css.metaRow}>
                  <span className={cx(p.badge, p.badgeAccent)}>{selectedCard.source.type}</span>
                  <span className={cx(p.badge, selectedCard.credibility === 'high' ? p.badgeDown : selectedCard.credibility === 'medium' ? p.badgeWarn : p.badgeUp)}>{selectedCard.credibility}</span>
                  <span>{selectedCard.source.author}</span>
                  {selectedCard.source.publishedAt && <span>{selectedCard.source.publishedAt}</span>}
                </div>
              </div>
              <button type="button" className={p.iconBtn} onClick={() => setSelectedCard(null)} aria-label="Close">x</button>
            </div>

            <div className={css.drawerBody}>
              {drawerLists.filter((s) => s.always || s.items.length > 0).map((s) => (
                <div key={s.labelKey} className={css.section}>
                  <div className={css.sectionLabel}>{t(s.labelKey)}</div>
                  <ul className={css.list}>{s.items.map((item, idx) => <li key={idx}>{item}</li>)}</ul>
                </div>
              ))}

              <div className={css.section}>
                <div className={css.sectionLabel}>{t('kv.drawer.factCheck')}</div>
                {FACT_BUCKETS.map((b) => {
                  const items = selectedCard.factCheck[b.key]
                  if (items.length === 0) return null
                  return (
                    <div key={b.key} className={cx(css.factBucket, b.cls)}>
                      <div className={css.bucketTitle}>{t(b.labelKey)}</div>
                      <ul className={css.bucketList}>{items.map((v, i) => <li key={i}>{v}</li>)}</ul>
                    </div>
                  )
                })}
              </div>

              <div className={css.section}>
                <div className={css.sectionLabel}>{t('kv.filter.tag')}</div>
                <div className={css.tagPills}>{selectedCard.tags.map((tag) => <span key={tag} className={p.badge}>#{tag}</span>)}</div>
              </div>

              {selectedCard.tickers && selectedCard.tickers.length > 0 && (
                <div className={css.section}>
                  <div className={css.sectionLabel}>{t('kv.drawer.tickers')}</div>
                  <div className={css.tagPills}>{selectedCard.tickers.map((sym) => <span key={sym} className={p.badge}>${sym}</span>)}</div>
                </div>
              )}

              {selectedCard.related && selectedCard.related.length > 0 && (
                <div className={css.section}>
                  <div className={css.sectionLabel}>{t('kv.drawer.related')}</div>
                  {selectedCard.related.map((relId) => {
                    const target = cards.find((c) => c.id === relId)
                    return (
                      <button
                        key={relId}
                        type="button"
                        className={css.relatedBtn}
                        onClick={() => { if (target) { setSelectedCard(target); graphRef.current?.focusNode(target.id) } }}
                      >
                        {target?.title ?? relId}
                      </button>
                    )
                  })}
                </div>
              )}
            </div>

            {selectedCard.source.url && (
              <div className={p.modalFooter}>
                <a href={selectedCard.source.url} target="_blank" rel="noopener noreferrer" className={cx(p.btn, p.btnPrimary, css.openSourceBtn)}>
                  {t('kv.drawer.openSource')}
                </a>
              </div>
            )}
          </div>
        )}

        {draft !== null && (
          <div className={css.ioOverlay}>
            <div className={css.ioPanel} role="dialog" aria-modal="false" aria-label={t('kv.io.dialogTitle')}>
              <div className={p.modalHeader}>
                <div className={css.sectionLabel}>{t('kv.io.dialogTitle')}</div>
                <button type="button" className={p.iconBtn} onClick={closeImportPanel} aria-label={t('kv.io.cancel')}>x</button>
              </div>
              <div className={cx(p.modalBody, p.stack)}>
                <div className={css.ioFileHint}>{draft.fileName} — {t('kv.io.fileHint')}</div>
                {importError !== null && <div className={cx(p.banner, p.bannerError)}>{t('kv.io.failed')}{importError ? `: ${importError}` : ''}</div>}
                {applied !== null && (
                  <div className={cx(p.banner, css.ioNoticeOk)}>
                    {t('kv.io.applied')}: {t('kv.io.planCreate')} {applied.created} · {t('kv.io.planUpdate')} {applied.updated} · {t('kv.io.planSkip')} {applied.skipped}
                  </div>
                )}
                {applied === null && draft.bundle !== null && importCounts !== null && importPlan !== null && (
                  <>
                    <div className={p.stack}>
                      {(['skip', 'overwrite'] as const).map((mode) => (
                        <label key={mode} className={css.ioMode}>
                          <input
                            type="radio"
                            name="dshtrading-knowledge-import-mode"
                            value={mode}
                            checked={draft.mode === mode}
                            onChange={() => { setApplied(null); setImportError(null); setDraft((prev) => (prev ? { ...prev, mode } : prev)) }}
                            disabled={importing}
                          />
                          <span>{t(mode === 'skip' ? 'kv.io.modeSkip' : 'kv.io.modeOverwrite')}</span>
                        </label>
                      ))}
                    </div>
                    <div className={css.ioCounts}>
                      {IMPORT_COUNT_FIELDS.map((f) => (
                        <div key={f.key} className={css.ioCount}>
                          <span className={css.ioCountValue}>{importCounts[f.key]}</span>
                          <span className={css.ioCountLabel}>{t(f.labelKey)}</span>
                        </div>
                      ))}
                    </div>
                    {importCounts.invalid > 0 && (
                      <div className={cx(p.banner, p.bannerError, p.stack)}>
                        <div className={css.bucketTitle}>{t('kv.io.planInvalid')} {importCounts.invalid}</div>
                        <ul className={css.bucketList}>
                          {importPlan.invalid.slice(0, 5).map((item) => <li key={item.index}>#{item.index} {item.error}</li>)}
                        </ul>
                      </div>
                    )}
                  </>
                )}
              </div>
              <div className={p.modalFooter}>
                <button type="button" className={cx(p.btn, p.btnSm)} onClick={closeImportPanel} disabled={importing}>{t('kv.io.cancel')}</button>
                <button type="button" className={cx(p.btn, p.btnSm, p.btnPrimary)} onClick={() => { void handleConfirmImport() }} disabled={importing || applied !== null || draft.bundle === null}>
                  {t('kv.io.confirm')}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
