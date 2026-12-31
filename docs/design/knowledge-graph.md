# 知识库与知识图谱设计（Knowledge Base Tab）

> 状态：已全部交付并在交付态演进（含 Obsidian tag-hub 拓扑、两级检索、证伪下架与作者别名归一、bundle 单文件导入导出） · 2026-08-31 定稿交付
> 决策：项目所有者（Mode 2） · 起草：agent 评审
> 关联：[docs/design/strategy-tab.md](strategy-tab.md)（第二 Tab）、[`packages/base/assets/skills/content-insight/`](../../packages/base/assets/skills/content-insight/SKILL.md)（内容摄取管线 SSOT）、[docs/guides/skills-guide.md](../guides/skills-guide.md)

## 1. 背景与决策

项目所有者 2026-08-31 定稿：中栏第三 Tab = **知识库**。把我们认同的财经博主、研究机构的观点，经内置 **Content Insight** 技能（B 站视频 / 微信公众号文章 → 底稿 → 事实核查三档标注 → 知识卡片）沉淀为结构化卡片，作为交易研究的个人知识库；呈现方式 = **Obsidian 式图谱可视化**（力导网络）。

设计原则（与 #19 指标创作链路同构）：

- **agent-native 摄取**：卡片由 agent 经工具入库，UI 只读浏览（v1 不做 UI 编辑）；
- **数据模型对齐既有产出**：字段直接映射 content-insight S3 知识卡片模板，不让用户重复劳动；
- **本地私有**：数据只存本机，不上传、不自动抓取订阅源。

## 2. 数据模型（`packages/knowledge`）

```ts
export type KnowledgeSourceType = 'bilibili' | 'wechat' | 'manual'

export interface KnowledgeCard {
  readonly id: string                 // 'kc_' + ULID（入库时生成，稳定不变）
  readonly title: string              // 卡片主题（模板「知识卡片：<主题>」的主题段）
  readonly summary: string            // 2-4 条核心论点合并的一句话概述（图谱 hover 文案）
  readonly source: {
    readonly type: KnowledgeSourceType
    readonly url: string              // 去重键：BV 页链接 / 微信文章链接 / manual
    readonly author: string           // 主体名（UP主 / 公众号 / 手工），跨平台别名归一，见 §3 authors.ts
    readonly publishedAt?: string     // 素材发布日期（ISO 日期）
  }
  readonly credibility: 'high' | 'medium' | 'low'   // 依据核查结论整体定级
  readonly coreClaims: readonly string[]            // 核心论点（保留原作者推理链）
  readonly factCheck: {
    readonly verified: readonly string[]       // ✅ 证实
    readonly discrepancies: readonly string[]  // ⚠️ 有出入
    readonly unverifiable: readonly string[]   // ❓ 无法核实
  }
  readonly takeaways: readonly string[]             // 可复用的分析经验
  readonly boundaries: readonly string[]            // 适用边界与避坑
  readonly tags: readonly string[]                  // 受控主题词（见 §4 字段标准）
  readonly tickers?: readonly string[]              // 可选关联标的（市场规范词汇：BTCUSDT / 600519.SH）
  readonly related?: readonly string[]              // 显式关联卡片 id
  readonly createdAt: string
  readonly updatedAt: string
}
```

与 content-insight 卡片模板的字段映射：来源→`source`；内容可信度→`credibility`；核心论点→`coreClaims`+`summary`；事实核查结论→`factCheck`（✅/⚠️/❓ 三桶）；可复用的分析经验→`takeaways`；适用边界与避坑→`boundaries`；主题关键词→`title`+`tags`。

## 3. 存储与包布局

```
packages/knowledge/src/
├── index.ts          # 类型 + buildGraph + 内存 store（纯库，浏览器可打包）
├── types.ts          # KnowledgeCard / GraphNode / GraphLink
├── authors.ts        # 作者别名表与归一（纯函数；author 是作者维度的唯一分组键）
├── validate.ts       # ingest 结构校验（纯函数，落库前归一 author）
├── graph.ts          # buildGraph(cards, opts) → { nodes, links }
├── bundle.ts         # 导出文本 ↔ bundle、bundle × 本机库 → 导入计划（纯函数，浏览器与 node 同构）
└── tool.ts           # createKnowledgeIngest/Search/Get/Delete/Graph/Export/Import 工具（node 子路径导出）
└── knowledge-fs.ts   # createFileKnowledgeCardStore（node 专用）
```

