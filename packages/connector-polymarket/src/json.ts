/**
 * 上游 JSON 体的取值原语（discovery.ts 与 events.ts 共用，复用 connector-kit 共享原语）。
 */
import { isRecord, toFiniteNumber } from '@dshtrading/api/connector-kit'

export { isRecord, toFiniteNumber as num }

/** 非空字符串；null / 空串 / 纯空白一律 undefined。 */
export function text(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** 字符串化的 JSON 数组（gamma 的 outcomes / outcomePrices）。 */
export function parseStringArray(value: unknown): unknown[] | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

export function parseNumberArray(value: unknown): number[] | undefined {
  const raw = parseStringArray(value)
  if (raw === undefined) return undefined
  const parsed = raw.map(toFiniteNumber).filter((v): v is number => v !== undefined)
  return parsed.length > 0 ? parsed : undefined
}

export function parseTextArray(value: unknown): string[] | undefined {
  const raw = parseStringArray(value)
  if (raw === undefined) return undefined
  const parsed = raw.map(text).filter((v): v is string => v !== undefined)
  return parsed.length > 0 ? parsed : undefined
}
