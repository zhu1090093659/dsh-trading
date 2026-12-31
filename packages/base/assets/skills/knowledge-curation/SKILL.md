---
name: knowledge-curation
description: 财经观点沉淀与知识库策展指南：将经过核查的 content-insight 产物、研究结论或手工笔记规范化为知识卡片，对齐受控词表、查重并建立关联，支持入库、下架与 JSON bundle 导出/导入备份。
---

# 财经观点沉淀与知识库策展指南（knowledge-curation）

本技能指导 Agent 将经过事实核查的财经观点（来自 `content-insight` 视频/文章提取、公司/加密标的深研或用户手工笔记）沉淀为结构化知识卡片，并通过知识库工具维护图谱与备份。

## 1. 触发与写入边界

- **执行入库**：仅在用户明确要求「沉淀/入库/收藏/保存到知识库」时调用 `knowledge_ingest`。
- **主动建议**：完成高质量研究或 `content-insight` 核查后，在回复末尾询问是否入库；未获确认不自动写库。
- **不入库**：纯情绪宣泄、无实质推理链、或关键事实严重失准且无保留价值的素材。

## 2. 核查前置（无核查，不入库）

- 卡片 `credibility` 评级必须来自事实核查三桶（证实 / 有出入 / 无法核实）：
  - `high`：核心事实与数据均有权威源证实，推理链条严密；
  - `medium`：核心逻辑有参考价值，但部分数据存在滞后或细节出入；
  - `low`：存在重大关键事实失准或核心数据无法核实。
- **分层提醒**：`factCheck` 三桶是素材级核查记录；结论级证据契约的四态（`supported` / `contradicted` / `mixed` / `insufficient`）是结论级判定。引用知识卡片时按 C/D 级线索处理，不得单独支撑 `supported` 结论。

## 3. 标准策展 SOP

### 第一步：提取卡片字段

- `title`：精炼主题标题（如「高股息资产在低利率环境下的防御逻辑」）。
- `summary`：2-4 条核心论点的一句话概述。
- `source`：`type`（`bilibili` / `wechat` / `manual`）、`url`（查重键）、`author`、`publishedAt`。
  - **`author` 规范**：只写规范主体名（UP 主名 / 公众号名 / 机构名），不要附加平台、角色（转播/提炼/核查）或备注——这些信息写入正文。`knowledge_ingest` 会在入库时自动执行内置别名表归一化，并在返回值中回显归一结果。
- `credibility`：`high` / `medium` / `low`。
- `coreClaims`：保留原作者推理链条的核心论点列表。
- `factCheck`：`{ verified: [...], discrepancies: [...], unverifiable: [...] }`。
- `takeaways`：可复用的分析框架或方法论。
- `boundaries`：适用边界、失效情景与认知陷阱。
- `tags`：2-4 个受控主题标签（优先取下方词表）。
- `tickers`：可选关联标的（市场规范词汇，如 `BTCUSDT`、`600519.SH`、`AAPL`）。

### 第二步：对齐受控主题词表

- **宏观与政策**：`宏观`、`货币政策`、`财政政策`、`通胀`、`利率`、`流动性`
- **策略与风格**：`高股息`、`红利策略`、`成长股`、`价值投资`、`周期`、`动量`、`均值回归`
- **行业与赛道**：`半导体`、`消费`、`金融`、`大宗商品`、`新能源`、`加密资产`、`AI算力`
- **风控与心智**：`仓位管理`、`止损纪律`、`认知偏差`、`周期拐点`、`黑天鹅防范`

引入词表外新标签时，向用户说明分类理由。

### 第三步：查重与图谱关联

1. 主题较宽时先调 `knowledge_graph` 看主体（聚类）分布，再用 `knowledge_search`（按 `sourceUrl`、关键词或 `cluster`）查重与找相关卡片，需要全文调 `knowledge_get`。
2. 把呼应、正反对比或同框架的既有卡片 ID（`kc_...`）填入 `related` 数组建立连线。

### 第四步：入库与读回自检

1. 调用 `knowledge_ingest` 逐张入库（禁止绕过工具直写 `$DSH_HOME/knowledge/cards.json`，以免与宿主内存缓存冲突）。
2. 入库后用 `knowledge_get` 或 `knowledge_search` 读回校验（`summary`/`coreClaims` 非空、枚举正确、`url` 无重复）。

## 4. 证伪下架与删除（Retraction SOP）

当卡片核心论点被事实证伪、来源撤稿或存在重大错误时：

1. **定位确认**：调 `knowledge_search` / `knowledge_get` 取出候选卡片，向用户复述标题与核心论点并确认下架对象。
2. **执行删除**：调 `knowledge_delete`（填写 `reason`）；工具自动清理其他卡片指向它的 `related` 引用并回显留痕。
3. **沉淀元知识**：将下架原因记入交易日志（agent 轨）；用户同意时可另建一张 `manual` 卡片说明证伪过程。
4. **作者降权**：同一作者反复出现被证伪内容时，在回复中提示后续引用降权。

## 5. 备份、导出与迁移

- **`knowledge_export`**：将知识库导出为单个 JSON bundle 文件（支持与 `knowledge_search` 完全一致的 `tags` / `sourceType` / `credibility` / `cluster` 过滤；不传过滤项导出全库；不传 `path` 写至 `$DSH_HOME/knowledge/exports/`）。
- **`knowledge_import`**：从 JSON bundle 导入（以 `source.url` 为查重键；`mode: "skip"` 默认跳过已存在项，`"overwrite"` 刷新内容并保留本地 ID 与 `createdAt`）。**先传 `dryRun: true` 预览变更计划**，确认后再实际写入。

## 6. 输出契约与红线

- 入库汇报：新建/更新状态 + 标题 + ID + 标签 + 可信度 + 关联卡片清单 + 可在中栏「知识库」Tab 查看图谱。
- 下架汇报：已删除标题 + ID + 原因 + 被清理引用的受影响卡片清单 + 留痕去向。
- 转述不等于背书；知识卡片仅供研究辅助，不构成投资建议；严禁后台未经授权批量爬取外部订阅源；不含私钥或凭据。