- 文件存储：`~/.dsh-trading/knowledge/cards.json`（遵循独立 Home 契约），**tmp+rename 原子写**、错误日志 + rethrow——实现模式逐行对齐 `packages/indicators/src/custom-fs.ts`（#19 先例）；
- node 子路径 `@dshtrading/knowledge/tool` 承载工具与 file store（对齐 `@dshtrading/indicators/tool`）。

### 图构建（`graph.ts`）

`buildGraph(cards, { coTag = true, coAuthor = true })`：

- 节点 = 卡片：`{ id, label: title, degree, cluster: tags[0] ?? '未分类', credibility }`；
- 边三类，带 `kind` 字段：`related`（显式）、`co-tag`（共享任一 tag）、`co-author`（同作者）；共享多条 tag 只出一条边，`weight` 记共享数；
- 孤立卡片保留（度 0），图谱不为连通性造假边。

### 导入 / 导出（`bundle.ts`）

跨用户共享走单文件 bundle，不经网络：一方在知识库视图导出，另一方在同一位置导入。

```json
{
  "meta": { "schemaVersion": 1, "exportedAt": "<ISO>", "cardCount": 12,
            "generator": "dsh-trading", "notice": "知识卡片是第三方观点的结构化转述…" },
  "cards": [ "KnowledgeCard…" ]
}
```

- 格式只有一个家：`createKnowledgeBundle` / `serializeKnowledgeBundle` / `parseKnowledgeBundle` / `planKnowledgeImport`（`packages/knowledge/src/bundle.ts`，纯函数，浏览器与 node 同构）；桥、视图与 agent 工具都调它，不各自解析。
- 上限：单文件 ≤ 2000 张卡且 ≤ 8 MiB（`KNOWLEDGE_BUNDLE_MAX_CARDS` / `KNOWLEDGE_BUNDLE_MAX_BYTES`）。导入超限点名报错；导出侧同口径判限，超限不落文件而是提示先缩小筛选范围。
- 读宽容、写严格：`meta.cardCount` 与实际不符不拦（手改与工具截断常见）；`schemaVersion` 不是 1、卡片缺 `id`/`title`/`source.url` 一律点名拒绝。
- 去重键 `source.url`（与 `knowledge-fs.getByUrl` 同口径）：已存在时 `skip`（默认，保持本机卡片原样）或 `overwrite`（用文件内容改写，保留本机 `id` 与 `createdAt`，刷新 `updatedAt`）。
- 身份与关联：新建卡片保留对方 id；id 已被占用或已被映射占用时重生成并记 `remappedIds`；`related` 先按映射表改写，指向未随包导出卡片的引用丢弃并按卡片汇总进 `droppedRelated`；映射后的引用仍全部过 `validateKnowledgeCard`（悬空引用不入库）。
- 预览与写库同源：视图用同一函数按本机卡片算预览（新增 / 更新 / 跳过 / 丢弃关联 / 非法），确认后 host 读库**重算一次**再写——不存在「预览 3 张、写进 5 张」的两套口径。
- 入口三处：知识库视图工具栏（导出 = 当前筛选结果，空结果禁用；导入 = 选文件 → 预览清单 → 确认写库）、主机工具 `knowledge_export` / `knowledge_import`（`path` / `mode` / `dryRun`）、桥 `POST /dshtrading/api/knowledge/import`（`invalidates: ['knowledge']`）。

## 4. 摄取链路（agent-native）

```
用户丢链接（聊天）→ agent 走 content-insight 技能（已随 base 分发）
  → S1/S3 产出知识卡片 → agent 调 knowledge_ingest 工具入库 → UI 图谱即刻可见
```

两个工具（注册模式对齐 #19 `indicator_author`：`ctx.inject(['tools'])`，宿主全局唯一）：

- `knowledge_ingest`：入参 = 卡片内容（id/时间戳由工具生成）。校验：必填字段、`source.url` 白名单（bilibili.com / b23.tv / mp.weixin.qq.com / manual）、`credibility` 枚举、`related` 必须指向已存在卡片。**去重键 = source.url**：已存在则 update（保留 id/createdAt），返回 `{ status: 'created' | 'updated', id }`；
- **作者归一（2026-09-29）**：`source.author` 是作者维度的唯一分组键（GUI 作者下拉与卡片过滤、`knowledge_search` 的 `author` 过滤、`knowledge_graph` 的 co-author 边计数、`buildGraph` 默认模式都是精确匹配；当前 GUI 的 `KnowledgeView` 传 `coAuthor: false`，该维度在图上不可见）。别名表 `AUTHOR_ALIASES`（`packages/knowledge/src/authors.ts`，`Object.freeze` 常量）在三处归一：**入库写入**（`validateKnowledgeCard`）、**两个 store 的 `save()`**（不变量兜底，写读同口径）、**文件 store 的 `load()`**（历史数据读出来即规范名）。`knowledge_ingest` 回报在命中别名时显式回显「作者已归一：旧 → 规范名」。
  - **迁移语义（改别名表前必读）**：`load()` 只归一内存缓存、不写盘；下一次写操作（ingest/delete 的全表回写）会把归一结果落盘——即一次静默数据迁移，故 `load()` 在治愈 ≥1 张卡时打一条 `console.warn` 留痕。**改别名表就是改历史数据**：改前先备份 `cards.json`，误合并会让原始写法从文件消失（同名主体的判断是内容判断，已固化为代码常量）。规范名自身可带括号，匹配为精确字符串匹配（不做模糊剥离）；未登记的新写法不会自动合并，只会安静地多出一行。
