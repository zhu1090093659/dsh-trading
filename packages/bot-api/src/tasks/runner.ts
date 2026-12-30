/**
 * 右侧栏定时任务——执行 runner：经宿主 typertGateway 创建真实 dsh 会话并发送 prompt，随后侦查执行结果。
 */
export interface RunnerTask {
  readonly id: string; readonly title: string; readonly prompt: string
  readonly workspaceId?: string; readonly agentPreset?: string; readonly permission?: string
}
export interface PeerLike { readonly signal: { readonly aborted: boolean }; dispose?(): unknown }
export interface PeerFactoryLike { createPeer?(options: { principal: { kind: 'owner' } }): PeerLike }
export interface GatewayRequest { namespace: string; method: string; args: Record<string, unknown>; signal?: AbortSignal; peer?: PeerLike }
export interface SessionGateway { invoke(request: GatewayRequest): Promise<unknown>; stream?(request: GatewayRequest): Promise<AsyncIterable<unknown>> }
export interface SessionCommandDispatcher { execute(agent: unknown, line: string, submittedAttachments: readonly unknown[], signal: AbortSignal): Promise<unknown> }
export interface AgentRegistryLike { get(sessionId: string): unknown }
export interface WorkspaceRegistryLike { list(): readonly { id: string }[] }
export type WorkspaceRosterState = 'present' | 'absent' | 'unknown'
export type ExecutionInspection =
  | { outcome: 'pending'; diagnostic?: string; historyExhausted?: boolean }
  | { outcome: 'succeeded' }
  | { outcome: 'failed'; error: string }
  | { outcome: 'cancelled'; error: string }

const SERVICE_UNAVAILABLE_ATTEMPTS = 5
const SERVICE_UNAVAILABLE_BACKOFF_MS = 2_000
const IDLE_NO_TURN_END = 'session is idle and its complete history records no turn/end'

const errorMessage = (e: unknown): string => e instanceof Error ? e.message : String(e)
const delay = (ms: number): Promise<void> => new Promise(r => { setTimeout(r, ms) })
const sessionAddress = (sessionId: string) => ({ kind: 'session' as const, sessionId })
const releasePeer = (peer: PeerLike): void => { try { void Promise.resolve(peer.dispose?.()).catch(() => undefined) } catch { /* ignore */ } }

function invokeWireArgs(namespace: string, method: string, request: Record<string, unknown>): Record<string, unknown> {
  if (namespace === 'agentPresets' && method === 'list') return {}
  return namespace === 'session' && method === 'list' ? { _request: request } : { request }
}

export class GatewayPeerSeat {
  private peer: PeerLike | undefined
  constructor(private readonly factory: () => PeerFactoryLike | undefined) {}

  current(): PeerLike | undefined {
    const cached = this.peer
    if (cached !== undefined && cached.signal.aborted !== true) return cached
    if (cached !== undefined) { this.peer = undefined; releasePeer(cached) }
    const factory = this.factory()
    if (factory?.createPeer === undefined) return undefined
    return (this.peer = factory.createPeer({ principal: { kind: 'owner' } }))
  }

  dispose(): void {
    const cached = this.peer
    this.peer = undefined
    if (cached !== undefined) releasePeer(cached)
  }
}

export class SessionLaunchError extends Error {
  constructor(readonly sessionId: string, cause: unknown) {
    const detail = cause instanceof Error ? (cause.stack ?? cause.message) : String(cause)
    console.error('[trading-tasks] session launch failed:', sessionId, detail)
    super('execution session ' + sessionId + ' failed during launch: ' + detail, { cause })
    this.name = 'SessionLaunchError'
  }
}

export function isServiceUnavailable(error: unknown): boolean {
  const code = (error as { code?: unknown }).code
  return code === 'service-unavailable' || code === 'gateway/service-unavailable'
}

export const executionPrompt = (task: RunnerTask): string => task.prompt !== '' ? task.prompt : task.title

