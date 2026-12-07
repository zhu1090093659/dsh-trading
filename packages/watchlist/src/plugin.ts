import type { Context } from '@deepseek-ai/cordis'
import { Service } from '@deepseek-ai/cordis'
import { defineTool, type InferValue, type ValueSchemaSpec } from '@deepseek-ai/dsh-tools'
import path from 'node:path'
import { dshHomeDir } from '@dshtrading/dsh-home'
import { registerToolIfAbsent } from '@dshtrading/api'
import {
  createMemorySelectionStore, createMemoryWatchlistGroupsStore, createMemoryWatchlistStore, watchlistRowKey,
  type SelectionStore, type WatchlistGroup, type WatchlistGroupsStore, type WatchlistInstrument, type WatchlistStore, type WatchlistsMap,
} from './index.ts'
import { effectiveWatchlistRows, WATCHLIST_SEEDS, watchlistRowSource } from './seeds.ts'
import { createFileSelectionStore, createFileWatchlistGroupsStore, createFileWatchlistStore } from './file-store.ts'

export { createFileSelectionStore, createFileWatchlistGroupsStore, createFileWatchlistStore }
export { createMemorySelectionStore, createMemoryWatchlistGroupsStore, createMemoryWatchlistStore }

export const name = 'dsh-trading-watchlist'
export const inject: string[] = []
export const TRADING_WATCHLIST_KEY = 'tradingWatchlist'

export const defaultWatchlistStorePath = (): string => path.join(dshHomeDir(), 'watchlists.json')
export const defaultSelectionStorePath = (): string => path.join(dshHomeDir(), 'selection.json')
export const defaultWatchlistGroupsStorePath = (): string => path.join(dshHomeDir(), 'watchlist-groups.json')

export interface TradingEventsPublisher { emit(store: 'watchlists' | 'selection'): void }
export interface WatchlistToolDeps {
  watchlists: WatchlistStore; selection: SelectionStore; groups?: WatchlistGroupsStore
  onWatchlistsChanged?: () => void; onSelectionChanged?: () => void
}
export interface WatchlistPluginDeps { watchlists: WatchlistStore; selection: SelectionStore; groups: WatchlistGroupsStore }

function jsonOutput<const S extends ValueSchemaSpec>(schema: S) {
  return { schema, render: (_args: unknown, value: InferValue<S>) => [{ type: 'text' as const, text: JSON.stringify(value) }] }
}
const textOutput = { schema: { type: 'string' as const }, render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }] }

function parseInstrumentArgs(raw: Record<string, unknown>): { market: string; symbol: string; name?: string } {
  const market = typeof raw.market === 'string' ? raw.market.trim() : ''
  const symbol = typeof raw.symbol === 'string' ? raw.symbol.trim() : ''
  const displayName = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : undefined
  if (!market || !symbol) throw new Error('market and symbol are required (market: crypto|us|cn|hk…, symbol: 市场规范形，如 BTCUSDT / AAPL / 600519 / 00700)')
  return { market, symbol, ...(displayName !== undefined ? { name: displayName } : {}) }
}

function requireGroups(deps: WatchlistToolDeps, tool: string): WatchlistGroupsStore {
  if (!deps.groups) throw new Error(`${tool}: watchlist group store is not mounted — upgrade the dsh-trading profile so @dshtrading/watchlist/plugin provides it`)
  return deps.groups
}

function parseGroupName(raw: unknown, tool: string): string {
  const val = typeof raw === 'string' ? raw.trim() : ''
  if (!val) throw new Error(`${tool}: name is required (non-empty string)`)
  if (val.length > 24) throw new Error(`${tool}: group name too long (24 chars max, got ${val.length})`)
  return val
}

function parseGroupId(raw: unknown, tool: string): string {
  const id = typeof raw === 'string' ? raw.trim() : ''
  if (!id) throw new Error(`${tool}: id is required (a group id from watchlist_list / watchlist_group_create)`)
  return id
}

const notFoundJson = (id: string) => JSON.stringify({ ok: false, code: 'not-found', note: `No watchlist group with id ${JSON.stringify(id)} — call watchlist_list for the current ids.` })

