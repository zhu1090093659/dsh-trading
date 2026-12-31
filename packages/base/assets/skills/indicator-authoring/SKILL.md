---
name: indicator-authoring
description: 自定义技术指标创作与管理指南：按契约生成纯函数指标代码（TD9/SuperTrend/OBV+MA等），并通过 indicator_list/author/activate/deactivate/delete/get_values 完成查重、校验落库、上图、摘除与日线读数。
---

# 指标创作与管理指南（indicator-authoring）

当用户需要编写自定义技术指标、管理图表挂载实例或读取指标现场数值时，遵循本指南操作。注意 SuperTrend 已作为内置扩展包 `@dshtrading/indicator-supertrend` 提供，创作前先调 `indicator_list` 查重。

## 1. 核心契约与计算模型

技术指标是纯数据与纯函数的契约对象：

```typescript
export interface IndicatorDefinition {
  id: string                    // 唯一 ID（小写字母数字下划线，2-32 字符，如 "td9"、"obv_ma"）
  title: string                 // 显示名称（1-32 字符）
  pane: 'main' | 'sub'          // "main" 主图叠加 或 "sub" 独立副图
  params: IndicatorParamSpec[]  // 参数列表配置（0-8 个）
  compute(bars: readonly Kline[], params: Record<string, number>): IndicatorOutput[]
}
```

- **输入 `bars`**：每根 K 线含 `openTime`（毫秒时间戳）、`open`、`high`、`low`、`close`、`volume`。
- **输出 `IndicatorOutput[]`**：每条序列含 `key`、`kind`（`'line' | 'histogram'`）、`color`、`values: Array<number | undefined>`、可选 `histogramBySign?: boolean`。

## 2. 编写黄金铁律

1. **长度严格对齐**：`output.values.length` 必须严格等于 `bars.length`。
2. **warm-up 用 `undefined`**：前置样本不足位置填 `undefined`，图表引擎自动跳过。
3. **数值必须有限**：严禁出现 `NaN`、`Infinity`、`null` 或字符串；除法必须防除零。
4. **纯函数与零副作用**：禁止访问 `window`、`document` 或外部可变状态。
5. **红涨绿跌约定**：中国市场语义下多头/上涨/买点用红色系（如 `#e64545`），空头/下跌/卖点用绿色系（如 `#2ba471`）。

## 3. 生产级范例

### 范例一：TD9（狄马克九转序列，主图叠加）

```javascript
(bars) => {
  const len = bars.length;
  const buySetup = new Array(len).fill(undefined);
  const sellSetup = new Array(len).fill(undefined);
  let buyCount = 0;
  let sellCount = 0;

  for (let i = 0; i < len; i++) {
    if (i < 4) continue;
    const currentClose = bars[i].close;
    const close4Ago = bars[i - 4].close;
    if (currentClose < close4Ago) {
      buyCount += 1;
      sellCount = 0;
      buySetup[i] = buyCount;
    } else if (currentClose > close4Ago) {
      sellCount += 1;
      buyCount = 0;
      sellSetup[i] = sellCount;
    } else {
      buyCount = 0;
      sellCount = 0;
    }
  }

  return [
    { key: 'TD_BUY', kind: 'line', color: '#2ba471', values: buySetup },
    { key: 'TD_SELL', kind: 'line', color: '#e64545', values: sellSetup },
  ];
}
```

### 范例二：SuperTrend（ATR 通道趋势，主图叠加）

