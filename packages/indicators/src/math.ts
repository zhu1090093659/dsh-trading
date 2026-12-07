/**
 * 指标数学内核：纯函数、无依赖、逐条对齐输入序列——每个返回数组的
 * 下标与输入 K 线一一对应，未达 warm-up 的位置为 undefined。
 */

/** 序列对齐的指标值：undefined = warm-up 期，前端不画。 */
export type Series = ReadonlyArray<number | undefined>

function valid(period: number, length: number): boolean {
  return Number.isInteger(period) && period >= 1 && length >= period
}

function fillTailUndefined(out: Array<number | undefined>, from: number): Series {
  for (let i = from; i < out.length; i++) out[i] = undefined
  return out
}

function smaSlow(values: readonly number[], period: number, out: Array<number | undefined>, from: number): Series {
  let s = 0
  let bad = 0
  for (let j = from - period + 1; j <= from; j++) {
    const x = values[j] as number
    if (x - x === 0) s += x
    else bad++
  }
  out[from] = bad === 0 ? s / period : undefined
  for (let k = from + 1; k < values.length; k++) {
    const v = values[k] as number
    const old = values[k - period] as number
    if (v - v === 0) s += v
    else bad++
    if (old - old === 0) s -= old
    else bad--
    out[k] = bad === 0 ? s / period : undefined
  }
  return out
}

/** 简单移动平均（滚动和，O(n)，非有限值窗口自动隔离不永久污染后续窗口）。 */
export function sma(values: readonly number[], period: number): Series {
  const n = values.length
  const out: Array<number | undefined> = new Array(n)
  if (!valid(period, n)) return out.fill(undefined)
  const pm1 = period - 1
  let sum = 0
  for (let i = 0; i < pm1; i++) {
    out[i] = undefined
    sum += values[i] as number
  }
  sum += values[pm1] as number
  if (sum - sum !== 0) return smaSlow(values, period, out, pm1)
  out[pm1] = sum / period
  for (let i = period; i < n; i++) {
    sum += (values[i] as number) - (values[i - period] as number)
    if (sum - sum !== 0) return smaSlow(values, period, out, i)
    out[i] = sum / period
  }
  return out
}

/** 指数移动平均（标准 EMA：种子 = 前 period 个的 SMA）。 */
export function ema(values: readonly number[], period: number): Series {
  const n = values.length
  const out: Array<number | undefined> = new Array(n)
  if (!valid(period, n)) return out.fill(undefined)
  const k = 2 / (period + 1)
  const omk = 1 - k
  const pm1 = period - 1
  let seed = 0
  for (let i = 0; i < pm1; i++) {
    out[i] = undefined
    seed += values[i] as number
  }
  seed += values[pm1] as number
  if (seed - seed !== 0) return fillTailUndefined(out, pm1)
  let prev = seed / period
  out[pm1] = prev
  for (let i = period; i < n; i++) {
    prev = (values[i] as number) * k + prev * omk
    if (prev - prev !== 0) return fillTailUndefined(out, i)
    out[i] = prev
  }
  return out
}

/** 滚动总体标准差核心（供 stdev 与 bollinger 共用，O(n) 局部平移重锚防灾难性相消）。 */
function rollingMeanStd(
  values: readonly number[],
  period: number,
  mult: number,
  sdOut: Array<number | undefined> | null,
  midOut: Array<number | undefined> | null,
  upperOut: Array<number | undefined> | null,
  lowerOut: Array<number | undefined> | null,
): void {
  const n = values.length
  const invP = 1 / period
  const pm1 = period - 1
  const reanchorEvery = Math.max(512, period * 8)
  let anchor = values[0] as number
  if (anchor - anchor !== 0) anchor = 0
  let sumD = 0
  let sumD2 = 0
  let bad = 0
  let sinceReanchor = 0

  for (let i = 0; i < pm1; i++) {
    if (sdOut !== null) sdOut[i] = undefined
    if (midOut !== null) { midOut[i] = undefined; upperOut![i] = undefined; lowerOut![i] = undefined }
    const v = values[i] as number
    if (v - v === 0) { const d = v - anchor; sumD += d; sumD2 += d * d } else bad++
  }

  for (let i = pm1; i < n; i++) {
    const v = values[i] as number
    if (v - v === 0) { const d = v - anchor; sumD += d; sumD2 += d * d } else bad++
    if (i >= period) {
      const old = values[i - period] as number
      if (old - old === 0) { const od = old - anchor; sumD -= od; sumD2 -= od * od } else bad--
    }
    if (bad > 0) {
      if (sdOut !== null) sdOut[i] = undefined
      if (midOut !== null) { midOut[i] = undefined; upperOut![i] = undefined; lowerOut![i] = undefined }
      sinceReanchor = reanchorEvery
      continue
    }
    sinceReanchor++
    const meanD = sumD * invP
    let mean = anchor + meanD
    let variance = (sumD2 - sumD * meanD) * invP
    if (
      sinceReanchor >= reanchorEvery
      || variance < 0
      || (sumD2 > 0 && variance * period <= sumD2 * 1e-3)
    ) {
      const start = i - pm1
      const base = values[start] as number
      let s = 0
      for (let j = start; j <= i; j++) s += (values[j] as number) - base
      mean = base + s * invP
      let sq = 0
      for (let j = start; j <= i; j++) { const delta = (values[j] as number) - mean; sq += delta * delta }
      anchor = mean
      sumD = 0
      sumD2 = sq
      sinceReanchor = 0
      variance = sq * invP
    }
    const sd = Math.sqrt(variance > 0 ? variance : 0)
    if (sdOut !== null) sdOut[i] = sd
    if (midOut !== null) {
      const band = mult * sd
      midOut[i] = mean
      upperOut![i] = mean + band
      lowerOut![i] = mean - band
    }
  }
}

