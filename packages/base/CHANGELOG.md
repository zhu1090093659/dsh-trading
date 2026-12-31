# @dshtrading/base

## 0.14.1

### Patch Changes

- **图表策略信号接入 Host SSOT 与 Agent 投屏联动**：移除 `QuoteStage` 硬编码 EMA(12/26) 占位信号，在 `@dshtrading/strategies` 新增持久化 `ChartSignalStore` 与 `strategy_activate` / `strategy_deactivate` 工具（`strategy_list` 同步返回激活状态），在 `@dshtrading/bot-api` 提供 `GET / PUT / DELETE /chart/signals` 与 `'chart'` SSE 失效同步，前端以 `SignalPicker` 支持全名册单选策略、浮点步进参数编辑与按标的覆盖/恢复全局。
- **同宿主运行时兼容性指纹（`runtimeCompat`）与同版本运行时自愈**：在桌面构建、运行时覆盖包打包与清单合并阶段计算并校验平台无关的 `runtimeCompat` 指纹；更新器同时校验宿主版本与 `runtimeCompat`，当同宿主下内置裁剪清单或外部依赖变化时自动切换至运行时覆盖层，并支持已通过旧增量升至同版本但缺失新运行时包的客户端自动自愈。
- **内置交易技能整合与插件隔离（15 → 9）**：将全部交易运行时技能收敛至插件包内（`@dshtrading/base` 8 项 + `@dshtrading/kit-crypto` 1 项），移除仓库 `.agents/skills/` 中的交易技能避免泄漏至其它 harness，合并 6 份市场风控清单为统一的 `trading-risk-checklist` + 分市场参考文档，清理过时脚本与重复副本并补齐完整性与防泄漏测试门禁。
- **测试稳定性与跨平台兼容修复**：放宽指标 `BUG-139` 真实 VM PBT 超时下限并修复 `kit-helpers` 技能路径断言在 Windows 路径分隔符下的兼容性问题。
- Updated dependencies
  - @dshtrading/strategies@0.14.1
  - @dshtrading/indicators@0.14.1
  - @dshtrading/api@0.14.1
  - @dshtrading/connector-jin10@0.14.1
  - @dshtrading/connector-polymarket@0.14.1
  - @dshtrading/dsh-home@0.14.1
  - @dshtrading/eventbus@0.14.1
  - @dshtrading/holdings@0.14.1
  - @dshtrading/knowledge@0.14.1
  - @dshtrading/router@0.14.1
  - @dshtrading/watchlist@0.14.1

## 0.14.0

### Minor Changes

- **优化内置插件管理界面与系统核心包治理**：拓宽全局面板居中浮层至 `1140×860` 以展示插件详情双列布局，顶栏改用分层底色并在多全局面板并存时提供一键切换标签栏；右缘 `SessionRail` 底部新增「插件管理」与动态「机器人」快捷入口；在 `pluginManager` 服务边界默认隐藏 11 个系统核心/内嵌界面组合包并禁止禁用或卸载 10 个核心 `@dshtrading/*` 系统包（显式 `names` 查询与诊断仍保留）。
- **接入官方 MCP 连接器管理能力**：恢复 `cli-account`、`upstream-skills`、`mcp-account` 与 `ui-connector-account` 宿主行并在 GUI 层挂载 `@deepseek-ai/dsh-client-ui-connectors`，开箱开放「连接器」分区（支持添加/导入自定义 MCP 服务器与按需安装飞书、企业微信、钉钉、腾讯会议、Notion、腾讯文档、Linear 等 7 个官方连接器），同步调整桌面端载荷裁剪清单（`86 → 81`）。
- **接入官方 IM 机器人插件**：在桌面 `profile-trading` 种子与 GUI profile 接入 `@deepseek-ai/dsh-im-bundle@0.4.1-alpha.1`（支持飞书/Lark 与 QQ 机器人，会话统一经宿主审批闸门风控，且保持无 GUI 的 bot 安装闭包隔离）。

### Patch Changes

- @dshtrading/api@0.14.0
- @dshtrading/connector-jin10@0.14.0
- @dshtrading/connector-polymarket@0.14.0
- @dshtrading/dsh-home@0.14.0
- @dshtrading/eventbus@0.14.0
- @dshtrading/holdings@0.14.0
- @dshtrading/indicators@0.14.0
- @dshtrading/knowledge@0.14.0
- @dshtrading/router@0.14.0
- @dshtrading/strategies@0.14.0
- @dshtrading/watchlist@0.14.0

## 0.13.5

### Patch Changes

- **补齐 0.4.1 预设子智能体与内置工具能力**：Master 委派启用 `modelSelection` 与单一 `modelDiscovery`、挂载 `@deepseek-ai/dsh-tool-subagent-control` 并移除废弃的 `backgroundMode` 键；为全部交易角色补挂 `fs-search`、`web`、`document`、`todo` 四个预设平面工具；3 个委派专用预设声明 `availability: 'hidden'` 从选择器隐藏，同时保留定时任务 runner 对历史隐藏预设任务的兼容放行。
- **升级 DSH 宿主与 SDK 世代至 `0.4.1-alpha.1`**：全家族 `@deepseek-ai/*` 依赖闭包与桌面运行时对齐 `0.4.1-alpha.1`，移除上游已删除的 `preset-cordis` 覆盖，裁剪未挂载的 `@deepseek-ai/dsh-tool-cua`，完成 `ctx.use()` 迁移并适配「会话模式」设置入口。
  - @dshtrading/api@0.13.5
  - @dshtrading/connector-jin10@0.13.5
  - @dshtrading/connector-polymarket@0.13.5
  - @dshtrading/dsh-home@0.13.5
  - @dshtrading/eventbus@0.13.5
  - @dshtrading/holdings@0.13.5
  - @dshtrading/indicators@0.13.5
  - @dshtrading/knowledge@0.13.5
  - @dshtrading/router@0.13.5
  - @dshtrading/strategies@0.13.5
  - @dshtrading/watchlist@0.13.5

## 0.13.4

### Patch Changes

