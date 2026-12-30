#!/usr/bin/env node
// UI 功能验收：启动（或附加）trading-web 实例，经 CDP 做交互级断言。
//
// 覆盖的回归类（每类都有真实事故背书）：
//   A. 认证栅栏：未认证 HTTP 请求必须 401/403（cohort 检查的同款语义）。
//   B. 会话创建链路：alpha.2 dsh-persona schema 变更曾让全部新建会话
//      失败（agent-preset/invalid），工作区无法选择、composer 停留在
//      禁用占位——断言 composer 没有锁死在无工作区入口的空态，且无 SessionCreateError。
//      2026-10-21 校准：新宿主在「还没建会话」时故意把 composer 置为 inert（disabled +
//      placeholder.workspace「选择一个工作区开始」+ 自己兼作 aria-haspopup 工作区菜单
//      触发器），出现该占位是空态设计而非故障；只有「禁用且没有工作区入口」才是 2026-09
//      事故的形态。旧断言按占位文案判红，于是新宿主上恒红（两次实测）。
//   C. 壳接管与死区：宿主折叠信号从 [data-details-collapsed] 换成
//      [data-rightbar-collapsed]，镜像失配让工具详情列恒 360px 空转——
//      断言「宿主宣告折叠时工具详情轨道必须为 0 宽」。
//   D. 交易面挂载：[data-shell-overlay] 与自选行渲染。
//   E. 工作区菜单可打开且列出工作区（只验证不选择，不改用户状态）。
//   F. 全程无未捕获异常、无 error 级控制台输出。
//   G. 特殊指标视图宽度/高度契约：卡片 = 面板内容宽、图区 = 卡片内容宽、
//      图区吃掉中栏剩余高度、而文字/进度条块仍限宽（2026-09-18 事故：卡片
//      960px 上限让中栏更宽时右侧留白、固定像素高让卡片下方留白；宽度上限挪到
//      内容块后，还要钉住「文本没跟着无限拉长」。全部按实测矩形判定，不读 CSS）。
//
// 用法：
//   node scripts/ui-functional-check.mjs                 # 自起 trading-web 实例
//   node scripts/ui-functional-check.mjs --url <url>     # 附加到运行中实例
//   --profile trading-dev  --port 3095  --keep  --screenshot <path>
//
// 依赖：node 内置 fetch/WebSocket + 本机 Chrome（DSH_UI_CHROME 可覆盖）。
// 退出码：0 = 全绿；1 = 存在失败。失败详情逐条打印。
import { spawn, execFile } from 'node:child_process';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const args = process.argv.slice(2);
function argOf(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : fallback;
}
const hasFlag = (name) => args.includes(name);

const profile = argOf('--profile', 'trading-web');
const port = argOf('--port', '3095');
const attachUrl = argOf('--url', null);
const keep = hasFlag('--keep');
const screenshotPath = argOf('--screenshot', '/tmp/dsh-ui-check/screenshot.png');
const chromeBin = process.env.DSH_UI_CHROME
  ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const dshBin = process.env.DSH_DSH_BIN ?? join(process.env.HOME, '.local/bin/dsh-trading');
// home 契约（AGENTS.md）：业务数据一律在 trading home，且**不能因为继承了 Web 会话环境就误用
// 宿主的 ~/.dsh**。所以只有「看起来像 trading home」的 DSH_HOME 才被采信（路径里含 '-trading'）；
// 否则大声警告并回落到 ~/.dsh-trading。
// 2026-10-01 实证：本脚本此前是「DSH_HOME 优先」，在 agent 会话里（继承 DSH_HOME=~/.dsh）
// 直接拿**宿主 home** 起了 trading-web 实例，并写入了宿主的 storages/task-board/trading-tasks
// （宿主 ~/.dsh 里这些条目的 mtime 被改动，而 ~/.dsh-trading 同期零改动）——正是这条契约要禁止的事。
const inheritedHome = process.env.DSH_HOME;
const looksLikeTradingHome = (candidate) => typeof candidate === 'string' && candidate.includes('-trading');
const dshHome = looksLikeTradingHome(inheritedHome)
  ? inheritedHome
  : join(process.env.HOME, '.dsh-trading');
if (inheritedHome !== undefined && inheritedHome !== dshHome) {
  console.log(`[ui-check] 忽略继承的 DSH_HOME=${inheritedHome}（不是 trading home），改用 ${dshHome}`);
}

