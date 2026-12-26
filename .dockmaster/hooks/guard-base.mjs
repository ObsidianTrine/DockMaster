#!/usr/bin/env node
// guard-base.mjs — PreToolUse hook. 注册真源在 .dockmaster/hosts/claude.json
// （Claude Code，同步进 .claude/settings.json）与 .dockmaster/hosts/zcode.json
// （ZCode，同步进 .zcode/config.json）——改注册改那里再跑 host-sync.mjs；
// 机器级兜底由 .dockmaster/hooks/claude-dispatch.mjs 转发到本文件（项目未注册时生效）。
// Blocks direct Edit/Write/MultiEdit/NotebookEdit on files of the current repo
// while the checked-out branch is a protected base branch, forcing agents through
// the feature-branch worktree workflow (.dockmaster/workflows/feature-branch.md).
// Matrix (branch hygiene rules, policy.mjs / workflow.json 决定): code files are
// blocked on every protected branch; non-source documents (*.md/*.txt/*.rst/… —
// see DOC_FILE_RE in policy.mjs) are allowed on the merge target only. Release-side
// protected branches accept merges only — nothing lands there directly (docs included).
//
// Files that live in a separate git worktree (e.g. .dockmaster/worktrees/<task-id>/)
// are exempt: editing there IS the sanctioned feature-branch workflow.
//
// Escape hatch (must be justifiable to the user):
//   set <envPrefix>_ALLOW_BASE_EDIT=1（envPrefix 缺省 AGENTS，随 workflow.json 走）to bypass for the
//   session. 逃生口只在有人在环的会话有效：自治会话（编排器派发的 worker / reviewer，见 policy.mjs
//   sessionIsAutonomous）里不生效（2026-12 信任边界加固）。
//
// Hook contract: exit 0 = allow; exit 2 = block, stderr is fed back to the model.
// 畸形事件（stdin 非合法 JSON / 非对象 / Edit·Write 事件缺 file_path）与 git 取证超时一律 exit 2 + 审计
// （fail-closed）：无法评估的输入不等于放行。
//
// 策略守护完整版（Phase 2）：裁决规则集中在 .dockmaster/scripts/policy.mjs
// （evaluateBranchEdit），本文件只剩 git/路径取证 + 壳；拦截均写审计日志。
// 自治会话追加一层：Edit / Write 的 file_path 必须落在会话检出内（evaluateWriteTarget，与 Bash 侧
// 「写目标不得逃出会话检出」同一条口径）——主检出被 worker 用 Write 工具改写同样出不了检查出。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { evaluateBranchEdit, audit, isDocFile, sessionIsAutonomous, escapeHatchEnvNames, evaluateWriteTarget } from '../scripts/policy.mjs';
import { loadWorkflowConfig } from '../scripts/workflow-config.mjs';

const GIT_TIMEOUT_MS = 5000;
let raw = '';
for await (const chunk of process.stdin) raw += chunk;

let input;
try {
  input = JSON.parse(raw);
} catch {
  malformed('stdin 不是合法 JSON');
}
if (input === null || typeof input !== 'object' || Array.isArray(input)) malformed('事件不是 JSON 对象');

