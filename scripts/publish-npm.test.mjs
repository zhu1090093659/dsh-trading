/**
 * Topological wave layering tests for scripts/publish-npm.mjs (runs in test:scripts).
 */
import { describe, expect, it } from 'vitest'
import { computePublishWaves } from './publish-npm.mjs'

describe('publish-npm 拓扑波次分层', () => {
  it('管理员：独立包归入同一波次并发发布，下游包严格排在全部上游波次之后', () => {
    // Given 一个三层菱形依赖图（api -> router/holdings -> base -> all）
    const graph = new Map([
      ['@dshtrading/api', { workspaceDeps: [] }],
      ['@dshtrading/router', { workspaceDeps: ['@dshtrading/api'] }],
      ['@dshtrading/holdings', { workspaceDeps: ['@dshtrading/api'] }],
      ['@dshtrading/base', { workspaceDeps: ['@dshtrading/router', '@dshtrading/holdings'] }],
      ['@dshtrading/all', { workspaceDeps: ['@dshtrading/base'] }],
    ])
    // When 计算发布波次
    const waves = computePublishWaves(graph)
    // Then 每层独立包同波并发，且下游永不早于上游
    expect(waves).toEqual([
      ['@dshtrading/api'],
      ['@dshtrading/holdings', '@dshtrading/router'],
      ['@dshtrading/base'],
      ['@dshtrading/all'],
    ])
  })

  it('管理员：存在循环依赖时 fail-closed 抛错拒绝发布', () => {
    // Given 一个含环依赖图
    const cyclic = new Map([
      ['@dshtrading/a', { workspaceDeps: ['@dshtrading/b'] }],
      ['@dshtrading/b', { workspaceDeps: ['@dshtrading/a'] }],
    ])
    // When / Then 计算波次立即报错
    expect(() => computePublishWaves(cyclic)).toThrow(/circular workspace dependency/)
  })
})
