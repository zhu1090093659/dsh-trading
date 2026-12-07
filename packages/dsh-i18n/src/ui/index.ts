/**
 * `@dshtrading/dsh-i18n/ui` — Client-safe shared UI helpers & primitives.
 *
 * Strictly isolated from `packages/dsh-i18n/src/client/index.ts` so
 * `scripts/i18n-audit.mjs` continues loading `src/client/index.ts` cleanly.
 * Also strictly isolated from backend/bot packages (`api`, `base`, `bot-api`).
 */
export * from './bridge-client.ts'
export * from './formatters.ts'
export * from './ui-primitives.ts'