- **升级 DSH 宿主与 SDK 世代至 `0.4.0-rc.2`**：全家族 `@deepseek-ai/*` 依赖闭包与桌面运行时同步升级至 `0.4.0-rc.2`，同步获得上游 POSIX 新建文本文件 `0644` 权限与已完成轮次分叉按钮恢复等修复。
- **收紧桌面壳样式重算边界（F.2）**：将 `shell-pad.css` 的 `contain: layout style` 与 macOS 顶部留白重置收敛到独立 `[data-global-panel]` 规则，隔离全局面板重排并消除 macOS 额外前置留白。
- **完善首页历史会话检索与 0.4.0 输入框视觉适配**：`HomeHistory` 检索接入 `searchStream` 500 码元裁剪、增量分页与索引重建中自动续查提示；补齐 0.4.0 无边框 `InputBar` 场景下 `--dsw-elevation-stroke-color` 融合边框取色与浅色模式退化色，消除历史会话面板与搜索框的黑色硬边。
  - @dshtrading/api@0.13.4
  - @dshtrading/connector-jin10@0.13.4
  - @dshtrading/connector-polymarket@0.13.4
  - @dshtrading/dsh-home@0.13.4
  - @dshtrading/eventbus@0.13.4
  - @dshtrading/holdings@0.13.4
  - @dshtrading/indicators@0.13.4
  - @dshtrading/knowledge@0.13.4
  - @dshtrading/router@0.13.4
  - @dshtrading/strategies@0.13.4
  - @dshtrading/watchlist@0.13.4

## 0.13.3

### Patch Changes

- **修复桌面版启动时误跳系统浏览器进入「连接到此 Host」页**：移除桌面壳启动阶段遗留的 `127.0.0.1:3080` 端口探测与系统浏览器移交逻辑（`desktop/mygo/internal/attach` 与 `DSH_DESKTOP_NO_ATTACH`），桌面应用现在始终在空闲回环端口自启内置 `trading-web` 宿主，不再被本机占用 3080 端口的其它 DSH 或 HTTP 服务劫持；重复启动继续由原生单实例锁聚焦已有窗口。
  - @dshtrading/api@0.13.3
  - @dshtrading/connector-jin10@0.13.3
  - @dshtrading/connector-polymarket@0.13.3
  - @dshtrading/dsh-home@0.13.3
  - @dshtrading/eventbus@0.13.3
  - @dshtrading/holdings@0.13.3
  - @dshtrading/indicators@0.13.3
  - @dshtrading/knowledge@0.13.3
  - @dshtrading/router@0.13.3
  - @dshtrading/strategies@0.13.3
  - @dshtrading/watchlist@0.13.3

## 0.13.2

### Patch Changes

- @dshtrading/api@0.13.2
- @dshtrading/connector-jin10@0.13.2
- @dshtrading/connector-polymarket@0.13.2
- @dshtrading/dsh-home@0.13.2
- @dshtrading/eventbus@0.13.2
- @dshtrading/holdings@0.13.2
- @dshtrading/indicators@0.13.2
- @dshtrading/knowledge@0.13.2
- @dshtrading/router@0.13.2
- @dshtrading/strategies@0.13.2
- @dshtrading/watchlist@0.13.2

## 0.13.1

### Patch Changes

- **桌面壳 MyGo 升级至 `v1.0.0-beta.18` 并接入原生优化**：升级底层桌面壳至 `github.com/egoist/mygo@v1.0.0-beta.18`；启用交易页面高刷新率（`HighRefreshRate`）与后台不降速（`BackgroundThrottling: ThrottlingOff`）；采用原生 `Page.OnConsoleMessage` 替代 JS 控制台猴补丁；为 `OnRenderProcessGone`（含 Windows WebView2 `browser-exited`）新增有界自动重载恢复（10 分钟最多 3 次，耗尽后展示错误页）；日志定位切换至带错误回传的 `Shell.RevealItem`；并同步获得 macOS CJK 触控板输入法修复、Windows Restart Manager 优雅退出与 NSIS 中文关闭提示本地化等上游改进。
  - @dshtrading/api@0.13.1
  - @dshtrading/connector-jin10@0.13.1
  - @dshtrading/connector-polymarket@0.13.1
  - @dshtrading/dsh-home@0.13.1
  - @dshtrading/eventbus@0.13.1
  - @dshtrading/holdings@0.13.1
  - @dshtrading/indicators@0.13.1
  - @dshtrading/knowledge@0.13.1
  - @dshtrading/router@0.13.1
  - @dshtrading/strategies@0.13.1
  - @dshtrading/watchlist@0.13.1

## 0.13.0

### Minor Changes

- **DSH 宿主 SDK 升级至 `0.4.0-rc.1` 世代并接入新能力**：全家族插件与桌面内置宿主运行时统一升级至 `@deepseek-ai/dsh@0.4.0-rc.1`（`cordis@4.3.0`、`cosmokit@1.11.0`、`schemastery@3.21.0`）；7 套交易预设统一挂载任务进度提示、时间上下文与隔离式上下文压缩；会话历史接入多目录工作区编辑与全历史全文搜索；已安装 `v0.12.5` 及以上版本的桌面用户支持应用内跨宿主覆层自动升级（旧版用户可下载完整安装包）。
- **A 股个股与 ETF 流通筹码集中度指标与指标说明**：新增 A 股个股与 ETF 流通市值口径筹码集中度预设（含 PIT 股东筹码集中度、短窗均线与净流差值独立子图），在指标行新增使用说明入口，并校准筹码 ETF 回填耗时估算。
- **多行情 6x6 矩阵布局选择器**：多行情视图新增自定义 6x6 矩阵布局选择器，支持按需切换多图同屏网格。
- **修复 GitHub Release 跨宿主清单合并脚本**：移除 `scripts/merge-runtime-manifests.mjs` 对未安装三方包 `fflate` 的隐式依赖，确保多平台运行时覆层清单在 Release 阶段稳定合并。

### Patch Changes

- @dshtrading/api@0.13.0
- @dshtrading/connector-jin10@0.13.0
- @dshtrading/connector-polymarket@0.13.0
- @dshtrading/dsh-home@0.13.0
- @dshtrading/eventbus@0.13.0
- @dshtrading/holdings@0.13.0
- @dshtrading/indicators@0.13.0
- @dshtrading/knowledge@0.13.0
- @dshtrading/router@0.13.0
- @dshtrading/strategies@0.13.0
- @dshtrading/watchlist@0.13.0

## 0.12.8

### Patch Changes

- **修复 Windows NSIS 大包清单校验 `SIGPIPE` 误报**：`build-mygo-win.sh` 改为将 `7z l -slt` 路径清单与 `installer.nsi` 写入临时文件再供 `grep -qxF` 匹配，避免 35k+ 文件路径超出 64 KB 管道缓冲触发 `SIGPIPE`（141），完成全平台 `dsh-trading` 桌面安装包与 GitHub Release 发布。
  - @dshtrading/api@0.12.8
  - @dshtrading/connector-jin10@0.12.8
  - @dshtrading/connector-polymarket@0.12.8
  - @dshtrading/dsh-home@0.12.8
  - @dshtrading/eventbus@0.12.8
  - @dshtrading/holdings@0.12.8
  - @dshtrading/indicators@0.12.8
  - @dshtrading/knowledge@0.12.8
  - @dshtrading/router@0.12.8
  - @dshtrading/strategies@0.12.8
  - @dshtrading/watchlist@0.12.8

