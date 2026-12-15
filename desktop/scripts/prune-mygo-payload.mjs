#!/usr/bin/env node
'use strict';

/** Trim a staged mygo payload to the one platform the build ships. */

import fs from 'node:fs';
import path from 'node:path';
import { desktopDir, errMsg, human, isEntryPoint, readJson, sizeOf } from './_lib.mjs';

const defaultRoot = path.join(desktopDir, 'mygo', 'resources', 'runtime');

export { human };
export const PRUNED_TREES = ['host', 'profile-trading'];
export const PLATFORM_TAGS = ['darwin-arm64', 'darwin-x64', 'win32-arm64', 'win32-x64'];
export const RULES = Object.freeze(['platform-packages', 'unused-dsh-builtins', 'source-maps']);

/**
 * Unused DSH built-in packages disabled by @dshtrading/base + @dshtrading/gui or
 * excluded by dsh-trading-builtin-policy (zero active static runtime importers).
 * Excludes statically imported @deepseek-ai/dsh-device-hub (authentication-token),
 * @deepseek-ai/dsh-schedule (tool-schedule), @deepseek-ai/dsh-user-questions
 * (tool-ask-user / sdk-jsonrpc-server), @deepseek-ai/dsh-ptc-runtime-node (kept
 * for dsh-trading-tool-batch), and @deepseek-ai/dsh-computer-use (kept for
 * desktop profile-trading native CUA driver).
 */
