import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { buildReleaseNotes, escapeOrgMentions, extractChangelogSections } from './build-release-notes.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const dirs = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makePackagesFixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'build-release-notes-'))
  dirs.push(root)
  const packagesDir = join(root, 'packages')
  for (const [pkg, content] of Object.entries(files)) {
    const dir = join(packagesDir, pkg)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'CHANGELOG.md'), content)
  }
  const preambleFile = join(root, 'release-preamble.md')
  writeFileSync(preambleFile, '> **macOS 首次打开被拦？** `xattr -cr "/Applications/DSH Trading.app"`\n')
  return { root, packagesDir, preambleFile }
}

describe('build-release-notes', () => {
  it('operator 提取并去重跨多个版本的 changeset 说明，同时剔除依赖升级噪音', () => {
    // Given two packages carrying overlapping prose, Updated dependencies, and indented pkg dep bullets
    const fixture = makePackagesFixture({
      base: `# @dshtrading/base

## 0.10.1

### Patch Changes

- 修复 mygo 裁剪脚本问题。
  - @dshtrading/api@0.10.1

## 0.10.0

### Minor Changes

- 0.10.0 升级适配 @deepseek-ai 0.2.3-alpha.3 与新增功能。

### Patch Changes

- Updated dependencies
  - @dshtrading/api@0.10.0

## 0.9.1

### Patch Changes

- 旧版本修复，不应包含。
`,
      indicators: `# @dshtrading/indicators

## 0.10.1

### Patch Changes

- @dshtrading/api@0.10.1

## 0.10.0

### Minor Changes

- 0.10.0 升级适配 @deepseek-ai 0.2.3-alpha.3 与新增功能。
`,
    })

    // When extracting notes between v0.9.1 and v0.10.1
    const sections = extractChangelogSections(fixture.packagesDir, 'v0.9.1', '0.10.1')
    const markdown = buildReleaseNotes({
      tag: 'v0.10.1',
      prevTag: 'v0.9.1',
      packagesDir: fixture.packagesDir,
      preambleFile: fixture.preambleFile,
    })

    // Then 0.10.1 and 0.10.0 are deduplicated cleanly, dependency noise is stripped, and markers wrap sections
    expect(sections.map((s) => s.version)).toEqual(['0.10.1', '0.10.0'])
    expect(markdown).toContain('<!-- dsh-release-notes:start -->')
    expect(markdown).toContain('### v0.10.1')
    expect(markdown).toContain('修复 mygo 裁剪脚本问题。')
    expect(markdown).toContain('### v0.10.0')
    expect(markdown.match(/0\.10\.0 升级适配/g)).toHaveLength(1)
    expect(markdown).not.toContain('Updated dependencies')
    expect(markdown).not.toContain('@dshtrading/api@0.10.1')
    expect(markdown).not.toContain('旧版本修复')
    expect(markdown).toContain('`@deepseek-ai`')
    expect(markdown).toContain('<!-- dsh-install-notes:start -->')
    expect(markdown).toContain('**Full Changelog**: https://github.com/zhu1090093659/dsh-trading/compare/v0.9.1...v0.10.1')
  })

  it('operator 单版本范围不冗余输出版本子标题', () => {
    // Given a fixture with notes for a single version 0.10.2
    const fixture = makePackagesFixture({
      base: `# @dshtrading/base

## 0.10.2

### Patch Changes

- 新增真实更新说明展示。
`,
    })

    // When building notes from v0.10.1 to v0.10.2
    const markdown = buildReleaseNotes({
      tag: 'v0.10.2',
      prevTag: 'v0.10.1',
      packagesDir: fixture.packagesDir,
      preambleFile: fixture.preambleFile,
    })

    // Then the bullets appear directly under ## 更新内容 without a redundant ### v0.10.2 heading
    expect(markdown).toContain('## 更新内容\n\n- 新增真实更新说明展示。')
    expect(markdown).not.toContain('### v0.10.2')
  })

  it('operator 无 changeset 正文时按 Conventional Commits 分类回退并转义裸 org mention', () => {
    // Given packages with only dependency bumps and a list of commit subjects
    const fixture = makePackagesFixture({
      base: `# @dshtrading/base

## 0.10.2

### Patch Changes

- Updated dependencies
  - @dshtrading/api@0.10.2
`,
    })

    // When building notes with fallback commits
    const markdown = buildReleaseNotes({
      tag: 'v0.10.2',
      prevTag: 'v0.10.1',
      packagesDir: fixture.packagesDir,
      preambleFile: fixture.preambleFile,
      commits: [
        'chore(release): v0.10.2',
        'docs(notes): sync auto update decision',
        'feat(updater): render release notes for @deepseek-ai users',
        'fix(kit-cn): guard empty `keep @existing` cache',
        'chore(ci): tidy workflow',
      ],
    })

    // Then release/note commits are skipped, remaining commits grouped, and bare @org mentions escaped outside backticks
    expect(markdown).toContain('### 新功能')
    expect(markdown).toContain('### 修复')
    expect(markdown).toContain('### 其他变更')
    expect(markdown).toContain('`@deepseek-ai`')
    expect(markdown).toContain('`keep @existing`')
    expect(markdown).not.toContain('chore(release):')
    expect(markdown).not.toContain('docs(notes):')
    expect(escapeOrgMentions('hello @org and `@kept`')).toBe('hello `@org` and `@kept`')
  })

  it('admin 在真实仓库生成 v0.10.1 说明时包含 v0.10.1 与 v0.10.0 完整内容', () => {
    // Given the real repository packages/ changelogs and preamble
    // When building release notes for v0.10.1 since v0.9.1
    const markdown = buildReleaseNotes({
      tag: 'v0.10.1',
      prevTag: 'v0.9.1',
      repoDir: ROOT,
    })

    // Then both v0.10.1 mygo fix and v0.10.0 SDK/DV-ZScore/ETF highlights appear before install notes
    expect(markdown).toContain('<!-- dsh-release-notes:start -->')
    expect(markdown).toContain('### v0.10.1')
    expect(markdown).toContain('prune-mygo-payload.mjs')
    expect(markdown).toContain('### v0.10.0')
    expect(markdown).toContain('DV-ZScore')
    expect(markdown.indexOf('<!-- dsh-release-notes:end -->')).toBeLessThan(markdown.indexOf('<!-- dsh-install-notes:start -->'))
  })

  it('operator 多份重叠 changeset 在不同包内产生交错条目时按顶层条目去重并保留缩进子行', () => {
    // Given three packages carrying overlapping combinations of A, B (with indented sub-line), and C
    const fixture = makePackagesFixture({
      base: `# @dshtrading/base

## 0.13.5

### Patch Changes

- 条目 A：升级底座。
- 条目 B：补齐工具面。
  - 子项 B1：补充示例。
`,
      'bot-api': `# @dshtrading/bot-api

## 0.13.5

### Patch Changes

- 条目 A：升级底座。
`,
      gui: `# @dshtrading/gui

## 0.13.5

### Patch Changes

- 条目 B：补齐工具面。
  - 子项 B1：补充示例。
- 条目 C：主题与圆角修复。
`,
    })

    // When building release notes for v0.13.5 since v0.13.4
    const markdown = buildReleaseNotes({
      tag: 'v0.13.5',
      prevTag: 'v0.13.4',
      packagesDir: fixture.packagesDir,
      preambleFile: fixture.preambleFile,
    })

    // Then A, B (with sub-line B1), and C each appear exactly once
    expect(markdown.match(/条目 A：升级底座。/g)).toHaveLength(1)
    expect(markdown.match(/条目 B：补齐工具面。/g)).toHaveLength(1)
    expect(markdown.match(/子项 B1：补充示例。/g)).toHaveLength(1)
    expect(markdown.match(/条目 C：主题与圆角修复。/g)).toHaveLength(1)
    expect(markdown).toContain('- 条目 B：补齐工具面。\n  - 子项 B1：补充示例。')
  })
})