const tool = String(input.tool_name || '');
if (!['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) process.exit(0);

const filePath = String(input.tool_input?.file_path || input.tool_input?.notebook_path || '');
if (!filePath.trim()) malformed(`${tool} 事件缺 file_path`);

// 会话是否自治：workerEnv 注入的 env 标记，或会话 cwd 落在 worktrees 目录下
const autonomous = sessionIsAutonomous({ cwd: process.cwd(), env: process.env });

function malformed(why) {
  audit({ hook: 'guard-base', tool: String(input?.tool_name ?? ''), decision: 'blocked', reason: `事件无法解析（fail-closed）：${why}`, target: `<unparseable hook event, ${raw.length} bytes>` });
  console.error(`[feature-branch guard] 无法评估本次编辑，已拦截（fail-closed）：${why}\nhook 事件应是含 tool_input.file_path 的 JSON 对象；若反复出现请检查宿主发出的 hook 事件格式。`);
  process.exit(2);
}

// Windows 的 \\?\ 扩展前缀：fs.realpath 可能返回它，而 git 不接受带前缀的 cwd / -C 路径。
// 一旦 git 因此起不来，branch / root 全取空，裁决会误判为「非基准分支 / 无法定位仓库」→ 放行。
// 统一剥掉前缀再交给 git 和比较逻辑（UNC 形式是 \\?\UNC\server\share，剥后要补回 \\）。
const stripExt = (p) => {
  if (!p || process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
};

let gitTimedOut = false;
function git(args) {
  try {
    const cwd = stripExt(process.cwd());
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: GIT_TIMEOUT_MS }).trim();
  } catch (e) {
    // 取证超时（到时被杀的子进程：code=ETIMEDOUT / 带 signal、没有退出码）：调用方据此 fail-closed，
    // 不与「不在仓库」（有退出码）/「git 没装」（ENOENT）混为一谈
    if (e && e.status == null && (e.code === 'ETIMEDOUT' || e.signal != null)) gitTimedOut = true;
    return '';
  }
}

// 「文件在本仓库」的判定只比 git 产出的 repoRoot/fileRoot，不用 Node 侧解析的 filePath 字符串：
// Windows 8.3 短名下（CI 的 TEMP=C:\Users\RUNNER~1\...，git 输出 runneradmin 长名）fs.realpath
// 不展开短名，filePath 与 repoRoot 的字符串比对永远失配（Windows CI 曾因此漏拦）。git 认得
// 短名路径且稳定输出长名——fileRoot === repoRoot 即充分判定。fileRoot 经最近存在的祖先目录
// 取证，覆盖 Write 新建嵌套文件（目标目录尚不存在）的场景。
function nearestExistingDir(p) {
  for (let cur = stripExt(path.resolve(p)); ;) {
    try {
      fs.statSync(cur);
      return cur;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return cur;
      cur = parent;
    }
  }
}

// escape hatch（廉价，先查——放行时省掉下面全部 git 取证）：
// 名字由 workflow.json 的 envPrefix 派生（缺省 AGENTS_ALLOW_BASE_EDIT；1.0.0 起无历史别名）。
// 自治会话里逃生口不生效——它继续走下面的常规裁决，拦截理由里写明「逃生口已被忽略」。
const hatchEnv = escapeHatchEnvNames(loadWorkflowConfig().envPrefix).baseEdit;
const hatchSet = process.env[hatchEnv] === '1';
if (!autonomous && hatchSet) {
  audit({ hook: 'guard-base', tool, decision: 'allowed', reason: `escape hatch ${hatchEnv}=1`, target: filePath });
  process.exit(0);
}

// 一次取证拿 branch/root/common（原热路径为省 ~25ms 在特性分支上跳过取证，导致
// “主检出切到 feature 后直接编辑”漏拦；此处改为统一取证）。mainRoot 用于区分
// 主检出（--git-common-dir 的父目录）与 linked worktree（.dockmaster/worktrees/<id>）。
const rev = git(['rev-parse', '--abbrev-ref', 'HEAD', '--show-toplevel', '--git-common-dir']);
const [branch, root, commonDir] = rev.split(/\r?\n/).map((s) => s.trim());
const mainRoot = commonDir
  ? path.dirname(path.isAbsolute(commonDir) ? commonDir : path.resolve(stripExt(process.cwd()), commonDir))
  : '';
const fileRoot = gitTimedOut
  ? '' // 首次取证已超时：不再等第二次（下面按 fail-closed 处理）
  : git(['-C', nearestExistingDir(path.dirname(filePath)), 'rev-parse', '--show-toplevel']);

// git 取证超时：判不了当前分支与仓库归属 → fail-closed（对人工会话与自治会话一视同仁：
// 一次超时换一次显式拒绝，好过在未知分支上放行一次直改）
if (gitTimedOut) {
  failClosed('git 取证超时（rev-parse 在 5s 内未返回）——无法判定当前分支与文件归属');
}
const verdict = evaluateBranchEdit({
  branch,
  repoRoot: stripExt(root ? path.resolve(root) : ''),
  fileRoot: stripExt(fileRoot ? path.resolve(fileRoot) : ''),
  filePath,
  mainRoot: stripExt(mainRoot ? path.resolve(mainRoot) : ''),
});
if (verdict.allowed) {
  // 自治会话：Edit / Write 的目标必须落在会话检出内（主仓检出、用户主目录都不行）——与 Bash 侧
  // 「写目标不得逃出会话检出」同一条口径；cwd 未知 / git 不可用同样 fail-closed
  if (autonomous) {
    const write = root ? evaluateWriteTarget(filePath, { sessionCwd: process.cwd() }) : { rule: 'write-outside', reason: '无法定位会话检出（git 取证失败）——自治会话里的编辑必须落在会话检出内' };
    if (write) {
      audit({ hook: 'guard-base', tool, decision: 'blocked', reason: `${write.reason}${hatchSet ? `（逃生口 ${hatchEnv}=1 在自治会话内不生效）` : ''}`, target: filePath });
      console.error(`[feature-branch guard] ${tool} "${filePath}" is blocked in this autonomous session: ${write.reason}\n${write.advice ?? ''}\n只在会话检出（当前 worktree）内编辑；需要改别处的工作写进任务卡。`);
      process.exit(2);
    }
  }
  audit({ hook: 'guard-base', tool, decision: 'allowed', reason: verdict.reason, target: filePath });
  process.exit(0);
}

function failClosed(reason) {
  audit({ hook: 'guard-base', tool, decision: 'blocked', reason, target: filePath });
  console.error(`[feature-branch guard] ${tool} "${filePath}" is blocked: ${reason}\nIf this is a false positive, check that git is available and the session cwd is inside the repository, then retry.`);
  process.exit(2);
}
// 自治会话定位不到会话仓库（git 不可用 / cwd 不在仓库内）：无从判定分支保护，fail-closed
if (autonomous && !root) failClosed('无法定位会话仓库（git 取证失败或会话 cwd 不在仓库内）——自治会话里的编辑必须落在会话检出内');
audit({ hook: 'guard-base', tool, decision: 'blocked', reason: `${verdict.reason}${autonomous && hatchSet ? `（逃生口 ${hatchEnv}=1 在自治会话内不生效）` : ''}`, target: filePath });
// 到达拦截处且文件是文档 ⇒ 当前分支必为「非合并目标的基准分支」（合并目标分支放行文档
// 直改，见 policy.mjs evaluateBranchEdit），无需再比对分支名——文案随 baseBranch 配置走。
const mainDocsHint = verdict.rule !== 'main-checkout' && isDocFile(filePath)
  ? `Docs are no exception on protected non-target branches: edit them on the merge target branch — this branch only accepts merges.\n`
  : '';
const mainCheckoutHint = verdict.rule === 'main-checkout'
  ? `The MAIN checkout must stay on the merge target branch; switch it back before continuing, and edit only inside the linked worktree (.dockmaster/worktrees/<task-id>/...).\n`
  : '';
console.error(
  `[feature-branch guard] Direct ${tool} on "${filePath}" is blocked: the repo is checked out on "${branch}".\n` +
    mainCheckoutHint +
    mainDocsHint +
    `Use the feature-branch workflow instead (see .dockmaster/workflows/feature-branch.md):\n` +
    `  1. node .dockmaster/scripts/feature-branch.mjs start <task-id>\n` +
    `  2. Edit the SAME file via its path under the printed worktree (.dockmaster/worktrees/<task-id>/...)\n` +
    `  3. Commit + run the verification command (workflow.json testCmd) inside the worktree, then: node .dockmaster/scripts/feature-branch.mjs finish <task-id>\n` +
    (autonomous
      ? (hatchSet
        ? `Autonomous sessions cannot self-authorize: the ${hatchEnv}=1 escape hatch is ignored here — report stuck and let a human apply this edit.`
        : `This is an autonomous session: edits here need a human — report stuck and let a person apply it.`)
      : `If this edit genuinely must land on ${branch} directly (rare), set ${hatchEnv}=1 and say why.`)
);
process.exit(2);
