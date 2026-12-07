/**
 * Zero-dependency deterministic seeded Property-Based Testing (PBT) engine.
 *
 * Deliberately imports ZERO test-framework packages (no `vitest`, no `node:test`) so it can
 * be imported identically from Vitest suites, `scripts/*.test.mjs`, and `desktop/tests/*.mjs`.
 *
 * Runner entrypoints are named `assertProperty`, `assertAsyncProperty`, and `assertStateMachine`
 * so calling them directly inside leaf `it(...)` tests satisfies `scripts/test-audit.mjs`
 * `weak-assert` deterministically.
 */

export const DEFAULT_PBT_SEED = 0x5eed1234
export const DEFAULT_PBT_RUNS = 100
export const DEFAULT_MAX_SHRINK_STEPS = 200

/* ------------------------------------------------------------------ */
/* Deterministic PRNG (mulberry32)                                     */
/* ------------------------------------------------------------------ */

export interface Rng {
  /** Uniform 32-bit unsigned integer in [0, 2^32 - 1]. */
  uint32(): number
  /** Uniform float in [0, 1). */
  next(): number
  /** Uniform integer in [min, max] inclusive. */
  int(min: number, max: number): number
  /** Uniform finite float in [min, max]. */
  float(min: number, max: number): number
  /** Bernoulli boolean with probability `prob` of `true` (default 0.5). */
  bool(prob?: number): boolean
  /** Pick a uniformly random element from a non-empty readonly array. */
  pick<T>(items: readonly T[]): T
  /** Spawn an independent deterministic child PRNG stream. */
  fork(): Rng
}

export function mulberry32(seed: number): Rng {
  let state = seed >>> 0
  const uint32 = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return (t ^ (t >>> 14)) >>> 0
  }
  const next = (): number => uint32() / 4_294_967_296
  const int = (min: number, max: number): number => {
    const lo = Math.ceil(Math.min(min, max))
    const hi = Math.floor(Math.max(min, max))
    if (lo >= hi) return lo
    const span = hi - lo + 1
    return lo + Math.floor(next() * span)
  }
  const float = (min: number, max: number): number => {
    const lo = Math.min(min, max)
    const hi = Math.max(min, max)
    if (lo === hi) return lo
    return lo + next() * (hi - lo)
  }
  const bool = (prob = 0.5): boolean => next() < prob
  const pick = <T>(items: readonly T[]): T => {
    if (items.length === 0) throw new RangeError('Rng.pick requires a non-empty array')
    return items[Math.floor(next() * items.length)]!
  }
  const fork = (): Rng => mulberry32(uint32() ^ 0x9e3779b9)
  return { uint32, next, int, float, bool, pick, fork }
}

function parseEnvInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '') return undefined
  const parsed = /^0x[0-9a-f]+$/i.test(trimmed)
    ? Number.parseInt(trimmed.slice(2), 16)
    : Number.parseInt(trimmed, 10)
  return Number.isSafeInteger(parsed) ? parsed : undefined
}

export function resolvePbtSeed(
  explicitSeed?: number,
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): number {
  if (explicitSeed !== undefined && Number.isFinite(explicitSeed)) return explicitSeed >>> 0
  const fromEnv = parseEnvInt(env.PBT_SEED)
  return fromEnv !== undefined ? fromEnv >>> 0 : DEFAULT_PBT_SEED
}

export function resolvePbtRuns(
  explicitRuns?: number,
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): number {
  if (explicitRuns !== undefined && Number.isInteger(explicitRuns) && explicitRuns > 0) return explicitRuns
  const fromEnv = parseEnvInt(env.PBT_RUNS)
  return fromEnv !== undefined && fromEnv > 0 ? fromEnv : DEFAULT_PBT_RUNS
}

/* ------------------------------------------------------------------ */
/* Arbitrary contract & shrink primitives                              */
/* ------------------------------------------------------------------ */

export interface Arbitrary<T> {
  generate(rng: Rng, size: number): T
  shrink(value: T): Iterable<T>
}

