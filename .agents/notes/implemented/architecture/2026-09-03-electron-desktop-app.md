# Agent Note: Electron 桌面版与内置自洽 dsh 运行时

Status: implemented

## Problem

dsh-trading 以插件包形态分发，且不发布 npm：用户要先装 Node 22+、npm 全局的 `@deepseek-ai/dsh` 宿主、初始化 `~/.dsh`、再以 file: 链接装齐 base 与各市场 bundle。这是开发者工具链，不能要求交易用户自行搭建。目标是做出一个人人可安装、双击即用、完全不用关心环境的桌面版。

## Decision

仓库新增顶层 `desktop/` 目录（不在 pnpm workspace glob 内），承载一个用 electron-builder 构建的 Electron 应用，目标平台为 macOS（dmg/zip，arm64+x64）与 Windows（nsis/zip，x64）；macOS 产物默认按钥匙串里自动发现的 Apple Development 身份签名并启用 hardened runtime，Windows 仍为未签名（见 [桌面壳 macOS 代码签名与 TCC 身份](../process/2026-10-16-desktop-mac-code-signing.md)）。机制骨架从 dsh-web 仓库的同名工程迁移而来（先落地、后改造），按本仓载荷改造。

**运行时一律内置，绝不假设。** 安装包携带：每个目标平台的官方 Node.js 发行版（构建时按 SHASUMS256.txt 校验 sha256，`resources/runtime/node-<os>-<cpu>/`）、锁定版本的 `@deepseek-ai/dsh` 宿主及其依赖闭包（`runtime/host/`，`autoInstallPeers: true` 以对齐 npm 全局安装的闭包语义），以及预装好的 trading-web profile——bundle 为 `dsh-base` + `dsh-web-app` + `@dsh-trading/base` + `crypto/us/cn/hk`。启动时 Electron 主进程以子进程方式拉起 `<内置 node> <内置宿主>/lib/bin.js --profile trading-web --no-open --host 127.0.0.1 --port <空闲端口>`，然后加载宿主在 stdout 打印的带 token URL（认证门每次进程启动签发一次性 token，在应用窗口内换取签名会话 cookie）。"就绪"的判据是**那一行本身**而不是端口应答：端口先答 401，宿主加载插件并跑启动审计之后才打印该行（见 [桌面壳等 token URL 行](../bug-fix/2026-10-15-desktop-shell-waits-for-token-url.md)）。

**不发布 npm 的载荷用本地打包 tgz 解决。** `build-runtime.mjs` 先 `pnpm -r build` 全仓，再对每个 workspace 包 `pnpm pack` 进 `runtime/profile-trading/vendor/`，生成 profile 清单：直接依赖与 overrides 全部指向 `file:./vendor/<pkg>.tgz`。生成的清单与 lockfile 不入库，可重现性由本仓库版本承担；拉取更新后重跑构建即可把连接器/策略更新带进安装包。

**播种的 seed 与清单同契，且不带构建机的 pnpm 状态。** 暂存的 profile seed 就是清单引用的那份树，所以 stage 清单含 `vendor`（`runtime.cjs` 的 `PROFILE_SEED_FILES`），`build-runtime.mjs` 在暂存后剔除构建机写下的 pnpm 状态（`node_modules/.modules.yaml`、`.pnpm-workspace-state-v1.json`、`.package-map.json`、`.pnpm`，见 `PROFILE_SEED_BUILD_HOST_STATE`）并核对 seed 引用的每个 tgz 都在，缺件即构建失败。理由：那四个文件记着构建机的绝对 store / 虚拟 store / 项目路径，播到用户 home 后插件安装报 `ERR_PNPM_UNEXPECTED_STORE` 或 `ERR_PNPM_UNEXPECTED_VIRTUAL_STORE`（只删 `storeDir`/`virtualStoreDir` 两个键不算修——残留的 undefined 仍触发同一错误）；漏带 `vendor/` 则报 `ENOENT vendor/*.tgz`（issue #105，两处都在用户机上实测复现）。剔除后首次 install 由 pnpm 在本机重新生成这些状态文件。

**一次安装覆盖多平台载荷。** 两棵运行时树都用 pnpm `nodeLinker: hoisted` 加 `supportedArchitectures`（darwin/win32 × x64/arm64）安装，使 sharp、lightningcss 等按平台解析的可选依赖覆盖全部目标，落进同一棵无符号链接的真实文件树——无符号链接是硬性要求，构建脚本会断言暂存树内不存在任何符号链接（`.bin` 命令垫片在暂存时递归剔除）。

