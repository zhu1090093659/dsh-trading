import { describe, expect, it } from 'vitest'
import {
  DEFAULT_PBT_RUNS,
  DEFAULT_PBT_SEED,
  PropertyFailureError,
  assertAsyncProperty,
  assertProperty,
  assertStateMachine,
  gen,
  mulberry32,
  resolvePbtRuns,
  resolvePbtSeed,
  shrinkArray,
  shrinkFloat,
  shrinkInt,
  shrinkString,
  type StateMachineCommand,
} from '../src/pbt.ts'

describe('test-support deterministic PBT engine', () => {
  it('operator reproduces identical pseudo-random streams and parses env seed/run overrides', () => {
    // Given two mulberry32 PRNG instances initialized with the same seed
    const a = mulberry32(0x12345678)
    const b = mulberry32(0x12345678)

    // When sampling integers, floats, booleans, picks, and forked child streams
    const seqA = [a.uint32(), a.next(), a.int(-10, 10), a.float(1, 2), a.bool(0.5), a.pick(['x', 'y', 'z']), a.fork().uint32()]
    const seqB = [b.uint32(), b.next(), b.int(-10, 10), b.float(1, 2), b.bool(0.5), b.pick(['x', 'y', 'z']), b.fork().uint32()]

    // Then streams are byte-for-byte identical, empty pick throws, and env overrides resolve deterministically
    expect(seqA).toEqual(seqB)
    expect(a.int(5, 5)).toBe(5)
    expect(a.float(3, 3)).toBe(3)
    expect(() => a.pick([])).toThrow(RangeError)
    expect(resolvePbtSeed(undefined, {})).toBe(DEFAULT_PBT_SEED)
    expect(resolvePbtSeed(42, {})).toBe(42)
    expect(resolvePbtSeed(undefined, { PBT_SEED: '0xabc' })).toBe(0xabc)
    expect(resolvePbtSeed(undefined, { PBT_SEED: '12345' })).toBe(12345)
    expect(resolvePbtSeed(undefined, { PBT_SEED: '  ' })).toBe(DEFAULT_PBT_SEED)
    expect(resolvePbtRuns(undefined, {})).toBe(DEFAULT_PBT_RUNS)
    expect(resolvePbtRuns(50, {})).toBe(50)
    expect(resolvePbtRuns(undefined, { PBT_RUNS: '250' })).toBe(250)
    expect(resolvePbtRuns(undefined, { PBT_RUNS: 'bad' })).toBe(DEFAULT_PBT_RUNS)
  })

  it('operator exercises primitive, combinator, and domain generators with valid invariants', () => {
    // Given every built-in primitive, combinator, and domain generator
    const combinedArb = gen.record({
      c: gen.constant('fixed'),
      cf: gen.constantFrom('a', 'b', 'c'),
      flag: gen.bool(),
      i: gen.int(-50, 50),
      f: gen.float(-10, 10),
      fin: gen.finiteNumber({ min: -100, max: 100 }),
      nf: gen.numberWithNonFinite(),
      s: gen.string({ minLength: 1, maxLength: 8 }),
      utf: gen.utf16EdgeString(16),
      one: gen.oneOf(gen.int(0, 5), gen.int(10, 15)),
      arr: gen.array(gen.int(0, 9), { minLength: 0, maxLength: 5 }),
      tup: gen.tuple(gen.int(1, 3), gen.bool()),
      dict: gen.dictionary(gen.string({ minLength: 1, maxLength: 4 }), gen.int(0, 5), { maxKeys: 4 }),
      opt: gen.option(gen.int(1, 10), 0.3),
      mapped: gen.map(gen.int(1, 10), (n) => n * 2, (n) => (n > 2 ? [2] : [])),
      even: gen.filter(gen.int(0, 20), (n) => n % 2 === 0),
      ts: gen.timestampMs(),
      sym: gen.symbol('any'),
      cnSym: gen.symbol('cn'),
      cron: gen.cronExpr({ includeImpossibleDates: true }),
      bars: gen.ohlcvBars({ minBars: 1, maxBars: 6 }),
      malformedBars: gen.ohlcvBars({ minBars: 1, maxBars: 4, allowMalformed: true }),
    })

    // When asserting structural invariants across 60 deterministic runs
    assertProperty(combinedArb, (sample) => {
      expect(sample.c).toBe('fixed')
      expect(['a', 'b', 'c']).toContain(sample.cf)
      expect(typeof sample.flag).toBe('boolean')
      expect(sample.i).toBeGreaterThanOrEqual(-50)
      expect(sample.i).toBeLessThanOrEqual(50)
      expect(sample.f).toBeGreaterThanOrEqual(-10)
      expect(sample.f).toBeLessThanOrEqual(10)
      expect(Number.isFinite(sample.fin)).toBe(true)
      expect(typeof sample.nf).toBe('number')
      expect(sample.s.length).toBeGreaterThanOrEqual(1)
      expect(sample.utf.length).toBeLessThanOrEqual(16)
      expect(sample.one >= 0).toBe(true)
      expect(sample.arr.length).toBeLessThanOrEqual(5)
      expect(sample.tup[0]).toBeGreaterThanOrEqual(1)
      expect(Object.prototype.hasOwnProperty.call(sample.dict, '__proto__')).toBe(false)
      expect(sample.mapped % 2).toBe(0)
      expect(sample.even % 2).toBe(0)
      expect(sample.ts).toBeGreaterThan(0)
      expect(typeof sample.sym).toBe('string')
      expect(typeof sample.cnSym).toBe('string')
      expect(sample.cron.split(' ').length).toBe(5)
      expect(sample.bars.length).toBeGreaterThanOrEqual(1)
      for (const bar of sample.bars) {
        expect(bar.low).toBeLessThanOrEqual(bar.high)
        expect(bar.closeTime).toBeGreaterThanOrEqual(bar.openTime)
      }
      expect(sample.malformedBars.length).toBeGreaterThanOrEqual(1)
    }, { runs: 60, seed: 0x2026 })

    // Then invalid empty combinators or unsatisfiable filter fail loudly
    expect(() => gen.constantFrom()).toThrow(RangeError)
    expect(() => gen.oneOf()).toThrow(RangeError)
    expect(() => gen.filter(gen.constant(1), () => false, 3).generate(mulberry32(1), 1)).toThrow(/exhausted/)
  })

  it('operator shrinks integer, float, string, array, record, and tuple counterexamples to minimal witnesses', () => {
    // Given failing synchronous properties across core generator types
    let intErr: PropertyFailureError | undefined
    try {
      assertProperty(gen.int(0, 1000), (n) => n < 17, { seed: 7, runs: 80, label: 'lt-17' })
    } catch (error) {
      intErr = error as PropertyFailureError
    }

    let arrErr: PropertyFailureError | undefined
    try {
      assertProperty(gen.array(gen.int(0, 100), { minLength: 0, maxLength: 10 }), (arr) => {
        expect(arr.some((x) => x >= 25)).toBe(false)
      }, { seed: 9, runs: 80 })
    } catch (error) {
      arrErr = error as PropertyFailureError
    }

    let strErr: PropertyFailureError | undefined
    try {
      assertProperty(gen.string({ minLength: 0, maxLength: 12 }), (s) => s.length < 3, { seed: 11, runs: 80 })
    } catch (error) {
      strErr = error as PropertyFailureError
    }

    let recErr: PropertyFailureError | undefined
    try {
      assertProperty(
        gen.record({ a: gen.int(0, 50), b: gen.option(gen.int(0, 50), 0.1) }),
        ({ a, b }) => a + (b ?? 0) < 20,
        { seed: 13, runs: 80 },
      )
    } catch (error) {
      recErr = error as PropertyFailureError
    }

    // When directly inspecting shrinker iterables
    const intShrinks = [...shrinkInt(100, 0)]
    const floatShrinks = [...shrinkFloat(Number.NaN, -5, 5), ...shrinkFloat(4.5, -5, 5)]
    const strShrinks = [...shrinkString('abcd', 0)]
    const arrShrinks = [...shrinkArray([10, 20, 30], gen.int(0, 50), 0)]
    const nonFiniteShrinks = [...gen.numberWithNonFinite().shrink(Number.POSITIVE_INFINITY)]
    const tupleShrinks = [...gen.tuple(gen.int(0, 10), gen.bool()).shrink([5, true])]
    const dictShrinks = [...gen.dictionary(gen.string(), gen.int(0, 10)).shrink({ a: 5, b: 6 })]
    const barShrinks = [...gen.ohlcvBars({ minBars: 0, maxBars: 4 }).shrink(gen.ohlcvBars({ minBars: 3, maxBars: 3 }).generate(mulberry32(1), 3))]
    const filteredShrinks = [...gen.filter(gen.int(0, 10), (n) => n % 2 === 0).shrink(8)]
    const oneOfShrinks = [...gen.oneOf(gen.int(0, 10)).shrink(8)]
    const tsShrinks = [...gen.timestampMs().shrink(Date.UTC(2025, 6, 1))]
    const cfShrinks = [...gen.constantFrom('x', 'y').shrink('y')]
    const edgeShrinks = [
      ...shrinkInt(0, 0),
      ...shrinkInt(-10, 0),
      ...shrinkFloat(0, -5, 5),
      ...shrinkString('a', 1),
      ...shrinkArray([1], gen.int(0, 5), 1),
      ...gen.constant(1).shrink(1),
      ...gen.constantFrom('x', 'y').shrink('x'),
      ...gen.bool().shrink(false),
      ...gen.bool().shrink(true),
      ...gen.numberWithNonFinite().shrink(5),
      ...gen.utf16EdgeString().shrink('abc'),
      ...gen.symbol('us').shrink('AAPL'),
      ...gen.cronExpr().shrink('* * * * *'),
      ...gen.map(gen.int(0, 5), (n) => n + 1).shrink(2),
      ...gen.option(gen.int(0, 5)).shrink(undefined),
      ...gen.ohlcvBars({ minBars: 2, maxBars: 4 }).shrink(gen.ohlcvBars({ minBars: 2, maxBars: 2 }).generate(mulberry32(1), 2)),
    ]

    let rawThrowErr: PropertyFailureError | undefined
    try {
      const circ: Record<string, unknown> = { big: 1n, nan: Number.NaN }
      circ.self = circ
      assertProperty(gen.constant(circ), () => { throw 'raw-reason' }, { runs: 1, maxShrinkSteps: 1 })
    } catch (error) {
      rawThrowErr = error as PropertyFailureError
    }

    let cappedShrinkErr: PropertyFailureError | undefined
    try {
      assertProperty(gen.int(10, 100), (n) => n < 15, { runs: 50, seed: 3, maxShrinkSteps: 1 })
    } catch (error) {
      cappedShrinkErr = error as PropertyFailureError
    }

    // Then counterexamples shrink deterministically and carry structured metadata
    expect(intErr).toBeInstanceOf(PropertyFailureError)
    expect(intErr?.details.shrunk).toBe(17)
    expect(intErr?.message).toContain('Property "lt-17"')
    expect(arrErr?.details.shrunk).toEqual([25])
    expect((strErr?.details.shrunk as string).length).toBe(3)
    expect(recErr).toBeInstanceOf(PropertyFailureError)
    expect(rawThrowErr?.message).toContain('raw-reason')
    expect(cappedShrinkErr?.details.shrinkSteps).toBe(1)
    expect(edgeShrinks.length).toBeGreaterThan(0)
    expect(intShrinks).toContain(0)
    expect(floatShrinks).toContain(0)
    expect(strShrinks).toContain('')
    expect(arrShrinks.some((a) => a.length === 0)).toBe(true)
    expect(nonFiniteShrinks).toEqual([0])
    expect(tupleShrinks.length).toBeGreaterThan(0)
    expect(dictShrinks.length).toBeGreaterThan(0)
    expect(barShrinks.length).toBeGreaterThan(0)
    expect(filteredShrinks.every((n) => n % 2 === 0)).toBe(true)
    expect(oneOfShrinks.length).toBeGreaterThan(0)
    expect(tsShrinks.length).toBeGreaterThan(0)
    expect(cfShrinks).toEqual(['x'])
  })

  it('operator runs async properties and stateful state-machine tests with subsequence shrinking', async () => {
    // Given an async property and a stateful counter machine with a deliberate bug at value === 3
    await assertAsyncProperty(gen.int(0, 20), async (n) => {
      expect(n + 0).toBe(n)
    }, { runs: 25, seed: 5 })

    let asyncErr: PropertyFailureError | undefined
    try {
      await assertAsyncProperty(gen.int(0, 100), async (n) => n < 10, { runs: 60, seed: 5 })
    } catch (error) {
      asyncErr = error as PropertyFailureError
    }

    let asyncThrowErr: PropertyFailureError | undefined
    try {
      await assertAsyncProperty(gen.int(0, 100), async (n) => {
        if (n >= 10) throw new Error('async-boom')
      }, { runs: 60, seed: 5, maxShrinkSteps: 1 })
    } catch (error) {
      asyncThrowErr = error as PropertyFailureError
    }

    const protoDict = gen.dictionary(gen.constantFrom('__proto__', 'constructor', 'ok'), gen.int(1, 2), { minKeys: 2, maxKeys: 4 })
    const protoSample = protoDict.generate(mulberry32(1), 5)
    expect(Object.prototype.hasOwnProperty.call(protoSample, '__proto__')).toBe(false)
    expect([...protoDict.shrink({ ok: 1 })].length).toBeGreaterThanOrEqual(0)
    expect([...gen.tuple(gen.int(0, 50)).shrink([40])].length).toBe(4)
    expect([...gen.record({ x: gen.int(0, 50) }).shrink({ x: 40 })].length).toBe(4)
    expect([...gen.oneOf(gen.int(0, 50)).shrink(40)].length).toBe(4)
    expect(asyncThrowErr?.details.shrinkSteps).toBe(1)

    interface Model { count: number }
    interface Sut { count: number; closed: boolean }
    const incCmd: StateMachineCommand<Model, Sut> = {
      name: 'inc',
      run(m, s) {
        m.count += 1
        s.count += 1
        if (s.count >= 3) throw new Error('overflow at 3')
      },
    }
    const noopCmd: StateMachineCommand<Model, Sut> = {
      name: 'noop',
      check: (m) => m.count >= 0,
      run() {},
    }
    const skipCmd: StateMachineCommand<Model, Sut> = {
      name: 'skip',
      check: () => false,
      run() { throw new Error('must never execute when check() is false') },
    }

    let teardowns = 0
    const passingTraceArb = gen.array(gen.constantFrom(noopCmd, skipCmd), { minLength: 1, maxLength: 5 })
    await assertStateMachine(
      passingTraceArb,
      () => ({ count: 0 }),
      () => ({ count: 0, closed: false }),
      { runs: 15, seed: 3, teardown: (sut) => { sut.closed = true; teardowns += 1 } },
    )

    let smErr: PropertyFailureError | undefined
    const failingTraceArb = gen.array(gen.constantFrom(incCmd, noopCmd), { minLength: 1, maxLength: 12 })
    try {
      await assertStateMachine(
        failingTraceArb,
        () => ({ count: 0 }),
        () => ({ count: 0, closed: false }),
        { runs: 80, seed: 42 },
      )
    } catch (error) {
      smErr = error as PropertyFailureError
    }

    // Then async shrinking finds minimal witness 10 and state-machine delta-debugging shrinks trace to 3 increments
    expect(asyncErr?.details.shrunk).toBe(10)
    expect(teardowns).toBe(15)
    expect(smErr).toBeInstanceOf(PropertyFailureError)
    const shrunkTrace = smErr?.details.shrunk as readonly StateMachineCommand<Model, Sut>[]
    expect(shrunkTrace.filter((c) => c.name === 'inc').length).toBe(3)
    expect(shrunkTrace.length).toBe(3)
  })
})
