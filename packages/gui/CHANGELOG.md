# @dshtrading/gui

## 0.14.1

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-trading@0.14.1
  - @dshtrading/client-ui-updater@0.14.1
  - @dshtrading/client-ui-indicators@0.14.1
  - @dshtrading/client-ui-knowledge@0.14.1
  - @dshtrading/client-ui-masters-quotes@0.14.1
  - @dshtrading/client-ui-settings@0.14.1
  - @dshtrading/client-ui-strategies@0.14.1
  - @dshtrading/dsh-i18n@0.14.1
  - @dshtrading/indicator-supertrend@0.14.1

## 0.14.0

### Minor Changes

- **优化内置插件管理界面与系统核心包治理**：拓宽全局面板居中浮层至 `1140×860` 以展示插件详情双列布局，顶栏改用分层底色并在多全局面板并存时提供一键切换标签栏；右缘 `SessionRail` 底部新增「插件管理」与动态「机器人」快捷入口；在 `pluginManager` 服务边界默认隐藏 11 个系统核心/内嵌界面组合包并禁止禁用或卸载 10 个核心 `@dshtrading/*` 系统包（显式 `names` 查询与诊断仍保留）。
- **接入官方 MCP 连接器管理能力**：恢复 `cli-account`、`upstream-skills`、`mcp-account` 与 `ui-connector-account` 宿主行并在 GUI 层挂载 `@deepseek-ai/dsh-client-ui-connectors`，开箱开放「连接器」分区（支持添加/导入自定义 MCP 服务器与按需安装飞书、企业微信、钉钉、腾讯会议、Notion、腾讯文档、Linear 等 7 个官方连接器），同步调整桌面端载荷裁剪清单（`86 → 81`）。
- **接入官方 IM 机器人插件**：在桌面 `profile-trading` 种子与 GUI profile 接入 `@deepseek-ai/dsh-im-bundle@0.4.1-alpha.1`（支持飞书/Lark 与 QQ 机器人，会话统一经宿主审批闸门风控，且保持无 GUI 的 bot 安装闭包隔离）。

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-trading@0.14.0
  - @dshtrading/dsh-i18n@0.14.0
  - @dshtrading/client-ui-indicators@0.14.0
  - @dshtrading/client-ui-knowledge@0.14.0
  - @dshtrading/client-ui-masters-quotes@0.14.0
  - @dshtrading/client-ui-settings@0.14.0
  - @dshtrading/client-ui-strategies@0.14.0
  - @dshtrading/client-ui-updater@0.14.0
  - @dshtrading/indicator-supertrend@0.14.0

## 0.13.5

### Patch Changes

- **升级 DSH 宿主与 SDK 世代至 `0.4.1-alpha.1`**：全家族 `@deepseek-ai/*` 依赖闭包与桌面运行时对齐 `0.4.1-alpha.1`，移除上游已删除的 `preset-cordis` 覆盖，裁剪未挂载的 `@deepseek-ai/dsh-tool-cua`，完成 `ctx.use()` 迁移并适配「会话模式」设置入口。
- **完善 Windows 安装目录保护与 0.4.1 主题圆角适配**：Windows MyGo 壳向宿主注入 `DSH_DESKTOP_INSTALLATION_DIRECTORY` 并在 `workspace-controller` 覆盖中匹配 `trading-web` profile；修复 5 个样式模块中的 7 个幻影 `--dsw-alias-*` 令牌，并为 15 个样式模块的 32 处圆形、胶囊与开关规则补齐 `corner-shape: round`。
- Updated dependencies
- Updated dependencies
  - @dshtrading/client-ui-updater@0.13.5
  - @dshtrading/client-ui-settings@0.13.5
  - @dshtrading/client-ui-strategies@0.13.5
  - @dshtrading/client-ui-trading@0.13.5
  - @dshtrading/dsh-i18n@0.13.5
  - @dshtrading/client-ui-indicators@0.13.5
  - @dshtrading/client-ui-knowledge@0.13.5
  - @dshtrading/client-ui-masters-quotes@0.13.5
  - @dshtrading/indicator-supertrend@0.13.5

