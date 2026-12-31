# Agent Note: 内置技能按角色预设分配（#70）

Status: implemented

## Problem

统一角色预设（见 2026-09-06-unified-trading-role-presets）落地后技能面实际「全员全量」：四个角色都挂 kit 行，而各 kit provider 无条件注册全部捆绑技能（risk-checklist、indicator-authoring、trading-strategy-paradigms、knowledge-curation、trading-notes-setup，kit-crypto 另有 crypto-instrument-analysis）；base role-skills 又给所有角色注册 company-analysis + dynamic-capabilities。结果研究员能看到下单风控清单与指标创作指南，风控审查员能看到策略范式，角色纪律没有体现在技能目录上，且每会话静态技能目录被无关条目放大。

## Decision

让挂载面与 persona 既有分工对齐（master 保持全量不动）：

| 技能 | 所属包 | 大师 | 交易员 | 标的研究员 | 风险审查员 |
|---|---|---|---|---|---|
| trading-risk-checklist（含 6 市场 references） | base | ✓ | ✓ | | ✓ |
| company-analysis | base | ✓ | | ✓ | |
| trading-strategy-paradigms | base | ✓ | ✓ | | |
| indicator-authoring | base | ✓ | ✓ | | |
| weekly-trading-plan | base | ✓ | ✓ | | |
| content-insight | base | ✓ | | | |
| knowledge-curation | base | ✓ | | ✓ | |
| trading-notes-setup（全员 persona 的 JOURNAL 块引用） | base | ✓ | ✓ | ✓ | ✓ |
| crypto-instrument-analysis | kit-crypto | ✓ | | ✓ | |

机制（2026-12-31 Plugin-Only SSOT 收口后）：
- 全部 4 个角色均挂载 `@dshtrading/base/role-skills`：`master` 无白名单（全部 8 项），`trader` / `instrument-researcher` / `risk-reviewer` 通过 `config.skills` 白名单精确收窄。
- `kit-crypto` 仅保留 `crypto-instrument-analysis`：`master` 无白名单，`instrument-researcher` 为 `['crypto-instrument-analysis']`，`trader` 与 `risk-reviewer` 显式置 `[]`（空面）。其余 5 个 market kit（`cn`/`us`/`hk`/`futures`/`global`）不再注册技能。
- 白名单语义保持不变：缺席（`undefined`/`null`）= 全量、显式 `[]` = 空面、未知名 fail-fast 抛错。
- 两个 provider 均解析 `SKILL.md` YAML frontmatter 并剥离正文前置元数据后再下发（同时提供 `path` 与目录级 `resourceBase`）。

## Alternatives considered

- persona-only 区分（技能目录保持全员全量，靠人设约束加载）：目录描述进每会话静态前缀，无关条目放大上下文且把越权纪律文档暴露给不该见的角色——拒绝。
- 把 kit 行从 market 资产移除、由 base 统一生成：需改 getPresetContribution 契约与四个 market 包资产，跨包联动面大——本轮拒绝，traderRows 尾部拆分即可达成，契约零变更。
- trader 也保持全量、只滤 base 技能：交易员仍见 knowledge-curation / crypto-instrument-analysis，与「执行与编排层看全量、专家层最小面」的分层不一致——拒绝。
- 白名单未知技能名静默忽略：会掩盖预设与 kit 技能清单漂移（如技能改名后白名单悄悄失效）——拒绝，fail-fast。

## Consequences

