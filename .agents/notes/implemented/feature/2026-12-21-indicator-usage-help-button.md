# Agent Note: 指标行尾使用说明「?」按钮（主图与副图每个指标行内置悬浮/点击帮助）

Status: implemented

## Problem

图表上的指标读数行（副图图例行如「流通市值筹码集中度 主力20: …」、主图指标文字行如「MA / KDAS」）只展示指标名、分量名与当前数值。用户看到陌生的复合指标或参数调完后想确认用法时，必须离开行情视图去问 Agent 或翻文档；内置 14 个预置里有 7 个（`MA`、`EMA`、`BOLL`、`MACD`、`RSI`、`KDJ`、`港股通持股比例`）此前连 `description` 都没填，即便读指标清单也没有中文使用说明可看。

用户要求：给每个指标文字最右边加一个小问号按钮，鼠标悬浮或点击后出现该指标的使用方法。

## Decision

新增独立组件 `packages/client-ui-trading/src/client/IndicatorHelpButton.tsx`（导出 `IndicatorHelpButton`、`buildIndicatorHelpContent` 及 `IndicatorHelpContent` 类型），在主图每个指标块读数文字末尾和每个副图图例行末尾各渲染一个小巧的圆形 `?` 按钮（14×14px），说明内容以各指标定义上的 `IndicatorDefinition.description` 为唯一来源，参数行展示当前生效实例的真实参数值、默认值与可调范围。

### 按钮位置、样式与图表兼容

- **位置**：副图 `TvIndicatorGroup` 新增可选 `help?: IndicatorHelpContent` 字段，`TvChart` 在有 `help` 时于正常图例行最后一个数值 `span` 之后（以及空态占位行提示文案之后）渲染 `<IndicatorHelpButton>`；主图 `QuoteStage` 改为挂载 `MainIndicatorReadout`（`packages/client-ui-trading/src/client/MainIndicatorReadout.tsx`），按指标组独立成行（CSS Grid/Subgrid 两列：左列指标标题、右列分量读数），并在右列最后一个数值项之后放置 `<IndicatorHelpButton>`。这样每个指标行最右边恰好一个 `?`，不同指标互不混排且分量不重复拼接指标名前缀。
- **不挡十字线与交互**：副图图例父容器保持 `pointerEvents: 'none'`（不挡十字光标和看图点击），`IndicatorHelpButton` 包装层显式设 `pointerEvents: 'auto'`，并在包装层和浮层上阻断 `pointerdown` / `click` / `contextmenu` 冒泡——点击或悬浮帮助按钮不会触发图表区间框选、十字拖动或 KDAS 右键菜单。
- **不撑行高**：按钮高 14px（内联居中，`lineHeight: 1` 紧凑字形），低于主图单行 `min-height: 15px` 且不随十字光标 `readoutIndex` 增减（每个挂载组恒为 1 个），不触发 [主图读数行高度抖动](../bug-fix/2026-09-15-quote-readout-row-height-jitter.md) 中的高度重排。
- **多股同列小图卡片不加**：`MultiQuoteCell` 不传 `help` 字段（可选字段缺省即不渲染按钮），保持多股缩略卡片行精简不遮挡。

### 交互与浮层定位

- **悬浮与点击双模**：状态由 `pinned`（点击切换）+ `btnHovered` + `popHovered` 共同决定（`open = pinned || btnHovered || popHovered`）。鼠标移出后有一个 140ms 的收起宽限定时器，进入按钮包装区或浮层本体立即取消——鼠标从 `?` 移进浮层里阅读或滚动时不会中途闪退。
- **关闭方式**：悬浮展开未固定时移开鼠标自动收起；点击 `?` 固定展开后，再点一次 `?`、点浮层右上角 `×`、按 `Escape` 或点击浮层外部任意位置均可关闭。按钮带 `aria-label`、`aria-expanded`、`aria-haspopup='dialog'`，不设原生 `title` 避免双浮层重叠。
- **Portal 与视口防裁剪**：浮层通过 `createPortal` 挂载到 `document.body` 并以 `position: fixed`、`zIndex: 9999` 渲染，不受任何副图/图表容器的裁剪影响；根据按钮 `getBoundingClientRect()` 与浮层实测 `offsetHeight` 在下方有空间时放下方、下方不足时翻到上方，`left` 夹在视口 `[8, vw-width-12]` 内；宽 340px、最大高 `min(460px, calc(100vh - 24px))` 超出可滚动。配色全部使用主题 token（`--dsw-futu-bg-base`、`--dsw-futu-text-*`、`--dsw-futu-border-*`、`--dsw-futu-accent`），自动适配浅色与深色主题。
- **浮层排版顺序**：标题（左）与关闭按钮（右）→「参数说明」表（`当前值 · 默认 X · 范围 min–max`，无参数指标自动省略整块）→「使用方法」正文。参数表前置保证长说明指标的参数在第一屏直接可见。

### 说明文案来源与预置补全（One home per fact）

