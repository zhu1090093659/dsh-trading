/**
 * 知识库检索索引与存储版本快照（内部模块）：
 * 预小写字段、预解析时间戳、按 updatedAt 降序预排、惰性 2-gram 倒排索引与 score ∈ [1..11] 桶聚合。
 */
import type { KnowledgeCard, KnowledgeCardStore } from './types.ts'

export interface StoreSnapshot {
  readonly version: number
  readonly cards: readonly KnowledgeCard[]
}

export const KNOWLEDGE_STORE_SNAPSHOT = Symbol('dsh.knowledge.storeSnapshot')

export interface SnapshotCapableKnowledgeStore extends KnowledgeCardStore {
  [KNOWLEDGE_STORE_SNAPSHOT]?: () => Promise<StoreSnapshot>
}

interface PreparedCard {
  readonly card: KnowledgeCard
  readonly titleLower: string
  readonly summaryLower: string
  readonly authorLower: string
  readonly clusterLower: string
  readonly tagsLower: readonly string[]
  readonly claimsLower: readonly string[]
  readonly tagsJoined: string
  readonly claimsJoined: string
  readonly updatedAtMs: number
  readonly publishedAtMs: number
  readonly rawTitle: string
  readonly rawSummary: string
  readonly rawAuthor: string
  readonly rawUpdatedAt: string
  readonly rawPublishedAt: string | undefined
  readonly rawTags: readonly string[]
  readonly rawClaims: readonly string[]
}

interface CorpusSearchIndex {
  readonly docs: readonly PreparedCard[]
  readonly hasNaNUpdatedAt: boolean
  gramMap: Map<string, number[]> | null
}

const BIGRAM_MIN_DOCS = 32
const cardDocCache = new WeakMap<KnowledgeCard, PreparedCard>()
const storeIndexCache = new WeakMap<KnowledgeCardStore, { version: number; index: CorpusSearchIndex }>()

function prepareCard(card: KnowledgeCard): PreparedCard {
  const cached = cardDocCache.get(card)
  if (
    cached !== undefined
    && cached.rawTitle === card.title
    && cached.rawSummary === card.summary
    && cached.rawAuthor === card.source.author
    && cached.rawUpdatedAt === card.updatedAt
    && cached.rawPublishedAt === card.source.publishedAt
    && cached.rawTags === card.tags
    && cached.rawClaims === card.coreClaims
  ) {
    return cached
  }
  const tagsLower = card.tags.map(t => t.toLowerCase())
  const claimsLower = card.coreClaims.map(c => c.toLowerCase())
  const doc: PreparedCard = {
    card,
    titleLower: card.title.toLowerCase(),
    summaryLower: card.summary.toLowerCase(),
    authorLower: card.source.author.toLowerCase(),
    clusterLower: (card.tags[0] ?? '').trim().toLowerCase(),
    tagsLower,
    claimsLower,
    tagsJoined: tagsLower.join('\0'),
    claimsJoined: claimsLower.join('\0'),
    updatedAtMs: Date.parse(card.updatedAt),
    publishedAtMs: card.source.publishedAt === undefined ? Number.NaN : Date.parse(card.source.publishedAt),
    rawTitle: card.title,
    rawSummary: card.summary,
    rawAuthor: card.source.author,
    rawUpdatedAt: card.updatedAt,
    rawPublishedAt: card.source.publishedAt,
    rawTags: card.tags,
    rawClaims: card.coreClaims,
  }
  cardDocCache.set(card, doc)
  return doc
}

function buildCorpusIndex(cards: readonly KnowledgeCard[]): CorpusSearchIndex {
  const docs = new Array<PreparedCard>(cards.length)
  let hasNaNUpdatedAt = false
  for (let i = 0; i < cards.length; i++) {
    const doc = prepareCard(cards[i]!)
    docs[i] = doc
    if (doc.updatedAtMs !== doc.updatedAtMs) hasNaNUpdatedAt = true
  }
  if (!hasNaNUpdatedAt && docs.length > 1) docs.sort((a, b) => b.updatedAtMs - a.updatedAtMs)
  return { docs, hasNaNUpdatedAt, gramMap: null }
}