**`~/.dsh-trading` 是内置缺省，标记制归属。** 应用缺省管理 trading home（`$DSH_HOME` 显式设置时优先，否则 `~/.dsh-trading`；宿主 dsh CLI 自身的缺省仍是 `~/.dsh`，两者语义不同是刻意的——2026-09-08 分离，见 [独立 home note](../process/2026-09-08-separate-dsh-home.md)）。trading-web profile 仅在缺失时播种；本应用播种的 profile 带 `.dsh-desktop-seed.json` 标记，内置运行时戳变化时重新播种并保留用户的 `cordis.patch.yml` 层；无标记的 profile 视为用户自管，永不触碰——CLI 经 `file:` 链接维护的那份 profile 正是无标记的自管 profile，桌面壳只加载它、不重播种（本机 2026-10-10 实测：`dsh home: /Users/zcl/.dsh-trading`、无 profile action 行）。宿主自身的启动期修复（`$DSH_HOME/profiles/node_modules` 回退链接）让 profile 内插件代码复用宿主的 `@deepseek-ai/*` 模块实例，不存在 cohort 重复。

**总是自启宿主（原“移交而非双宿主”已于 2026-09-03 `039f801c` 废止）。** 桌面版不再探测 `http://127.0.0.1:3080/`，也不再向系统浏览器移交：早期端口探测无法区分应答者所属 profile，会把本机普通 `dsh web`（或其它 HTTP 服务）误判为交易 GUI 并打开无 token 页面（2026-12-29 亦在 `mygo` 壳中清除该回潮）。桌面版始终在空闲回环端口自起内置 `trading-web` 宿主，退出时停止该子进程（POSIX 进程组 SIGTERM，5 秒 SIGKILL 兜底；Windows `taskkill /T`）；这条 teardown 走不到壳被 SIGTERM/SIGKILL 直接杀掉的情形，宿主自己还有一层父进程存活守卫，见 [宿主退出归因与孤儿守卫 note](../bug-fix/2026-10-15-desktop-host-exit-attribution-and-orphan-guard.md)。

**交易安全语义原样交付。** 桌面版不改任何下单路径：dry-run 默认、`liveTrading` 显式开关、base 审批闸门全部由 bundle 自带配置保证，桌面壳无任何绕行。

壳层的后继实现与迁移记录见 [桌面壳从 Electron 迁到 mygo](2026-11-06-desktop-shell-mygo-migration.md)（2026-11-06）。

## Alternatives considered

- **在 Electron 主进程内直接运行 dsh 宿主**（复用 Electron 内嵌 Node）：包体更小，但 dsh 的进程派生、插件加载与文件系统假设将运行在 Electron 补丁版 Node 上，故障难排；内置官方 Node 让宿主与插件测试所基于的 npm 安装拓扑字节级一致。
- **用 `ELECTRON_RUN_AS_NODE=1` 派生 Electron 二进制当纯 Node**：Node 版本被 Electron 发行版钉死，不满足宿主 `^22.19 || >=24` 引擎区间，且依旧跑在补丁版 Node 上。
- **首启在线安装**（应用做小，首启在线拉插件）：违背「安装即用」，离线即失败，且内置环境无 pnpm。
- **隔离 App 专属 DSH_HOME**：卸载更干净，但与 CLI 双配置割裂；共享 `~/.dsh` 加标记制归属既保持单一事实源又不破坏既有数据。
- **只装 `@dsh-trading/all` 元 bundle**：`reconcilePlugins` 只堆 profile 直接依赖的 bundle（acceptance-all 2026-08-31 实证），transitive bundle 不进层栈，必须显式列 base + 各市场。

## Consequences

