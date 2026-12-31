# dsh-trading Skill 架构与加载指南

> **知识与代码分离**（铁律 #2）：市场制度、定性分析框架、风控检查清单、研究方法与策略 SOP 沉淀为 Skill，不硬编码在连接器代码中。

本指南是 `dsh-trading` **内置交易 Skill 架构与分发方式**的权威说明。

---

## 核心原则：仅经插件加载（零全局泄漏）

自 2026-12-31 整理收口后，全部运行时交易技能**不再放入仓库根目录 `.agents/skills/`**，而是直接以插件包资产为唯一事实来源（SSOT），仅通过 Cordis `SkillProvider` 在 `dsh-trading` 会话内注册与加载：

```
packages/base/assets/skills/<name>/SKILL.md                ──► @dshtrading/base/role-skills
packages/kit-crypto/assets/skills/crypto-instrument-analysis/SKILL.md ──► @dshtrading/kit-crypto
```

- **避免跨 harness 泄漏**：仓库 `.agents/skills/` 仅保留维护者研发技能 `dsh-trading-release`（不打进任何 npm 包）；交易技能不会出现在全局或其他 Coding Agent 的技能目录中。
- **单一事实来源（无副本同步）**：废弃原 `scripts/sync-skills.mjs` 及 6 个 market kit 的重复扁平副本，修改技能直接编辑所属插件包的 `assets/skills/<name>/SKILL.md`。
- **YAML frontmatter 为元数据唯一真源**：两个 provider 均直接解析 `SKILL.md` 的 `name` / `description`（及可选 `whenToUse`），并在 `get()` 返回正文前剥离 frontmatter（与官方 `@deepseek-ai/dsh-skill-office` 同口径），同时提供绝对 `path` 与目录级 `resourceBase`。
- **自动化防泄漏与完整性门禁**：`scripts/skills-integrity.mjs` + `scripts/skills-integrity.test.mjs` + `scripts/profile-and-skills.pbt.test.mjs`（随 `pnpm test:scripts` 运行）强制校验：
  - `.agents/skills/` 仅含 `dsh-trading-release`；
  - `indicators` 与 `kit-{cn,us,hk,futures,global}` 不含 `assets/skills/`；
  - `base` 与 `kit-crypto` 技能目录互不重名、均为真实文件（非符号链接/路径指针）、≥ 512 字节、无过期/私密残留词，且正文引用的 `references/` / `templates/` / `scripts/` 文件全部存在。

---

## 内置技能清单（9 个）

### `@dshtrading/base/role-skills`（8 个跨市场/通用技能）

| 技能名 | 职责与附带资源 |
|---|---|
| `trading-risk-checklist` | 六市场统一盘前风控清单（合并原 6 份 `*-risk-checklist`）；`references/{cn,us,hk,crypto,futures,global}.md` |
| `company-analysis` | 上市公司深度研究框架（原生工具 + 一手披露，已移除 Wind MCP 绑定）；附 `references/`（3 份）与 `templates/`（4 份） |
| `trading-strategy-paradigms` | 6 大内置策略范式与 5 个内置选股器生命周期 SOP（`strategy_*` / `screener_*`） |
| `indicator-authoring` | 自定义指标创作与图表挂载管理指南（`indicator_list/author/activate/deactivate/delete/get_values`） |
| `weekly-trading-plan` | 通用周度交易计划工作流（模式 A/B、六道闸门、现场 `indicator_get_values` 读取） |
| `content-insight` | B 站视频 / 微信公众号文章提取与五维分析管线；附 `references/analysis-framework.md` 与 `scripts/{bili_fetch,whisper_asr,bili_transcript,wechat_fetch}.py` |
| `knowledge-curation` | 知识卡片策展、受控词表、查重关联、证伪下架与 `knowledge_export`/`knowledge_import` 备份迁移 |
| `trading-notes-setup` | 工作区 `.trading-journal/` 双轨 append-only 交易日志建骨架与留痕规范 |

### `@dshtrading/kit-crypto`（1 个加密专有技能）

