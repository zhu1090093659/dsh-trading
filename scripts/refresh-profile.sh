#!/usr/bin/env bash
# 刷新任意 trading profile 的 @dshtrading 包副本，并恢复宿主核心包单一实例 dedupe。
#
# 背景（2026-09-01「本轮运行失败 reading 'prepare'」）：
#   profile 自带的 @deepseek-ai/* 影子拷贝（dsh-tools 等）与宿主 dsh CLI 内的同一
#   包是两个模块实例——dsh-tools 的 TOOL_RUNTIME_SCHEDULER 是模块级 Symbol，跨拷贝
#   互不相认。宿主 α3 agent-loop 用 Symbol 读调度器，profile 影子拷贝（α2）提供的
#   实例上读不到 -> 每次工具调用（PTC run_code 尤甚）崩
#   "Cannot read properties of undefined (reading 'prepare')"。
#   纯文本回复不走工具调度，因此「能聊天、一干活就崩」。
#
# 2026-10-09 泛化：此前入口硬编码 trading-web，trading-all / trading-dev 只能照
#   profile-cohort-normalize note 手工复刻（同步 overrides、删副本、install、重挂
#   symlink 四步），漏掉任一步就留下混世代副本或双模块实例。本脚本一次处理任意/多个
#   profile，把四步收成一条命令：install 后**始终**重挂核心包 symlink，不让它成为
#   容易被漏掉的手工步骤。旧入口 scripts/refresh-trading-web-profile.sh 保留为转发
#   shim（外部技能与既有习惯继续可用）。
#
# 2026-10-21 去 CLI 依赖：dsh plugin --profile … install 在本机会挂死（pnpm 打印 Done
#   后 CLI 进程不退出），刷新因此永远走不到重挂那一步。install 这一环改为在 profile
#   目录直接跑 pnpm install——宿主 dsh 的 runProfilePnpm 对 install 也只做
#   `pnpm install`（cwd=profile、继承调用者环境、不加额外参数），语义等价；版本兼容
#   性警告改由紧随其后的 profile-config-preflight 承担。dsh 仍要求存在，因为
#   sync-profile-overrides 从它的 realpath 推导宿主 SDK 根。逃生门：DSH_REFRESH_VIA_CLI=1
#   仍走 dsh plugin install（宿主侧行为正常时用于对照）。
#
# 用法：scripts/refresh-profile.sh [选项] [profile ...]
#   --profile <p>      要刷新的 profile（可重复；与位置参数等价；缺省 trading-web）
#   --package <pkg>    只刷新指定 @dshtrading 包（可重复；缺省 = 全部）
#   --dsh-home <dir>   profile 所在 home（缺省 $DSH_HOME 或 ~/.dsh-trading）
#   --host-root <dir>  宿主核心包目录（缺省 $DSH_TRADING_HOST_ROOT，再缺省 Homebrew dsh）
#   -h, --help         打印本帮助
#   位置参数一律是 profile 名；「只刷某个包」用 --package。旧脚本的位置参数是包名，
#   由 shim 翻译，语义不变。
# 前置：先在仓库跑 pnpm build。脚本会停掉目标 profile 的运行中实例。

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DEFAULT_HOST_ROOT="/opt/homebrew/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai"
# 核心包单一实例归一改为运行期动态扫描（与 desktop/mygo/internal/cohort/cohort.go 同契约），
# 不再维护静态 CORE_PKGS 列表，自动覆盖 cordis、cordis-plugin-loader 与后续新增宿主包。

usage() {
  cat <<'USAGE'
用法：scripts/refresh-profile.sh [选项] [profile ...]

  --profile <p>      要刷新的 profile（可重复；与位置参数等价；缺省 trading-web）
  --package <pkg>    只刷新指定 @dshtrading 包（可重复；缺省 = 全部）
  --dsh-home <dir>   profile 所在 home（缺省 $DSH_HOME 或 ~/.dsh-trading）
  --host-root <dir>  宿主核心包目录（缺省 $DSH_TRADING_HOST_ROOT 或 Homebrew dsh）
  -h, --help         本帮助

位置参数一律是 profile 名；「只刷某个包」用 --package。
旧入口 scripts/refresh-trading-web-profile.sh 是转发 shim，其位置参数仍是包名。
前置：先在仓库跑 pnpm build；脚本会停掉目标 profile 的运行中实例。
USAGE
}

