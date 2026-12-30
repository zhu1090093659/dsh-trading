/**
 * 0.4.1-alpha.1 CSS 主题令牌与 squircle 几何契约回归测试。
 *
 * 零 mock、零 sleep：扫描 packages/*\/src\/**\/*.css（排除 node_modules 与 lib），确保：
 *   1. 不再引用上游 design-platform.css 中不存在的 7 个幻影 --dsw-alias-* 令牌；
 *   2. 所有声明圆形/胶囊圆角（50%、100%、999px、var(--dsw-futu-radius-pill)）的规则块
 *      均显式声明 corner-shape: round，避免 Chromium squircle 继承下被压成超椭圆方角。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url))
const PACKAGES_DIR = join(REPO_ROOT, 'packages')

const PHANTOM_ALIAS_RE = /--dsw-alias-(?:text-primary|text-secondary|text-muted|bg-l1|fill-hover|primary|primary-bg)\b/g
const ROUND_RADIUS_RE = /border-radius\s*:\s*(?:50%|100%|999px|var\(--dsw-futu-radius-pill\))/
const CORNER_SHAPE_ROUND_RE = /corner-shape\s*:\s*round\b/

function collectCssFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'lib') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) collectCssFiles(full, out)
    else if (entry.isFile() && entry.name.endsWith('.css')) out.push(full)
  }
  return out
}

const cssFiles = readdirSync(PACKAGES_DIR, { withFileTypes: true })
  .filter(entry => entry.isDirectory())
  .flatMap(entry => {
    const srcDir = join(PACKAGES_DIR, entry.name, 'src')
    try {
      return collectCssFiles(srcDir)
    } catch {
      return []
    }
  })
  .sort()

describe('0.4.1-alpha.1 CSS theme tokens and corner-shape contract', () => {
  it('user sees no phantom --dsw-alias-* tokens anywhere under packages/*/src/**/*.css', () => {
    // Given every stylesheet in packages/*/src with comments stripped
    const violations: string[] = []

    // When scanning for the 7 undefined alias token names
    for (const file of cssFiles) {
      const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      const matches = text.match(PHANTOM_ALIAS_RE)
      if (matches) violations.push(`${relative(REPO_ROOT, file)}: ${[...new Set(matches)].join(', ')}`)
    }

    // Then zero stylesheets reference phantom alias tokens
    expect(cssFiles.length).toBeGreaterThan(0)
    expect(violations).toEqual([])
  })

  it('user sees corner-shape: round on every circular or pill border-radius rule', () => {
    // Given every leaf declaration block in packages/*/src/**/*.css
    const missing: string[] = []

    // When checking blocks that declare 50%, 100%, 999px, or pill border-radius
    for (const file of cssFiles) {
      const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
      const blockRe = /([^{}]+)\{([^{}]*)\}/g
      let match: RegExpExecArray | null
      while ((match = blockRe.exec(text)) !== null) {
        const selector = match[1]!.trim().replace(/\s+/g, ' ')
        const body = match[2]!
        if (ROUND_RADIUS_RE.test(body) && !CORNER_SHAPE_ROUND_RE.test(body)) {
          missing.push(`${relative(REPO_ROOT, file)} :: ${selector}`)
        }
      }
    }

    // Then every circular or pill rule opts back into corner-shape: round
    expect(missing).toEqual([])
  })
})
