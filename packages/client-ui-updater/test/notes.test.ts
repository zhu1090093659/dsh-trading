import { describe, expect, it } from 'vitest'
import { extractReleaseNotes } from '../src/notes.js'

describe('extractReleaseNotes', () => {
  it('user 从新格式 Release body 精确提取更新内容并剥离安装提示与标题', () => {
    // Given a release body formatted with dsh-release-notes and dsh-install-notes markers
    const body = [
      '<!-- dsh-release-notes:start -->',
      '## 更新内容',
      '',
      '### v0.10.1',
      '',
      '- 修复 mygo 桌面裁剪脚本的 `ENOENT` 问题。',
      '',
      '### v0.10.0',
      '',
      '- 新增 **DV-ZScore** 主图建仓指标。',
      '<!-- dsh-release-notes:end -->',
      '',
      '<!-- dsh-install-notes:start -->',
      '> **macOS 首次打开被拦？** 本应用未签名，请先在终端运行：',
      '> `xattr -cr "/Applications/DSH Trading.app"`',
      '<!-- dsh-install-notes:end -->',
      '',
      '**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.9.1...v0.10.1',
    ].join('\n')

    // When extracting release notes
    const cleaned = extractReleaseNotes(body)

    // Then only the real changelog prose remains without macOS install warnings or Full Changelog URL
    expect(cleaned).toContain('### v0.10.1')
    expect(cleaned).toContain('修复 mygo 桌面裁剪脚本的 `ENOENT` 问题。')
    expect(cleaned).toContain('新增 **DV-ZScore** 主图建仓指标。')
    expect(cleaned).not.toContain('macOS 首次打开被拦')
    expect(cleaned).not.toContain('xattr')
    expect(cleaned).not.toContain('Full Changelog')
    expect(cleaned).not.toMatch(/^## 更新内容/m)
  })

  it('user 面对旧版仅有 macOS 放行提示与 Full Changelog 的 Release 返回空串', () => {
    // Given a legacy v0.10.1/v0.9.1 body containing only install preamble and Full Changelog link
    const legacy = [
      '> **macOS 首次打开被拦？** 本应用未签名，请先在终端运行：',
      '> `xattr -cr "/Applications/DSH Trading.app" && open "/Applications/DSH Trading.app"`',
      '> （或在 系统设置 → 隐私与安全性 → 仍要打开。Windows 遇 SmartScreen：更多信息 → 仍要运行。）',
      '',
      '**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.10.0...v0.10.1',
    ].join('\n')

    // When extracting release notes
    const cleaned = extractReleaseNotes(legacy)

    // Then it returns empty string so UI renders the clean fallback instead of install warnings
    expect(cleaned).toBe('')
  })

  it('user 面对混排了旧式安装警告与真实说明的 Release 仍保留真实说明与普通引用块', () => {
    // Given a release body containing a legacy install warning blockquote, real notes, a normal quote, and Full Changelog
    const mixed = [
      '> **macOS 首次打开被拦？** 请先放行',
      '> `xattr -cr "/Applications/DSH Trading.app"`',
      '',
      '## Release Notes',
      '',
      '- 新增策略对比视图',
      '',
      '> 注：行情缓存保留在本地。',
      '',
      '**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.1.0...v0.2.0',
    ].join('\n')

    // When extracting release notes
    const cleaned = extractReleaseNotes(mixed)

    // Then the install warning and Full Changelog are stripped while notes and non-install quotes remain
    expect(cleaned).toContain('- 新增策略对比视图')
    expect(cleaned).toContain('> 注：行情缓存保留在本地。')
    expect(cleaned).not.toContain('xattr')
    expect(cleaned).not.toContain('Full Changelog')
  })
})
