import type { IncomingMessage, ServerResponse } from 'node:http'
import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import {
  HostHttpError,
  admittedPeerRejection,
  authorizeHostRequest,
  connectionRejection,
  createHostJsonHandler,
  readJsonBody,
  sendJson,
} from '../src/host-http.ts'

function fakeReq(options: { method?: string; url?: string; body?: string | Buffer[] } = {}): IncomingMessage {
  const chunks = options.body === undefined
    ? []
    : Array.isArray(options.body)
      ? options.body
      : [Buffer.from(options.body, 'utf8')]
  const stream = Readable.from(chunks) as unknown as IncomingMessage
  stream.method = options.method ?? 'GET'
  stream.url = options.url ?? '/'
  return stream
}

function fakeRes(): {
  res: ServerResponse
  status: () => number
  headers: () => Record<string, string>
  body: () => string
  markEnded: () => void
} {
  let statusCode = 0
  let head: Record<string, string> = {}
  let rawBody = ''
  const obj = {
    writableEnded: false,
    destroyed: false,
    writeHead(status: number, headers?: Record<string, string>) {
      statusCode = status
      if (headers !== undefined) head = { ...headers }
      return obj
    },
    end(chunk?: string) {
      rawBody = chunk ?? ''
      obj.writableEnded = true
      return obj
    },
  }
  return {
    res: obj as unknown as ServerResponse,
    status: () => statusCode,
    headers: () => head,
    body: () => rawBody,
    markEnded: () => { obj.writableEnded = true },
  }
}

