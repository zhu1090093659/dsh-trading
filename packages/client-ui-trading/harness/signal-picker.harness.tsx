/**
 * 策略信号选择器面板组件级 UI harness（scripts/ui-component-check.mjs 装载）。
 *
 * 覆盖两态：
 * 1. signal-picker-active：已绑定布林带下轨均值回归（按标的覆盖），展开含浮点步进（step=0.5）
 *    的参数编辑器，断言策略标题保持单行、120px 输入框可见且不溢出面板。
 * 2. signal-picker-missing：绑定已删策略时显示 fail-closed 告警横幅。
 */
import { createElement, useState } from 'react'
import { createRoot } from 'react-dom/client'
import '../../dsh-i18n/src/ui/tokens.css'
import { strategyParadigms, type EffectiveChartSignal, type StrategyDefinition } from '@dshtrading/strategies'
import { SignalPicker } from '../src/client/SignalPicker.tsx'
import { zh } from '../src/client/locales.ts'
import type { MarketLocaleKey } from '../src/client/contract.ts'

const t = (key: MarketLocaleKey, params?: Record<string, unknown>): string => {
  const template = zh[key] as string
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (m, name: string) => (name in params ? String(params[name]) : m))
}

const customStrategy: StrategyDefinition = {
  id: 'custom-momentum',
  horizon: 'swing',
  name: '自定义量价动量策略',
  summary: '示例自定义策略',
  params: [],
  compute: () => [],
}

const strategies: readonly StrategyDefinition[] = [...strategyParadigms, customStrategy]

const ACTIVE_EFFECTIVE: EffectiveChartSignal = {
  enabled: true,
  strategyId: 'bollinger-reversion',
  params: { period: 20, multiplier: 2.5 },
  source: 'symbol',
}

const MISSING_EFFECTIVE: EffectiveChartSignal = {
  enabled: true,
  strategyId: 'deleted-demo',
  params: {},
  source: 'global',
}

const host = document.getElementById('root') as HTMLElement
host.style.position = 'relative'
host.style.width = '420px'
host.style.height = '24px'
host.style.margin = '24px'

let setModeExternal: (next: 'active' | 'missing') => void = () => {}

function HarnessApp() {
  const [mode, setMode] = useState<'active' | 'missing'>('active')
  setModeExternal = setMode
  const effective = mode === 'active' ? ACTIVE_EFFECTIVE : MISSING_EFFECTIVE
  return createElement(SignalPicker, {
    key: mode,
    t,
    strategies,
    rosterLoaded: true,
    rosterError: null,
    computeError: null,
    effective,
    chartInterval: '1d',
    scopeKey: 'cn:002714.SZ',
    symbolLabel: '002714.SZ',
    onRetryRoster: () => undefined,
    onApplyBinding: () => undefined,
    onTurnOff: () => undefined,
    onResetSymbol: () => undefined,
    onClose: () => undefined,
  })
}

createRoot(host).render(createElement(HarnessApp))

const clickButton = (text: string): boolean => {
  const btn = [...document.querySelectorAll('button')].find(el => el.textContent?.trim() === text)
  if (!btn) return false
  btn.click()
  return true
}

const spanByText = (text: string): Element | undefined =>
  [...document.querySelectorAll('span')].find(el => el.textContent === text)

window.__h = {
  setMode: (next: 'active' | 'missing') => setModeExternal(next),
  clickButton,
  spanByText,
}

window.__uiHarness = {
  ready: true,
  steps: [
    {
      name: 'signal-picker-active',
      run: "(() => { __h.setMode('active'); requestAnimationFrame(() => __h.clickButton('参数')); })()",
      expect: `(() => {
        const panel = document.querySelector('[role="dialog"]');
        if (!panel) return { ok: false, detail: '找不到 SignalPicker 对话框' };
        const label = __h.spanByText('布林带下轨均值回归');
        if (!label) return { ok: false, detail: '找不到策略标题' };
        const lr = label.getBoundingClientRect();
        const inputs = [...panel.querySelectorAll('input[type="number"]')];
        const stepOk = inputs.length === 2 && inputs[1].step === '0.5' && inputs[1].value === '2.5';
        const pr = panel.getBoundingClientRect();
        const inputOk = inputs.every(inp => {
          const r = inp.getBoundingClientRect();
          return r.width >= 100 && r.right <= pr.right;
        });
        return {
          ok: lr.height <= 26 && stepOk && inputOk,
          detail: '标题高度 ' + lr.height.toFixed(0) + 'px；输入框数量=' + inputs.length + ' stepOk=' + stepOk + ' inputOk=' + inputOk,
        };
      })()`,
    },
    {
      name: 'signal-picker-missing',
      run: "(() => { __h.setMode('missing'); })()",
      expect: `(() => {
        const status = document.querySelector('[role="status"]');
        const ok = Boolean(status && status.textContent && status.textContent.includes('deleted-demo'));
        return { ok, detail: status ? status.textContent : 'missing status banner' };
      })()`,
    },
  ],
}