export function* shrinkInt(value: number, target = 0): Iterable<number> {
  if (!Number.isFinite(value) || value === target) return
  const seen = new Set<number>([value])
  const emit = (candidate: number): number | undefined => {
    const rounded = Math.trunc(candidate)
    if (seen.has(rounded)) return undefined
    seen.add(rounded)
    return rounded
  }
  const first = emit(target)
  if (first !== undefined) yield first
  let diff = value - target
  while (Math.abs(diff) > 1) {
    diff = Math.trunc(diff / 2)
    const candidate = emit(value - diff)
    if (candidate !== undefined) yield candidate
  }
  const step = value > target ? value - 1 : value + 1
  const last = emit(step)
  if (last !== undefined) yield last
}

export function* shrinkFloat(value: number, min: number, max: number): Iterable<number> {
  const target = min <= 0 && max >= 0 ? 0 : min
  if (!Number.isFinite(value)) {
    yield target
    return
  }
  if (value === target) return
  const seen = new Set<number>([value])
  const tryYield = (n: number): number | undefined => {
    if (!Number.isFinite(n) || n < min || n > max || seen.has(n)) return undefined
    seen.add(n)
    return n
  }
  for (const candidate of [target, Math.trunc(value), (value + target) / 2]) {
    const ok = tryYield(candidate)
    if (ok !== undefined) yield ok
  }
}

export function* shrinkString(value: string, minLength = 0): Iterable<string> {
  if (value.length <= minLength) return
  const seen = new Set<string>([value])
  const push = (s: string): string | undefined => {
    if (s.length < minLength || seen.has(s)) return undefined
    seen.add(s)
    return s
  }
  if (minLength === 0) {
    const empty = push('')
    if (empty !== undefined) yield empty
  }
  const half = Math.max(minLength, Math.floor(value.length / 2))
  for (const candidate of [value.slice(0, half), value.slice(value.length - half)]) {
    const ok = push(candidate)
    if (ok !== undefined) yield ok
  }
  const limit = Math.min(value.length, 16)
  for (let i = 0; i < limit; i++) {
    const removed = push(value.slice(0, i) + value.slice(i + 1))
    if (removed !== undefined) yield removed
  }
}

export function* shrinkArray<T>(
  value: readonly T[],
  elementArb: Arbitrary<T>,
  minLength = 0,
): Iterable<T[]> {
  if (value.length > minLength) {
    if (minLength === 0) yield []
    const half = Math.max(minLength, Math.floor(value.length / 2))
    if (half < value.length) {
      yield value.slice(0, half)
      yield value.slice(value.length - half)
    }
    const maxDrops = Math.min(value.length, 12)
    for (let i = 0; i < maxDrops; i++) {
      const next = [...value.slice(0, i), ...value.slice(i + 1)]
      if (next.length >= minLength) yield next
    }
  }
  const maxElemShrinks = Math.min(value.length, 12)
  for (let i = 0; i < maxElemShrinks; i++) {
    let emitted = 0
    for (const smaller of elementArb.shrink(value[i]!)) {
      const next = [...value]
      next[i] = smaller
      yield next
      emitted += 1
      if (emitted >= 16) break
    }
  }
}

/* ------------------------------------------------------------------ */
/* Generators (`gen`) with deterministic edge-case biasing             */
/* ------------------------------------------------------------------ */

const ASCII_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-./: '
const UTF16_EDGE_CORPUS: readonly string[] = [
  '',
  ' ',
  '   \t\n',
  '0',
  'AAPL',
  '600519.SH',
  '\u4e2d\u6587\u6807\u9898',
  'prefix-\uD83D\uDE80-suffix',
  '\uD83D\uDC00\uD83D\uDE80',
  '__proto__',
  'constructor',
  'toString',
  '../cards',
]

function isEdgeTrial(rng: Rng, size: number): boolean {
  return size <= 0 || rng.next() < 0.12
}

export interface OhlcvBarSample {
  readonly openTime: number
  readonly open: number
  readonly high: number
  readonly low: number
  readonly close: number
  readonly volume: number
  readonly closeTime: number
}

