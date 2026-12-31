---
name: content-insight
description: 提取并总结 B 站视频或微信公众号文章；支持本地 ASR 转写、三档事实核查、五维深度报告与知识卡片生成，知识库入库按请求交由 knowledge-curation 规范执行。其他网站使用当前可用的网页读取工具。
---

# 内容深度分析与提取（B站视频 / 微信文章）

本技能封装经过实战验证的内容提取管线：**素材获取层按来源分流，分析核查层全源共享**。

## 流程总览

```
用户输入 → 路由判断素材类型
  ├─ B站视频链接/BV号 ──→ 视频管线 V1-V3
  │    V1 scripts/bili_fetch.py（元数据 + 官方字幕尝试 + 音频下载 + 分段）
  │    V2 scripts/whisper_asr.py（无官方字幕时本地 mlx-whisper 转写，断点续传）
  │    V3 scripts/bili_transcript.py → 字幕文稿 → download/
  ├─ 微信文章链接 ─────→ 文章管线 A1
  │    A1 scripts/wechat_fetch.py（正文提取 → article_text.txt）
  └─ 共享分析层
       S1 事实核查（web-search，三档标注）
       S2 五维深度报告（读 references/analysis-framework.md，按当前可用文档工具生成）
       S3 知识卡片（Markdown）
       S4 知识库入库（仅用户明确要求时，字段/词表/查重/下架遵循 knowledge-curation）
```

## 路由规则

| 用户输入特征 | 走法 |
|---|---|
| `bilibili.com` / `b23.tv` / BV 号 | 视频管线 V1-V3 |
| `mp.weixin.qq.com/s/...` | 文章管线 A1 |
| 同一请求含多源 | 分别取材，共享分析层做对比框架 |
| 其他网站链接 | 超出本技能范围，使用当前可用的网页读取工具 |

## 视频管线（B站）

### V1: 一键获取素材

```bash
python <skill目录>/scripts/bili_fetch.py "<视频链接或BV号>" <工作目录>
```

- 工作目录建议 `<任务根>/bili_<BV号后4位>/`，脚本自动创建。
- 读末行 `RESULT: {...}`：`SUBTITLES_FOUND`（已有 `subtitles.json`，直跳 V3）/ `AUDIO_CHUNKED`（走 V2）/ `FAILED`（如实告知用户）。
- 已内置 cookie 预热防 412、WBI 签名、短链解析、多 P 选择（`--page N`）与 durl 回退。

### V2: 本地 ASR 转写（仅当无官方字幕）

Apple Silicon 一次性准备（`.venv` 建在工作目录，不污染系统 Python）：

```bash
uv venv <工作目录>/.venv --python 3.12
uv pip install --python <工作目录>/.venv/bin/python mlx-whisper
```

执行转写：

```bash
<工作目录>/.venv/bin/python <skill目录>/scripts/whisper_asr.py <工作目录>
```

- 首次运行会下载 `mlx-community/whisper-large-v3-turbo`（约 1.6GB）；HF 直连失败时设 `HF_ENDPOINT=https://hf-mirror.com` 重跑。
- 整段原子转写，工作目录已存在 `transcript_full.json` 自动跳过（断点续传）；输出 `transcript_full.json` + `transcript_full.txt`。
- 同音字与片尾 BGM 幻觉段需人工对照上下文修正。
- **非 Apple Silicon（Windows / Linux / Intel Mac）**：MLX 仅支持 Apple Silicon；需自备本地 ASR（如 faster-whisper）落成同格式 `transcript_full.json`（`[{index, start:"HH:MM:SS", text}]`）与 `transcript_full.txt`，V3 可直接消费。

### V3: 字幕文稿交付

```bash
python <skill目录>/scripts/bili_transcript.py <工作目录> \
  --output "<任务根>/download/视频字幕文稿_<主题关键词>.txt"
```

## 文章管线（微信公众号）

### A1: 正文提取

```bash
python <skill目录>/scripts/wechat_fetch.py "<文章链接>" <工作目录>
```

- 工作目录建议 `<任务根>/wx_<短标识>/`。
- 读末行 `RESULT: {...}`：`ARTICLE_FETCHED`（含 title/account/publish_time/chars）或 `FAILED`（含 error 与建议）。
- 内置完整桌面浏览器头、cookie 预热与冷却重试；产物为 `article_text.txt`、`article.json`、`article.html`。
- 图片型文章（正文极短、图片多）须提示用户纯文本覆盖局限，必要时下载关键图用视觉能力解读。

## 共享分析层

### S1: 事实核查

通读底稿后提取关键声称（数字、时间事件、人物头衔、直接引用、独家性声称），逐条 web-search（中英文各搜），三档标注：证实 / 有出入 / 无法核实。细则见 `references/analysis-framework.md` 第二节。

### S2: 深度分析报告（仅用户要求时）

先读 `references/analysis-framework.md`（五维框架 + 报告模板）：
- 默认 Word/PPT/Excel/PDF 时，若当前会话挂载了官方 `office` 技能与 `load_workspace_dependencies`，按其规范使用随包 Python 与 LibreOffice Kit 生成并校验；若不可用（未提供 primary-runtime 载荷），如实说明限制，不自造工具名、不盲搜系统 Office。
- 篇幅基准：5-10 分钟视频或 3000 字内文章对应 2000-3000 字正文，核查表覆盖至少 5-8 条关键声称。

### S3: 知识卡片（Markdown）

按 `references/analysis-framework.md` 第三节模板产出 `知识卡片_<主题>.md`。轻量总结时仅交付文稿/可选全文底稿 + 知识卡片。

### S4: 知识库入库（仅明确入库请求）

普通总结或生成 Markdown 卡片不触发入库，也不等于拥有写入授权。仅当用户明确要求写入知识库时执行：
- 卡片字段契约、受控词表、作者归一化、查重关联、读回自检与批量对账统一遵循 `knowledge-curation` 技能。
- 只调用 `knowledge_ingest` 工具写入；工具不可用时停止入库并保留待导入 Markdown 卡片，严禁直写 `$DSH_HOME/knowledge/cards.json`（store 存在内存缓存，直写会被覆盖）或擅自重启宿主实例。

## 故障排查

| 症状 | 处置 |
|---|---|
| B 站 view API -404 | BV 号错误或视频已删除，与用户确认 |
| B 站 playurl -404/-352 | 需登录/VIP 或风控，告知未登录环境无法处理 |
| 音频下载 403 | 流地址过期，重跑 `scripts/bili_fetch.py` |
| whisper 模型下载超时 | 设 `HF_ENDPOINT=https://hf-mirror.com` 重跑 |
| mlx-whisper 不可用 | 非 Apple Silicon 平台按 V2 末尾说明自备本地 ASR |
| 微信「环境异常」三次重试仍拦截 | 风控冷却未结束，等待后重试或请用户粘贴正文 |
| `ffmpeg` 不存在 | Linux `apt install -y ffmpeg` / macOS `brew install ffmpeg` 后重跑 |

## 边界与红线

- 不处理 B 站充电专属/VIP 正片/直播流与微信付费文章。
- 遵守 `references/analysis-framework.md` 第四节立场红线：区分转述与背书、数字必须溯源、不做动机审判、不构成投资建议。
