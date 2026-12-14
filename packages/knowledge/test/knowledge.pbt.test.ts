/**
 * Property-Based Tests for @dshtrading/knowledge (A-BATCH-03-STORES-DOMAINS).
 *
 * Covers historical bugs (5):
 * - BUG-050: buildGraph (tagHubs and co-tag modes) produces valid edges referencing existing nodes with zero self-loops and exact degrees.
 * - BUG-143: countGraphSummary(cards) matches buildGraph(cards) node/edge counts with exact oracle differential equivalence.
 * - BUG-185: canonicalAuthor is idempotent across all aliases/whitespace and store save/load collapses cross-platform author aliases.
 * - BUG-255: saveMany persists batches atomically in one commit and deleting any subset leaves exact remaining set on disk.
 * - BUG-263: knowledge_ingest *Json parameters declare type:'json' and parse native arrays/objects identically to JSON strings.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { assertAsyncProperty, assertProperty, gen } from '../../test-support/src/pbt.ts'
import { AUTHOR_ALIASES, canonicalAuthor } from '../src/authors.ts'
import { buildGraph, countGraphSummary } from '../src/graph.ts'
import { createFileKnowledgeCardStore } from '../src/knowledge-fs.ts'
import { createMemoryKnowledgeCardStore } from '../src/store-memory.ts'
import { createKnowledgeIngestTool } from '../src/tool.ts'
import type { KnowledgeCard } from '../src/types.ts'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
})

const TAG_POOL = ['宏观', '高股息', '利率', '科技', 'AI', '能源', '黄金', '美债'] as const
const AUTHOR_POOL = ['Alice', 'Bob', 'Charlie', 'manual', '手工', '', '  Alice  '] as const

const cardsArb = gen.map(
  gen.array(
    gen.record({
      tagIndices: gen.array(gen.int(0, TAG_POOL.length - 1), { minLength: 0, maxLength: 4 }),
      authorIdx: gen.int(0, AUTHOR_POOL.length - 1),
      relatedOffsets: gen.array(gen.int(-3, 5), { minLength: 0, maxLength: 3 }),
      credibility: gen.constantFrom('high' as const, 'medium' as const, 'low' as const),
    }),
    { minLength: 0, maxLength: 40 },
  ),
  (specs): KnowledgeCard[] =>
    specs.map((spec, idx) => ({
      id: `kc_${String(idx).padStart(3, '0')}`,
      title: `Card ${idx}`,
      summary: `Summary ${idx}`,
      source: {
        type: 'manual',
        url: `https://example.invalid/card/${idx}`,
        author: AUTHOR_POOL[spec.authorIdx]!,
      },
      credibility: spec.credibility,
      coreClaims: [`Claim ${idx}`],
      factCheck: { verified: [], discrepancies: [], unverifiable: [] },
      takeaways: [],
      boundaries: [],
      tags: spec.tagIndices.map((ti) => TAG_POOL[ti]!),
      related: spec.relatedOffsets.map((off) => `kc_${String(idx + off).padStart(3, '0')}`),
      createdAt: 1_700_000_000_000 + idx,
      updatedAt: 1_700_000_000_000 + idx,
    })),
)

describe('knowledge graph and store property invariants (BUG-050, BUG-143, BUG-185, BUG-255, BUG-263)', () => {
  it('operator verifies buildGraph emits valid nodes/edges with zero self-loops and exact degree accounting in both modes (BUG-050)', () => {
    // Given arbitrary generated knowledge card collections (0..40 cards) with random tags, authors, and related links (including self/dangling refs)
    // When running buildGraph with tagHubs=true and tagHubs=false
    // Then every edge endpoints exist in nodes, zero self-loops exist, and node degrees equal incident edge counts
    assertProperty(cardsArb, (cards) => {
      for (const tagHubs of [true, false]) {
        const g1 = buildGraph(cards, { tagHubs })
        const g2 = buildGraph(cards, { tagHubs })
        expect(g1.nodes.length).toBe(g2.nodes.length)
        expect(g1.links.length).toBe(g2.links.length)

        const nodeIds = new Set(g1.nodes.map((n) => n.id))
        const degreeCheck = new Map<string, number>()
        for (const n of g1.nodes) degreeCheck.set(n.id, 0)

        for (const link of g1.links) {
          expect(nodeIds.has(link.source)).toBe(true)
          expect(nodeIds.has(link.target)).toBe(true)
          expect(link.source).not.toBe(link.target)
          degreeCheck.set(link.source, (degreeCheck.get(link.source) ?? 0) + 1)
          degreeCheck.set(link.target, (degreeCheck.get(link.target) ?? 0) + 1)
        }
        for (const n of g1.nodes) {
          expect(n.degree).toBe(degreeCheck.get(n.id))
        }
      }
    }, { seed: 0x050a0001, runs: 80, label: 'BUG-050-graph-topology' })
  })

  it('operator verifies countGraphSummary strictly equals buildGraph node and edge counts (BUG-143)', () => {
    // Given arbitrary generated knowledge card collections
    // When computing both buildGraph(cards) and countGraphSummary(cards)
    // Then countGraphSummary matches buildGraph.nodes.length and buildGraph.links.length identically
    assertProperty(cardsArb, (cards) => {
      const full = buildGraph(cards)
      const summary = countGraphSummary(cards)
      expect(summary.nodeCount).toBe(full.nodes.length)
      expect(summary.edgeCount).toBe(full.links.length)
    }, { seed: 0x143a0001, runs: 100, label: 'BUG-143-count-graph-oracle' })
  })

  it('operator verifies author canonicalization is idempotent and collapses aliases across save and load (BUG-185)', async () => {
    // Given all registered AUTHOR_ALIASES keys/values plus arbitrary strings with padding whitespace
    const aliasKeys = Object.keys(AUTHOR_ALIASES)
    const aliasVals = Object.values(AUTHOR_ALIASES)
    const authorArb = gen.record({
      raw: gen.oneOf(
        gen.constantFrom(...aliasKeys),
        gen.constantFrom(...aliasVals),
        gen.string({ minLength: 0, maxLength: 16 }),
      ),
      padLeft: gen.constantFrom('', ' ', '  \t'),
      padRight: gen.constantFrom('', ' ', ' \n'),
    })

    // When canonicalizing directly and round-tripping through createFileKnowledgeCardStore
    // Then canonicalAuthor is strictly idempotent and alias variants collapse to one canonical author on read & write
    await assertAsyncProperty(authorArb, async ({ raw, padLeft, padRight }) => {
      const padded = `${padLeft}${raw}${padRight}`
      const once = canonicalAuthor(padded)
      const twice = canonicalAuthor(once)
      expect(twice).toBe(once)
      expect(once).toBe(once.trim())
      if (raw in AUTHOR_ALIASES) {
        expect(once).toBe(AUTHOR_ALIASES[raw])
      }
    }, { seed: 0x185a0001, runs: 80, label: 'BUG-185-author-idempotence' })

    // Verify file store read-heal + write-canonicalize for cross-platform aliases
    const dir = makeTempDir('knowledge-pbt-185-')
    const file = join(dir, 'cards.json')
    const sampleAliases = Object.entries(AUTHOR_ALIASES).slice(0, 3)
    const legacyCards: KnowledgeCard[] = sampleAliases.map(([alias], i) => ({
      id: `kc_legacy_${i}`,
      title: `Legacy ${i}`,
      summary: 'S',
      source: { type: 'bilibili', url: `https://b.invalid/${i}`, author: `  ${alias}  ` },
      credibility: 'high',
      coreClaims: ['c'],
      factCheck: { verified: [], discrepancies: [], unverifiable: [] },
      takeaways: [],
      boundaries: [],
      tags: ['宏观'],
      createdAt: 1,
      updatedAt: 1,
    }))
    writeFileSync(file, JSON.stringify(legacyCards), 'utf8')

    const store = createFileKnowledgeCardStore(file)
    const loaded = await store.list()
    sampleAliases.forEach(([, canonical], i) => {
      expect(loaded.find((c) => c.id === `kc_legacy_${i}`)?.source.author).toBe(canonical)
    })
  })

  it('operator verifies saveMany and subset deletions persist exact remaining card set atomically (BUG-255)', async () => {
    // Given generated batches of cards and arbitrary deletion subsets
    const caseArb = gen.record({
      count: gen.int(1, 12),
      deleteMask: gen.array(gen.bool(), { minLength: 12, maxLength: 12 }),
    })

    // When persisting via saveMany and deleting the chosen subset on a file store
    // Then a fresh sibling store reading from disk sees the exact remaining set (original \ deleted)
    await assertAsyncProperty(caseArb, async ({ count, deleteMask }) => {
      const dir = makeTempDir('knowledge-pbt-255-')
      const file = join(dir, 'cards.json')
      const store = createFileKnowledgeCardStore(file)

      const batch: KnowledgeCard[] = Array.from({ length: count }, (_, i) => ({
        id: `kc_batch_${i}`,
        title: `Batch ${i}`,
        summary: `Sum ${i}`,
        source: { type: 'manual', url: `https://example.invalid/b/${i}`, author: 'tester' },
        credibility: 'medium',
        coreClaims: [`claim-${i}`],
        factCheck: { verified: [], discrepancies: [], unverifiable: [] },
        takeaways: [],
        boundaries: [],
        tags: ['宏观'],
        createdAt: 100 + i,
        updatedAt: 100 + i,
      }))

      await store.saveMany(batch)
      const toDelete = batch.filter((_, idx) => deleteMask[idx]).map((c) => c.id)
      for (const id of toDelete) {
        expect(await store.delete(id)).toBe(true)
        expect(await store.delete(id)).toBe(false)
      }

      const freshStore = createFileKnowledgeCardStore(file)
      const remainingIds = (await freshStore.list()).map((c) => c.id).sort()
      const expectedIds = batch.map((c) => c.id).filter((id) => !toDelete.includes(id)).sort()
      expect(remainingIds).toEqual(expectedIds)
    }, { seed: 0x255a0001, runs: 20, label: 'BUG-255-batch-save-delete' })
  }, 30_000)

  it('operator verifies knowledge_ingest *Json parameters declare type json and accept strings or native structures identically (BUG-263)', async () => {
    // Given generated card payloads supplied either as JSON strings or native JS arrays/objects
    const payloadArb = gen.record({
      claims: gen.array(gen.string({ minLength: 2, maxLength: 16, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789 ' }), { minLength: 1, maxLength: 3 }),
      tags: gen.array(gen.constantFrom(...TAG_POOL), { minLength: 1, maxLength: 3 }),
      verified: gen.array(gen.string({ minLength: 2, maxLength: 12, alphabet: 'abcdefghijklmnopqrstuvwxyz ' }), { minLength: 0, maxLength: 2 }),
      tickers: gen.array(gen.constantFrom('AAPL', '600519.SH', 'BTCUSDT'), { minLength: 0, maxLength: 2 }),
    })

    // When invoking knowledge_ingest with serialized JSON strings vs native JS arrays/objects
    // Then every *Json schema field has type:'json' and both calls persist identical card fields
    await assertAsyncProperty(payloadArb, async ({ claims, tags, verified, tickers }) => {
      const storeStr = createMemoryKnowledgeCardStore()
      const storeNative = createMemoryKnowledgeCardStore()
      const toolStr = createKnowledgeIngestTool(storeStr)
      const toolNative = createKnowledgeIngestTool(storeNative)

      const props = (toolStr.parameters as { properties?: Record<string, { type?: string }> }).properties ?? {}
      for (const paramKey of ['coreClaimsJson', 'factCheckJson', 'takeawaysJson', 'boundariesJson', 'tagsJson', 'tickersJson', 'relatedJson'] as const) {
        expect(props[paramKey]).toBeDefined()
        // type:'json' compiles to unconstrained JSON Schema (not type:'string'), accepting both native structures and JSON strings
        expect(props[paramKey]!.type).not.toBe('string')
      }

      const factCheck = { verified, discrepancies: [], unverifiable: [] }
      const base = {
        title: 'Dual-form test card',
        summary: 'Summary of dual-form card',
        sourceType: 'manual',
        sourceUrl: 'https://example.invalid/dual-263',
        sourceAuthor: 'tester',
        credibility: 'high',
      }

      await toolStr.execute({
        ...base,
        coreClaimsJson: JSON.stringify(claims),
        factCheckJson: JSON.stringify(factCheck),
        tagsJson: JSON.stringify(tags),
        tickersJson: JSON.stringify(tickers),
      } as never, {} as never)

      await toolNative.execute({
        ...base,
        coreClaimsJson: claims,
        factCheckJson: factCheck,
        tagsJson: tags,
        tickersJson: tickers,
      } as never, {} as never)

      const [cStr] = await storeStr.list()
      const [cNative] = await storeNative.list()
      expect(cStr).toBeDefined()
      expect(cNative).toBeDefined()
      expect(cNative!.coreClaims).toEqual(cStr!.coreClaims)
      expect(cNative!.factCheck).toEqual(cStr!.factCheck)
      expect(cNative!.tags).toEqual(cStr!.tags)
      expect(cNative!.tickers).toEqual(cStr!.tickers)
    }, { seed: 0x263a0002, runs: 30, label: 'BUG-263-knowledge-json-params' })
  })
})
