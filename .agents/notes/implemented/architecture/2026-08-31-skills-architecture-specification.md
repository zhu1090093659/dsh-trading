# Agent Note: Skill 架构与插件内隔离规范（2026-12-31 更新）

Status: implemented

## Problem

早期架构把交易运行时技能放在仓库 `.agents/skills/` 并由 `scripts/sync-skills.mjs` 复制分发到 6 个 `kit-*`、`base` 与孤立的 `indicators/assets/`，带来四个实际问题：
1. `.agents/skills/` 会被其它 harness 与全局 Agent 自动发现，导致交易领域技能泄漏出 `dsh-trading`；
2. 同一批通用技能在 6 个 kit 与 base 中重复 6–8 份，易发生版本漂移与符号链接损坏（曾出现路径指针覆盖正文事故）；
3. 15 个早期技能含大量过时与耦合内容（如 Wind MCP 第三方脚本绑定、已退役云端 ASR `bili_transcribe.js`、个人工作区标的与私有路径、`kdas.py` 与旧的 0.1.7 动态包说明）；
4. provider 硬编码元数据且 `get()` 不剥离 YAML frontmatter。

## Decision

全面收敛为 **Plugin-Only SSOT（仅通过插件加载）**：

1. **隔离边界**：仓库 `.agents/skills/` 仅保留维护者技能 `dsh-trading-release`（不打进 npm 包）。全部 9 个交易运行时技能直接存放在所属插件包目录，仅经 Cordis `SkillProvider` 在 `dsh-trading` 会话内加载：
   - `@dshtrading/base`（`packages/base/assets/skills/<name>/SKILL.md`）：8 个跨市场/通用技能（`trading-risk-checklist`、`company-analysis`、`trading-strategy-paradigms`、`indicator-authoring`、`weekly-trading-plan`、`content-insight`、`knowledge-curation`、`trading-notes-setup`）；
   - `@dshtrading/kit-crypto`（`packages/kit-crypto/assets/skills/crypto-instrument-analysis/SKILL.md`）：1 个加密专有技能。
2. **合并与瘦身（15 → 9）**：
   - 原 6 份 `*-risk-checklist` 合并为 `trading-risk-checklist` + `references/{cn,us,hk,crypto,futures,global}.md`；
   - 删除 `dynamic-capabilities`（相关引导收进 `master` persona 与工具说明）；
   - 删除 `company-analysis` 内的 `wind-mcp-skill/`、`scripts/wind-mcp-cli.mjs`、`README.md`，改以 `dsh-trading` 原生工具与一手披露优先；
   - 删除 `content-insight` 的 `scripts/bili_transcribe.js`、`evals/` 与 `weekly-trading-plan` 的 `scripts/kdas.py`（改用原生 `indicator_get_values`），并去个人化；
   - 删除 `scripts/sync-skills.mjs`、`scripts/sync-skills.test.mjs`、`packages/indicators/assets/` 与非 crypto 5 个 kit 的 `assets/skills/` 及扁平 `.md` 副本。
3. **单一元数据真源**：`role-skills.ts` 与 `kit-crypto/src/index.ts` 启动时解析 `SKILL.md` YAML frontmatter（`name` / `description` / 可选 `whenToUse`），`get()` 剥离 frontmatter 后返回正文，并附带 `path` 与目录级 `resourceBase`。
4. **防泄漏与完整性守卫**：`scripts/skills-integrity.mjs` + `scripts/skills-integrity.test.mjs` + `scripts/profile-and-skills.pbt.test.mjs`（随 `pnpm test:scripts` 执行）强制校验 `.agents/skills/` 零交易技能泄漏、零重复包资产、合法 frontmatter、非符号链接、≥ 512 字节、禁用过时词与引用资源存在性。

## Alternatives considered

- **继续放在 `.agents/skills/` 再同步到包资产**：落选——任何扫描仓库 `.agents/skills/` 的 harness 都会加载到 `dsh-trading` 专属技能，且维护同步副本易漂移。
- **保留 6 个 market kit 各自的 `risk-checklist` 副本**：落选——通用闸门与产品边界在 6 份文件重复维护，且跨市场交易会话需一次装载多个相同清单。
- **让 `kit-crypto` 依赖 `@dshtrading/base` 复用 frontmatter 解析**：落选——避免引入多余跨包依赖，`kit-crypto` 仅内联最小解析器。

## Consequences

- 权威文档：[docs/guides/skills-guide.md](../../../../docs/guides/skills-guide.md)；
- 角色分配事实见 [2026-09-06-role-skill-distribution.md](2026-09-06-role-skill-distribution.md)；
- 5 个非 crypto kit（`cn` / `us` / `hk` / `futures` / `global`）保留 `Config` schema 兼容（`dryRun` / `liveTrading` / `skills`），不再注册技能或打包 `assets/`；
- `package.json` 移除 `sync:skills` 脚本，`scripts/cached-build.mjs` 移除同步步骤（保留 `--no-sync-skills` 参数为无害空操作）。
