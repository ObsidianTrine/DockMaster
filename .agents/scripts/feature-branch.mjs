#!/usr/bin/env node
// feature-branch.mjs — per-task git worktree workflow for parallel AI agents.
//
// Usage:
//   node .agents/scripts/feature-branch.mjs start <task-id>            create worktree + feature/<task-id> branch off the configured
//                                                                      base branch (workflow.json baseBranch; default develop),
//                                                                      then run setupCmd from workflow.json inside it (deps install etc.)
//   node .agents/scripts/feature-branch.mjs finish <task-id> [--skip-test] [--message "msg"]
//                                                              rebase onto the configured base branch, run tests, merge --no-ff, cleanup
//   node .agents/scripts/feature-branch.mjs list                       list active task worktrees
//
// Worktrees live under .agents/worktrees/<task-id> (gitignored). Each agent
// edits only inside its own worktree, so parallel agents never clobber each
// other's files. Integration happens on the shared primary checkout, so finish
// serializes on a lock file (.finish.lock): a later finish bounded-waits for a
// live holder (FINISH_LOCK_WAIT_SECONDS, default 1500s; 0 = legacy fail-fast)
// instead of colliding on git's index.lock. Stale locks (holder dead) are
// taken over automatically.
//
// approve（orchestrator）路径的门禁快捷方式：finish 接收 --skip-test +
// ORCHESTRATOR_GATE_HEAD 时，仅当「基准分支未前进 且 worktree HEAD 与 gate 记录
// 一致」才真的跳过全量测试，否则打印原因回落全量——gate 验证过哪棵树，合并的
// 就是哪棵树；人工 --skip-test（纯文档改动）不带该环境变量，语义不变。
//
// 任务卡认领（claim-before-execute）：队列里存在同 id 任务卡时，start 即把卡迁出
// pending/（抢任务锁 + running/ + 事件留痕），finish 成功后落 merged/——人工 agent
// 与 orchestrator 闭环共享卡状态，双 agent 撞同一张卡从机制上收口。编排器自身拉起
// 的 start/finish（ensureWorktree / doApprove）分别带 ORCHESTRATOR_CLOSURE /
// ORCHESTRATOR_GATE_HEAD 标记，认领与落卡整体跳过，卡的归属权留在闭环状态机。
//
// finish × 编排器撞窗防护（AGENTS_ALLOW_COLLISION_WINDOW=1 全局豁免）：编排器在
// 套件窗口内做卡片流转/worktree 清理会撞 host-guard 哨兵（fail-closed 必红）。finish
// 门禁开跑前预检活跃任务锁（快失败）；门禁红时若 host-guard 落了撞窗签名 marker
// （worktree 编排器运行态目录的 .orch-collision.flag），等编排器静默后自动重跑门禁一次。

import { execFileSync, spawnSync } from 'node:child_process';

// Plain-LF newline for console output (messages are printed as-is on every platform).
const CRLF_N = '\n';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
// 任务卡认领（claim-before-execute）：start 即把队列里同 id 的卡迁出 pending/，
// 人工指派的 agent 与 orchestrator 闭环共享同一份卡状态（双 agent 撞同一张卡的
// 机制性收口）。三个子模块均为纯定义无顶层副作用；项目没跑 orchestrator 时
// queueRoot 目录不存在，认领逻辑整体跳过（可移植性不破）。
import { appendEvent, logDir } from './orchestrator/events.mjs';
import { ensureQueue, findCard, moveCard, parseCard, queueRoot } from './orchestrator/queue.mjs';
import { acquireTaskLock, readTaskLock, releaseTaskLock, taskLockLooksLive } from './orchestrator/task-lock.mjs';
import { readLockJson, writeLockAtomic, sleepSyncMs } from './orchestrator/lockio.mjs';
import { runCmd } from './orchestrator/gates.mjs';
import { stateRoot, statePath, externalContractPath } from './orchestrator/paths.mjs';
import {
  DEFAULT_LANE,
  LANES,
  branchForLane,
  laneRank,
  normalizeLane,
  parseTaskBranch,
  requiresBackport,
} from './orchestrator/lanes.mjs';
// 配置唯一事实来源（2026-12-07 架构审查：删除本文件自带的第二套 loader）
import { loadWorkflowConfig as loadSharedWorkflowConfig } from './workflow-config.mjs';

// Repo root: ask git for the COMMON .git dir first — `git rev-parse --git-common-dir`
// points at the main repo's .git even when this script is invoked from inside a linked
// worktree (where a naive ".git exists here?" walk-up would wrongly stop at the
// worktree's own .git file and nest worktree paths inside it). Fall back to walking up
// from this script's directory when git itself is unavailable.
function findRepoRoot() {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (common) {
      const dotGit = path.resolve(process.cwd(), common);
      if (fs.existsSync(dotGit)) return path.dirname(dotGit);
    }
  } catch { /* not inside a repo (or git missing) — fall through to the walk-up */ }
  const startDir = path.dirname(fileURLToPath(import.meta.url));
  let dir = startDir;
  for (;;) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) die(`could not locate repo root (no .git found above ${startDir})`);
    dir = parent;
  }
}
const REPO_ROOT = findRepoRoot();
// "Return" out of any task worktree before doing anything: when this script is
// invoked with cwd inside a worktree, the node process itself would pin that
// directory (Windows cannot delete a directory held as a process cwd) and
// `git worktree remove` would leave an empty shell behind. Every git call below
// uses an explicit cwd, so moving to the repo root up front is always safe.
const INVOCATION_CWD = process.cwd();
process.chdir(REPO_ROOT);
const WORKTREES_DIR = path.join(REPO_ROOT, '.agents', 'worktrees');

function git(args, opts = {}) {
  return execFileSync('git', args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  }).trim();
}

function gitInDir(dir, args) {
  return git(args, { cwd: dir });
}