function indexText(text: string, docIdx: number, gramMap: Map<string, number[]>): void {
  for (let i = 0, end = text.length - 1; i < end; i++) {
    const gram = text.slice(i, i + 2)
    const list = gramMap.get(gram)
    if (list === undefined) gramMap.set(gram, [docIdx])
    else if (list[list.length - 1] !== docIdx) list.push(docIdx)
  }
}

function selectCandidates(index: CorpusSearchIndex, queryLower: string): readonly number[] | null {
  if (queryLower.length < 2 || index.docs.length < BIGRAM_MIN_DOCS) return null
  let gramMap = index.gramMap
  if (gramMap === null) {
    gramMap = new Map<string, number[]>()
    for (let i = 0; i < index.docs.length; i++) {
      const d = index.docs[i]!
      indexText(d.titleLower, i, gramMap)
      indexText(d.summaryLower, i, gramMap)
      indexText(d.authorLower, i, gramMap)
      for (const t of d.tagsLower) indexText(t, i, gramMap)
      for (const c of d.claimsLower) indexText(c, i, gramMap)
    }
    index.gramMap = gramMap
  }
  let shortest: number[] | undefined
  let second: number[] | undefined
  for (let i = 0; i < queryLower.length - 1; i++) {
    const list = gramMap.get(queryLower.slice(i, i + 2))
    if (list === undefined) return []
    if (shortest === undefined || list.length < shortest.length) { second = shortest; shortest = list }
    else if (second === undefined || list.length < second.length) second = list
  }
  if (shortest === undefined) return []
  if (second !== undefined && shortest.length > 32) {
    const out: number[] = []
    for (let i = 0, j = 0; i < shortest.length && j < second.length;) {
      const va = shortest[i]!, vb = second[j]!
      if (va === vb) { out.push(va); i++; j++ } else if (va < vb) i++; else j++
    }
    return out
  }
  return shortest
}

export interface KnowledgeSearchQuery {
  readonly queryLower: string
  readonly authorLower: string
  readonly rawTags: readonly string[]
  readonly targetCluster: string
  readonly targetSourceType: string | undefined
  readonly targetCredibility: string | undefined
  readonly updatedAfterMs: number | undefined
  readonly publishedAfterMs: number | undefined
  readonly effectiveLimit: number
}

function matchesFilters(doc: PreparedCard, q: KnowledgeSearchQuery): boolean {
  const card = doc.card
  if (q.targetSourceType && card.source.type !== q.targetSourceType) return false
  if (q.targetCredibility && card.credibility !== q.targetCredibility) return false
  if (q.updatedAfterMs !== undefined && (doc.updatedAtMs !== doc.updatedAtMs || doc.updatedAtMs < q.updatedAfterMs)) return false
  if (q.publishedAfterMs !== undefined && (doc.publishedAtMs !== doc.publishedAtMs || doc.publishedAtMs < q.publishedAfterMs)) return false
  if (q.targetCluster && doc.clusterLower !== q.targetCluster) return false
  if (q.authorLower && !doc.authorLower.includes(q.authorLower)) return false
  if (q.rawTags.length > 0 && !q.rawTags.some(t => doc.tagsLower.includes(t))) return false
  return true
}

function scoreDoc(doc: PreparedCard, queryLower: string, useJoined: boolean): number {
  let score = 0
  if (useJoined ? doc.tagsJoined.includes(queryLower) : doc.tagsLower.some(t => t.includes(queryLower))) score += 4
  if (doc.titleLower.includes(queryLower)) score += 3
  if (useJoined ? doc.claimsJoined.includes(queryLower) : doc.claimsLower.some(c => c.includes(queryLower))) score += 2
  if (doc.summaryLower.includes(queryLower)) score += 1
  if (doc.authorLower.includes(queryLower)) score += 1
  return score
}