export const UNUSED_DSH_BUILTIN_PACKAGES = Object.freeze([
  // Category 1: disabled dsh-base & dsh-web-app built-in rows
  '@deepseek-ai/dsh-client-ui-schedule',
  '@deepseek-ai/dsh-harness-dev-context',
  '@deepseek-ai/dsh-action-cards',
  '@deepseek-ai/dsh-client-ui-action-cards',
  '@deepseek-ai/dsh-creation-recommendations',
  '@deepseek-ai/dsh-client-ui-creation-recommendations',
  '@deepseek-ai/dsh-plugin-recommendations',
  '@deepseek-ai/dsh-client-ui-plugin-recommendations',
  '@deepseek-ai/dsh-client-ui-entry-customization',
  '@deepseek-ai/dsh-cordis-host-runner',
  '@deepseek-ai/dsh-cordis-client-runner',
  '@deepseek-ai/dsh-client-ui-cordis',
  '@deepseek-ai/dsh-client-ui-brand-official',
  '@deepseek-ai/dsh-deepseek-chat-import',
  '@deepseek-ai/dsh-api-terminal-controller',
  '@deepseek-ai/dsh-client-ui-sidebar-terminal',
  '@deepseek-ai/dsh-shared-texture',
  '@deepseek-ai/dsh-host-open-in-app',
  '@deepseek-ai/dsh-client-ui-open-in-app',
  '@deepseek-ai/dsh-workspace-changes',
  '@deepseek-ai/dsh-client-ui-deliverables',
  '@deepseek-ai/dsh-deliverable-file-references',
  '@deepseek-ai/dsh-agent-team',
  '@deepseek-ai/dsh-tool-agent-team',
  '@deepseek-ai/dsh-client-ui-agent-team',
  '@deepseek-ai/dsh-workflow-ptc',
  '@deepseek-ai/dsh-tool-workflow',
  '@deepseek-ai/dsh-client-ui-workflow-run',
  '@deepseek-ai/dsh-plan-mode',
  '@deepseek-ai/dsh-client-ui-plan',
  '@deepseek-ai/dsh-goal',
  '@deepseek-ai/dsh-goal-round-driver',
  '@deepseek-ai/dsh-command-goal',
  '@deepseek-ai/dsh-tool-goal',
  '@deepseek-ai/dsh-client-ui-goal',
  '@deepseek-ai/dsh-client-ui-user-questions',
  '@deepseek-ai/dsh-otel',
  '@deepseek-ai/dsh-session-telemetry-otel',
  '@deepseek-ai/dsh-message-feedback',
  '@deepseek-ai/dsh-client-ui-message-feedback',
  '@deepseek-ai/dsh-command-feedback',
  '@deepseek-ai/dsh-session-log-deepseek',
  '@deepseek-ai/dsh-client-ui-settings-session-log',
  '@deepseek-ai/dsh-plugin-package-inventory-deepseek',
  '@deepseek-ai/dsh-client-remote-connection',
  '@deepseek-ai/dsh-client-ui-device-info',
  '@deepseek-ai/dsh-cli-account',
  '@deepseek-ai/dsh-upstream-skills',
  '@deepseek-ai/dsh-mcp-account',
  '@deepseek-ai/dsh-client-ui-connector-account',
  '@deepseek-ai/dsh-host-product-telemetry-otel',
  '@deepseek-ai/dsh-client-product-analytics',
  '@deepseek-ai/dsh-client-ui-sidebar-browser',
  // Category 2: excluded official optional bundles & dedicated subpackages
  '@deepseek-ai/dsh-cua-bundle',
  '@deepseek-ai/dsh-cua',
  '@deepseek-ai/dsh-cua-macos',
  '@deepseek-ai/dsh-cua-windows',
  '@deepseek-ai/dsh-cua-animations',
  '@deepseek-ai/dsh-app-cast',
  '@deepseek-ai/dsh-frame-forwarding',
  '@deepseek-ai/dsh-cua-mcp',
  '@deepseek-ai/dsh-office-frame-forwarding-bundle',
  '@deepseek-ai/dsh-client-ui-office-frame-forwarding',
  '@deepseek-ai/dsh-experimental-auto-review',
  '@deepseek-ai/dsh-session-auto-resume',
  '@deepseek-ai/dsh-experimental-forge-bundle',
  '@deepseek-ai/dsh-experimental-forge',
  '@deepseek-ai/dsh-experimental-forge-github',
  '@deepseek-ai/dsh-forge-gitlab',
  '@deepseek-ai/dsh-experimental-forge-session',
  '@deepseek-ai/dsh-experimental-client-ui-forge',
  '@deepseek-ai/dsh-experimental-worktree',
  '@deepseek-ai/dsh-experimental-tool-worktree',
  '@deepseek-ai/dsh-experimental-badge-skill-bundle',
  '@deepseek-ai/dsh-skill-badge',
  '@deepseek-ai/dsh-experimental-terminal-bundle',
  '@deepseek-ai/dsh-terminal-panel',
  '@deepseek-ai/dsh-experimental-inspector-profile',
  '@deepseek-ai/dsh-experimental-inspector',
  '@deepseek-ai/dsh-experimental-session-inspector',
  '@deepseek-ai/dsh-experimental-client-ui-stats',
  '@deepseek-ai/dsh-client-ui-slot-inspector',
  '@deepseek-ai/dsh-experimental-liveshare',
  '@deepseek-ai/dsh-experimental-plugin-market-bundle',
  '@deepseek-ai/dsh-plugin-market',
  '@deepseek-ai/dsh-client-ui-plugin-market',
  '@deepseek-ai/dsh-experimental-ralph-bundle',
  '@deepseek-ai/dsh-tool-ralph',
  '@deepseek-ai/dsh-client-ui-connectors',
  '@deepseek-ai/dsh-client-ui-exec-host',
]);
const UNUSED_DSH_BUILTIN_SET = new Set(UNUSED_DSH_BUILTIN_PACKAGES);