export const gen = {
  constant<T>(value: T): Arbitrary<T> {
    return {
      generate: () => value,
      shrink: () => [],
    }
  },

  constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
    if (values.length === 0) throw new RangeError('gen.constantFrom requires at least one value')
    return {
      generate: (rng) => rng.pick(values),
      *shrink(value) {
        if (value !== values[0]) yield values[0]!
      },
    }
  },

  bool(): Arbitrary<boolean> {
    return {
      generate: (rng) => rng.bool(),
      *shrink(value) {
        if (value) yield false
      },
    }
  },

  int(min = -1_000, max = 1_000): Arbitrary<number> {
    const lo = Math.ceil(Math.min(min, max))
    const hi = Math.floor(Math.max(min, max))
    const edges = [lo, hi, 0, 1, -1].filter((n, idx, arr) => n >= lo && n <= hi && arr.indexOf(n) === idx)
    const target = lo <= 0 && hi >= 0 ? 0 : lo
    return {
      generate(rng, size) {
        if (isEdgeTrial(rng, size)) return rng.pick(edges)
        return rng.int(lo, hi)
      },
      *shrink(value) {
        for (const next of shrinkInt(value, target)) {
          if (next >= lo && next <= hi) yield next
        }
      },
    }
  },

  float(min = -1_000, max = 1_000): Arbitrary<number> {
    const lo = Math.min(min, max)
    const hi = Math.max(min, max)
    const edges = [lo, hi, 0, -0, 1, -1, 0.5, -0.5].filter((n) => n >= lo && n <= hi)
    return {
      generate(rng, size) {
        if (isEdgeTrial(rng, size) && edges.length > 0) return rng.pick(edges)
        return rng.float(lo, hi)
      },
      shrink: (value) => shrinkFloat(value, lo, hi),
    }
  },

  finiteNumber(options: { readonly min?: number; readonly max?: number } = {}): Arbitrary<number> {
    const lo = options.min ?? -1e6
    const hi = options.max ?? 1e6
    const edges = [0, -0, 1, -1, 1e-9, -1e-9, lo, hi].filter((n) => n >= lo && n <= hi)
    return {
      generate(rng, size) {
        if (isEdgeTrial(rng, size) && edges.length > 0) return rng.pick(edges)
        return rng.float(lo, hi)
      },
      shrink: (value) => shrinkFloat(value, lo, hi),
    }
  },

  numberWithNonFinite(): Arbitrary<number> {
    const specials = [
      0, -0, 1, -1,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      Number.MAX_SAFE_INTEGER,
      Number.MIN_SAFE_INTEGER,
      Number.EPSILON,
    ]
    return {
      generate(rng, size) {
        if (size <= 0 || rng.next() < 0.3) return rng.pick(specials)
        return rng.float(-1e6, 1e6)
      },
      *shrink(value) {
        if (!Number.isFinite(value)) {
          yield 0
          return
        }
        yield* shrinkFloat(value, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
      },
    }
  },

  string(options: { readonly minLength?: number; readonly maxLength?: number; readonly alphabet?: string } = {}): Arbitrary<string> {
    const minLen = Math.max(0, options.minLength ?? 0)
    const maxLen = Math.max(minLen, options.maxLength ?? 24)
    const alphabet = options.alphabet && options.alphabet.length > 0 ? options.alphabet : ASCII_ALPHABET
    return {
      generate(rng, size) {
        if (isEdgeTrial(rng, size)) {
          const edgeLen = rng.bool() ? minLen : Math.min(maxLen, minLen + 1)
          let out = ''
          for (let i = 0; i < edgeLen; i++) out += alphabet[rng.int(0, alphabet.length - 1)]!
          return out
        }
        const cap = Math.min(maxLen, Math.max(minLen, size))
        const len = rng.int(minLen, cap)
        let out = ''
        for (let i = 0; i < len; i++) out += alphabet[rng.int(0, alphabet.length - 1)]!
        return out
      },
      shrink: (value) => shrinkString(value, minLen),
    }
  },

  utf16EdgeString(maxLen = 24): Arbitrary<string> {
    const fallback = gen.string({ minLength: 0, maxLength: maxLen })
    return {
      generate(rng, size) {
        if (size <= 0 || rng.next() < 0.45) {
          return rng.pick(UTF16_EDGE_CORPUS).slice(0, maxLen)
        }
        return fallback.generate(rng, size)
      },
      shrink: (value) => shrinkString(value, 0),
    }
  },

  oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    if (arbs.length === 0) throw new RangeError('gen.oneOf requires at least one arbitrary')
    return {
      generate: (rng, size) => rng.pick(arbs).generate(rng, size),
      *shrink(value) {
        for (const arb of arbs) {
          let count = 0
          for (const candidate of arb.shrink(value)) {
            yield candidate
            count += 1
            if (count >= 4) break
          }
        }
      },
    }
  },

  array<T>(arb: Arbitrary<T>, options: { readonly minLength?: number; readonly maxLength?: number } = {}): Arbitrary<T[]> {
    const minLen = Math.max(0, options.minLength ?? 0)
    const maxLen = Math.max(minLen, options.maxLength ?? 16)
    return {
      generate(rng, size) {
        let len: number
        if (isEdgeTrial(rng, size)) {
          len = rng.bool() ? minLen : Math.min(maxLen, minLen + 1)
        } else {
          const cap = Math.min(maxLen, Math.max(minLen, size))
          len = rng.int(minLen, cap)
        }
        const out: T[] = []
        for (let i = 0; i < len; i++) out.push(arb.generate(rng, size))
        return out
      },
      shrink: (value) => shrinkArray(value, arb, minLen),
    }
  },

  tuple<T extends readonly unknown[]>(...arbs: { [K in keyof T]: Arbitrary<T[K]> }): Arbitrary<T> {
    return {
      generate(rng, size) {
        return arbs.map((arb) => arb.generate(rng, size)) as unknown as T
      },
      *shrink(value) {
        for (let i = 0; i < arbs.length; i++) {
          let emitted = 0
          for (const candidate of arbs[i]!.shrink(value[i])) {
            const copy = [...value] as unknown[]
            copy[i] = candidate
            yield copy as unknown as T
            emitted += 1
            if (emitted >= 4) break
          }
        }
      },
    }
  },

  record<T extends Record<string, unknown>>(shape: { [K in keyof T]: Arbitrary<T[K]> }): Arbitrary<T> {
    const keys = Object.keys(shape) as Array<keyof T>
    return {
      generate(rng, size) {
        const out = {} as T
        for (const key of keys) {
          out[key] = shape[key].generate(rng, size)
        }
        return out
      },
      *shrink(value) {
        for (const key of keys) {
          let emitted = 0
          for (const candidate of shape[key].shrink(value[key])) {
            yield { ...value, [key]: candidate }
            emitted += 1
            if (emitted >= 4) break
          }
        }
      },
    }
  },

  dictionary<V>(
    keyArb: Arbitrary<string>,
    valueArb: Arbitrary<V>,
    options: { readonly minKeys?: number; readonly maxKeys?: number } = {},
  ): Arbitrary<Record<string, V>> {
    const pairsArb = gen.array(gen.tuple(keyArb, valueArb), {
      minLength: options.minKeys ?? 0,
      maxLength: options.maxKeys ?? 8,
    })
    return {
      generate(rng, size) {
        const out: Record<string, V> = {}
        for (const [k, v] of pairsArb.generate(rng, size)) {
          if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
          out[k] = v
        }
        return out
      },
      *shrink(value) {
        const entries = Object.entries(value)
        for (const smaller of pairsArb.shrink(entries)) {
          const out: Record<string, V> = {}
          for (const [k, v] of smaller) {
            if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
            out[k] = v
          }
          yield out
        }
      },
    }
  },

  option<T>(arb: Arbitrary<T>, noneProb = 0.25): Arbitrary<T | undefined> {
    return {
      generate: (rng, size) => (rng.bool(noneProb) ? undefined : arb.generate(rng, size)),
      *shrink(value) {
        if (value === undefined) return
        yield undefined
        yield* arb.shrink(value)
      },
    }
  },

  map<A, B>(arb: Arbitrary<A>, fn: (a: A) => B, shrinkFn?: (b: B) => Iterable<B>): Arbitrary<B> {
    return {
      generate: (rng, size) => fn(arb.generate(rng, size)),
      shrink: (value) => (shrinkFn !== undefined ? shrinkFn(value) : []),
    }
  },

  filter<T>(arb: Arbitrary<T>, pred: (value: T) => boolean, maxTries = 64): Arbitrary<T> {
    return {
      generate(rng, size) {
        for (let i = 0; i < maxTries; i++) {
          const candidate = arb.generate(rng, size)
          if (pred(candidate)) return candidate
        }
        throw new Error(`gen.filter exhausted ${maxTries} attempts without satisfying predicate`)
      },
      *shrink(value) {
        for (const candidate of arb.shrink(value)) {
          if (pred(candidate)) yield candidate
        }
      },
    }
  },

  /* ── Domain generators (trading, time-series, schedules) ── */

  timestampMs(options: { readonly minMs?: number; readonly maxMs?: number } = {}): Arbitrary<number> {
    const minMs = options.minMs ?? Date.UTC(2020, 0, 1)
    const maxMs = options.maxMs ?? Date.UTC(2028, 11, 31)
    const edges = [minMs, maxMs, Date.UTC(2024, 1, 29, 0, 0, 0), Date.UTC(2026, 0, 1, 0, 0, 0)]
      .filter((t) => t >= minMs && t <= maxMs)
    return {
      generate(rng, size) {
        if (isEdgeTrial(rng, size) && edges.length > 0) return rng.pick(edges)
        return Math.floor(rng.float(minMs, maxMs))
      },
      *shrink(value) {
        for (const next of shrinkInt(value, minMs)) {
          if (next >= minMs && next <= maxMs) yield next
        }
      },
    }
  },

  symbol(market: 'cn' | 'hk' | 'us' | 'crypto' | 'futures' | 'any' = 'any'): Arbitrary<string> {
    const pools: Record<'cn' | 'hk' | 'us' | 'crypto' | 'futures', readonly string[]> = {
      cn: ['600519.SH', '000001.SZ', '300750.SZ', '688981.SH', '002714.SZ'],
      hk: ['00700.HK', '09988.HK', '03690.HK', '01810.HK'],
      us: ['AAPL', 'MSFT', 'NVDA', 'TSLA', 'BRK.B'],
      crypto: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'BTCUSDT-SWAP', 'ETH-USDT-SWAP'],
      futures: ['AU0', 'RB2505', 'IF2506', 'CL', 'GC'],
    }
    const adversarial = ['', '   ', 'bad symbol!', '-SWAP', 'aapl', '  btc-usdt  ']
    const selected = market === 'any'
      ? [...pools.cn, ...pools.hk, ...pools.us, ...pools.crypto, ...pools.futures]
      : pools[market]
    return {
      generate(rng, size) {
        if (isEdgeTrial(rng, size)) return rng.pick(adversarial)
        return rng.pick(selected)
      },
      shrink: (value) => shrinkString(value, 0),
    }
  },

  cronExpr(options: { readonly includeImpossibleDates?: boolean } = {}): Arbitrary<string> {
    const impossible = ['0 9 31 2 *', '30 14 31 4 *', '0 0 30 2 *']
    const common = ['0 9 * * 1-5', '*/15 * * * *', '30 9,15 * * *', '0 0 1 * *', '59 23 29 2 *']
    return {
      generate(rng, size) {
        if (options.includeImpossibleDates === true && isEdgeTrial(rng, size)) {
          return rng.pick(impossible)
        }
        if (rng.bool(0.3)) return rng.pick(common)
        const min = rng.int(0, 59)
        const hour = rng.int(0, 23)
        const dom = rng.bool(0.6) ? '*' : String(rng.int(1, 31))
        const mon = rng.bool(0.6) ? '*' : String(rng.int(1, 12))
        const dow = rng.bool(0.5) ? '*' : `${rng.int(0, 5)}-${rng.int(5, 6)}`
        return `${min} ${hour} ${dom} ${mon} ${dow}`
      },
      shrink: () => [],
    }
  },

  ohlcvBars(options: {
    readonly minBars?: number
    readonly maxBars?: number
    readonly stepMs?: number
    readonly allowMalformed?: boolean
  } = {}): Arbitrary<OhlcvBarSample[]> {
    const minBars = Math.max(0, options.minBars ?? 1)
    const maxBars = Math.max(minBars, options.maxBars ?? 40)
    const stepMs = options.stepMs ?? 86_400_000
    const startBase = Date.UTC(2025, 0, 1)
    const makeSeries = (rng: Rng, count: number): OhlcvBarSample[] => {
      const bars: OhlcvBarSample[] = []
      let prevClose = rng.float(5, 500)
      for (let i = 0; i < count; i++) {
        const openTime = startBase + i * stepMs
        const open = Math.max(0.01, prevClose * rng.float(0.95, 1.05))
        const close = Math.max(0.01, open * rng.float(0.92, 1.08))
        const high = Math.max(open, close) * rng.float(1, 1.05)
        const low = Math.max(0.005, Math.min(open, close) * rng.float(0.95, 1))
        const volume = rng.bool(0.1) ? 0 : rng.float(1, 1_000_000)
        bars.push({ openTime, open, high, low, close, volume, closeTime: openTime + stepMs - 1 })
        prevClose = close
      }
      if (options.allowMalformed === true && bars.length > 0 && rng.bool(0.25)) {
        const idx = rng.int(0, bars.length - 1)
        const b = bars[idx]!
        bars[idx] = { ...b, high: b.low * 0.5, volume: -10 }
      }
      return bars
    }
    return {
      generate(rng, size) {
        const len = isEdgeTrial(rng, size)
          ? (rng.bool() ? minBars : Math.min(maxBars, minBars + 1))
          : rng.int(minBars, Math.min(maxBars, Math.max(minBars, size)))
        return makeSeries(rng, len)
      },
      *shrink(bars) {
        if (bars.length <= minBars) return
        if (minBars === 0) yield []
        const half = Math.max(minBars, Math.floor(bars.length / 2))
        if (half < bars.length) yield bars.slice(0, half)
        if (bars.length - 1 >= minBars) yield bars.slice(0, bars.length - 1)
      },
    }
  },
}