- `knowledge_search`：`{ query?, tags?, cluster?, author?, sourceType?, credibility?, limit?=20, detail?='summary' }`，大小写不敏感子串匹配（title/summary/coreClaims/tags）+ 过滤；有关键词时按字段命中相关度排序（tags > title > coreClaims > summary/author，同分按 updatedAt 倒序），无关键词按 updatedAt 倒序；`detail="full"` 附核心论点/事实核查/经验/边界全文（上限 20 张）（2026-09-02 演进，见 Agent Note `.agents/notes/archived/process/2026-09-02-journal-agents-knowledge-recall.md`）；
- `knowledge_get`（2026-09-02 新增）：按 id 读单卡全文，id 来自 search 结果或分析引用标注；
- `knowledge_delete`（2026-09-02 新增）：证伪下架——删除卡片并自动清理其他卡片指向它的 `related` 引用，输出回显被删卡片论点留痕；配套 knowledge-curation skill 的 Retraction SOP；
- **两级检索**（2026-09-02 同日定稿）：`knowledge_graph` 作第一级返回主体（聚类键 = 卡片首个标签）全量分布，`knowledge_search { cluster }` 作第二级按主体钻取，`knowledge_get` 读全文——先主体后知识点，避免百卡级全库扫描。

### 新 Skill：`packages/base/assets/skills/knowledge-curation/SKILL.md`（插件内置 SSOT）

1. **目标与范围**：何时入库（用户说"沉淀/入库/收藏/记到知识库"，或完成一次 content-insight 分析后主动建议）；何时不动手（用户只要口头总结）。
2. **前置依赖**：content-insight 已产出底稿与核查结论；无核查不入库（credibility 无依据）。
3. **SOP**：提炼卡片字段 → tags 用受控词汇（在 skill 中维护初始词表：宏观/货币/行业/个股/加密/风控/估值/情绪…，允许扩充但需向用户说明）→ `knowledge_search` 查重 → `knowledge_ingest` → 回报 id 与建议建立的 related 连接。
4. **输出契约**：入库回报 = 卡片标题 + id + tags + 与哪些既有卡片建立了关联。
5. **风控与红线**：继承 content-insight 第四节立场红线（转述≠背书、数字溯源、不做动机审判）；卡片明示「不构成投资建议」；不自动批量抓取任何订阅源。

## 5. 图谱可视化选型（调研结论）

**推荐：`force-graph`（vasturiano，当前 1.51.x）**——canvas 渲染 + 内置 d3 力导，hover/click/节点拖拽/缩放平移全家桶开箱即用，零 React peer 负担；与本仓「vanilla 库 + React useRef 外壳」的既有先例（lightweight-charts → `TvChart.tsx`）完全一致。规模域：数百~数千节点（本项目多年积累量级）绰绰有余。

| 备选 | 结论 |
|---|---|
| sigma.js v3 + graphology | WebGL，1 万+ 节点才需要；集成成本更高，落选（预留为 v2 升级路径，`buildGraph` 输出与渲染库解耦，切换不伤数据层） |
| cytoscape.js | 偏生物信息/DAG，体积大，落选 |
| d3-force 裸用 | 交互全要自研，落选 |

依赖进 `packages/client-ui-trading`（唯一消费方）；`buildGraph` 的输出形状刻意对齐 force-graph 的 `GraphData`（`{ nodes, links }`），但不强绑其类型。

## 6. KnowledgeView 交互规格