export function classifyTurnEnd(data: unknown): { outcome: 'succeeded' } | { outcome: 'failed'; error: string } | { outcome: 'cancelled'; error: string } {
  const reason = (data as { reason?: unknown } | undefined)?.reason as { kind?: unknown; reason?: unknown; error?: unknown } | undefined
  const kind = reason?.kind
  if (kind === 'completed') return { outcome: 'succeeded' }
  if (kind === 'aborted') {
    const cause = reason?.reason as { kind?: unknown; reason?: unknown } | undefined
    const detail = typeof cause?.reason === 'string' ? ` (${cause.reason})` : ''
    return { outcome: 'cancelled', error: `agent turn was aborted (${typeof cause?.kind === 'string' ? cause.kind : 'unknown'})${detail}` }
  }
  if (kind === 'error') {
    const f = reason?.error as { message?: unknown; code?: unknown } | undefined
    const msg = typeof f?.message === 'string' && f.message !== '' ? f.message : 'agent turn failed'
    return { outcome: 'failed', error: msg + (typeof f?.code === 'string' && f.code !== '' ? ` [${f.code}]` : '') }
  }
  return { outcome: 'failed', error: typeof kind === 'string' ? `agent turn ended with reason "${kind}"` : 'agent turn ended without a reason' }
}

type SessionEventRec = { type?: string; seq?: number; time?: number; data?: unknown }

export class TasksRunner {
  private readonly scanMemos = new Map<string, { cursor: number; historyExhausted: boolean }>()

  constructor(
    private readonly gateway: () => SessionGateway | undefined,
    private readonly commands: () => SessionCommandDispatcher | undefined = () => undefined,
    private readonly workspaces: () => WorkspaceRegistryLike | undefined = () => undefined,
    private readonly agents: () => AgentRegistryLike | undefined = () => undefined,
    private readonly peer: () => PeerLike | undefined = () => undefined,
  ) {}

  private session(): SessionGateway {
    const gw = this.gateway()
    if (gw === undefined) throw new Error('session gateway (typertGateway) is unavailable on this host')
    return gw
  }

  private invoke(gw: SessionGateway, namespace: string, method: string, request: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    const peer = this.peer()
    return gw.invoke({ namespace, method, args: invokeWireArgs(namespace, method, request), ...(signal === undefined ? {} : { signal }), ...(peer === undefined ? {} : { peer }) })
  }

  private async fetchPresetRoster(): Promise<{
    presets?: readonly { id: string; broken?: string }[]
    unavailable?: Readonly<Record<string, { id?: string; broken?: string }>>
  }> {
    return await this.invoke(this.session(), 'agentPresets', 'list', {}) as {
      presets?: readonly { id: string; broken?: string }[]
      unavailable?: Readonly<Record<string, { id?: string; broken?: string }>>
    }
  }

  async listAgentPresets(): Promise<readonly { id: string; broken?: string }[]> {
    const res = await this.fetchPresetRoster()
    return res.presets ?? []
  }

  async probeWorkspace(workspaceId: string): Promise<WorkspaceRosterState> {
    for (let attempt = 1; ; attempt += 1) {
      const reg = this.workspaces()
      if (reg !== undefined) {
        try { return reg.list().some(i => i.id === workspaceId) ? 'present' : 'absent' } catch { /* retry */ }
      }
      if (attempt >= SERVICE_UNAVAILABLE_ATTEMPTS) return 'unknown'
      await delay(SERVICE_UNAVAILABLE_BACKOFF_MS)
    }
  }

  workspaceRosterUnavailable(): boolean {
    const reg = this.workspaces()
    if (reg === undefined) return true
    try { reg.list(); return false } catch { return true }
  }