function countGroupMembers(map: WatchlistsMap, groupId: string): number {
  let count = 0
  for (const market of Object.keys(map)) {
    for (const row of effectiveWatchlistRows(map, market)) if (Array.isArray(row.groups) && row.groups.includes(groupId)) count += 1
  }
  return count
}

export function createWatchlistListTool(deps: WatchlistToolDeps) {
  return defineTool({
    name: 'watchlist_list',
    description:
      'List the user\'s watchlist across all markets (crypto/us/cn/hk), exactly as the trading GUI sidebar shows it. Rows merge '
      + 'customized entries (source "custom") with market seed rows (source "seed"), so this list IS what the user sees, and display names '
      + 'map to symbols (e.g. 苹果 → AAPL / us). Returns "groups" (id, name, member count) and "selection" (chart-focused instrument or '
      + 'null); membership is row.groups. Call it first when the user names an instrument or you need a group id.',
    parameters: {},
    output: textOutput,
    async execute() {
      const map: WatchlistsMap = await deps.watchlists.list()
      const markets = [...new Set([...Object.keys(WATCHLIST_SEEDS), ...Object.keys(map)])]
      const watchlists: WatchlistsMap = {}
      const sources: Record<string, 'custom' | 'seed'> = {}
      let total = 0
      for (const market of markets) {
        const rows = effectiveWatchlistRows(map, market)
        watchlists[market] = rows
        sources[market] = watchlistRowSource(map, market)
        total += rows.length
      }
      const groupRows: WatchlistGroup[] = deps.groups === undefined ? [] : await deps.groups.list()
      const groups = groupRows.map((g) => ({ id: g.id, name: g.name, createdAt: g.createdAt, members: countGroupMembers(watchlists, g.id) }))
      const selection = (await deps.selection.get()).instrument
      return JSON.stringify({ ok: true, total, markets, sources, watchlists, groups, selection })
    },
  })
}

export function createWatchlistAddTool(deps: WatchlistToolDeps) {
  return defineTool({
    name: 'watchlist_add',
    description:
      'Add an instrument to the user watchlist (cross-market, no tool-name market prefix). '
      + 'Deduplicated per market by symbol. The open GUI sidebar refreshes live over the SSE invalidation channel.',
    parameters: {
      market: { type: 'string', required: true, description: 'Market vocabulary slug: crypto | us | cn | hk' },
      symbol: { type: 'string', required: true, description: 'Market-canonical symbol (docs/symbol-vocabulary.md), e.g. BTCUSDT / AAPL / 600519 / 00700' },
      name: { type: 'string', description: 'Optional display name, e.g. 贵州茅台 (Kweichow Moutai).' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        added: { type: 'boolean', required: true },
        note: { type: 'string', required: true },
      },
    }),
    async execute(raw) {
      const instrument = parseInstrumentArgs((raw ?? {}) as Record<string, unknown>)
      const added = await deps.watchlists.add(instrument.market, instrument)
      if (added) deps.onWatchlistsChanged?.()
      return {
        ok: true,
        added,
        note: added
          ? `Added ${instrument.symbol} (${instrument.market}) to the watchlist.`
          : `${instrument.symbol} is already in the ${instrument.market} watchlist (deduplicated, nothing changed).`,
      }
    },
  })
}

export function createWatchlistRemoveTool(deps: WatchlistToolDeps) {
  return defineTool({
    name: 'watchlist_remove',
    description:
      'Remove an instrument from the user watchlist (cross-market). '
      + 'The open GUI sidebar refreshes live over the SSE invalidation channel.',
    parameters: {
      market: { type: 'string', required: true, description: 'Market vocabulary slug: crypto | us | cn | hk' },
      symbol: { type: 'string', required: true, description: 'Market-canonical symbol to remove' },
    },
    output: jsonOutput({
      type: 'object',
      additionalProperties: false,
      properties: {
        ok: { type: 'boolean', const: true, required: true },
        removed: { type: 'boolean', required: true },
        note: { type: 'string', required: true },
      },
    }),
    async execute(raw) {
      const { market, symbol } = parseInstrumentArgs((raw ?? {}) as Record<string, unknown>)
      const removed = await deps.watchlists.remove(market, symbol)
      if (removed) {
        await deps.groups?.stripPinned(watchlistRowKey(market, symbol))
        deps.onWatchlistsChanged?.()
      }
      return {
        ok: true,
        removed,
        note: removed ? `Removed ${symbol} from the ${market} watchlist.` : `${symbol} was not in the ${market} watchlist (nothing changed).`,
      }
    },
  })
}