- 安装包体积大（运行时载荷约 800MB 未压缩，安装包压缩后数百 MB）：Node 发行版 × 3 目标 + 宿主闭包。内部分发可接受；裁剪留作后续有实测依据的优化。
- 未签名产物触发 Gatekeeper / SmartScreen 提示；macOS 本地构建自 2026-10-16 起默认带 Apple Development 开发签名与 hardened runtime（TCC 授权因此可跨重建保留），Developer ID 证书与公证仍属后续，CI 发布产物仍不签名——见 [桌面壳 macOS 代码签名与 TCC 身份](../process/2026-10-16-desktop-mac-code-signing.md)。（2026-09-05 跟进：自动更新已落地为 @dshtrading/client-ui-updater 插件 + 发布资产增量通道，见 [2026-09-05-auto-update-plugin](../feature/2026-09-05-auto-update-plugin.md)。）
- 应用内插件安装由内置 pnpm 承担（2026-09-05 内置完整工具链落地，见 [内置 pnpm 工具链 note](../process/2026-09-05-desktop-bundled-pnpm-toolchain.md)）：它在 profile 目录里按 `file:./vendor/*.tgz` 解析插件，所以 seed 必须自洽（见上文 tgz 决策）。资产式安装不受影响。
- 载荷由 workspace 检出状态构建：仓库更新后需重跑 `npm run build-runtime` 才会进入安装包。
- 启动路径的两条硬事实：安装位窗口加载的 URL 必须带本进程 token（裸 URL 恒 401，桌面壳不再有裸 URL 兜底，宿主不打印该行时给错误页 + 日志尾部），见 [桌面壳等 token URL 行](../bug-fix/2026-10-15-desktop-shell-waits-for-token-url.md)。
- dsh-web 仓库保留了同构骨架（其 dev 分支）作为 Web GUI 全家桶桌面版的地基；两侧的 profile 播种与打包脚本各自维护。

## Testing

- `desktop/tests/runtime.test.mjs`（node --test）覆盖路径解析（打包/未打包布局）、DSH_HOME 查找顺序、seed/reseed/leave 判定与补丁层保留、token URL 行解析、SHASUMS 解析。
- `desktop/tests/profile-seed.test.mjs`（node --test，真跑 pnpm，无 mock）：seed 清单含 `vendor`、剔除项就是那四个构建机状态；播种后的 profile 里没有任何文件提到构建机绝对路径（全量扫内容）；构建时的自洽断言对漏件与残留状态都失败；staged seed 剔除后 `pnpm install` 与 `pnpm add` 成功；带构建机绝对 store / 虚拟 store 时报对应两个 `ERR_PNPM_UNEXPECTED*`（只删 `storeDir`/`virtualStoreDir` 键仍报）；漏带 `vendor` 时报 `ENOENT`。
- 实机验证（2026-09-03，隔离 `DSH_HOME`）：dev 模式启动播种 → 宿主拉起 → token URL 加载 → trading GUI 完整渲染（行情/策略/知识库/自选/K线指标，截图多模态验证）；宿主 stdout token 行、移交检查、错误页与日志文件按当前实现工作。

> **【重大决策推翻声明（2026-10-07）】**
> 本文后续章节记录的「桌面壳附着模式（Attach Mode）」已被全面推翻并物理移除。
> - **关联任务卡**：`6e0eac84-1d2d-43fc-ac15-4b7813423f87`（移除桌面壳附着模式；父卡 `1718e406-bd8c-4aa0-96e3-7e74cea2f2a0`）。
> - **替代方案**：机器人观测与控制面全面收拢至交易终端内，由 `@dshtrading/client-ui-bot-gui` 插件承载（交易终端中台「机器人」Tab），桌面壳回归单一本地终端形态。
> - **推翻背景与裁决**：2026-10-07 发生实测事故，桌面壳双入口模式（本地 vs 附着）因环境配置误切，导致 Electron 窗口整窗被替换为附着配对页，原交易终端完全不可用，严重破坏交易操作连续性与安全预期。Owner 裁决彻底否决桌面壳整窗附着形态。
> - **现状事实（2026-11-06 更新）**：`desktop/src/main.cjs` 的附着启动分支仍为删除态，桌面壳保持单一自启本地 host 形态；`desktop/src/attach-mode.cjs`、`desktop/src/device-credential.cjs`、`desktop/scripts/attach-drill.mjs`、`desktop/scripts/attach-electron-drill.mjs`、`desktop/tests/attach-mode.test.mjs` 五个模块文件已按 owner 指示重新入库（内容与删除前逐字节相同），当前无调用方、处于游离未接线状态，裁决本身未变。下文相关附着模式讨论仅保留作为历史演进过程记录。

## 附着模式决策（P4 步骤 5，2026-10-01 落地决策层，【已于 2026-10-07 推翻移除】）

