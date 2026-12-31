# @dshtrading/client-ui-settings

## 0.14.1

### Patch Changes

- @dshtrading/router@0.14.1

## 0.14.0

### Patch Changes

- @dshtrading/router@0.14.0

## 0.13.5

### Patch Changes

- **完善 Windows 安装目录保护与 0.4.1 主题圆角适配**：Windows MyGo 壳向宿主注入 `DSH_DESKTOP_INSTALLATION_DIRECTORY` 并在 `workspace-controller` 覆盖中匹配 `trading-web` profile；修复 5 个样式模块中的 7 个幻影 `--dsw-alias-*` 令牌，并为 15 个样式模块的 32 处圆形、胶囊与开关规则补齐 `corner-shape: round`。
  - @dshtrading/router@0.13.5

## 0.13.4

### Patch Changes

- @dshtrading/router@0.13.4

## 0.13.3

### Patch Changes

- @dshtrading/router@0.13.3

## 0.13.2

### Patch Changes

- @dshtrading/router@0.13.2

## 0.13.1

### Patch Changes

- @dshtrading/router@0.13.1

## 0.13.0

### Patch Changes

- @dshtrading/router@0.13.0

## 0.12.8

### Patch Changes

- @dshtrading/router@0.12.8

## 0.12.7

### Patch Changes

- @dshtrading/router@0.12.7

## 0.12.6

### Patch Changes

- @dshtrading/router@0.12.6

## 0.12.5

### Patch Changes

- @dshtrading/router@0.12.5

## 0.12.4

### Patch Changes

- **软件更新面板优化（`@dshtrading/client-ui-updater`）**：将跨宿主世代升级告警与操作按钮（立即更新 / 前往 GitHub 下载完整安装包 / 重启应用）置顶到更新说明上方并收紧说明框高度，确保 640px 弹窗首屏可见；「上次检查」与发布日期改为本地时区格式化；手动点击检查更新增加显式状态反馈并渲染 `actionError` 错误提示。
- **插件管理入口恢复与全局面板浮层呈现（`@dshtrading/client-ui-trading` / `@dshtrading/client-ui-settings`）**：新增 `GlobalPanelHost` 与 `shell-pad.css` 规则 17，在对话列折叠或右缘页签开启时仍以居中宽幅浮层完整呈现官方插件管理页（层级低于官方安装/卸载弹窗与下拉菜单）；在设置页按宿主能力条件注册「插件管理」入口，并隔离插件详情页嵌套渲染避免误关闭。
  - @dshtrading/router@0.12.4

## 0.12.3

### Patch Changes

- @dshtrading/router@0.12.3

## 0.12.2

### Patch Changes

- @dshtrading/router@0.12.2

## 0.12.1

### Patch Changes

- @dshtrading/router@0.12.1

## 0.12.0

### Patch Changes

- @dshtrading/router@0.12.0

## 0.11.0

### Patch Changes

- @dshtrading/router@0.11.0

## 0.10.3

### Patch Changes

- @dshtrading/router@0.10.3

## 0.10.2

### Patch Changes

- @dshtrading/router@0.10.2

## 0.10.1

### Patch Changes

- @dshtrading/router@0.10.1

## 0.10.0

### Minor Changes

- 0.10.0 升级适配 DSH SDK 0.2.3-alpha.3 世代（React 19 / Node 24），新增 DV-ZScore 主图建仓指标并加固 ETF 托底与交易界面体验。

  - **SDK 0.2.3-alpha.3 / React 19 / Node 24 适配**：全家族对齐 `@deepseek-ai` 0.2.3-alpha.3 与 Cordis 4.2 世代；`@dshtrading/api` 统一导出 `registerToolIfAbsent`，`@dshtrading/base` 与 `@dshtrading/bot-api` 迁移至可组合根工具注册表与 `ToolExecutionPipeline`；五处 HTTP 路由迁至 `dsh-host-webserver` `auth: 'required'` peer 准入；桌面运行载荷与 CI 统一到 Node 24（v24.22.3）并更新 mygo 平台包裁剪映射。
  - **`@dshtrading/indicators` / `@dshtrading/client-ui-trading`**：新增 DV-ZScore 主图预设指标，支持按标的保存参数、按起始日渲染、对称做空建仓及按手数与周期动态调整基础仓位；交易界面默认折叠启动对话栏。
  - **`@dshtrading/kit-cn`**：修复 ETF 托底空缓存投毒与单所断崖问题，增加成分清单完整性校验与缺口自愈。

### Patch Changes

- Updated dependencies
  - @dshtrading/router@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/router@0.9.1

## 0.9.0

### Minor Changes