## 0.12.7

### Patch Changes

- **钉定 WebView2 不可变官方 CDN 并接入 Windows NSIS 端到端 CI 冒烟**：`fetch-webview2.mjs` 改为钉定微软内容寻址不可变下载地址与最新 SHA-256，防止微软刷新滚动链接导致构建中断；在 `ci.yml` 的 `mygo-windows` 接入 `build-mygo-win.sh` 全链路打包冒烟，完成全平台发版。
  - @dshtrading/api@0.12.7
  - @dshtrading/connector-jin10@0.12.7
  - @dshtrading/connector-polymarket@0.12.7
  - @dshtrading/dsh-home@0.12.7
  - @dshtrading/eventbus@0.12.7
  - @dshtrading/holdings@0.12.7
  - @dshtrading/indicators@0.12.7
  - @dshtrading/knowledge@0.12.7
  - @dshtrading/router@0.12.7
  - @dshtrading/strategies@0.12.7
  - @dshtrading/watchlist@0.12.7

## 0.12.6

### Patch Changes

- **裁减无关 DSH 内置插件与官方组合包（`@dshtrading/base` / `@dshtrading/gui`）**：静态禁用 61 条非交易向 DSH 内置插件行，在宿主 `pluginManager` 边界过滤并拦截 24 个不适合交易终端的官方组合包，同时在桌面安装包打包阶段物理移除 90 个零活引用内置包（精简安装包体积约 82 MB）。
- **修复 Windows MyGo 桌面打包链路**：统一 `stage-mygo-payload.mjs` 报错路径分隔符、修复 `verify-windows-payload.mjs` 在 Windows 下 NSIS 探针路径转义、`build-mygo-win.sh` 改用原生 Go `makensis.exe` 包装与 `7z` Windows 路径转换，并将 Windows 载荷自检接入 `ci.yml`。
  - @dshtrading/api@0.12.6
  - @dshtrading/connector-jin10@0.12.6
  - @dshtrading/connector-polymarket@0.12.6
  - @dshtrading/dsh-home@0.12.6
  - @dshtrading/eventbus@0.12.6
  - @dshtrading/holdings@0.12.6
  - @dshtrading/indicators@0.12.6
  - @dshtrading/knowledge@0.12.6
  - @dshtrading/router@0.12.6
  - @dshtrading/strategies@0.12.6
  - @dshtrading/watchlist@0.12.6

## 0.12.5

### Patch Changes

- @dshtrading/api@0.12.5
- @dshtrading/connector-jin10@0.12.5
- @dshtrading/connector-polymarket@0.12.5
- @dshtrading/dsh-home@0.12.5
- @dshtrading/eventbus@0.12.5
- @dshtrading/holdings@0.12.5
- @dshtrading/indicators@0.12.5
- @dshtrading/knowledge@0.12.5
- @dshtrading/router@0.12.5
- @dshtrading/strategies@0.12.5
- @dshtrading/watchlist@0.12.5

## 0.12.4

### Patch Changes

- @dshtrading/api@0.12.4
- @dshtrading/connector-jin10@0.12.4
- @dshtrading/connector-polymarket@0.12.4
- @dshtrading/dsh-home@0.12.4
- @dshtrading/eventbus@0.12.4
- @dshtrading/holdings@0.12.4
- @dshtrading/indicators@0.12.4
- @dshtrading/knowledge@0.12.4
- @dshtrading/router@0.12.4
- @dshtrading/strategies@0.12.4
- @dshtrading/watchlist@0.12.4

## 0.12.3

### Patch Changes

- 补齐 `knowledge` / `strategies` / `dsh-home` / `bot-api` / `indicators` / `client-ui-trading` / `authority` / `kit-cn` 磁盘与 VM 慢属性测试超时上限和 Windows NTFS `rmSync` 重试，并固定 `client-ui-updater` 测试 `zipSync` 时间戳以消除跨 2 秒边界引发的 `UPDATER_HASH_MISMATCH` 竞态，完成 `0.12.x` 全平台桌面构建与 GitHub Release 发布。
  - @dshtrading/api@0.12.3
  - @dshtrading/connector-jin10@0.12.3
  - @dshtrading/connector-polymarket@0.12.3
  - @dshtrading/dsh-home@0.12.3
  - @dshtrading/eventbus@0.12.3
  - @dshtrading/holdings@0.12.3
  - @dshtrading/indicators@0.12.3
  - @dshtrading/knowledge@0.12.3
  - @dshtrading/router@0.12.3
  - @dshtrading/strategies@0.12.3
  - @dshtrading/watchlist@0.12.3

## 0.12.2

### Patch Changes

- 修复 Windows 平台桌面脚本属性测试在 NTFS 下的 POSIX 权限位断言（`desktop/tests/scripts.pbt.test.mjs`），并为 `@dshtrading/holdings` 跨实例写盘属性测试增加超时与临时目录清理重试，补齐 `0.12.x` 全平台桌面构建与 GitHub Release 产物。
  - @dshtrading/api@0.12.2
  - @dshtrading/connector-jin10@0.12.2
  - @dshtrading/connector-polymarket@0.12.2
  - @dshtrading/dsh-home@0.12.2
  - @dshtrading/eventbus@0.12.2
  - @dshtrading/holdings@0.12.2
  - @dshtrading/indicators@0.12.2
  - @dshtrading/knowledge@0.12.2
  - @dshtrading/router@0.12.2
  - @dshtrading/strategies@0.12.2
  - @dshtrading/watchlist@0.12.2

## 0.12.1

### Patch Changes

- 修复 Windows 平台 `@dshtrading/authority` POSIX 权限隔离属性用例未按无 UID 语义跳过、macOS 策略回测复合属性用例并发超时，以及发布脚本 `scripts/publish-npm.mjs` 报错信息截断问题。
  - @dshtrading/api@0.12.1
  - @dshtrading/connector-jin10@0.12.1
  - @dshtrading/connector-polymarket@0.12.1
  - @dshtrading/dsh-home@0.12.1
  - @dshtrading/eventbus@0.12.1
  - @dshtrading/holdings@0.12.1
  - @dshtrading/indicators@0.12.1
  - @dshtrading/knowledge@0.12.1
  - @dshtrading/router@0.12.1
  - @dshtrading/strategies@0.12.1
  - @dshtrading/watchlist@0.12.1

