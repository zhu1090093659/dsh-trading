/**
 * 安全工具注册 helper 单测：验证 `0.2.3` 可组合根注册表下的幂等与退化边界。
 *
 * - 未挂载 root 时 `tools.get()` 抛 `TOOL_REGISTRY_UNAVAILABLE`，helper 仍继续 `register`；
 * - 已存在或同层 `is already registered` 竞争时触发 `onDuplicate` 且静默跳过；
 * - 非预期错误（如 `TOOL_COMPOSITION_ERROR` 或校验异常）绝不吞掉，必须原样上抛。
 */
import { describe, expect, it } from 'vitest'
import { registerToolIfAbsent, type ToolRegistryRegistrationLike } from '../src/index.ts'

describe('registerToolIfAbsent', () => {
  it('用户：注册表尚无同名工具时完成注册并返回清理函数', () => {
    // Given 一个空注册表与待注册工具
    const registered: string[] = []
    let disposed = 0
    const tools: ToolRegistryRegistrationLike<{ name: string }> = {
      get: () => undefined,
      register: (tool) => {
        registered.push(tool.name)
        return () => { disposed += 1 }
      },
    }

    // When 首次调用 registerToolIfAbsent
    const disposer = registerToolIfAbsent(tools, { name: 'sample_tool' })

    // Then 成功写入注册表且透传 disposer
    expect(registered).toEqual(['sample_tool'])
    expect(typeof disposer).toBe('function')
    disposer?.()
    expect(disposed).toBe(1)
  })

  it('用户：root 尚未挂载导致 get() 抛 TOOL_REGISTRY_UNAVAILABLE 时仍允许作用域注册', () => {
    // Given 一个尚未 setRoot 的注册表，get() 抛 TOOL_REGISTRY_UNAVAILABLE
    const registered: string[] = []
    const unavailable = Object.assign(new Error('no root registry'), { code: 'TOOL_REGISTRY_UNAVAILABLE' })
    const tools: ToolRegistryRegistrationLike<{ name: string }> = {
      get: () => { throw unavailable },
      register: (tool) => {
        registered.push(tool.name)
        return () => {}
      },
    }

    // When 尝试注册工具
    const disposer = registerToolIfAbsent(tools, { name: 'late_root_tool' })

    // Then 忽略未挂根异常并照常注册到当前作用域图层
    expect(registered).toEqual(['late_root_tool'])
    expect(typeof disposer).toBe('function')
  })

  it('管理员：get() 命中已注册或 register() 遇到同层重复竞争时触发 onDuplicate 并跳过', () => {
    // Given 分别通过 get() 命中、以及 register() 抛 'is already registered' 触发重复保护
    const duplicates: string[] = []
    const existingTools: ToolRegistryRegistrationLike<{ name: string }> = {
      get: () => ({ name: 'dup_get' }),
      register: () => { throw new Error('should not register when get() hits') },
    }
    const racingTools: ToolRegistryRegistrationLike<{ name: string }> = {
      get: () => undefined,
      register: (tool) => { throw new Error(`Tool "${tool.name}" is already registered in this scope`) },
    }

    // When 先后尝试注册这两个工具
    const d1 = registerToolIfAbsent(existingTools, { name: 'dup_get' }, t => duplicates.push(t.name))
    const d2 = registerToolIfAbsent(racingTools, { name: 'dup_race' }, t => duplicates.push(t.name))

    // Then 均安全跳过并分别回调 onDuplicate
    expect(d1).toBeUndefined()
    expect(d2).toBeUndefined()
    expect(duplicates).toEqual(['dup_get', 'dup_race'])
  })

  it('管理员：非预期的组合错误或校验异常绝不静默吞掉', () => {
    // Given get() 抛意外错误与 register() 抛 schema 校验错误
    const badGet: ToolRegistryRegistrationLike<{ name: string }> = {
      get: () => { throw new Error('composition cycle') },
      register: () => () => {},
    }
    const badRegister: ToolRegistryRegistrationLike<{ name: string }> = {
      get: () => undefined,
      register: () => { throw new Error('invalid output schema') },
    }

    // When 调用 registerToolIfAbsent
    // Then 两个意外错误都原样上抛
    expect(() => registerToolIfAbsent(badGet, { name: 'x' })).toThrow('composition cycle')
    expect(() => registerToolIfAbsent(badRegister, { name: 'y' })).toThrow('invalid output schema')
  })
})
