/**
 * @vitest-environment jsdom
 * Deterministic property-based regression tests for client-ui-knowledge.
 * Covers A-BATCH-07 historical bugs: BUG-049, BUG-051, BUG-256.
 */
import { describe, expect, it } from 'vitest'
import { assertProperty, gen } from '../../test-support/src/pbt.ts'
import { apply } from '../src/client/index.ts'
import { formatKnowledgeNodeLabel } from '../src/client/KnowledgeGraph.tsx'
import {
  CREDIBILITY_OPTIONS,
  SOURCE_TYPE_OPTIONS,
  staleFilterFields,
  type KnowledgeViewFilterValues,
} from '../src/client/filter-state.ts'
import type { KnowledgeGraphNode } from '@dshtrading/knowledge'

const safeTextGen = gen.string({ minLength: 1, maxLength: 24, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 _-.' })

describe('client-ui-knowledge property invariants', () => {
  it('user re-rendering KnowledgeView across consecutive renders keeps identical bridge reference (BUG-049)', () => {
    // Given a registered client-ui-knowledge stage view plugin
    let registeredRender: ((props: { t: (k: string) => string; view: string }) => { props?: { bridge?: unknown } }) | undefined
    const fakeCtx = {
      locale: {
        bind: () => (k: string) => k,
        register: () => () => {},
      },
      effect: (cb: () => () => void) => { cb() },
      inject: (_deps: string[], cb: (scope: unknown) => void) => {
        cb({
          tradingStageViews: {
            register: (def: { render: typeof registeredRender }) => { registeredRender = def.render },
          },
          tradingBridge: {
            fetchKnowledgeCards: async () => [],
            subscribeTradingEvents: () => () => {},
            importKnowledgeBundle: async () => ({ ok: true, created: 0, updated: 0, skipped: 0 }),
          },
        })
      },
    }
    apply(fakeCtx as never)
    expect(registeredRender).toBeTypeOf('function')

    // When invoking the registered render callback repeatedly with arbitrary view labels
    // Then every rendered element receives the strictly identical bridge object reference
    assertProperty(
      gen.array(safeTextGen, { minLength: 2, maxLength: 8 }),
      (views) => {
        const bridges = views.map((view) => registeredRender!({ t: (k) => k, view })?.props?.bridge)
        expect(bridges[0]).toBeDefined()
        for (const b of bridges) {
          expect(Object.is(bridges[0], b)).toBe(true)
        }
      },
      { seed: 4901, runs: 50 },
    )
    const liveBridge = registeredRender!({ t: (k) => k, view: 'knowledge' })?.props?.bridge as {
      fetchKnowledgeCards: () => Promise<unknown[]>
      subscribeTradingEvents: (h: { knowledge?: () => void }) => () => void
      importKnowledgeBundle?: (p: unknown) => Promise<unknown>
    }
    expect(liveBridge.fetchKnowledgeCards()).toBeInstanceOf(Promise)
    expect(typeof liveBridge.subscribeTradingEvents({})).toBe('function')
    expect(liveBridge.importKnowledgeBundle?.({})).toBeInstanceOf(Promise)
  })

  it('user hovering arbitrary graph nodes sees interpolated nodeLabel without raw template syntax (BUG-051)', () => {
    // Given arbitrary tag-hub and card graph nodes
    const nodeGen = gen.record({
      id: safeTextGen,
      label: safeTextGen,
      isHub: gen.bool(),
      summary: safeTextGen,
      author: safeTextGen,
      tags: gen.array(safeTextGen, { minLength: 0, maxLength: 4 }),
    })

    // When formatting the hover tooltip label
    // Then output never contains unescaped template interpolation syntax and always includes the node label
    assertProperty(
      nodeGen,
      (sample) => {
        const node: KnowledgeGraphNode = sample.isHub
          ? ({ id: sample.id, label: sample.label, type: 'tag', cluster: sample.label, degree: 1 } as unknown as KnowledgeGraphNode)
          : ({
              id: sample.id,
              label: sample.label,
              type: 'card',
              cluster: sample.tags[0] ?? 'untagged',
              degree: 1,
              raw: {
                id: sample.id,
                title: sample.label,
                summary: sample.summary,
                source: { author: sample.author, type: 'manual', url: '' },
                tags: sample.tags,
              },
            } as unknown as KnowledgeGraphNode)

        const html = formatKnowledgeNodeLabel(node)
        expect(html).not.toContain('${')
        expect(html).toContain(sample.label)
        if (sample.isHub) {
          expect(html).toBe('#' + sample.label)
        } else {
          expect(html).toContain(sample.summary)
          expect(html).toContain(sample.author)
        }
      },
      { seed: 5101, runs: 80 },
    )
  })

  it('user loading persisted filter state heals every stale field so sanitized state has zero stale entries (BUG-256)', () => {
    // Given arbitrary persisted filter values and candidate tag/author sets
    const validCreds = new Set(CREDIBILITY_OPTIONS.map((o) => o.value))
    const validSources = new Set(SOURCE_TYPE_OPTIONS.map((o) => o.value))
    const filterGen = gen.record({
      selectedTag: gen.oneOf(gen.constant(''), safeTextGen),
      selectedAuthor: gen.oneOf(gen.constant(''), safeTextGen),
      selectedCredibility: gen.oneOf(gen.constant(''), gen.constantFrom('high', 'medium', 'low'), safeTextGen),
      selectedSourceType: gen.oneOf(gen.constant(''), gen.constantFrom('bilibili', 'wechat', 'manual'), safeTextGen),
      tags: gen.array(safeTextGen, { minLength: 0, maxLength: 6 }),
      authors: gen.array(safeTextGen, { minLength: 0, maxLength: 6 }),
    })

    // When computing stale filter fields and clearing them
    // Then stale set matches membership exactly and re-validating sanitized state yields []
    assertProperty(
      filterGen,
      (sample) => {
        const values: KnowledgeViewFilterValues = {
          selectedTag: sample.selectedTag,
          selectedAuthor: sample.selectedAuthor,
          selectedCredibility: sample.selectedCredibility,
          selectedSourceType: sample.selectedSourceType,
        }
        const candidates = { tags: sample.tags, authors: sample.authors }
        const stale = staleFilterFields(values, candidates)

        expect(stale.includes('selectedTag')).toBe(values.selectedTag !== '' && !candidates.tags.includes(values.selectedTag))
        expect(stale.includes('selectedAuthor')).toBe(values.selectedAuthor !== '' && !candidates.authors.includes(values.selectedAuthor))
        expect(stale.includes('selectedCredibility')).toBe(values.selectedCredibility !== '' && !validCreds.has(values.selectedCredibility))
        expect(stale.includes('selectedSourceType')).toBe(values.selectedSourceType !== '' && !validSources.has(values.selectedSourceType))

        const sanitized = { ...values }
        for (const f of stale) sanitized[f] = ''
        expect(staleFilterFields(sanitized, candidates)).toEqual([])
      },
      { seed: 2561, runs: 100 },
    )
  })
})