- `MiddleStage.tsx`：`MIDDLE_VIEWS` 追加 `{ id: 'knowledge', titleKey: 'stage.knowledge' }`（'知识库'），`MiddleViewId` 扩为三值；
- 新 bridge 只读端点：`GET /dshtrading/api/knowledge/cards`（node half 读 file store 全量返回；写入一律走工具，UI 不提供编辑）；client 侧 `fetchKnowledgeCards()` 进 `api.ts`；
- 组件：`KnowledgeView.tsx` + `KnowledgeGraph.tsx`（force-graph 包装）+ 详情抽屉；
- 交互验收表：

| 能力 | 规格 |
|---|---|
| hover | 高亮该节点及其邻域，其余淡化 |
| click | 右侧抽屉渲染卡片全文（markdown：核心论点/核查三桶/经验/边界 + 来源链接） |
| 拖拽 / 缩放平移 | 库默认行为，不吞容器滚轮 |
| 过滤 | 按 tag、作者、可信度、来源类型（过滤后重算布局或保留坐标均可） |
| 搜索 | 输入关键词定位并居中节点 |
| 视觉 | 节点颜色 = 主题簇（tags[0]），大小 = 连接度；红涨绿跌 token 不适用于本视图，配色走中性色板 |
| 空态 | 引导文案："把 B 站视频或公众号文章链接发给助手，说「沉淀到知识库」即可入库" |

- 持久化：`dshtrading.knowledge.view.v1`（过滤器状态），对齐既有 store 模式。
- 失效筛选自愈：标签 / 作者下拉的候选来自当前卡片集，持久化的筛选值一旦不在候选内（例：某作者的卡片被全部移出知识库），视图按候选集就地清空该值——否则下拉会回落显示「全部」而过滤条件仍在执行，视图停在 0 张卡片却看不出原因（2026-10-11 实证）。可信度与平台走固定词表（`CREDIBILITY_OPTIONS` / `SOURCE_TYPE_OPTIONS`），渲染与校验同源。

## 7. 隐私与边界

- 卡片只落 `~/.dsh-trading/knowledge/` 本地文件；不上传、不同步——跨用户共享走 §3 的 bundle 文件，由用户自己决定把文件交给谁；
- 导出是显式用户动作：导出内容含作者名与原文链接（它们是去重键与查证锚点），`meta.notice` 随文件写明「第三方观点的结构化转述，不构成投资建议」；
- 导入的是别人给的数据，一律过同一套解析与结构校验：不合规条目进 `invalid` 而不改写其它卡片，引用关系只保留校验通过的；
- v1 不做：UI 编辑卡片、自动抓取订阅源、向量检索、跨设备同步；
- 卡片内容是"别人观点的结构化转述"，图谱上不展示任何交易信号；与策略板块严格解耦（未来如做"观点→标的"联动，另立设计）。

## 8. 验收清单

- [ ] `pnpm -r build` / `pnpm -r test` 全绿；validate 与 buildGraph 有确定性单测（含孤立节点、多 tag 去重边、related 悬空拒绝）
- [ ] `knowledge_ingest`：合法入库 / 重复 URL 走 update 且 id 不变 / related 悬空被拒——三个用例齐
- [ ] `knowledge-curation` skill 仅在 `@dshtrading/base` 插件包内维护并经 `role-skills` 分发（不在 `.agents/skills/` 泄漏，也不在 market kit 重复存放）
- [ ] 中栏三 Tab「行情 | 策略 | 知识库」齐全；真实入库 ≥3 张卡片（含一条 related 链与共享 tag）后图谱 hover/click/过滤/搜索全部可用
- [ ] headless 场景（无 webServer）行为对齐 #19 先例（工具注册不受影响，bridge 静默挂起）
- [ ] Agent Note（feature）随 PR；Conventional Commits；**不得在 CHANGES_REQUESTED 状态下自行合并**
- 导入导出（2026-10-27 交付）：bundle 纯函数与 `knowledge_export` / `knowledge_import` 工具由 `packages/knowledge` 87 例测试覆盖（往返、版本不符、缺字段点名、两项超限、skip/overwrite、id 重映射、关联丢弃、非法条目不中断）；桥 `POST /knowledge/import` 由 10 例覆盖（含 store 缺席口径与无 saveMany 降级），写路由失效声明由结构用例守住；视图导出吃当前筛选结果、导入走预览→确认→重拉，zh/en 文案齐平且过 i18n 审计。

## 9. 参考

- `packages/base/assets/skills/content-insight/`（管线与卡片模板 SSOT）、`references/analysis-framework.md`（五维框架与立场红线）
- `packages/indicators/src/{custom-fs,tool}.ts` 与 `client-ui-trading/src/index.ts` 的工具注册段（#22 定稿形态）——本设计的实现母版
- `docs/guides/skills-guide.md`（SSOT 与 sync 机制）
