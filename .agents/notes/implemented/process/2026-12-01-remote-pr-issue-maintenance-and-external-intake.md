# Agent Note: 2026-12-01 远程 PR/Issue 维护与外部贡献收口边界

Status: implemented

## Problem

截至 2026-12-01，`zhu1090093659/dsh-trading` 仓库存在 2 个开放 PR（#106、#107）与 3 个外部协作/推广 Issue（#109、#110、#111），长期未收口且触及单人维护期的四类贡献边界：第三语种门面与区域券商连接器维护成本、商业 SaaS 厂商 MCP 连接器并入、依赖第三方运行时 npm SDK 的交易所连接器、第三方目录徽章挂入 README。在清零积压的同时，需要把这些外部准入裁决固化为可检索的决策记录。

## Decision

1. **范围扩展与串行执行边界**：经 owner 显式确认，本次 `/pr-maintenance` 将目标仓库扩展为 `zhu1090093659/dsh-trading`（而非默认卫星仓）并将开放 Issue 一并纳入处理。鉴于 PR #106 已由 owner 手动关闭，剩余仅 1 个文档 PR 与 3 个回复型 Issue，无需本地构建或重构，主会话在零工作树、零子代理并发模式下串行完成全部远程写入并保持 `origin` 指针不变。

2. **PR 处置**：
   - **PR #106**（`mexin56`，`feat/native-research-workspace`，383 文件、`+86,059 / -108`，与 `origin/main` 存在冲突并落后 228 个提交）：核实已由 owner 于 `2026-12-01T05:46:16Z` 手动关闭，本轮未做额外远程写入。
   - **PR #107**（`kmlebedev`，`docs/readme-ru`，4 文件、`+331 / -8`，提交 `10c0af7cf591893a800d2ddad3348fbed42f8119`，落后 `origin/main` 90 个提交且期间中英文 README 已有 3 次更新）：回复建议作者在独立 fork 中维护俄语本地化与俄语券商连接器，说明仓库当前仅维护 `README.md` 与 `README_zh.md`、在单人维护期无力长期维护第三语种门面与俄语券商适配，并重申依据 `PolyForm Noncommercial 1.0.0` 许可可自由 fork 用于个人/研究等非商业用途（保留许可声明，商用须事先书面授权），随后于 `2026-12-01T06:04:55Z` 关闭该 PR。主仓门面维持双语，不并入 `README_ru.md`。

3. **外部 Issue 处置与准入边界**：
   - **Issue #109**（`daniel3303`，基于 Equibles Streamable HTTP MCP 提议 `connector-equibles`）：回复选择方案 1——由作者在各自独立仓库以独立 DSH 插件形态发布（通过 DSH Plugin Manager 或 `dsh plugin add` 安装），不并入本仓 `packages/`；说明单人维护期主仓已内置 7 个美股连接器且内置包直接随桌面安装包按 `PolyForm Noncommercial 1.0.0` 分发，外部 SaaS 插件独立发布可避免发版周期、许可与上游维护耦合，同时明确不参与联盟返佣计划，并确认只读 `ctx.tools`、惰性 BYOK 凭证与零再分发契约可与 `@dshtrading/us` 共存。于 `2026-12-01T06:05:27Z` 以 `completed` 关闭。
   - **Issue #110**（`sashazyl-droid`，Cryptonisation AI Tools 收录卡片核对与 README 徽章邀请）：对照源码核验并确认 `@dshtrading/crypto` 的核心权限描述准确——加密实盘下单当前仅 `connector-okx` 实现（默认 `dryRun: true` 与 `env: 'demo'`，实盘受 `@dshtrading/authority` Ed25519 人工签署授权及交互式 UI 审批门控，headless 失败关闭）；同时补充两处边界供对方卡片校对：Binance 实盘请求抛出 `TRADING_NOT_IMPLEMENTED`（`-SWAP` 报 `TRADING_UNSUPPORTED_SYMBOL`），Bybit 与 CCXT 返回本地模拟回执，全部连接器均未实现提币；权益类市场包（US `Alpaca`/`IBKR`、CN `MiniQMT`、HK `Longbridge`/`Futu`/`Tiger`）在相同双轨闸门后具备真实券商下单路径，全仓采用 `PolyForm Noncommercial 1.0.0` 许可。拒绝向 `README.md` 添加第三方收录徽章，于 `2026-12-01T06:05:31Z` 以 `completed` 关闭。
   - **Issue #111**（`harbourlark`，基于 `@siebly/hyperliquid-api` 提议 `connector-hyperliquid`）：回复拒绝接受引入第三方运行时 npm 依赖的仓内连接器 PR，建议改为独立仓库发布外部 DSH 插件；阐明仓内全部 23 个内置连接器均刻意维持零第三方运行时 npm 依赖（仅依赖 `@dshtrading/*` 工作区包，连 `connector-ccxt` 亦使用直连 HTTP 而非引入 `ccxt` 包），因内置连接器直接打包进桌面安装器并在 Cordis 隔离域中运行，将 `TradeService` 的 EIP-712 / API 钱包签名委托给外部 SDK 会引入核心仓难以承担的供应链与审计维护面。同步提示独立插件若含下单面应保留三态服务缝闸门（默认 `dryRun: true`、`@dshtrading/authority` Ed25519 授权、headless 失败关闭）及市场前缀工具名（`crypto_place_order` / `crypto_cancel_order`）。于 `2026-12-01T06:05:33Z` 以 `not_planned` 关闭。

## Alternatives considered

- **合并 `README_ru.md` 并接收区域券商连接器入仓**：否决。主仓单人开发期已显露多语门面漂移（90 提交滞后），无法同时保证英/中/俄三语事实收敛与区域券商长期维护。
- **把厂商 SaaS 或依赖第三方 SDK 的连接器收入 `packages/`**：否决。内置包直接进入桌面安装产物并受限于统一许可与审计边界；DSH 宿主已提供 Plugin Manager 与 `dsh plugin add` 外部安装通路，第三方连接器独立发布在治理与风险隔离上更优。
- **仅在讨论区静默放置或在 `README.md` 挂第三方目录徽章**：否决。静默放置会让外部贡献者继续等待或开启滞后 PR；挂外部目录徽章会引入门面推广噪音。

## Consequences

- `zhu1090093659/dsh-trading` 远程仓库开放 PR 与开放 Issue 全部清零，每条关闭均留有可核验的技术依据与许可说明。
- 明确后续外部连接器分流口径：依赖厂商商业 SaaS 或第三方签名 SDK 的连接器走独立外部 DSH 插件通路；主仓内置连接器保持零第三方运行时 npm 依赖基线。
- 相关既有决策索引：[单人开发与交付流分级](2026-09-02-pr-flow-scope-refined.md)、[PolyForm Noncommercial 1.0.0 许可定案](2026-09-03-license-polyform-noncommercial.md)、[README 多语门面决策](2026-09-03-readme-product-intro-screenshots-bilingual.md)、[交易所连接器接入手册](2026-08-29-exchange-connector-playbook.md)。