  async launch(task: RunnerTask, executionId: string): Promise<string> {
    const gateway = this.session()
    if (task.workspaceId !== undefined) {
      const roster = await this.probeWorkspace(task.workspaceId)
      if (roster === 'absent') throw new Error('workspace not found: ' + task.workspaceId)
      if (roster === 'unknown') console.warn('[trading-tasks] workspace roster is unavailable; launching without roster validation:', task.workspaceId)
    }
    if (task.agentPreset !== undefined) {
      const roster = await this.fetchPresetRoster()
      const preset = (roster.presets ?? []).find(i => i.id === task.agentPreset)
        ?? (roster.unavailable !== undefined && Object.hasOwn(roster.unavailable, task.agentPreset)
          ? roster.unavailable[task.agentPreset]
          : undefined)
      if (preset === undefined) throw new Error('agent preset not found: ' + task.agentPreset)
      if (preset.broken !== undefined) throw new Error('agent preset is unavailable: ' + preset.broken)
    }
    const requestedSessionId = 'session-' + executionId
    const created = await this.invoke(gateway, 'session', 'create', {
      sessionId: requestedSessionId,
      ...(task.workspaceId === undefined ? {} : { workspaceId: task.workspaceId }),
      ...(task.agentPreset === undefined ? {} : { agentPreset: task.agentPreset }),
    }) as { sessionId: string }
    const sessionId = typeof created.sessionId === 'string' && created.sessionId !== '' ? created.sessionId : requestedSessionId
    try {
      await this.invoke(gateway, 'session', 'rename', { sessionId, title: task.title })
      if (task.permission !== undefined) {
        const commands = this.commands()
        if (commands === undefined) throw new Error('permission command dispatcher (commands) is unavailable')
        const agent = this.agents()?.get(sessionId)
        if (agent === undefined) throw new Error('session agent is unavailable for the permission command')
        const execution = await commands.execute(agent, '/permission ' + task.permission, [], AbortSignal.timeout(30_000))
        if (execution === undefined) throw new Error('permission command was not acknowledged')
        const outcome = (execution as { result?: { kind?: string; text?: string } }).result ?? (execution as { kind?: string; text?: string })
        if (outcome.kind !== 'success') throw new Error(outcome.text ?? 'permission command failed')
      }
      await this.invoke(gateway, 'session', 'prompt', {
        sessionId, requestId: 'dshtrading-tasks-' + executionId, mode: 'queue' as const,
        content: [{ type: 'text' as const, text: executionPrompt(task) }],
      })
    } catch (error) { throw new SessionLaunchError(sessionId, error) }
    return sessionId
  }