export const PLATFORM_PACKAGES = Object.freeze({
  '@deepseek-ai/libreoffice-kit-darwin-arm64': 'darwin-arm64',
  '@deepseek-ai/libreoffice-kit-darwin-x64': 'darwin-x64',
  '@deepseek-ai/libreoffice-kit-win32-arm64': 'win32-arm64',
  '@deepseek-ai/libreoffice-kit-win32-x64': 'win32-x64',
  '@img/sharp-darwin-arm64': 'darwin-arm64',
  '@img/sharp-darwin-x64': 'darwin-x64',
  '@img/sharp-libvips-darwin-arm64': 'darwin-arm64',
  '@img/sharp-libvips-darwin-x64': 'darwin-x64',
  '@img/sharp-win32-arm64': 'win32-arm64',
  '@img/sharp-win32-x64': 'win32-x64',
  'sherpa-onnx-darwin-arm64': 'darwin-arm64',
  'sherpa-onnx-darwin-x64': 'darwin-x64',
  'sherpa-onnx-win-x64': 'win32-x64',
  '@koromix/koffi-darwin-arm64': 'darwin-arm64',
  '@koromix/koffi-darwin-x64': 'darwin-x64',
  '@koromix/koffi-win32-arm64': 'win32-arm64',
  '@koromix/koffi-win32-x64': 'win32-x64',
  '@vscode/ripgrep-darwin-arm64': 'darwin-arm64',
  '@vscode/ripgrep-darwin-x64': 'darwin-x64',
  '@vscode/ripgrep-win32-arm64': 'win32-arm64',
  '@vscode/ripgrep-win32-x64': 'win32-x64',
  'node-addon-require-builtin-darwin-arm64': 'darwin-arm64',
  'node-addon-require-builtin-darwin-x64': 'darwin-x64',
  'node-addon-require-builtin-win32-arm64-msvc': 'win32-arm64',
  'node-addon-require-builtin-win32-x64-msvc': 'win32-x64',
  '@deepseek-ai/node-addon-system-darwin-arm64': 'darwin-arm64',
  '@deepseek-ai/node-addon-system-darwin-x64': 'darwin-x64',
  '@trycua/cua-driver-darwin-arm64': 'darwin-arm64',
  '@trycua/cua-driver-darwin-x64': 'darwin-x64',
  '@trycua/cua-driver-win32-arm64-msvc': 'win32-arm64',
  '@trycua/cua-driver-win32-x64-msvc': 'win32-x64',
  '@tencent-qqmail/agently-cli-darwin-arm64': 'darwin-arm64',
  '@tencent-qqmail/agently-cli-darwin-x64': 'darwin-x64',
  '@tencent-qqmail/agently-cli-win32-arm64': 'win32-arm64',
  '@tencent-qqmail/agently-cli-win32-x64': 'win32-x64',
  '@ubjs/node-darwin-arm64': 'darwin-arm64',
  '@ubjs/node-darwin-x64': 'darwin-x64',
  '@ubjs/node-win32-arm64-msvc': 'win32-arm64',
  '@ubjs/node-win32-x64-msvc': 'win32-x64',
  '@deepseek-ai/dsh-cua-macos': ['darwin-arm64', 'darwin-x64'],
  '@deepseek-ai/dsh-cua-windows': ['win32-arm64', 'win32-x64'],
});

const TARGET_KEEP = Object.freeze({
  'darwin-arm64': ['darwin-arm64'], 'darwin-x64': ['darwin-x64'], 'darwin-amd64': ['darwin-x64'],
  'darwin-universal': ['darwin-arm64', 'darwin-x64'], universal: ['darwin-arm64', 'darwin-x64'],
  'win32-arm64': ['win32-arm64'], 'win32-x64': ['win32-x64'], 'windows-amd64': ['win32-x64'],
});

const tagsOf = (spec) => (Array.isArray(spec) ? spec : [spec]);
const tagParts = (tag) => { const s = tag.lastIndexOf('-'); return { os: tag.slice(0, s), cpu: tag.slice(s + 1) }; };
const declared = (v) => (Array.isArray(v) && v.length > 0 ? v : null);
const readManifest = (dir) => { try { return readJson(path.join(dir, 'package.json')); } catch { return null; } };
const isDirectory = (target) => { try { return fs.statSync(target).isDirectory(); } catch { return false; } };