DH_FLAG=""
HOST_ROOT_FLAG=""
PROFILES=()
PKGS=()
while [ $# -gt 0 ]; do
  case "$1" in
    --profile) [ -n "${2:-}" ] || { echo "缺少 --profile 的值" >&2; exit 1; }; PROFILES+=("$2"); shift 2 ;;
    --profile=*) [ -n "${1#--profile=}" ] || { echo "缺少 --profile 的值" >&2; exit 1; }; PROFILES+=("${1#--profile=}"); shift ;;
    --package) [ -n "${2:-}" ] || { echo "缺少 --package 的值" >&2; exit 1; }; PKGS+=("$2"); shift 2 ;;
    --package=*) [ -n "${1#--package=}" ] || { echo "缺少 --package 的值" >&2; exit 1; }; PKGS+=("${1#--package=}"); shift ;;
    --dsh-home) [ -n "${2:-}" ] || { echo "缺少 --dsh-home 的值" >&2; exit 1; }; DH_FLAG="$2"; shift 2 ;;
    --dsh-home=*) [ -n "${1#--dsh-home=}" ] || { echo "缺少 --dsh-home 的值" >&2; exit 1; }; DH_FLAG="${1#--dsh-home=}"; shift ;;
    --host-root) [ -n "${2:-}" ] || { echo "缺少 --host-root 的值" >&2; exit 1; }; HOST_ROOT_FLAG="$2"; shift 2 ;;
    --host-root=*) [ -n "${1#--host-root=}" ] || { echo "缺少 --host-root 的值" >&2; exit 1; }; HOST_ROOT_FLAG="${1#--host-root=}"; shift ;;
    -h|--help) usage; exit 0 ;;
    -*) echo "未知选项：$1" >&2; usage >&2; exit 1 ;;
    *) PROFILES+=("$1"); shift ;;
  esac
done

[ "${#PROFILES[@]}" -gt 0 ] || PROFILES=(trading-web)
HOST_ROOT="${HOST_ROOT_FLAG:-${DSH_TRADING_HOST_ROOT:-$DEFAULT_HOST_ROOT}}"

# dsh-trading 独立 home（2026-09-08 DSH_HOME 分离）；--dsh-home > 环境 DSH_HOME > 缺省。
export DSH_HOME="${DH_FLAG:-${DSH_HOME:-$HOME/.dsh-trading}}"

# 守卫（2026-10-01 实测踩中）：agent 会话会继承**宿主实例**的 DSH_HOME
# （~/.dsh + DSH_PROFILE=desktop）。那种情况下这里的缺省回落拿到的是宿主 home，
# 本脚本就会在另一个 home 里刷新同名 profile。破坏性脚本不该在这种歧义下继续。
if [ "$DSH_HOME" = "$HOME/.dsh" ]; then
  echo "拒绝执行：DSH_HOME 指向宿主 dsh home（${DSH_HOME}），不是 trading home。" >&2
  echo "本项目一律用 ~/.dsh-trading；请显式设置 DSH_HOME=$HOME/.dsh-trading 后重试。" >&2
  exit 2
fi

# 参数校验先于环境前提：目标 profile 不存在属于调用方错误，必须在「本机有没有 dsh」
# 之前给出结论。此前 dsh 检查在前，CI（无 dsh）上不存在的 profile 会报「找不到 dsh」，
# 掩盖真正的错误；2026-10-09 的 refresh-profile.test.mjs 在 CI 上据此判红。
for p in "${PROFILES[@]}"; do
  [ -f "$DSH_HOME/profiles/$p/package.json" ] || { echo "profile 不存在：$DSH_HOME/profiles/$p" >&2; exit 1; }
done
command -v pnpm >/dev/null 2>&1 || { echo "找不到 pnpm 可执行文件（刷新依赖 pnpm install）" >&2; exit 1; }
# dsh 只用于推导宿主 SDK 根（sync-profile-overrides 与宿主 symlink 重挂都从它的 realpath 取 <dsh>/node_modules），
# 不再是安装这一环的执行者——见文件头 2026-10-21 段。
command -v dsh >/dev/null 2>&1 || { echo "找不到 dsh 可执行文件（宿主 SDK 根从它的 realpath 推导）" >&2; exit 1; }