export function createWatchlistSelectTool(deps: WatchlistToolDeps) {
  return defineTool({
    name: 'watchlist_select',
    description:
      'Select an instrument as the focused chart in the trading GUI (cross-market). '
      + 'The open GUI switches the middle-stage chart to this instrument live over the SSE channel. '
      + 'Prefer an instrument that exists in watchlist_list (its display name is reused); unknown symbols are accepted with the raw symbol as display fallback.',
    parameters: {
      market: { type: 'string', required: true, description: 'Market vocabulary slug: crypto | us | cn | hk' },
      symbol: { type: 'string', required: true, description: 'Market-canonical symbol to focus' },
    },
    output: textOutput,
    async execute(raw) {
      const { market, symbol } = parseInstrumentArgs((raw ?? {}) as Record<string, unknown>)
      const row = effectiveWatchlistRows(await deps.watchlists.list(), market).find((r) => r.symbol === symbol)
      const instrument: WatchlistInstrument = row ?? { market, symbol }
      await deps.selection.set({ instrument })
      deps.onSelectionChanged?.()
      return JSON.stringify({ ok: true, selected: instrument, note: `Focused the chart on ${symbol} (${market}) — the open GUI switches live.` })
    },
  })
}

export function createWatchlistGroupCreateTool(deps: WatchlistToolDeps) {
  return defineTool({
    name: 'watchlist_group_create',
    description:
      'Create a named custom watchlist group — a cross-market bucket for organizing the user watchlist, e.g. "港股观察". Names are '
      + 'trimmed, unique and at most 24 characters; an existing name is refused. The returned id is what watchlist_group_assign / '
      + 'watchlist_group_rename / watchlist_group_delete take, so call watchlist_list first to see existing groups and member counts. '
      + 'The open GUI sidebar refreshes live over the SSE channel.',
    parameters: {
      name: { type: 'string', required: true, description: 'Group display name (non-empty, 24 chars max, unique among groups)' },
    },
    output: textOutput,
    async execute(raw) {
      const groups = requireGroups(deps, 'watchlist_group_create')
      const gName = parseGroupName(((raw ?? {}) as Record<string, unknown>).name, 'watchlist_group_create')
      const result = await groups.create(gName)
      if (result.error === 'duplicate') {
        return JSON.stringify({ ok: false, code: 'duplicate', note: `A group named ${JSON.stringify(gName)} already exists — call watchlist_list to see the existing groups and reuse that id.` })
      }
      if (!result.group) return JSON.stringify({ ok: false, code: 'unavailable', note: 'The watchlist group store returned no group.' })
      deps.onWatchlistsChanged?.()
      return JSON.stringify({
        ok: true, id: result.group.id, name: result.group.name,
        note: `Created group ${JSON.stringify(result.group.name)} (id ${result.group.id}, 0 members). Assign instruments with watchlist_group_assign.`,
      })
    },
  })
}

