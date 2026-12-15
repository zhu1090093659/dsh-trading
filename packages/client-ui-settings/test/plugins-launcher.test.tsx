/**
 * Settings Plugins launcher section & conditional registration tests.
 *
 * @vitest-environment jsdom
 */
import * as React from 'react'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../src/client/index.ts'
import { PluginsLauncherSection } from '../src/client/PluginsLauncherSection.tsx'
import { zh } from '../src/client/locales.ts'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean; React?: typeof React }).IS_REACT_ACT_ENVIRONMENT = true
;(globalThis as { React?: typeof React }).React = React

const t = (key: keyof typeof zh): string => zh[key]

interface FakeEntry {
  options: { name: string; id?: string; key?: string; order?: number; label?: unknown; inject?: () => unknown }
  component: unknown
}

function createFakeSlots() {
  const bySlot = new Map<string, FakeEntry[]>()
  const listeners = new Map<string, Set<() => void>>()
  const versions = new Map<string, number>()

  const notify = (name: string): void => {
    versions.set(name, (versions.get(name) ?? 0) + 1)
    for (const fn of [...(listeners.get(name) ?? [])]) fn()
  }

  return {
    inject(_slot: string, factory: () => (() => void) | Generator<() => void>) {
      const result = factory()
      if (typeof result === 'function') return result
      const disposers: Array<() => void> = []
      for (const dispose of result) disposers.push(dispose)
      return () => { for (const d of disposers) d() }
    },
    register(options: FakeEntry['options'], component: unknown) {
      const list = bySlot.get(options.name) ?? []
      const entry: FakeEntry = { options, component }
      list.push(entry)
      bySlot.set(options.name, list)
      notify(options.name)
      return () => {
        const current = bySlot.get(options.name)
        if (!current) return
        const idx = current.indexOf(entry)
        if (idx >= 0) {
          current.splice(idx, 1)
          notify(options.name)
        }
      }
    },
    entries(name: string) {
      return [...(bySlot.get(name) ?? [])]
    },
    getVersion(name: string) {
      return versions.get(name) ?? 0
    },
    subscribe(name: string, fn: () => void) {
      let set = listeners.get(name)
      if (!set) { set = new Set(); listeners.set(name, set) }
      set.add(fn)
      return () => { set.delete(fn) }
    },
  }
}

function createFakeClientContext(options: { hasOfficialPluginsSection?: boolean; hasMainPluginsPanel?: boolean } = {}) {
  const slots = createFakeSlots()
  const navCalls: string[] = []
  const layoutCalls: Array<string | null> = []
  let hasNav = false

  if (options.hasOfficialPluginsSection) {
    slots.register({ name: 'settings.section', id: 'plugins', order: 15 }, () => null)
  }
  if (options.hasMainPluginsPanel) {
    slots.register({ name: 'main', key: 'plugins' }, () => null)
  }

  const ctx = {
    slots,
    locale: {
      bind: () => (key: string) => zh[key as keyof typeof zh] ?? key,
      register: () => () => {},
      getSnapshot: () => ({ revision: 1 }),
      subscribe: () => () => {},
    },
    configForms: {
      get: () => ({
        getSnapshot: () => ({ status: 'ready', value: {}, base: {}, user: {}, revision: 1, writable: true }),
        subscribe: () => () => {},
        mutate: async () => true,
      }),
    },
    effect: (fn: () => (() => void) | void) => { fn() },
    get: (name: string) => {
      if (name === 'pluginNavigation' && hasNav) return { openList: () => { navCalls.push('openList') } }
      if (name === 'layout') return { selectPanel: (id: string | null) => { layoutCalls.push(id) } }
      return undefined
    },
  }

  return {
    ctx,
    slots,
    navCalls,
    layoutCalls,
    enablePluginNavigation: () => { hasNav = true },
  }
}

let activeRoot: Root | null = null
let activeContainer: HTMLElement | null = null

afterEach(() => {
  if (activeRoot !== null) {
    act(() => { activeRoot?.unmount() })
    activeRoot = null
  }
  activeContainer?.remove()
  activeContainer = null
})

function mountNode(element: ReturnType<typeof createElement>, wrapperAttr?: string): HTMLElement {
  const container = document.createElement('div')
  if (wrapperAttr) container.setAttribute(wrapperAttr, 'true')
  document.body.appendChild(container)
  activeContainer = container
  activeRoot = createRoot(container)
  act(() => { activeRoot?.render(element) })
  return container
}

