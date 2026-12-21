import type { HolderFloatConcentrationPoint } from '@dshtrading/api'
import type { AuxPoint } from './aux-series.ts'
import type { IndicatorDefinition } from './types.ts'

/** 「流通市值筹码集中度」消费的四条外部日频序列键（冻结字面量）。 */
export const HOLDER_MV_INST_AUX_KEY = 'holder-mv-inst-pct'
export const HOLDER_MV_BASE_AUX_KEY = 'holder-mv-base-pct'
export const HOLDER_MV_FREE_INST_AUX_KEY = 'holder-mv-free-inst-pct'
export const HOLDER_MV_NORTH_AUX_KEY = 'holder-mv-north-pct'
export const HOLDER_FLOAT_AUX_KEYS = [
  HOLDER_MV_INST_AUX_KEY,
  HOLDER_MV_BASE_AUX_KEY,
  HOLDER_MV_FREE_INST_AUX_KEY,
  HOLDER_MV_NORTH_AUX_KEY,
] as const

export type HolderFloatAuxKey = (typeof HOLDER_FLOAT_AUX_KEYS)[number]

/** 股东桶分类：主动机构 / 产业与股东底仓 / 北向综合托管 / 被动指数基金。 */
export type HolderBucket = 'inst' | 'base' | 'north' | 'passive'

export interface HolderBucketRow {
  readonly holderName: string
  readonly holderType: string
  readonly holderNewType: string
}

export interface FreeHolderRowInput {
  readonly endDate: string
  readonly noticeDate: string
  readonly rank: number
  readonly sharesType: string
  readonly holderName: string
  readonly holderType: string
  readonly holderNewType: string
  readonly holdNum: number
}

export interface HolderNumRowInput {
  readonly endDate: string
  readonly noticeDate: string
  readonly holderANum: number
  readonly avgFreeAShares: number
}

export interface HolderFloatPitInput {
  readonly freeHolders: readonly FreeHolderRowInput[]
  readonly holderNums: readonly HolderNumRowInput[]
  /** 升序的上交所交易日 UTC 00:00 epoch ms 数组。 */
  readonly tradingDays: readonly number[]
}

export interface HolderFloatPitSeries {
  readonly points: HolderFloatConcentrationPoint[]
  readonly latestReportDate?: string
  readonly latestNoticeDate?: string
}

const MS_PER_DAY = 86_400_000
const SHANGHAI_OFFSET_MS = 8 * 3_600_000
const NOTICE_END_MAX_LAG_MS = 10 * MS_PER_DAY
const MIN_FREE_FLOAT_RATIO = 0.02
const MAX_TOP_TEN_SUM_RATIO = 1.001
const VALUE_EPSILON = 1e-12

const NORTH_HOLDER_NAME = '香港中央结算有限公司'
const PASSIVE_NAME_RE = /指数|ETF|交易型开放式|联接基金/i
const INST_HOLDER_TYPES: ReadonlySet<string> = new Set([
  '保险公司', '保险产品', '全国社保基金', '社保基金', '证券投资基金', '基金资产管理计划',
  '集合理财计划', '私募基金', '券商', '证券公司', '信托公司', '信托计划', 'QFII',
])
const INST_HOLDER_NEW_TYPES: ReadonlySet<string> = new Set(['保险', '社保', '基金', '券商', 'QFII'])

/**
 * 把 A 股十大流通股东行归入四个互斥桶。调用方必须先按 SHARES_TYPE === 'A股' 过滤。
 * 优先级：北向综合托管户 > 被动指数/ETF 基金 > 主动机构白名单 > 其余底仓。
 */
export function classifyAHolderBucket(row: HolderBucketRow): HolderBucket {
  const name = String(row.holderName || '').replace(/\s+/g, '')
  if (name.includes(NORTH_HOLDER_NAME)) return 'north'
  if (PASSIVE_NAME_RE.test(name)) return 'passive'
  const holderType = String(row.holderType || '').trim()
  const holderNewType = String(row.holderNewType || '').trim()
  if (INST_HOLDER_TYPES.has(holderType) || INST_HOLDER_NEW_TYPES.has(holderNewType)) return 'inst'
  return 'base'
}

interface CleanFreeHolderRow {
  readonly endDate: string
  readonly noticeDate: string
  readonly rank: number
  readonly sharesType: string
  readonly holderName: string
  readonly holderType: string
  readonly holderNewType: string
  readonly holdNum: number
}