export function createWatchlistGroupRenameTool(deps: WatchlistToolDeps) {
  return defineTool({
    name: 'watchlist_group_rename',
    description:
      'Rename a custom watchlist group by id (membership is untouched — only the display name changes). '
      + 'Refused when the id is unknown or the new name is already used by another group. '
      + 'Call watchlist_list first to get the id and report the old → new name back to the user.',
    parameters: {
      id: { type: 'string', required: true, description: 'Group id from watchlist_list / watchlist_group_create' },
      name: { type: 'string', required: true, description: 'New group display name (non-empty, 24 chars max, unique among groups)' },
    },
    output: textOutput,
    async execute(raw) {
      const groups = requireGroups(deps, 'watchlist_group_rename')
      const args = (raw ?? {}) as Record<string, unknown>
      const id = parseGroupId(args.id, 'watchlist_group_rename')
      const gName = parseGroupName(args.name, 'watchlist_group_rename')
      const before = (await groups.list()).find((g) => g.id === id)
      const result = await groups.rename(id, gName)
      if (result.error === 'not-found') return notFoundJson(id)
      if (result.error === 'duplicate') return JSON.stringify({ ok: false, code: 'duplicate', note: `Another group is already named ${JSON.stringify(gName)} — pick a different name.` })
      if (!result.group) return JSON.stringify({ ok: false, code: 'unavailable', note: 'The watchlist group store returned no group.' })
      deps.onWatchlistsChanged?.()
      return JSON.stringify({
        ok: true, id: result.group.id, from: before?.name ?? null, to: result.group.name,
        note: `Renamed group ${JSON.stringify(before?.name ?? id)} → ${JSON.stringify(result.group.name)} (membership unchanged).`,
      })
    },
  })
}

export function createWatchlistGroupDeleteTool(deps: WatchlistToolDeps) {
  return defineTool({
    name: 'watchlist_group_delete',
    description:
      'Delete a custom watchlist group by id. Deleting a group clears its membership on every watchlist row but NEVER deletes watchlist '
      + 'rows — the instruments stay, only the grouping goes. DISCIPLINE: tell the user the group name and member count (watchlist_list '
      + 'returns members) and call it only after they confirm; report the same numbers afterwards. Refused for an unknown id. The GUI '
      + 'sidebar refreshes live over the SSE invalidation channel.',
    parameters: {
      id: { type: 'string', required: true, description: 'Group id from watchlist_list (unknown id is refused)' },
    },
    output: textOutput,
    async execute(raw) {
      const groups = requireGroups(deps, 'watchlist_group_delete')
      const id = parseGroupId(((raw ?? {}) as Record<string, unknown>).id, 'watchlist_group_delete')
      const target = (await groups.list()).find((g) => g.id === id)
      if (!target) return notFoundJson(id)
      const membersCleared = await deps.watchlists.stripGroup(id)
      const removed = await groups.remove(id)
      if (removed || membersCleared > 0) deps.onWatchlistsChanged?.()
      return JSON.stringify({
        ok: true, id, name: target.name, removed, membersCleared,
        note: removed
          ? `Deleted group ${JSON.stringify(target.name)} (${membersCleared} row(s) lost this membership). The watchlist rows themselves are untouched.`
          : `Group ${JSON.stringify(target.name)} was already gone; ${membersCleared} stale membership(s) cleaned.`,
      })
    },
  })
}

