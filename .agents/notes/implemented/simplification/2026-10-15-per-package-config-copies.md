# Agent Note: 逐包构建与类型配置收敛到共享 base

Status: implemented

## Problem

四组配置面各自把同一份事实抄了 N 遍，且每一份都被门禁单独记账：

- **`packages/*/tsconfig.json`：61 份里 46 份去空白后完全相同**，内容为
  `{"extends":"../../tsconfig.base.json","compilerOptions":{"rootDir":"src","outDir":"lib"},"include":["src"]}`。
  它们不是装饰：`scripts/typecheck-gate.mjs` 以 `^tsconfig[^/]*\.json$` 枚举每个包目录下的配置文件并逐份
  `tsc --noEmit -p`，`scripts/typecheck-baseline.json` 为每份记一条独立键。
  改一次 `rootDir` / `outDir` / `include` 策略要改 46 个文件。
- **`packages/*/tsconfig.host.json`：8 份去空白后是同一份 12 行**，相对同包 `tsconfig.json` 的唯一增量
  `composite: false` 在 `tsconfig.base.json` 自述删除 composite/incremental 之后已无对象可覆盖
  （composite 默认即 false）。全仓对它的引用只有 typecheck 基线的 8 条键。
- **`packages/*/tsdown.config.ts`：61 份里 20 个 connector 落在两个去空白等价组（16 + 4）**，
  两组逐字差异只有一行注释。
- **`packages/*/tsdown.client.config.mjs`：11 份合计 1283 行**，摘掉各自的 `const ID` 行后 4 份与 2 份分别
  逐字节相同。banner/footer/intro 三段是 DSH 内部 preset 的手抄镜像，内部 preset 每变一次
  （externals 白名单、purityGate 正则、CJS 包装形状）都要人工同步 11 处，漏改的失败模式是整条
  client loader entry 在浏览器里炸。

## Decision

按「只合并等价组、不动真有分叉的那几份」收敛，策略变更点从 46 + 8 + 20 + 11 处收成 4 处。

1. 根 `tsconfig.package.json` 承载包内编译口径，46 份 `packages/*/tsconfig.json` 退化为
   `{"extends":"../../tsconfig.package.json"}`。**文件保留是硬约束**：typecheck 门禁按文件名发现，
   删文件等于让这些包退出类型检查。
2. 8 份 `tsconfig.host.json` 已删除，`typecheck-baseline.json` 同批移掉对应 8 条键；host 半的类型面
   由同包 `tsconfig.json` 承担（逐对 `tsc --listFiles` 证明 host 程序文件集 ⊆ sibling）。
3. 根 `tsdown.package.config.ts` 是 20 个 connector 的共享构建口径，各包 `tsdown.config.ts` 只剩一行
   `export { default } from '../../tsdown.package.config.ts'`。
4. 根 `tsdown.client.preset.mjs` 是 client-bundle 镜像的唯一副本；6 个包各留一行 ID 覆盖，
   经 `tsdown.client.package.buffer.mjs`（client-ui-knowledge/settings/strategies/updater）与
   `tsdown.client.package.string.mjs`（client-ui-indicators/indicator-supertrend）两个 base 分派。

### 共享面必须用 `${configDir}` 锚定包目录

`extends` 的相对路径按「声明它的文件」解析，不是在引用方解析。因此根 `tsconfig.package.json` 里
`rootDir`/`outDir`/`include` 写成 `"src"` / `"lib"` 会落到仓库根（实测 TS18003），必须写成
`${configDir}/src`、`${configDir}/lib`、`["${configDir}/src"]`（TS 5.5+，本仓钉 5.9.3）。
代价是这 46 份的 `tsc --showConfig` 不再打印 `files` 报告键（include 由相对变绝对所致），
程序本身不变——已用 `tsc --listFiles` 对拍确认。

## Scope of the merge

**未合并**（各有真实分叉或属刻意重复）：

- `connector-hithink` / `connector-jin10` / `connector-polymarket` 的 `tsdown.config.ts`——entry 集不同。
- 六个市场 bundle（crypto/us/cn/hk/futures/global）与 `all`/`gui` 那组 `tsdown.config.ts`——
  多市场对称是刻意的 provider/平台中立重复。
- `kit-cn`/`kit-crypto`/`kit-hk`/`kit-us`/`connector-stooq` 那组、`kit-futures`/`kit-global` 那组、
  `client-ui-knowledge`/`client-ui-strategies` 那组——同属等价组，本变更未纳入。
- `tsdown.client.config.mjs` 的 `client-ui-trading`（白名单更窄）与
  `client-ui-masters-quotes`/`dsh-i18n`（结构不同）——externals 白名单是安全边界
  （purityGate 对不在白名单的 `@deepseek-ai/*` 直接 throw），差异组不得并入。

