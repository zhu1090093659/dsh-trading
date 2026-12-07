import { Context as CordisContext } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { TradingEventsService, type TradingEvent } from '../src/index.ts'

describe('eventbus monotonic revision invariants (CE-18)', () => {
  it('operator: re-entrant emit delivers strictly monotonic revisions in FIFO order to every subscriber', () => {
    // Given an eventbus with a re-entrant listener and a downstream observer
    const bus = new TradingEventsService(new CordisContext() as never)
    const seenByListener1: TradingEvent[] = []
    const seenByListener2: TradingEvent[] = []
    let emittedNested = false
    bus.subscribe((ev) => {
      seenByListener1.push(ev)
      if (!emittedNested) {
        emittedNested = true
        const nested = bus.emit('selection')
        expect(nested).toEqual({ store: 'selection', revision: 2 })
        const third = bus.emit('selection')
        expect(third).toEqual({ store: 'selection', revision: 3 })
      }
    })
    bus.subscribe((ev) => {
      seenByListener2.push(ev)
    })
    // When emitting the outer event that triggers nested re-entrant emits
    const outer = bus.emit('selection')
    // Then every subscriber observes revisions [1, 2, 3] in strictly increasing order
    expect(outer).toEqual({ store: 'selection', revision: 1 })
    expect(seenByListener1.map((e) => e.revision)).toEqual([1, 2, 3])
    expect(seenByListener2.map((e) => e.revision)).toEqual([1, 2, 3])
  })

  it('operator: re-entrant unsubscribe skips removed listeners and late subscribers do not receive in-flight events', () => {
    // Given an eventbus where listener 1 unsubscribes listener 2 and subscribes listener 3 during event 1
    const bus = new TradingEventsService(new CordisContext() as never)
    const seen2: number[] = []
    const seen3: number[] = []
    let off2: () => void = () => {}
    let wired = false
    bus.subscribe(() => {
      if (!wired) {
        wired = true
        off2()
        bus.subscribe((ev) => { seen3.push(ev.revision) })
        bus.emit('watchlists')
      }
    })
    off2 = bus.subscribe((ev) => { seen2.push(ev.revision) })
    // When emitting watchlists
    bus.emit('watchlists')
    // Then unsubscribed listener 2 is never called and listener 3 only sees queued event 2
    expect(seen2).toEqual([])
    expect(seen3).toEqual([2])
  })
})
