# @dshtrading/kit-global

## 0.14.1

### Patch Changes

- **图表策略信号接入 Host SSOT 与 Agent 投屏联动**：移除 `QuoteStage` 硬编码 EMA(12/26) 占位信号，在 `@dshtrading/strategies` 新增持久化 `ChartSignalStore` 与 `strategy_activate` / `strategy_deactivate` 工具（`strategy_list` 同步返回激活状态），在 `@dshtrading/bot-api` 提供 `GET / PUT / DELETE /chart/signals` 与 `'chart'` SSE 失效同步，前端以 `SignalPicker` 支持全名册单选策略、浮点步进参数编辑与按标的覆盖/恢复全局。
- **同宿主运行时兼容性指纹（`runtimeCompat`）与同版本运行时自愈**：在桌面构建、运行时覆盖包打包与清单合并阶段计算并校验平台无关的 `runtimeCompat` 指纹；更新器同时校验宿主版本与 `runtimeCompat`，当同宿主下内置裁剪清单或外部依赖变化时自动切换至运行时覆盖层，并支持已通过旧增量升至同版本但缺失新运行时包的客户端自动自愈。
- **内置交易技能整合与插件隔离（15 → 9）**：将全部交易运行时技能收敛至插件包内（`@dshtrading/base` 8 项 + `@dshtrading/kit-crypto` 1 项），移除仓库 `.agents/skills/` 中的交易技能避免泄漏至其它 harness，合并 6 份市场风控清单为统一的 `trading-risk-checklist` + 分市场参考文档，清理过时脚本与重复副本并补齐完整性与防泄漏测试门禁。
- **测试稳定性与跨平台兼容修复**：放宽指标 `BUG-139` 真实 VM PBT 超时下限并修复 `kit-helpers` 技能路径断言在 Windows 路径分隔符下的兼容性问题。
- Updated dependencies
  - @dshtrading/base@0.14.1

## 0.14.0

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.14.0

## 0.13.5

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @dshtrading/base@0.13.5

## 0.13.4

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.13.4

## 0.13.3

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.13.3

## 0.13.2

### Patch Changes

- @dshtrading/base@0.13.2

## 0.13.1

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.13.1

## 0.13.0

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.13.0

## 0.12.8

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.8

## 0.12.7

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.7

## 0.12.6

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @dshtrading/base@0.12.6

## 0.12.5

### Patch Changes

- @dshtrading/base@0.12.5

## 0.12.4

### Patch Changes

- @dshtrading/base@0.12.4

## 0.12.3

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.3

## 0.12.2

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.2

## 0.12.1

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.1

## 0.12.0

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.0

## 0.11.0

### Patch Changes

- @dshtrading/base@0.11.0

## 0.10.3

### Patch Changes

- @dshtrading/base@0.10.3

## 0.10.2

### Patch Changes

- @dshtrading/base@0.10.2

## 0.10.1

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.10.1

## 0.10.0

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/base@0.9.1

## 0.9.0

### Patch Changes

- @dshtrading/base@0.9.0

## 0.8.0

### Patch Changes

- @dshtrading/base@0.8.0

## 0.7.1

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.7.1

## 0.7.0

### Patch Changes

- @dshtrading/base@0.7.0

## 0.6.3

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.6.3

## 0.6.2

### Patch Changes

- @dshtrading/base@0.6.2

## 0.6.1

### Patch Changes

- @dshtrading/api@0.6.1

## 0.6.0

### Patch Changes

- @dshtrading/api@0.6.0

## 0.5.0

### Patch Changes

- @dshtrading/api@0.5.0

## 0.4.1

### Patch Changes

- @dshtrading/api@0.4.1

## 0.4.0

### Minor Changes

- e399b62: global 市场 market-group 平权：新市场分组从「base 寄居」升格为完整 bundle + kit 形态（照 2026-09-12 futures 先例）。

  - `@dshtrading/global`（新包）：市场 bundle——host 面 `dsh-trading-global-installer`（boot 时幂等贡献 global-trader preset 切片）+ host 面数据行 `dsh-trading-global-dataplane-jin10`（自 base 迁入，金十源注册 `(global, jin10)` 进行情注册表）；preset 资产 global-trader（connector 组 `isolate: tradingGlobalMarketData` + kit 行）。
  - `@dshtrading/kit-global`（新包）：skill provider——`global-risk-checklist`（杠杆/隔夜利息/休市跳空/数据行情/美元计价）+ 四个共享技能，base role-skill 白名单全量可解析。
  - `@dshtrading/connector-jin10`：新增 preset 面入口 `./global-plugin`（隔离组内直接 provide `tradingGlobalMarketData`，与 host 面 dataplane 分工，避免重复注册响亮失败）。
  - `@dshtrading/base`：`MARKETS`/`ORDER_GATE_PATTERN`/research-tools markets 扩 `global`；persona 市场枚举文案同步；base patch 不再持有 global dataplane 行（改由 bundle 认领）。
  - 部署面：`@dshtrading/global` 需进 profile 直接依赖（desktop build-runtime 两清单已纳入；已装 profile 需 `dsh plugin add` + 刷新后生效）。

### Patch Changes

- @dshtrading/api@0.4.0