const failures = [];
const passes = [];
function check(name, ok, detail = '') {
  (ok ? passes : failures).push(name + (detail ? ` — ${detail}` : ''));
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
/** 环境缺前置（无凭据/桥不可用）时的显式跳过：不算通过，也不算失败。 */
function skip(name, detail = '') {
  console.log(`  SKIP  ${name}${detail ? ' — ' + detail : ''}`);
}

// --- 实例承载 -----------------------------------------------------------

let instance = null;
let baseUrl = attachUrl;
if (!baseUrl) {
  console.log(`[ui-check] boot ${profile} on 127.0.0.1:${port} (DSH_HOME=${dshHome})`);
  instance = spawn(dshBin, ['--profile', profile, '--port', port, '--no-open'], {
    env: { ...process.env, DSH_HOME: dshHome },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const url = await new Promise((resolve) => {
    let buf = '';
    const timer = setTimeout(() => resolve(null), 45000);
    const onData = (d) => {
      buf += d.toString();
      const m = buf.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)/);
      // 完整 tokenized URL 整行捕获；只解析端口会拿到无 token 地址，
      // Playwright/浏览器将停在鉴权页（0.1.5 宿主 URL 形态变更的教训）。
      if (m) { clearTimeout(timer); resolve(m[1]); }
    };
    instance.stdout.on('data', onData);
    instance.stderr.on('data', onData);
    instance.on('exit', (code) => { clearTimeout(timer); console.error(`[ui-check] instance exited early: code=${code}`); resolve(null); });
  });
  if (!url) {
    console.error('[ui-check] FAIL  instance boot: 未在 45s 内取得 tokenized URL');
    process.exit(1);
  }
  baseUrl = url;
}
console.log(`[ui-check] instance: ${baseUrl.replace(/token=\S+/, 'token=***')}`);

// --- A. 认证栅栏 --------------------------------------------------------

try {
  const res = await fetch(baseUrl.split('?')[0].replace(/\/$/, '') + '/', { redirect: 'manual' });
  check('A. 认证栅栏：未认证请求被拒', res.status === 401 || res.status === 403, `status=${res.status}`);
} catch (e) {
  check('A. 认证栅栏：未认证请求被拒', false, String(e));
}

// --- CDP 承载 -----------------------------------------------------------

const cdpPort = 19200 + Math.floor(Math.random() * 8000);
const userDir = mkdtempSync(join(tmpdir(), 'dsh-ui-check-'));
const isLinux = process.platform === 'linux';
const chromeArgs = [
  isLinux ? '--headless=new' : '--headless',
  ...(isLinux ? [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--no-proxy-server',
    '--disable-extensions',
    '--password-store=basic',
    '--use-mock-keychain',
  ] : []),
  '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${cdpPort}`, `--user-data-dir=${userDir}`,
  '--window-size=1600,1000', baseUrl,
];
// Linux 下继承 DBUS_SESSION_BUS_ADDRESS 或 socks proxy 会导致无头 Chrome 启动挂死或 CDP evaluate 超时。
const chromeEnv = { ...process.env };
if (isLinux) {
  delete chromeEnv.DBUS_SESSION_BUS_ADDRESS;
  delete chromeEnv.http_proxy;
  delete chromeEnv.https_proxy;
  delete chromeEnv.all_proxy;
  delete chromeEnv.HTTP_PROXY;
  delete chromeEnv.HTTPS_PROXY;
  delete chromeEnv.ALL_PROXY;
}
const chrome = execFile(chromeBin, chromeArgs, { detached: true, env: chromeEnv });
// headless Chrome 不吃 SIGTERM（2026-10-21 实测：退出钩子跑完仍留进程 + crashpad helper）。
// 因此起独立进程组、整组 SIGKILL，再清临时 profile——与 desktop/scripts/attach-electron-drill.mjs
// 的「按进程组回收，不依赖子进程自己退出」同一口径。
const killChrome = () => {
  const pid = chrome.pid;
  if (pid !== undefined) {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { chrome.kill('SIGKILL'); } catch {} }
  }
  try { rmSync(userDir, { recursive: true, force: true }); } catch {}
};
process.on('exit', killChrome);

let page = null;
for (let i = 0; i < 40 && !page; i++) {
  await sleep(500);
  try {
    const list = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    page = list.find((t) => t.type === 'page' && t.url.startsWith('http')) ?? null;
  } catch {}
}
if (!page) {
  console.error('[ui-check] FAIL  chrome CDP: 未取得页面目标');
  instance?.kill();
  process.exit(1);
}
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });

let seq = 0;
const pending = new Map();
const consoleErrors = [];
const exceptions = [];
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); return; }
  if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
    consoleErrors.push((msg.params.args ?? []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 300));
  }
  if (msg.method === 'Runtime.exceptionThrown') {
    exceptions.push(String(msg.params.exceptionDetails?.exception?.description ?? msg.params.exceptionDetails?.text ?? 'unknown').slice(0, 300));
  }
};
const send = (method, params = {}) => {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((res) => pending.set(id, res));
};
await send('Runtime.enable');
await send('Page.enable');
const evalJs = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) return { __error: String(r.result.exceptionDetails.exception?.description ?? 'eval failed') };
  return r.result?.result?.value;
};
const click = async (x, y) => {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 });
  }
};

// --- 等待交易面挂载 ------------------------------------------------------

let mounted = null;
for (let i = 0; i < 30; i++) {
  await sleep(1000);
  mounted = await evalJs(`(() => ({
    overlay: !!document.querySelector('[data-shell-overlay]'),
    watchlist: document.querySelectorAll('[class*="codeRow"], [class*="code"]').length,
  }))()`);
  if (mounted?.overlay && mounted.watchlist > 0) break;
}
check('D. 交易面挂载', mounted?.overlay === true && (mounted?.watchlist ?? 0) > 0,
  mounted ? `overlay=${mounted.overlay} watchlistRows=${mounted.watchlist}` : 'eval failed');
await sleep(4000); // 行情流/注入稳定窗口

// --- D2. 启动默认折叠会话列 -----------------------------------------------
// 默认首屏优先留给行情与自选：新实例启动时会话列应处于折叠态，随后点开以继续
// 校验会话 composer 与工作区菜单交互。

const initialFold = await evalJs(`(() => {
  const frame = document.querySelector('div:has(> [data-shell-overlay])');
  const chatCol = frame ? frame.children[1] : null;
  const expandBtn = document.querySelector('button[aria-label="展开会话列"]');
  return {
    attr: document.body.dataset.dshtradingChatFolded ?? '',
    chatW: chatCol ? Math.round(chatCol.getBoundingClientRect().width) : null,
    pressed: expandBtn ? expandBtn.getAttribute('aria-pressed') : null,
    btnBox: expandBtn ? (() => {
      const r = expandBtn.getBoundingClientRect();
      return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
    })() : null,
  };
})()`);
check('D2. 启动默认折叠会话列',
  initialFold !== null && initialFold.attr === 'on' && initialFold.pressed === 'true' && initialFold.chatW !== null && initialFold.chatW <= 1,
  initialFold
    ? `chatFolded=${initialFold.attr} pressed=${initialFold.pressed} chatW=${initialFold.chatW}px`
    : 'eval failed');
if (initialFold?.btnBox) {
  await click(initialFold.btnBox[0], initialFold.btnBox[1]);
  for (let i = 0; i < 16; i++) {
    await sleep(250);
    const expanded = await evalJs(`(() => {
      const frame = document.querySelector('div:has(> [data-shell-overlay])');
      const chatCol = frame ? frame.children[1] : null;
      return document.body.dataset.dshtradingChatFolded === 'off'
        && chatCol !== null && chatCol.getBoundingClientRect().width > 100;
    })()`);
    if (expanded === true) break;
  }
}

// --- B. 会话创建链路（composer 可用态） ----------------------------------

const composer = await evalJs(`(() => {
  const el = document.querySelector('[data-placeholder]');
  if (!el) return null;
  return {
    placeholder: el.getAttribute('data-placeholder') ?? '',
    disabled: el.getAttribute('aria-disabled') === 'true',
    workspacePath: el.getAttribute('aria-haspopup') === 'menu'
      || document.querySelector('button[aria-label="选择工作区"]') !== null,
  };
})()`);
check('B1. 会话创建链路：composer 未锁死在无工作区入口的空态',
  composer !== null && (!composer.disabled || composer.workspacePath),
  composer
    ? `placeholder="${composer.placeholder.slice(0, 30)}" disabled=${composer.disabled} workspacePath=${composer.workspacePath}`
    : 'eval failed');