describe('PluginsLauncherSection', () => {
  it('用户在设置弹窗点击插件管理时立即触发打开插件页并关闭设置弹窗', () => {
    // Given: 宿主提供插件管理页且当前挂载在设置弹窗中
    let opened = 0
    let closed = 0
    const openPlugins = (): boolean => { opened += 1; return true }
    const close = (): void => { closed += 1 }

    // When: 挂载插件管理跳转分区
    mountNode(createElement(PluginsLauncherSection as never, { t, close, openPlugins }))

    // Then: 立即调用打开插件页并关闭设置弹窗
    expect(opened).toBe(1)
    expect(closed).toBe(1)
  })

  it('用户在宿主缺少插件管理面板时看到不可用提示并可点击重试', () => {
    // Given: 宿主初次未提供插件管理页，二次重试时就绪
    let available = false
    let closed = 0
    const openPlugins = (): boolean => available
    const close = (): void => { closed += 1 }

    // When: 首次挂载后状态就绪并点击重试按钮
    const container = mountNode(createElement(PluginsLauncherSection as never, { t, close, openPlugins }))
    const initialText = container.textContent ?? ''
    const retryBtn = container.querySelector('button')
    available = true
    act(() => { retryBtn?.click() })

    // Then: 首次保留在设置中并展示不可用文案，重试成功后关闭设置弹窗
    expect(initialText).toContain(zh['plugins.unavailable'])
    expect(retryBtn).not.toBeNull()
    expect(closed).toBe(1)
  })

  it('用户在插件管理详情页查看设置插件时不会误触发关闭或跳转', () => {
    // Given: 分区被官方插件管理页嵌套在 [data-plugin-config] 容器内渲染
    let opened = 0
    let closed = 0
    const openPlugins = (): boolean => { opened += 1; return true }
    const close = (): void => { closed += 1 }

    // When: 在 [data-plugin-config] 内挂载组件
    const container = mountNode(
      createElement(PluginsLauncherSection as never, { t, close, openPlugins }),
      'data-plugin-config',
    )

    // Then: 静默返回空节点，不触发跳转也不退出详情页
    expect(opened).toBe(0)
    expect(closed).toBe(0)
    expect(container.textContent).toBe('')
  })
})

describe('client-ui-settings 插件管理入口条件注册', () => {
  it('用户在 DSH 0.3 宿主中自动注册设置侧插件管理入口并能经 pluginNavigation 打开', () => {
    // Given: 宿主注册了 main[plugins] 面板但设置里没有官方 plugins 分区
    const env = createFakeClientContext({ hasMainPluginsPanel: true, hasOfficialPluginsSection: false })
    env.enablePluginNavigation()

    // When: 应用 client-ui-settings 插件并触发注入的 openPlugins
    apply(env.ctx as never)
    const entry = env.slots.entries('settings.section').find((e) => e.options.id === 'dshtrading-plugins')
    const injected = entry?.options.inject?.() as { openPlugins?: () => boolean } | undefined
    const opened = injected?.openPlugins?.()

    // Then: 注册了 order=15 的插件管理入口且优先调用 pluginNavigation.openList
    expect(entry).toBeDefined()
    expect(entry?.options.order).toBe(15)
    expect(opened).toBe(true)
    expect(env.navCalls).toEqual(['openList'])
  })

  it('用户在已自带官方插件设置入口的宿主中不重复注册并在缺失后动态补位', () => {
    // Given: 宿主自带 official settings.section[id=plugins] 和 main[plugins]
    const env = createFakeClientContext({ hasMainPluginsPanel: true, hasOfficialPluginsSection: false })
    const unregisterOfficial = env.slots.register({ name: 'settings.section', id: 'plugins', order: 15 }, () => null)

    // When: 应用设置插件后移除官方入口
    apply(env.ctx as never)
    const beforeRemove = env.slots.entries('settings.section').some((e) => e.options.id === 'dshtrading-plugins')
    unregisterOfficial()
    const afterRemove = env.slots.entries('settings.section').some((e) => e.options.id === 'dshtrading-plugins')

    // Then: 官方入口在场时不重复注册，官方入口退出后自动补上
    expect(beforeRemove).toBe(false)
    expect(afterRemove).toBe(true)
  })
})
