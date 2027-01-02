/**
 * Conservative CI scope detector tests (runs in test:scripts).
 *
 * Verifies both directions:
 *   1. Positive controls: any touch to desktop/**, ci.yml, ci-scope-check.mjs, or package.json runs mygo.
 *   2. Negative controls: pure packages/ or docs/ edits skip mygo cleanly.
 *   3. Fail-closed controls: non-push/PR events, zero/missing base SHA, empty diffs, and truncated/failing API responses always run mygo.
 */
import { describe, expect, it } from 'vitest'
import { decideMygoScope, matchesMygoScope, resolveMygoScopeFromEnv } from './ci-scope-check.mjs'

describe('ci-scope-check 保守范围判定', () => {
  it('管理员：改动 desktop/**、ci.yml、ci-scope-check.mjs 或 package.json 时必须跑 mygo', () => {
    // Given 四类影响桌面壳或门禁契约的改动路径
    const inputs = [
      ['desktop/mygo/internal/shell/shell.go'],
      ['desktop/scripts/build-mygo-win.sh'],
      ['.github/workflows/ci.yml'],
      ['scripts/ci-scope-check.mjs'],
      ['package.json'],
      ['packages/base/src/index.ts', 'desktop/mygo/go.mod'],
    ]
    // When 逐组判定范围
    const decisions = inputs.map((files) => decideMygoScope(files))
    // Then 每一组都判定 run=true 并给出命中路径
    for (const d of decisions) {
      expect(d.run).toBe(true)
      expect(d.matched.length).toBeGreaterThan(0)
    }
    expect(matchesMygoScope('desktop\\mygo\\main.go')).toBe(true)
  })

  it('管理员：仅改动 packages/、docs/ 或其它脚本时安全跳过 mygo', () => {
    // Given 与 desktop/mygo 完全无关的改动文件列表
    const files = [
      'packages/connector-eastmoney/src/index.ts',
      'packages/client-ui-trading/test/smoke.test.ts',
      'docs/current-state.md',
      'scripts/gates-all.mjs',
    ]
    // When 判定范围
    const decision = decideMygoScope(files)
    // Then 判定 run=false 且 matched 为空
    expect(decision.run).toBe(false)
    expect(decision.matched).toEqual([])
  })

  it('管理员：无法证明改动集合或非 push/PR 事件时一律 fail-safe 跑 mygo', async () => {
    // Given 非 push/PR 事件、新分支全零 before SHA、空改动列表、以及 API 截断/失败
    const dEmpty = decideMygoScope([])
    const dNull = decideMygoScope(null, 'git missing')
    const dDispatch = await resolveMygoScopeFromEnv({ GITHUB_EVENT_NAME: 'workflow_dispatch' })
    const dNewBranch = await resolveMygoScopeFromEnv({
      GITHUB_EVENT_NAME: 'push',
      PUSH_BEFORE_SHA: '0000000000000000000000000000000000000000',
      GITHUB_SHA: 'abc123',
    })
    const dApiFail = await resolveMygoScopeFromEnv(
      {
        GITHUB_EVENT_NAME: 'pull_request',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_TOKEN: 'tok',
        PR_NUMBER: '42',
        PR_BASE_SHA: 'deadbeef',
        GITHUB_SHA: 'cafebabe',
      },
      { fetchImpl: async () => ({ ok: false, status: 500 }) },
    )
    const dTruncated = await resolveMygoScopeFromEnv(
      {
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_TOKEN: 'tok',
        PUSH_BEFORE_SHA: 'deadbeef',
        GITHUB_SHA: 'cafebabe',
      },
      {
        fetchImpl: async () => ({
          ok: true,
          json: async () => ({ files: Array.from({ length: 300 }, (_, i) => ({ filename: `packages/f${i}.ts` })) }),
        }),
      },
    )
    // Then 每种不确定情形均 fail-closed 返回 run=true
    expect(dEmpty.run).toBe(true)
    expect(dNull.run).toBe(true)
    expect(dDispatch.run).toBe(true)
    expect(dNewBranch.run).toBe(true)
    expect(dApiFail.run).toBe(true)
    expect(dTruncated.run).toBe(true)
  })

  it('管理员：PR API 返回纯 packages/ 改动时返回跳过，含 desktop/ 时返回执行', async () => {
    // Given GitHub PR files API 返回纯 packages 改动与含 desktop 改动两种响应
    const baseEnv = {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_TOKEN: 'tok',
      PR_NUMBER: '99',
      PR_BASE_SHA: '1111111',
      GITHUB_SHA: '2222222',
    }
    // When 分别解析两种 PR 响应
    const skipRes = await resolveMygoScopeFromEnv(baseEnv, {
      fetchImpl: async () => ({
        ok: true,
        json: async () => [{ filename: 'packages/api/src/index.ts' }, { filename: 'README.md' }],
      }),
    })
    const runRes = await resolveMygoScopeFromEnv(baseEnv, {
      fetchImpl: async () => ({
        ok: true,
        json: async () => [{ filename: 'packages/api/src/index.ts' }, { filename: 'desktop/mygo/go.sum' }],
      }),
    })
    // Then 纯包改动跳过，触及 desktop/ 则执行
    expect(skipRes.run).toBe(false)
    expect(runRes.run).toBe(true)
    expect(runRes.matched).toEqual(['desktop/mygo/go.sum'])
  })
})