export async function searchKnowledgeStore(
  store: KnowledgeCardStore,
  q: KnowledgeSearchQuery,
): Promise<{ readonly matchedCount: number; readonly results: KnowledgeCard[] }> {
  const snapFn = (store as SnapshotCapableKnowledgeStore)[KNOWLEDGE_STORE_SNAPSHOT]
  let index: CorpusSearchIndex
  if (typeof snapFn === 'function') {
    const snap = await snapFn()
    const cached = storeIndexCache.get(store)
    if (cached !== undefined && cached.version === snap.version) index = cached.index
    else { index = buildCorpusIndex(snap.cards); storeIndexCache.set(store, { version: snap.version, index }) }
  } else {
    index = buildCorpusIndex(await store.list())
  }

  const { docs } = index
  const { queryLower, effectiveLimit } = q
  const hasQuery = queryLower.length > 0
  const candidates = hasQuery ? selectCandidates(index, queryLower) : null
  if (candidates !== null && candidates.length === 0) return { matchedCount: 0, results: [] }

  const totalScan = candidates !== null ? candidates.length : docs.length
  const useJoined = !queryLower.includes('\0')

  if (index.hasNaNUpdatedAt) {
    const scored: Array<{ card: KnowledgeCard; score: number; updatedAtMs: number }> = []
    for (let k = 0; k < totalScan; k++) {
      const doc = docs[candidates !== null ? candidates[k]! : k]!
      if (!matchesFilters(doc, q)) continue
      const score = hasQuery ? scoreDoc(doc, queryLower, useJoined) : 0
      if (hasQuery && score === 0) continue
      scored.push({ card: doc.card, score, updatedAtMs: doc.updatedAtMs })
    }
    scored.sort((a, b) => b.score - a.score || b.updatedAtMs - a.updatedAtMs)
    return { matchedCount: scored.length, results: scored.slice(0, effectiveLimit).map(s => s.card) }
  }

  if (!hasQuery) {
    let matchedCount = 0
    const results: KnowledgeCard[] = []
    for (let k = 0; k < totalScan; k++) {
      const doc = docs[k]!
      if (!matchesFilters(doc, q)) continue
      matchedCount += 1
      if (results.length < effectiveLimit) results.push(doc.card)
    }
    return { matchedCount, results }
  }

  const buckets: Array<KnowledgeCard[] | undefined> = new Array(12)
  let matchedCount = 0
  const unfiltered = !q.targetSourceType && !q.targetCredibility && q.updatedAfterMs === undefined
    && q.publishedAfterMs === undefined && !q.targetCluster && !q.authorLower && q.rawTags.length === 0

  for (let k = 0; k < totalScan; k++) {
    const doc = docs[candidates !== null ? candidates[k]! : k]!
    if (!unfiltered && !matchesFilters(doc, q)) continue
    let score = 0
    if (useJoined) {
      if (doc.tagsJoined.includes(queryLower)) score += 4
      if (doc.titleLower.includes(queryLower)) score += 3
      if (doc.claimsJoined.includes(queryLower)) score += 2
      if (doc.summaryLower.includes(queryLower)) score += 1
      if (doc.authorLower.includes(queryLower)) score += 1
    } else {
      score = scoreDoc(doc, queryLower, false)
    }
    if (score === 0) continue
    matchedCount += 1
    const bucket = buckets[score]
    if (bucket === undefined) buckets[score] = [doc.card]
    else if (bucket.length < effectiveLimit) bucket.push(doc.card)
  }

  const results: KnowledgeCard[] = []
  for (let s = 11; s >= 1 && results.length < effectiveLimit; s--) {
    const bucket = buckets[s]
    if (bucket === undefined) continue
    for (let i = 0; i < bucket.length && results.length < effectiveLimit; i++) results.push(bucket[i]!)
  }
  return { matchedCount, results }
}
