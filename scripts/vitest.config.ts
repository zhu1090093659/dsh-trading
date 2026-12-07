import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

const ROOT = dirname(fileURLToPath(import.meta.url))

/** 独立给 `pnpm test:scripts` 使用，避免被仓库根 `vitest.config.ts` 的 packages projects 屏蔽。 */
export default defineConfig({
  root: dirname(ROOT),
  test: {
    include: ['scripts/**/*.test.{mjs,js,ts}'],
    passWithNoTests: true,
    environment: 'node',
  },
})
