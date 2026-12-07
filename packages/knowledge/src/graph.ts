/**
 * 知识图谱构建纯函数（对齐 docs/design/knowledge-graph.md §3）。
 *
 * 接收卡片集合，输出解耦的图结构 { nodes, links }。
 * 孤立节点保留（度为 0），多 tag 共享边合并并累加 weight；
 * tagHubs 模式为 Obsidian 式标签 hub 图；countGraphSummary 仅产出规模数字。
 */
import type {
  BuildGraphOptions,
  KnowledgeCard,
  KnowledgeGraphData,
  KnowledgeGraphLink,
  KnowledgeGraphNode,
} from './types.ts'

const BITSET_MAX_NODES = 16_384

function popcount32(x: number): number {
  x = x - ((x >>> 1) & 0x55555555)
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333)
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24
}

/** 退化输入含重复 card.id 时按唯一 id 建映射并去重边（保留输入节点顺序）。 */
function buildGraphDeduplicated(
  cards: readonly KnowledgeCard[],
  opts: { coTag: boolean; coAuthor: boolean; tagHubs: boolean },
): KnowledgeGraphData {
  const cardMap = new Map<string, KnowledgeCard>()
  for (const c of cards) cardMap.set(c.id, c)
  const linkMap = new Map<string, KnowledgeGraphLink>()
  const addLink = (a: string, b: string, kind: KnowledgeGraphLink['kind'], weight: number, ordered = false): void => {
    const source = ordered ? a : (a < b ? a : b)
    const target = ordered ? b : (a < b ? b : a)
    const key = `${kind}:${a < b ? a : b}:${a < b ? b : a}`
    if (kind !== 'related' || !linkMap.has(key)) linkMap.set(key, { source, target, kind, weight })
  }
  for (const card of cards) {
    if (Array.isArray(card.related)) {
      for (const tid of card.related) if (cardMap.has(tid) && tid !== card.id) addLink(card.id, tid, 'related', 2)
    }
    if (opts.tagHubs) {
      const seen = new Set<string>()
      for (const tag of card.tags) {
        const name = (tag ?? '').trim()
        if (!name || seen.has(name)) continue
        seen.add(name)
        addLink(card.id, 'tag:' + name, 'tag-hub', 1, true)
      }
    }
  }
  if (!opts.tagHubs) {
    for (let i = 0; i < cards.length; i++) {
      const a = cards[i]!
      const tagsA = opts.coTag ? new Set(a.tags) : null
      const authorA = opts.coAuthor ? a.source.author.trim() : ''
      const validAuthor = authorA !== '' && authorA !== 'manual' && authorA !== '手工'
      for (let j = i + 1; j < cards.length; j++) {
        const b = cards[j]!
        if (tagsA !== null) {
          let shared = 0
          for (const t of b.tags) if (tagsA.has(t)) shared++
          if (shared > 0) addLink(a.id, b.id, 'co-tag', shared)
        }
        if (validAuthor && authorA === b.source.author.trim()) addLink(a.id, b.id, 'co-author', 1)
      }
    }
  }
  const links = Array.from(linkMap.values())
  const deg = new Map<string, number>()
  for (const c of cards) deg.set(c.id, 0)
  for (const l of links) {
    deg.set(l.source, (deg.get(l.source) ?? 0) + 1)
    deg.set(l.target, (deg.get(l.target) ?? 0) + 1)
  }
  const nodes: KnowledgeGraphNode[] = cards.map(card => ({
    id: card.id, label: card.title, cluster: card.tags[0] ?? '未分类', credibility: card.credibility,
    degree: deg.get(card.id) ?? 0, ...(opts.tagHubs ? { type: 'card' as const } : {}), raw: card,
  }))
  if (opts.tagHubs) {
    for (const [id, degree] of deg) {
      if (id.startsWith('tag:')) {
        nodes.push({ id, label: id.slice(4), cluster: id.slice(4), credibility: 'medium', degree, type: 'tag' })
      }
    }
  }
  return { nodes, links }
}