| 技能名 | 职责 |
|---|---|
| `crypto-instrument-analysis` | 加密标的定性分析框架（现货、永续 `-SWAP` 与 TradFi 合成永续，覆盖 OKX 合约下单现状与 `crypto_get_derivatives_history`） |

### 已合并/退役技能

- `cn/us/hk/crypto/futures/global-risk-checklist` → 合并进 `trading-risk-checklist` + `references/<market>.md`
- `dynamic-capabilities` → 删除（相关用法已在 `master` 系统提示词与 `trading_tools_index`/`trading_batch` 工具说明中表达）
- `company-analysis` 内置 `wind-mcp-skill` / `wind-mcp-cli.mjs` / `README.md`、`content-insight` 的旧云端 `bili_transcribe.js` / `evals/`、`weekly-trading-plan` 的 `scripts/kdas.py` → 全部移除

---

## 按角色预设分配（白名单机制）

全部四个角色预设均挂载 `@dshtrading/base/role-skills`（委派预设沿用对应角色行）：

| 角色 | `@dshtrading/base/role-skills` | `@dshtrading/kit-crypto` |
|---|---|---|
| `master`（大师） | 无白名单（全部 8 项） | 无白名单（`crypto-instrument-analysis`） |
| `trader`（交易员） | `trading-risk-checklist`、`trading-strategy-paradigms`、`indicator-authoring`、`weekly-trading-plan`、`trading-notes-setup` | `[]`（显式空面） |
| `instrument-researcher`（标的分析研究员） | `company-analysis`、`knowledge-curation`、`trading-notes-setup` | `['crypto-instrument-analysis']` |
| `risk-reviewer`（风险审查员） | `trading-risk-checklist`、`trading-notes-setup` | `[]`（显式空面） |

白名单配置语义：`skills` 缺席（`undefined` / `null`）= 全量目录；显式 `[]` = 空面；含未知技能名 = fail-fast 抛错。

---

## 加载优先级与用户自定义覆盖

基于 `@deepseek-ai/dsh-skill`：

| 层级 | 存放位置 | Rank | 说明 |
|---|---|---|---|
| 用户自定义 / 工作区覆盖 | `~/.dsh-trading/skills/`（用户级）或当前交易工作区 `.agents/skills/` | 100-500 | 同名可无侵入覆盖插件内置版本 |
| 插件内置（Bundled） | `@dshtrading/base/assets/skills/`、`@dshtrading/kit-crypto/assets/skills/` | 600 (`BUNDLED_SKILL_RANK`) | 随 `dsh-trading` 插件加载 |

---

## 官方 Office 技能与依赖加载（base 层两条官方行）

`packages/base/cordis.patch.yml` 以官方 id 挂载两条官方负载行（细则与实测见 [官方 Office 技能与依赖加载接入](../../.agents/notes/implemented/architecture/2026-10-03-official-office-and-workspace-dependencies-wiring.md)）：

| 行 id | 官方包 | 提供 |
|---|---|---|
| `skill-office` | `@deepseek-ai/dsh-skill-office` | `office` 技能与共享结构检查器 |
| `workspace-dependencies` | `@deepseek-ai/dsh-tool-workspace-dependencies` | `load_workspace_dependencies`：随包 Python 与 node/pnpm 绝对路径 |

两条行均按 `DSH_PRIMARY_RUNTIME` / `DSH_BUNDLED_PRIMARY_RUNTIME` 门控：**没有 primary-runtime 载荷时能力整块显式缺席**，绝不回退系统 Python 或 PATH。

```sh
# CLI：指向已存在的 primary-runtime 载荷后启动 trading-web
export DSH_PRIMARY_RUNTIME="$HOME/.dsh/dsh-runtimes/dsh-primary-runtime"
dsh-trading --profile trading-web
```

---

## 维护与验证命令

```sh
# 运行脚本与技能防泄漏/完整性校验
pnpm test:scripts

# 运行 base 与 kit-crypto 技能单测
pnpm --filter @dshtrading/base test
pnpm --filter @dshtrading/kit-crypto test

# 刷新本机 trading-web profile 副本
./scripts/refresh-profile.sh
```