## 0.13.4

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-trading@0.13.4
  - @dshtrading/client-ui-indicators@0.13.4
  - @dshtrading/client-ui-knowledge@0.13.4
  - @dshtrading/client-ui-masters-quotes@0.13.4
  - @dshtrading/client-ui-settings@0.13.4
  - @dshtrading/client-ui-strategies@0.13.4
  - @dshtrading/client-ui-updater@0.13.4
  - @dshtrading/dsh-i18n@0.13.4
  - @dshtrading/indicator-supertrend@0.13.4

## 0.13.3

### Patch Changes

- @dshtrading/client-ui-indicators@0.13.3
- @dshtrading/client-ui-knowledge@0.13.3
- @dshtrading/client-ui-masters-quotes@0.13.3
- @dshtrading/client-ui-settings@0.13.3
- @dshtrading/client-ui-strategies@0.13.3
- @dshtrading/client-ui-trading@0.13.3
- @dshtrading/client-ui-updater@0.13.3
- @dshtrading/dsh-i18n@0.13.3
- @dshtrading/indicator-supertrend@0.13.3

## 0.13.2

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-trading@0.13.2
  - @dshtrading/client-ui-indicators@0.13.2
  - @dshtrading/client-ui-knowledge@0.13.2
  - @dshtrading/client-ui-masters-quotes@0.13.2
  - @dshtrading/client-ui-settings@0.13.2
  - @dshtrading/client-ui-strategies@0.13.2
  - @dshtrading/client-ui-updater@0.13.2
  - @dshtrading/dsh-i18n@0.13.2
  - @dshtrading/indicator-supertrend@0.13.2

## 0.13.1

### Patch Changes

- @dshtrading/client-ui-indicators@0.13.1
- @dshtrading/client-ui-knowledge@0.13.1
- @dshtrading/client-ui-masters-quotes@0.13.1
- @dshtrading/client-ui-settings@0.13.1
- @dshtrading/client-ui-strategies@0.13.1
- @dshtrading/client-ui-trading@0.13.1
- @dshtrading/client-ui-updater@0.13.1
- @dshtrading/dsh-i18n@0.13.1
- @dshtrading/indicator-supertrend@0.13.1

## 0.13.0

### Patch Changes

- @dshtrading/client-ui-indicators@0.13.0
- @dshtrading/client-ui-knowledge@0.13.0
- @dshtrading/client-ui-masters-quotes@0.13.0
- @dshtrading/client-ui-settings@0.13.0
- @dshtrading/client-ui-strategies@0.13.0
- @dshtrading/client-ui-trading@0.13.0
- @dshtrading/client-ui-updater@0.13.0
- @dshtrading/dsh-i18n@0.13.0
- @dshtrading/indicator-supertrend@0.13.0

## 0.12.8

### Patch Changes

- @dshtrading/client-ui-indicators@0.12.8
- @dshtrading/client-ui-knowledge@0.12.8
- @dshtrading/client-ui-masters-quotes@0.12.8
- @dshtrading/client-ui-settings@0.12.8
- @dshtrading/client-ui-strategies@0.12.8
- @dshtrading/client-ui-trading@0.12.8
- @dshtrading/client-ui-updater@0.12.8
- @dshtrading/dsh-i18n@0.12.8
- @dshtrading/indicator-supertrend@0.12.8

## 0.12.7

### Patch Changes

- @dshtrading/client-ui-indicators@0.12.7
- @dshtrading/client-ui-knowledge@0.12.7
- @dshtrading/client-ui-masters-quotes@0.12.7
- @dshtrading/client-ui-settings@0.12.7
- @dshtrading/client-ui-strategies@0.12.7
- @dshtrading/client-ui-trading@0.12.7
- @dshtrading/client-ui-updater@0.12.7
- @dshtrading/dsh-i18n@0.12.7
- @dshtrading/indicator-supertrend@0.12.7