export function keepTags(platform) {
  const key = String(platform).trim().toLowerCase().replace(/\//g, '-');
  const tags = TARGET_KEEP[key];
  if (tags === undefined) {
    throw new Error(`no prune rule for platform "${platform}": known targets are ${Object.keys(TARGET_KEEP).join(', ')} (pass --keep-all-platforms to stage every platform)`);
  }
  return [...tags].sort();
}

function servesTag(manifest, tag) {
  const { os, cpu } = tagParts(tag);
  const osList = declared(manifest.os), cpuList = declared(manifest.cpu);
  return (osList === null || osList.includes(os)) && (cpuList === null || cpuList.includes(cpu));
}

function pinnedTag(manifest) {
  const osList = declared(manifest.os), cpuList = declared(manifest.cpu);
  return osList !== null && cpuList !== null && osList.length === 1 && cpuList.length === 1 ? `${osList[0]}-${cpuList[0]}` : null;
}

function packagesIn(nodeModules) {
  const found = [];
  for (const entry of fs.readdirSync(nodeModules)) {
    if (entry.startsWith('.')) continue;
    const first = path.join(nodeModules, entry);
    if (!isDirectory(first)) continue;
    if (entry.startsWith('@') && !fs.lstatSync(first).isSymbolicLink()) {
      for (const name of fs.readdirSync(first)) {
        const dir = path.join(first, name);
        if (isDirectory(dir)) found.push({ name: `${entry}/${name}`, dir, symlink: fs.lstatSync(dir).isSymbolicLink() });
      }
      continue;
    }
    found.push({ name: entry, dir: first, symlink: fs.lstatSync(first).isSymbolicLink() });
  }
  return found;
}

function collectPackages(base, into, depth = 0) {
  if (depth > 6) return;
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(base, entry.name);
    if (entry.name !== 'node_modules') { collectPackages(dir, into, depth + 1); continue; }
    for (const found of packagesIn(dir)) {
      into.push({ ...found, manifest: found.symlink ? null : readManifest(found.dir) });
      if (!found.symlink) collectPackages(found.dir, into, depth + 1);
    }
  }
}

function collectSourceMaps(base, into, skippedDirs = new Set()) {
  for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
    const file = path.join(base, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) { if (!skippedDirs.has(path.resolve(file))) collectSourceMaps(file, into, skippedDirs); continue; }
    if (entry.isFile() && entry.name.endsWith('.map')) into.push({ file, bytes: fs.lstatSync(file).size });
  }
}

function assertSafeName(name) {
  if (typeof name !== 'string' || name === '' || name.includes('\\') || name.includes('..')) {
    throw new Error('the package table holds an unusable name: ' + JSON.stringify(name));
  }
  const parts = name.split('/');
  if (parts.length > 2 || (parts.length === 2 && !parts[0].startsWith('@'))) {
    throw new Error('the package table holds a name that is not a package name: ' + JSON.stringify(name));
  }
}

function insideRoot(root, target) {
  const resolvedRoot = path.resolve(root) + path.sep, resolved = path.resolve(target);
  if (!resolved.startsWith(resolvedRoot)) throw new Error('refusing to remove ' + resolved + ': it is outside ' + path.resolve(root));
  return resolved;
}