export function buildGraph(
  cards: readonly KnowledgeCard[],
  options: BuildGraphOptions = {},
): KnowledgeGraphData {
  const { coTag = true, coAuthor = true, tagHubs = false } = options
  if (!cards || cards.length === 0) return { nodes: [], links: [] }

  const n = cards.length
  const idToIdx = new Map<string, number>()
  const ids = new Array<string>(n)
  for (let i = 0; i < n; i++) {
    const id = cards[i]!.id
    ids[i] = id
    idToIdx.set(id, i)
  }
  if (idToIdx.size !== n) return buildGraphDeduplicated(cards, { coTag, coAuthor, tagHubs })

  const links: KnowledgeGraphLink[] = []
  const degrees = new Int32Array(n)
  const relatedSeen = new Set<number>()

  const pushRelated = (i: number, related: readonly string[] | undefined): void => {
    if (!Array.isArray(related) || related.length === 0) return
    const idA = ids[i]!
    for (let r = 0; r < related.length; r++) {
      const targetId = related[r]!
      const j = idToIdx.get(targetId)
      if (j === undefined || j === i) continue
      const pairKey = (i < j ? i : j) * n + (i < j ? j : i)
      if (relatedSeen.has(pairKey)) continue
      relatedSeen.add(pairKey)
      links.push({ source: idA < targetId ? idA : targetId, target: idA < targetId ? targetId : idA, kind: 'related', weight: 2 })
      degrees[i]! += 1
      degrees[j]! += 1
    }
  }

  // 0. Obsidian 式标签 hub 模式（零字符串 linkKey）
  if (tagHubs) {
    const hubIdToIdx = new Map<string, number>()
    const hubNames: string[] = []
    const hubIds: string[] = []
    const hubDegrees: number[] = []
    const trimmedTags: string[] = []

    for (let i = 0; i < n; i++) {
      const card = cards[i]!
      const idA = ids[i]!
      pushRelated(i, card.related)
      const tags = card.tags
      trimmedTags.length = 0
      for (let t = 0; t < tags.length; t++) {
        const raw = tags[t]
        const name = raw ? raw.trim() : ''
        if (!name) continue
        let dup = false
        for (let k = 0; k < trimmedTags.length; k++) if (trimmedTags[k] === name) { dup = true; break }
        if (dup) continue
        trimmedTags.push(name)
        let hIdx = hubIdToIdx.get(name)
        let hubId: string
        if (hIdx === undefined) {
          hIdx = hubNames.length
          hubId = 'tag:' + name
          hubIdToIdx.set(name, hIdx)
          hubNames.push(name)
          hubIds.push(hubId)
          hubDegrees.push(0)
        } else {
          hubId = hubIds[hIdx]!
        }
        links.push({ source: idA, target: hubId, kind: 'tag-hub', weight: 1 })
        degrees[i]! += 1
        hubDegrees[hIdx]! += 1
      }
    }

    const nodes = new Array<KnowledgeGraphNode>(n + hubNames.length)
    for (let i = 0; i < n; i++) {
      const card = cards[i]!
      nodes[i] = {
        id: ids[i]!, label: card.title, cluster: card.tags[0] ?? '未分类',
        credibility: card.credibility, degree: degrees[i]!, type: 'card', raw: card,
      }
    }
    for (let h = 0; h < hubNames.length; h++) {
      const name = hubNames[h]!
      nodes[n + h] = { id: hubIds[h]!, label: name, cluster: name, credibility: 'medium', degree: hubDegrees[h]!, type: 'tag' }
    }
    return { nodes, links }
  }

  let idsSorted = true
  for (let i = 1; i < n; i++) {
    if (!(ids[i - 1]! < ids[i]!)) { idsSorted = false; break }
  }

  // 1. 显式 related 关联边
  for (let i = 0; i < n; i++) pushRelated(i, cards[i]!.related)

  // 2. 共享 tag (co-tag) 关联边：倒排索引 + 游标前推 + L1 紧凑累加器
  if (coTag) {
    const tagList: number[][] = []
    const tagToId = new Map<string, number>()
    const cardUniqueTagIds = new Array<number[]>(n)
    for (let i = 0; i < n; i++) {
      const tags = cards[i]!.tags
      const uniqueIds: number[] = []
      for (let t = 0; t < tags.length; t++) {
        const tag = tags[t]!
        let tid = tagToId.get(tag)
        if (tid === undefined) {
          tid = tagList.length
          tagToId.set(tag, tid)
          tagList.push([i])
          uniqueIds.push(tid)
        } else {
          let dup = false
          for (let u = 0; u < uniqueIds.length; u++) if (uniqueIds[u] === tid) { dup = true; break }
          if (!dup) {
            tagList[tid]!.push(i)
            uniqueIds.push(tid)
          }
        }
      }
      cardUniqueTagIds[i] = uniqueIds
    }
    const cursors = new Int32Array(tagList.length)
    const counts = new Uint16Array(n)
    const touched = new Int32Array(n)
    for (let i = 0; i < n; i++) {
      const uniqueIds = cardUniqueTagIds[i]!
      if (uniqueIds.length === 0) continue
      let touchedLen = 0
      for (let u = 0; u < uniqueIds.length; u++) {
        const tid = uniqueIds[u]!
        const posting = tagList[tid]!
        let c = cursors[tid]!
        while (c < posting.length && posting[c]! <= i) c++
        cursors[tid] = c
        for (let k = c; k < posting.length; k++) {
          const j = posting[k]!
          const prev = counts[j]!
          if (prev === 0) touched[touchedLen++] = j
          counts[j] = prev + 1
        }
      }
      if (touchedLen === 0) continue
      const idA = ids[i]!
      let degI = degrees[i]!
      for (let k = 0; k < touchedLen; k++) {
        const j = touched[k]!
        const weight = counts[j]!
        counts[j] = 0
        const idB = ids[j]!
        if (idsSorted || idA < idB) links.push({ source: idA, target: idB, kind: 'co-tag', weight })
        else links.push({ source: idB, target: idA, kind: 'co-tag', weight })
        degI += 1
        degrees[j]! += 1
      }
      degrees[i] = degI
    }
  }

  // 3. 同作者 (co-author) 关联边：O(N) 一次 trim 分组
  if (coAuthor) {
    const byAuthor = new Map<string, number[]>()
    for (let i = 0; i < n; i++) {
      const author = cards[i]!.source.author.trim()
      if (!author || author === 'manual' || author === '手工') continue
      const group = byAuthor.get(author)
      if (group === undefined) byAuthor.set(author, [i])
      else group.push(i)
    }
    for (const members of byAuthor.values()) {
      for (let a = 0; a < members.length; a++) {
        const i = members[a]!
        const idA = ids[i]!
        let degI = degrees[i]!
        for (let b = a + 1; b < members.length; b++) {
          const j = members[b]!
          const idB = ids[j]!
          if (idsSorted || idA < idB) links.push({ source: idA, target: idB, kind: 'co-author', weight: 1 })
          else links.push({ source: idB, target: idA, kind: 'co-author', weight: 1 })
          degI += 1
          degrees[j]! += 1
        }
        degrees[i] = degI
      }
    }
  }

  const nodes = new Array<KnowledgeGraphNode>(n)
  for (let i = 0; i < n; i++) {
    const card = cards[i]!
    nodes[i] = {
      id: ids[i]!, label: card.title, cluster: card.tags[0] ?? '未分类',
      credibility: card.credibility, degree: degrees[i]!, raw: card,
    }
  }
  return { nodes, links }
}