## 0.12.0

### Minor Changes

- 0.12.0 升级适配 DSH 宿主 SDK `0.3.0-rc.1` 世代，完成全仓连接器与核心域架构整合及安全不变量加固：

  - **DSH 宿主 SDK 升级至 `0.3.0-rc.1` 世代**：全家族插件与桌面端内置宿主运行时统一对齐 `@deepseek-ai/dsh@0.3.0-rc.1` 与稳定版 `cordis@4.2.0` / `cosmokit@1.10.0` / `schemastery@3.20.0`，适配 `ToolCallParent.host` 执行宿主改名与 `SessionProjectionRegistry` 强制 `sessionData` 注入；因宿主跨代升级，现有桌面用户需下载本版完整安装包更新。
  - **核心域与连接器架构整合及缺陷修复**：落地抗损坏原子落盘 `RecordStore`、共享连接器与 UI 原语套件，整合 24 个市场连接器、6 个市场 kit、前端存储与桌面脚本；修复 OKX 交易边界、路由器幂等重注册、图表未定义 CSS token、多处持仓/自选/工具网关不变量缺陷，并补齐百余条历史故障确定性属性测试。
  - **分析热路径与构建效率优化**：优化行情指标与知识库检索热路径，并行化并缓存全仓构建、类型检查与覆盖率门禁。

### Patch Changes

- @dshtrading/api@0.12.0
- @dshtrading/connector-jin10@0.12.0
- @dshtrading/connector-polymarket@0.12.0
- @dshtrading/dsh-home@0.12.0
- @dshtrading/eventbus@0.12.0
- @dshtrading/holdings@0.12.0
- @dshtrading/indicators@0.12.0
- @dshtrading/knowledge@0.12.0
- @dshtrading/router@0.12.0
- @dshtrading/strategies@0.12.0
- @dshtrading/watchlist@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies
  - @dshtrading/indicators@0.11.0
  - @dshtrading/strategies@0.11.0
  - @dshtrading/api@0.11.0
  - @dshtrading/connector-jin10@0.11.0
  - @dshtrading/connector-polymarket@0.11.0
  - @dshtrading/dsh-home@0.11.0
  - @dshtrading/eventbus@0.11.0
  - @dshtrading/holdings@0.11.0
  - @dshtrading/knowledge@0.11.0
  - @dshtrading/router@0.11.0
  - @dshtrading/watchlist@0.11.0

## 0.10.3

### Patch Changes

- @dshtrading/api@0.10.3
- @dshtrading/connector-jin10@0.10.3
- @dshtrading/connector-polymarket@0.10.3
- @dshtrading/dsh-home@0.10.3
- @dshtrading/eventbus@0.10.3
- @dshtrading/holdings@0.10.3
- @dshtrading/indicators@0.10.3
- @dshtrading/knowledge@0.10.3
- @dshtrading/router@0.10.3
- @dshtrading/strategies@0.10.3
- @dshtrading/watchlist@0.10.3

## 0.10.2

### Patch Changes

- @dshtrading/api@0.10.2
- @dshtrading/connector-jin10@0.10.2
- @dshtrading/connector-polymarket@0.10.2
- @dshtrading/dsh-home@0.10.2
- @dshtrading/eventbus@0.10.2
- @dshtrading/holdings@0.10.2
- @dshtrading/indicators@0.10.2
- @dshtrading/knowledge@0.10.2
- @dshtrading/router@0.10.2
- @dshtrading/strategies@0.10.2
- @dshtrading/watchlist@0.10.2

## 0.10.1

### Patch Changes

- 修复 mygo 桌面载荷裁剪脚本（`desktop/scripts/prune-mygo-payload.mjs`）在已标记整包删除的平台包目录内重复收集 source map 导致 `apply()` 报 `ENOENT` 的问题，补发完整桌面安装包与 GitHub Release。
  - @dshtrading/api@0.10.1
  - @dshtrading/connector-jin10@0.10.1
  - @dshtrading/connector-polymarket@0.10.1
  - @dshtrading/dsh-home@0.10.1
  - @dshtrading/eventbus@0.10.1
  - @dshtrading/holdings@0.10.1
  - @dshtrading/indicators@0.10.1
  - @dshtrading/knowledge@0.10.1
  - @dshtrading/router@0.10.1
  - @dshtrading/strategies@0.10.1
  - @dshtrading/watchlist@0.10.1

## 0.10.0

### Minor Changes

- 0.10.0 升级适配 DSH SDK 0.2.3-alpha.3 世代（React 19 / Node 24），新增 DV-ZScore 主图建仓指标并加固 ETF 托底与交易界面体验。

  - **SDK 0.2.3-alpha.3 / React 19 / Node 24 适配**：全家族对齐 `@deepseek-ai` 0.2.3-alpha.3 与 Cordis 4.2 世代；`@dshtrading/api` 统一导出 `registerToolIfAbsent`，`@dshtrading/base` 与 `@dshtrading/bot-api` 迁移至可组合根工具注册表与 `ToolExecutionPipeline`；五处 HTTP 路由迁至 `dsh-host-webserver` `auth: 'required'` peer 准入；桌面运行载荷与 CI 统一到 Node 24（v24.22.3）并更新 mygo 平台包裁剪映射。
  - **`@dshtrading/indicators` / `@dshtrading/client-ui-trading`**：新增 DV-ZScore 主图预设指标，支持按标的保存参数、按起始日渲染、对称做空建仓及按手数与周期动态调整基础仓位；交易界面默认折叠启动对话栏。
  - **`@dshtrading/kit-cn`**：修复 ETF 托底空缓存投毒与单所断崖问题，增加成分清单完整性校验与缺口自愈。

### Patch Changes

- Updated dependencies
  - @dshtrading/api@0.10.0
  - @dshtrading/indicators@0.10.0
  - @dshtrading/router@0.10.0
  - @dshtrading/connector-jin10@0.10.0
  - @dshtrading/connector-polymarket@0.10.0
  - @dshtrading/holdings@0.10.0
  - @dshtrading/knowledge@0.10.0
  - @dshtrading/strategies@0.10.0
  - @dshtrading/watchlist@0.10.0
  - @dshtrading/dsh-home@0.10.0
  - @dshtrading/eventbus@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/api@0.9.1