## 0.12.6

### Patch Changes

- @dshtrading/client-ui-indicators@0.12.6
- @dshtrading/client-ui-knowledge@0.12.6
- @dshtrading/client-ui-masters-quotes@0.12.6
- @dshtrading/client-ui-settings@0.12.6
- @dshtrading/client-ui-strategies@0.12.6
- @dshtrading/client-ui-trading@0.12.6
- @dshtrading/client-ui-updater@0.12.6
- @dshtrading/dsh-i18n@0.12.6
- @dshtrading/indicator-supertrend@0.12.6

## 0.12.5

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-updater@0.12.5
  - @dshtrading/client-ui-indicators@0.12.5
  - @dshtrading/client-ui-knowledge@0.12.5
  - @dshtrading/client-ui-masters-quotes@0.12.5
  - @dshtrading/client-ui-settings@0.12.5
  - @dshtrading/client-ui-strategies@0.12.5
  - @dshtrading/client-ui-trading@0.12.5
  - @dshtrading/dsh-i18n@0.12.5
  - @dshtrading/indicator-supertrend@0.12.5

## 0.12.4

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-updater@0.12.4
  - @dshtrading/client-ui-trading@0.12.4
  - @dshtrading/client-ui-settings@0.12.4
  - @dshtrading/client-ui-indicators@0.12.4
  - @dshtrading/client-ui-knowledge@0.12.4
  - @dshtrading/client-ui-masters-quotes@0.12.4
  - @dshtrading/client-ui-strategies@0.12.4
  - @dshtrading/dsh-i18n@0.12.4
  - @dshtrading/indicator-supertrend@0.12.4

## 0.12.3

### Patch Changes

- @dshtrading/client-ui-indicators@0.12.3
- @dshtrading/client-ui-knowledge@0.12.3
- @dshtrading/client-ui-masters-quotes@0.12.3
- @dshtrading/client-ui-settings@0.12.3
- @dshtrading/client-ui-strategies@0.12.3
- @dshtrading/client-ui-trading@0.12.3
- @dshtrading/client-ui-updater@0.12.3
- @dshtrading/dsh-i18n@0.12.3
- @dshtrading/indicator-supertrend@0.12.3

## 0.12.2

### Patch Changes

- @dshtrading/client-ui-indicators@0.12.2
- @dshtrading/client-ui-knowledge@0.12.2
- @dshtrading/client-ui-masters-quotes@0.12.2
- @dshtrading/client-ui-settings@0.12.2
- @dshtrading/client-ui-strategies@0.12.2
- @dshtrading/client-ui-trading@0.12.2
- @dshtrading/client-ui-updater@0.12.2
- @dshtrading/dsh-i18n@0.12.2
- @dshtrading/indicator-supertrend@0.12.2

## 0.12.1

### Patch Changes

- @dshtrading/client-ui-indicators@0.12.1
- @dshtrading/client-ui-knowledge@0.12.1
- @dshtrading/client-ui-masters-quotes@0.12.1
- @dshtrading/client-ui-settings@0.12.1
- @dshtrading/client-ui-strategies@0.12.1
- @dshtrading/client-ui-trading@0.12.1
- @dshtrading/client-ui-updater@0.12.1
- @dshtrading/dsh-i18n@0.12.1
- @dshtrading/indicator-supertrend@0.12.1

## 0.12.0

### Patch Changes

- @dshtrading/client-ui-indicators@0.12.0
- @dshtrading/client-ui-knowledge@0.12.0
- @dshtrading/client-ui-masters-quotes@0.12.0
- @dshtrading/client-ui-settings@0.12.0
- @dshtrading/client-ui-strategies@0.12.0
- @dshtrading/client-ui-trading@0.12.0
- @dshtrading/client-ui-updater@0.12.0
- @dshtrading/dsh-i18n@0.12.0
- @dshtrading/indicator-supertrend@0.12.0