卡片要求：配了 bot 的机器默认**不再起本地 host**，把现有 handoff 扩到远端 bot URL；没配 bot 时保持现状。

**关键约束来自本仓自己的一次已发布 bug**（main.cjs 头部有记录）：探测端口无法分辨"已在跑的实例服务的是哪个 profile"，**曾经撞上一个普通 web GUI 并把用户自己的 DSH Web 打开**。所以附着**不能**靠探测。

`desktop/src/attach-mode.cjs` 于是做成**显式配置驱动的纯函数**（无 IO、无副作用、不探测端口）：

| 输入 | 结果 | 理由 |
|---|---|---|
| 没配 bot | `local` | 保持现状 |
| 配了内网地址（192.168/10/172.16-31/169.254/回环/`.local` / ULA / link-local） | `attach`，URL 去尾斜杠 | 卡片就是"仅内网可达" |
| 配了公网地址 | `local` + 原因 | **fail-closed**：本系统只承诺内网可达，绝不把执行核的会话交到公网 |
| 非法 URL / 非 http(s) 协议 | `local` + 原因 | 桌面壳**必须还能启动** —— 坏配置不该把 App 挡在门外 |

**测试 5 例**（`desktop/tests/attach-mode.test.mjs`，node:test，无 mock）：四种输入各自的模式与原因，加上回环/私有网段判定的正反例（含 `172.16` 在段内而 `172.32`、`172.15` 在段外的边界）。

**尚未接线**：`main.cjs` 仍在无条件起本地 host —— **这是刻意的**：接线会改变 App 的启动行为，而本机没有可跑的 Electron 验证路径；按"单测绿不等于真路径对"的教训，接线要与**一次可运行的切换演练（含回滚点）**同批做，而不是先接上再说。

**切换演练的准备条件**（卡片硬约束"同一份 $DSH_HOME 同一时刻只允许一个 host 写者"）：演练用**临时 DSH_HOME**，并需要一个"已配置 bot"的配置来源（settings 字段或环境变量 —— 接线时定）。

### 切换演练与接线前的前置（2026-10-01 续）

`desktop/scripts/attach-drill.mjs` 是可运行的切换演练（真文件/真环境变量/临时 DSH_HOME/回滚点），6/6 步通过、退出码 0；范围只覆盖"配置 → 决策"层（**不启动 Electron**）。

**接线的前置条件（比预期深）**：远端 bot 的 `/v1` 要求 Bearer 设备令牌，所以"把窗口指到 botUrl"并不够 —— 桌面壳需要**自己的设备凭据**（走配对流程 + Keychain），否则只会打开一个未授权的页面。因此接线 = 设备凭据 + 数据源守卫（已就绪）+ 回滚路径，而不是一行 URL 替换。

### 桌面壳设备凭据（2026-10-01 续，接线的第二块）

`desktop/src/device-credential.cjs`：配对 → 落盘 → 取授权头 → 忘记，纯 CJS 无第三方依赖。

三条立场：

1. **凭据与地址绑定**：密钥只在它配对时用的那个地址上使用；换了地址（哪怕只差端口）`authorization()` 返回 undefined。**一次配置改错不该把设备密钥交给另一个 host。**
2. **落盘 0600**：写 ``<DSH_HOME>/attach-device.json` 并显式 `chmod`（`writeFileSync` 的 mode 受 umask 影响）。移动端有 Keychain，桌面端没有等价物，就退而求其次：限制权限 + 地址绑定 + 随时可撤销。
3. **401 ⇒ forget**：被 revoke 后继续拿旧密钥重试是最糟的状态（看起来在跑、每条请求都被拒）。

**测试 5 例对着真实 edge 走真 HTTP**（`desktop/tests/device-credential.test.mjs`，import 构建产物 `packages/tradectl/lib/edge.js`）：配对后端到端读到 A0（`/a0/ping`)；文件权限实测 `0600`；换地址不外发；forget 后 `/a0/ping` 变 401；坏码 ⇒ `PAIRING_CODE_UNKNOWN`、连不上 ⇒ `PAIR_UNREACHABLE`（都不抛错）。

**⑤ 剩余**：把这三块（attach-mode 决策 / device-credential 凭据 / source-guard 守卫）接进 `main.cjs` 的启动分支，并在 Electron 里跑一次（本机尚无该验证路径，接线时要如实标注）。

### 接线：main.cjs 的附着分支（2026-10-01 完成接线）

`boot()` 顶部先算 `planStartup`（纯函数），据结果分流：

- **local** ⇒ 完全走原路径（播种 profile、等 token 行、加载本地 URL）；
- **attach + 需要配对** ⇒ 明确提示"必须先配对"，**不起本地 host、也不加载一个未授权页面**；
- **attach + 有凭据** ⇒ 跳过本地 host 与 profile 播种，注册 `webRequest.onBeforeSendHeaders` 钩子（**只对 bot 同源**注入 Authorization），然后 `loadURL(botUrl)`；加载失败时给出**回滚指引**（删 ``<DSH_HOME>/attach.json` 回到本地模式）。