export function plan(options) {
  const root = path.resolve(options.root ?? defaultRoot);
  const rules = options.rules ?? RULES;
  const keep = keepTags(options.platform), keepSet = new Set(keep);
  for (const rule of rules) if (!RULES.includes(rule)) throw new Error(`unknown prune rule "${rule}": known rules are ${RULES.join(', ')}`);
  if (!fs.existsSync(root)) throw new Error('no staged payload at ' + root);

  const report = {
    root, target: String(options.platform).trim().toLowerCase().replace(/\//g, '-'), keep, rules: [...rules],
    removed: [], kept: [], mappedAbsent: [], unmapped: [], sourceMaps: { count: 0, bytes: 0 },
    outOfScope: [], problems: [], totals: { entries: 0, bytes: 0 },
  };
  const packages = [];
  for (const tree of PRUNED_TREES) {
    const base = path.join(root, tree);
    if (!fs.existsSync(base)) throw new Error(`the staged payload at ${root} has no ${tree}/`);
    collectPackages(base, packages);
  }
  const present = new Map();
  for (const pkg of packages) present.set(pkg.name, [...(present.get(pkg.name) ?? []), pkg]);

  for (const [name, entries] of present) {
    const spec = PLATFORM_PACKAGES[name], tags = spec === undefined ? undefined : tagsOf(spec);
    const unusedBuiltin = UNUSED_DSH_BUILTIN_SET.has(name);
    if (tags !== undefined || unusedBuiltin) assertSafeName(name);
    for (const pkg of entries) {
      const rel = path.relative(root, pkg.dir);
      const inHostTree = rel.startsWith('host' + path.sep) || rel.startsWith('host/');
      if (pkg.symlink) {
        report.problems.push({ kind: 'symlink', detail: `${name} at ${rel} is a symlink: the payload must stay on pnpm's hoisted layout (desktop/runtime/host/pnpm-workspace.yaml nodeLinker: hoisted)` });
        continue;
      }
      const manifest = pkg.manifest ?? {}, pinned = pinnedTag(manifest), label = tags?.join(',');
      if (tags !== undefined && pinned !== null && (tags.length !== 1 || pinned !== tags[0])) {
        report.problems.push({ kind: 'table', detail: `${name} is listed as ${label} but its package.json pins ${pinned}` });
      }
      if (tags !== undefined && pinned === null && !tags.every((t) => servesTag(manifest, t))) {
        report.problems.push({ kind: 'table', detail: `${name} is listed as ${label} but its package.json does not declare all mapped platforms` });
      }
      if (tags === undefined) {
        if (!keep.every((c) => servesTag(manifest, c))) {
          report.unmapped.push({ name, path: rel, os: declared(manifest.os), cpu: declared(manifest.cpu) });
          report.problems.push({ kind: 'unmapped', detail: `${rel} declines the target platform (os ${JSON.stringify(declared(manifest.os))}, cpu ${JSON.stringify(declared(manifest.cpu))}) but has no entry in PLATFORM_PACKAGES` });
          continue;
        }
        if (unusedBuiltin && inHostTree && rules.includes('unused-dsh-builtins')) {
          report.removed.push({ name, platform: null, path: rel, bytes: sizeOf(pkg.dir), rule: 'unused-dsh-builtins' });
          continue;
        }
        report.kept.push({ name, platform: null, path: rel, bytes: null });
        continue;
      }
      const entry = { name, platform: label, path: rel, bytes: sizeOf(pkg.dir) };
      if (!tags.some((t) => keepSet.has(t))) {
        if (rules.includes('platform-packages')) report.removed.push({ ...entry, rule: 'platform-packages' });
        else report.kept.push({ ...entry, stayed: true });
      } else if (unusedBuiltin && inHostTree && rules.includes('unused-dsh-builtins')) {
        report.removed.push({ ...entry, rule: 'unused-dsh-builtins' });
      } else {
        report.kept.push(entry);
      }
    }
  }
  for (const name of Object.keys(PLATFORM_PACKAGES)) {
    if (!present.has(name)) report.mappedAbsent.push({ name, platform: tagsOf(PLATFORM_PACKAGES[name]).join(',') });
  }
  if (rules.includes('source-maps')) {
    const removedDirs = new Set(
      report.removed
        .filter((i) => i.rule === 'platform-packages' || i.rule === 'unused-dsh-builtins')
        .map((i) => path.resolve(root, i.path)),
    );
    const maps = [];
    for (const tree of PRUNED_TREES) collectSourceMaps(path.join(root, tree), maps, removedDirs);
    report.sourceMaps.count = maps.length;
    report.sourceMaps.bytes = maps.reduce((s, m) => s + m.bytes, 0);
    for (const m of maps) {
      const rel = path.relative(root, m.file);
      report.removed.push({ name: rel, platform: null, path: rel, bytes: m.bytes, rule: 'source-maps' });
    }
  }
  const outside = [];
  for (const entry of fs.readdirSync(root)) {
    if (PRUNED_TREES.includes(entry)) continue;
    const dir = path.join(root, entry);
    if (fs.lstatSync(dir).isDirectory()) collectPackages(dir, outside);
  }
  for (const pkg of outside) {
    if (pkg.symlink) continue;
    const manifest = pkg.manifest ?? {};
    if (keep.every((t) => servesTag(manifest, t))) continue;
    report.outOfScope.push({ name: pkg.name, platform: pinnedTag(manifest), path: path.relative(root, pkg.dir), bytes: sizeOf(pkg.dir) });
  }
  report.removed.sort((a, b) => a.path.localeCompare(b.path));
  report.totals.entries = report.removed.length;
  report.totals.bytes = report.removed.reduce((s, i) => s + i.bytes, 0);
  return report;
}

export function apply(report) {
  for (const item of report.removed) {
    const target = insideRoot(report.root, path.join(report.root, item.path));
    const stat = fs.lstatSync(target);
    fs.rmSync(target, { recursive: stat.isDirectory(), force: false });
    if (fs.existsSync(target)) throw new Error('removal left ' + target + ' behind');
    if (item.rule !== 'platform-packages' && item.rule !== 'unused-dsh-builtins') continue;
    const parent = path.dirname(target);
    if (path.basename(parent).startsWith('@') && fs.readdirSync(parent).length === 0) fs.rmdirSync(parent);
  }
  return report;
}

export function formatLines(report) {
  const lines = [`target ${report.target} keeps ${report.keep.join(' + ')}`];
  if (report.rules.length === 0) {
    lines.push('no rule selected: every platform stays (--keep-all-platforms)');
  } else {
    const pkgs = report.removed.filter((i) => i.rule === 'platform-packages');
    lines.push(`platform packages: ${Object.keys(PLATFORM_PACKAGES).length} mapped, ${pkgs.length} removed (${human(pkgs.reduce((s, i) => s + i.bytes, 0))}), ${report.kept.filter((i) => i.platform !== null).length} kept, ${report.mappedAbsent.length} absent from this payload`);
    for (const item of pkgs) lines.push(`  ${item.path}  ${human(item.bytes)}  (${item.platform})`);
    if (report.rules.includes('unused-dsh-builtins')) {
      const unused = report.removed.filter((i) => i.rule === 'unused-dsh-builtins');
      lines.push(`unused DSH builtins: ${UNUSED_DSH_BUILTIN_PACKAGES.length} mapped, ${unused.length} removed (${human(unused.reduce((s, i) => s + i.bytes, 0))})`);
    }
    if (report.rules.includes('source-maps')) {
      lines.push(`source maps: ${report.sourceMaps.count}${report.sourceMaps.count === 1 ? ' file, ' : ' files, '}${human(report.sourceMaps.bytes)}`);
    }
  }
  if (report.outOfScope.length > 0) {
    lines.push(`out of scope: node/ holds ${report.outOfScope.length} more per-platform packages (${human(report.outOfScope.reduce((s, i) => s + i.bytes, 0))}), shipped whole`);
  }
  for (const problem of report.problems) lines.push(`problem (${problem.kind}): ${problem.detail}`);
  lines.push((report.totals.entries === 0 ? 'nothing removed' : `removed ${human(report.totals.bytes)} in ${report.totals.entries} entries`) + '; the source payload is untouched');
  return lines;
}

export function prune(options) {
  const report = plan(options);
  for (const line of formatLines(report)) console.log('[prune-mygo-payload] ' + line);
  if (report.problems.length > 0) {
    const error = new Error(`the package table and the payload disagree (${report.problems.length} problem(s)); nothing was removed`);
    error.report = report;
    throw error;
  }
  if (options.apply !== false) apply(report);
  return report;
}

function parseArgs(argv) {
  const options = { root: defaultRoot, rules: [...RULES], apply: true, platform: undefined, report: undefined, verbose: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === '--dry-run') options.apply = false;
    else if (flag === '--keep-all-platforms') options.rules = [];
    else if (flag === '--verbose') options.verbose = true;
    else if (flag === '--platform' || flag === '--root' || flag === '--rules' || flag === '--report') {
      const val = argv[i + 1];
      if (val === undefined) throw new Error(flag + ' needs a value');
      if (flag === '--platform') options.platform = val;
      else if (flag === '--root') options.root = path.resolve(val);
      else if (flag === '--report') options.report = path.resolve(val);
      else options.rules = val.split(',').map((r) => r.trim()).filter(Boolean);
      i += 1;
    } else throw new Error('unknown flag ' + flag);
  }
  if (options.platform === undefined) throw new Error('--platform is required (for example --platform darwin-arm64)');
  return options;
}

if (isEntryPoint(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2));
    const report = prune(options);
    if (options.report !== undefined) {
      fs.writeFileSync(options.report, JSON.stringify(report, null, 2) + '\n');
      console.log('[prune-mygo-payload] report: ' + options.report);
    }
    if (options.verbose) {
      for (const item of report.removed) console.log(`[prune-mygo-payload]   ${item.rule}  ${item.path}  ${human(item.bytes)}`);
    }
    if (!options.apply) console.log('[prune-mygo-payload] dry run: nothing was removed');
  } catch (error) {
    console.error('[prune-mygo-payload] ' + errMsg(error));
    process.exitCode = 1;
  }
}
