/**
 * Screener pane: managed screener cards, parameters + scan limit bar, progress bar, and hit table.
 */
import { useMemo, useRef, useState } from 'react'
import {
  screenerParadigms,
  validateCustomScreener,
  applyScreenerManagement,
  isBuiltinScreenerId,
  builtinScreenerRecord,
  workerComputeRunner,
  fmtPrice,
  type Kline,
  type ScreenerDefinition,
  type CustomScreenerRecord,
} from '@dshtrading/strategies'
import prim from '../../../dsh-i18n/src/ui/primitives.module.css'
import { cx } from '../../../dsh-i18n/src/ui/formatters.ts'
import { readJson, writeJson } from './shell-faces.ts'
import { screenerName, screenerSummary, screenerParamLabel, screenerColumnLabel, screenerReason } from './strategy-locale.ts'
import { ScreenerEditor, type ScreenerEditorSaveInput } from './ScreenerEditor.tsx'
import { RosterCardGrid, useManagedRoster } from './roster-shared.tsx'
import type { StrategyLocaleKey } from './contract.ts'
import css from './StrategyView.module.css'

interface ScreenerStateStored {
  screenerId: string
  paramsMap: Record<string, Record<string, number>>
  scanLimit: number
}

const SCREENER_STORE_KEY = 'dshtrading.screener.v1'
const SCAN_EVAL_TIMEOUT_MS = 1000
const DEFAULT_STORED: ScreenerStateStored = { screenerId: 'scr.ma-bull-align', paramsMap: {}, scanLimit: 300 }
const SCAN_CONCURRENCY = 5
const SCAN_LIMIT_MIN = 50
const SCAN_LIMIT_MAX = 800
export const SCAN_KLINE_LIMIT = 500

interface ScanRow {
  readonly symbol: string
  readonly name?: string
  readonly price: number
  readonly metrics: Readonly<Record<string, number>>
  readonly reason: string
  readonly reasonKey?: string
  readonly reasonParams?: Readonly<Record<string, string | number>>
}

const formatMetric = (val: number, format?: 'percent' | 'number'): string =>
  Number.isFinite(val) ? (format === 'percent' ? `${val.toFixed(2)}%` : val.toFixed(2)) : '--'

export interface ScreenerPaneProps {
  t: (key: StrategyLocaleKey, params?: Record<string, unknown>) => string
  market: string
  bridge: {
    fetchKlines: (market: string, symbol: string, interval: string, limit: number) => Promise<Kline[]>
    fetchSymbols: (market: string) => Promise<Array<{ symbol: string; name?: string }>>
    subscribeTradingEvents?: ((handlers: { strategies?: () => void }) => () => void) | undefined
    fetchCustomScreeners?: (() => Promise<Array<Record<string, unknown>>>) | undefined
    saveCustomScreener?: ((input: ScreenerEditorSaveInput) => Promise<{ ok: true } | { ok: false; reason: string } | null>) | undefined
    deleteCustomScreener?: ((id: string) => Promise<boolean>) | undefined
    resetScreener?: ((id: string) => Promise<{ ok: boolean; changed: boolean } | null>) | undefined
    fetchStrategyTombstones?: (() => Promise<string[]>) | undefined
  }
}