interface CleanHolderNumRow {
  readonly endDate: string
  readonly noticeDate: string
  readonly sFloatA: number
}

function parseDateMs(value: string): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined
  const ms = Date.parse(value + 'T00:00:00Z')
  if (!Number.isFinite(ms)) return undefined
  if (new Date(ms).toISOString().slice(0, 10) !== value) return undefined
  return ms
}

function cleanFreeHolderRow(row: FreeHolderRowInput): CleanFreeHolderRow | undefined {
  const endMs = parseDateMs(row.endDate)
  const noticeMs = parseDateMs(row.noticeDate)
  if (endMs === undefined || noticeMs === undefined) return undefined
  if (endMs > noticeMs + NOTICE_END_MAX_LAG_MS) return undefined
  const holdNum = Number(row.holdNum)
  if (!Number.isFinite(holdNum) || !(holdNum > 0)) return undefined
  const rawRank = Number(row.rank)
  return {
    endDate: row.endDate,
    noticeDate: row.noticeDate,
    rank: Number.isFinite(rawRank) ? rawRank : Number.POSITIVE_INFINITY,
    sharesType: String(row.sharesType ?? ''),
    holderName: String(row.holderName ?? ''),
    holderType: String(row.holderType ?? ''),
    holderNewType: String(row.holderNewType ?? ''),
    holdNum,
  }
}

function cleanHolderNumRow(row: HolderNumRowInput): CleanHolderNumRow | undefined {
  const endMs = parseDateMs(row.endDate)
  const noticeMs = parseDateMs(row.noticeDate)
  if (endMs === undefined || noticeMs === undefined) return undefined
  if (endMs > noticeMs + NOTICE_END_MAX_LAG_MS) return undefined
  const holderANum = Number(row.holderANum)
  const avgFreeAShares = Number(row.avgFreeAShares)
  if (!Number.isFinite(holderANum) || !(holderANum > 0)) return undefined
  if (!Number.isFinite(avgFreeAShares) || !(avgFreeAShares > 0)) return undefined
  const sFloatA = Math.round(holderANum * avgFreeAShares)
  if (!Number.isFinite(sFloatA) || !(sFloatA > 0)) return undefined
  return { endDate: row.endDate, noticeDate: row.noticeDate, sFloatA }
}

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return Number.NaN
  if (value < 0) return 0
  if (value > 100) return 100
  return value
}

function firstTradingDayAfter(days: readonly number[], noticeMs: number): number | undefined {
  let low = 0
  let high = days.length - 1
  let hit = -1
  while (low <= high) {
    const mid = (low + high) >> 1
    const day = days[mid]
    if (day === undefined) break
    if (day > noticeMs) { hit = mid; high = mid - 1 } else { low = mid + 1 }
  }
  return hit < 0 ? undefined : days[hit]
}

/**
 * 按公告日升序回放股东名册事件流，构建 PIT 阶梯序列：
 * - 只认真实公告日 NOTICE_DATE，绝不拿 END_DATE 兜底冒充；
 * - 分母用 A 股户数 × 户均流通 A 股取整，不用 A+H 合计口径；
 * - 十大仅取 A 股行，H 股托管行不进任何桶；
 * - 报告期股数未公告时保留状态等待，不拿其它报告期股本替代；
 * - 生效日为公告日严格次一交易日；同生效日多次公告合并取最新。
 */