- @dshtrading/connector-jin10@0.9.1
- @dshtrading/connector-polymarket@0.9.1
- @dshtrading/dsh-home@0.9.1
- @dshtrading/eventbus@0.9.1
- @dshtrading/holdings@0.9.1
- @dshtrading/indicators@0.9.1
- @dshtrading/knowledge@0.9.1
- @dshtrading/router@0.9.1
- @dshtrading/strategies@0.9.1
- @dshtrading/watchlist@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies
  - @dshtrading/router@0.9.0
  - @dshtrading/indicators@0.9.0
  - @dshtrading/api@0.9.0
  - @dshtrading/dsh-home@0.9.0
  - @dshtrading/strategies@0.9.0
  - @dshtrading/connector-jin10@0.9.0
  - @dshtrading/connector-polymarket@0.9.0
  - @dshtrading/eventbus@0.9.0
  - @dshtrading/holdings@0.9.0
  - @dshtrading/knowledge@0.9.0
  - @dshtrading/watchlist@0.9.0

## 0.8.0

### Patch Changes

- @dshtrading/api@0.8.0
- @dshtrading/connector-jin10@0.8.0
- @dshtrading/connector-polymarket@0.8.0
- @dshtrading/dsh-home@0.8.0
- @dshtrading/eventbus@0.8.0
- @dshtrading/holdings@0.8.0
- @dshtrading/indicators@0.8.0
- @dshtrading/knowledge@0.8.0
- @dshtrading/router@0.8.0
- @dshtrading/strategies@0.8.0
- @dshtrading/watchlist@0.8.0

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
  - @dshtrading/api@0.7.1
  - @dshtrading/connector-jin10@0.7.1
  - @dshtrading/connector-polymarket@0.7.1
  - @dshtrading/dsh-home@0.7.1
  - @dshtrading/eventbus@0.7.1
  - @dshtrading/holdings@0.7.1
  - @dshtrading/indicators@0.7.1
  - @dshtrading/knowledge@0.7.1
  - @dshtrading/router@0.7.1
  - @dshtrading/strategies@0.7.1
  - @dshtrading/watchlist@0.7.1

## 0.7.0

### Patch Changes

- Updated dependencies [8882933]
- Updated dependencies [27cd885]
  - @dshtrading/indicators@0.7.0
  - @dshtrading/connector-jin10@0.7.0
  - @dshtrading/connector-polymarket@0.7.0
  - @dshtrading/knowledge@0.7.0
  - @dshtrading/strategies@0.7.0
  - @dshtrading/api@0.7.0
  - @dshtrading/dsh-home@0.7.0
  - @dshtrading/eventbus@0.7.0
  - @dshtrading/holdings@0.7.0
  - @dshtrading/router@0.7.0
  - @dshtrading/watchlist@0.7.0

## 0.6.3

### Patch Changes

- 0.6.3 不改动任何发布包的内容：唯一差异是 `desktop/tests/profile-seed.test.mjs` 的跨平台夹具修复——写进 `.modules.yaml` 的路径改用 YAML 双引号标量的合法转义、`stagedCopy` 让副本给自己的 pnpm 记账署名、no-vendor 用例丢掉继承来的 `.modules.yaml`。桌面壳是私有包、不参与 changesets，这条记录只用于把家族版本推进到与 tag 一致的 `0.6.3`。
  - @dshtrading/api@0.6.3
  - @dshtrading/connector-jin10@0.6.3
  - @dshtrading/connector-polymarket@0.6.3
  - @dshtrading/dsh-home@0.6.3
  - @dshtrading/eventbus@0.6.3
  - @dshtrading/holdings@0.6.3
  - @dshtrading/indicators@0.6.3
  - @dshtrading/knowledge@0.6.3
  - @dshtrading/router@0.6.3
  - @dshtrading/strategies@0.6.3
  - @dshtrading/watchlist@0.6.3

## 0.6.2

### Patch Changes

- Updated dependencies [a838864]
- Updated dependencies [add0db1]
  - @dshtrading/api@0.6.2
  - @dshtrading/strategies@0.6.2
  - @dshtrading/connector-jin10@0.6.2
  - @dshtrading/connector-polymarket@0.6.2
  - @dshtrading/dsh-home@0.6.2
  - @dshtrading/eventbus@0.6.2
  - @dshtrading/holdings@0.6.2
  - @dshtrading/indicators@0.6.2
  - @dshtrading/knowledge@0.6.2
  - @dshtrading/router@0.6.2
  - @dshtrading/watchlist@0.6.2

## 0.6.1

### Patch Changes

- Windows 可移植性修复：桌面构建在 windows-latest 上恢复。

  - **authority（属主隔离按平台能力判定）**：属主/权限这一层的前提是 POSIX 语义。Windows 上 `process.geteuid` 不存在，`fs.Stats.uid` 恒为 0、`mode` 按只读属性合成——「平面归另一个 uid」没有可比对的证据。新增 `hasUidSemantics()` 与 `uidSemantics` 选项，能力不成立即 `no-uid-semantics`，与是否注入 `euid` 无关。修正前注入 `euid` 会把合成 stat 当真属主，得出 `group-or-other-writable` 这类假阳性结论（把「不知道」说成某个具体判定）；不注入时读取端已 fail-closed，写入侧也在同码先抛，故生产路径并未放行，缺陷在「注入即改口」。该层此前从未在 Windows 上跑过：`pnpm -r test` 遇首个失败包即中止，排在它前面的 `dsh-home` 一直先红，把它整段遮住。
  - **base（Office 接线用例按本平台算期望值）**：`path.resolve('/opt/dsh-primary-runtime')` 在 Windows 上会按当前盘符补成 `D:\opt\dsh-primary-runtime`；把 POSIX 结果写成跨平台事实会让该用例在 windows-latest 判红。承接前一条：authority 修好后 base 成为首个失败包。

  发布意图：0.6.0 的 npm 包已公开但桌面构建在 Windows 失败，GitHub Release 因 all-or-nothing 未创建；本版本把 Windows 修复与已发布的 0.6.0 内容一起补齐，以新版本号发布完整 Release。

  - @dshtrading/api@0.6.1
  - @dshtrading/connector-jin10@0.6.1
  - @dshtrading/dsh-home@0.6.1
  - @dshtrading/eventbus@0.6.1
  - @dshtrading/holdings@0.6.1
  - @dshtrading/indicators@0.6.1
  - @dshtrading/knowledge@0.6.1
  - @dshtrading/router@0.6.1
  - @dshtrading/strategies@0.6.1
  - @dshtrading/watchlist@0.6.1

## 0.6.0

### Minor Changes