**凭据不进渲染层**：Authorization 由主进程在请求头里注入，渲染层任何脚本都读不到密钥。判定用 `URL.origin` **全等**比较，跨源一律不注入（含 `192.168.1.30.evil.com` 这类后缀相似的域名 —— 有测试）。

**验证状态（如实）**：决策层（`planStartup`/`resolveHostMode`/`loadBotUrl`）、凭据层（对真 edge 走真 HTTP）、注入层（`attachRequestHeaders` 纯函数）**都有测试**；`main.cjs` 的分支本身**只做了语法检查 + 全量 desktop 测试通过**，**没有在 Electron 里真跑过**（本机没有可跑该 App 的验证路径）。人工验证只需一条命令：

    DSH_TRADING_BOT_URL=http://127.0.0.1:<edge端口> npx electron desktop    # 期望日志出现 startup plan: attach 且不起本地 host

### 附着演练接入常设冒烟（2026-10-01）

`desktop/scripts/attach-drill.mjs` 已接进 `scripts/e2e-smoke.mjs`（成为第 3 项常设检查，`pnpm e2e:smoke` 默认跑）。

**为什么必须接**：它此前只被"跑过一次"，而它检验的正是"配置改错会不会把桌面壳带到错误的地方或加载不该加载的东西" —— **这类回归没有人会主动去跑**。现在它与 A0 带外、shadow 复现并列。

实测：``通过 3 / 失败 0 / 跳过 1``（``EXIT=0``；三项各 51–112ms；网络项仍需 ``--with-network``）。

### Electron 端到端演练（2026-10-01）：接线已实测，不再是"未验证"

`desktop/scripts/attach-electron-drill.mjs`：真的把桌面壳起起来，验证 (a) 它是否加载远端 bot、(b) **是否没有**派生本地 host。

**观测手段**（刻意不依赖应用内部日志 —— `pushLogLine` 只在 UI 请求日志时才落盘）：

1. 自建一个**记录请求**的 HTTP 服务当"远端 bot"，用它的访问记录证明窗口真的去加载了；
2. 用进程表证明**没有** ``--profile trading-web`` 的本地 host 被派生。

**实测**：

    [attach-electron] Electron v44.1.1
      PASS  窗口加载了远端 bot — 收到请求 ["/"]
      PASS  没有派生本地 host（--profile trading-web 零命中）
    [attach-electron] 2/2 步通过        ELECTRON_DRILL_EXIT=0

已接进常设冒烟：`pnpm e2e:smoke` 默认跳过它，``--with-electron`` 才跑（需要 Electron 二进制）；``--with-network`` 同理控制真实行情项。

### 本轮踩到的两个环境坑（都值得记）

1. **`ELECTRON_RUN_AS_NODE=1`` 在本会话环境里是设着的**：Electron 因此退化成普通 Node，`require("electron")` 只拿到路径字符串、`app` 是 undefined，主进程立刻崩（报错是 `Cannot read properties of undefined (reading requestSingleInstanceLock)`）。演练里显式 `delete env.ELECTRON_RUN_AS_NODE` —— main.cjs 给子进程也做同样的事，但**父进程自己**要先干净。
2. **同一变量导致版本读数错**：`electron --version` 在 RUN_AS_NODE 下打印的是 **Node 版本**（`v24.19.0`），去掉后才是真实 Electron 版本（`v44.1.1`）。我把前者当成 Electron 版本记过一版。

**还有一个自造的假通过**：第一版演练在 Electron 根本没起来时，仍然打了"没有派生本地 host"的 PASS —— 因为**什么都没跑**当然零命中。已修：前置探测 Electron 可用性（不可用则 `exit 2`），且该断言只在"窗口确实加载了远端 bot"时才计为证据。