// Tree equality excluding NOTES.md. exit 0 = identical; anything else (1 = differs,
// 128 = bad ref etc.) counts as changed — declining the skip is the safe side.
function treeSameExceptNotes(fromSha, toSha) {
  const r = spawnSync('git', ['diff', '--quiet', fromSha, toSha, '--', '.', ':(exclude)NOTES.md'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return r.status === 0;
}

function die(msg) {
  console.error(`ERROR: ${msg}`);
  process.exit(1);
}

// Path of MERGE_HEAD in the MAIN checkout's git dir. Its mere existence means an
// unfinished merge is pending there (a conflicted `git pull`/merge left dangling).
// --git-path resolves every git layout (linked worktrees, .git-file checkouts) with
// cwd pinned to REPO_ROOT; the fallback covers git being unusable at all.
function mergeHeadPath() {
  try {
    return path.resolve(REPO_ROOT, git(['rev-parse', '--git-path', 'MERGE_HEAD']));
  } catch {
    return path.join(REPO_ROOT, '.git', 'MERGE_HEAD');
  }
}

// start/finish must not run on top of a pending merge on the main checkout: finish
// merges the task branch INTO the main checkout (it would entangle with the pending
// merge, or die mid-merge with misleading advice), and start reads the main checkout
// as the base. Fail fast with the two ways out instead of carrying the wound
// (2026-10-30: a merge-style pull hung the main checkout in merge state and every
// start/finish then crashed on top of it).
function dieIfMidMerge(action) {
  if (!fs.existsSync(mergeHeadPath())) return;
  die(`main checkout is mid-merge (MERGE_HEAD exists) — ${action} would run on top of a pending merge. Deal with the pending merge first:
  complete it:  resolve the conflicts, then git commit
  abandon it:   git merge --abort
then re-run: node .agents/scripts/feature-branch.mjs ${action}`);
}

// Finish is the only step that mutates the base branch (the merge runs on the main
// checkout), so two agents finishing at once would collide on git's index.lock. An
// exclusive lock file serializes them. Liveness is decided by a heartbeat (the owner
// rewrites `beat` every 15s): a lock whose beat went quiet is taken over automatically;
// a fresh one is bounded-waited for (poll 2.5s, progress line every 30s, cap
// FINISH_LOCK_WAIT_SECONDS default 1500s, 0 = legacy fail-fast die) so concurrent
// auto-merges queue instead of dying and leaving their task cards stuck in
// awaiting-human/ for a manual re-run. 默认上限 1500s 而非 300s（2026-12-11 业界口径对齐）：
// 全量门禁单轮就要 5–9 分钟，300s 的上限小于一次持锁时长——第二个并发 finish 几乎必超时
// die，"有界等待排队"退化成 fail-fast（merge queue 组批因此无法自然排队）。1500s ≥ 最坏
// 持锁时长（rebase + 门禁 9min + merge），并发 finish 在默认参数下真正变成"排队等合并"。 The owner pid is recorded for diagnostics only —
// pid-based liveness (process.kill(pid, 0)) misreads recycled pids on Windows as alive
// (2026-10-30 实证：属主早已退出，pid 被新进程顶掉，排队者永远拿不到锁), and a zombie
// finish (main() done but event loop pinned by a leaked handle) kept its lock forever.
const FINISH_LOCK = path.join(WORKTREES_DIR, '.finish.lock');
const FINISH_LOCK_BEAT_MS = 15_000; // 持有期间心跳间隔
const FINISH_LOCK_STALE_MS = 60_000; // 连续 ~3 个心跳未续 = 陈锁（留足 GC/磁盘卡顿余量）
const FINISH_LOCK_POLL_MS = 2500;
const FINISH_LOCK_PROGRESS_MS = 30_000;

// —— finish × 编排器撞窗防护（2026-11-22 三连红事故修复）——
// 编排器闭环在 5–9 分钟套件窗口内做卡片流转/worktree 清理，宿主仓快照对账（host-guard
// 哨兵）fail-closed 必红。两道防线（互斥持锁方案已否决：编排器 mutation 散布全 run
// 生命周期，持锁会饿死并发 finish）：
//   ① 预检快失败——门禁开跑前扫活跃任务锁，命中即秒级拒绝，不白烧套件；
//   ② marker 等待重试——host-guard 归因命中时落 marker（worktree 的
//      worktree 编排器运行态目录的 .orch-collision.flag，契约路径与 host-guard.mjs 对接，勿改），
//      finish 门禁红时读到新鲜 marker → 等编排器静默 → 自动重跑门禁一次。
const COLLISION_POLL_MS = 30_000; // 等待静默的轮询间隔
const COLLISION_WAIT_MAX_MS = 10 * 60_000; // 等待编排器静默的上限
const COLLISION_MARKER_MAX_AGE_MS = 15 * 60_000; // marker 新鲜度：超龄 = 上次会话残留，不触发重试

// 等待静默的轮询间隔可经环境收缩（测试等不起生产的一轮 30s）。口径同 FINISH_LOCK_WAIT_SECONDS：
// 未设或非法值回落生产默认。
function collisionPollMs() {
  const raw = process.env.FINISH_COLLISION_POLL_MS;
  if (raw === undefined || raw.trim() === '') return COLLISION_POLL_MS;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : COLLISION_POLL_MS;
}

function finishLockWaitCapSeconds() {
  const raw = process.env.FINISH_LOCK_WAIT_SECONDS;
  if (raw === undefined || raw.trim() === '') return 1500;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n >= 0 ? n : 1500;
}

// 单条验证命令的超时上限（对齐 orchestrator 门禁的 runCmd 20min 口径）。测试可经环境
// 收缩；超时按进程树终止（runCmd：unix detached 进程组 kill(-pid)，win32 taskkill /T /F）
// ——旧实现 spawnSync timeout 只杀 shell 直接子进程，vitest/node 孙进程树全部孤儿化，
// Windows 上锁住 worktree 句柄令随后的清理 rename 报 EBUSY/EPERM（P0 修复，2026-11）。
function finishTestTimeoutMs() {
  const raw = process.env.FINISH_TESTCMD_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return 20 * 60_000;
  const n = Number.parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : 20 * 60_000;
}

// 同线程短睡 sleepSyncMs 从 lockio.mjs 引入（2026-11-15 修复历史病灶：本地旧实现
// Atomics.wait 的零填充缓冲区配 true 期望值恒 "not-equal"，从未真正睡过——finish 锁
// 有界等待实为热转轮询烧 CPU，门禁重试 250ms 退避同样空转）。

function lockLooksLive(info) {
  if (!info || !Number.isInteger(info.pid)) return false; // 损坏锁 = 陈锁，可接管
  return Number.isFinite(info.beat) && Date.now() - info.beat < FINISH_LOCK_STALE_MS;
}

function acquireFinishLock(taskId) {
  fs.mkdirSync(WORKTREES_DIR, { recursive: true });
  const capSeconds = finishLockWaitCapSeconds();
  let waitStartMs = null;
  let lastProgressMs = 0;
  let takeovers = 0; // counts stale-lock removal attempts only — waiting on a live holder must not consume them
  for (;;) {
    try {
      fs.writeFileSync(FINISH_LOCK, JSON.stringify({ pid: process.pid, task: taskId, time: new Date().toISOString(), beat: Date.now() }), { flag: 'wx' });
    } catch (e) {
      if (e.code !== 'EEXIST') die(`could not create finish lock ${FINISH_LOCK}: ${e.message}`);
      // 坏 JSON（写窗口撞上的半个 JSON）先退避重读一次再定：直接按损坏判陈锁会在
      // 毫秒级窗口里误接管活锁 → 双 finish 同撞 git index.lock（lockio.mjs 双保险）
      let info = readLockJson(FINISH_LOCK);
      if (lockLooksLive(info)) {
        const who = `pid ${info?.pid}${info?.task ? `, task "${info.task}"` : ''}${info?.time ? `, started ${info.time}` : ''}`;
        if (capSeconds === 0) {
          die(`another finish is already running (${who}).` + CRLF_N +
            `  Wait for it to complete, then re-run: node .agents/scripts/feature-branch.mjs finish ${taskId}` + CRLF_N +
            `  If you are certain no finish is in progress (stale lock), it is taken over automatically once the heartbeat goes quiet (${FINISH_LOCK_STALE_MS / 1000}s).`);
        }
        const now = Date.now();
        if (waitStartMs === null) {
          waitStartMs = now;
          lastProgressMs = now;
          console.log(`another finish is running (${who}) — waiting up to ${capSeconds}s for the lock (FINISH_LOCK_WAIT_SECONDS=0 disables waiting).`);
        }
        const elapsedS = Math.floor((now - waitStartMs) / 1000);
        if (elapsedS >= capSeconds) {
          die(`another finish is still running after waiting ${elapsedS}s (${who}).` + CRLF_N +
            `  Wait for it to complete, then re-run: node .agents/scripts/feature-branch.mjs finish ${taskId}` + CRLF_N +
            `  多张卡同时改完时改用合并队列（业界 merge queue 口径，N 次门禁压成 1 次）：` + CRLF_N +
            `    node .agents/scripts/feature-branch.mjs queue --dry-run   # 先看候选与顺序` + CRLF_N +
            `    node .agents/scripts/feature-branch.mjs queue            # 一批最多 10 张` + CRLF_N +
            `  If you are certain no finish is in progress (stale lock), it is taken over automatically once the heartbeat goes quiet (${FINISH_LOCK_STALE_MS / 1000}s).`);
        }
        if (now - lastProgressMs >= FINISH_LOCK_PROGRESS_MS) {
          lastProgressMs = now;
          console.log(`  [finish-lock] still waiting (${who}) — elapsed ${elapsedS}s / cap ${capSeconds}s`);
        }
        sleepSyncMs(FINISH_LOCK_POLL_MS);
        continue;
      }
      if (takeovers >= 2) die(`finish lock ${FINISH_LOCK} is stale but could not be removed. Delete it manually and re-run.`);
      takeovers += 1;
      try { fs.rmSync(FINISH_LOCK, { force: true }); } catch { /* next iteration re-checks */ }
      continue;
    }
    // 心跳：持有期间每 15s 续写 beat（写前校验属主仍是自己，防覆盖接管者的新锁）。
    // 续写走 tmp+rename 原子落盘（lockio.mjs）——原地截断重写会让并发读方在毫秒级
    // 窗口读到半个 JSON、误判陈锁接管 → 双 finish；写失败静默丢拍（尽力而为）。
    // unref：不拖住进程退出——主流程结束后若事件循环被泄漏句柄钉住（实测有此形态），
    // 心跳停更，下一位等待者 60s 内即可安全接管，而不是等到僵尸进程自然消亡。
    const beat = setInterval(() => {
      try {
        const info = readLockJson(FINISH_LOCK);
        if (info?.pid !== process.pid) { clearInterval(beat); return; } // 锁已易主（持锁期间长阻塞超陈锁阈值被接管）
        writeLockAtomic(FINISH_LOCK, JSON.stringify({ ...info, beat: Date.now() }));
      } catch { /* 下一个 tick 重试 */ }
    }, FINISH_LOCK_BEAT_MS);
    beat.unref();
    process.on('exit', () => {
      // 只清自己的锁：陈旧僵尸进程迟到退出时，不得删掉接管者的新锁
      try {
        const info = JSON.parse(fs.readFileSync(FINISH_LOCK, 'utf8'));
        if (info.pid === process.pid) fs.rmSync(FINISH_LOCK, { force: true });
      } catch { /* 锁已不在：无需清理 */ }
    });
    return;
  }
}

// Per-project workflow config: .agents/workflow.json (commit it into the repo).
//   baseBranch — integration branch feature branches merge back into (default: develop if present)
//   testCmd    — verification command(s) run by finish inside the worktree (default: none, tests skipped).
//   setupCmd   — one-time environment setup command(s) run by start inside the fresh worktree
//                (dependency install etc.; default: none). Accepted forms for both (all language-agnostic):
//                  "cmd"                          same command on every platform
//                  ["cmd1", "cmd2"]               several commands, run in order
//                  { "win32": ..., "unix": ... }  per-platform; "unix" covers linux+darwin;
//                                                 each value may be a string or an array
// Absent file = defaults (e.g. C++: "cmake --build build && ctest --test-dir build").
//
// 2026-12-07 架构审查：本文件此前**自带一份** loadWorkflowConfig + resolveCmds，与
// workflow-config.mjs 并存——两套 loader 意味着两套口径：自带那份不剥 UTF-8 BOM（BOM'd
// workflow.json 会让 start/finish 崩而 orchestrator 不崩），且只读 3 个键（其余键的拼写
// 错误在这条路径上静默通过）。现已删除，统一走 workflow-config.mjs（唯一事实来源）。
function loadWorkflowConfig() {
  return loadSharedWorkflowConfig(REPO_ROOT);
}

function hasLocalBranch(name) {
  try {
    git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]);
    return true;
  } catch {
    return false;
  }
}

function currentBranch(dir = REPO_ROOT) {
  const b = git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: dir });
  return b === 'HEAD' ? '(detached)' : b;
}

function baseBranch() {
  const cfgBase = loadWorkflowConfig().baseBranch;
  if (cfgBase) return cfgBase;
  return hasLocalBranch('develop') ? 'develop' : currentBranch();
}

function sanitizeTaskId(raw) {
  const id = String(raw || '').trim();
  // 小写字母/数字/短横线（与 spec id 同规则）：点会产生 git 非法分支名（a..b、x.lock）；
  // 大写在大小写不敏感文件系统上会让不同 id 落进同一 worktree 目录互撞。
  if (!/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    die(`invalid task-id "${id}". Use a short slug: lowercase letters/digits/dash, e.g. fix-presets-merge`);
  }
  return id;
}

function listWorktrees() {
  // porcelain v1: blocks separated by blank lines, "worktree <path>" per block
  const out = git(['worktree', 'list', '--porcelain']);
  const trees = [];
  let cur = {};
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) cur.path = line.slice('worktree '.length);
    else if (line.startsWith('branch ')) cur.branch = line.slice('branch '.length).replace('refs/heads/', '');
    else if (line === '' && cur.path) { trees.push(cur); cur = {}; }
  }
  if (cur.path) trees.push(cur);
  return trees;
}

// NOTES.md：worktree 本地的任务交接文档（gitignore 之外、永不合并，finish 时清除）。
// 未完成的任务靠它向接手的 agent 交代目标/进度/剩余步骤（见 .agents/workflows/feature-branch.md）。
function notesPathFor(wtPath) {
  return path.join(wtPath, 'NOTES.md');
}