export function createWatchlistGroupAssignTool(deps: WatchlistToolDeps) {
  return defineTool({
    name: 'watchlist_group_assign',
    description:
      'Add or remove one watchlist instrument to/from a custom group (member=true adds, false removes). The instrument must already be in '
      + 'the watchlist or be a market seed row; when the market has no customized rows the target row is materialized from its seed '
      + 'baseline first (result field materialized=true) and no other rows are lost. Removing membership never deletes the row, and an '
      + 'unknown group id is refused. The GUI sidebar refreshes live over the SSE invalidation channel.',
    parameters: {
      id: { type: 'string', required: true, description: 'Group id from watchlist_list / watchlist_group_create' },
      market: { type: 'string', required: true, description: 'Market vocabulary slug: crypto | us | cn | hk' },
      symbol: { type: 'string', required: true, description: 'Market-canonical symbol (docs/symbol-vocabulary.md), e.g. BTCUSDT / AAPL / 600519 / 00700' },
      member: { type: 'boolean', required: true, description: 'true = add the instrument to the group; false = remove it from the group' },
      name: { type: 'string', description: 'Optional display name used only when the row must be materialized, e.g. 贵州茅台 (Kweichow Moutai).' },
    },
    output: textOutput,
    async execute(raw) {
      const groups = requireGroups(deps, 'watchlist_group_assign')
      const args = (raw ?? {}) as Record<string, unknown>
      const id = parseGroupId(args.id, 'watchlist_group_assign')
      const { market, symbol, name: displayName } = parseInstrumentArgs(args)
      if (typeof args.member !== 'boolean') throw new Error('watchlist_group_assign: member is required (true = add to the group, false = remove from it)')
      const member = args.member
      const target = (await groups.list()).find((g) => g.id === id)
      if (!target) return notFoundJson(id)

      let materialized = false
      if (member) {
        const map = await deps.watchlists.list()
        const rows = map[market]
        const extra = displayName !== undefined ? { name: displayName } : {}
        if (!Array.isArray(rows)) {
          const baseline: WatchlistInstrument[] = (WATCHLIST_SEEDS[market] ?? []).map((r) => ({ market: r.market, symbol: r.symbol, ...(r.name !== undefined ? { name: r.name } : {}) }))
          if (!baseline.some((r) => r.symbol === symbol)) baseline.push({ market, symbol, ...extra })
          await deps.watchlists.save({ ...map, [market]: baseline })
          materialized = true
        } else if (!rows.some((r) => r.symbol === symbol)) {
          materialized = await deps.watchlists.add(market, { market, symbol, ...extra })
        }
      }
      const changed = await deps.watchlists.assignGroup(market, symbol, id, member)
      if (changed || materialized) deps.onWatchlistsChanged?.()
      return JSON.stringify({
        ok: true, id, group: target.name, market, symbol,
        assigned: member ? changed : false, removed: member ? false : changed, materialized,
        note: member
          ? (changed ? `Added ${symbol} (${market}) to group ${JSON.stringify(target.name)}${materialized ? ' (row materialized from the market seed baseline)' : ''}.` : `${symbol} (${market}) is already in group ${JSON.stringify(target.name)} (nothing changed).`)
          : (changed ? `Removed ${symbol} (${market}) from group ${JSON.stringify(target.name)}; the watchlist row itself is untouched.` : `${symbol} (${market}) was not in group ${JSON.stringify(target.name)} (nothing changed).`),
      })
    },
  })
}

export function registerWatchlistTools(ctx: Context, deps: WatchlistPluginDeps): void {
  ctx.inject(['tools'] as never, (toolCtx) => {
    const tools = (toolCtx as unknown as { tools?: { register(t: unknown): void; get(name: string): unknown } }).tools
    if (!tools || typeof tools.register !== 'function') return
    const events = () => (ctx as unknown as { get?: (k: string, s?: boolean) => TradingEventsPublisher | undefined }).get?.('tradingEvents', false)
    const hookDeps: WatchlistToolDeps = { ...deps, onWatchlistsChanged: () => events()?.emit('watchlists'), onSelectionChanged: () => events()?.emit('selection') }
    for (const tool of [
      createWatchlistListTool(hookDeps), createWatchlistAddTool(hookDeps), createWatchlistRemoveTool(hookDeps), createWatchlistSelectTool(hookDeps),
      createWatchlistGroupCreateTool(hookDeps), createWatchlistGroupRenameTool(hookDeps), createWatchlistGroupDeleteTool(hookDeps), createWatchlistGroupAssignTool(hookDeps),
    ]) registerToolIfAbsent(tools, tool)
  })
}

export class WatchlistStoreService extends Service {
  readonly store: WatchlistStore
  readonly selection: SelectionStore
  readonly groups: WatchlistGroupsStore
  constructor(ctx: Context, deps: { watchlists: WatchlistStore; selection: SelectionStore; groups: WatchlistGroupsStore }, serviceName: string = TRADING_WATCHLIST_KEY) {
    super(ctx, serviceName)
    this.store = deps.watchlists
    this.selection = deps.selection
    this.groups = deps.groups
  }
}

export function apply(ctx: Context): void {
  const deps = {
    watchlists: createFileWatchlistStore(defaultWatchlistStorePath()),
    selection: createFileSelectionStore(defaultSelectionStorePath()),
    groups: createFileWatchlistGroupsStore(defaultWatchlistGroupsStorePath()),
  }
  new WatchlistStoreService(ctx, deps)
  registerWatchlistTools(ctx, deps)
}