- 0.6.0：宿主 cohort 前移后的工具面收口、官方 Office 技能接线、加密永续/合约交易语义、Futu 桥交易面与桌面壳刷新。

  - `@dshtrading/base`：接线官方 Office provider 与 workspace-dependencies 行（`DSH_PRIMARY_RUNTIME` 门控，无载荷显式缺席）；多进程整表 store 增加跨进程写保护（锁文件 + 陈旧回收 + 锁内读-改-原子写）。
  - 工具注入面：全量描述体例统一、host 读工具声明 value-schema 输出、只读现状扫描器 `tool-surface-inventory`（33 个注入点 / 149 个工具基线）。
  - `@dshtrading/api`+`@dshtrading/router`+`connector-binance`/`connector-okx`/`connector-bybit`/`connector-ccxt`+`@dshtrading/kit-crypto`：标的形态契约（`form` = spot/perp）与 TradFi 永续元数据落地，名册/行情按形态分流，检索面与 `/symbols` wire 透传 `form`/`assetClass`。
  - OKX 合约交易 Tier 2：合约下单（张 ↔ 币按 ctVal 向下取整）、`crypto_set_leverage` 杠杆/保证金模式（与下单同门槛）、持仓强平/保证金字段；Binance `-SWAP` 下单显式 `TRADING_UNSUPPORTED_SYMBOL`，绝不回落现货端点。dry-run 仍是缺省，实盘仍需人工签署授权 + 审批。
  - `@dshtrading/connector-futu`：桥交易面按 owner 授权开启（三条 `/api/trd/*` POST 路由 + 挂单列表契约，布尔/缺 accId/GET 均结构化拒绝）。
  - `@dshtrading/indicators`+`@dshtrading/client-ui-trading`：指标适用范围（按市场独立开关与 K 线级别）、KDAS 关键日图表右键菜单（设/删 Key Day）。
  - `@dshtrading/client-ui-special-indicators`：桥缓存落盘（宿主重启后首个请求直接命中）；滞后徽标改按「上游数据日 vs 预期数据日」判定；板块双栏/单栏断点改按中栏实际宽（`@container`）。
  - `@dshtrading/client-ui-bot-gui`（新，private）：交易终端内嵌机器人控制台插件（header run-mode badge + 决策 feed 分页）。
  - `@dshtrading/bot-api`（新）：公开 GUI 的服务端半（回迁主仓）。
  - `@dshtrading/dsh-home`：缺省 home 告警（解析到 `~/.dsh` 且存在 `~/.dsh-trading` 时提示，返回值与优先级不变）。
  - 桌面壳：宿主存在自带 primary runtime 时交接给宿主；移除附着模式分支。
  - 仓库治理：仓库边界门禁（主仓不再长出自动交易实现，该平面迁往私有卫星仓）；CI 接线双向门禁；`scripts/refresh-profile.sh` 泛化刷新任意 profile 并强制重挂核心包 symlink。

### Patch Changes

- @dshtrading/api@0.6.0
- @dshtrading/connector-jin10@0.6.0
- @dshtrading/dsh-home@0.6.0
- @dshtrading/eventbus@0.6.0
- @dshtrading/holdings@0.6.0
- @dshtrading/indicators@0.6.0
- @dshtrading/knowledge@0.6.0
- @dshtrading/router@0.6.0
- @dshtrading/strategies@0.6.0
- @dshtrading/watchlist@0.6.0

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

- Updated dependencies
  - @dshtrading/client-ui-trading@0.5.0
  - @dshtrading/client-ui-settings@0.5.0
  - @dshtrading/knowledge@0.5.0
  - @dshtrading/dsh-i18n@0.5.0
  - @dshtrading/client-ui-knowledge@0.5.0
  - @dshtrading/api@0.5.0
  - @dshtrading/client-ui-indicators@0.5.0
  - @dshtrading/client-ui-masters-quotes@0.5.0
  - @dshtrading/client-ui-strategies@0.5.0
  - @dshtrading/client-ui-updater@0.5.0
  - @dshtrading/connector-jin10@0.5.0
  - @dshtrading/dsh-home@0.5.0
  - @dshtrading/eventbus@0.5.0
  - @dshtrading/holdings@0.5.0
  - @dshtrading/indicators@0.5.0
  - @dshtrading/router@0.5.0
  - @dshtrading/strategies@0.5.0
  - @dshtrading/watchlist@0.5.0

## 0.4.1

### Patch Changes

- @dshtrading/api@0.4.1
- @dshtrading/client-ui-indicators@0.4.1
- @dshtrading/client-ui-knowledge@0.4.1
- @dshtrading/client-ui-masters-quotes@0.4.1
- @dshtrading/client-ui-settings@0.4.1
- @dshtrading/client-ui-strategies@0.4.1
- @dshtrading/client-ui-trading@0.4.1
- @dshtrading/client-ui-updater@0.4.1
- @dshtrading/connector-jin10@0.4.1
- @dshtrading/dsh-home@0.4.1
- @dshtrading/dsh-i18n@0.4.1
- @dshtrading/eventbus@0.4.1
- @dshtrading/holdings@0.4.1
- @dshtrading/indicators@0.4.1
- @dshtrading/knowledge@0.4.1
- @dshtrading/router@0.4.1
- @dshtrading/strategies@0.4.1
- @dshtrading/watchlist@0.4.1

## 0.4.0

### Minor Changes

- e399b62: global 市场 market-group 平权：新市场分组从「base 寄居」升格为完整 bundle + kit 形态（照 2026-09-12 futures 先例）。

  - `@dshtrading/global`（新包）：市场 bundle——host 面 `dsh-trading-global-installer`（boot 时幂等贡献 global-trader preset 切片）+ host 面数据行 `dsh-trading-global-dataplane-jin10`（自 base 迁入，金十源注册 `(global, jin10)` 进行情注册表）；preset 资产 global-trader（connector 组 `isolate: tradingGlobalMarketData` + kit 行）。
  - `@dshtrading/kit-global`（新包）：skill provider——`global-risk-checklist`（杠杆/隔夜利息/休市跳空/数据行情/美元计价）+ 四个共享技能，base role-skill 白名单全量可解析。
  - `@dshtrading/connector-jin10`：新增 preset 面入口 `./global-plugin`（隔离组内直接 provide `tradingGlobalMarketData`，与 host 面 dataplane 分工，避免重复注册响亮失败）。
  - `@dshtrading/base`：`MARKETS`/`ORDER_GATE_PATTERN`/research-tools markets 扩 `global`；persona 市场枚举文案同步；base patch 不再持有 global dataplane 行（改由 bundle 认领）。
  - 部署面：`@dshtrading/global` 需进 profile 直接依赖（desktop build-runtime 两清单已纳入；已装 profile 需 `dsh plugin add` + 刷新后生效）。

