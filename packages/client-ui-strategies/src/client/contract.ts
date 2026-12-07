/**
 * client-ui-strategies locale contract ('dshtrading.strategies'), derived from locales.ts.
 */
import type { zh } from './locales.ts'

export type StrategyLocaleKey = Extract<keyof typeof zh, string>

declare module '@deepseek-ai/dsh-client-locale/client' {
  interface LocaleNamespaceMap {
    'dshtrading.strategies': StrategyLocaleKey
  }
}