## Verification facts worth keeping

- **`lib/client.js` 的原始字节在同配置重复构建之间不稳定**：同一份配置连跑 4 次得到 4 个不同 sha256，
  差异只在 CSS class map 的键序与尾逗号位置。因此 client 半的产物比对不能按原始字节判等，
  判据是「排序归一化后的摘要 + CSS class 对集合」。
- `typecheck-baseline.json` 是棘轮：删配置必须同批删键，否则 `+`/`-` 两类报错会让改动被误读成
  「破坏了门禁」。

## Alternatives considered

- **维持逐包一份**：否决。等价性已用去空白哈希证明，这些文件此刻表达的分叉是零；留着只是让
  「改一次构建口径」变成 46 处编辑。
- **把配置压成一份、连文件一起删**：否决。`typecheck-gate.mjs` 按文件名枚举，删掉配置即这些包退出
  类型检查——那是减少覆盖，不是移除维护义务。
- **共享 `tsconfig.package.json` 里直接写 `"src"` / `"lib"`**：否决，实测 TS18003，包含路径落到仓库根。
  用 `${configDir}` 是让 3 行形态成立的必要条件。
- **把六个市场 bundle 的 `tsdown.config.ts` 一并并入**：否决。多市场对称是刻意的
  provider/平台中立重复，本变更只碰等价组。
- **把 `tsdown.client.config.mjs` 的 4 份与 2 份并成一个 base**：可做但未做。两组唯一差异是 CSS 文本
  包不包 Buffer，lightningcss 的 `code` 两者都收，产物证明等价；保留两个 base 是为了让这次合并是
  纯搬运、不夹带行为变更，日后要收成一个 base 只需删 `cssCodeFrom` 参数。
- **给 typecheck 门禁改成「按策略生成配置」而不是按文件枚举**：暂不提议。那会把配置面从文件树搬进
  门禁脚本，复杂度只是换了个家。

## Consequences

- 省文本：`tsconfig.json` 约 326 行、`tsconfig.host.json` 96 行、`tsdown.config.ts` 约 280 行、
  `tsdown.client.config.mjs` 约 774 行。
- 门禁侧少 8 次 `tsc` 进程与 8 条基线键。
- 新增 5 个根级配置文件（`tsconfig.package.json`、`tsdown.package.config.ts`、
  `tsdown.client.preset.mjs`、`tsdown.client.package.buffer.mjs`、`tsdown.client.package.string.mjs`）。
  这些名字都不匹配 tsdown 的 `tsdown.config.*` 发现模式和 typecheck 的 `packages/*` 枚举，
  不会被自动加载或重复记账。
- 无模型可见面变化：这些文件不进工具 schema、不进提示词。

### 2026-10-21 补充：neverBundle 收进共享 base，逐包配置只剩真差异

`unbundle: true` 只会把包 package.json **声明过**的依赖当作 external；未声明的 scope 会被 rolldown 的
preserveModules 复制进 `lib/node_modules`，并把导入改写成 `./node_modules/.pnpm/…` 相对路径。那条路径
嵌着构建机 pnpm 虚拟 store 的目录名（版本 + peer 哈希），profile 副本换代漏同步即 `ERR_MODULE_NOT_FOUND`；
即便解析成功，加载的也是宿主之外的第二份 `@deepseek-ai/*`（cordis Service 身份割裂）。

根 `tsdown.package.config.ts` 因此从「20 个 connector 的等价组」升为**全部 unbundle 包的构建口径**：
`packageConfig(overrides?)` 给出 `outDir/format/platform/target/dts/clean/unbundle/fixedExtension` 默认值
加 `deps: { neverBundle: [/^@deepseek-ai\//, /^@dshtrading\//] }`，并包的额外外置项按**追加**合并
（不是替换——scope 规则不因某个包多声明一项而失效）。62 份 `packages/*/tsdown.config.ts` 现状：

- 20 个 connector 仍是一行 `export { default } from '../../tsdown.package.config.ts'`；
- 42 份原内联配置变成 `export default packageConfig({ entry, … })`，只留 entry 与真差异：
  4 份 `platform: 'neutral'`、11 份 `clean: false`（node 半与浏览器半共用 `lib/`）、1 份追加
  `deps.neverBundle`（test-support 的 `vitest`），其余 26 份只剩 entry；
- `external` 已从配置面消失：tsdown 0.22 里它废弃且与 `neverBundle` 同时出现即构建失败
  （`TypeError: external is deprecated. Cannot be used with deps.neverBundle`）。api 的 cordis 外置
  由 scope 规则覆盖，test-support 只追加 `vitest`。