```javascript
(bars, params) => {
  const period = Math.max(1, Math.round(params.period ?? 10));
  const multiplier = Number(params.multiplier ?? 3);
  const len = bars.length;
  const upperBand = new Array(len).fill(undefined);
  const lowerBand = new Array(len).fill(undefined);
  const supertrend = new Array(len).fill(undefined);

  const tr = new Array(len);
  tr[0] = bars[0].high - bars[0].low;
  for (let i = 1; i < len; i++) {
    const hl = bars[i].high - bars[i].low;
    const hc = Math.abs(bars[i].high - bars[i - 1].close);
    const lc = Math.abs(bars[i].low - bars[i - 1].close);
    tr[i] = Math.max(hl, hc, lc);
  }

  let atrSum = 0;
  let trend = 1;
  for (let i = 0; i < len; i++) {
    atrSum += tr[i];
    if (i >= period) atrSum -= tr[i - period];
    if (i < period - 1) continue;

    const currentAtr = atrSum / period;
    const hl2 = (bars[i].high + bars[i].low) / 2;
    let basicUpper = hl2 + multiplier * currentAtr;
    let basicLower = hl2 - multiplier * currentAtr;

    if (i > 0 && lowerBand[i - 1] !== undefined && basicLower < lowerBand[i - 1] && bars[i - 1].close > lowerBand[i - 1]) {
      basicLower = lowerBand[i - 1];
    }
    if (i > 0 && upperBand[i - 1] !== undefined && basicUpper > upperBand[i - 1] && bars[i - 1].close < upperBand[i - 1]) {
      basicUpper = upperBand[i - 1];
    }
    lowerBand[i] = basicLower;
    upperBand[i] = basicUpper;

    if (i > 0 && supertrend[i - 1] !== undefined) {
      if (trend === 1 && bars[i].close < lowerBand[i]) trend = -1;
      else if (trend === -1 && bars[i].close > upperBand[i]) trend = 1;
    }
    supertrend[i] = trend === 1 ? lowerBand[i] : upperBand[i];
  }

  return [{ key: 'SUPERTREND', kind: 'line', color: '#3b82f6', values: supertrend }];
}
```

### 范例三：OBV + MA34（能量潮 + 均线，副图）

```javascript
(bars, params) => {
  const maPeriod = Math.max(1, Math.round(params.period ?? 34));
  const len = bars.length;
  const obv = new Array(len);
  const obvMa = new Array(len).fill(undefined);
  obv[0] = 0;
  for (let i = 1; i < len; i++) {
    if (bars[i].close > bars[i - 1].close) obv[i] = obv[i - 1] + bars[i].volume;
    else if (bars[i].close < bars[i - 1].close) obv[i] = obv[i - 1] - bars[i].volume;
    else obv[i] = obv[i - 1];
  }
  let sum = 0;
  for (let i = 0; i < len; i++) {
    sum += obv[i];
    if (i >= maPeriod) sum -= obv[i - maPeriod];
    if (i >= maPeriod - 1) obvMa[i] = sum / maPeriod;
  }
  return [
    { key: 'OBV', kind: 'line', color: '#e6a23c', values: obv },
    { key: 'OBV_MA', kind: 'line', color: '#409eff', values: obvMa },
  ];
}
```

## 4. 工具调用工作流（6 个工具）

1. **`indicator_list`**：枚举全部预置与自定义指标（id/title/pane/参数 schema/描述）及当前图表激活实例（含 per-symbol `symbolParams`）。创作查重、挂载选参数或读 KDAS 关键日前先调它。
2. **`indicator_author`**：在 VM 沙箱中校验并持久化自定义指标。传 `activate: true` 可一步完成落库并按默认参数挂上当前图表。返回 `Validation failed` 时按报错逐项修复后重试。
3. **`indicator_activate`**：把预置或已落库自定义指标挂上图表或更新参数（可选 `paramsJson`）。
   - **参数覆盖红线**：调用时若带 `market + symbol` 却省略 `paramsJson`，会用全局默认值覆盖该标的既有的 per-symbol 参数（如 KDAS 关键日）。仅在用户明确要求重置或写入新参数时调用。
4. **`indicator_deactivate`**：从图表摘除实例，保留指标库中的定义。
5. **`indicator_delete`**：彻底删除自定义指标定义。
6. **`indicator_get_values`**：读取图表激活名册与当前路由日线（固定 `1d`）计算出的现场指标值（如 `kdas` 各关键日线、距离百分比、`nearest_support`/`nearest_resistance`、`as_of` 与 `provider`）。遇到锚点被窗口截断、关键日未生效、无关键日或无 K 线时 fail-closed 返回 `blocked_reason`/`truncated`/`ineffective`，不得自行补数；显式传 `keys` 仅用于试算（标注 `keys_source=override`，非权威值）。

典型链路：`indicator_list` 查重 → `indicator_author`（或带 `activate: true`）→ 读现场数值用 `indicator_get_values` → 调参用 `indicator_activate` + `paramsJson` → 摘除用 `indicator_deactivate` → 删除定义用 `indicator_delete`。