### Patch Changes

- Updated dependencies [e399b62]
  - @dshtrading/connector-jin10@0.4.0
  - @dshtrading/api@0.4.0
  - @dshtrading/client-ui-indicators@0.4.0
  - @dshtrading/client-ui-knowledge@0.4.0
  - @dshtrading/client-ui-masters-quotes@0.4.0
  - @dshtrading/client-ui-settings@0.4.0
  - @dshtrading/client-ui-strategies@0.4.0
  - @dshtrading/client-ui-trading@0.4.0
  - @dshtrading/client-ui-updater@0.4.0
  - @dshtrading/dsh-home@0.4.0
  - @dshtrading/dsh-i18n@0.4.0
  - @dshtrading/eventbus@0.4.0
  - @dshtrading/holdings@0.4.0
  - @dshtrading/indicators@0.4.0
  - @dshtrading/knowledge@0.4.0
  - @dshtrading/router@0.4.0
  - @dshtrading/strategies@0.4.0
  - @dshtrading/watchlist@0.4.0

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

- e9bd316: 新增金十数据 MCP 连接器（跨市场快讯/资讯/财经日历）。`@dshtrading/connector-jin10`
  封装 Jin10 标准 MCP 服务（Streamable HTTP，协议 2025-11-25，Bearer BYOK）：9 个市场无关
  只读工具 `flash_list` / `flash_search` / `news_list` / `news_search` / `news_get` /
  `econ_calendar` / `global_instruments` / `global_quote` / `global_klines`；
  `structuredContent` 优先、`cursor → next_cursor / has_more` 分页、限流与未知品种错误映射；
  快讯/资讯只下发标题/时间/链接（+ 文章导语），正文零再分发。`@dshtrading/base` 新增
  host 平面工具行 `dsh-trading-connector-jin10`（市场无关共享行）并纳入安装闭包。

### Patch Changes

- Updated dependencies [152c0c0]
- Updated dependencies [e9bd316]
  - @dshtrading/connector-jin10@0.3.0
  - @dshtrading/api@0.3.0
  - @dshtrading/router@0.3.0
  - @dshtrading/client-ui-trading@0.3.0
  - @dshtrading/client-ui-settings@0.3.0
  - @dshtrading/strategies@0.3.0
  - @dshtrading/dsh-i18n@0.3.0
  - @dshtrading/client-ui-indicators@0.3.0
  - @dshtrading/client-ui-knowledge@0.3.0
  - @dshtrading/client-ui-masters-quotes@0.3.0
  - @dshtrading/client-ui-strategies@0.3.0
  - @dshtrading/client-ui-updater@0.3.0
  - @dshtrading/dsh-home@0.3.0
  - @dshtrading/eventbus@0.3.0
  - @dshtrading/holdings@0.3.0
  - @dshtrading/indicators@0.3.0
  - @dshtrading/knowledge@0.3.0
  - @dshtrading/watchlist@0.3.0

## 0.2.1

### Patch Changes

- SDK cohort 对齐官方 0.1.5-rc.1：全家族 peer floor >=0.1.5-rc.1，desktop 自带宿主运行时（runtime/host 闭包 lockfile 从零重解析）与 CLI 宿主同世代，发布安装包与本地/CI 构建单一世代。
  - @dshtrading/api@0.2.1
  - @dshtrading/client-ui-indicators@0.2.1
  - @dshtrading/client-ui-knowledge@0.2.1
  - @dshtrading/client-ui-masters-quotes@0.2.1
  - @dshtrading/client-ui-settings@0.2.1
  - @dshtrading/client-ui-strategies@0.2.1
  - @dshtrading/client-ui-trading@0.2.1
  - @dshtrading/client-ui-updater@0.2.1
  - @dshtrading/dsh-home@0.2.1
  - @dshtrading/dsh-i18n@0.2.1
  - @dshtrading/eventbus@0.2.1
  - @dshtrading/holdings@0.2.1
  - @dshtrading/indicators@0.2.1
  - @dshtrading/knowledge@0.2.1
  - @dshtrading/router@0.2.1
  - @dshtrading/strategies@0.2.1
  - @dshtrading/watchlist@0.2.1

## 0.2.0

### Patch Changes

- 41dc2be: 修复两处既存问题（issue #88）：① 指标 vm 试算超时改为可注入（默认仍是 100ms 死循环熔断线）——Windows CI（2 vCPU）上 `pnpm -r test` 全包并行时墙钟抖动会把合法指标误判为超时，测试与 CI 改注入 5s，并新增「默认判超时 / 注入后通过」回归用例，死循环保护用例仍走默认值；② `packages/base` 的四行 npm 复用插件（会话归档 / IM / 使用统计 / 插件管理）其 host 半硬依赖 webServer / workspaceRegistry / connection，headless 宿主（trading-dev、trading-all）缺服务即永久 pending、宿主启动即崩，改为按宿主树是否存在服务提供方行条件禁用——web / 桌面宿主照常启用，功能不倒退。
- Updated dependencies [5a61735]
- Updated dependencies [41dc2be]
  - @dshtrading/holdings@0.2.0
  - @dshtrading/indicators@0.2.0
  - @dshtrading/client-ui-trading@0.2.0
  - @dshtrading/strategies@0.2.0
  - @dshtrading/api@0.2.0
  - @dshtrading/client-ui-indicators@0.2.0
  - @dshtrading/client-ui-knowledge@0.2.0
  - @dshtrading/client-ui-masters-quotes@0.2.0
  - @dshtrading/client-ui-settings@0.2.0
  - @dshtrading/client-ui-strategies@0.2.0
  - @dshtrading/client-ui-updater@0.2.0
  - @dshtrading/dsh-home@0.2.0
  - @dshtrading/dsh-i18n@0.2.0
  - @dshtrading/eventbus@0.2.0
  - @dshtrading/knowledge@0.2.0
  - @dshtrading/router@0.2.0
  - @dshtrading/watchlist@0.2.0

## 0.1.6

### Patch Changes