// git worktree remove can leave an empty directory shell on Windows: a live process
// holding the dir as cwd (or any open handle) makes the final rmdir fail while git
// still deregisters the worktree — the shell is then invisible to every git command.
// Sweep it best-effort; return an error message on failure, null on success.
// On Windows a directory held as some process's cwd cannot be deleted — the most
// common offender is the caller's own terminal/agent shell still sitting inside
// the worktree. Detect that case so the advice can be concrete.
function lockHint(wtPath) {
  const inWorktree = INVOCATION_CWD === wtPath ||
    INVOCATION_CWD.startsWith(wtPath + path.sep);
  return inWorktree
    ? `your shell's working directory is still inside ${wtPath} — cd out of it first, then re-run finish`
    : `another process may hold a handle on ${wtPath} — close it, then re-run finish`;
}

function removeWorktreeDir(wtPath) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (!fs.existsSync(wtPath)) return null;
    try {
      fs.rmSync(wtPath, { recursive: true, force: true });
      return null;
    } catch (e) {
      // Transient locks (Defender scan, exiting test workers) usually clear in ms.
      if (attempt < 3) sleepSyncMs(250);
      else return String(e.message).trim();
    }
  }
}

/**
 * 合并成功后清理 worktree + 分支；返回失败清单（finish 与 queue 共用同一套清理口径）。
 * force：worktree 里可能只剩未跟踪的 NOTES.md（队列不做 finish 的 NOTES 预处理），
 * 不带 --force 时 git 会拒绝删除、分支也随之残留。finish 保持非 force（它已先清 NOTES
 * 并验过干净，force 只会掩盖真实异常）。
 */
function cleanupTaskWorktree({ branch, wtPath, force = false }) {
  const fails = [];
  try {
    git(force ? ['worktree', 'remove', '--force', wtPath] : ['worktree', 'remove', wtPath]);
  } catch (e) {
    fails.push(`git worktree remove failed: ${String(e.message).trim()}`);
  }
  const shellFail = removeWorktreeDir(wtPath);
  if (shellFail) fails.push(`leftover directory could not be removed: ${shellFail}`);
  try {
    git(['branch', '-d', branch]);
  } catch (e) {
    fails.push(`git branch -d failed: ${String(e.message).trim()}`);
  }
  return fails;
}

function writeNotesStub(taskId, wtPath, lane = DEFAULT_LANE) {
  fs.writeFileSync(notesPathFor(wtPath), `# 任务交接 NOTES — ${taskId}

> 本文件是 worktree 本地的交接文档，**不会被合并进主干**（finish 时自动清除）。
> 任务中断、换会话或换 agent 时务必保持本文件最新——接手者从这里续起。

## 交接班（值班交接四要素，中断/交接前必须更新）
- 船位（已完成）：
- 航向（当前步骤）：
- 天气（阻塞点）：
- 油量（预算余量）：

- **状态**: 进行中
- **车道**: ${lane}${lane === 'hotfix' ? '（finish 后必须 backport 到生产分支，别忘）' : ''}
- **目标**: <一句话说明本任务要达成什么>
- **计划步骤**:
  - [ ] <步骤 1>
- **已完成**: 无
- **剩余步骤**: 全部
- **如何验证**: <测试命令 / 具体手测路径>
- **接手者需要知道的坑**: 无
`);
}

// —— 任务卡认领（claim-before-execute）——
// 队列里存在同 id 任务卡时，start 即认领：抢任务锁 + 卡 pending→running + 事件留痕。
// 持久的认领记录 = 卡在 running/（锁随 start 进程退出由 exit handler 自动释放，
// 只守「两个 start 并发认领」的窄窗口）；持久防双写 = 分支/worktree 存在性检查。
// 编排器闭环自己已持锁并迁移过卡（cmdRun），它拉起的 start 见 ORCHESTRATOR_CLOSURE
// 即整体跳过——否则闭环会被自己的 start 拒在门外。
function queueCardOf(taskId) {
  const qRoot = queueRoot(REPO_ROOT);
  if (!fs.existsSync(qRoot)) return null; // 项目未启用 orchestrator 队列：纯 feature 工作流，零假设不破
  return findCard(qRoot, taskId);
}

// —— 任务车道（lane）与回合并欠条 ——
// kind 是卡面字段（queue.mjs validateCard 校验），决定分支前缀、合并队列顺序与回合并
// 义务（语义见 orchestrator/lanes.mjs 头注）。分支是运行期权威：finish/list/queue 一律
// 从 worktree 的分支名反推车道，不回头赌卡面（卡可能被人工改过或不在队列里）。

/** 读卡定车道：无卡 / 坏卡一律回落缺省车道，绝不阻断 start（纯 feature 工作流不破）。 */
function cardLaneOf(taskId) {
  try {
    const card = queueCardOf(taskId);
    if (!card) return DEFAULT_LANE;
    const { meta } = parseCard(fs.readFileSync(card.path, 'utf8'), `${taskId}.md`);
    return normalizeLane(meta.kind);
  } catch {
    return DEFAULT_LANE;
  }
}

/**
 * 路径同一性：Windows 上 `git worktree list` 输出长路径（C:\Users\name\...），而调用方
 * 可能拿到 8.3 短路径（C:\Users\name~1\...，os.tmpdir() 常见）——字符串比较会假阴性，
 * 表现为「worktree 明明在却报 no worktree」。统一 realpath 后再比（失败回落原串）。
 */
function samePath(a, b) {
  const norm = (p) => {
    try { return normalizeWorktreePath(fs.realpathSync(p)); } catch { return normalizeWorktreePath(p); }
  };
  return norm(a) === norm(b);
}

/** 任务分支：worktree 现实优先（按分支反解，不靠路径字符串）；无 worktree 时按车道探测残留分支。 */
function taskBranchFor(taskId) {
  const wt = listWorktrees().find((t) => parseTaskBranch(t.branch)?.taskId === taskId);
  if (wt?.branch) return wt.branch;
  for (const lane of LANES) {
    const b = branchForLane(lane, taskId);
    if (hasLocalBranch(b)) return b;
  }
  return null;
}

/** 回合并欠条路径：state/backports/<task>.json（运行态，不入库）。 */
function backportObligationPath(taskId) {
  return statePath(REPO_ROOT, 'backports', `${taskId}.json`);
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/**
 * 记录回合并义务（仅 hotfix 车道）。TBD 纪律：修复先落主干、再拣选到发布线——这条
 * 记录就是「欠生产分支一笔」的机器可读欠条：backport 消费它，事后可查，忘记不再静默。
 * merge_sha 供审计，commits 供 cherry-pick（finish 之后分支即删，事后无法反推）。
 */
function recordBackportObligation({ taskId, lane, base, production, mergeSha, commits }) {
  const file = backportObligationPath(taskId);
  const now = new Date().toISOString();
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* 首次 */ }
  writeJsonAtomic(file, {
    task: taskId,
    lane,
    base,
    production,
    merge_sha: mergeSha,
    commits,
    created_at: prev?.created_at ?? now,
    updated_at: now,
    status: 'pending',
    attempts: Array.isArray(prev?.attempts) ? prev.attempts : [],
  });
  try { appendEvent(logDir(REPO_ROOT, taskId), 'backport_required', { base, production, merge_sha: mergeSha, commits: commits.length }); } catch { /* 留痕尽力而为 */ }
  console.log(`\n回合并欠条已落：${file}`);
  console.log(`  修复已在 ${base}，生产分支 ${production} 尚未包含。补丁发布前跑：`);
  console.log(`  node .agents/scripts/feature-branch.mjs backport ${taskId}`);
}

// start 被拒（分支/worktree 已存在）时附上队列卡状态：接手者一眼分清
// 「历史残留」还是「另一个 agent 正在做同一张卡」。
function claimHintFor(taskId) {
  try {
    const card = queueCardOf(taskId);
    if (!card) return '';
    if (card.state === 'running') {
      const lock = readTaskLock(REPO_ROOT, taskId);
      const who = lock?.pid ? ` (lock holder pid ${lock.pid}${lock.cmd ? `, ${lock.cmd}` : ''})` : '';
      return `${CRLF_N}  queue card "${taskId}" is in running/ — likely being worked by another agent${who}.`;
    }
    return `${CRLF_N}  queue card "${taskId}" is in ${card.state}/.`;
  } catch { return ''; }
}

// 返回认领结果：'closure-skip'（编排器上下文）| 'no-card' | 'claimed' |
// 'already-running'（卡已被认领，不重复认领）| 'other-state'（非 pending 卡不动）。
function claimCardFor(taskId) {
  if (process.env.ORCHESTRATOR_CLOSURE === '1') return 'closure-skip';
  const card = queueCardOf(taskId);
  if (!card) return 'no-card';
  if (card.state === 'running') {
    console.log(`Queue card "${taskId}" is already in running/ — someone claimed it; proceeding (branch/worktree checks below still guard double execution).`);
    return 'already-running';
  }
  if (card.state !== 'pending') {
    console.warn(`WARNING: queue card "${taskId}" is in ${card.state}/ — claim skipped. Use orchestrator resume/abandon for non-pending cards.`);
    return 'other-state';
  }
  const lock = acquireTaskLock(REPO_ROOT, taskId, `feature-branch start ${taskId}`);
  if (!lock.held) {
    const owner = lock.owner ?? {};
    die(`task "${taskId}" is already claimed (lock holder pid ${owner.pid}${owner.cmd ? `, ${owner.cmd}` : ''}${owner.acquired_at ? `, since ${owner.acquired_at}` : ''}) — two agents must not drive the same task.${CRLF_N}  Wait for the holder to finish; a stale lock (holder dead or heartbeat quiet for 60s) is taken over automatically — no manual cleanup needed.`); // 锁判活带心跳/属主校验，不提供「终止 pid X」的误杀指引
  }
  try {
    ensureQueue(queueRoot(REPO_ROOT)); // moveCard 的 rename 需要目标状态目录存在（临时仓库/手建队列常缺 running/）
    moveCard(queueRoot(REPO_ROOT), taskId, 'pending', 'running');
  } catch (e) {
    releaseTaskLock(REPO_ROOT, taskId);
    die(`claim failed: could not move queue card "${taskId}" pending → running: ${String(e.message).trim()}`);
  }
  try {
    appendEvent(logDir(REPO_ROOT, taskId), 'manual_claimed', { pid: process.pid, cmd: `feature-branch start ${taskId}` });
  } catch { /* 事件留痕尽力而为 */ }
  console.log(`Queue card "${taskId}" claimed: pending → running. Other agents and orchestrator drains will skip it.`);
  return 'claimed';
}