## 0.11.0

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-trading@0.11.0
  - @dshtrading/client-ui-updater@0.11.0
  - @dshtrading/dsh-i18n@0.11.0
  - @dshtrading/client-ui-indicators@0.11.0
  - @dshtrading/indicator-supertrend@0.11.0
  - @dshtrading/client-ui-settings@0.11.0
  - @dshtrading/client-ui-knowledge@0.11.0
  - @dshtrading/client-ui-masters-quotes@0.11.0
  - @dshtrading/client-ui-strategies@0.11.0

## 0.10.3

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-updater@0.10.3
  - @dshtrading/client-ui-trading@0.10.3
  - @dshtrading/client-ui-indicators@0.10.3
  - @dshtrading/client-ui-knowledge@0.10.3
  - @dshtrading/client-ui-masters-quotes@0.10.3
  - @dshtrading/client-ui-settings@0.10.3
  - @dshtrading/client-ui-strategies@0.10.3
  - @dshtrading/dsh-i18n@0.10.3
  - @dshtrading/indicator-supertrend@0.10.3

## 0.10.2

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-updater@0.10.2
  - @dshtrading/client-ui-indicators@0.10.2
  - @dshtrading/client-ui-knowledge@0.10.2
  - @dshtrading/client-ui-masters-quotes@0.10.2
  - @dshtrading/client-ui-settings@0.10.2
  - @dshtrading/client-ui-strategies@0.10.2
  - @dshtrading/client-ui-trading@0.10.2
  - @dshtrading/dsh-i18n@0.10.2
  - @dshtrading/indicator-supertrend@0.10.2

## 0.10.1

### Patch Changes

- @dshtrading/client-ui-indicators@0.10.1
- @dshtrading/client-ui-knowledge@0.10.1
- @dshtrading/client-ui-masters-quotes@0.10.1
- @dshtrading/client-ui-settings@0.10.1
- @dshtrading/client-ui-strategies@0.10.1
- @dshtrading/client-ui-trading@0.10.1
- @dshtrading/client-ui-updater@0.10.1
- @dshtrading/dsh-i18n@0.10.1
- @dshtrading/indicator-supertrend@0.10.1

## 0.10.0

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-settings@0.10.0
  - @dshtrading/client-ui-trading@0.10.0
  - @dshtrading/client-ui-updater@0.10.0
  - @dshtrading/dsh-i18n@0.10.0
  - @dshtrading/client-ui-indicators@0.10.0
  - @dshtrading/indicator-supertrend@0.10.0
  - @dshtrading/client-ui-knowledge@0.10.0
  - @dshtrading/client-ui-masters-quotes@0.10.0
  - @dshtrading/client-ui-strategies@0.10.0

## 0.9.1

### Patch Changes

- @dshtrading/client-ui-indicators@0.9.1
- @dshtrading/client-ui-knowledge@0.9.1
- @dshtrading/client-ui-masters-quotes@0.9.1
- @dshtrading/client-ui-settings@0.9.1
- @dshtrading/client-ui-strategies@0.9.1
- @dshtrading/client-ui-trading@0.9.1
- @dshtrading/client-ui-updater@0.9.1
- @dshtrading/dsh-i18n@0.9.1
- @dshtrading/indicator-supertrend@0.9.1

## 0.9.0

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-settings@0.9.0
  - @dshtrading/client-ui-trading@0.9.0
  - @dshtrading/dsh-i18n@0.9.0
  - @dshtrading/client-ui-indicators@0.9.0
  - @dshtrading/indicator-supertrend@0.9.0
  - @dshtrading/client-ui-knowledge@0.9.0
  - @dshtrading/client-ui-masters-quotes@0.9.0
  - @dshtrading/client-ui-strategies@0.9.0
  - @dshtrading/client-ui-updater@0.9.0

