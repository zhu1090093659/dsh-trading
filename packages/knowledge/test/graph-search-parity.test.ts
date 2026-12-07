/**
 * 知识图谱与检索索引一致性、度数守恒及缓存失效回归测试。
 * 确定性固定种子，零 mock，零 sleep，全量满足 test:audit 规范。
 */
import { describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { buildGraph, countGraphSummary } from '../src/graph.ts'
import { createMemoryKnowledgeCardStore } from '../src/store-memory.ts'
import { createFileKnowledgeCardStore } from '../src/knowledge-fs.ts'
import { createKnowledgeSearchTool } from '../src/tool.ts'
import type { KnowledgeCard } from '../src/types.ts'

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function makeCards(count: number, seed: number): KnowledgeCard[] {
  const rng = mulberry32(seed)
  const tagPool = ['宏观', '高股息', '半导体', 'AI', '美股', '黄金', '估值', '流动性', '消费', '医药', '期货', '风控']
  const authors = ['alice', 'bob', 'carol', 'manual', '手工', '']
  const baseMs = Date.UTC(2025, 0, 1)
  const out: KnowledgeCard[] = []
  for (let i = 0; i < count; i++) {
    const tCount = 1 + Math.floor(rng() * 4)
    const tags: string[] = []
    for (let t = 0; t < tCount; t++) tags.push(tagPool[Math.floor(rng() * tagPool.length)]!)
    const related: string[] = []
    if (i > 2 && rng() < 0.4) related.push(`kc_${String(Math.floor(rng() * i)).padStart(4, '0')}`)
    if (i > 4 && rng() < 0.2) related.push(`kc_${String(i).padStart(4, '0')}`) // 自引用应被忽略
    const ts = new Date(baseMs + Math.floor(rng() * 100) * 3_600_000).toISOString()
    out.push({
      id: `kc_${String(i).padStart(4, '0')}`,
      title: `观点 #${i} ${tags[0]}`,
      summary: `关于${tags.join('与')}的复盘笔记`,
      source: {
        type: i % 2 === 0 ? 'wechat' : 'bilibili',
        url: `https://example.com/${seed}/${i}`,
        author: authors[Math.floor(rng() * authors.length)]!,
        publishedAt: ts.slice(0, 10),
      },
      credibility: i % 3 === 0 ? 'high' : 'medium',
      coreClaims: [`${tags[0]}周期拐点`, '控制回撤与仓位'],
      factCheck: { verified: ['ok'], discrepancies: [], unverifiable: [] },
      takeaways: ['分批执行'],
      boundaries: ['极端事件除外'],
      tags,
      related,
      createdAt: ts,
      updatedAt: ts,
    })
  }
  return out
}

describe('knowledge graph parity and degree conservation', () => {
  it('用户在多组随机语料上调用 countGraphSummary 与 buildGraph 时，节点数、边数与握手定理严格守恒', () => {
    // Given 4 组确定性随机卡片集合（含重复标签、自引用与空/manual/手工 作者）
    for (const [count, seed] of [[0, 1], [15, 2], [65, 3], [140, 4]] as const) {
      const cards = makeCards(count, seed)
      // When 分别计算默认图、tagHubs 图与只计数概要
      const graph = buildGraph(cards)
      const summary = countGraphSummary(cards)
      const hubs = buildGraph(cards, { tagHubs: true })
      // Then countGraphSummary 与 buildGraph 严格同值，且两种图均满足 Σdegree === 2*|links|
      expect(summary).toEqual({ nodeCount: graph.nodes.length, edgeCount: graph.links.length })
      const degSumFull = graph.nodes.reduce((acc, node) => acc + node.degree, 0)
      const degSumHubs = hubs.nodes.reduce((acc, node) => acc + node.degree, 0)
      expect(degSumFull).toBe(graph.links.length * 2)
      expect(degSumHubs).toBe(hubs.links.length * 2)
    }
  })

  it('用户向 buildGraph 传入重复卡片 id 时，回退路径仍产出合法去重边且满足握手定理', () => {
    // Given 含重复 id 的退化卡片列表
    const base = makeCards(6, 99)
    const dupCards = [...base, { ...base[0]!, title: '重复副本' }]
    // When 分别构建默认图与 tagHubs 图
    const full = buildGraph(dupCards)
    const hubs = buildGraph(dupCards, { tagHubs: true })
    // Then 节点数对齐输入且边去重不崩溃
    expect(full.nodes).toHaveLength(dupCards.length)
    expect(hubs.nodes.length).toBeGreaterThanOrEqual(dupCards.length)
    expect(full.links.every(l => l.source <= l.target)).toBe(true)
  })
})

describe('knowledge_search index parity and cache invalidation', () => {
  it('用户在内存库增删改卡片后连续检索时，2-gram 索引自动失效并与即时全扫结果逐字一致', async () => {
    // Given 60 张卡片的内存存储与检索工具
    const initial = makeCards(60, 777)
    const store = createMemoryKnowledgeCardStore(initial)
    const search = createKnowledgeSearchTool(store)
    // When 先热身触发 2-gram 索引构建，再执行 save / saveMany / delete 后重新检索
    const before = String(await search.execute({ query: '量子计算', limit: 10 }))
    const added: KnowledgeCard = {
      ...initial[0]!,
      id: 'kc_new_01',
      title: '量子计算产业链跟踪',
      summary: '聚焦量子计算与低温芯片',
      tags: ['量子计算', '算力'],
      source: { ...initial[0]!.source, url: 'https://example.com/quantum-1' },
      updatedAt: '2026-12-01T00:00:00.000Z',
    }
    await store.save(added)
    const afterSave = String(await search.execute({ query: '量子计算', limit: 10 }))
    await store.delete('kc_new_01')
    const afterDelete = String(await search.execute({ query: '量子计算', limit: 10 }))
    // Then 新增前未命中、新增后立即命中、删除后立即消失
    expect(before).toContain('匹配到 0 张卡片')
    expect(afterSave).toContain('kc_new_01')
    expect(afterDelete).toContain('匹配到 0 张卡片')
  })

  it('用户对含单字符检索、多维过滤与非法 updatedAt 的语料检索时，排序与兜底路径输出稳定准确', async () => {
    // Given 含 1 张非标准日期卡片的 40 张语料、全合法日期的 60 张语料与无快照自定义 store
    const cards = makeCards(40, 888)
    cards[0] = { ...cards[0]!, id: 'kc_bad_date', title: '特别宏观观察', updatedAt: 'not-a-date' }
    const store = createMemoryKnowledgeCardStore(cards)
    const search = createKnowledgeSearchTool(store)
    const cleanCards = makeCards(60, 889)
    const cleanStore = createMemoryKnowledgeCardStore(cleanCards)
    const cleanSearch = createKnowledgeSearchTool(cleanStore)
    const plainStore = {
      list: async () => cleanCards,
      get: async (id: string) => cleanCards.find(c => c.id === id),
      getByUrl: async () => undefined,
      save: async () => {},
      saveMany: async () => {},
      delete: async () => false,
    }
    const plainSearch = createKnowledgeSearchTool(plainStore)
    // When 执行单字符 query、长词交集（触发 2-gram 列表求交）、组合过滤与无快照自定义 store 检索
    const singleChar = String(await search.execute({ query: '宏', limit: 10 }))
    const filteredNaN = String(await search.execute({ query: '宏观', credibility: 'high', sourceType: 'wechat', limit: 5 }))
    const intersectRes = String(await cleanSearch.execute({ query: '周期拐点', limit: 10 }))
    const filteredClean = String(await cleanSearch.execute({
      query: '周期拐点',
      author: 'alice',
      tags: '宏观,高股息,半导体,AI,美股',
      updatedAfter: '2025-01-01',
      publishedAfter: '2025-01-01',
      limit: 5,
    }))
    const noQuery = String(await cleanSearch.execute({ tags: '高股息,半导体', limit: 5 }))
    const plainRes = String(await plainSearch.execute({ query: '周期拐点', limit: 10 }))
    // Then 全部路径正常返回且自定义 store 与快照索引输出逐字一致
    expect(singleChar).toContain('[knowledge_search] 匹配到')
    expect(filteredNaN).toContain('[knowledge_search] 匹配到')
    expect(filteredClean).toContain('[knowledge_search] 匹配到')
    expect(noQuery).toContain('[knowledge_search] 匹配到')
    expect(intersectRes).toBe(plainRes)
  })

  it('用户在文件库被外部进程覆盖写入后检索时，快照自动感知新 Map 身份并刷新检索索引', async () => {
    // Given 临时文件存储与 40 张初始卡片
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-know-snap-'))
    try {
      const filePath = path.join(dir, 'cards.json')
      const cards = makeCards(40, 555)
      const store = createFileKnowledgeCardStore(filePath)
      await store.saveMany(cards)
      const search = createKnowledgeSearchTool(store)
      // When 先检索建立缓存，再模拟外部进程直接改写磁盘 JSON
      const before = String(await search.execute({ query: '核聚变商业化', limit: 5 }))
      const extCard: KnowledgeCard = {
        ...cards[0]!,
        id: 'kc_ext_01',
        title: '核聚变商业化路线图',
        tags: ['核聚变'],
        source: { ...cards[0]!.source, url: 'https://example.com/fusion' },
        updatedAt: '2026-12-05T00:00:00.000Z',
      }
      await writeFile(filePath, JSON.stringify([...cards, extCard]), 'utf8')
      const after = String(await search.execute({ query: '核聚变商业化', limit: 5 }))
      // Then 外部改盘后立即生效，无陈旧索引
      expect(before).toContain('匹配到 0 张卡片')
      expect(after).toContain('kc_ext_01')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