/** 只计数的图概要（knowledge_graph 工具专用）：标签位图 + SWAR popcount，与 buildGraph 严格同值。 */
export function countGraphSummary(cards: readonly KnowledgeCard[]): { nodeCount: number; edgeCount: number } {
  if (!cards || cards.length === 0) return { nodeCount: 0, edgeCount: 0 }
  const n = cards.length
  const idToIdx = new Map<string, number>()
  let uniqueCount = 0
  for (let i = 0; i < n; i++) {
    const id = cards[i]!.id
    if (!idToIdx.has(id)) idToIdx.set(id, uniqueCount++)
  }
  const allUnique = uniqueCount === n

  const related = new Set<number>()
  const byAuthor = new Map<string, number>()
  for (let i = 0; i < n; i++) {
    const card = cards[i]!
    const rel = card.related
    if (Array.isArray(rel) && rel.length > 0) {
      const idxA = allUnique ? i : idToIdx.get(card.id)!
      for (let r = 0; r < rel.length; r++) {
        const idxB = idToIdx.get(rel[r]!)
        if (idxB === undefined || idxB === idxA) continue
        related.add((idxA < idxB ? idxA : idxB) * uniqueCount + (idxA < idxB ? idxB : idxA))
      }
    }
    const author = card.source.author.trim()
    if (author && author !== 'manual' && author !== '手工') {
      byAuthor.set(author, (byAuthor.get(author) ?? 0) + 1)
    }
  }

  let coTagCount = 0
  if (uniqueCount <= BITSET_MAX_NODES) {
    const words = (uniqueCount + 31) >>> 5
    const tagBits = new Map<string, Uint32Array>()
    const cardBitsets = Array.from({ length: uniqueCount }, (): Uint32Array[] => [])
    for (let i = 0; i < n; i++) {
      const card = cards[i]!
      const idx = allUnique ? i : idToIdx.get(card.id)!
      const word = idx >>> 5
      const bit = 1 << (idx & 31)
      const list = cardBitsets[idx]!
      for (let t = 0; t < card.tags.length; t++) {
        const tag = card.tags[t]!
        let bits = tagBits.get(tag)
        if (bits === undefined) { bits = new Uint32Array(words); tagBits.set(tag, bits) }
        if ((bits[word]! & bit) === 0) { bits[word] = bits[word]! | bit; list.push(bits) }
      }
    }
    const row = new Uint32Array(words)
    for (let i = 0; i < uniqueCount; i++) {
      const list = cardBitsets[i]!
      if (list.length === 0) continue
      const startW = i >>> 5
      let src: Uint32Array
      if (list.length === 1) {
        src = list[0]!
      } else {
        const b0 = list[0]!
        for (let w = startW; w < words; w++) row[w] = b0[w]!
        for (let k = 1; k < list.length; k++) {
          const bk = list[k]!
          for (let w = startW; w < words; w++) row[w] = row[w]! | bk[w]!
        }
        src = row
      }
      const bitPos = i & 31
      if (bitPos < 31) {
        const masked = src[startW]! & (~0 << (bitPos + 1))
        if (masked !== 0) coTagCount += popcount32(masked)
      }
      for (let w = startW + 1; w < words; w++) {
        const v = src[w]!
        if (v !== 0) coTagCount += popcount32(v)
      }
    }
  } else {
    const byTag = new Map<string, number[]>()
    for (let i = 0; i < n; i++) {
      const idx = allUnique ? i : idToIdx.get(cards[i]!.id)!
      for (const tag of new Set(cards[i]!.tags)) {
        const members = byTag.get(tag)
        if (members === undefined) byTag.set(tag, [idx])
        else members.push(idx)
      }
    }
    const pairs = new Set<number>()
    for (const members of byTag.values()) {
      for (let i = 0; i < members.length; i++) {
        const a = members[i]!
        for (let j = i + 1; j < members.length; j++) {
          const b = members[j]!
          if (a !== b) pairs.add((a < b ? a : b) * uniqueCount + (a < b ? b : a))
        }
      }
    }
    coTagCount = pairs.size
  }

  let coAuthor = 0
  for (const k of byAuthor.values()) coAuthor += (k * (k - 1)) / 2
  return { nodeCount: n, edgeCount: related.size + coTagCount + coAuthor }
}