  async inspect(sessionId: string, startedAt: number): Promise<ExecutionInspection> {
    const gateway = this.session()
    let items: readonly { sessionId?: string; running?: boolean }[]
    for (let attempt = 1; ; attempt++) {
      try {
        items = ((await this.invoke(gateway, 'session', 'list', {})) as { items?: readonly { sessionId?: string; running?: boolean }[] }).items ?? []
        break
      } catch (error) {
        if (!isServiceUnavailable(error) || attempt >= SERVICE_UNAVAILABLE_ATTEMPTS) {
          return { outcome: 'pending', diagnostic: 'session list unavailable: ' + errorMessage(error) }
        }
        await delay(SERVICE_UNAVAILABLE_BACKOFF_MS)
      }
    }
    const summary = items.find(i => i.sessionId === sessionId)
    if (summary === undefined) { this.scanMemos.delete(sessionId); return { outcome: 'cancelled', error: 'execution session no longer exists' } }
    if (summary.running === true) return { outcome: 'pending' }
    if (gateway.stream === undefined) return { outcome: 'pending', diagnostic: 'session follow stream is unavailable on this host' }

    let opening: { cursor: number; records: SessionEventRec[]; hasMore: boolean }
    const streamPeer = this.peer()
    try {
      const stream = await gateway.stream({
        namespace: 'session', method: 'follow',
        args: { request: { address: sessionAddress(sessionId), maxMessages: 1 } },
        ...(streamPeer === undefined ? {} : { peer: streamPeer }),
      })
      const iterator = stream[Symbol.asyncIterator]()
      const next = await iterator.next()
      if (typeof iterator.return === 'function') await iterator.return()
      const follow = next.done ? undefined : next.value as { type?: string; cursor?: number; records?: readonly { event?: SessionEventRec }[]; hasMore?: boolean }
      if (follow?.type !== 'snapshot' || typeof follow.cursor !== 'number' || !Array.isArray(follow.records) || typeof follow.hasMore !== 'boolean') {
        return { outcome: 'pending', diagnostic: 'session follow returned an unexpected frame' }
      }
      opening = { cursor: follow.cursor, records: follow.records.map(r => r.event ?? {}), hasMore: follow.hasMore }
    } catch (error) { return { outcome: 'pending', diagnostic: 'session follow failed: ' + errorMessage(error) } }

    const findEnd = (events: SessionEventRec[]): { seq: number; data: unknown } | undefined => {
      let found: { seq: number; data: unknown } | undefined
      for (const e of events) {
        if (e.type !== 'turn/end' || (startedAt > 0 && (e.time ?? 0) < startedAt)) continue
        const seq = e.seq ?? 0
        if (found === undefined || seq < found.seq) found = { seq, data: e.data }
      }
      return found
    }

    const openingEnd = findEnd(opening.records)
    if (openingEnd !== undefined) { this.scanMemos.delete(sessionId); return classifyTurnEnd(openingEnd.data) }
    const memo = this.scanMemos.get(sessionId)
    if (memo !== undefined && memo.cursor === opening.cursor) {
      return memo.historyExhausted ? { outcome: 'pending', historyExhausted: true, diagnostic: IDLE_NO_TURN_END } : { outcome: 'pending' }
    }

    let beforeSeq: number | undefined
    let reachedBoundary = !opening.hasMore
    let foundEnd: { seq: number; data: unknown } | undefined
    for (let page = 0; page < 100 && !reachedBoundary; page += 1) {
      let history: { records?: readonly { event?: SessionEventRec }[]; hasMore?: boolean }
      try {
        history = await this.invoke(gateway, 'session', 'page', {
          address: sessionAddress(sessionId), throughSeq: opening.cursor, maxMessages: 100,
          ...(beforeSeq === undefined ? {} : { beforeSeq }),
        }) as typeof history
      } catch (error) { return { outcome: 'pending', diagnostic: 'session history page failed: ' + errorMessage(error) } }
      const entries = history.records ?? []
      foundEnd = findEnd(entries.map(r => r.event ?? {}))
      if (foundEnd !== undefined) break
      const oldestTime = entries.length === 0 ? undefined : Math.min(...entries.map(e => e.event?.time ?? 0))
      if (history.hasMore !== true || (oldestTime !== undefined && oldestTime <= startedAt)) { reachedBoundary = true; break }
      const oldestSeq = entries.reduce<number | undefined>((acc, e) => e.event?.seq === undefined ? acc : (acc === undefined ? e.event.seq : Math.min(acc, e.event.seq)), undefined)
      if (oldestSeq === undefined || oldestSeq === beforeSeq) return { outcome: 'pending' }
      beforeSeq = oldestSeq
    }
    if (foundEnd === undefined) {
      this.scanMemos.set(sessionId, { cursor: opening.cursor, historyExhausted: reachedBoundary })
      return reachedBoundary ? { outcome: 'pending', historyExhausted: true, diagnostic: IDLE_NO_TURN_END } : { outcome: 'pending' }
    }
    this.scanMemos.delete(sessionId)
    return classifyTurnEnd(foundEnd.data)
  }

  pruneScanMemos(activeSessionIds: ReadonlySet<string>): void {
    for (const id of [...this.scanMemos.keys()]) if (!activeSessionIds.has(id)) this.scanMemos.delete(id)
  }
}
