/**
 * Locale & window-event contract for the software-update dialog.
 */
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type { zh } from './locales.ts'

export type UpdateBadgeStatus = 'idle' | 'available' | 'updating' | 'ready'
export type UpdaterLocaleKey = keyof typeof zh

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    'dshtrading.updater': UpdaterLocaleKey
  }
}

export const UPDATE_AVAILABLE_EVENT = 'dshtrading-update-available'
export const UPDATER_OPEN_EVENT = 'dshtrading-updater-open'
