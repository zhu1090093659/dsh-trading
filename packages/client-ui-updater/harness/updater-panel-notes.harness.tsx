/**
 * 组件级 UI 实渲 harness：验证 UpdaterPanel 在「多版本更新说明」「暗色主题」
 * 「跨宿主世代阻断」和「已是最新仍可看更新说明」四态下的排版、结构化 Markdown
 * 渲染与无 xattr/Full Changelog 泄露。
 */
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { UpdaterPanel } from '../src/client/UpdaterPanel.tsx'
import { zh } from '../src/client/locales.ts'
import type { UpdaterSnapshot } from '../src/updater-service.ts'

const t = (key: keyof typeof zh, params?: Record<string, unknown>): string => {
  const template = zh[key] as string
  if (params === undefined) return template
  return template.replace(/\{(\w+)\}/g, (match, name: string) => (name in params ? String(params[name]) : match))
}

const MULTI_VERSION_NOTES_101 = '- 修复 `mygo` 桌面载荷裁剪脚本在已删平台包目录内重复删除 `.d.ts.map` 触发 `ENOENT` 的问题。'
const MULTI_VERSION_NOTES_100 = [
  '- **SDK 0.2.3-alpha.3 / React 19 / Node 24 适配**：全家族对齐 `@deepseek-ai` 0.2.3-alpha.3 与 Cordis 4.2 世代；`@dshtrading/api` 统一导出 `registerToolIfAbsent`。',
  '  - 五处 HTTP 路由迁至 `dsh-host-webserver` `auth: \'required\'` peer 准入。',
  '- **`@dshtrading/indicators` / `@dshtrading/client-ui-trading`**：新增 **DV-ZScore** 主图预设指标，支持按标的保存参数与动态调整基础仓位；交易界面默认折叠启动对话栏。',
  '- **`@dshtrading/kit-cn`**：修复 ETF 托底空缓存投毒与单所断崖问题，增加成分清单完整性校验。',
].join('\n')

let activeSnapshot: UpdaterSnapshot = {
  environment: {
    familyVersion: '0.8.0',
    hostVersion: '0.4.1-alpha.1',
    appVersion: '0.8.0',
    profileRoot: '/Users/demo/.dsh-trading/profiles/trading-web',
    supported: true,
  },
  settings: {
    autoInstall: false,
  },
  check: {
    at: '2026-12-01T21:10:00.000Z',
    status: 'ok',
    error: undefined,
    available: true,
    latest: {
      version: '0.10.4',
      tagName: 'v0.10.4',
      name: 'dsh-trading v0.10.4',
      notes: '- 自动聚合用户当前版本到最新版之间的全部更新说明，支持跨页拉取。',
      url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.4',
      publishedAt: '2026-12-01T21:00:00.000Z',
      payloadAvailable: true,
      hostUpgradeRequired: false,
      requiredHostVersion: '0.4.1-alpha.1',
      changelog: [
        {
          version: '0.10.4',
          tagName: 'v0.10.4',
          publishedAt: '2026-12-01T21:00:00.000Z',
          notes: '- 自动聚合用户当前版本到最新版之间的全部更新说明，支持跨页拉取。',
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.4',
        },
        {
          version: '0.10.3',
          tagName: 'v0.10.3',
          publishedAt: '2026-12-01T17:10:00.000Z',
          notes: '- 新增自动下载安装与侧栏一键重启。\n- 保留更新说明直到重启完成。',
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.3',
        },
        {
          version: '0.10.2',
          tagName: 'v0.10.2',
          publishedAt: '2026-12-01T14:00:00.000Z',
          notes: '- 更新面板支持结构化 Markdown 与夜间主题适配。',
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.2',
        },
        {
          version: '0.10.1',
          tagName: 'v0.10.1',
          publishedAt: '2026-12-01T11:30:00.000Z',
          notes: MULTI_VERSION_NOTES_101,
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.1',
        },
        {
          version: '0.10.0',
          tagName: 'v0.10.0',
          publishedAt: '2026-12-01T09:40:00.000Z',
          notes: MULTI_VERSION_NOTES_100,
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.0',
        },
        {
          version: '0.9.1',
          tagName: 'v0.9.1',
          publishedAt: '2026-11-28T16:00:00.000Z',
          notes: '- 修复港股通夜间行情断线重连后订阅遗漏问题。',
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.9.1',
        },
      ],
    },
  },
  apply: {
    phase: 'idle',
    step: undefined,
    startedAt: undefined,
    finishedAt: undefined,
    targetVersion: undefined,
    updated: [],
    skippedCount: 0,
    error: undefined,
  },
  progress: undefined,
  restartRequired: false,
  pendingVersion: undefined,
}

