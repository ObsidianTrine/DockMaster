#!/usr/bin/env node
// claude-dispatch.mjs — 机器级（用户级）写类工具 dispatcher：注册一次，全项目生效。
//
// 动机与 policy-dispatch.mjs 相同，只是换到 Edit/Write 这条线：项目级
// `.claude/settings.json` 才是守卫的常规注册点，但「拷 .dockmaster 忘了拷 .claude」是真实
// 事故（守卫静默失效）。本脚本装到 ~/.dockmaster/hooks/ 并由用户级 settings 注册一次，
// 此后**任意项目只要带着 .dockmaster/ 就自动受保护**，不再依赖用户记得拷 .claude。
//
// 工作方式：
//   1. 读 PreToolUse 事件（stdin JSON）；
//   2. 从事件 cwd（缺失回落进程 cwd）向上找最近带 .dockmaster/scripts/policy.mjs 的目录；
//      找不到就从被改文件所在目录再找一次；都没有 = 非工具链项目，直通 exit 0；
//   3. 该项目自己的 .claude/settings.json 已经覆盖本次工具时 → exit 0 让位，避免
//      双跑（双跑会产生两条审计、两倍延迟）；
//   4. 否则把原始事件原样转交给该项目的 .dockmaster/hooks/guard-base.mjs，
//      透传 exit code 与 stderr——模型看到的是与项目级注册完全一致的提示。
//
// 契约（与 Claude Code hook 一致）：exit 0 = 放行；exit 2 = 拦截，stderr 回传模型。
// 逃生口：<envPrefix>_ALLOW_BASE_EDIT=1（缺省 AGENTS）整体直通——由 guard-base 自己判定（名字随
// workflow.json 的 envPrefix 派生，自治会话里不生效），本文件不再单独判。
//
// 信任边界加固（2026-12）：
//   - 畸形事件不再吞掉：原样转交 guard-base（它按自身语义 fail-closed + 审计）；
//   - 会话在 linked worktree 里时转交**主检出**的 guard-base（worktree 里的副本 worker 可改）；自治会话
//     不再按 worktree 的 .claude/settings.json 让位（那个文件 worker 也改得到）——可信的守卫必须跑到。
//   - 委托失败 / guard-base 异常退出：自治会话 exit 2，非自治会话保持 fail-open。
//
// 安装：node .dockmaster/scripts/host-sync.mjs --install-machine
//   （把本文件拷到 ~/.dockmaster/hooks/，并合并进 ~/.claude/settings.json；合并式，不覆盖已有配置）

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const GIT_TIMEOUT_MS = 5000;
let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let input;
let malformed = false;
try {
  input = JSON.parse(raw);
} catch {
  malformed = true;
}
// 'null' 是合法 JSON 但会让裸访问崩（exit 1 在部分客户端等于全禁）
if (input === null || typeof input !== 'object' || Array.isArray(input)) malformed = true;
// 畸形事件不在这里吞掉：按进程 cwd 定位项目后原样转交 guard-base，由它 fail-closed + 审计
const cwd = malformed ? process.cwd() : String(input.cwd ?? '') || process.cwd();

const TOOLS = ['Edit', 'Write', 'MultiEdit', 'NotebookEdit'];
const tool = malformed ? '' : String(input.tool_name ?? '');
if (!malformed && !TOOLS.includes(tool)) process.exit(0);

const filePath = malformed ? '' : String(input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? '');
// Edit / Write 事件缺 file_path：交给 guard-base 判（它按自身语义 fail-closed + 审计）