- 0.9.0 新增网络代理配置（默认跟随系统代理）、外置工具网关与 MCP/CLI 安全加固，以及「ETF 托底」副图指标。

  - **`@dshtrading/router` / `@dshtrading/client-ui-settings` / `@dshtrading/bot-api`**：支持全局网络代理与系统代理默认策略，新增设置页代理配置面板、运行时探测与 CLI 代理适配（桌面壳 `desktop/` 同步接入代理注入）。
  - **`@dshtrading/bot-api`**：新增本机外置工具网关（HTTP / MCP / `dsh-trading-tool` CLI），并加固通配符绑定、鉴权边界、MCP 权限范围与 CLI 初始化流程。
  - **`@dshtrading/indicators` / `@dshtrading/kit-cn` / `@dshtrading/client-ui-trading`**：新增「ETF 托底」副图指标量化救市深度与广度，支持中证全指 `000985` 全市场口径，并将数据层迁入 `@dshtrading/kit-cn` 脱离行情路由门控。

### Patch Changes

- Updated dependencies
  - @dshtrading/router@0.9.0

## 0.8.0

### Patch Changes

- @dshtrading/router@0.8.0

## 0.7.1

### Patch Changes

- 0.7.0 之后主干的四处现场修复（桌面壳 mygo 与根测试入口的改动不随包分发，不进包产物）。

  - **`@dshtrading/base`**：两阶段启动器适配宿主 0.2.2。宿主把 `tools` 从
    `system-prompt/assemble` 装配体里移走（服务在瀑布之后自行追加），`assembled.tools.map`
    直接抛 TypeError，研究员及其委派预设**每次首轮都崩**——改为读 `agent.ctx.tools.definitions(agent)`
    做组合判定。恢复首轮工具收窄：组装期已拿不到能影响本步的裁剪杠杆（返回的 tools 被丢弃），
    改为 `agent/status` 首次 running 时对未晋升会话 `agent.ctx.tools.restrict({ allow })`，
    限制在 `step/end`、`turn/end` 同步释放。trading-web 真机取证：研究员与委派预设首轮
    request/header 均为三个工具，模型调用一次工具后下一轮 139，宿主重启后续会话首轮仍 139。
    回归用例 `test/tool-bootstrap-assemble.test.ts`。

  - **`@dshtrading/client-ui-updater`**：`available` 改为按磁盘版本现算。它原本是上次检查那一刻的
    结论、家族版本却取宿主启动快照，增量 `apply` 或换包/reseed 之后 `state.json` 与内存里的
    `available: true` 都不再成立，右缘红点与面板一直挂着「发现新版本 X」，点「立即更新」还会
    白下载同一版 payload。家族版本改从 `client-ui-updater/package.json` 现读，`check`/`GET /state`/
    `POST /apply` 共用 `availabilityOf` 一个判据；`start()` 对账并就地改写 `state.json`。回归 4 例。

  - **`@dshtrading/client-ui-trading`**：KDAS 关键日线增删当场生效。主图叠加序列只在「组首次出现」时
    按当时输出集建立，而每条关键日是独立输出键，新增拿不到序列、移除撤不下序列，用户只能整页刷新；
    `syncIndicators` 改为组内输出结构 diff（先建缺席输出序列、再撤消失的输出序列、最后统一刷新），
    既有序列引用不变，视窗与 ticker 推进不受影响。借壳期间（`body[data-dshtrading-plugin-host='on']`）
    把会话列与主面板重新显形，插件整页不再失去布局盒。

  - **`@dshtrading/client-ui-settings`**：插件分区等待多出 `blocked` 结论——有内容但拿不到布局盒时
    超时点报「插件页被当前布局遮住」并给重试按钮，布局盒回来自动接管，慢、坏、被遮三种情形都不留白屏。
  - @dshtrading/router@0.7.1

## 0.7.0

### Patch Changes

- @dshtrading/router@0.7.0

## 0.6.3

### Patch Changes

- @dshtrading/router@0.6.3

## 0.6.2

### Patch Changes

- 86bb962: 设置页与 CCXT 连接器的「声明面」收窄到实现事实：

  - 设置页 provider 登记项按连接器 dataplane 的真实注册面改值（ibkr `['us']`、akshare `['cn']`、
    tiger `['hk']`；futu 行情面 hk+us 与实现一致）；futu 的 env 提示改指 Config 字段
    `gatewayUrl`（`FUTU_HOST` 从未被读取），`provider.envPrefix` 改中性措辞；bybit Secret 占位改
    `BYBIT_SECRET_KEY`（原先写 `BYBIT_API_SECRET`，与 schema 默认名不符）。
  - `connector-ccxt` 的所名面在同一天的后续变更里先收窄、再补齐：`SUPPORTED_EXCHANGES` 最终登记九所
    （binance/okx/bybit/gateio/kucoin/kraken/coinbase/bitfinex/htx，各一条真实直连分支），`getKlines`
    撤掉 `exchange` 形参（只剩 binance 一条路径，非 binance 的 `defaultExchange` 在请求前结构化拒绝）；
    登记面之外的所名仍在任何网络请求之前抛 `TRADING_NOT_IMPLEMENTED`（此前 6 个所名静默落 Binance
    兜底，选 `kraken` 会拿到 Binance 报价），两个工具的 `exchange` 枚举与描述同步。
  - 新增设置页登记项一致性测试（用真 dataplane 模块断言登记项 = 注册面）与 CCXT 所名面
    fail-closed 用例（拒绝路径零请求 + 三所分支 + 枚举断言）。
  - @dshtrading/router@0.6.2