export function buildHolderFloatPitSeries(input: HolderFloatPitInput): HolderFloatPitSeries {
  const days = [...new Set(input.tradingDays.filter(value => Number.isFinite(value)))].sort((a, b) => a - b)
  const freeByNotice = new Map<string, CleanFreeHolderRow[]>()
  for (const raw of input.freeHolders) {
    const clean = cleanFreeHolderRow(raw)
    if (clean === undefined) continue
    const list = freeByNotice.get(clean.noticeDate)
    if (list === undefined) freeByNotice.set(clean.noticeDate, [clean])
    else list.push(clean)
  }
  const numsByNotice = new Map<string, CleanHolderNumRow[]>()
  for (const raw of input.holderNums) {
    const clean = cleanHolderNumRow(raw)
    if (clean === undefined) continue
    const list = numsByNotice.get(clean.noticeDate)
    if (list === undefined) numsByNotice.set(clean.noticeDate, [clean])
    else list.push(clean)
  }
  const noticeDates = [...new Set([...freeByNotice.keys(), ...numsByNotice.keys()])].sort()
  const knownNumByEnd = new Map<string, { readonly sFloatA: number; readonly noticeDate: string }>()
  const knownTopByEnd = new Map<string, CleanFreeHolderRow[]>()
  const points: HolderFloatConcentrationPoint[] = []
  let latestReportDate: string | undefined
  let latestNoticeDate: string | undefined

  for (const noticeDate of noticeDates) {
    const numRows = numsByNotice.get(noticeDate)
    if (numRows !== undefined) {
      for (const row of numRows) knownNumByEnd.set(row.endDate, { sFloatA: row.sFloatA, noticeDate })
    }
    const freeRows = freeByNotice.get(noticeDate)
    if (freeRows !== undefined) {
      const byEnd = new Map<string, CleanFreeHolderRow[]>()
      for (const row of freeRows) {
        const list = byEnd.get(row.endDate)
        if (list === undefined) byEnd.set(row.endDate, [row])
        else list.push(row)
      }
      for (const [endDate, rows] of byEnd) {
        const aShareRows = rows.filter(row => row.sharesType === 'A股')
        aShareRows.sort((a, b) => {
          if (a.rank !== b.rank) return a.rank - b.rank
          return b.holdNum - a.holdNum
        })
        knownTopByEnd.set(endDate, aShareRows.slice(0, 10))
      }
    }
    if (knownTopByEnd.size === 0) continue
    let endTop: string | undefined
    for (const key of knownTopByEnd.keys()) {
      if (!knownNumByEnd.has(key)) continue
      if (endTop === undefined || key > endTop) endTop = key
    }
    if (endTop === undefined) continue
    const num = knownNumByEnd.get(endTop)
    const rows10 = knownTopByEnd.get(endTop)
    if (num === undefined || rows10 === undefined) continue
    const sFloatA = num.sFloatA
    let instSum = 0
    let baseSum = 0
    let northSum = 0
    for (const row of rows10) {
      const bucket = classifyAHolderBucket(row)
      if (bucket === 'inst') instSum += row.holdNum
      else if (bucket === 'base') baseSum += row.holdNum
      else if (bucket === 'north') northSum += row.holdNum
    }
    const freeShares = sFloatA - baseSum
    if (!(sFloatA > 0)) continue
    if (!(freeShares >= MIN_FREE_FLOAT_RATIO * sFloatA)) continue
    if (instSum + baseSum + northSum > sFloatA * MAX_TOP_TEN_SUM_RATIO) continue
    const instFloatPct = clampPct((instSum / sFloatA) * 100)
    const baseFloatPct = clampPct((baseSum / sFloatA) * 100)
    const northFloatPct = clampPct((northSum / sFloatA) * 100)
    const freeInstPct = clampPct((instSum / freeShares) * 100)
    if (!Number.isFinite(instFloatPct) || !Number.isFinite(baseFloatPct)
      || !Number.isFinite(northFloatPct) || !Number.isFinite(freeInstPct)) continue
    const noticeMs = parseDateMs(noticeDate)
    if (noticeMs === undefined) continue
    const effectiveMs = firstTradingDayAfter(days, noticeMs)
    if (effectiveMs === undefined) continue
    const last = points[points.length - 1]
    if (last !== undefined
      && Math.abs(last.instFloatPct - instFloatPct) < VALUE_EPSILON
      && Math.abs(last.baseFloatPct - baseFloatPct) < VALUE_EPSILON
      && Math.abs(last.freeInstPct - freeInstPct) < VALUE_EPSILON
      && Math.abs(last.northFloatPct - northFloatPct) < VALUE_EPSILON) continue
    const point: HolderFloatConcentrationPoint = {
      date: effectiveMs, instFloatPct, baseFloatPct, freeInstPct, northFloatPct,
    }
    if (last !== undefined && last.date === effectiveMs) points[points.length - 1] = point
    else points.push(point)
    latestReportDate = endTop
    latestNoticeDate = noticeDate
  }
  return {
    points,
    ...(latestReportDate === undefined ? {} : { latestReportDate }),
    ...(latestNoticeDate === undefined ? {} : { latestNoticeDate }),
  }
}