describe('host-http helpers', () => {
  it('operator validates pre-admitted peer objects and connection auth fences fail-closed', () => {
    // Given peer states and connection implementations
    const req = fakeReq()

    // When evaluating admittedPeerRejection, connectionRejection, and authorizeHostRequest
    expect(admittedPeerRejection(undefined)).toBeNull()
    expect(admittedPeerRejection(null)).toBe(401)
    expect(admittedPeerRejection('bad')).toBe(401)
    expect(admittedPeerRejection({ signal: { aborted: true }, principal: { kind: 'owner' } })).toBe(401)
    expect(admittedPeerRejection({ principal: { kind: 'guest' } })).toBe(403)
    expect(admittedPeerRejection({ principal: { kind: 'owner' } })).toBeUndefined()

    expect(connectionRejection(undefined, req)).toBe(401)
    expect(connectionRejection({}, req)).toBe(401)
    expect(connectionRejection({ admit: () => ({ peer: { principal: { kind: 'owner' } } }) }, req)).toBeUndefined()
    expect(connectionRejection({ admit: () => ({ rejection: 503 }) }, req)).toBe(503)
    expect(connectionRejection({ requestRejection: () => 403 }, req)).toBe(403)
    expect(connectionRejection({ requestRejection: () => undefined }, req)).toBeUndefined()

    // Then peer decision takes precedence when supplied, else connection fence runs
    expect(authorizeHostRequest({ admit: () => ({ rejection: 403 }) }, req, { principal: { kind: 'owner' } })).toBeUndefined()
    expect(authorizeHostRequest({ admit: () => ({ peer: {} }) }, req, { principal: { kind: 'guest' } })).toBe(403)
    expect(authorizeHostRequest({ admit: () => ({ rejection: 401 }) }, req, undefined)).toBe(401)
  })

  it('operator reads bounded JSON bodies and rejects oversized or malformed payloads', async () => {
    // Given valid, empty, malformed, and oversized JSON request streams
    const ok = await readJsonBody(fakeReq({ body: '{"a":1}' }))
    const emptyAllowed = await readJsonBody(fakeReq({ body: '   ' }))

    // When reading disallowed empty, invalid JSON, and oversized bodies
    await expect(readJsonBody(fakeReq({ body: '' }), { allowEmpty: false })).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_JSON',
    })
    await expect(readJsonBody(fakeReq({ body: '{bad' }), { invalidJsonCode: 'PROXY_INVALID_JSON' })).rejects.toMatchObject({
      status: 400,
      code: 'PROXY_INVALID_JSON',
    })
    await expect(readJsonBody(fakeReq({ body: 'x'.repeat(20) }), {
      maxBytes: 10,
      tooLargeCode: 'PROXY_BODY_TOO_LARGE',
    })).rejects.toMatchObject({
      status: 413,
      code: 'PROXY_BODY_TOO_LARGE',
    })

    // Then valid and allowed-empty payloads parse accurately
    expect(ok).toEqual({ a: 1 })
    expect(emptyAllowed).toEqual({})
  })

  it('operator sends JSON once and handles route auth, subpath dispatch, and errors cleanly', async () => {
    // Given a host JSON route handler mounted on /dshtrading/api/demo
    const handler = createHostJsonHandler({
      mountPath: '/dshtrading/api/demo/',
      connection: { admit: () => ({ rejection: 401 }) },
      unknownErrorCode: 'DEMO_UNKNOWN',
      async handle({ subpath, method, res }) {
        if (subpath === '/ping' && method === 'GET') {
          sendJson(res, 200, { ok: true, subpath })
          return
        }
        if (subpath === '/http-err') throw new HostHttpError(422, 'DEMO_BAD_INPUT', 'bad field')
        if (subpath === '/crash') throw new Error('unexpected boom')
        sendJson(res, 404, { ok: false, code: 'NOT_FOUND' })
      },
    })

    // When dispatching unauthorized, ok, HostHttpError, unexpected error, and ended-response calls
    const unauth = fakeRes()
    await handler(fakeReq({ url: '/dshtrading/api/demo/ping' }), unauth.res)

    const okRes = fakeRes()
    await handler(fakeReq({ url: '/dshtrading/api/demo/ping' }), okRes.res, { principal: { kind: 'owner' } })

    const errRes = fakeRes()
    await handler(fakeReq({ url: '/dshtrading/api/demo/http-err' }), errRes.res, { principal: { kind: 'owner' } })

    const crashRes = fakeRes()
    await handler(fakeReq({ url: '/dshtrading/api/demo/crash' }), crashRes.res, { principal: { kind: 'owner' } })

    const endedRes = fakeRes()
    endedRes.markEnded()
    sendJson(endedRes.res, 200, { ignored: true }, { 'x-extra': '1' })

    const forbHandler = createHostJsonHandler({
      mountPath: '/api/x',
      connection: { admit: () => ({ rejection: 403 }) },
      handle() {},
    })
    const forbRes = fakeRes()
    await forbHandler(fakeReq({ url: '/api/x' }), forbRes.res)

    const unavailHandler = createHostJsonHandler({
      mountPath: '/api/x',
      connection: { admit: () => ({ rejection: 503 }) },
      handle() {},
    })
    const unavailRes = fakeRes()
    await unavailHandler(fakeReq({ url: '/api/x' }), unavailRes.res)

    const customRejectHandler = createHostJsonHandler({
      mountPath: '/api/x',
      connection: { admit: () => ({ rejection: 401 }) },
      mapRejectionBody: (s) => ({ customStatus: s }),
      handle() {},
    })
    const customRejRes = fakeRes()
    await customRejectHandler(fakeReq({ url: '/api/x' }), customRejRes.res)

    const stringCrashHandler = createHostJsonHandler({
      mountPath: '/api/x',
      connection: { admit: () => ({ peer: {} }) },
      handle({ subpath, res }) {
        if (subpath === '/str') throw 'raw-fail'
        sendJson(res, 200, { subpath }, { 'x-hdr': 'yes' })
      },
    })
    const strCrashRes = fakeRes()
    await stringCrashHandler(fakeReq({ url: '/api/x/str' }), strCrashRes.res, { principal: { kind: 'owner' } })
    const rootSubRes = fakeRes()
    await stringCrashHandler(fakeReq({ url: '/api/x' }), rootSubRes.res, { principal: { kind: 'owner' } })

    const uint8Req = Readable.from([new Uint8Array(Buffer.from('{"u":2}', 'utf8'))]) as unknown as IncomingMessage
    expect(await readJsonBody(uint8Req)).toEqual({ u: 2 })

    // Then every status, header, and error envelope matches contract
    expect(unauth.status()).toBe(401)
    expect(JSON.parse(unauth.body())).toMatchObject({ ok: false, code: 'UNAUTHORIZED' })
    expect(forbRes.status()).toBe(403)
    expect(JSON.parse(forbRes.body())).toMatchObject({ code: 'FORBIDDEN' })
    expect(unavailRes.status()).toBe(503)
    expect(JSON.parse(unavailRes.body())).toMatchObject({ code: 'SERVICE_UNAVAILABLE' })
    expect(JSON.parse(customRejRes.body())).toEqual({ customStatus: 401 })
    expect(strCrashRes.status()).toBe(500)
    expect(JSON.parse(strCrashRes.body())).toEqual({ ok: false, code: 'INTERNAL_ERROR', message: 'raw-fail' })
    expect(JSON.parse(rootSubRes.body())).toEqual({ subpath: '/' })
    expect(rootSubRes.headers()['x-hdr']).toBe('yes')
    expect(okRes.status()).toBe(200)
    expect(okRes.headers()['cache-control']).toBe('no-store')
    expect(JSON.parse(okRes.body())).toEqual({ ok: true, subpath: '/ping' })
    expect(errRes.status()).toBe(422)
    expect(JSON.parse(errRes.body())).toEqual({ ok: false, code: 'DEMO_BAD_INPUT', message: 'bad field' })
    expect(crashRes.status()).toBe(500)
    expect(JSON.parse(crashRes.body())).toEqual({ ok: false, code: 'DEMO_UNKNOWN', message: 'unexpected boom' })
    expect(endedRes.status()).toBe(0)
  })
})