// ── 项目探测：事件 cwd 可能深于仓库根（如 <repoRoot>/.dockmaster/... 下的会话）──────────
// 停止条件与 policy-dispatch 一致：命中即项目根（最近优先）；遇到 .git 而无工具链
// 说明跨出了仓库边界，直通，不越界误命中外层项目。
function findProjectRoot(start) {
  let dir = path.resolve(start);
  const fsRoot = path.parse(dir).root;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.dockmaster', 'scripts', 'policy.mjs'))) return dir;
    if (fs.existsSync(path.join(dir, '.git'))) return null;
    if (dir === fsRoot) return null;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

const projectRoot = findProjectRoot(cwd) ?? (filePath ? findProjectRoot(path.dirname(path.resolve(cwd, filePath))) : null);
if (!projectRoot) process.exit(0);

// ── 主检出锚定：会话在 linked worktree 里时，守卫与它的策略都取主检出的（worktree 副本 worker 可改）──
function mainCheckoutOf(dir) {
  try {
    const r = spawnSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error || r.status !== 0) return null;
    const common = (r.stdout ?? '').trim();
    return common ? path.dirname(path.resolve(dir, common)) : null;
  } catch {
    return null;
  }
}
const mainRoot = mainCheckoutOf(projectRoot);
const guardRoot = mainRoot && fs.existsSync(path.join(mainRoot, '.dockmaster', 'hooks', 'guard-base.mjs')) ? mainRoot : projectRoot;
/** 自治信号（与 policy.mjs sessionIsAutonomous 同口径的最小内联版）：env 标记，或 cwd 落在 worktrees 目录下。 */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}
function looksAutonomous(root) {
  const workflow = readJson(path.join(root, '.dockmaster', 'workflow.json'));
  const prefix = typeof workflow?.envPrefix === 'string' && workflow.envPrefix.trim() ? workflow.envPrefix.trim() : 'AGENTS';
  if (process.env[`${prefix}_AUTONOMOUS_SESSION`] === '1') return true;
  const manifest = readJson(path.join(root, '.dockmaster', 'engine-manifest.json'));
  const rel = typeof manifest?.layout?.worktrees === 'string' && manifest.layout.worktrees.trim() ? manifest.layout.worktrees.trim() : '.dockmaster/worktrees';
  const norm = (x) => {
    const p = path.resolve(x).replace(/\\/g, '/').replace(/\/+$/, '');
    return process.platform === 'win32' ? p.toLowerCase() : p;
  };
  const esc = (x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|/)${esc(rel.replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))}/[^/]+(?:/|$)`).test(norm(cwd));
}
const autonomous = looksAutonomous(guardRoot);

// ── 让位判定：项目级注册已覆盖本次工具就不重复跑 ──────────────────────────────────
// matcher 是 Claude Code 的工具名正则（空/缺省 = 全部工具）；命令里出现 guard-base
// 才认作「本守卫」——项目若改挂别的守卫，我们不替它判断。
function matcherCovers(matcher, name) {
  if (typeof matcher !== 'string' || matcher === '') return true;
  try {
    return new RegExp(`^(?:${matcher})$`).test(name);
  } catch {
    return false; // 非法正则：不认作已覆盖，交给 dispatcher 兜底
  }
}

function projectRegistersGuard(root, name) {
  const settingsFile = path.join(root, '.claude', 'settings.json');
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(settingsFile, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return false; // 没有/解析失败：dispatcher 兜底（真守卫仍在 guard-base 里）
  }
  const entries = doc?.hooks?.PreToolUse;
  if (!Array.isArray(entries)) return false;
  return entries.some((entry) => {
    if (!matcherCovers(entry?.matcher, name)) return false;
    const hooks = Array.isArray(entry?.hooks) ? entry.hooks : [];
    return hooks.some((h) => typeof h?.command === 'string' && h.command.includes('guard-base'));
  });
}

// 让位只对非自治会话生效：自治会话的「项目级注册」读的是 worktree 的 .claude/settings.json（worker 改得到），
// 不能靠它证明可信的守卫会跑——自治会话一律由这里兜底（代价是多跑一次、两条审计）
if (!autonomous && projectRegistersGuard(projectRoot, tool)) process.exit(0);

const hookPath = path.join(guardRoot, '.dockmaster', 'hooks', 'guard-base.mjs');
if (!fs.existsSync(hookPath)) {
  if (autonomous) {
    console.error(`[claude-dispatch] 自治会话找不到可信的分支守卫（${hookPath} 不存在），本次编辑已拦截（fail-closed）。`);
    process.exit(2);
  }
  process.exit(0);
}
if (path.resolve(hookPath) === path.resolve(process.argv[1] ?? '')) process.exit(0); // 自引用防御

// ── 委托裁决 ────────────────────────────────────────────────────────────────
// stdin 原样转发（guard-base 自己解析 JSON）；cwd 对齐会话的项目根（worktree 会话即 worktree），
// 让它内部的 git 取证看到的是会话所在的分支与检出。委托失败：非自治会话放行（fail-open——兜底带
// 损坏不该把编辑全锁死，项目级注册仍是主防线）；自治会话 exit 2（可信守卫跑不起来就不放行）。
const child = spawnSync(process.execPath, [hookPath], {
  cwd: projectRoot,
  input: raw,
  encoding: 'utf8',
  stdio: ['pipe', 'pipe', 'pipe'],
  windowsHide: true,
  env: process.env,
  timeout: 30_000,
});

if (child.error || (child.status !== 0 && child.status !== 2)) {
  const what = child.error ? `委托 ${guardRoot} 的 guard-base.mjs 失败：${child.error.message}` : `guard-base.mjs 异常退出（status ${child.status}）`;
  if (autonomous) {
    console.error(`[claude-dispatch] ${what}——自治会话按 fail-closed 拦截本次编辑。`);
    process.exit(2);
  }
  console.error(`[claude-dispatch] ${what}，按放行处理；若反复出现请检查 ${guardRoot}/.dockmaster/`);
  process.exit(0);
}
if (child.stderr) process.stderr.write(child.stderr);
process.exit(child.status === 2 ? 2 : 0);