## 0.6.1

### Patch Changes

- @dshtrading/router@0.6.1

## 0.6.0

### Patch Changes

- @dshtrading/router@0.6.0

## 0.5.0

### Minor Changes

- DSH 宿主 cohort 前移到 `0.2.0-rc.2`，新增银河星耀数智 A 股数据源，并收口一批客户端图表与适配缺陷。

  - `@dshtrading/base`：宿主 floor 与内置面随 official cohort 前移（移除 0.1.7 失效的内置插件，
    改用原生面；role presets 迁到 agent-preset registry 运行时注册）。
  - `@dshtrading/connector-xysz`：接入银河星耀数智（AmazingData/tgw）A 股数据源，含真实网络
    原始响应证据与健康/品种/K 线/盘口数据面。
  - `@dshtrading/client-ui-trading`：会话寻址与草稿附件 API 适配官方面；副图 legend 下漂修复。
  - `@dshtrading/client-ui-settings`：适配 configForms 与 locale 合并的宿主迁移。
  - `@dshtrading/client-ui-special-indicators`：拉数据不再整屏清空（桥 SWR 陈旧回源 + 面板缓存优先）、
    图表铺满中栏并移除宽度上限、图例移出绘图区。
  - `@dshtrading/knowledge`：作者字段跨平台归一（别名表 + 入库/写盘/读盘三处接线）。

### Patch Changes

- @dshtrading/router@0.5.0

## 0.4.1

### Patch Changes

- @dshtrading/router@0.4.1

## 0.4.0

### Patch Changes

- @dshtrading/router@0.4.0

## 0.3.0

### Minor Changes

- 152c0c0: 金十数据接入面扩展：设置卡片 + GUI 快讯面板 + `global` 市场数据面（行情接市场路由）。

  - `@dshtrading/connector-jin10`：新增 `tradingFlashFeed` 快讯源（桥与工具面共用取数）与
    `global` 市场数据面（`market-data.ts`：报价/K 线/品种名册/轮询订阅；分钟 K 线按桶本地聚合，
    最多拼 300 分钟窗口 → 支持 `1m/3m/5m/15m/30m/1h`，日线及以上显式报错）+ 数据面插件行
    `@dshtrading/connector-jin10/dataplane`。
  - `@dshtrading/api`：新增 `FlashFeedService` 契约与 Context 增强 `tradingFlashFeed` /
    `tradingGlobalMarketData`。
  - `@dshtrading/router`：provider 词汇新增 `jin10`，`DEFAULT_MARKETS` 新增
    `global: { provider: 'jin10' }`，品种目录新增 `global`（零静态种子，经 `listInstruments` 动态注入）。
  - `@dshtrading/base`：新增数据面行 `dsh-trading-global-dataplane-jin10`（global 无 bundle/kit，归 base）。
  - `@dshtrading/client-ui-trading`：中栏新增「快讯」视图（轮询 + 关键词搜索 + 翻页，复用新闻面板渲染）
    与桥端点 `GET /dshtrading/api/flash`；市场词汇新增 `global`（侧栏/自选/行情面板/指数条/周期与时段模型）。
  - `@dshtrading/client-ui-settings`：交易设置区新增市场无关的「市场快讯数据源」卡片（金十 MCP Token，
    与 provider 凭据同键）与「全球」市场 tab（jin10 provider 卡片）。

### Patch Changes

- Updated dependencies [152c0c0]
  - @dshtrading/router@0.3.0

## 0.2.1

### Patch Changes

- @dshtrading/router@0.2.1

## 0.2.0

### Patch Changes

- @dshtrading/router@0.2.0

## 0.1.6

### Patch Changes

- @dshtrading/router@0.1.6

## 0.1.5

### Patch Changes

- @dshtrading/router@0.1.5

## 0.1.4

### Patch Changes

- @dshtrading/router@0.1.4

## 0.1.3

### Patch Changes

- @dshtrading/router@0.1.3

## 0.1.2

### Patch Changes

- @dshtrading/router@0.1.2

## 0.1.1

### Patch Changes

- @dshtrading/router@0.1.1