if [ -z "$HOST_ROOT_FLAG" ] && [ -z "${DSH_TRADING_HOST_ROOT:-}" ]; then
  AUTO_HOST_ROOT="$(node -e '
    const fs = require("node:fs"), path = require("node:path");
    try {
      const real = fs.realpathSync(process.argv[1]);
      const m = real.match(/^(.+)\/(?:bin|lib)\//);
      if (m) {
        const candidate = path.join(m[1], "node_modules", "@deepseek-ai");
        if (fs.existsSync(candidate)) process.stdout.write(candidate);
      }
    } catch {}
  ' "$(command -v dsh)")"
  if [ -n "$AUTO_HOST_ROOT" ]; then
    HOST_ROOT="$AUTO_HOST_ROOT"
  fi
fi

echo "== 同步 profile overrides（幂等追加，修闭包缺口；只增行不删活包）=="
for p in "${PROFILES[@]}"; do
  node "$SCRIPT_DIR/sync-profile-overrides.mjs" --profile "$p" --dsh-home "$DSH_HOME"
done

echo "== Profile 配置预检（死路径/身份漂移/闭包缺口，失败即中止）=="
# 版本漂移由紧随其后的删副本 + 重装消除，故预检对它只告警不中止。
"$SCRIPT_DIR/profile-config-preflight.sh" --allow-version-drift "${PROFILES[@]}"

echo "== 刷新 @dshtrading 包副本 =="
for p in "${PROFILES[@]}"; do
  PROFILE="$DSH_HOME/profiles/$p"
  echo "-- $p --"
  echo "   停止运行中的 $p 实例"
  # 只杀真正在跑该 profile 的宿主，绝不误杀刷新器自身：泛化后本脚本命令行里
  # 就可能含 "--profile <p>"，裸 pgrep -f "profile <p>" 会匹配到自己并自杀。
  killed_pids=()
  while IFS= read -r pid; do
    [ -n "$pid" ] || continue
    cmd="$(ps -o command= -p "$pid" 2>/dev/null || true)"
    case "$cmd" in
      *refresh-profile.sh*|*refresh-trading-web-profile.sh*) continue ;;
    esac
    if kill "$pid" 2>/dev/null; then
      killed_pids+=("$pid")
    fi
  done < <(pgrep -f "profile $p" || true)
  if [ "${#killed_pids[@]}" -gt 0 ]; then
    # Condition-poll signaled PIDs up to 1s instead of unconditionally sleeping when no host was running.
    for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      still_alive=0
      for pid in "${killed_pids[@]}"; do
        if kill -0 "$pid" 2>/dev/null; then
          still_alive=1
          break
        fi
      done
      [ "$still_alive" -eq 0 ] && break
      sleep 0.05
    done
  fi
  if [ "${#PKGS[@]}" -gt 0 ]; then
    for pkg in "${PKGS[@]}"; do rm -rf "$PROFILE/node_modules/@dshtrading/$pkg"; done
  else
    rm -rf "$PROFILE"/node_modules/@dshtrading/*
  fi
  if [ "${DSH_REFRESH_VIA_CLI:-0}" = "1" ]; then
    dsh plugin --profile "$p" install
  else
    ( cd "$PROFILE" && pnpm install ) || { echo "pnpm install 失败：$PROFILE" >&2; exit 1; }
  fi
done

echo "== 恢复宿主核心包单一实例 symlink（pnpm install 会重新物化影子拷贝，必须重挂）=="
# 动态递归扫描（最大深度 6，不跟随非 @deepseek-ai 符号链接，对齐 desktop/mygo/internal/cohort/cohort.go）：
# 凡宿主 $HOST_ROOT/<pkg>/package.json 存在的 @deepseek-ai/* 实体目录或陈旧 symlink 一律重挂。
for p in "${PROFILES[@]}"; do
  PROFILE="$DSH_HOME/profiles/$p"
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [profileName, profileDir, hostRoot] = process.argv.slice(1);
    const SCOPE = "@deepseek-ai";
    const MAX_DEPTH = 6;
    const nmRoot = path.join(profileDir, "node_modules");
    if (!fs.existsSync(nmRoot) || !fs.existsSync(hostRoot)) process.exit(0);
    let realHostRoot;
    try { realHostRoot = fs.realpathSync(hostRoot); } catch { process.exit(0); }
    const isFile = p => { try { return fs.statSync(p).isFile(); } catch { return false; } };
    const isDir = p => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
    const sameResolved = (a, b) => {
      try { return fs.realpathSync(a) === fs.realpathSync(b); } catch { return false; }
    };
    const walk = (root, depth) => {
      if (depth > MAX_DEPTH) return;
      let realRoot;
      try { realRoot = fs.realpathSync(root); } catch { return; }
      if (realRoot === realHostRoot || realRoot.startsWith(realHostRoot + path.sep)) return;
      let entries;
      try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { return; }
      for (const entry of entries) {
        const full = path.join(root, entry.name);
        if (entry.name === SCOPE) {
          let pkgs;
          try { pkgs = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
          for (const pkg of pkgs) {
            if (!pkg.isDirectory() && !pkg.isSymbolicLink()) continue;
            const shadow = path.join(full, pkg.name);
            const target = path.join(hostRoot, pkg.name);
            if (!isFile(path.join(target, "package.json")) || sameResolved(shadow, target)) continue;
            fs.rmSync(shadow, { recursive: true, force: true });
            fs.symlinkSync(target, shadow);
            console.log(`  linked: [${profileName}] ${path.relative(nmRoot, shadow)} -> host/${pkg.name}`);
          }
          continue;
        }
        if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
        if (entry.name.startsWith("@")) {
          let scoped;
          try { scoped = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
          for (const child of scoped) {
            if (child.isDirectory() && !child.isSymbolicLink()) {
              const nested = path.join(full, child.name, "node_modules");
              if (isDir(nested)) walk(nested, depth + 1);
            }
          }
          continue;
        }
        const nested = path.join(full, "node_modules");
        if (isDir(nested)) walk(nested, depth + 1);
      }
    };
    walk(nmRoot, 0);
  ' "$p" "$PROFILE" "$HOST_ROOT"
done

echo "== 完成（共 ${#PROFILES[@]} 个 profile：${PROFILES[*]}）=="
echo "   启动实例：cd <你的工作目录> && dsh-trading --profile <profile>"
echo "   trading-web 缺省 8888，可用 --no-open 不自动开浏览器；token 每次重启轮换，从启动日志取新值。"
