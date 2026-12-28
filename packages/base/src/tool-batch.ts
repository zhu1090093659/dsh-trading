/**
 * @dshtrading/base/tool-batch —— 一次推理里批量调用子工具的入口。
 *
 * 用户需求（2026-10-20）：「让我们自定义的预设也能像 PTC 那样用一个工具批量
 * 调用子工具」。要点是**工具面不变**——97 个工具照旧逐个可见可调，只是额外
 * 提供一个入口，让模型写一段 TypeScript 把多个子工具调用编排进一次推理，
 * 而不是「调一个、等一次结果、再调下一个」地往返 N 轮。
 *
 * 这不是 `dsh-agent-tool-presentation` 的 PTC 呈现模式（那会把 wire 收窄成
 * 单个 run_code、把原生工具名从模型视野里拿掉）。本插件与呈现模式正交：
 * 无论预设是 native 还是 ptc，`trading_batch` 都可用。
 *
 * 执行路径刻意走 `ctx.tools.execute(...)` 而不是直接调 `definition.execute`：
 * 前者会过 pre-policy → guards（含实盘审批闸门）→ around-dispatch →
 * post-policy → finalize → notify，和模型直接调工具完全同一条管线。
 * 因此批量子调用**不能绕过任何风控与留痕**，`UNKNOWN_TOOL` / 审批拒绝都以
 * 正常的错误结果回到程序里。
 *
 * 子派发必须带上 `parent` 令牌：它把调用标记为「传输子派发」而非模型直调，
 * 折叠模式下只有带 parent 的调用才允许执行原生工具名。
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  defineTool,
  type ToolBatchInput,
  type ToolBatchResult,
  type ToolDefinition,
  type ToolRunContext,
} from '@deepseek-ai/dsh-tools'

/** Cordis 插件名 = patch 行 id（TEMPLATES §8）。 */
export const name = 'dsh-trading-tool-batch'

/** 需要 ptcRuntime 真正执行程序；tools 用于子派发。 */
export const inject = ['tools', 'ptcRuntime']

/** 绑定命名空间名：程序里看到的全局对象名。 */
export const BINDING_GLOBAL = 'tools'

/** 默认执行预算；长批量编排需要比单次工具调用更宽的窗口。 */
const DEFAULT_TIMEOUT_MS = 120_000

interface ToolSchemaLike {
  name: string
  description?: string
  parameters?: unknown
}

interface DispatchResultLike {
  ok?: boolean
  isError?: boolean
  status?: string
  content?: Array<{ type?: string; text?: string }>
  value?: unknown
  error?: { message?: string } | string
}

/** 把 tool 结果压成可 JSON 化的返回值（binding 必须无损 JSON）。 */
export function toJsonResult(result: DispatchResultLike): unknown {
  if (result && result.value !== undefined) return result.value ?? null
  const text = (result?.content ?? [])
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
  if (text.length > 0) return text
  if (result?.error !== undefined) {
    return typeof result.error === 'string' ? result.error : (result.error.message ?? 'tool failed')
  }
  return null
}

/**
 * 解包单次批量子调用结果（CE-31 收口）：当工具标记 `isError: true`、`ok: false` 或携带 `error`
 * 时抛出 Error 让单次子调用 Promise reject（兑现 trading_batch 描述中的「失败只 reject 该次调用、
 * 供外层 try/catch 隔离」契约），同时保持 `toJsonResult` 自身的纯序列化不抛错契约不变。
 */
export function unwrapBatchCallResult(result: DispatchResultLike): unknown {
  const failed = result?.isError === true || result?.ok === false || result?.error !== undefined
  if (failed) {
    const raw = toJsonResult(result)
    const msg = typeof raw === 'string' && raw.trim().length > 0
      ? raw
      : typeof result.error === 'string'
        ? result.error
        : (result.error?.message ?? 'tool failed')
    throw new Error(msg)
  }
  return toJsonResult(result)
}

/**
 * 构造 bindings：每个可见工具一个 async 函数，签名统一 `(args) => Promise<JSON>`。
 * 名字非法（PTc 要求可移植标识符）或与保留全局冲突的工具会被跳过——它们仍可
 * 被模型直接调用，只是不进入批处理命名空间，避免整个工具的失败。
 */
export function buildBindings(
  schemas: readonly ToolSchemaLike[],
  dispatch: (name: string, args: unknown) => Promise<unknown>,
  isPortableName: (name: string) => boolean,
): Array<{ global: string; functions: Record<string, (args: unknown) => Promise<unknown>> }> {
  const functions: Record<string, (args: unknown) => Promise<unknown>> = Object.create(null)
  for (const schema of schemas) {
    if (!isPortableName(schema.name) || schema.name === BINDING_GLOBAL) continue
    functions[schema.name] = (args: unknown) => dispatch(schema.name, args ?? {})
  }
  return [{ global: BINDING_GLOBAL, functions }]
}

/** 可移植标识符：`[A-Za-z_][A-Za-z0-9_]*`（PTC 后端共用同一套规则）。 */
export function isPortableName(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)
}

export interface BatchRunResultLike {
  readonly value?: unknown
  readonly output?: unknown
  readonly outputTruncated?: boolean | undefined
  readonly logs?: unknown
  readonly error?: { readonly kind?: string; readonly message?: string } | undefined
  readonly failure?: { readonly kind?: string; readonly message?: string } | undefined
}