## 0.8.0

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-trading@0.8.0
  - @dshtrading/dsh-i18n@0.8.0
  - @dshtrading/client-ui-indicators@0.8.0
  - @dshtrading/client-ui-knowledge@0.8.0
  - @dshtrading/client-ui-masters-quotes@0.8.0
  - @dshtrading/client-ui-settings@0.8.0
  - @dshtrading/client-ui-strategies@0.8.0
  - @dshtrading/client-ui-updater@0.8.0
  - @dshtrading/indicator-supertrend@0.8.0

## 0.7.1

### Patch Changes

- Updated dependencies
  - @dshtrading/client-ui-updater@0.7.1
  - @dshtrading/client-ui-trading@0.7.1
  - @dshtrading/client-ui-settings@0.7.1
  - @dshtrading/client-ui-indicators@0.7.1
  - @dshtrading/client-ui-knowledge@0.7.1
  - @dshtrading/client-ui-masters-quotes@0.7.1
  - @dshtrading/client-ui-strategies@0.7.1
  - @dshtrading/dsh-i18n@0.7.1
  - @dshtrading/indicator-supertrend@0.7.1

## 0.7.0

### Patch Changes

- Updated dependencies [27cd885]
  - @dshtrading/client-ui-knowledge@0.7.0
  - @dshtrading/client-ui-trading@0.7.0
  - @dshtrading/client-ui-indicators@0.7.0
  - @dshtrading/indicator-supertrend@0.7.0
  - @dshtrading/client-ui-settings@0.7.0
  - @dshtrading/dsh-i18n@0.7.0
  - @dshtrading/client-ui-masters-quotes@0.7.0
  - @dshtrading/client-ui-strategies@0.7.0
  - @dshtrading/client-ui-updater@0.7.0

## 0.6.3

### Patch Changes

- @dshtrading/client-ui-indicators@0.6.3
- @dshtrading/client-ui-knowledge@0.6.3
- @dshtrading/client-ui-masters-quotes@0.6.3
- @dshtrading/client-ui-settings@0.6.3
- @dshtrading/client-ui-strategies@0.6.3
- @dshtrading/client-ui-trading@0.6.3
- @dshtrading/client-ui-updater@0.6.3
- @dshtrading/dsh-i18n@0.6.3
- @dshtrading/indicator-supertrend@0.6.3

## 0.6.2

### Patch Changes

- Updated dependencies [add0db1]
- Updated dependencies [86bb962]
  - @dshtrading/client-ui-trading@0.6.2
  - @dshtrading/client-ui-settings@0.6.2
  - @dshtrading/client-ui-indicators@0.6.2
  - @dshtrading/client-ui-knowledge@0.6.2
  - @dshtrading/client-ui-masters-quotes@0.6.2
  - @dshtrading/client-ui-strategies@0.6.2
  - @dshtrading/client-ui-updater@0.6.2
  - @dshtrading/dsh-i18n@0.6.2
  - @dshtrading/indicator-supertrend@0.6.2

## 0.6.1

### Patch Changes

- @dshtrading/client-ui-indicators@0.6.1
- @dshtrading/client-ui-knowledge@0.6.1
- @dshtrading/client-ui-masters-quotes@0.6.1
- @dshtrading/client-ui-settings@0.6.1
- @dshtrading/client-ui-strategies@0.6.1
- @dshtrading/client-ui-trading@0.6.1
- @dshtrading/client-ui-updater@0.6.1
- @dshtrading/dsh-i18n@0.6.1

## 0.6.0

### Patch Changes

- @dshtrading/client-ui-indicators@0.6.0
- @dshtrading/client-ui-knowledge@0.6.0
- @dshtrading/client-ui-masters-quotes@0.6.0
- @dshtrading/client-ui-settings@0.6.0
- @dshtrading/client-ui-strategies@0.6.0
- @dshtrading/client-ui-trading@0.6.0
- @dshtrading/client-ui-updater@0.6.0
- @dshtrading/dsh-i18n@0.6.0
