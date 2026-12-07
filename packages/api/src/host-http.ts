/**
 * `@dshtrading/api/host-http` — Pure Node.js HTTP auth-fence and JSON route helpers.
 *
 * Shared by `packages/bot-api` and host halves of `client-ui-*` plugins
 * (`settings`, `updater`, `special-indicators`, `bot-gui`). Zero UI dependencies.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

export interface WebServerLike {
  register(route: {
    kind: 'exact' | 'prefix'
    path: string
    auth?: 'required' | 'anonymous' | 'deny'
    handler: (req: IncomingMessage, res: ServerResponse, peer?: unknown) => void | Promise<void>
  }): () => void
}

export interface ConnectionLike {
  admit?(req: IncomingMessage): { readonly peer: unknown } | { readonly rejection: 401 | 403 | 503 }
  requestRejection?(req: IncomingMessage): number | undefined
}

export class HostHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'HostHttpError'
  }
}

/**
 * Validate WebServer 0.2.3 pre-admitted third-argument `peer`.
 * Returns `null` when `peer` is omitted so callers fall back to `connectionRejection`.
 */
export function admittedPeerRejection(peer: unknown): 401 | 403 | undefined | null {
  if (peer === undefined) return null
  if (typeof peer !== 'object' || peer === null) return 401
  const record = peer as { principal?: { kind?: unknown }; signal?: { aborted?: unknown } }
  if (record.signal?.aborted === true) return 401
  if (record.principal?.kind !== 'owner') return 403
  return undefined
}

/**
 * Evaluate connection auth fence (`admit()` or legacy `requestRejection()`).
 * Fail-closed to 401 if neither method exists.
 */
export function connectionRejection(connection: ConnectionLike | undefined, req: IncomingMessage): number | undefined {
  if (connection === undefined) return 401
  if (typeof connection.admit === 'function') {
    const admission = connection.admit(req)
    return 'rejection' in admission ? admission.rejection : undefined
  }
  if (typeof connection.requestRejection === 'function') {
    return connection.requestRejection(req)
  }
  return 401
}

/** Combined peer-first + connection-fence authorization check (returns HTTP status or undefined when allowed). */
export function authorizeHostRequest(
  connection: ConnectionLike | undefined,
  req: IncomingMessage,
  peer?: unknown,
): number | undefined {
  const peerDecision = admittedPeerRejection(peer)
  return peerDecision !== null ? peerDecision : connectionRejection(connection, req)
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  if (res.writableEnded || res.destroyed) return
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...(extraHeaders ?? {}),
  })
  res.end(JSON.stringify(payload))
}

export interface ReadJsonBodyOptions {
  readonly maxBytes?: number | undefined
  readonly tooLargeCode?: string | undefined
  readonly invalidJsonCode?: string | undefined
  readonly allowEmpty?: boolean | undefined
}

export const DEFAULT_MAX_JSON_BODY_BYTES = 64 * 1024

/** Read and parse a size-bounded JSON request body from a Node IncomingMessage. */
export async function readJsonBody(
  req: IncomingMessage,
  options: ReadJsonBodyOptions = {},
): Promise<unknown> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_JSON_BODY_BYTES
  const tooLargeCode = options.tooLargeCode ?? 'BODY_TOO_LARGE'
  const invalidJsonCode = options.invalidJsonCode ?? 'INVALID_JSON'
  const allowEmpty = options.allowEmpty ?? true

  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buf.length
    if (total > maxBytes) {
      throw new HostHttpError(413, tooLargeCode, `request body exceeds ${maxBytes} bytes limit`)
    }
    chunks.push(buf)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') {
    if (allowEmpty) return {}
    throw new HostHttpError(400, invalidJsonCode, 'request body must not be empty')
  }
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new HostHttpError(400, invalidJsonCode, 'request body must be valid JSON')
  }
}

export interface HostJsonRouteContext {
  readonly req: IncomingMessage
  readonly res: ServerResponse
  readonly method: string
  readonly url: URL
  readonly subpath: string
}

export interface HostJsonHandlerOptions {
  readonly mountPath: string
  readonly connection: ConnectionLike | undefined
  readonly unknownErrorCode?: string | undefined
  readonly mapRejectionBody?: ((status: number) => unknown) | undefined
  readonly handle: (ctx: HostJsonRouteContext) => Promise<void> | void
}

/**
 * Wrap a prefixed host JSON route with peer/connection auth fence, URL parsing,
 * subpath extraction, and consistent HostHttpError / unexpected error responses.
 */
export function createHostJsonHandler(
  options: HostJsonHandlerOptions,
): (req: IncomingMessage, res: ServerResponse, peer?: unknown) => Promise<void> {
  const mount = options.mountPath.endsWith('/') ? options.mountPath.slice(0, -1) : options.mountPath
  const unknownCode = options.unknownErrorCode ?? 'INTERNAL_ERROR'

  return async (req: IncomingMessage, res: ServerResponse, peer?: unknown): Promise<void> => {
    const rejection = authorizeHostRequest(options.connection, req, peer)
    if (rejection !== undefined) {
      const body = options.mapRejectionBody !== undefined
        ? options.mapRejectionBody(rejection)
        : {
            ok: false,
            code: rejection === 403 ? 'FORBIDDEN' : rejection === 503 ? 'SERVICE_UNAVAILABLE' : 'UNAUTHORIZED',
            message: 'Host connection rejection',
          }
      sendJson(res, rejection, body)
      return
    }

    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      sendJson(res, 400, { ok: false, code: 'INVALID_URL', message: 'Malformed request URL' })
      return
    }

    const rawSub = url.pathname.startsWith(mount) ? url.pathname.slice(mount.length) : url.pathname
    const subpath = rawSub === '' ? '/' : rawSub
    const method = (req.method ?? 'GET').toUpperCase()

    try {
      await options.handle({ req, res, method, url, subpath })
    } catch (error) {
      if (error instanceof HostHttpError) {
        sendJson(res, error.status, { ok: false, code: error.code, message: error.message })
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      sendJson(res, 500, { ok: false, code: unknownCode, message })
    }
  }
}