function extractCapturedOutput(output: unknown): string {
  if (!Array.isArray(output)) return ''
  let text = ''
  for (const entry of output) {
    if (typeof entry === 'string') {
      text += entry
    } else if (
      entry !== null
      && typeof entry === 'object'
      && (entry as { type?: unknown }).type === 'text'
      && typeof (entry as { text?: unknown }).text === 'string'
    ) {
      text += (entry as { text: string }).text
    }
  }
  return text
}

/**
 * 把 `@deepseek-ai/dsh-ptc-runtime-node` 0.4.0 `scoped-repl` 的运行结果折叠为工具 JSON 字符串：
 * - 优先保留最终表达式的 `value`；
 * - 若有 `console.log`/`inspect` 捕获文本则附带 `output`（并在无 `value` 时回退透传，避免日志丢失）；
 * - 失败时返回结构化 `{ ok: false, failure, message }`。
 */
export function formatBatchRunResult(result: BatchRunResultLike): string {
  const failure = result.error ?? result.failure
  if (failure !== undefined) {
    return JSON.stringify({
      ok: false,
      failure: failure.kind ?? 'unknown',
      message: failure.message ?? 'batch program failed',
    })
  }
  const captured = extractCapturedOutput(result.output)
  const truncated = result.outputTruncated === true
  if (result.value !== undefined) {
    return JSON.stringify({
      ok: true,
      value: result.value,
      ...(captured.length > 0 ? { output: captured } : {}),
      ...(truncated ? { outputTruncated: true } : {}),
    })
  }
  if (captured.length > 0) {
    return JSON.stringify({
      ok: true,
      value: null,
      output: captured,
      ...(truncated ? { outputTruncated: true } : {}),
    })
  }
  return JSON.stringify({ ok: true, value: null })
}

export function apply(ctx: Context, _config: unknown): void {
  const tools = ctx.tools as unknown as {
    getAll(scope?: unknown): readonly ToolSchemaLike[]
    execute(input: ToolBatchInput): Promise<ToolBatchResult>
    register(definition: ToolDefinition): () => void
  }
  const ptc = (ctx as unknown as { ptcRuntime?: unknown }).ptcRuntime as {
    language: string
    executionInstructions: string
    resolve(request: unknown): unknown
    run(spec: unknown): Promise<BatchRunResultLike>
  } | undefined

  if (ptc === undefined) return

  let counter = 0
  tools.register(defineTool({
    name: 'trading_batch',
    description:
      'Run one short TypeScript program that calls MANY trading tools in a single step, instead of one round-trip per tool. '
      + `Every tool you can see is bound as \`${BINDING_GLOBAL}.<toolName>(args)\` and returns JSON; the program runs in strict `
      + '`scoped-repl` mode, so top-level `await` works, top-level `return` is forbidden (SyntaxError), and the final expression '
      + 'becomes `value` (parenthesize object literals: `({ a, b })`; `console.log`/`inspect` output is captured in `output`). '
      + 'Use it for fan-out work: quote several markets, pull klines for a list of symbols, cross-read fundamentals, '
      + 'collect news for a basket — anything that would otherwise be N sequential tool calls. '
      + 'Sub-calls run through the SAME pipeline as a direct call: approval gates, guards and tool-call logging all apply, '
      + 'so a live-order gate still denies here. A tool that fails rejects that one call; wrap it in try/catch when you '
      + 'want the rest of the batch to continue. Prefer direct tool calls whenever one call is enough.',
    parameters: {
      program: {
        type: 'string',
        required: true,
        description:
          'TypeScript program evaluated in strict scoped-repl mode. Tools are reachable as tools.<toolName>(args). '
          + 'Top-level await is supported; do NOT use top-level return (throws SyntaxError). Put the JSON-serializable '
          + 'result as the final expression (parenthesize object literals). Example: '
          + "const [a,b] = await Promise.all([tools.cn_get_ticker({symbol:'002714'}), tools.hk_get_ticker({symbol:'02714'})]); ({a,b})",
      },
      timeoutMs: {
        type: 'number',
        description: `Execution budget in milliseconds (default ${DEFAULT_TIMEOUT_MS}).`,
      },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: String(value) }],
    },
    async execute(args: unknown, exec: ToolRunContext) {
      const a = (args ?? {}) as { program?: string; timeoutMs?: number }
      const program = String(a.program ?? '').trim()
      if (program.length === 0) throw new Error('program must be a non-empty TypeScript source string')

      const callId = `batch-${++counter}`
      let subSeq = 0

      const bindings = buildBindings(
        tools.getAll(exec?.agent),
        async (toolName, toolArgs) => {
          const batch = await tools.execute({
            calls: [{
              type: 'tool-call',
              id: `${callId}:${++subSeq}:${toolName}` as never,
              name: toolName,
              arguments: JSON.stringify(toolArgs ?? {}),
            }],
            ...(exec?.agent === undefined ? {} : { agent: exec.agent }),
            ...(exec?.toolStep === undefined ? {} : { toolStep: exec.toolStep }),
            signal: exec?.signal ?? new AbortController().signal,
          })
          const first = batch?.results?.[0]?.result
          if (first !== undefined && exec !== undefined) {
            if (first.additionalContexts !== undefined) {
              for (const extra of first.additionalContexts) exec.deferContext(extra)
            }
            if (!first.isError && first.concludesTurn) {
              exec.concludeTurn()
            }
          }
          return unwrapBatchCallResult((first ?? {}) as DispatchResultLike) as never
        },
        isPortableName,
      )

      const request = {
        program,
        bindings,
        timeoutMs: a.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
      }
      const spec = ptc.resolve(request)
      const result = await ptc.run(spec)
      return formatBatchRunResult(result)
    },
  }))
}