- 桌面壳角色预设上下文注入自愈：四个角色预设补挂 `dsh-trading-agent-instructions` 行（web 面已关闭宿主 plane 的兜底行，否则会话读不到工作区 AGENTS.md），桌面壳启动前把 profile 内 `@deepseek-ai/*` 核心包归一为自带 runtime 单实例（`normalizeProfileCohort`）——修掉双 `dsh-scope` 实例导致的角色人格、AGENTS.md 与 skill-catalog 三类注入静默失效。
- 770878d: 修复 2026-09-08 代码审查发现的问题：自选 store 单实例化（agent 工具写不再覆盖 GUI 写与分组归属）、未定制市场分组时种子基线完整物化、东财符号形态按实例市场分流 + 港股时间戳 UTC+8 锚定、futu 行情面按市场分实例（美股搜索不再返回港股）、旧 DSH_HOME 一次性数据迁移与 Windows 卸载清理目标修正、OpenD 桥订阅槽 LRU 淘汰，以及配套测试补齐（含两条此前不可失败的冒烟用例）。
- Updated dependencies [770878d]
  - @dshtrading/dsh-home@0.1.6
  - @dshtrading/watchlist@0.1.6
  - @dshtrading/client-ui-trading@0.1.6
  - @dshtrading/api@0.1.6
  - @dshtrading/client-ui-indicators@0.1.6
  - @dshtrading/client-ui-knowledge@0.1.6
  - @dshtrading/client-ui-masters-quotes@0.1.6
  - @dshtrading/client-ui-settings@0.1.6
  - @dshtrading/client-ui-strategies@0.1.6
  - @dshtrading/client-ui-updater@0.1.6
  - @dshtrading/dsh-i18n@0.1.6
  - @dshtrading/eventbus@0.1.6
  - @dshtrading/holdings@0.1.6
  - @dshtrading/indicators@0.1.6
  - @dshtrading/knowledge@0.1.6
  - @dshtrading/router@0.1.6
  - @dshtrading/strategies@0.1.6

## 0.1.5

### Patch Changes

- Release v0.1.5: role-based built-in skill assignment (kit/role-skills whitelist); holdings panel total P&L and per-symbol round-trip history; market symbol search by Chinese name/pinyin with core CN index quotes; preset methodology iron rules for base and kit-crypto; preset injection text unified to English; native trajectory view restored in client-ui-trading; Windows compatibility fixes (LF normalization, CI windows matrix, nsis include hardening); base master-preset dsh-tool-jobs mount fix.
  - @dshtrading/api@0.1.5
  - @dshtrading/client-ui-indicators@0.1.5
  - @dshtrading/client-ui-knowledge@0.1.5
  - @dshtrading/client-ui-masters-quotes@0.1.5
  - @dshtrading/client-ui-settings@0.1.5
  - @dshtrading/client-ui-strategies@0.1.5
  - @dshtrading/client-ui-trading@0.1.5
  - @dshtrading/client-ui-updater@0.1.5
  - @dshtrading/dsh-i18n@0.1.5
  - @dshtrading/eventbus@0.1.5
  - @dshtrading/holdings@0.1.5
  - @dshtrading/indicators@0.1.5
  - @dshtrading/knowledge@0.1.5
  - @dshtrading/router@0.1.5
  - @dshtrading/strategies@0.1.5
  - @dshtrading/watchlist@0.1.5

## 0.1.4

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-trading@0.1.4
  - @dshtrading/api@0.1.4
  - @dshtrading/client-ui-indicators@0.1.4
  - @dshtrading/client-ui-knowledge@0.1.4
  - @dshtrading/client-ui-masters-quotes@0.1.4
  - @dshtrading/client-ui-settings@0.1.4
  - @dshtrading/client-ui-strategies@0.1.4
  - @dshtrading/client-ui-updater@0.1.4
  - @dshtrading/dsh-i18n@0.1.4
  - @dshtrading/eventbus@0.1.4
  - @dshtrading/holdings@0.1.4
  - @dshtrading/indicators@0.1.4
  - @dshtrading/knowledge@0.1.4
  - @dshtrading/router@0.1.4
  - @dshtrading/strategies@0.1.4
  - @dshtrading/watchlist@0.1.4

## 0.1.3

### Patch Changes

- 桌面版修复：桌面壳宿主进程注入 dsh-scope symbol 归一 loader，修复与 CLI 共管
  trading-web profile 时核心包跨树双实例（各自独立的 `Symbol("dsh.scope")`）导致
  会话 resume 全挂——表现为 `/` 指令菜单无法唤起、重开会话失败。npm 包内容无实质
  变更，本 patch 为随桌面发版门禁的全家族统一 bump（安装包内嵌 workspace tarball
  的版本一致性要求）。
  - @dshtrading/api@0.1.3
  - @dshtrading/client-ui-indicators@0.1.3
  - @dshtrading/client-ui-knowledge@0.1.3
  - @dshtrading/client-ui-masters-quotes@0.1.3
  - @dshtrading/client-ui-settings@0.1.3
  - @dshtrading/client-ui-strategies@0.1.3
  - @dshtrading/client-ui-trading@0.1.3
  - @dshtrading/client-ui-updater@0.1.3
  - @dshtrading/dsh-i18n@0.1.3
  - @dshtrading/eventbus@0.1.3
  - @dshtrading/holdings@0.1.3
  - @dshtrading/indicators@0.1.3
  - @dshtrading/knowledge@0.1.3
  - @dshtrading/router@0.1.3
  - @dshtrading/strategies@0.1.3
  - @dshtrading/watchlist@0.1.3

## 0.1.2

### Patch Changes

- @dshtrading/api@0.1.2
- @dshtrading/client-ui-indicators@0.1.2
- @dshtrading/client-ui-knowledge@0.1.2
- @dshtrading/client-ui-masters-quotes@0.1.2
- @dshtrading/client-ui-settings@0.1.2
- @dshtrading/client-ui-strategies@0.1.2
- @dshtrading/client-ui-trading@0.1.2
- @dshtrading/client-ui-updater@0.1.2
- @dshtrading/dsh-i18n@0.1.2
- @dshtrading/eventbus@0.1.2
- @dshtrading/holdings@0.1.2
- @dshtrading/indicators@0.1.2
- @dshtrading/knowledge@0.1.2
- @dshtrading/router@0.1.2
- @dshtrading/strategies@0.1.2
- @dshtrading/watchlist@0.1.2

## 0.1.1

### Patch Changes

- @dshtrading/api@0.1.1
- @dshtrading/client-ui-indicators@0.1.1
- @dshtrading/client-ui-knowledge@0.1.1
- @dshtrading/client-ui-settings@0.1.1
- @dshtrading/client-ui-strategies@0.1.1
- @dshtrading/client-ui-trading@0.1.1
- @dshtrading/dsh-i18n@0.1.1
- @dshtrading/eventbus@0.1.1
- @dshtrading/indicators@0.1.1
- @dshtrading/knowledge@0.1.1
- @dshtrading/router@0.1.1
- @dshtrading/strategies@0.1.1
- @dshtrading/watchlist@0.1.1