声明面同批补齐：`packages/indicators` 加 `@deepseek-ai/cordis` peer（值导入 `Service`）、
`packages/router` 加 `@deepseek-ai/cosmokit` peer（类型导入 `Volatile`），`pnpm peers check` 无问题。

验收事实（本机现场复跑）：`pnpm build` 退出 0；`packages/*/lib/node_modules` 0 个；产物里导入级
`…/node_modules/.pnpm/…` 相对路径 0 条（`lib/client.js` 的 `//#region ../../node_modules/.pnpm/…` 是
rolldown 的 provenance 注释、不是导入）；`typecheck-gate` 371 错误 vs 基线 387。

### 同批：11 份 `clean: false` 归零，产物孤儿从机制上消除

node 半与浏览器半共用 `lib/`（浏览器半 `outDir: 'lib'`、`entryFileNames: 'client.js'`），所以那 11 份
node 半配置此前写 `clean: false`，代价是**被删除/迁走的源模块，产物会一直留在 `lib/` 里**。实证：
`client-ui-trading/lib/{bridge,sse,ttl-cache}.js` 在 2026-10-01 的 bot API 拆分（`05b02791`）后仍是旧产物，
且还在 import 已迁走的 `@dshtrading/kit-*`。

现在 11 份全部回到共享 base 的 `clean: true`，顺序由包 `build` 脚本固定：
`tsdown && tsdown --config tsdown.client.config.mjs`——node 半先清空 `lib/`，浏览器半（自身
`clean: false`）随后重新写出 `lib/client.js`。代价是**不能单独跑 node 半**（会让 `./client` 导出指向
不存在的文件直到下一次完整 build），这条已写进根 `tsdown.package.config.ts` 的注释。

判据不要用「不是 entry 的产物」：`unbundle` 的 preserveModules 是「一个源模块一个文件」，
`client-ui-updater/lib/{updater-service,semver,github,environment}.js` 与
`client-ui-special-indicators/lib/{cache-file,finance-client}.js` 都是**正常产物**（src 下有同名源）。
正确判据是「lib 里的模块在 src 下有没有同名源」：改动后全仓 252 个产物模块、**0 孤儿**；
同一判据在改动前能抓到 `client-ui-trading/lib/bridge.js`（`src/bridge.ts` 已随拆分删除）。

验证：`pnpm build` 退出 0；探测文件 `lib/STALE-PROBE.js` 在 dsh-i18n 与 client-ui-trading 重建后被清掉，
且两包的 `lib/{index,client}.js`、`lib/client/locales.js` 都在；`pnpm ui:check` 14 项全绿不受影响
（它跑 profile 副本，不读仓库 `lib/`）。

### 2026-12-07 补充：`scripts/cached-build.mjs` 拓扑内容哈希缓存与持久 worker 池

根 `package.json` 的 `build` 脚本指向 `node scripts/cached-build.mjs`（各包 `package.json` 的 `build` 脚本、`pnpm -r build` 与 `pnpm sync:skills` 保持不变）：

- **缓存前置 `sync:skills`**：对 `scripts/sync-skills.mjs`、`.agents/skills/` 与目标 `assets/skills/` 做 SHA-256 校验，未变更时跳过子进程；变更时仍直调 `scripts/sync-skills.mjs` 维持原 `MIN_SKILL_BYTES` 与路径指针拒收语义。
- **动态拓扑关键路径调度 + 持久 tsdown worker 池**：按 workspace 依赖 DAG 的关键路径高度优先调度阻塞下游最多的包，由 `child_process.fork` 持久 worker 池（每 worker 只加载一次 `tsdown`，动态限并发，退出前可靠回收）在各包目录下执行 `tsdown.config.ts`；11 个双半包在同一次任务内严格串行执行 `tsdown.config.ts` → `tsdown.client.config.mjs`。暖命中全部 62 包时派生 0 个 worker。
- **纯 SHA-256 内容哈希与产物校验**：输入哈希覆盖工具版本、`NODE_ENV`、根共享配置、`pnpm-lock.yaml`、包自身 `package.json` / `tsconfig*.json` / `tsdown*` / `cordis.patch.yml` / `src/**` / `assets/**`，以及上游 workspace 依赖的输入哈希与 `lib/**` 产物哈希（含 `.d.ts` 与 `.js`）；命中时同步校验磁盘上本包 `lib/**` 的 `outputHash`，删除或篡改 `lib/` 自动重建，失败包永不入缓存。回归单测见 `scripts/cached-build.test.mjs`。实测冷构建 8.83s（基线 19.72s），暖构建直调 0.09-0.10s（~200x）/ 经 `pnpm build` 0.58s。