/* ------------------------------------------------------------------ */
/* Failure formatting & Property runners (`assert*` for test:audit)    */
/* ------------------------------------------------------------------ */

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, v: unknown) => {
      if (typeof v === 'number' && !Number.isFinite(v)) return String(v)
      if (typeof v === 'bigint') return `${v.toString()}n`
      return v
    })
  } catch {
    return String(value)
  }
}

export class PropertyFailureError extends Error {
  constructor(
    message: string,
    readonly details: {
      readonly seed: number
      readonly runIndex: number
      readonly shrinkSteps: number
      readonly original: unknown
      readonly shrunk: unknown
    },
    cause?: unknown,
  ) {
    super(message, cause !== undefined ? { cause } : undefined)
    this.name = 'PropertyFailureError'
  }
}

export interface PropertyOptions {
  readonly seed?: number | undefined
  readonly runs?: number | undefined
  readonly maxShrinkSteps?: number | undefined
  readonly label?: string | undefined
}

function buildFailureError(
  label: string | undefined,
  seed: number,
  runIndex: number,
  shrinkSteps: number,
  original: unknown,
  shrunk: unknown,
  cause: unknown,
): PropertyFailureError {
  const prefix = label !== undefined ? `Property "${label}"` : 'Property'
  const causeMsg = cause instanceof Error ? cause.message : String(cause)
  const message =
    `${prefix} failed after ${runIndex + 1} run(s) [seed=0x${seed.toString(16)}, shrinks=${shrinkSteps}]\n`
    + `  shrunk:   ${safeStringify(shrunk)}\n`
    + `  original: ${safeStringify(original)}\n`
    + `  reason:   ${causeMsg}`
  return new PropertyFailureError(
    message,
    { seed, runIndex, shrinkSteps, original, shrunk },
    cause,
  )
}