/** 滚动总体标准差（O(n) 局部平移重锚）。 */
export function stdev(values: readonly number[], period: number): Series {
  const n = values.length
  const out: Array<number | undefined> = new Array(n)
  if (!valid(period, n)) return out.fill(undefined)
  rollingMeanStd(values, period, 0, out, null, null, null)
  return out
}

/** 布林带：返回中轨（SMA）与上下轨（中轨 ± N 倍标准差），单遍融合 O(n)。 */
export function bollinger(
  values: readonly number[],
  period: number,
  mult: number,
): { mid: Series; upper: Series; lower: Series } {
  const n = values.length
  const mid: Array<number | undefined> = new Array(n)
  const upper: Array<number | undefined> = new Array(n)
  const lower: Array<number | undefined> = new Array(n)
  if (!valid(period, n)) {
    mid.fill(undefined); upper.fill(undefined); lower.fill(undefined)
    return { mid, upper, lower }
  }
  rollingMeanStd(values, period, mult, null, mid, upper, lower)
  return { mid, upper, lower }
}

/** MACD：DIF = EMA(fast) - EMA(slow)；DEA = DIF 的 EMA(signal)；柱 = (DIF - DEA) × 2。单遍标量融合 O(n)。 */
export function macd(
  values: readonly number[],
  fast: number,
  slow: number,
  signal: number,
): { dif: Series; dea: Series; hist: Series } {
  const n = values.length
  const dif: Array<number | undefined> = new Array(n)
  const dea: Array<number | undefined> = new Array(n)
  const hist: Array<number | undefined> = new Array(n)
  if (!valid(fast, n) || !valid(slow, n)) {
    dif.fill(undefined); dea.fill(undefined); hist.fill(undefined)
    return { dif, dea, hist }
  }
  const kF = 2 / (fast + 1)
  const omkF = 1 - kF
  const kS = 2 / (slow + 1)
  const omkS = 1 - kS
  const sigOk = Number.isInteger(signal) && signal >= 1
  const kSig = sigOk ? 2 / (signal + 1) : 0
  const omkSig = 1 - kSig
  const difStart = fast >= slow ? fast - 1 : slow - 1
  const deaStart = difStart + signal - 1
  let fSeed = 0, sSeed = 0, pF = 0, pS = 0, deaSeed = 0, pDea = 0

  for (let i = 0; i < n; i++) {
    const v = values[i] as number
    if (v - v !== 0) {
      fillTailUndefined(dif, i); fillTailUndefined(dea, i); fillTailUndefined(hist, i)
      return { dif, dea, hist }
    }
    if (i < fast) { fSeed += v; if (i === fast - 1) pF = fSeed / fast } else pF = v * kF + pF * omkF
    if (i < slow) { sSeed += v; if (i === slow - 1) pS = sSeed / slow } else pS = v * kS + pS * omkS
    if (i < difStart) {
      dif[i] = undefined; dea[i] = undefined; hist[i] = undefined
    } else {
      const d = pF - pS
      dif[i] = d
      if (!sigOk || i < deaStart) {
        if (sigOk) deaSeed += d
        dea[i] = undefined; hist[i] = undefined
      } else {
        pDea = i === deaStart ? (deaSeed + d) / signal : d * kSig + pDea * omkSig
        dea[i] = pDea
        hist[i] = (d - pDea) * 2
      }
    }
  }
  return { dif, dea, hist }
}

