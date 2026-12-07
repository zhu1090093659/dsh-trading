/**
 * 内存版知识卡片存储实现（用于浏览器端、单测或作为无文件系统环境下的兜底）。
 */
import type { KnowledgeCard, KnowledgeCardStore } from './types.ts'
import { canonicalizeCardAuthor } from './authors.ts'
import { KNOWLEDGE_STORE_SNAPSHOT, type SnapshotCapableKnowledgeStore, type StoreSnapshot } from './store-snapshot.ts'

export function createMemoryKnowledgeCardStore(initialCards: readonly KnowledgeCard[] = []): KnowledgeCardStore {
  const map = new Map<string, KnowledgeCard>()
  for (const c of initialCards) {
    map.set(c.id, canonicalizeCardAuthor({ ...c }))
  }
  let version = 1
  let cachedSnapshot: StoreSnapshot | null = null

  const store: SnapshotCapableKnowledgeStore = {
    async list(): Promise<readonly KnowledgeCard[]> {
      return Array.from(map.values())
    },
    async get(id: string): Promise<KnowledgeCard | undefined> {
      return map.get(id)
    },
    async getByUrl(url: string): Promise<KnowledgeCard | undefined> {
      const trimmed = url.trim()
      for (const card of map.values()) {
        if (card.source.url.trim() === trimmed) {
          return card
        }
      }
      return undefined
    },
    async save(card: KnowledgeCard): Promise<void> {
      map.set(card.id, canonicalizeCardAuthor({ ...card }))
      version += 1
      cachedSnapshot = null
    },
    async saveMany(cards: readonly KnowledgeCard[]): Promise<void> {
      for (const card of cards) map.set(card.id, canonicalizeCardAuthor({ ...card }))
      version += 1
      cachedSnapshot = null
    },
    async delete(id: string): Promise<boolean> {
      const deleted = map.delete(id)
      if (deleted) {
        version += 1
        cachedSnapshot = null
      }
      return deleted
    },
    async [KNOWLEDGE_STORE_SNAPSHOT](): Promise<StoreSnapshot> {
      if (cachedSnapshot === null) {
        cachedSnapshot = { version, cards: Array.from(map.values()) }
      }
      return cachedSnapshot
    },
  }
  return store
}
