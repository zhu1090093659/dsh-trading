/**
 * client-ui-knowledge locale contract (derived from locales.ts zh dictionary).
 */
import type { zh } from './locales.ts'

export type KnowledgeLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-locale/client' {
  interface LocaleNamespaceMap {
    'dshtrading.knowledge': KnowledgeLocaleKey
  }
}