check('B2. 会话创建链路：无 SessionCreateError',
  !consoleErrors.concat(exceptions).some((t) => t.includes('SessionCreateError') || t.includes('agent-preset/invalid')),
  consoleErrors.concat(exceptions).find((t) => t.includes('SessionCreate')) ?? '');

// --- C. 壳接管与死区 ------------------------------------------------------

const zone = await evalJs(`(() => {
  const frame = document.querySelector('div:has(> [data-shell-overlay])');
  if (!frame) return null;
  const col = frame.querySelector('[data-rightbar-col]') ?? frame.querySelector('[class*="rightbarCol"]');
  const rect = col ? col.getBoundingClientRect() : null;
  return {
    collapsed: frame.getAttribute('data-rightbar-collapsed'),
    legacyCollapsed: frame.getAttribute('data-details-collapsed'),
    width: rect ? Math.round(rect.width) : null,
    gtc: getComputedStyle(frame).gridTemplateColumns,
  };
})()`);
if (zone === null || zone.width === null) {
  check('C. 壳死区（工具详情列）', false, '未找到工具详情列');
} else if (zone.collapsed === 'true' || zone.legacyCollapsed === 'true') {
  check('C. 壳死区（工具详情列）', zone.width <= 1,
    `宿主宣告折叠，轨道宽 ${zone.width}px（>1 即死区回归）`);
} else {
  check('C. 壳死区（工具详情列）', true, `dock 展开，轨道宽 ${zone.width}px（展开态不判死区）`);
}

// --- E. 工作区菜单交互 ----------------------------------------------------

const btn = await evalJs(`(() => {
  const b = document.querySelector('button[aria-label="选择工作区"]');
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
})()`);
if (!btn) {
  check('E. 工作区菜单可打开', false, '未找到选择工作区按钮');
} else {
  await click(btn[0], btn[1]);
  await sleep(1000);
  const menu = await evalJs(`(() => {
    const m = [...document.querySelectorAll('[role="menu"]')].find((el) => el.textContent.includes('工作区') || el.querySelectorAll('button,[role="menuitem"]').length > 0);
    return m ? { items: m.querySelectorAll('button,[role="menuitem"]').length, text: (m.textContent || '').slice(0, 80) } : null;
  })()`);
  check('E. 工作区菜单可打开', !!menu && menu.items > 0, menu ? `items=${menu.items}` : '菜单未渲染');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await sleep(400);
}

// --- G. 特殊指标视图铺满中栏（左右与上下都无空白） ------------------------

/** 布局探针：面板/卡片取内容盒（扣 padding），图区取实测矩形。 */
// 侧栏开合是本次回归的触发条件：会话侧栏展开时中栏只剩几百像素，旧写法用
// 视口宽度断点（@media max-width:1100px）判断双栏/单栏——1600px 视口下侧栏
// 展开也不堆叠，双轴图被压到 25px。这里在侧栏展开态再断言一次双栏可用性。
const RAIL_PROBE = `(() => {
  const stage = document.querySelector('[data-dshtrading-middle-stage]');
  if (!stage) return { state: 'no-stage' };
  const layout = stage.querySelector('[class*="sectorLayout"]');
  if (!layout) return { state: 'no-layout' };
  const chart = stage.querySelector('[class*="sectorChart"]');
  const w = (el) => (el === null ? null : Math.round(el.getBoundingClientRect().width));
  return {
    state: 'ready',
    stageW: w(stage),
    dir: getComputedStyle(layout).flexDirection,
    chartW: w(chart),
    stageScrollW: stage.scrollWidth,
    stageClientW: stage.clientWidth,
  };
})()`;
const LAYOUT_PROBE = `(() => {
  const stage = document.querySelector('[data-dshtrading-middle-stage]');
  if (!stage) return { state: 'no-stage' };
  if (/特殊指标未配置|加载失败/.test(stage.textContent || '')) {
    return { state: 'unavailable', text: (stage.textContent || '').trim().slice(0, 60) };
  }
  const card = stage.querySelector('section');
  if (!card) return { state: 'no-card' };
  const chart = [...stage.querySelectorAll('div')].find((el) => String(el.className).includes('chartCanvas'));
  if (!chart) return { state: 'no-chart' };
  // clientWidth/clientHeight 是 padding 盒（已排除边框与滚动条），扣掉 padding
  // 即内容盒——用 getBoundingClientRect 会把 1px 边框算成 2px 的假失配。
  const inner = (el) => {
    const cs = getComputedStyle(el);
    return {
      w: Math.round(el.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight)),
      h: Math.round(el.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom)),
    };
  };
  const read = stage.querySelector('[class*="basisGrid"]') ?? stage.querySelector('[class*="statRow"]');
  const cr = chart.getBoundingClientRect();
  const panel = card.parentElement;
  return {
    state: 'ready',
    panel: inner(panel),
    // 面板横向溢出：卡片越出面板内容宽的实测量（>0 即右缘越界并出横向滚动条）。
    panelOverflowX: panel.scrollWidth - panel.clientWidth,
    card: inner(card),
    // 卡片外框（含 padding/border）= 视觉宽；"铺满面板"的判据必须用它，
    // 不能用 content-box——content-box 相等在 content-box 布局下恰好等价于
    // 外框比面板宽出 26px（2026-10-09 事故：旧断言因此把溢出判成全绿）。
    cardBox: { w: Math.round(card.offsetWidth), h: Math.round(card.offsetHeight) },
    chart: { w: Math.round(cr.width), h: Math.round(cr.height) },
    read: read === null ? null : inner(read),
    viewport: [innerWidth, innerHeight],
  };
})()`;

