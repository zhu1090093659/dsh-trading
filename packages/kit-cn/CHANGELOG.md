# @dshtrading/kit-cn

## 0.14.1

### Patch Changes

- **图表策略信号接入 Host SSOT 与 Agent 投屏联动**：移除 `QuoteStage` 硬编码 EMA(12/26) 占位信号，在 `@dshtrading/strategies` 新增持久化 `ChartSignalStore` 与 `strategy_activate` / `strategy_deactivate` 工具（`strategy_list` 同步返回激活状态），在 `@dshtrading/bot-api` 提供 `GET / PUT / DELETE /chart/signals` 与 `'chart'` SSE 失效同步，前端以 `SignalPicker` 支持全名册单选策略、浮点步进参数编辑与按标的覆盖/恢复全局。
- **同宿主运行时兼容性指纹（`runtimeCompat`）与同版本运行时自愈**：在桌面构建、运行时覆盖包打包与清单合并阶段计算并校验平台无关的 `runtimeCompat` 指纹；更新器同时校验宿主版本与 `runtimeCompat`，当同宿主下内置裁剪清单或外部依赖变化时自动切换至运行时覆盖层，并支持已通过旧增量升至同版本但缺失新运行时包的客户端自动自愈。
- **内置交易技能整合与插件隔离（15 → 9）**：将全部交易运行时技能收敛至插件包内（`@dshtrading/base` 8 项 + `@dshtrading/kit-crypto` 1 项），移除仓库 `.agents/skills/` 中的交易技能避免泄漏至其它 harness，合并 6 份市场风控清单为统一的 `trading-risk-checklist` + 分市场参考文档，清理过时脚本与重复副本并补齐完整性与防泄漏测试门禁。
- **测试稳定性与跨平台兼容修复**：放宽指标 `BUG-139` 真实 VM PBT 超时下限并修复 `kit-helpers` 技能路径断言在 Windows 路径分隔符下的兼容性问题。
- Updated dependencies
  - @dshtrading/base@0.14.1
  - @dshtrading/indicators@0.14.1
  - @dshtrading/api@0.14.1
  - @dshtrading/connector-akshare@0.14.1
  - @dshtrading/connector-hithink@0.14.1
  - @dshtrading/dsh-home@0.14.1
  - @dshtrading/knowledge@0.14.1

## 0.14.0

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.14.0
  - @dshtrading/api@0.14.0
  - @dshtrading/connector-akshare@0.14.0
  - @dshtrading/connector-hithink@0.14.0
  - @dshtrading/dsh-home@0.14.0
  - @dshtrading/indicators@0.14.0
  - @dshtrading/knowledge@0.14.0

## 0.13.5

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @dshtrading/base@0.13.5
  - @dshtrading/api@0.13.5
  - @dshtrading/connector-akshare@0.13.5
  - @dshtrading/connector-hithink@0.13.5
  - @dshtrading/dsh-home@0.13.5
  - @dshtrading/indicators@0.13.5
  - @dshtrading/knowledge@0.13.5

## 0.13.4

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.13.4
  - @dshtrading/api@0.13.4
  - @dshtrading/connector-akshare@0.13.4
  - @dshtrading/connector-hithink@0.13.4
  - @dshtrading/dsh-home@0.13.4
  - @dshtrading/indicators@0.13.4
  - @dshtrading/knowledge@0.13.4

## 0.13.3

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.13.3
  - @dshtrading/api@0.13.3
  - @dshtrading/connector-akshare@0.13.3
  - @dshtrading/connector-hithink@0.13.3
  - @dshtrading/dsh-home@0.13.3
  - @dshtrading/indicators@0.13.3
  - @dshtrading/knowledge@0.13.3

## 0.13.2

### Patch Changes

- @dshtrading/api@0.13.2
- @dshtrading/base@0.13.2
- @dshtrading/connector-akshare@0.13.2
- @dshtrading/connector-hithink@0.13.2
- @dshtrading/dsh-home@0.13.2
- @dshtrading/indicators@0.13.2
- @dshtrading/knowledge@0.13.2

## 0.13.1

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.13.1
  - @dshtrading/api@0.13.1
  - @dshtrading/connector-akshare@0.13.1
  - @dshtrading/connector-hithink@0.13.1
  - @dshtrading/dsh-home@0.13.1
  - @dshtrading/indicators@0.13.1
  - @dshtrading/knowledge@0.13.1