- content-insight 注册（2026-10-12）：base role-skills 候选由 3 个增为 4 个，`packages/base/src/role-skills.ts` 用目录型 `resourceBase` 指向 `assets/skills/content-insight/`，locator 指向目录内 `SKILL.md`。仅 master（无白名单）与不设白名单的消费方可见；instrument-researcher 白名单仍是 `['company-analysis']`，trader / risk-reviewer 仍不挂该行。原先「脚本与引用资源未随包分发」的否决理由已失效，见 [便携技能资产](../feature/2026-09-13-weekly-trading-plan-skill-and-portable-skill-assets.md)。
- 16 市场子集组合测试断言各角色 kit 白名单与 role-skills 行形态（trader 无 base 行、researcher 无 risk-checklist 字样、risk-reviewer 无策略/指标条目、master 全量无白名单），并按挂载行的白名单实查 base 目录：master 面含 content-insight、researcher 面不含；kit-crypto skills 测试新增白名单用例；base role-skills 新增 providerForSkills 用例。
- 门禁全绿：`pnpm -r build`、`typecheck-gate`（498 < 基线 504，顺带清 6 个存量错误）、`i18n:check`、`pnpm -r test`（43 包 exit 0）与根 vitest（1112 passed）。
- `SkillProvider.get` 契约实为 `(candidate, options: SkillLookupOptions)` 双参：本次把 5 个 provider.get 放宽签名并转发 options，消除新增转发调用的 TS2554，也清掉潜在存量隐患。
- 已安装托管预设带管理戳 hash，宿主重启后安装器幂等重写自动生效；运行中实例不受影响（禁止运行中 `dsh plugin install`）。
- 真机验收待办：宿主重启后按 unified-trading-role-presets note 的真机方法抽查——研究员会话技能目录应只有 company-analysis（crypto 安装时另有 crypto-instrument-analysis/knowledge-curation/trading-notes-setup），交易员/风控员不应出现 base 技能。
- 更正（2026-10-03）：原先记的「indicator-authoring 的 `.agents/skills/` SSOT 目录已不存在」不准确。git 全历史里从未有过该目录；6 个 kit 资产是 3d9e04d8 手工放入的（同一份 230 行内容，md5 唯一值 1），sync-skills 只写不删，因此既不是「被删」也不是「由 sync 产出」。
- 处置（2026-10-03）：`indicator_author` 是**活工具**（`packages/indicators/src/plugin.ts` 注册，host 行 `dsh-trading-indicators`，有 tool.test.ts / chart-activations.test.ts 覆盖），master persona 也点名该技能，所以按「补齐 SSOT、保留能力」处理，而不是下线：新建 `.agents/skills/indicator-authoring/SKILL.md`（正文 = 原资产 230 行，一字未改，仅前置最小 frontmatter），由 `pnpm sync:skills` 正常分发到 6 个 kit；「6 处注册」保持不变。
- 同名优先级事实（2026-10-03 实测）：补齐 SSOT 后 `indicator-authoring` 在真实会话技能目录里由 **project-agents(200) 的文件系统副本胜出**，不再是 kit 的 bundled(600) 副本；两者正文除 frontmatter 外完全相同，provider 侧无差异。`dsh-skill-filesystem` 会剥掉 frontmatter 再下发正文，而 kit provider 的 `get()` 是 `readFile` 原样返回（不剥），所以同名前的 kit 副本会把 H1 一并传给模型——本仓 6 份手工资产属性与其他同类，现已随 sync 统一。
- 已知偏差（记录，不修）：kit provider 的 `get()` 不剥 frontmatter，正文含 H1 段落；这是全局行为，改动超出本变更范围，见 [官方 Office 技能与依赖加载接入](2026-10-03-official-office-and-workspace-dependencies-wiring.md)。
- 符号链接型 SSOT（2026-10-03）：`.agents/skills/` 下 5 个 `SKILL.md` 是指向 kit 资产的符号链接（git mode 120000）——`cn-risk-checklist` / `us-risk-checklist` / `hk-risk-checklist` / `crypto-risk-checklist` / `futures-risk-checklist`。**SSOT 与 kit 资产是同一 inode**：编辑 SSOT 即编辑 kit 资产，二者不会漂移。`global-risk-checklist/SKILL.md` 是普通文件（100644），其 SSOT 与 `packages/kit-global/assets/skills/global-risk-checklist.md` 是两份独立副本（本次两处都补 frontmatter 以保持一致）。`indicator-authoring` 是本次新建的普通文件型 SSOT。
- 这些清单此前没有 frontmatter，官方 filesystem provider 会把它们整条丢弃，因此过去只有 kit 的 bundled(600) 副本供能。补齐 frontmatter 后（符号链接型落在被链接的 kit 资产上，global 型两处都补），在仓库工作区里由 project-agents(200) 的副本胜出；打包安装（无 `.agents/skills/`）仍由 bundled 副本供能，能力不依赖工作区。
- 同名优先级变化（2026-10-03 实测，`ctx.skills.list({cwd: <repo>})`）：`futures-risk-checklist` / `global-risk-checklist` / `indicator-authoring` 的胜者由 bundled(600) 变为 project-agents(200)；三者除 frontmatter 外正文与 bundled 副本相同，provider 差异仅在此。