// 2400 宽视口是必需的触发条件：中栏窄于卡片宽度上限时回归不可见（首次漏检的原因）。
await send('Emulation.setDeviceMetricsOverride', { width: 2400, height: 1000, deviceScaleFactor: 1, mobile: false });
await evalJs("localStorage.setItem('dshtrading.stage.v1', JSON.stringify('special-indicators')); localStorage.setItem('dshtrading.special-indicators.tab.v1', JSON.stringify('basis')); true");
await send('Page.reload', { ignoreCache: true });

let layout = null;
for (let i = 0; i < 45; i++) {
  await sleep(1000);
  layout = await evalJs(LAYOUT_PROBE);
  if (layout?.state === 'ready' || layout?.state === 'unavailable') break;
}
if (layout?.state === 'ready') {
  // 卡片外框 == 面板内容宽：既铺满、又不越界（内容盒相等不构成铺满证明，见探针注释）。
  check('G1. 特殊指标卡片铺满中栏宽度且不越界',
    layout.cardBox.w >= layout.panel.w - 1 && layout.cardBox.w <= layout.panel.w + 1,
    `卡片外框 ${layout.cardBox.w}px / 面板内容 ${layout.panel.w}px（视口 ${layout.viewport[0]}px）`);
  check('G5. 特殊指标不产生横向溢出', layout.panelOverflowX <= 0,
    `面板横向溢出 ${layout.panelOverflowX}px（>0 即卡片右缘越界）`);
  check('G2. 特殊指标图区铺满卡片宽度', layout.chart.w >= layout.card.w - 1,
    `图区 ${layout.chart.w}px / 卡片内容 ${layout.card.w}px`);
  check('G3. 特殊指标图区吃掉中栏剩余高度', layout.chart.h >= 300,
    `图区高 ${layout.chart.h}px（视口高 ${layout.viewport[1]}px）`);
  // 文本块必须窄于图区（限宽生效），又不至于被压到不可用；图区此时是铺满的，
  // 因此「文本 < 图区 - 100」等价于「宽度上限只作用在内容块上」。
  check('G4. 特殊指标文字/进度条类内容限宽而图区仍铺满',
    layout.read !== null && layout.read.w >= 320 && layout.read.w <= layout.chart.w - 100,
    layout.read === null
      ? '未找到统计/进度条块'
      : `文本块 ${layout.read.w}px / 图区 ${layout.chart.w}px`);
} else if (layout?.state === 'unavailable') {
  // 只有「桥无凭据/不可用」才是环境缺前置；挂载失败、卡片或图区缺失都是真回归。
  skip('G. 特殊指标视图铺满中栏', `环境缺数据（${layout.text}），本机跳过`);
} else {
  check('G. 特殊指标视图铺满中栏', false, `探测结果 ${JSON.stringify(layout)}`);
}