// worktree add 失败时的认领回滚：卡回 pending/、锁释放（start 进程仍存活，
// releaseTaskLock 按 pid 匹配放行）。回滚失败只告警不掩盖原始错误。
function rollbackClaim(taskId) {
  try {
    moveCard(queueRoot(REPO_ROOT), taskId, 'running', 'pending');
    releaseTaskLock(REPO_ROOT, taskId);
    console.warn(`Claim rolled back: queue card "${taskId}" returned to pending/, task lock released.`);
  } catch (e) {
    console.warn(`WARNING: claim rollback failed — card "${taskId}" may be left in running/ (move it back manually, or just re-run start): ${String(e.message).trim()}`);
  }
}

function cmdStart(taskId) {
  dieIfMidMerge(`start ${taskId}`);
  // 车道来自卡面（kind，缺省 feature）：hotfix/chore/spike 走各自分支前缀——
  // 分支类型不再只有一种，队列与回合并义务据此可判定。
  const lane = cardLaneOf(taskId);
  const branch = branchForLane(lane, taskId);
  const wtPath = path.join(WORKTREES_DIR, taskId);

  if (hasLocalBranch(branch)) {
    die(`branch ${branch} already exists. Pick another task-id, or run "finish ${taskId}" to merge & clean it up.${claimHintFor(taskId)}`);
  }
  if (listWorktrees().some((t) => path.resolve(t.path) === path.resolve(wtPath))) {
    die(`worktree ${wtPath} already registered. Pick another task-id or clean up first.${claimHintFor(taskId)}`);
  }

  const claimed = claimCardFor(taskId) === 'claimed';
  const base = baseBranch();
  try {
    git(['worktree', 'add', wtPath, '-b', branch, base]);
  } catch (e) {
    if (claimed) rollbackClaim(taskId);
    die(`git worktree add failed (${wtPath}):${CRLF_N}  ${String(e.message).trim()}`);
  }
  writeNotesStub(taskId, wtPath, lane);

  // One-time environment setup (e.g. dependency install) so the worktree is immediately
  // testable — the top friction point for parallel agents: a fresh worktree has no
  // node_modules and every agent would otherwise discover and run the install by hand.
  // Failure is a warning, not an abort: the worktree itself is fine and the command can
  // be re-run manually (a failed install is often transient — network, lock contention).
  const setupCmds = loadWorkflowConfig().setupCmd;
  let setupFailed = false;
  for (const cmd of setupCmds || []) {
    console.log(`Running setup inside the worktree: ${cmd}`);
    const s = spawnSync(cmd, { cwd: wtPath, stdio: 'inherit', shell: true });
    if (s.status !== 0) {
      setupFailed = true;
      console.warn(`WARNING: setup failed (exit ${s.status}). The worktree is ready, but run the setup manually before testing:` + CRLF_N +
        `  cd "${wtPath}" && ${cmd}`);
    }
  }
  const setupNote = !setupCmds || setupCmds.length === 0
    ? ''
    : setupFailed
      ? '\n  setup:  FAILED — re-run the setup command manually inside the worktree before testing.'
      : '\n  setup:  done.';

  console.log(`Worktree ready:
  path:   ${wtPath}
  branch: ${branch} (based on ${base})
  lane:   ${lane}${lane === 'hotfix' ? ' (finish 后必须 backport 到生产分支)' : ''}${setupNote}

Next steps:
  0. Fill in NOTES.md (handoff doc) in the worktree — goals/plan first, keep it updated; if the task is left unfinished, the next agent continues from it.
  1. Edit files ONLY inside the worktree path above (use absolute paths).
  2. Commit inside the worktree: git -C "${wtPath}" add -A && git -C "${wtPath}" commit -m "..."
  3. Self-test inside the worktree: run the testCmd from .agents/workflow.json (cwd = worktree path).
  4. Integrate back: node .agents/scripts/feature-branch.mjs finish ${taskId}`);
}

// finish 成功后的卡归位（仅人工路径）：认领产生的 running/ 卡直接落 merged/——
// 工作已合并进主干，与编排器闭环的 awaiting-human→merged 同一终态。
// 编排器路径绝不在此动卡（approve 的 finish 带 ORCHESTRATOR_GATE_HEAD；闭环
// 状态机 running→reviewing→awaiting-human→merged 才是卡的归属方），否则
// doApprove 之后的 awaiting-human→merged 迁移会因源目录无卡而炸。
function settleCardAfterFinish(taskId) {
  if (process.env.ORCHESTRATOR_GATE_HEAD || process.env.ORCHESTRATOR_CLOSURE === '1') return;
  let card;
  try {
    card = queueCardOf(taskId);
  } catch { return; }
  if (!card) return;
  if (card.state !== 'running') {
    console.log(`Queue card "${taskId}" is in ${card.state}/ — left for the orchestrator state machine.`);
    return;
  }
  try {
    ensureQueue(queueRoot(REPO_ROOT)); // rename 目标目录 merged/ 可能尚未建（同认领路径）
    moveCard(queueRoot(REPO_ROOT), taskId, 'running', 'merged');
    try { appendEvent(logDir(REPO_ROOT, taskId), 'manual_merged', { pid: process.pid }); } catch { /* 尽力而为 */ }
    console.log(`Queue card "${taskId}" settled: running → merged.`);
  } catch (e) {
    console.warn(`WARNING: could not settle queue card "${taskId}" (running → merged) — move it manually: ${String(e.message).trim()}`);
  }
}

// —— 撞窗防护：活跃任务锁扫描与 marker 契约 ——

// 只读扫描活跃的编排器任务锁（.agents/state/.run-<task-id>.lock）：判活复用
// task-lock.mjs 的 taskLockLooksLive（心跳优先，旧版锁 isAlive+30min 兜底），只探测锁
// 文件本身、不真起/不杀任何进程。调度器级 .scheduler-lock.json 等其他文件名不匹配正则。
// excludeTaskIds：finish 全程持自己的任务锁，须排除；目录不存在（项目未启用 orchestrator）
// 或锁读取失败（坏锁按不活计）一律返回 []。
function scanLiveTaskLocks(repoRoot, { excludeTaskIds = [] } = {}) {
  let entries;
  try {
    entries = fs.readdirSync(stateRoot(repoRoot));
  } catch {
    return [];
  }
  const excluded = new Set(excludeTaskIds);
  const live = [];
  for (const name of entries) {
    const m = /^\.run-(.+)\.lock$/.exec(name);
    if (!m) continue;
    const taskId = m[1];
    if (excluded.has(taskId)) continue;
    let info = null;
    try {
      info = readTaskLock(repoRoot, taskId);
    } catch { /* 坏锁（含非法 id 的路径校验失败）按不活计 */ }
    if (!taskLockLooksLive(info)) continue;
    live.push({
      taskId,
      holder: info?.cmd ?? '',
      pid: info?.pid ?? null,
      beatAgeMs: Number.isFinite(info?.beat) ? Date.now() - info.beat : null,
    });
  }
  return live;
}

function describeCollisionSource(s) {
  const beat = s.beatAgeMs === null ? '旧版锁' : `心跳 ${Math.max(0, Math.round(s.beatAgeMs / 1000))}s 前`;
  return `${s.taskId}（${s.holder || '未知命令'}, pid ${s.pid ?? '?'}, ${beat}）`;
}

// 读撞窗签名 marker（host-guard 归因命中时落盘到 worktree 的编排器运行态目录
// .agents/state/ 下——queue/logs 等簿记面本就不进提交，描述符派生路径不依赖 npm
// 形态）。返回 { at, summary,
// sources }；不存在/损坏 → null；超龄（≥15min）视为上一次会话残留，顺手 unlink 后返回
// null，不误触发等待重试。
function readCollisionMarker(markerPath) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
  } catch {
    return null;
  }
  const stale = !Number.isFinite(data?.at) || Date.now() - data.at >= COLLISION_MARKER_MAX_AGE_MS;
  if (stale) {
    try { fs.rmSync(markerPath, { force: true }); } catch { /* 尽力而为 */ }
    return null;
  }
  return data;
}

// 持锁期间每次让出事件循环 / 同步长阻塞之后、继续动基准分支之前复查：锁仍是自己的，否则 die。
// 醒来时锁已易主 = 另一个 finish 正在自己的 rebase/merge，本进程再往下走就是双 finish 同撞 git。
function dieUnlessFinishLockOwned(stage, taskId) {
  const info = readLockJson(FINISH_LOCK);
  if (info?.pid === process.pid) return;
  const owner = info ? `现属 pid ${info.pid ?? '?'}${info.task ? `（task "${info.task}"）` : ''}` : '锁文件已不存在';
  die(`finish 锁已易主（${stage}期间，${owner}），本进程（pid ${process.pid}）不再继续，以免与接管者同时 rebase/merge。` + CRLF_N +
    `  等接管者完成后重跑：node .agents/scripts/feature-branch.mjs finish ${taskId}`);
}

// 等编排器静默（活跃任务锁清空）：每 30s 复扫，每轮打印一句提示让人知道 finish 没挂死；
// 上限 10min——超时 die（编排器长跑不退，硬重跑大概率再撞，不假装成功）。
// 必须异步等待：本进程此时持着 .finish.lock，靠 setInterval 心跳续 beat，只有让出事件循环
// 心跳才走得动。同步睡眠（sleepSyncMs）会冻结事件循环，beat 停更超 60s 即被判陈锁——排队的
// 下一个 finish 删锁接管、开始自己的 rebase/merge（DM-04）。醒来后由调用方复查锁归属。
async function waitForOrchestratorQuiet(taskId) {
  const waitStartMs = Date.now();
  for (;;) {
    const live = scanLiveTaskLocks(REPO_ROOT, { excludeTaskIds: [taskId] });
    if (live.length === 0) return;
    const elapsedS = Math.floor((Date.now() - waitStartMs) / 1000);
    if (Date.now() - waitStartMs >= COLLISION_WAIT_MAX_MS) {
      die(`等待编排器静默超时（已等 ${elapsedS}s / 上限 10min），仍有活跃任务锁：` + CRLF_N +
        live.map((s) => `  - ${describeCollisionSource(s)}`).join(CRLF_N) + CRLF_N +
        `  编排器长时间不退：等它收工后重跑 finish，或确需强行可设 AGENTS_ALLOW_COLLISION_WINDOW=1（自担 host-guard 对账红风险）。`);
    }
    console.log(`检测到活跃编排器任务锁 ${live.map((s) => s.taskId).join(', ')}，等待静默…（已等 ${elapsedS}s / 上限 10min）`);
    await new Promise((resolve) => setTimeout(resolve, collisionPollMs()));
  }
}

