/**
 * 内置预置使用说明完整性用例：保证图上每个指标的「?」帮助按钮都有真实内容可看。
 */
import { describe, expect, it } from 'vitest'
import { presetDefinitions } from '../src/index.ts'

describe('内置预置使用说明覆盖', () => {
  it('用户查看任意内置预置的description时每个预置都有非空且不少于40字的使用说明', () => {
    // Given 全部内置预置列表
    const all = presetDefinitions()
    // When 逐一读取 description
    const missing = all.filter(d => d.description === undefined || d.description.trim().length < 40).map(d => d.id)
    // Then 没有任何预置缺使用说明（14 个预置均覆盖）
    expect(all.length).toBeGreaterThanOrEqual(13)
    expect(missing).toEqual([])
    expect(all.every(d => typeof d.description === 'string' && d.description.trim().length >= 40)).toBe(true)
  })

  it('用户查看经典预置新增的说明时包含各自核心用法与边界提示且原有说明关键口径不变', () => {
    // Given 按 id 索引预置
    const byId = new Map(presetDefinitions().map(d => [d.id, d.description ?? '']))
    // When 核对 7 个新补说明的关键概念
    // Then 各自包含核心用法词汇（公式/金叉死叉/超买或中轨或平滑或港股通等）
    expect(byId.get('ma')).toContain('金叉')
    expect(byId.get('ma')).toContain('0')
    expect(byId.get('ema')).toContain('权重')
    expect(byId.get('boll')).toContain('中轨')
    expect(byId.get('macd')).toContain('DIF')
    expect(byId.get('macd')).toContain('DEA')
    expect(byId.get('rsi')).toContain('50')
    expect(byId.get('kdj')).toContain('J =')
    expect(byId.get('hk-connect-holding')).toContain('港股通')
    expect(byId.get('vol')).toContain('收盘 ≥ 开盘')
    expect(byId.get('float-chip-concentration')).toContain('滚动日均值')
    expect(byId.get('float-chip-diff')).toContain('主力diff')
  })
})