## 0.13.0

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.13.0
  - @dshtrading/api@0.13.0
  - @dshtrading/connector-akshare@0.13.0
  - @dshtrading/connector-hithink@0.13.0
  - @dshtrading/dsh-home@0.13.0
  - @dshtrading/indicators@0.13.0
  - @dshtrading/knowledge@0.13.0

## 0.12.8

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.8
  - @dshtrading/api@0.12.8
  - @dshtrading/connector-akshare@0.12.8
  - @dshtrading/connector-hithink@0.12.8
  - @dshtrading/dsh-home@0.12.8
  - @dshtrading/indicators@0.12.8
  - @dshtrading/knowledge@0.12.8

## 0.12.7

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.7
  - @dshtrading/api@0.12.7
  - @dshtrading/connector-akshare@0.12.7
  - @dshtrading/connector-hithink@0.12.7
  - @dshtrading/dsh-home@0.12.7
  - @dshtrading/indicators@0.12.7
  - @dshtrading/knowledge@0.12.7

## 0.12.6

### Patch Changes

- Updated dependencies
- Updated dependencies
  - @dshtrading/base@0.12.6
  - @dshtrading/api@0.12.6
  - @dshtrading/connector-akshare@0.12.6
  - @dshtrading/connector-hithink@0.12.6
  - @dshtrading/dsh-home@0.12.6
  - @dshtrading/indicators@0.12.6
  - @dshtrading/knowledge@0.12.6

## 0.12.5

### Patch Changes

- @dshtrading/api@0.12.5
- @dshtrading/base@0.12.5
- @dshtrading/connector-akshare@0.12.5
- @dshtrading/connector-hithink@0.12.5
- @dshtrading/dsh-home@0.12.5
- @dshtrading/indicators@0.12.5
- @dshtrading/knowledge@0.12.5

## 0.12.4

### Patch Changes

- @dshtrading/api@0.12.4
- @dshtrading/base@0.12.4
- @dshtrading/connector-akshare@0.12.4
- @dshtrading/connector-hithink@0.12.4
- @dshtrading/dsh-home@0.12.4
- @dshtrading/indicators@0.12.4
- @dshtrading/knowledge@0.12.4

## 0.12.3

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.3
  - @dshtrading/api@0.12.3
  - @dshtrading/connector-akshare@0.12.3
  - @dshtrading/connector-hithink@0.12.3
  - @dshtrading/dsh-home@0.12.3
  - @dshtrading/indicators@0.12.3
  - @dshtrading/knowledge@0.12.3

## 0.12.2

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.2
  - @dshtrading/api@0.12.2
  - @dshtrading/connector-akshare@0.12.2
  - @dshtrading/connector-hithink@0.12.2
  - @dshtrading/dsh-home@0.12.2
  - @dshtrading/indicators@0.12.2
  - @dshtrading/knowledge@0.12.2

## 0.12.1

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.1
  - @dshtrading/api@0.12.1
  - @dshtrading/connector-akshare@0.12.1
  - @dshtrading/connector-hithink@0.12.1
  - @dshtrading/dsh-home@0.12.1
  - @dshtrading/indicators@0.12.1
  - @dshtrading/knowledge@0.12.1

## 0.12.0

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.12.0
  - @dshtrading/api@0.12.0
  - @dshtrading/connector-akshare@0.12.0
  - @dshtrading/connector-hithink@0.12.0
  - @dshtrading/dsh-home@0.12.0
  - @dshtrading/indicators@0.12.0
  - @dshtrading/knowledge@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies
  - @dshtrading/indicators@0.11.0
  - @dshtrading/base@0.11.0
  - @dshtrading/api@0.11.0
  - @dshtrading/connector-akshare@0.11.0
  - @dshtrading/connector-hithink@0.11.0
  - @dshtrading/dsh-home@0.11.0
  - @dshtrading/knowledge@0.11.0

## 0.10.3

### Patch Changes

- @dshtrading/api@0.10.3
- @dshtrading/base@0.10.3
- @dshtrading/connector-akshare@0.10.3
- @dshtrading/connector-hithink@0.10.3
- @dshtrading/dsh-home@0.10.3
- @dshtrading/indicators@0.10.3
- @dshtrading/knowledge@0.10.3

## 0.10.2

### Patch Changes