// --- G6. 侧栏展开时按「中栏实际宽」自适应，而不是视口宽 ------------------
// 回归现场：视口 1400px（宽于旧 @media 阈值 1100px），但会话侧栏展开把中栏
// 压到 700px 上下。旧写法按视口判断 → 仍是双栏 → 双轴图被压到几十像素。
// 容器查询写法按中栏判断 → 装不下就堆叠，图区保持可用。
if (layout?.state === 'ready') {
  const foldKey = 'dshtrading.chat.folded.v1';
  const foldedBefore = await evalJs(`localStorage.getItem(${JSON.stringify(foldKey)})`);
  const tabBefore = await evalJs(`localStorage.getItem('dshtrading.special-indicators.tab.v1')`);
  // fold-store 语义：true = 会话列折叠。这里展开侧栏，并切到板块融资页签。
  await evalJs(`localStorage.setItem(${JSON.stringify(foldKey)}, JSON.stringify(false)); localStorage.setItem('dshtrading.special-indicators.tab.v1', JSON.stringify('sectors')); true`);
  // 1400 > 1100（旧 @media 阈值）：若实现退回按视口分支，中栏窄也不会堆叠。
  await send('Emulation.setDeviceMetricsOverride', { width: 1400, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.reload', { ignoreCache: true });
  let rail = null;
  for (let i = 0; i < 45; i++) {
    await sleep(1000);
    rail = await evalJs(RAIL_PROBE);
    if (rail?.state === 'ready') break;
  }
  if (rail?.state === 'ready') {
    // 中栏已被侧栏压到阈值以下时，必须堆叠且双轴图仍有可用宽度。
    const narrow = rail.stageW < 900;
    const stacked = rail.dir === 'column';
    const chartUsable = rail.chartW !== null && rail.chartW >= 200;
    check('G6. 侧栏展开后中栏按容器宽自适应（装不下即堆叠且图区可用）',
      (!narrow || stacked) && chartUsable,
      `中栏 ${rail.stageW}px / 方向 ${rail.dir} / 图区 ${rail.chartW}px（视口 1400px；按视口判断会误留双栏）`);
  } else {
    check('G6. 侧栏展开后中栏按容器宽自适应（装不下即堆叠且图区可用）', false,
      `探测结果 ${JSON.stringify(rail)}`);
  }
  // 还原侧栏与页签状态。
  if (foldedBefore === null) await evalJs(`localStorage.removeItem(${JSON.stringify(foldKey)}); true`);
  else await evalJs(`localStorage.setItem(${JSON.stringify(foldKey)}, ${JSON.stringify(foldedBefore)}); true`);
  if (tabBefore === null) await evalJs(`localStorage.removeItem('dshtrading.special-indicators.tab.v1'); true`);
  else await evalJs(`localStorage.setItem('dshtrading.special-indicators.tab.v1', ${JSON.stringify(tabBefore)}); true`);
}

// 还原现场：后续截图仍是行情视图的原始视口。
await evalJs("localStorage.setItem('dshtrading.stage.v1', JSON.stringify('quote')); true");
await send('Emulation.clearDeviceMetricsOverride');
await send('Page.reload', { ignoreCache: true });
await sleep(5000);

// --- H. 设置入口（底栏「设置」→ 官方设置弹层） ----------------------------
// 2026-10-21 事故：openSettings 程序化 click 的触发器选择器在宿主改版后命中 0 个
// 元素，`?.click()` 把这一切静默吞掉，点设置完全没反应。断言必须打在「面板真的
// 开了、而且我们自己的交易分区在里面」——只查不报错或只看代码路径都抓不到这个形态。

let shellReady = false;
for (let i = 0; i < 20 && !shellReady; i++) {
  await sleep(500);
  shellReady = await evalJs("(() => !!document.querySelector('[data-shell-overlay]'))()") === true;
}
const settingsBtn = await evalJs(`(() => {
  const b = [...document.querySelectorAll('[data-dshtrading-market-dock] button')]
    .find((el) => (el.getAttribute('aria-label') || '') === '设置' && el.getBoundingClientRect().width > 10);
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
})()`);
if (!settingsBtn) {
  check('H1. 底栏设置按钮打开官方设置弹层', false, shellReady ? '未找到可见的设置按钮' : '交易面未挂载');
  check('H2. 设置弹层内含交易分区', false, '前置未满足');
} else {
  await click(settingsBtn[0], settingsBtn[1]);
  let panel = null;
  for (let i = 0; i < 16 && panel === null; i++) {
    await sleep(250);
    panel = await evalJs(`(() => {
      const d = [...document.querySelectorAll('[role="dialog"]')]
        .find((el) => (el.textContent || '').includes('通用设置'));
      return d ? { text: (d.textContent || '').slice(0, 120) } : null;
    })()`);
  }
  const path = await evalJs("document.body.dataset.dshtradingSettingsPath ?? ''");
  check('H1. 底栏设置按钮打开官方设置弹层', panel !== null,
    panel !== null ? `openSettings 命中路径=${path}` : `设置弹层未渲染（openSettings 命中路径=${path === '' ? '无' : path}）`);
  check('H2. 设置弹层内含交易分区', panel !== null && (panel.text ?? '').includes('交易'),
    panel !== null ? `nav 含交易=${(panel.text ?? '').includes('交易')}` : '弹层未打开');
  // H3：预设名册不得有 broken 行。2026-10-21 事故：presets.ts 给研究员的
  // tool-bootstrap 行写了空 shellTools，vendored 插件 apply 直接抛错，研究员与它的
  // 委派预设双双显示「加载失败」——预设行启动失败是静默的，只有设置中心这张卡会红。
  if (panel !== null) {
    // 设置壳的分区导航在打开后异步落地（首帧只有面板骨架），轮询等它出现。
    let navTarget = null;
    for (let i = 0; i < 24 && navTarget === null; i++) {
      await sleep(500);
      navTarget = await evalJs(`(() => {
        const el = [...document.querySelectorAll('button, [role="tab"], a, li')]
          .find((e) => {
            const text = (e.textContent || '').trim();
            return text === '会话模式' || text === 'Session modes' || (text.includes('Agent') && text.includes('预设'));
          });
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return [Math.round(r.x + r.width / 2), Math.round(r.y + r.height / 2)];
      })()`);
    }
    if (navTarget === null) {
      check('H3. Agent 预设名册无加载失败项', false, '未找到「会话模式 / Agent 预设」导航项');
    } else {
      await click(navTarget[0], navTarget[1]);
      let broken = null;
      for (let i = 0; i < 16 && broken === null; i++) {
        await sleep(250);
        broken = await evalJs(`(() => {
          const cards = document.querySelectorAll('[class*="cardId"]').length;
          const tips = Array.from(document.querySelectorAll('[class*="brokenTip"]'));
          const badged = Array.from(document.querySelectorAll('[class*="brokenBadge"]'))
            .filter((el) => (el.className || '').toString().includes('brokenBadge'));
          if (cards === 0 && tips.length === 0 && badged.length === 0) return null;
          const names = tips.map((t) => {
            const card = t.closest('[class*="card"]') ?? t.parentElement?.parentElement;
            return (card?.textContent ?? '').trim().slice(0, 60);
          });
          return { cards, tips: tips.map((t) => (t.textContent || '').trim()), names: names, badges: badged.length };
        })()`);
      }
      const bad = broken !== null && Array.isArray(broken.tips) && broken.tips.length > 0;
      check('H3. Agent 预设名册无加载失败项', broken !== null && !bad,
        broken === null ? '预设名册未渲染'
          : bad ? `${broken.tips.length} 项加载失败：${broken.names[0] ?? ''} — ${broken.tips[0]}`
            : `名册无 failed 行（cards=${broken.cards}, badge=${broken.badges}）`);
    }
  }
  if (panel !== null) {
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
    await sleep(500);
  }
}

// --- F. 控制台健康 --------------------------------------------------------

check('F1. 无未捕获异常', exceptions.length === 0, exceptions[0] ?? '');
check('F2. 无 error 级控制台输出', consoleErrors.length === 0, consoleErrors[0] ?? '');

// --- 截图存证 -------------------------------------------------------------

try {
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  if (shot.result?.data) {
    mkdirSync(screenshotPath.substring(0, screenshotPath.lastIndexOf('/')), { recursive: true });
    writeFileSync(screenshotPath, Buffer.from(shot.result.data, 'base64'));
    console.log(`[ui-check] screenshot: ${screenshotPath}`);
  }
} catch {}

// --- 清理与结论 -----------------------------------------------------------

killChrome();
// Chrome 尚未退完时用户目录可能非空：recursive + maxRetries 才让 ENOTEMPTY 重试
// （否则断言全绿也会在收尾崩掉，退出码 1）。
rmSync(userDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
if (instance && !keep) instance.kill();

console.log('');
if (failures.length > 0) {
  console.log(`[ui-check] FAIL：${failures.length} 项失败`);
  process.exit(1);
}
console.log(`[ui-check] PASS：${passes.length} 项断言全绿`);
process.exit(0);