/**
 * 把 PIT 阶梯点对齐到任意级别 K 线：取该根 K 线上海交易日 barDay 当日前（含）最新一点的值。
 * 兼容腾讯 UTC 00:00 openTime 与东财前一日 16:00Z openTime；首条生效日之前返回 undefined。
 * 返回数组长度严格等于 bars.length。
 */
export function alignStepValuesToBars(
  bars: readonly { openTime: number }[],
  points: readonly AuxPoint[],
): Array<number | undefined> {
  const sortedPoints = [...points].sort((a, b) => a.date - b.date)
  const aligned = new Array<number | undefined>(bars.length)
  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index]
    if (bar === undefined || !Number.isFinite(bar.openTime)) { aligned[index] = undefined; continue }
    const barDay = Math.floor((bar.openTime + SHANGHAI_OFFSET_MS) / MS_PER_DAY) * MS_PER_DAY
    let low = 0
    let high = sortedPoints.length - 1
    let hit = -1
    while (low <= high) {
      const mid = (low + high) >> 1
      const point = sortedPoints[mid]
      if (point === undefined) break
      if (point.date <= barDay) { hit = mid; low = mid + 1 } else { high = mid - 1 }
    }
    const point = hit < 0 ? undefined : sortedPoints[hit]
    aligned[index] = point !== undefined && Number.isFinite(point.value) ? point.value : undefined
  }
  return aligned
}

export const holderFloatConcentrationIndicatorDefinition: IndicatorDefinition = {
  id: 'holder-float-concentration',
  pane: 'sub',
  title: '流通市值筹码集中度',
  params: [],
  markets: ['cn'],
  defaultApplyScope: { cn: { enabled: true, intervals: ['1d', '1w', '1M'] } },
  description: '基于真实股东名册披露的 A 股流通市值筹码集中度阶梯线：三条实线分别为「前十机构流通市值%」（前十大中机构类股东）、「前十底仓流通市值%」（非机构类的产业与股东底仓）、「浮筹前十机构占比%」（机构持股占剔除前十底仓后自由浮筹的比例），另有「北向托管流通市值%」仅读数不画线。'
    + '占比越高越集中；比例等于持股市值占流通市值比，用股数计算使比例不随两次公告间的股价涨跌漂移。'
    + '严格按来源公告次一交易日生效、首份披露前留空，季报为主（部分旬度），图形是披露阶梯线而非日内换手模型。'
    + '分类规则：只取 A 股行（剔除 H 股 HKSCC 托管），北向陆股通综合户「香港中央结算有限公司」单列不进机构，名称含指数/ETF/联接/交易型开放式的被动基金不进机构，机构类型白名单（保险、社保、基金、券商、私募、信托、QFII 等）内的计机构线、白名单外（投资公司、其它、个人等）计底仓线；若控股股东本身是保险等金融机构，其持股计入机构线而非产业底仓线。'
    + '仅适用沪深 A 股个股（ETF/指数/LOF/北交所不适用）；为前十大可见口径，不含第 11 名之后的基金持仓；自然人股东计入底仓桶，可能包含部分牛散。',
  aux: [...HOLDER_FLOAT_AUX_KEYS],
  compute() {
    return []
  },
  computeAux(bars, _params, aux) {
    const inst = aux[HOLDER_MV_INST_AUX_KEY]
    const base = aux[HOLDER_MV_BASE_AUX_KEY]
    const freeInst = aux[HOLDER_MV_FREE_INST_AUX_KEY]
    const north = aux[HOLDER_MV_NORTH_AUX_KEY]
    if (inst === undefined || inst.length === 0) return []
    if (base === undefined || base.length === 0) return []
    if (freeInst === undefined || freeInst.length === 0) return []
    if (north === undefined || north.length === 0) return []
    return [
      {
        key: '前十机构流通市值%',
        kind: 'line',
        color: '#3b82f6',
        precision: 2,
        values: alignStepValuesToBars(bars, inst),
      },
      {
        key: '前十底仓流通市值%',
        kind: 'line',
        color: '#e6a23c',
        precision: 2,
        values: alignStepValuesToBars(bars, base),
      },
      {
        key: '浮筹前十机构占比%',
        kind: 'line',
        color: '#8b5cf6',
        precision: 2,
        values: alignStepValuesToBars(bars, freeInst),
      },
      {
        key: '北向托管流通市值%',
        kind: 'line',
        color: '#14b8a6',
        precision: 2,
        readoutOnly: true,
        values: alignStepValuesToBars(bars, north),
      },
    ]
  },
}