- @dshtrading/api@0.10.2
- @dshtrading/base@0.10.2
- @dshtrading/connector-akshare@0.10.2
- @dshtrading/connector-hithink@0.10.2
- @dshtrading/dsh-home@0.10.2
- @dshtrading/indicators@0.10.2
- @dshtrading/knowledge@0.10.2

## 0.10.1

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.10.1
  - @dshtrading/api@0.10.1
  - @dshtrading/connector-akshare@0.10.1
  - @dshtrading/connector-hithink@0.10.1
  - @dshtrading/dsh-home@0.10.1
  - @dshtrading/indicators@0.10.1
  - @dshtrading/knowledge@0.10.1

## 0.10.0

### Minor Changes

- 0.10.0 升级适配 DSH SDK 0.2.3-alpha.3 世代（React 19 / Node 24），新增 DV-ZScore 主图建仓指标并加固 ETF 托底与交易界面体验。

  - **SDK 0.2.3-alpha.3 / React 19 / Node 24 适配**：全家族对齐 `@deepseek-ai` 0.2.3-alpha.3 与 Cordis 4.2 世代；`@dshtrading/api` 统一导出 `registerToolIfAbsent`，`@dshtrading/base` 与 `@dshtrading/bot-api` 迁移至可组合根工具注册表与 `ToolExecutionPipeline`；五处 HTTP 路由迁至 `dsh-host-webserver` `auth: 'required'` peer 准入；桌面运行载荷与 CI 统一到 Node 24（v24.22.3）并更新 mygo 平台包裁剪映射。
  - **`@dshtrading/indicators` / `@dshtrading/client-ui-trading`**：新增 DV-ZScore 主图预设指标，支持按标的保存参数、按起始日渲染、对称做空建仓及按手数与周期动态调整基础仓位；交易界面默认折叠启动对话栏。
  - **`@dshtrading/kit-cn`**：修复 ETF 托底空缓存投毒与单所断崖问题，增加成分清单完整性校验与缺口自愈。

### Patch Changes

- Updated dependencies
  - @dshtrading/api@0.10.0
  - @dshtrading/base@0.10.0
  - @dshtrading/indicators@0.10.0
  - @dshtrading/connector-akshare@0.10.0
  - @dshtrading/connector-hithink@0.10.0
  - @dshtrading/knowledge@0.10.0
  - @dshtrading/dsh-home@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/api@0.9.1
- @dshtrading/base@0.9.1
- @dshtrading/connector-akshare@0.9.1
- @dshtrading/connector-hithink@0.9.1
- @dshtrading/dsh-home@0.9.1
- @dshtrading/indicators@0.9.1
- @dshtrading/knowledge@0.9.1

## 0.9.0

### Minor Changes

- 0.9.0 新增网络代理配置（默认跟随系统代理）、外置工具网关与 MCP/CLI 安全加固，以及「ETF 托底」副图指标。

  - **`@dshtrading/router` / `@dshtrading/client-ui-settings` / `@dshtrading/bot-api`**：支持全局网络代理与系统代理默认策略，新增设置页代理配置面板、运行时探测与 CLI 代理适配（桌面壳 `desktop/` 同步接入代理注入）。
  - **`@dshtrading/bot-api`**：新增本机外置工具网关（HTTP / MCP / `dsh-trading-tool` CLI），并加固通配符绑定、鉴权边界、MCP 权限范围与 CLI 初始化流程。
  - **`@dshtrading/indicators` / `@dshtrading/kit-cn` / `@dshtrading/client-ui-trading`**：新增「ETF 托底」副图指标量化救市深度与广度，支持中证全指 `000985` 全市场口径，并将数据层迁入 `@dshtrading/kit-cn` 脱离行情路由门控。

### Patch Changes

- Updated dependencies
  - @dshtrading/indicators@0.9.0
  - @dshtrading/api@0.9.0
  - @dshtrading/connector-akshare@0.9.0
  - @dshtrading/dsh-home@0.9.0
  - @dshtrading/base@0.9.0
  - @dshtrading/connector-hithink@0.9.0
  - @dshtrading/knowledge@0.9.0

## 0.8.0

### Patch Changes

- @dshtrading/api@0.8.0
- @dshtrading/base@0.8.0
- @dshtrading/connector-hithink@0.8.0
- @dshtrading/indicators@0.8.0
- @dshtrading/knowledge@0.8.0