/**
 * Run a deterministic seeded property check with automatic bounded shrinking.
 * Fails if `predicate(value)` returns `false` or throws an error/assertion.
 */
export function assertProperty<T>(
  arb: Arbitrary<T>,
  predicate: (value: T) => boolean | void,
  options: PropertyOptions = {},
): void {
  const seed = resolvePbtSeed(options.seed)
  const runs = resolvePbtRuns(options.runs)
  const maxShrinkSteps = options.maxShrinkSteps ?? DEFAULT_MAX_SHRINK_STEPS
  const rng = mulberry32(seed)

  const check = (value: T): { ok: true } | { ok: false; cause: unknown } => {
    try {
      const result = predicate(value)
      if (result === false) return { ok: false, cause: new Error('predicate returned false') }
      return { ok: true }
    } catch (error) {
      return { ok: false, cause: error }
    }
  }

  for (let i = 0; i < runs; i++) {
    const size = i < Math.ceil(runs * 0.1) ? 0 : Math.min(100, i + 1)
    const original = arb.generate(rng, size)
    const outcome = check(original)
    if (outcome.ok) continue

    let best = original
    let bestCause = outcome.cause
    let steps = 0
    let improved = true
    while (improved && steps < maxShrinkSteps) {
      improved = false
      for (const candidate of arb.shrink(best)) {
        steps += 1
        const next = check(candidate)
        if (!next.ok) {
          best = candidate
          bestCause = next.cause
          improved = true
          break
        }
        if (steps >= maxShrinkSteps) break
      }
    }
    throw buildFailureError(options.label, seed, i, steps, original, best, bestCause)
  }
}

