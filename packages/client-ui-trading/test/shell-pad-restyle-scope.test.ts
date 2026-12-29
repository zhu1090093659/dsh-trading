/**
 * 0.4.0-rc.2 F.2 样式重算隔离与 macOS 交通灯留白清零契约测试。
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(join(import.meta.dirname, '../src/client/shell-pad.css'), 'utf8')
const normalized = css.replace(/\/\*[\s\S]*?\*\//g, '')

function blockFor(selectorPattern: RegExp): string {
  const match = selectorPattern.exec(normalized)
  return match?.[1] ?? ''
}

describe('shell-pad.css 0.4.0-rc.2 F.2 样式重算隔离契约', () => {
  it('用户：居中全局面板同时清零顶部与前导窗口留白以避免 macOS 交通灯左留白渗透', () => {
    // Given shell-pad.css 规则 17 中 [data-global-panel] 独立样式块
    const panelBlock = blockFor(/(?:^|\})\s*body\[data-dshtrading-global-panel='on'\]\s+div:has\(>\s*\[data-shell-overlay\]\)\s*>\s*div:nth-child\(2\)\s*>\s*\[data-global-panel\]\s*\{([^}]*)\}/)

    // When 读取该块中的窗口留白清零属性
    // Then 顶部与前导留白均显式清零为 0px
    expect(panelBlock).toContain('--dsh-frame-top-clearance: 0px;')
    expect(panelBlock).toContain('--dsh-frame-leading-clearance: 0px;')
  })

  it('用户：全局面板几何变量定向挂在顶栏与面板元素上，不污染 body 触发整树重算', () => {
    // Given shell-pad.css 中全部选择器块
    const bareBodyBlock = /(?:^|\})\s*body\[data-dshtrading-global-panel='on'\]\s*\{([^}]*)\}/.exec(normalized)?.[1] ?? ''
    const scopedBlock = blockFor(/body\[data-dshtrading-global-panel='on'\]\s+\[data-dshtrading-global-panel-chrome\],\s*body\[data-dshtrading-global-panel='on'\]\s+div:has\(>\s*\[data-shell-overlay\]\)\s*>\s*div:nth-child\(2\)\s*>\s*\[data-global-panel\]\s*\{([^}]*)\}/)

    // When 比对裸 body 块与定向双消费元素块
    // Then 裸 body 块不承载 --dshtrading-gp-*，五项几何变量仅声明在顶栏与全局面板元素上
    expect(bareBodyBlock).toBe('')
    for (const name of ['--dshtrading-gp-top', '--dshtrading-gp-header-h', '--dshtrading-gp-w', '--dshtrading-gp-left', '--dshtrading-gp-h']) {
      expect(scopedBlock).toContain(`${name}:`)
    }
  })

  it('用户：三大高密度无关子树根部截断继承型布局变量且保留右缘面板与折叠态文件面板的读取链', () => {
    // Given shell-pad.css 规则 18 的变量重置块
    const match = /\[data-dshtrading-market-dock\],\s*\[data-dshtrading-quote-pane\],\s*div:has\(>\s*\[data-shell-overlay\]\)\s*>\s*div:nth-child\(2\)\s*\{([^}]*)\}/.exec(normalized)
    const resetBlock = match?.[1] ?? ''
    const selectorLine = match?.[0].split('{')[0] ?? ''

    // When 检查重置变量清单与命中选择器
    // Then 四项轨道宽度变量均重置为 initial，且右缘竖条与右栏列不在截断清单中
    for (const name of ['--dshtrading-chat-user-w', '--dshtrading-chat-w', '--dshtrading-sidebar-w', '--dshtrading-details-w']) {
      expect(resetBlock).toContain(`${name}: initial;`)
    }
    expect(selectorLine).not.toContain('data-dshtrading-rail')
    expect(selectorLine).not.toContain('data-rightbar-col')
  })
})