let relaunchClicks = 0
;(window as unknown as { desktop?: { relaunch?: () => void } }).desktop = {
  relaunch: () => { relaunchClicks += 1 },
}

let failNextCheck = false

window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input instanceof Request ? input.url : input)
  if (url.includes('/dshtrading/api/updater/check') && failNextCheck) {
    failNextCheck = false
    return new Response(JSON.stringify({ ok: false, code: 'UPDATER_BRIDGE_OFFLINE', message: 'GitHub API unreachable' }), {
      status: 502,
      headers: { 'content-type': 'application/json' },
    })
  }
  if (url.includes('/dshtrading/api/updater/settings') && typeof init?.body === 'string') {
    const body = JSON.parse(init.body) as { autoInstall?: boolean }
    if (typeof body.autoInstall === 'boolean') {
      activeSnapshot = { ...activeSnapshot, settings: { autoInstall: body.autoInstall } }
    }
    return new Response(JSON.stringify(activeSnapshot), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  if (url.includes('/dshtrading/api/updater/')) {
    return new Response(JSON.stringify(activeSnapshot), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return new Response('{}', { status: 404 })
}) as typeof fetch

document.body.style.margin = '0'
document.body.style.padding = '0'
document.body.style.minHeight = '100vh'
document.body.style.boxSizing = 'border-box'
document.body.style.fontFamily = '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'

const mountRoot = document.getElementById('root') ?? document.body
mountRoot.style.padding = '32px'
mountRoot.style.height = 'auto'
mountRoot.style.minHeight = '100%'
mountRoot.style.boxSizing = 'border-box'

const frameEl = document.createElement('div')
frameEl.style.maxWidth = '560px'
frameEl.style.maxHeight = '640px'
frameEl.style.overflowY = 'auto'
frameEl.style.margin = '0 auto'
frameEl.style.borderRadius = '14px'
frameEl.style.padding = '20px'
frameEl.style.boxSizing = 'border-box'
mountRoot.appendChild(frameEl)

const applyTheme = (dark: boolean) => {
  if (dark) {
    document.documentElement.setAttribute('data-theme', 'dark')
    document.body.style.background = '#0b1220'
    mountRoot.style.background = '#0b1220'
    frameEl.style.background = '#111827'
    frameEl.style.border = '1px solid rgba(255, 255, 255, 0.1)'
  } else {
    document.documentElement.removeAttribute('data-theme')
    document.body.style.background = '#f1f5f9'
    mountRoot.style.background = '#f1f5f9'
    frameEl.style.background = '#ffffff'
    frameEl.style.border = '1px solid #e2e8f0'
  }
}

applyTheme(false)
const root = createRoot(frameEl)
root.render(createElement(UpdaterPanel as never, { t }))

const checkNoHorizontalOverflow = () =>
  document.documentElement.scrollWidth <= window.innerWidth + 1

const clickCheckNow = () => new Promise<void>((resolve) => {
  const btn = [...document.querySelectorAll('button')].find((el) => el.textContent === zh.checkNow)
  btn?.click()
  setTimeout(resolve, 60)
})

;(window as unknown as Record<string, unknown>).__h = {
  applyTheme,
  checkNoHorizontalOverflow,
  clickCheckNow,
  getFrameEl: () => frameEl,
  triggerCheckFailure: () => { failNextCheck = true },
  getRelaunchClicks: () => relaunchClicks,
  setHostUpgradeScenario: () => {
    activeSnapshot = {
      ...activeSnapshot,
      environment: { ...activeSnapshot.environment, familyVersion: '0.10.1', hostVersion: '0.4.1-alpha.1' },
      settings: { autoInstall: true },
      check: {
        ...activeSnapshot.check,
        available: true,
        latest: {
          version: '0.11.0',
          tagName: 'v0.11.0',
          name: 'dsh-trading v0.11.0',
          notes: MULTI_VERSION_NOTES_100,
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.11.0',
          publishedAt: '2026-12-01T14:15:00.000Z',
          payloadAvailable: false,
          hostUpgradeRequired: true,
          requiredHostVersion: '0.4.1-alpha.1',
          changelog: [
            {
              version: '0.11.0',
              tagName: 'v0.11.0',
              publishedAt: '2026-12-01T14:15:00.000Z',
              notes: MULTI_VERSION_NOTES_100,
              url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.11.0',
            },
          ],
        },
      },
      apply: {
        phase: 'idle',
        step: undefined,
        startedAt: undefined,
        finishedAt: undefined,
        targetVersion: undefined,
        updated: [],
        skippedCount: 0,
        error: undefined,
      },
      restartRequired: false,
      pendingVersion: undefined,
    }
  },
  setReadyRestartScenario: () => {
    activeSnapshot = {
      ...activeSnapshot,
      environment: { ...activeSnapshot.environment, familyVersion: '0.10.1', hostVersion: '0.4.1-alpha.1', appVersion: '0.10.1' },
      settings: { autoInstall: true },
      check: {
        ...activeSnapshot.check,
        available: false,
        latest: {
          version: '0.10.3',
          tagName: 'v0.10.3',
          name: 'dsh-trading v0.10.3',
          notes: '- 新增自动下载安装与侧栏一键重启。\n- 保留更新说明直到重启完成。',
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.3',
          publishedAt: '2026-12-01T17:10:00.000Z',
          payloadAvailable: true,
          hostUpgradeRequired: false,
          requiredHostVersion: '0.4.1-alpha.1',
          changelog: [
            {
              version: '0.10.3',
              tagName: 'v0.10.3',
              publishedAt: '2026-12-01T17:10:00.000Z',
              notes: '- 新增自动下载安装与侧栏一键重启。\n- 保留更新说明直到重启完成。',
              url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.3',
            },
            {
              version: '0.10.2',
              tagName: 'v0.10.2',
              publishedAt: '2026-12-01T14:00:00.000Z',
              notes: '- 更新面板支持结构化 Markdown 与夜间主题适配。',
              url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.2',
            },
          ],
        },
      },
      apply: {
        phase: 'done',
        step: undefined,
        startedAt: '2026-12-01T17:09:50.000Z',
        finishedAt: '2026-12-01T17:09:55.000Z',
        targetVersion: '0.10.3',
        updated: ['@dshtrading/client-ui-updater', '@dshtrading/client-ui-trading'],
        skippedCount: 59,
        error: undefined,
      },
      restartRequired: true,
      pendingVersion: '0.10.3',
    }
  },
  setRuntimeUpgradeAvailableScenario: () => {
    activeSnapshot = {
      ...activeSnapshot,
      environment: { ...activeSnapshot.environment, familyVersion: '0.12.5', hostVersion: '0.4.1-alpha.1', appVersion: '0.12.5', runtimeOverlaySupported: true },
      settings: { autoInstall: false },
      check: {
        ...activeSnapshot.check,
        available: true,
        latest: {
          version: '0.13.0',
          tagName: 'v0.13.0',
          name: 'dsh-trading v0.13.0',
          notes: MULTI_VERSION_NOTES_100,
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
          publishedAt: '2026-12-15T06:00:00.000Z',
          payloadAvailable: true,
          updateMode: 'runtime',
          runtimePayloadBytes: 128 * 1024 * 1024,
          hostUpgradeRequired: true,
          requiredHostVersion: '0.5.0',
          changelog: [
            {
              version: '0.13.0',
              tagName: 'v0.13.0',
              publishedAt: '2026-12-15T06:00:00.000Z',
              notes: MULTI_VERSION_NOTES_100,
              url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
            },
          ],
        },
      },
      apply: {
        phase: 'idle',
        step: undefined,
        mode: undefined,
        startedAt: undefined,
        finishedAt: undefined,
        targetVersion: undefined,
        updated: [],
        skippedCount: 0,
        error: undefined,
      },
      progress: undefined,
      restartRequired: false,
      pendingVersion: undefined,
    }
  },
  setRuntimeDownloadingScenario: () => {
    activeSnapshot = {
      ...activeSnapshot,
      environment: { ...activeSnapshot.environment, familyVersion: '0.12.5', hostVersion: '0.4.1-alpha.1', appVersion: '0.12.5', runtimeOverlaySupported: true },
      settings: { autoInstall: true },
      check: {
        ...activeSnapshot.check,
        available: true,
        latest: {
          version: '0.13.0',
          tagName: 'v0.13.0',
          name: 'dsh-trading v0.13.0',
          notes: MULTI_VERSION_NOTES_100,
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
          publishedAt: '2026-12-15T06:00:00.000Z',
          payloadAvailable: true,
          updateMode: 'runtime',
          runtimePayloadBytes: 128 * 1024 * 1024,
          hostUpgradeRequired: true,
          requiredHostVersion: '0.5.0',
          changelog: [
            {
              version: '0.13.0',
              tagName: 'v0.13.0',
              publishedAt: '2026-12-15T06:00:00.000Z',
              notes: MULTI_VERSION_NOTES_100,
              url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
            },
          ],
        },
      },
      apply: {
        phase: 'running',
        step: 'download',
        mode: 'runtime',
        startedAt: '2026-12-15T06:01:00.000Z',
        finishedAt: undefined,
        targetVersion: '0.13.0',
        updated: [],
        skippedCount: 0,
        error: undefined,
      },
      progress: {
        step: 'download',
        bytes: 58 * 1024 * 1024,
        total: 128 * 1024 * 1024,
        percent: 45,
      },
      restartRequired: false,
      pendingVersion: undefined,
    }
  },
  setShellUnsupportedDirectInstallerScenario: () => {
    activeSnapshot = {
      ...activeSnapshot,
      environment: { ...activeSnapshot.environment, familyVersion: '0.12.4', hostVersion: '0.4.1-alpha.1', appVersion: '0.12.4', runtimeOverlaySupported: false },
      settings: { autoInstall: true },
      check: {
        ...activeSnapshot.check,
        available: true,
        latest: {
          version: '0.13.0',
          tagName: 'v0.13.0',
          name: 'dsh-trading v0.13.0',
          notes: MULTI_VERSION_NOTES_100,
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
          publishedAt: '2026-12-15T06:00:00.000Z',
          payloadAvailable: false,
          updateMode: 'manual',
          manualReason: 'shell_unsupported',
          installerUrl: 'https://github.com/zhu1090093659/dsh-trading/releases/download/v0.13.0/dsh-trading-0.13.0-arm64.dmg',
          hostUpgradeRequired: true,
          requiredHostVersion: '0.5.0',
          changelog: [
            {
              version: '0.13.0',
              tagName: 'v0.13.0',
              publishedAt: '2026-12-15T06:00:00.000Z',
              notes: MULTI_VERSION_NOTES_100,
              url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.13.0',
            },
          ],
        },
      },
      apply: {
        phase: 'idle',
        step: undefined,
        mode: undefined,
        startedAt: undefined,
        finishedAt: undefined,
        targetVersion: undefined,
        updated: [],
        skippedCount: 0,
        error: undefined,
      },
      progress: undefined,
      restartRequired: false,
      pendingVersion: undefined,
    }
  },
  setUpToDateScenario: () => {
    activeSnapshot = {
      ...activeSnapshot,
      environment: { ...activeSnapshot.environment, familyVersion: '0.10.1', hostVersion: '0.4.1-alpha.1', appVersion: '0.10.1' },
      settings: { autoInstall: true },
      check: {
        ...activeSnapshot.check,
        available: false,
        latest: {
          version: '0.10.1',
          tagName: 'v0.10.1',
          name: 'dsh-trading v0.10.1',
          notes: MULTI_VERSION_NOTES_101 + '\n\n' + MULTI_VERSION_NOTES_100,
          url: 'https://github.com/zhu1090093659/dsh-trading/releases/tag/v0.10.1',
          publishedAt: '2026-12-01T14:00:00.000Z',
          payloadAvailable: false,
          hostUpgradeRequired: false,
          requiredHostVersion: '0.4.1-alpha.1',
          changelog: [],
        },
      },
      apply: {
        phase: 'idle',
        step: undefined,
        startedAt: undefined,
        finishedAt: undefined,
        targetVersion: undefined,
        updated: [],
        skippedCount: 0,
        error: undefined,
      },
      restartRequired: false,
      pendingVersion: undefined,
    }
  },
}

;(window as unknown as Record<string, unknown>).__uiHarness = {
  ready: new Promise<boolean>((resolve) => {
    setTimeout(() => resolve(true), 80)
  }),
  steps: [
    {
      name: '01-available-light',
      expect: `(() => {
        const text = document.body.innerText;
        const hasRange = text.includes('更新说明（0.8.0 → 0.10.4）');
        const hasAllTags = ['v0.10.4', 'v0.10.3', 'v0.10.2', 'v0.10.1', 'v0.10.0', 'v0.9.1'].every((tag) => text.includes(tag)) && text.includes('DV-ZScore');
        const noInstallNoise = !text.includes('xattr') && !text.includes('Full Changelog');
        const hasList = document.querySelectorAll('ul li').length >= 8;
        const sw = document.querySelector('input[role="switch"]');
        return {
          ok: hasRange && hasAllTags && noInstallNoise && hasList && sw !== null && sw.checked === false && __h.checkNoHorizontalOverflow(),
          detail: 'hasRange=' + hasRange + ' hasAllTags=' + hasAllTags + ' switchOff=' + (sw !== null && sw.checked === false) + ' listItems=' + document.querySelectorAll('ul li').length,
        };
      })()`,
    },
    {
      name: '02-available-dark',
      run: `(() => {
        __h.applyTheme(true);
        return new Promise((r) => setTimeout(r, 40));
      })()`,
      expect: `(() => ({
        ok: __h.checkNoHorizontalOverflow() && document.documentElement.getAttribute('data-theme') === 'dark',
        detail: 'dark overflow=' + !__h.checkNoHorizontalOverflow(),
      }))()`,
    },
    {
      name: '03-host-upgrade',
      run: `(() => {
        __h.applyTheme(false);
        __h.setHostUpgradeScenario();
        return __h.clickCheckNow();
      })()`,
      expect: `(() => {
        const text = document.body.innerText;
        const frameRect = __h.getFrameEl().getBoundingClientRect();
        const noticeEl = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent?.includes('无法增量更新'));
        const downloadLink = [...document.querySelectorAll('a')].find((a) => a.textContent === '前往 GitHub 下载完整安装包');
        const hasNotice = Boolean(noticeEl) && text.includes('0.4.1-alpha.1');
        const hasFeedback = text.includes('已检查，需下载完整安装包');
        const aboveFold = Boolean(
          noticeEl && downloadLink
          && noticeEl.getBoundingClientRect().bottom <= frameRect.bottom + 1
          && downloadLink.getBoundingClientRect().bottom <= frameRect.bottom + 1,
        );
        const cardEl = noticeEl?.closest('div');
        const cardFits = Boolean(cardEl && cardEl.getBoundingClientRect().bottom <= frameRect.bottom + 1);
        const noApplyBtn = ![...document.querySelectorAll('button')].some((b) => b.textContent === '立即更新');
        return {
          ok: hasNotice && hasFeedback && aboveFold && cardFits && noApplyBtn && __h.checkNoHorizontalOverflow(),
          detail: 'hasNotice=' + hasNotice + ' hasFeedback=' + hasFeedback + ' aboveFold=' + aboveFold + ' cardFits=' + cardFits + ' noApplyBtn=' + noApplyBtn,
        };
      })()`,
    },
    {
      name: '04-ready-restart-light',
      run: `(() => {
        __h.applyTheme(false);
        __h.setReadyRestartScenario();
        return __h.clickCheckNow();
      })()`,
      expect: `(() => {
        const text = document.body.innerText;
        const hasReady = text.includes('新版本 0.10.3 已安装就绪') && text.includes('点击重启 dsh-trading 即可生效') && text.includes('侧栏一键重启');
        const hasRange = text.includes('更新说明（0.10.1 → 0.10.3）') && text.includes('v0.10.3') && text.includes('v0.10.2');
        const sw = document.querySelector('input[role="switch"]');
        const restartBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === '重启应用');
        return {
          ok: hasReady && hasRange && sw !== null && sw.checked === true && restartBtn !== undefined && __h.checkNoHorizontalOverflow(),
          detail: 'hasReady=' + hasReady + ' hasRange=' + hasRange + ' restartBtn=' + (restartBtn !== undefined),
        };
      })()`,
    },
    {
      name: '05-ready-restart-dark',
      run: `(() => {
        __h.applyTheme(true);
        return new Promise((r) => setTimeout(r, 40));
      })()`,
      expect: `(() => ({
        ok: __h.checkNoHorizontalOverflow() && document.documentElement.getAttribute('data-theme') === 'dark' && document.body.innerText.includes('新版本 0.10.3 已安装就绪'),
        detail: 'darkReady overflow=' + !__h.checkNoHorizontalOverflow(),
      }))()`,
    },
    {
      name: '06-uptodate-notes',
      run: `(() => {
        __h.applyTheme(false);
        __h.setUpToDateScenario();
        return __h.clickCheckNow();
      })()`,
      expect: `(() => {
        const text = document.body.innerText;
        const ok = text.includes('已是最新版本') && text.includes('当前版本更新说明（0.10.1）') && text.includes('DV-ZScore') && __h.checkNoHorizontalOverflow();
        return {
          ok,
          detail: 'upToDate=' + text.includes('已是最新版本') + ' currentNotes=' + text.includes('当前版本更新说明（0.10.1）'),
        };
      })()`,
    },
    {
      name: '07-action-error',
      run: `(() => {
        __h.applyTheme(false);
        __h.triggerCheckFailure();
        return __h.clickCheckNow();
      })()`,
      expect: `(() => {
        const alert = document.querySelector('[role="alert"]');
        const retryBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === '重试');
        const ok = Boolean(alert && alert.textContent?.includes('GitHub API unreachable') && retryBtn);
        return {
          ok,
          detail: 'alert=' + (alert?.textContent ?? 'none') + ' retry=' + Boolean(retryBtn),
        };
      })()`,
    },
    {
      name: '08-runtime-upgrade-available',
      run: `(() => {
        __h.applyTheme(false);
        __h.setRuntimeUpgradeAvailableScenario();
        const btn = [...document.querySelectorAll('button')].find((el) => el.textContent === '重试' || el.textContent === '检查更新');
        btn?.click();
        return new Promise((r) => setTimeout(r, 60));
      })()`,
      expect: `(() => {
        const text = document.body.innerText;
        const frameRect = __h.getFrameEl().getBoundingClientRect();
        const notice = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent?.includes('含底层宿主升级（0.5.0，约 128 MB）'));
        const applyBtn = [...document.querySelectorAll('button')].find((b) => b.textContent === '立即更新');
        const cardEl = notice?.closest('div');
        const cardFits = Boolean(cardEl && cardEl.getBoundingClientRect().bottom <= frameRect.bottom + 1);
        return {
          ok: Boolean(notice && applyBtn && cardFits && __h.checkNoHorizontalOverflow()),
          detail: 'notice=' + Boolean(notice) + ' applyBtn=' + Boolean(applyBtn) + ' cardFits=' + cardFits + ' hasText=' + text.includes('128 MB'),
        };
      })()`,
    },
    {
      name: '09-runtime-downloading',
      run: `(() => {
        __h.applyTheme(false);
        __h.setRuntimeDownloadingScenario();
        return __h.clickCheckNow();
      })()`,
      expect: `(() => {
        const text = document.body.innerText;
        const bar = document.querySelector('[role="progressbar"]');
        const ok = text.includes('正在下载运行时更新包…') && text.includes('45%（58 MB / 128 MB）') && bar?.getAttribute('aria-valuenow') === '45' && __h.checkNoHorizontalOverflow();
        return {
          ok,
          detail: 'label=' + text.includes('正在下载运行时更新包…') + ' bytes=' + text.includes('45%（58 MB / 128 MB）'),
        };
      })()`,
    },
    {
      name: '10-shell-unsupported-direct-installer',
      run: `(() => {
        __h.applyTheme(false);
        __h.setShellUnsupportedDirectInstallerScenario();
        return new Promise((r) => {
          setTimeout(() => {
            const btn = [...document.querySelectorAll('button')].find((el) => el.textContent === '检查更新');
            btn?.click();
            setTimeout(r, 60);
          }, 1300);
        });
      })()`,
      expect: `(() => {
        const text = document.body.innerText;
        const frameRect = __h.getFrameEl().getBoundingClientRect();
        const notice = [...document.querySelectorAll('[role="status"]')].find((el) => el.textContent?.includes('当前桌面应用壳较旧'));
        const directLink = [...document.querySelectorAll('a')].find((a) => a.textContent === '下载安装包');
        const cardEl = notice?.closest('div');
        const cardFits = Boolean(cardEl && cardEl.getBoundingClientRect().bottom <= frameRect.bottom + 1);
        return {
          ok: Boolean(notice && directLink && directLink.getAttribute('href')?.endsWith('.dmg') && cardFits && __h.checkNoHorizontalOverflow()),
          detail: 'notice=' + Boolean(notice) + ' directLink=' + Boolean(directLink) + ' cardFits=' + cardFits + ' textOk=' + text.includes('之后跨宿主升级即可在应用内自动完成'),
        };
      })()`,
    },
  ],
}