/** Async deterministic seeded property check with bounded shrinking. */
export async function assertAsyncProperty<T>(
  arb: Arbitrary<T>,
  predicate: (value: T) => Promise<boolean | void> | boolean | void,
  options: PropertyOptions = {},
): Promise<void> {
  const seed = resolvePbtSeed(options.seed)
  const runs = resolvePbtRuns(options.runs)
  const maxShrinkSteps = options.maxShrinkSteps ?? DEFAULT_MAX_SHRINK_STEPS
  const rng = mulberry32(seed)

  const check = async (value: T): Promise<{ ok: true } | { ok: false; cause: unknown }> => {
    try {
      const result = await predicate(value)
      if (result === false) return { ok: false, cause: new Error('async predicate returned false') }
      return { ok: true }
    } catch (error) {
      return { ok: false, cause: error }
    }
  }

  for (let i = 0; i < runs; i++) {
    const size = i < Math.ceil(runs * 0.1) ? 0 : Math.min(100, i + 1)
    const original = arb.generate(rng, size)
    const outcome = await check(original)
    if (outcome.ok) continue

    let best = original
    let bestCause = outcome.cause
    let steps = 0
    let improved = true
    while (improved && steps < maxShrinkSteps) {
      improved = false
      for (const candidate of arb.shrink(best)) {
        steps += 1
        const next = await check(candidate)
        if (!next.ok) {
          best = candidate
          bestCause = next.cause
          improved = true
          break
        }
        if (steps >= maxShrinkSteps) break
      }
    }
    throw buildFailureError(options.label, seed, i, steps, original, best, bestCause)
  }
}