export function ScreenerPane({ t, market, bridge }: ScreenerPaneProps) {
  const [stored] = useState<ScreenerStateStored>(() => readJson<ScreenerStateStored>(SCREENER_STORE_KEY, DEFAULT_STORED))
  const [selectedId, setSelectedId] = useState<string>(stored.screenerId ?? DEFAULT_STORED.screenerId)
  const [paramsMap, setParamsMap] = useState<Record<string, Record<string, number>>>(stored.paramsMap ?? {})
  const [scanLimit, setScanLimit] = useState<number>(() => {
    const raw = stored.scanLimit
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(SCAN_LIMIT_MAX, Math.max(SCAN_LIMIT_MIN, raw)) : DEFAULT_STORED.scanLimit
  })
  const [reloadKey, setReloadKey] = useState(0)
  const [editor, setEditor] = useState<{ initial: CustomScreenerRecord | null } | null>(null)
  const runIdRef = useRef(0)
  const [scanning, setScanning] = useState(false)
  const [scanScreener, setScanScreener] = useState<ScreenerDefinition | null>(null)
  const [progress, setProgress] = useState({ done: 0, total: 0, hits: 0, failed: 0 })
  const [universeSize, setUniverseSize] = useState<number | null>(null)
  const [rows, setRows] = useState<ScanRow[]>([])
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const bridgeRef = useRef(bridge)
  if (bridgeRef.current === null) bridgeRef.current = bridge
  const stableBridge = bridgeRef.current
  const hasManagement = stableBridge.fetchCustomScreeners !== undefined
    && stableBridge.saveCustomScreener !== undefined
    && stableBridge.deleteCustomScreener !== undefined
    && stableBridge.resetScreener !== undefined

  const { customDefs, records, tombstones } = useManagedRoster<ScreenerDefinition, CustomScreenerRecord>({
    enabled: hasManagement && stableBridge !== undefined,
    reloadKey,
    fetchRaw: () => stableBridge.fetchCustomScreeners!(),
    validate: validateCustomScreener,
    fetchTombstones: stableBridge?.fetchStrategyTombstones,
    subscribe: stableBridge?.subscribeTradingEvents,
    logLabel: 'custom screeners',
  })

  const roster = useMemo(
    () => (hasManagement ? applyScreenerManagement(screenerParadigms, customDefs, tombstones) : [...screenerParadigms]),
    [customDefs, tombstones, hasManagement],
  )
  const modifiedIds = useMemo(
    () => new Set(records.map((r) => r.id).filter((id) => isBuiltinScreenerId(id))),
    [records],
  )
  const tombstonedScreeners = useMemo(
    () => (hasManagement ? screenerParadigms.filter((d) => tombstones.includes(d.id)) : []),
    [tombstones, hasManagement],
  )
  const currentScreener = useMemo(
    () => roster.find((s) => s.id === selectedId) ?? roster[0] ?? null,
    [roster, selectedId],
  )
  const currentParams = useMemo<Record<string, number>>(() => {
    if (currentScreener === null) return {}
    const custom = paramsMap[currentScreener.id] ?? {}
    return Object.fromEntries(currentScreener.params.map((p) => [p.key, custom[p.key] ?? p.default]))
  }, [currentScreener, paramsMap])

  const forgetLocalParams = (id: string) => {
    setParamsMap((prev) => {
      if (prev[id] === undefined) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const handleDeleteScreener = async (screener: ScreenerDefinition) => {
    if (stableBridge.deleteCustomScreener === undefined || !window.confirm(t('sv.mgmt.confirmDelete'))) return
    await stableBridge.deleteCustomScreener(screener.id)
    forgetLocalParams(screener.id)
    if (selectedId === screener.id) setSelectedId('')
  }

  const handleRestoreScreener = async (id: string) => {
    if (stableBridge.resetScreener === undefined) return
    if (modifiedIds.has(id) && !window.confirm(t('sv.mgmt.confirmRestore'))) return
    const res = await stableBridge.resetScreener(id)
    if (res !== null && res.ok) forgetLocalParams(id)
  }

  const handleEditScreener = (screener: ScreenerDefinition) => {
    const record = modifiedIds.has(screener.id) || !isBuiltinScreenerId(screener.id)
      ? records.find((r) => r.id === screener.id) ?? null
      : builtinScreenerRecord(screener)
    if (record !== null) setEditor({ initial: record })
  }

  const handleRun = async () => {
    if (currentScreener === null) return
    const runId = ++runIdRef.current
    setScanning(true)
    setScanScreener(currentScreener)
    setRows([])
    setErrorMsg(null)
    setProgress({ done: 0, total: 0, hits: 0, failed: 0 })
    setUniverseSize(null)
    try {
      if (typeof bridge.fetchSymbols !== 'function') { setErrorMsg(t('sv.screener.noUniverse')); setScanning(false); return }
      const universe = await bridge.fetchSymbols(market)
      if (runIdRef.current !== runId) return
      if (!universe || universe.length === 0) { setErrorMsg(t('sv.screener.noUniverse')); setScanning(false); return }
      const capped = universe.slice(0, scanLimit)
      setUniverseSize(universe.length)
      setProgress({ done: 0, total: capped.length, hits: 0, failed: 0 })

      const hits: ScanRow[] = []
      let done = 0
      let failed = 0
      let cursor = 0
      const evaluateSourceById = new Map(records.map((r) => [r.id, r.evaluateSource] as const))
      const evalOne = async (bars: Kline[]): Promise<ReturnType<ScreenerDefinition['evaluate']>> => {
        const source = evaluateSourceById.get(currentScreener.id)
        return source === undefined
          ? currentScreener.evaluate(bars, currentParams)
          : (await workerComputeRunner(source, bars, currentParams, SCAN_EVAL_TIMEOUT_MS)) as never
      }

      const worker = async () => {
        while (cursor < capped.length && runIdRef.current === runId) {
          const inst = capped[cursor++]!
          try {
            const bars = await bridge.fetchKlines(market, inst.symbol, '1d', SCAN_KLINE_LIMIT)
            if (runIdRef.current !== runId) return
            if (bars && bars.length > 0) {
              const match = await evalOne(bars)
              if (match) {
                hits.push({
                  symbol: inst.symbol,
                  ...(inst.name ? { name: inst.name } : {}),
                  price: bars[bars.length - 1]!.close,
                  metrics: match.metrics,
                  reason: match.reason,
                  ...(match.reasonKey !== undefined ? { reasonKey: match.reasonKey } : {}),
                  ...(match.reasonParams !== undefined ? { reasonParams: match.reasonParams } : {}),
                })
              }
            } else {
              failed += 1
            }
          } catch {
            failed += 1
          }
          done += 1
          if (runIdRef.current !== runId) return
          setProgress({ done, total: capped.length, hits: hits.length, failed })
          setRows([...hits])
        }
      }

      await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, capped.length) }, () => worker()))
      if (runIdRef.current !== runId) return
      if (failed > 0) setErrorMsg(`${t('sv.error.failed')} (${failed}/${capped.length})`)
    } catch (e) {
      if (runIdRef.current !== runId) return
      setErrorMsg(`${t('sv.error.failed')}: ${String((e as Error)?.message ?? e)}`)
    } finally {
      if (runIdRef.current === runId) setScanning(false)
    }
  }

  if (currentScreener === null && tombstonedScreeners.length === 0 && !hasManagement) {
    return <div className={prim.emptyState}><div>{t('sv.screener.rosterEmpty')}</div></div>
  }

  const activeDef = (scanning ? scanScreener : currentScreener) ?? currentScreener

  return (
    <>
      {hasManagement ? (
        <div className={css.mgmtRow}>
          <span />
          <button type="button" className={prim.btn} onClick={() => setEditor({ initial: null })}>+ {t('sv.mgmt.newScreener')}</button>
        </div>
      ) : null}

      <RosterCardGrid
        t={t}
        items={roster}
        tombstoned={tombstonedScreeners}
        selectedId={selectedId}
        disabled={scanning}
        mgmtAvailable={hasManagement}
        modifiedIds={modifiedIds}
        isBuiltin={isBuiltinScreenerId}
        getTitle={(s) => screenerName(s, t)}
        getSummary={(s) => screenerSummary(s, t)}
        onSelect={setSelectedId}
        onEdit={handleEditScreener}
        onRestore={(id) => { void handleRestoreScreener(id) }}
        onDelete={(s) => { void handleDeleteScreener(s) }}
      />

      {currentScreener === null ? (
        <div className={prim.emptyState}><div>{t('sv.screener.rosterEmpty')}</div></div>
      ) : (
        <>
          <div className={css.configBar}>
            {currentScreener.params.map((p) => (
              <div key={p.key} className={css.paramGroup}>
                <label className={css.paramLabel}>{screenerParamLabel(currentScreener, p, t)}:</label>
                <input
                  type="number"
                  className={cx(prim.input, css.paramInput)}
                  min={p.min}
                  max={p.max}
                  step={p.step}
                  disabled={scanning}
                  value={currentParams[p.key] ?? p.default}
                  onChange={(e) => {
                    const numVal = parseFloat(e.target.value)
                    if (!Number.isNaN(numVal)) {
                      const nextMap = { ...paramsMap, [currentScreener.id]: { ...(paramsMap[currentScreener.id] ?? {}), [p.key]: numVal } }
                      setParamsMap(nextMap)
                      writeJson(SCREENER_STORE_KEY, { screenerId: selectedId, paramsMap: nextMap, scanLimit })
                    }
                  }}
                />
              </div>
            ))}

            <div className={css.paramGroup}>
              <label className={css.paramLabel}>{t('sv.screener.scanLimit')}:</label>
              <input
                type="number"
                className={cx(prim.input, css.paramInput)}
                min={SCAN_LIMIT_MIN}
                max={SCAN_LIMIT_MAX}
                step={50}
                disabled={scanning}
                value={scanLimit}
                onChange={(e) => {
                  const numVal = parseFloat(e.target.value)
                  if (Number.isFinite(numVal)) {
                    const clamped = Math.min(SCAN_LIMIT_MAX, Math.max(SCAN_LIMIT_MIN, Math.round(numVal)))
                    setScanLimit(clamped)
                    writeJson(SCREENER_STORE_KEY, { screenerId: selectedId, paramsMap, scanLimit: clamped })
                  }
                }}
              />
            </div>

            <button
              type="button"
              className={cx(prim.btn, prim.btnPrimary, css.runBtn)}
              onClick={scanning ? () => { runIdRef.current += 1; setScanning(false) } : () => { void handleRun() }}
            >{scanning ? t('sv.screener.stop') : t('sv.screener.run')}</button>
          </div>

          {(scanning || universeSize !== null) ? (
            <div className={css.scanMeta}>
              <span>
                {t('sv.screener.universePrefix')} {universeSize ?? '--'} · {t('sv.screener.scanned')}{' '}
                {progress.done}/{progress.total} · {t('sv.screener.hits')} {progress.hits} · {t('sv.screener.failed')} {progress.failed}
              </span>
              <div className={css.progressWrap}>
                <div className={css.progressFill} style={{ transform: `scaleX(${progress.total > 0 ? progress.done / progress.total : 0})` }} />
              </div>
            </div>
          ) : null}

          {errorMsg !== null ? <div className={css.errorMessage} role="alert">{errorMsg}</div> : null}

          <div className={cx(prim.surfaceCard, css.tableSection)}>
            <div className={css.tableTitle}>{t('sv.screener.hits')} ({rows.length})</div>
            <div className={cx(prim.tableWrap, css.tradesTableWrapper)}>
              <table className={prim.table}>
                <thead>
                  <tr>
                    <th>{t('sv.screener.col.symbol')}</th>
                    <th>{t('sv.screener.col.name')}</th>
                    <th>{t('sv.screener.col.price')}</th>
                    {activeDef?.columns.map((col) => <th key={col.key}>{screenerColumnLabel(activeDef, col, t)}</th>)}
                    <th>{t('sv.screener.col.reason')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.length === 0 ? (
                    <tr>
                      <td colSpan={4 + (activeDef?.columns.length ?? 0)} className={css.tableEmptyCell}>
                        {scanning ? t('sv.screener.scanning') : progress.total > 0 && progress.failed === 0 ? t('sv.screener.noHits') : t('sv.screener.emptyHint')}
                      </td>
                    </tr>
                  ) : rows.map((row) => (
                    <tr key={row.symbol}>
                      <td className={css.monoCell}>{row.symbol}</td>
                      <td className={css.nameCell}>{row.name ?? '--'}</td>
                      <td className={css.monoCell}>{fmtPrice(row.price)}</td>
                      {activeDef?.columns.map((col) => <td key={col.key} className={css.monoCell}>{formatMetric(row.metrics[col.key] ?? NaN, col.format)}</td>)}
                      <td className={css.reasonCell}>{screenerReason(row, t)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {editor !== null ? (
        <ScreenerEditor
          t={t}
          initial={editor.initial}
          onSave={async (input) => (stableBridge.saveCustomScreener !== undefined ? stableBridge.saveCustomScreener(input) : null)}
          onSaved={() => setReloadKey((k) => k + 1)}
          onClose={() => setEditor(null)}
        />
      ) : null}
    </>
  )
}