## 0.7.1

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.7.1
  - @dshtrading/api@0.7.1
  - @dshtrading/connector-hithink@0.7.1
  - @dshtrading/indicators@0.7.1
  - @dshtrading/knowledge@0.7.1

## 0.7.0

### Patch Changes

- Updated dependencies [8882933]
- Updated dependencies [27cd885]
  - @dshtrading/indicators@0.7.0
  - @dshtrading/knowledge@0.7.0
  - @dshtrading/base@0.7.0
  - @dshtrading/api@0.7.0
  - @dshtrading/connector-hithink@0.7.0

## 0.6.3

### Patch Changes

- Updated dependencies
  - @dshtrading/base@0.6.3
  - @dshtrading/api@0.6.3
  - @dshtrading/connector-hithink@0.6.3
  - @dshtrading/indicators@0.6.3
  - @dshtrading/knowledge@0.6.3

## 0.6.2

### Patch Changes

- Updated dependencies [a838864]
- Updated dependencies [add0db1]
  - @dshtrading/api@0.6.2
  - @dshtrading/base@0.6.2
  - @dshtrading/connector-hithink@0.6.2
  - @dshtrading/indicators@0.6.2
  - @dshtrading/knowledge@0.6.2

## 0.6.1

### Patch Changes

- @dshtrading/api@0.6.1
- @dshtrading/connector-hithink@0.6.1
- @dshtrading/indicators@0.6.1
- @dshtrading/knowledge@0.6.1

## 0.6.0

### Patch Changes

- @dshtrading/api@0.6.0
- @dshtrading/connector-hithink@0.6.0
- @dshtrading/indicators@0.6.0
- @dshtrading/knowledge@0.6.0

## 0.5.0

### Patch Changes

- Updated dependencies
  - @dshtrading/knowledge@0.5.0
  - @dshtrading/api@0.5.0
  - @dshtrading/connector-hithink@0.5.0
  - @dshtrading/indicators@0.5.0

## 0.4.1

### Patch Changes

- @dshtrading/api@0.4.1
- @dshtrading/connector-hithink@0.4.1
- @dshtrading/indicators@0.4.1
- @dshtrading/knowledge@0.4.1

## 0.4.0

### Patch Changes

- @dshtrading/api@0.4.0
- @dshtrading/connector-hithink@0.4.0
- @dshtrading/indicators@0.4.0
- @dshtrading/knowledge@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [152c0c0]
  - @dshtrading/api@0.3.0
  - @dshtrading/connector-hithink@0.3.0
  - @dshtrading/indicators@0.3.0
  - @dshtrading/knowledge@0.3.0

## 0.2.1

### Patch Changes

- @dshtrading/api@0.2.1
- @dshtrading/connector-hithink@0.2.1
- @dshtrading/indicators@0.2.1
- @dshtrading/knowledge@0.2.1

## 0.2.0

### Patch Changes

- Updated dependencies [41dc2be]
  - @dshtrading/indicators@0.2.0
  - @dshtrading/api@0.2.0
  - @dshtrading/connector-hithink@0.2.0
  - @dshtrading/knowledge@0.2.0

## 0.1.6

### Patch Changes

- @dshtrading/api@0.1.6
- @dshtrading/connector-hithink@0.1.6
- @dshtrading/indicators@0.1.6
- @dshtrading/knowledge@0.1.6

## 0.1.5

### Patch Changes

- @dshtrading/api@0.1.5
- @dshtrading/connector-hithink@0.1.5
- @dshtrading/indicators@0.1.5
- @dshtrading/knowledge@0.1.5

## 0.1.4

### Patch Changes

- @dshtrading/api@0.1.4
- @dshtrading/connector-hithink@0.1.4
- @dshtrading/indicators@0.1.4
- @dshtrading/knowledge@0.1.4

## 0.1.3

### Patch Changes

- @dshtrading/api@0.1.3
- @dshtrading/connector-hithink@0.1.3
- @dshtrading/indicators@0.1.3
- @dshtrading/knowledge@0.1.3

## 0.1.2

### Patch Changes

- @dshtrading/api@0.1.2
- @dshtrading/connector-hithink@0.1.2
- @dshtrading/indicators@0.1.2
- @dshtrading/knowledge@0.1.2

## 0.1.1

### Patch Changes

- @dshtrading/api@0.1.1
- @dshtrading/connector-hithink@0.1.1
- @dshtrading/indicators@0.1.1
- @dshtrading/knowledge@0.1.1