/** RSI（Wilder 平滑，前 period 位为 undefined，平盘返回中性 50，单边上涨返回 100）。 */
export function rsi(values: readonly number[], period: number): Series {
  const n = values.length
  const out: Array<number | undefined> = new Array(n)
  if (!valid(period, n) || n <= period) return out.fill(undefined)
  let gain = 0, loss = 0
  let prev = values[0] as number
  out[0] = undefined
  if (prev - prev !== 0) return out.fill(undefined)
  for (let i = 1; i <= period; i++) {
    if (i < period) out[i] = undefined
    const cur = values[i] as number
    const delta = cur - prev
    if (delta >= 0) gain += delta
    else loss -= delta
    prev = cur
  }
  if ((gain + loss) - (gain + loss) !== 0) return fillTailUndefined(out, period)
  const invP = 1 / period
  const pm1 = period - 1
  gain *= invP
  loss *= invP
  out[period] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss)
  for (let i = period + 1; i < n; i++) {
    const cur = values[i] as number
    const delta = cur - prev
    prev = cur
    if (delta - delta !== 0) return fillTailUndefined(out, i)
    gain = (gain * pm1 + (delta > 0 ? delta : 0)) * invP
    loss = (loss * pm1 + (delta < 0 ? -delta : 0)) * invP
    out[i] = loss === 0 ? (gain === 0 ? 50 : 100) : 100 - 100 / (1 + gain / loss)
  }
  return out
}

/** KDJ（O(n) 分块 Van Herk / Gil-Werman 无分支滑窗极值，warm-up = N-1）。 */
export function kdj(
  highs: readonly number[],
  lows: readonly number[],
  closes: readonly number[],
  n: number,
): { k: Series; d: Series; j: Series } {
  const length = closes.length
  const k: Array<number | undefined> = new Array(length)
  const d: Array<number | undefined> = new Array(length)
  const j: Array<number | undefined> = new Array(length)
  if (!valid(n, length)) {
    k.fill(undefined); d.fill(undefined); j.fill(undefined)
    return { k, d, j }
  }
  let prevK = 50, prevD = 50
  const oneThird = 1 / 3
  if (n === 1) {
    for (let i = 0; i < length; i++) {
      const hh = highs[i] as number, ll = lows[i] as number
      const rsv = hh === ll ? 50 : ((closes[i] as number) - ll) / (hh - ll) * 100
      prevK += (rsv - prevK) * oneThird; prevD += (prevK - prevD) * oneThird
      k[i] = prevK; d[i] = prevD; j[i] = 3 * prevK - 2 * prevD
    }
    return { k, d, j }
  }
  const nm1 = n - 1
  for (let i = 0; i < nm1; i++) { k[i] = undefined; d[i] = undefined; j[i] = undefined }

  const sufMax = new Float64Array(n)
  const sufMin = new Float64Array(n)
  let sMax = -Infinity, sMin = Infinity
  for (let r = nm1; r >= 0; r--) {
    const h = highs[r] as number, l = lows[r] as number
    if (h > sMax) sMax = h
    if (l < sMin) sMin = l
    sufMax[r] = sMax; sufMin[r] = sMin
  }
  {
    const rsv = sMax === sMin ? 50 : ((closes[nm1] as number) - sMin) / (sMax - sMin) * 100
    prevK += (rsv - prevK) * oneThird; prevD += (prevK - prevD) * oneThird
    k[nm1] = prevK; d[nm1] = prevD; j[nm1] = 3 * prevK - 2 * prevD
  }

  for (let bStart = n; bStart < length; bStart += n) {
    const bEnd = bStart + n < length ? bStart + n : length
    const bLen = bEnd - bStart
    let preMax = -Infinity, preMin = Infinity
    for (let r = 0; r < bLen; r++) {
      const idx = bStart + r
      const h = highs[idx] as number, l = lows[idx] as number
      if (h > preMax) preMax = h
      if (l < preMin) preMin = l
      const hh = r === nm1 ? preMax : (sufMax[r + 1]! > preMax ? sufMax[r + 1]! : preMax)
      const ll = r === nm1 ? preMin : (sufMin[r + 1]! < preMin ? sufMin[r + 1]! : preMin)
      const rsv = hh === ll ? 50 : ((closes[idx] as number) - ll) / (hh - ll) * 100
      prevK += (rsv - prevK) * oneThird; prevD += (prevK - prevD) * oneThird
      k[idx] = prevK; d[idx] = prevD; j[idx] = 3 * prevK - 2 * prevD
    }
    if (bEnd < length) {
      let bx = -Infinity, bn = Infinity
      for (let r = nm1; r >= 1; r--) {
        const bh = highs[bStart + r] as number, bl = lows[bStart + r] as number
        if (bh > bx) bx = bh
        if (bl < bn) bn = bl
        sufMax[r] = bx; sufMin[r] = bn
      }
    }
  }
  return { k, d, j }
}