async function cmdFinish(taskId, args) {
  let skipTest = args.includes('--skip-test');
  const msgIdx = args.indexOf('--message');
  const mergeMsg = msgIdx >= 0 ? args[msgIdx + 1] : undefined;
  let wtPath = path.join(WORKTREES_DIR, taskId); // 命中 worktree 后改用 git 给的规范路径

  acquireFinishLock(taskId);
  dieIfMidMerge(`finish ${taskId}`);

  const trees = listWorktrees();
  const wt = trees.find((t) => samePath(t.path, wtPath) || parseTaskBranch(t.branch)?.taskId === taskId);
  if (wt) wtPath = wt.path; // 统一用 git 的规范路径（短/长路径混用会让 worktree remove 失配）
  if (!wt) {
    // No worktree left but a task branch is still here — a previous finish died during
    // post-merge cleanup. Finish that cleanup instead of failing (idempotent re-run).
    const leftoverBranch = taskBranchFor(taskId);
    if (!leftoverBranch) die(`no worktree for task "${taskId}" (expected ${wtPath}). Run "start ${taskId}" first, or check "list".`);
    try {
      git(['branch', '-d', leftoverBranch]); // -d refuses to delete unmerged branches on its own
    } catch (e) {
      die(`no worktree for task "${taskId}", and deleting leftover branch ${leftoverBranch} failed (likely unmerged):` + CRLF_N + `  ${String(e.message).trim()}`);
    }
    const shellFail = removeWorktreeDir(wtPath);
    if (shellFail) console.warn(`WARNING: could not remove leftover directory ${wtPath}: ${shellFail}`);
    console.log(`Worktree already gone; deleted leftover branch ${leftoverBranch}. Cleanup complete.`);
    return;
  }
  // 车道从 worktree 的分支名反推（分支是运行期权威）：feature/ hotfix/ chore/ spike/ 都认，
  // 其余分支拒绝——避免把一个手工分支当任务卡收尾。
  const laneBranch = parseTaskBranch(wt.branch);
  if (!laneBranch || laneBranch.taskId !== taskId) {
    die(`worktree ${wtPath} is on branch "${wt.branch}", which is not a task lane branch for "${taskId}" (expected ${LANES.map((l) => `${l}/${taskId}`).join(' | ')}). Aborting.`);
  }
  const branch = wt.branch;
  const lane = laneBranch.kind;

  // Soft gate (non-blocking): a NOTES.md still carrying the start template's placeholder
  // means the handoff doc was never filled in — if this session dies mid-task, the next
  // agent can only reverse-engineer the intent from the diff. Warn loudly but never
  // block: NOTES.md never merges into the mainline, so it is not a code risk.
  let notesStillTemplate = false;
  try {
    notesStillTemplate = fs.readFileSync(notesPathFor(wtPath), 'utf8').includes('<一句话说明本任务要达成什么>');
  } catch { /* no NOTES.md (or unreadable) — nothing to warn about */ }
  if (notesStillTemplate) {
    // 软提示走 stdout，不走 stderr：脚本化调用方（CI / 编排器 / PowerShell 管道）常把
    // stderr 当失败信号，成功路径上的建议会把「成功」染成红色（2026-12 实证：finish 已
    // 打印 Merged + Cleaned up，外层却因这条 stderr 判 exit 1）。stderr 只留给真失败。
    console.log(`NOTE: NOTES.md is still the unfilled start template — if this task is interrupted, the next agent can only reverse-engineer the handoff from the diff. Fill it in (goals/plan now, progress as you go): ${notesPathFor(wtPath)}`);
  }

  // NOTES.md is a worktree-local handoff doc — never merged into the branch. Drop the
  // file, and if an earlier `git add -A` committed it, remove it from the branch with a
  // dedicated commit BEFORE the dirty check (deleting a tracked file is itself dirty).
  const notesPath = notesPathFor(wtPath);
  if (fs.existsSync(notesPath)) fs.rmSync(notesPath);
  if (gitInDir(wtPath, ['ls-files', '--', 'NOTES.md']).trim()) {
    gitInDir(wtPath, ['rm', '--quiet', '--', 'NOTES.md']);
    gitInDir(wtPath, ['commit', '--no-verify', '-m', 'chore: remove worktree-local NOTES.md (never merged into mainline)']);
    console.log('NOTES.md had been committed to the branch; removed it automatically (never merged).');
  }

  // worktree must be committed/clean before we touch it
  const dirty = gitInDir(wtPath, ['status', '--porcelain']);
  if (dirty) {
    die(`worktree has uncommitted changes. Commit (or stash) inside ${wtPath} first:\n  git -C "${wtPath}" status --short`);
  }

  const base = baseBranch();
  const behind = Number(git(['rev-list', '--count', `${branch}..${base}`])) || 0;

  // Gate 快捷路径（merge-verify-once）：orchestrator 的 npm_test 门禁已对当前树全量
  // 跑过一遍时，approve 调 finish 带 --skip-test + ORCHESTRATOR_GATE_HEAD，锁内不再
  // 重跑一遍。跳过必须两条同时成立，任一不满足打印原因并回落全量（门禁强度不降）：
  //   a) 基准分支未前进（behind == 0）——rebase 是 no-op，合并树就是 gate 验证过的那棵；
  //   b) worktree HEAD 与 gate 记录一致——gate 到 approve 之间分支上没有新提交。
  // 人工 --skip-test（纯文档改动等既有用途）不带该环境变量，保持原语义原样跳过。
  if (skipTest && process.env.ORCHESTRATOR_GATE_HEAD) {
    const gateHead = process.env.ORCHESTRATOR_GATE_HEAD.trim();
    const wtHead = gitInDir(wtPath, ['rev-parse', 'HEAD']).trim();
    // HEAD 直接相等是常见情形；不等时排除 NOTES.md 再比一次树——worker 常用 git add -A
    // 把 NOTES.md 一起提交进分支，finish 又在 gate 之后把它移除（上方专用提交），
    // HEAD 因此前进一提交，但除 NOTES.md 外的树与 gate 验证时完全一致，不应回落全量。
    const sameTree = wtHead === gateHead || treeSameExceptNotes(gateHead, wtHead);
    if (behind === 0 && sameTree) {
      console.log(`Gate already verified this exact tree (head ${gateHead.slice(0, 7)}, ${base} not advanced) — skipping the duplicate full test run.`);
    } else {
      skipTest = false;
      const why = behind > 0
        ? `${base} advanced by ${behind} commit(s) since the gate run`
        : `worktree tree changed since the gate run (${gateHead.slice(0, 7)} -> ${wtHead.slice(0, 7)})`;
      console.log(`--skip-test declined (${why}) — running the full verification instead.`);
    }
  }

  // 1) rebase onto the latest base branch so integration conflicts surface HERE, not on the base branch
  if (behind > 0) {
    console.log(`Rebasing ${branch} onto ${base} (${behind} new commit(s))...`);
    const r = spawnSync('git', ['rebase', base], { cwd: wtPath, stdio: 'inherit' });
    if (r.status !== 0) {
      die(`rebase has conflicts. Resolve them inside ${wtPath}:
  cd "${wtPath}"   # fix conflicted files
  git -C "${wtPath}" add -A && git -C "${wtPath}" rebase --continue
then re-run: node .agents/scripts/feature-branch.mjs finish ${taskId}`);
    }
    // 同步 rebase 期间心跳同样停更（通常秒级，但卡顿超陈锁阈值就会被接管）：
    // 继续跑门禁/合并前先复查锁归属
    dieUnlessFinishLockOwned('git rebase', taskId);
  } else {
    console.log(`${branch} is up to date with ${base}.`);
  }

  // 合并前记下基线 tip 与分支 tip：hotfix 的回合并欠条需要精确提交清单，而 finish
  // 之后分支即被删除，事后无法反推。
  const baseBefore = git(['rev-parse', base]);
  const branchHead = gitInDir(wtPath, ['rev-parse', 'HEAD']);

  // 2) nothing to merge? 零提交多为 worker 漏提交：旧逻辑静默删 worktree+分支后 exit 0，
  // 把假合并伪装成成功并销毁现场（闭环路径已被 doApprove 零提交门拦截，这里是人工直跑的残余路径）。
  const ahead = git(['rev-list', '--count', `${base}..${branch}`]);
  if (Number(ahead) === 0) {
    die(`${branch} has no commits relative to ${base} — usually the worker made changes but never committed them. Nothing was merged; the worktree is kept at ${wtPath} for manual review.
  cd "${wtPath}"   # inspect what the worker left behind
  git -C "${wtPath}" status --short
  git -C "${wtPath}" add -A && git -C "${wtPath}" commit -m "..."
then re-run: node .agents/scripts/feature-branch.mjs finish ${taskId}
If the task truly has no deliverable, clean up manually: git worktree remove "${wtPath}" && git branch -d ${branch}`);
  }

  // 3) verification (testCmd from .agents/workflow.json) inside the worktree — all green before delivery
  if (!skipTest) {
    const testCmds = loadWorkflowConfig().testCmd;
    if (!testCmds) {
      console.log('No testCmd in .agents/workflow.json; skipping the verification step.');
    } else {
      // 3a) 撞窗预检：门禁开跑前扫活跃编排器任务锁，命中即秒级拒绝——测试窗口与编排器
      // 卡片流转并发会撞 host-guard 哨兵（fail-closed 必红），与其白烧 5–9 分钟套件再红，
      // 不如开测前就给出三个出路。豁免键给确需强行的场景。
      if (process.env.AGENTS_ALLOW_COLLISION_WINDOW !== '1') {
        const colliding = scanLiveTaskLocks(REPO_ROOT, { excludeTaskIds: [taskId] });
        if (colliding.length) {
          die(`finish 预检发现编排器正在活跃（${colliding.length} 个活跃任务锁）——finish 的测试窗口与编排器卡片流转并发会撞 host-guard（fail-closed 必红），白烧 5–9 分钟。` + CRLF_N +
            colliding.map((s) => `  - ${describeCollisionSource(s)}`).join(CRLF_N) + CRLF_N +
            `  出路（三选一）：` + CRLF_N +
            `  1. 等编排器静默后重跑 finish` + CRLF_N +
            `  2. 纯文档改动可 --skip-test` + CRLF_N +
            `  3. 确需强行可设 AGENTS_ALLOW_COLLISION_WINDOW=1（自担 host-guard 对账红风险）`);
        }
      }
      // 3b) 门禁主循环，外层包装撞窗等待重试：host-guard 归因命中时落在 worktree 编排器
      // 运行态目录 .agents/orchestrator/.orch-collision.flag（外部机器契约，刻意不随 layout v3 迁移；stdio 直通的 live
      // 输出无法承载）。
      // 门禁首红且读到新鲜 marker → 等编排器静默（waitForOrchestratorQuiet）→ 自动重跑
      // 一次（至多 2 次尝试）；重跑仍红且 marker 再现 → 带第二次归因摘要 die，不再重试；
      // 无签名 / 陈旧签名 → 完全按现状 die（真失败不陪葬）。
      // 跨组件契约：writer 是仓库外的机器级 host-guard，路径由 manifest.layout.externalContracts
      // 声明（layout v3 刻意不搬，改了等于和未升级的哨兵失联）。
      const markerPath = externalContractPath(wtPath, 'collisionMarker', path.join('.agents', 'orchestrator', '.orch-collision.flag'));
      for (let attempt = 1; ; attempt++) {
        let failedCmd = null;
        let failedTimedOut = false;
        for (const cmd of testCmds) {
          console.log(`Running verification inside the worktree: ${cmd}`);
          // 超时必须有（本进程持有 .finish.lock，挂死的验证命令会无限期霸锁），且超时按
          // 进程树收割：runCmd 用 detached（unix 进程组）spawn + killTree（win32 taskkill
          // /T /F）——旧实现 spawnSync timeout 只杀 shell 直接子进程，vitest/node 孙进程树
          // 全部孤儿化，Windows 上锁住 worktree 句柄令清理 rename 报 EBUSY/EPERM。stdio
          // 直通保持 live 输出（人工 finish 可见进度；approve 路径本就整段捕获回放）。
          const timeoutMs = finishTestTimeoutMs();
          const t = await runCmd(cmd, wtPath, timeoutMs, { inherit: true });
          if (!t.ok) {
            failedCmd = cmd;
            failedTimedOut = t.timedOut === true;
            break;
          }
        }
        const dieVerificationFailed = () => die(`verification failed on ${branch} ("${failedCmd}")${failedTimedOut ? ` —— 超时（${Math.round(finishTestTimeoutMs() / 60000)}min）被终止，已按进程树收割（含孙进程孤儿），检查是否有挂死的测试进程` : ''}. Fix inside ${wtPath}, commit, then re-run finish. ` +
          `(Use --skip-test only for changes that cannot affect behavior, e.g. pure docs.)`);
        if (!failedCmd) break; // 全绿 → 进入合并步骤
        if (attempt >= 2) {
          // 重跑仍红：marker 再现 → 带第二次归因摘要 die（不再重试）；否则真失败，现状 die
          const again = readCollisionMarker(markerPath);
          if (again) {
            die(`重跑验证仍失败（"${failedCmd}"）且撞窗签名再现——不再自动重试。第二次归因摘要：${again.summary}；sources: ${JSON.stringify(again.sources)}` + CRLF_N +
              `  编排器仍在与 finish 并发跑：等它静默后重跑 finish，或确需强行可设 AGENTS_ALLOW_COLLISION_WINDOW=1。`);
          }
          dieVerificationFailed();
        }
        if (process.env.AGENTS_ALLOW_COLLISION_WINDOW === '1') dieVerificationFailed(); // 豁免键：跳过 marker 等待重试，按现状 die
        const marker = readCollisionMarker(markerPath);
        if (!marker) dieVerificationFailed(); // 无签名 / 陈旧签名（已顺手 unlink）→ 真失败，现状 die
        // 新鲜签名：读后立即删除（防同 marker 二次触发），等编排器静默后自动重跑一次
        try { fs.rmSync(markerPath, { force: true }); } catch { /* 尽力而为 */ }
        console.log(`检测到撞窗签名（${Math.max(0, Math.round((Date.now() - marker.at) / 1000))}s 前，summary: ${marker.summary}）——等待编排器静默后自动重跑验证（至多一次）。`);
        await waitForOrchestratorQuiet(taskId);
        dieUnlessFinishLockOwned('等待编排器静默', taskId);
        console.log('编排器已静默，重跑验证…');
      }
    }
  }

  // 4) merge into the base branch from the primary worktree (must be checked out on the base branch)
  if (currentBranch() !== base) {
    die(`main repo is on branch "${currentBranch()}", but merge target is "${base}". ` +
      `Switch the main repo first: git checkout ${base} (commit or stash local changes).`);
  }
  // main checkout must be clean too: a dirty base branch makes the merge fail midway
  // (or entangle unrelated local edits in the conflict resolution). 只看已跟踪改动
  //（-uno）：未跟踪文件不参与合并、不会纠缠冲突（编排器测试的临时仓库里 worktrees/
  // 目录必然存在，真机仓库也常有本地未跟踪文件），把它们算脏是误伤。
  if (git(['status', '--porcelain', '--untracked-files=no'])) {
    die(`main repo (${base}) has uncommitted changes. Commit or stash them first:\n  git status --short`);
  }
  const message = mergeMsg || `Merge branch '${branch}'`;
  try {
    git(['merge', '--no-ff', branch, '-m', message]);
  } catch (e) {
    // A conflicted merge leaves the main checkout dangling in merging state (MERGE_HEAD):
    // a plain re-run would then die on the dirty check with advice ("Commit or stash")
    // that is wrong for a pending merge. Abort to restore the pre-merge commit so the
    // main checkout is clean for the retry, then surface the conflict with the same
    // guidance as the rebase path above (resolve inside the worktree — conflicts are
    // never auto-resolved here). Any other failure keeps the raw git error.
    let midMerge = false;
    try {
      midMerge = fs.existsSync(path.resolve(REPO_ROOT, git(['rev-parse', '--git-path', 'MERGE_HEAD'])));
    } catch { /* git unusable — fall through to the raw error below */ }
    if (midMerge) {
      let abortErr = null;
      try { git(['merge', '--abort']); } catch (aErr) { abortErr = aErr; }
      if (abortErr) {
        console.warn(`WARNING: could not abort the pending merge — run "git merge --abort" manually in ${REPO_ROOT}, then re-run finish:` + CRLF_N +
          `  ${String(abortErr.message).trim()}`);
      } else {
        console.log(`Pending merge aborted — main checkout restored to a clean ${base}.`);
      }
      die(`merge of ${branch} into ${base} has conflicts. Resolve them inside ${wtPath}:
  cd "${wtPath}"   # fix conflicted files
  git -C "${wtPath}" add -A && git -C "${wtPath}" rebase ${base}
then re-run: node .agents/scripts/feature-branch.mjs finish ${taskId}`);
    }
    die(`merge of ${branch} into ${base} failed (no merging state left behind — not a conflict):` + CRLF_N +
      `  ${[String(e.message).trim(), String(e.stderr ?? '').trim()].filter(Boolean).join(CRLF_N + '  ')}`);
  }
  console.log(`Merged ${branch} into ${base} (--no-ff).`);

  // 4b) hotfix 车道：修复已落主干，但生产分支还没有——落一张回合并欠条（TBD 主干先行
  // 纪律）。这里只记账 + 打命令，绝不自动改生产分支：补丁发布仍是人工动作。
  if (requiresBackport(lane)) {
    const production = loadWorkflowConfig().productionBranch || 'main';
    const commits = git(['rev-list', '--reverse', `${baseBefore}..${branchHead}`]).split('\n').map((s) => s.trim()).filter(Boolean);
    if (!commits.length) {
      console.warn(`WARNING: hotfix ${taskId} 合并后没有可回合并的提交（${baseBefore.slice(0, 7)}..${branchHead.slice(0, 7)} 为空）——回合并欠条未生成，请人工核对。`);
    } else {
      recordBackportObligation({ taskId, lane, base, production, mergeSha: git(['rev-parse', base]), commits });
    }
  }

  // 5) cleanup — the merge already succeeded, so a cleanup failure must be reported as
  // such (not crash with a bare stack) and must be retryable via a plain finish re-run.
  const cleanupFails = cleanupTaskWorktree({ branch, wtPath });
  if (cleanupFails.length) {
    console.warn(`WARNING: merged ${branch} into ${base} successfully, but cleanup failed:` + CRLF_N + cleanupFails.map((m) => '  - ' + m).join(CRLF_N) + CRLF_N + lockHint(wtPath) + CRLF_N + `Re-run: node .agents/scripts/feature-branch.mjs finish ${taskId}   (idempotent, finishes the cleanup)`);
    process.exitCode = 1;
  } else {
    console.log(`Cleaned up worktree ${wtPath} and branch ${branch}.`);
    settleCardAfterFinish(taskId);
  }
}

