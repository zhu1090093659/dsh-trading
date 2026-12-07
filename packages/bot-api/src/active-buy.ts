import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { dshHomeDir } from '@dshtrading/dsh-home'
import type { ActiveBuySnapshot } from '@dshtrading/api'

export interface ActiveBuyFileSnapshot {
  readonly symbol: string; readonly date: string; readonly time: string
  readonly phase: 'close' | 'manual'; readonly buySharePct: number; readonly netSharePct: number
}
export interface ActiveBuyPoint {
  date: string; buySharePct: number; netSharePct: number
  phase: 'close' | 'manual' | 'live'; time: string; source: 'file' | 'live'
}
export interface ActiveBuyWire { ok: true; symbol: string; points: ActiveBuyPoint[]; live?: { at: string } }

function isFileSnapshot(value: unknown): value is ActiveBuyFileSnapshot {
  if (value === null || typeof value !== 'object') return false
  const r = value as Record<string, unknown>
  return typeof r.symbol === 'string' && r.symbol.length > 0
    && typeof r.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.date)
    && typeof r.time === 'string' && /^\d{2}:\d{2}:\d{2}$/.test(r.time)
    && (r.phase === 'close' || r.phase === 'manual')
    && typeof r.buySharePct === 'number' && Number.isFinite(r.buySharePct)
    && typeof r.netSharePct === 'number' && Number.isFinite(r.netSharePct)
}

export async function readActiveBuySnapshots(): Promise<{ snapshots: ActiveBuyFileSnapshot[]; badLines: number }> {
  const path = process.env.DSH_TRADING_ACTIVE_BUY_FILE ?? join(dshHomeDir(), 'active-buy', 'snapshots.jsonl')
  let text: string
  try { text = await readFile(path, 'utf8') }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { snapshots: [], badLines: 0 }; throw e }
  const snapshots: ActiveBuyFileSnapshot[] = []
  let badLines = 0
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    try { const v: unknown = JSON.parse(line); if (isFileSnapshot(v)) snapshots.push(v); else badLines += 1 }
    catch { badLines += 1 }
  }
  return { snapshots, badLines }
}

export const shanghaiDate = (now: Date): string =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)

export function mergeActiveBuyPoints(snapshots: readonly ActiveBuyFileSnapshot[], symbol: string, today: string, snapshot?: ActiveBuySnapshot): ActiveBuyWire {
  const days = new Map<string, ActiveBuyFileSnapshot>()
  for (const row of snapshots) {
    if (row.symbol !== symbol) continue
    const prior = days.get(row.date)
    if (!prior || (row.phase === 'close' && prior.phase !== 'close') || (row.phase === prior.phase && row.time > prior.time)) days.set(row.date, row)
  }
  const live = snapshot?.date === today && snapshot.time >= '09:15:00' && snapshot.time <= '15:05:00' && days.get(today)?.phase !== 'close' ? snapshot : undefined
  const points: ActiveBuyPoint[] = [...days.values()]
    .filter(r => !live || r.date !== today)
    .map(r => ({ date: r.date, buySharePct: r.buySharePct, netSharePct: r.netSharePct, phase: r.phase, time: r.time, source: 'file' }))
  if (live) points.push({ date: live.date, buySharePct: live.buySharePct, netSharePct: live.netSharePct, phase: 'live', time: live.time, source: 'live' })
  points.sort((a, b) => a.date.localeCompare(b.date))
  return { ok: true, symbol, points: points.slice(-250), ...(live ? { live: { at: live.fetchedAt } } : {}) }
}