/* ------------------------------------------------------------------ */
/* Stateful command / model-checking runner (`assertStateMachine`)     */
/* ------------------------------------------------------------------ */

export interface StateMachineCommand<Model, Sut> {
  readonly name: string
  check?(model: Model): boolean
  run(model: Model, sut: Sut): Promise<void> | void
}

/**
 * Deterministic stateful property test runner with subsequence delta-debugging shrinking.
 */
export async function assertStateMachine<Model, Sut, Cmd extends StateMachineCommand<Model, Sut>>(
  commandsArb: Arbitrary<readonly Cmd[]>,
  initModel: () => Model,
  initSut: () => Promise<Sut> | Sut,
  options: PropertyOptions & { readonly teardown?: ((sut: Sut) => Promise<void> | void) | undefined } = {},
): Promise<void> {
  const executeTrace = async (commands: readonly Cmd[]): Promise<void> => {
    const model = initModel()
    const sut = await initSut()
    try {
      for (const cmd of commands) {
        if (cmd.check !== undefined && !cmd.check(model)) continue
        await cmd.run(model, sut)
      }
    } finally {
      if (options.teardown !== undefined) await options.teardown(sut)
    }
  }

  const shrinkTraceArb: Arbitrary<readonly Cmd[]> = {
    generate: (rng, size) => commandsArb.generate(rng, size),
    *shrink(trace) {
      if (trace.length > 1) {
        const half = Math.floor(trace.length / 2)
        yield trace.slice(0, half)
        yield trace.slice(half)
        for (let i = 0; i < trace.length; i++) {
          yield [...trace.slice(0, i), ...trace.slice(i + 1)]
        }
      }
      yield* commandsArb.shrink(trace)
    },
  }

  await assertAsyncProperty(shrinkTraceArb, executeTrace, options)
}