- **唯一文案来源**：直接读取 `IndicatorDefinition.description`（与 Agent 工具 `indicator_list` 看到的 `description` 同一个字段），不在前端另维护一套帮助映射表。自定义指标同样读取其 `description`，若为空则显示词典兜底文案 `indicator.helpNoDescription` 提示去编辑器补充。
- **当前参数展示**：按实例 `group.key` 找到对应 `applicableInstances` 项，用 `effectiveInstanceParams(inst, market, symbol)` 取生效参数（含按标的单独设置的 `symbolParams` 覆盖）再经 `indicators.clampParams(def, ...)` 补齐缺失默认值与收敛上下限，因此浮层里的「当前」数值就是图上正在用的真实参数。
- **内置 7 个缺失说明的预置原地补全**：在 `packages/indicators/src/presets.ts` 给 `ma`、`ema`、`boll`、`macd`、`rsi`、`kdj`、`hk-connect-holding` 补上准确的中文 `description`（计算公式、参数含义如 MA/EMA 周期设 0 隐藏该线、金叉死叉/多空/超买超卖/中轨带宽用法与单边钝化等局限；`MACD` 柱体按实测 `math.macd` 比例核实为 `2×(DIF−DEA)`，KDJ 初值 50、1/3 平滑、J=3K−2D 均已对照 `math.ts` 核实）。至此全部 14 个内置预置都有不少于 40 字的使用说明。

### 国际化

组件内零硬编码自然语言（界面文字全由 `help.labels` 与 `help.usage` 传入）。`locales.ts` 在 zh 与 en 各新增 6 键：`indicator.helpButton`、`indicator.helpHeading`、`indicator.helpParams`、`indicator.helpDefaultValue`、`indicator.helpRange`、`indicator.helpNoDescription`；关闭按钮复用既有 `manager.close` 键。全库 zh 键由 1170 增至 1176，26 条豁免不变；已按序重建 `client-ui-trading`、`dsh-i18n`、`client-ui-indicators` 使中央词典同步（沿用 [集中式 i18n](./2026-09-03-centralized-i18n-zh-cn.md) 约定）。

## Alternatives considered

- **只用原生 `title` 属性做浏览器提示**：只能在悬浮触发（用户要求「悬浮或者点击」），无法展示结构化参数表与排版良好的长说明，还会与自定义浮层重复弹出两层提示，否决。
- **前端单独维护一份预置帮助文案映射表**：与 `IndicatorDefinition.description` 形成两份事实，改指标口径时容易不同步，Agent 工具也看不到这份前端文案；改为补齐预置自身 `description` 单源共用，否决重复映射。
- **在图例行内用相对父容器的 `position: absolute` 直接画浮层**：底部副图会被图表下边界或窗口裁切，右侧价格轴附近会被裁切，且多层 `zIndex` 易与十字光标标签叠错；改为 Portal + fixed 视口内夹取定位，否决。
- **每个分量（如 `主力20`、`主短5`）后面各放一个 `?`**：一屏出现几十个重复问号反而挤乱图例行，且用户要的是「指标的使用方法」按指标粒度给说明；改为每个指标组行尾放一个，否决。
- **浮层先放使用方法正文、再放参数表（初稿）**：Chrome 截图实读发现长说明（如集中度 585 字）会把参数表挤到滚动区下面；改为参数表前置并把最大高度从 380px 提到 460px，参数第一屏即可见。

## Consequences

- **改动文件**：新增 `packages/client-ui-trading/src/client/IndicatorHelpButton.tsx`、`packages/client-ui-trading/src/client/MainIndicatorReadout.tsx`、`packages/client-ui-trading/src/client/main-indicator-readout.module.css`、`packages/client-ui-trading/test/indicator-help-button.test.ts`、`packages/indicators/test/preset-descriptions.test.ts`、`packages/client-ui-trading/harness/indicator-help.harness.tsx`；修改 `TvChart.tsx`（`TvIndicatorGroup.help` 与副图渲染）、`QuoteStage.tsx`（`groupHelpMap` 与主/副图行接入）、`locales.ts`、`packages/indicators/src/presets.ts`（7 条 description）；`quote-stage-render-scope.test.tsx` 两处副图 props 键集合期望同步加入 `'help'` 并断言 `emptyNotice` 仍然只出现在占位组；本篇新 Note 与行高抖动既有 Note 更新。零 `package.json` / 锁文件变更。
- **测试与门禁**：`indicators` 266 例全过（新增预置说明完整性 2 例，覆盖全部 14 个预置 `description` 非空且 ≥40 字及关键用法词汇）；`client-ui-trading` 808 例全过（新增 `IndicatorHelpButton` 单测 7 例：构建器兜底、悬浮展开与移出收起、140ms 宽限内移入浮层保持展开、点击固定与关闭按钮、Esc 与外部点击关闭、事件不冒泡对照验证、无参数不显示空参数区）；`test:audit` 无新增测试债，`i18n:check` 通过（1176 个 zh 键、26 条豁免不变）。
- **真实 Chrome 验收**：`indicator-help.harness.tsx` 挂真实 `TvChart` 与生产预置 `description`、生产 `zh` 词典标签，**5/5 步通过、exit 0**：确认 3 个 `?` 按钮高度 ≤15px、包装层 `pointer-events: auto` 且紧跟图例文字末尾；悬浮出浮层含用法与参数（5–120 范围）且在视口内；未固定移开鼠标收起；点击固定后移开鼠标仍展开 `净吸筹diff` 专属内容；按 Esc 成功关闭后点开主图 `MA` 的 `?` 显示新补的 MA 金叉/周期 0 隐藏说明。Lead 已实读调整前与调整后的截图，确认参数表前置后版面干净、参数与正文均清晰可读。
- **Agent 端附带收益**：由于补齐的是 `IndicatorDefinition.description`，`indicator_list` 等读指标清单的 Agent 工具同步获得了这 7 个经典预置的中文用法与边界说明，无需额外接线。
- **关联记录**：[主图读数行高度稳定契约](../bug-fix/2026-09-15-quote-readout-row-height-jitter.md)、[集中式 i18n](./2026-09-03-centralized-i18n-zh-cn.md)、[流通市值筹码集中度与净吸筹diff 预置说明](./2026-12-21-float-chip-concentration-indicator.md)。