// —— 回合并（backport）：hotfix 车道的收尾动作 ——
// 纪律：修复必须已经落在 baseBranch（finish 保证），本命令只把同一批提交拣选到生产分支
// 并复跑门禁。不 push / 不 tag（发布永远人工）。冲突或门禁红一律回滚生产分支，不留半截。
async function cmdBackport(taskId, args) {
  const dryRun = args.includes('--dry-run');
  const skipTest = args.includes('--skip-test');
  const file = backportObligationPath(taskId);
  if (!fs.existsSync(file)) {
    die(`没有 "${taskId}" 的回合并欠条（${file}）。\n  欠条由 kind: hotfix 的卡在 finish 成功后自动生成；先确认卡面 kind，再 finish。普通 feature/chore/spike 车道不需要回合并。`);
  }
  let ob;
  try { ob = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { die(`回合并欠条损坏：${file}：${String(e.message)}`); }
  const cfg = loadWorkflowConfig();
  const production = String(ob.production || cfg.productionBranch || 'main').trim();
  const base = String(ob.base || baseBranch()).trim();
  if (!production || production === base) die(`回合并目标无效：生产分支 "${production}" 与基准分支 "${base}" 相同——本项目不需要 backport（修 workflow.json 的 productionBranch）。`);
  if (!hasLocalBranch(production)) die(`生产分支 "${production}" 不存在（workflow.json 的 productionBranch）。`);
  const commits = Array.isArray(ob.commits) ? ob.commits.filter(Boolean) : [];
  if (!commits.length) die(`回合并欠条没有提交清单（commits 为空）：${file}\n  多为 finish 时分支无独立提交；请人工核对后重做该 hotfix。`);
  if (ob.status === 'done') {
    console.log(`"${taskId}" 已回合并到 ${production}（${ob.applied_at ?? '时间未知'}）。重复执行无动作，如需重发请走新的 hotfix 卡。`);
    return;
  }

  console.log(`回合并计划：${taskId} → ${production}（${commits.length} 个提交）`);
  for (const c of commits) {
    let subject = c;
    try { subject = git(['log', '-1', '--format=%h %s', c]); } catch { /* 提交可能已被回收，原样显示 */ }
    console.log(`  cherry-pick ${subject}`);
  }
  if (dryRun) { console.log('\n（--dry-run：只列计划，未改动任何分支）'); return; }

  // backport 与 finish/queue 同样会变异主检出（切分支 + cherry-pick + 门禁），必须同持
  // .finish.lock 串行化（2026-12-11 TOCTOU 收口）：否则并发 finish 通过分支检查后、
  // merge 执行前的窄窗口里，本命令把 HEAD 切到生产分支，finish 的 merge 会静默落到
  // 错误分支。锁覆盖整个 backport 生命周期，进程退出时由 exit handler 清理（与 finish 同款）。
  acquireFinishLock(`backport-${taskId}`);
  dieIfMidMerge('backport');
  const orig = currentBranch();
  if (git(['status', '--porcelain', '--untracked-files=no'])) {
    die(`主检出不干净（${orig} 有未提交改动）。先提交或 stash，再重跑 backport。`);
  }
  const prodBefore = git(['rev-parse', production]);
  console.log(`\n切到 ${production}（原分支 ${orig}）…`);
  const restore = () => { try { git(['checkout', orig]); } catch { console.warn(`WARNING: 切回 ${orig} 失败，请手动 git checkout ${orig}`); } };
  try {
    git(['checkout', production]);
  } catch (e) {
    die(`切到 ${production} 失败：${String(e.message).trim()}`);
  }

  for (const sha of commits) {
    const r = spawnSync('git', ['cherry-pick', '-x', sha], { cwd: REPO_ROOT, stdio: 'inherit' });
    if (r.status === 0) continue;
    // 空拣选（补丁已在生产分支上 = 幂等重跑）：git 留下 CHERRY_PICK_HEAD 但工作树干净。
    // 不能用 --empty=drop（Windows 发行版 git 2.42 尚未支持该开关，会直接 usage 退出）。
    let midPick = false;
    try { midPick = Boolean(git(['rev-parse', '--verify', '--quiet', 'CHERRY_PICK_HEAD'])); } catch { midPick = false; }
    if (midPick && !git(['status', '--porcelain', '--untracked-files=no'])) {
      console.warn(`提交 ${sha.slice(0, 7)} 的补丁已在 ${production} 上（空拣选），跳过。`);
      try { git(['cherry-pick', '--quit']); } catch { /* 尽力而为 */ }
      continue;
    }
    try { git(['cherry-pick', '--abort']); } catch { /* 无进行中的 pick：尽力而为 */ }
    try { git(['reset', '--hard', prodBefore]); } catch { /* 尽力而为 */ }
    restore();
    die(`cherry-pick ${sha.slice(0, 7)} 到 ${production} 有冲突，已回滚到 ${prodBefore.slice(0, 7)}。\n  处理方式：回到主干把修复做得更小更容易搬（推荐），或人工在 ${production} 上拣选解决后自行发布。`);
  }

  if (!skipTest) {
    const testCmds = loadWorkflowConfig().testCmd ?? [];
    if (!testCmds.length) {
      console.log('（workflow.json 未配置 testCmd：本次只做 cherry-pick，未验证）');
    } else {
      for (const cmd of testCmds) {
        console.log(`在 ${production} 上验证：${cmd}`);
        const t = await runCmd(cmd, REPO_ROOT, finishTestTimeoutMs(), { inherit: true });
        if (!t.ok) {
          try { git(['reset', '--hard', prodBefore]); } catch { /* 尽力而为 */ }
          restore();
          die(`回合并验证失败（"${cmd}"），已把 ${production} 回滚到 ${prodBefore.slice(0, 7)}。修好主干后重跑 backport。`);
        }
      }
    }
  }

  const appliedAt = new Date().toISOString();
  const headAfter = git(['rev-parse', production]);
  writeJsonAtomic(file, {
    ...ob,
    production,
    commits,
    status: 'done',
    applied_at: appliedAt,
    production_head: headAfter,
    attempts: [...(Array.isArray(ob.attempts) ? ob.attempts : []), { at: appliedAt, from: prodBefore, to: headAfter, ok: true }],
  });
  try { appendEvent(logDir(REPO_ROOT, taskId), 'backport_applied', { production, from: prodBefore, to: headAfter, commits: commits.length }); } catch { /* 尽力而为 */ }
  restore();
  console.log(`\n已回合并 ${commits.length} 个提交到 ${production}（${prodBefore.slice(0, 7)} → ${headAfter.slice(0, 7)}），门禁${skipTest ? '已跳过' : '全绿'}。`);
  console.log('发布仍是人工动作（确认后）：');
  console.log(`  git checkout ${production} && git tag -a vX.Y.Z -m "vX.Y.Z"`);
  console.log(`  <envPrefix>_ALLOW_RELEASE=1 git push origin ${production}`);
  console.log(`  <envPrefix>_ALLOW_RELEASE=1 git push origin vX.Y.Z`);
  console.log(`已切回 ${orig}；欠条：${file}`);
}

// —— 合并队列（merge train）：一批候选、一次门禁、红则缩批找元凶 ——
// 与 orchestrator 的自动合并互不影响：本命令只处理人工/agent 建的任务 worktree。
// 队列顺序 hotfix > feature > chore > spike；每个候选仍是 --no-ff 合并（保留分支信息）。
const QUEUE_WORKTREE = path.join(WORKTREES_DIR, '.merge-queue');

/** 未提交改动（排除 worktree 本地的 NOTES.md——交接文档永不入库，不算待提交产出）。 */
function dirtyExceptNotes(dir) {
  return gitInDir(dir, ['status', '--porcelain'])
    .split('\n')
    .filter((line) => line.trim() && !/NOTES\.md$/.test(line.trim()))
    .join('\n');
}

function collectQueueCandidates() {
  const base = baseBranch();
  const candidates = [];
  const skipped = [];
  for (const t of listWorktrees()) {
    if (samePath(t.path, QUEUE_WORKTREE)) continue;
    const parsed = parseTaskBranch(t.branch);
    if (!parsed) continue;
    const id = parsed.taskId;
    if (taskLockLooksLive(readTaskLock(REPO_ROOT, id))) { skipped.push({ id, lane: parsed.kind, reason: '任务锁存活（疑似有 agent 在跑）' }); continue; }
    // 卡在 running/ 是队列的合法候选态：agent 停工后、合入前，卡一直停在 running/，
    // 由 finish/queue 的合并动作落 merged/——硬跳过会卡死编排器闭环。但任务锁只在
    // 认领窗口持有、开发期不持锁，锁检查查不到在岗 agent，因此只**标注警示**不跳过
    // （与 list 的 [claimed] 同口径），由跑 queue 的人确认在岗 agent 确已停工。
    let claimed = false;
    try { claimed = queueCardOf(id)?.state === 'running'; } catch { claimed = false; }
    if (dirtyExceptNotes(t.path)) { skipped.push({ id, lane: parsed.kind, reason: 'worktree 有未提交改动' }); continue; }
    const ahead = Number(git(['rev-list', '--count', `${base}..${t.branch}`])) || 0;
    if (ahead === 0) { skipped.push({ id, lane: parsed.kind, reason: '相对基准分支零提交（多半漏提交）' }); continue; }
    // 记录收集时的分支 tip：验证的是这棵树，回放就必须还是这棵树（commitQueuePrefix
    // 回放前复查，防止验证与回放之间 tip 前进导致合入从未被验证过的提交）。
    const tip = git(['rev-parse', t.branch]);
    candidates.push({ id, lane: parsed.kind, branch: t.branch, wtPath: t.path, ahead, tip, claimed });
  }
  candidates.sort((a, b) => laneRank(a.lane) - laneRank(b.lane) || a.id.localeCompare(b.id));
  return { candidates, skipped, base };
}

function removeQueueWorktree() {
  try {
    if (listWorktrees().some((t) => samePath(t.path, QUEUE_WORKTREE))) {
      git(['worktree', 'remove', '--force', QUEUE_WORKTREE]);
    }
  } catch { /* 尽力而为 */ }
  removeWorktreeDir(QUEUE_WORKTREE);
  try { git(['worktree', 'prune']); } catch { /* 尽力而为 */ }
}

/** 把前 k 个候选合进临时集成分支并跑一次门禁；返回 { ok, at, reason }（at≠null = 合并冲突位置）。 */
async function verifyQueuePrefix(prefix, base) {
  removeQueueWorktree();
  git(['worktree', 'add', '--detach', QUEUE_WORKTREE, base]);
  for (let i = 0; i < prefix.length; i++) {
    const c = prefix[i];
    const r = spawnSync('git', ['merge', '--no-ff', c.branch, '-m', `queue: ${c.branch}`], { cwd: QUEUE_WORKTREE, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.status !== 0) {
      try { spawnSync('git', ['merge', '--abort'], { cwd: QUEUE_WORKTREE, stdio: 'ignore' }); } catch { /* 尽力而为 */ }
      return { ok: false, at: i, reason: `合并冲突（${c.branch}）` };
    }
  }
  const testCmds = loadWorkflowConfig().testCmd ?? [];
  if (!testCmds.length) return { ok: false, at: null, reason: 'workflow.json 未配置 testCmd——合并队列拒绝在无门禁时批量合并' };
  for (const cmd of testCmds) {
    const t = await runCmd(cmd, QUEUE_WORKTREE, finishTestTimeoutMs(), { inherit: true });
    if (!t.ok) return { ok: false, at: null, reason: `合并后门禁失败（${cmd}）` };
  }
  return { ok: true, at: null, reason: '' };
}

function commitQueuePrefix(prefix, base, batchId) {
  for (let i = 0; i < prefix.length; i++) {
    const c = prefix[i];
    try {
      git(['merge', '--no-ff', c.branch, '-m', `Merge batch ${batchId} [${i + 1}/${prefix.length}]`]);
    } catch (e) {
      die(`队列回放合并 ${c.branch} 失败（前 ${i} 个已落 ${base}）：${String(e.message).trim()}\n  剩余任务留在 worktree 中，逐个 finish 即可。`);
    }
    const fails = cleanupTaskWorktree({ branch: c.branch, wtPath: c.wtPath, force: true });
    try { appendEvent(logDir(REPO_ROOT, c.id), 'merge_queue_merged', { batch: batchId, position: i + 1, lane: c.lane }); } catch { /* 尽力而为 */ }
    if (fails.length) console.warn(`WARNING: ${c.id} 已合并，但清理失败：` + CRLF_N + fails.map((m) => `  - ${m}`).join(CRLF_N));
    else settleCardAfterFinish(c.id);
  }
}

async function cmdQueue(args) {
  const dryRun = args.includes('--dry-run');
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx >= 0 ? Math.max(1, Number.parseInt(args[limitIdx + 1], 10) || 10) : 10;
  const { candidates: all, skipped, base } = collectQueueCandidates();
  const candidates = all.slice(0, limit);
  if (!candidates.length) {
    console.log('没有可合并的任务（在跑 / 有未提交改动 / 零提交）。');
    for (const s of skipped) console.log(`  跳过 ${s.id}（${s.lane}）：${s.reason}`);
    return;
  }
  console.log(`合并队列（基于 ${base}）：${candidates.length} 个候选`);
  candidates.forEach((c, i) => console.log(`  ${i + 1}. ${c.id}（${c.lane}，${c.ahead} 个提交${c.claimed ? '，卡 running/·确认在岗 agent 已停工' : ''}）-> ${c.branch}`));
  for (const s of skipped) console.log(`  - 跳过 ${s.id}（${s.lane}）：${s.reason}`);
  if (dryRun) { console.log('\n（--dry-run：只列计划，未合并）'); return; }

  dieIfMidMerge('queue');
  if (currentBranch() !== base) die(`主检出不在 "${base}"（当前 ${currentBranch()}）——合并队列要求主检出停在基准分支。`);
  if (git(['status', '--porcelain', '--untracked-files=no'])) die('主检出不干净（有未提交改动）——合并队列要求干净工作树。');
  const live = scanLiveTaskLocks(REPO_ROOT, {});
  if (live.length) die(`编排器正在活跃（${live.length} 个任务锁）——合并队列会与套件窗口撞车。等静默后重跑，或逐个 finish。`);

  acquireFinishLock('merge-queue');
  const batchId = `mq-${new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14)}`;
  let result = null;
  let n = candidates.length;
  while (n >= 1) {
    const prefix = candidates.slice(0, n);
    console.log(`\n验证 ${prefix.length} 个候选（合并后跑一次门禁）…`);
    try {
      result = await verifyQueuePrefix(prefix, base);
    } catch (e) {
      removeQueueWorktree();
      die(`合并队列验证阶段异常：${String(e.message).trim()}`);
    }
    if (result.ok) break;
    if (result.at !== null) {
      console.log(`  ✗ ${result.reason}（第 ${result.at + 1} 个）——缩批到 ${result.at} 个`);
      n = result.at;
    } else {
      console.log(`  ✗ ${result.reason}——缩批重试`);
      n -= 1;
    }
  }
  if (!result?.ok) {
    removeQueueWorktree();
    die('整批无绿：最小候选也过不了门禁，本批一个都没合并。请逐个 finish 定位（或先修门禁）。');
  }
  const prefix = candidates.slice(0, n);
  const dropped = candidates.slice(n);
  // 回放前复查 tip：验证（合并进临时集成分支 + 门禁）与回放（合入基准分支）之间，
  // 候选分支可能被在岗 agent 推进了新提交——git merge 回放的是当前 tip，不是验证过的
  // 那棵树。宁可整批中止也不合入从未被验证过的提交（业界 merge queue 同款保守口径）。
  for (const c of prefix) {
    const nowTip = git(['rev-parse', c.branch]);
    if (nowTip !== c.tip) {
      removeQueueWorktree();
      die(`候选 ${c.id} 的分支 tip 在验证后发生了变化（${c.tip.slice(0, 7)} → ${nowTip.slice(0, 7)}）——本次验证结果已失效，未合入任何提交。\n  重新跑 queue 即可按最新 tip 重新组批验证。`);
    }
  }
  console.log(`\n✓ ${prefix.length} 个候选合并后门禁全绿，开始回放合并…`);
  commitQueuePrefix(prefix, base, batchId);
  removeQueueWorktree();
  console.log(`\n合并队列完成（${batchId}）：合并 ${prefix.length} 个${dropped.length ? `，落车 ${dropped.length} 个` : ''}。`);
  for (const d of dropped) console.log(`  落车 ${d.id}（${d.lane}）：合并后门禁不过或冲突——单独 finish ${d.id} 定位`);
}

// list 行附队列卡状态：claimed（卡在 running/）= 有 agent 在岗，勿接手；
// card:<state> = 其他状态（blocked 等需 orchestrator resume/abandon 处理）。
function cardFlagFor(branchName) {
  const m = parseTaskBranch(branchName);
  if (!m) return null;
  try {
    const card = queueCardOf(m.taskId);
    return card ? (card.state === 'running' ? 'claimed' : `card:${card.state}`) : null;
  } catch { return null; }
}

// —— 残留目录检测（只读）——
// Windows 上 finish 的清理可能半途而废：目录被占用（EPERM/EBUSY）时 git 已注销
// worktree，目录壳却删不掉留在 .agents/worktrees/ 下——git worktree list 与上面的
// 活跃任务列表都看不见它，无人发现（2026-11 实证：25-fix-tray-modelitem-hidden 壳
// 目录）。这里对账目录现实与 git worktree list 的登记，把壳目录点名并给手工清理
// 指引；只读不自动删（壳里可能有未合并的工作，删前必须人工确认）。

function normalizeWorktreePath(p) {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

function leftoverWorktreeDirs() {
  let entries;
  try {
    entries = fs.readdirSync(WORKTREES_DIR, { withFileTypes: true });
  } catch {
    return []; // .agents/worktrees 不存在（从未 start 过）——无残留
  }
  const registered = new Set(listWorktrees().map((t) => normalizeWorktreePath(t.path)));
  const leftovers = [];
  for (const e of entries) {
    if (!e.isDirectory()) continue; // .finish.lock 等锁/标记文件不是目录
    const dir = path.join(WORKTREES_DIR, e.name);
    if (registered.has(normalizeWorktreePath(dir))) continue;
    leftovers.push(dir);
  }
  return leftovers;
}

function warnLeftoverWorktreeDirs() {
  const leftovers = leftoverWorktreeDirs();
  if (!leftovers.length) return;
  console.warn(`\nWARNING: ${leftovers.length} 个残留目录：.agents/worktrees/ 下存在、但已不在 git worktree list（多为 Windows 清理失败留下的壳目录，无对应活跃任务）：`);
  for (const d of leftovers) console.warn(`  - ${d}`);
  console.warn('  手工清理（先确认壳内无未合并工作）：git worktree prune && rm -rf "<上面的目录>"。本检测只读，不自动删。');
}

function cmdList() {
  const trees = listWorktrees().filter((t) => t.path.includes('.agents' + path.sep + 'worktrees') || t.path.includes('.agents/worktrees'));
  if (trees.length === 0) {
    console.log('No active task worktrees. Start one: node .agents/scripts/feature-branch.mjs start <task-id>');
  } else {
    for (const t of trees) {
      const flags = [];
      if (fs.existsSync(notesPathFor(t.path))) flags.push('NOTES.md'); // task left a handoff doc — read it before taking over
      if (gitInDir(t.path, ['status', '--porcelain'])) flags.push('dirty');
      const cardFlag = cardFlagFor(t.branch);
      if (cardFlag) flags.push(cardFlag);
      console.log(`${t.branch || '(detached)'}  ->  ${t.path}${flags.length ? `  [${flags.join(', ')}]` : ''}`);
    }
  }
  warnLeftoverWorktreeDirs();
}

const [cmd, taskId, ...rest] = process.argv.slice(2);
if (cmd === 'start' && taskId) cmdStart(sanitizeTaskId(taskId));
else if (cmd === 'finish' && taskId) await cmdFinish(sanitizeTaskId(taskId), rest); // 顶层 await：验证步骤走异步 runCmd（超时树杀）
else if (cmd === 'backport' && taskId) await cmdBackport(sanitizeTaskId(taskId), rest);
else if (cmd === 'queue') await cmdQueue([taskId, ...rest].filter((x) => x !== undefined));
else if (cmd === 'list') cmdList();
else {
  console.log(`Usage:
  node .agents/scripts/feature-branch.mjs start <task-id>
      创建 worktree + 任务分支；分支前缀随卡面 kind 车道走：
      feature/<id>（缺省）| hotfix/<id> | chore/<id> | spike/<id>
  node .agents/scripts/feature-branch.mjs finish <task-id> [--skip-test] [--message "..."]
      rebase → testCmd → merge --no-ff → 清理；hotfix 车道额外落"回合并欠条"
  node .agents/scripts/feature-branch.mjs backport <task-id> [--dry-run] [--skip-test]
      把 hotfix 的提交 cherry-pick 到生产分支（productionBranch，缺省 main）并复跑门禁
  node .agents/scripts/feature-branch.mjs queue [--limit N] [--dry-run]
      合并队列：一批候选合并后跑一次门禁；红则缩批定位，落车者留待单独 finish
  node .agents/scripts/feature-branch.mjs list`);
  process.exit(cmd ? 1 : 0);
}
