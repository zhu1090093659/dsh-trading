/**
 * Local-timezone formatting tests for the software-update panel.
 */
import { describe, expect, it } from 'vitest'
import { formatLocalDateTime, formatLocalDay } from '../src/client/format-time.ts'

describe('updater panel local time formatting', () => {
  it('用户查看上次检查时间时将 UTC ISO 时间戳转换为本地时区', () => {
    // Given: 一个标准 UTC ISO 时间戳
    const iso = '2026-12-15T00:10:42.512Z'
    const expectedDate = new Date(iso)
    const pad = (n: number) => String(n).padStart(2, '0')
    const expected = `${expectedDate.getFullYear()}-${pad(expectedDate.getMonth() + 1)}-${pad(expectedDate.getDate())} ${pad(expectedDate.getHours())}:${pad(expectedDate.getMinutes())}:${pad(expectedDate.getSeconds())}`

    // When: 格式化为上次检查展示文本
    const formatted = formatLocalDateTime(iso)

    // Then: 与本地时区钟面逐秒一致且不再带 T/Z 原始后缀
    expect(formatted).toBe(expected)
    expect(formatted).not.toContain('T')
    expect(formatted).not.toContain('Z')
  })

  it('用户查看缺失或非法时间戳时安全降级而不抛异常', () => {
    // Given: 空值与无法解析的日期字符串
    const bad = 'not-a-timestamp-at-all-extra'

    // When: 调用本地时间与本地日期格式化器
    const emptyTime = formatLocalDateTime(undefined)
    const fallbackTime = formatLocalDateTime(bad)
    const emptyDay = formatLocalDay(undefined)
    const badDay = formatLocalDay(bad)

    // Then: 空输入返回空串，非法时间回退截断文本、非法日期返回空串
    expect(emptyTime).toBe('')
    expect(fallbackTime).toBe(bad.slice(0, 19))
    expect(emptyDay).toBe('')
    expect(badDay).toBe('')
  })

  it('用户查看版本发布日期时输出本地 YYYY-MM-DD', () => {
    // Given: 一个带时区偏移的 ISO 发布时间
    const iso = '2026-12-14T15:20:45Z'
    const d = new Date(iso)
    const pad = (n: number) => String(n).padStart(2, '0')
    const expected = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

    // When: 格式化发布日期
    const day = formatLocalDay(iso)

    // Then: 输出与本地日历日期一致
    expect(day).toBe(expected)
  })
})
