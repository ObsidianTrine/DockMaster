#!/usr/bin/env node
// policy-dispatch.mjs — 机器级 Bash 红线 dispatcher：用户级 hook 一次注册、全项目生效。
// 动机：policy-zcode.mjs 的用户级注册（~/.zcode/cli/config.json）是绝对路径，每换一个
// 项目都要手工再注册一次。本 dispatcher 注册一次（指向任一稳定副本），按 hook 事件的
// cwd 向上探测最近带 .dockmaster/scripts/policy.mjs 的目录（cwd 深于仓库根也能定位到项目根），
// 委托裁决——新项目只要带着 .dockmaster/ 就自动受保护，零注册。无 .dockmaster/ 的目录直通零拦截。
// 语义与 policy-zcode.mjs 完全一致：
//   - ORCH_POLICY_ENFORCE=1（zcode-headless spawn 注入）才裁决，日常会话直通；
//   - exit 0 = allow；exit 2 = block，stderr 回传模型；
//   - 裁决与审计都走项目自己的 policy.mjs（workflow.json 红线数据 + audit.jsonl 随项目落）。
// 安装（二选一，见 .dockmaster/workflows/orchestrator.md）：
//   A. 机器级（推荐）：cp 本文件到 ~/.dockmaster/hooks/，用户级 hook 指向它——项目删除/新增都不用改注册。
//   B. 项目级绝对路径：直接注册各项目的 .dockmaster/hooks/policy-zcode.mjs（旧行为，逐项目一份）。
//
// 信任边界加固（2026-12）：
//   - 畸形事件 fail-closed：非合法 JSON / 非对象 / shell 工具事件缺 tool_input.command → exit 2 + 审计
//     （与 policy-worker / policy-zcode / guard-base 同口径）；
//   - 策略与 workflow.json 一律从**主检出**加载：会话 cwd 在 linked worktree 里时经
//     `git rev-parse --git-common-dir` 定位主仓，不再 import worktree 里 worker 可改的副本；
//   - 防篡改基线优先用主仓 engine.lock.json 登记的 policy.mjs sha256（锁缺失 / 漂移时回落首见基线；
//     workflow.json 不在锁里，恒走首见基线），基线按主仓而非 worktree 记；
//   - 自治会话里一切 fail-open 收紧为 fail-closed（策略加载失败 / 委托异常 / 基线维护失败 / 环境校验异常）；
//     非自治会话保持 fail-open + stderr（机器级共享 hook，不让红线引擎的故障卡死整台机器的会话）。

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const GIT_TIMEOUT_MS = 5000;
const SHELL_TOOL_RE = /^(?:Bash|PowerShell|Shell|bash|pwsh)$/i;

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

// stdin 读完再判定（避免提前 exit 让 hook runner 写管道撞 EPIPE）
if (process.env.ORCH_POLICY_ENFORCE !== '1') process.exit(0);

// ── 项目探测：事件 cwd 可能深于仓库根（如 <repoRoot>/.dockmaster/state 的自治会话）────
// 沿祖先链向上找最近含 .dockmaster/scripts/policy.mjs 的目录。停止条件：
//   - 命中：该目录即为项目根（最近优先，嵌套 .dockmaster 项目取内层）；
//   - 仓库边界：目录带 .git 而无 .dockmaster 工具链——直通，不越出仓库误命中外层项目；
//   - 文件系统根：直通。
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

/** 会话所在仓库的主检出根：linked worktree 经 --git-common-dir 解析到主 .git 的上一级；主检出返回
 *  自身；git 不可用 / 超时 / 不在仓库返回 null。 */
function mainCheckoutOf(dir) {
  try {
    const r = spawnSync('git', ['-C', dir, 'rev-parse', '--git-common-dir'], { encoding: 'utf8', timeout: GIT_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
    if (r.error || r.status !== 0) return null;
    const common = (r.stdout ?? '').trim();
    if (!common) return null;
    return path.dirname(path.resolve(dir, common));
  } catch {
    return null;
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 项目代码加载之前的自治信号（与 policy.mjs sessionIsAutonomous 同口径的最小内联版——本模块在
 * 校验通过前不能 import 项目代码，加载失败时也还得知道会话是不是自治的）：
 *   ① env 标记 `<envPrefix>_AUTONOMOUS_SESSION=1`（envPrefix 读 root 的 workflow.json，缺省 AGENTS）；
 *   ② 会话 cwd 落在 root 声明的 worktrees 目录（engine-manifest.json 的 layout.worktrees，缺省
 *      .dockmaster/worktrees）的 `<id>/` 之下。
 */
function looksAutonomous(root, cwd) {
  const workflow = readJson(path.join(root, '.dockmaster', 'workflow.json'));
  const envPrefix = typeof workflow?.envPrefix === 'string' && workflow.envPrefix.trim() ? workflow.envPrefix.trim() : 'AGENTS';
  if (process.env[`${envPrefix}_AUTONOMOUS_SESSION`] === '1') return true;
  const manifest = readJson(path.join(root, '.dockmaster', 'engine-manifest.json'));
  const declared = typeof manifest?.layout?.worktrees === 'string' ? manifest.layout.worktrees.trim() : '';
  const rel = (declared || '.dockmaster/worktrees').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const dir = String(cwd ?? '').trim();
  if (!dir) return false;
  const ci = process.platform === 'win32';
  const norm = (s) => {
    const p = path.resolve(s).replace(/\\/g, '/').replace(/\/+$/, '');
    return ci ? p.toLowerCase() : p;
  };
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|/)${esc(ci ? rel.toLowerCase() : rel)}/[^/]+(?:/|$)`).test(norm(dir));
}

function appendAuditDirect(projectRoot, entry) {
  // policy.mjs 被篡改时不能信它的 audit——直接按同 schema 追加进项目审计文件。
  // 本模块是机器级 hook 的共享判定核心，刻意不 import 项目代码；布局只认 layout v4。
  try {
    const file = path.join(projectRoot, '.dockmaster', 'state', 'audit', 'policy.jsonl');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n');
  } catch {
    /* 审计失败不影响拦截 */
  }
}

// ── 畸形事件：exit 2 + 审计（三入口同口径）。定位不到项目 = 非工具链目录，只留 stderr。────────
// 事件原文不进审计（畸形输入可能夹带凭据），只记原因与字节数。
function malformed(why) {
  const root = findProjectRoot(process.cwd());
  if (root) appendAuditDirect(root, { hook: 'policy-dispatch', tool: 'Bash', decision: 'blocked', reason: `事件无法解析（fail-closed）：${why}`, target: `<unparseable hook event, ${raw.length} bytes>` });
  console.error(`[policy-dispatch] 无法评估本次工具调用，已拦截（fail-closed）：${why}\nhook 事件应是含 tool_input.command 的 JSON 对象；若反复出现请检查宿主发出的 hook 事件格式。`);
  process.exit(2);
}

let input;
try {
  input = JSON.parse(raw);
} catch {
  malformed('stdin 不是合法 JSON');
}
if (input === null || typeof input !== 'object' || Array.isArray(input)) malformed('事件不是 JSON 对象');
const rawCommand = input.tool_input?.command;
if (rawCommand === undefined && input.tool_name !== undefined && !SHELL_TOOL_RE.test(String(input.tool_name))) process.exit(0);
if (typeof rawCommand !== 'string' || !rawCommand.trim()) malformed('shell 工具事件缺 tool_input.command');
const cmd = rawCommand;

// 事件 cwd 优先（headless spawn 的 hook runner cwd 未必是项目根），缺失回落进程 cwd
const cwd = String(input.cwd ?? '') || process.cwd();

const projectRoot = findProjectRoot(cwd);
if (!projectRoot) process.exit(0); // 非工具链项目（含 cwd 深于无工具链仓库）：直通

// ── 主检出锚定：策略 / workflow.json / 审计一律取主检出的，不取 worktree 里 worker 可改的副本 ────
const mainRoot = mainCheckoutOf(projectRoot);
const mainHasEngine = Boolean(mainRoot) && fs.existsSync(path.join(mainRoot, '.dockmaster', 'scripts', 'policy.mjs'));
const loadRoot = mainHasEngine ? mainRoot : projectRoot;
const rootFor = (rel) => path.join(loadRoot, '.dockmaster', ...rel);
const inlineAutonomous = looksAutonomous(loadRoot, cwd);

/** 委托链路自身的故障：自治会话 fail-closed（exit 2 + 审计），非自治会话 fail-open + stderr（既有语义）。 */
function delegateFailure(message, { audited = true } = {}) {
  if (inlineAutonomous) {
    if (audited) appendAuditDirect(loadRoot, { hook: 'policy-dispatch', tool: 'Bash', decision: 'blocked', reason: `委托失败（自治会话 fail-closed）：${message}`, target: cmd.slice(0, 200) });
    console.error(`[policy-dispatch] ${message}——自治会话按 fail-closed 拦截本次命令。\n若是误伤：检查 ${loadRoot}/.dockmaster/ 是否完好、git 是否可用。`);
    process.exit(2);
  }
  console.error(`[policy-dispatch] ${message}`);
  process.exit(0);
}

if (!mainHasEngine && inlineAutonomous) {
  appendAuditDirect(projectRoot, { hook: 'policy-dispatch', tool: 'Bash', decision: 'blocked', reason: '委托失败（自治会话 fail-closed）：定位不到主检出的策略，不从 worktree 的可改副本加载', target: cmd.slice(0, 200) });
  console.error(`[policy-dispatch] 自治会话的策略必须来自主检出，但 ${mainRoot ?? projectRoot} 下没有 .dockmaster/scripts/policy.mjs——本次命令已拦截（fail-closed）。`);
  process.exit(2);
}

// ── 防篡改基线 ───────────────────────────────────────────────────────────────────────
// dispatcher 信任的是主检出的 policy.mjs / workflow.json。基线两层：
//   ① 锁优先：主仓 engine.lock.json 登记的 policy.mjs sha256——登记且一致即可信（主检出的锁文件
//      worker 写不到）；锁缺失（未重签的宿主）或漂移（人工在主检出改了引擎面未重签）时回落 ②；
//   ② 首见基线：首次观察到这对文件时记 sha256 到 os.tmpdir()（按主仓根 + session 键），此后不一致
//      即 fail-closed（exit 2）。workflow.json 不在引擎锁里，恒走这一层。12h 过期自动重建——跨会话
//      的合法人工编辑不受影响；人工立即恢复 = 删除基线文件（stderr 给出路径）。
// 基线机制自身失败：自治会话 fail-closed，非自治会话 fail-open + stderr（不让防护件损坏锁死会话）。
const BASELINE_DIR = path.join(os.tmpdir(), 'agents-policy-baseline');
const BASELINE_STALE_MS = 12 * 60 * 60 * 1000;
const fileStamp = (f) => {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  } catch {
    return '<gone>'; // 文件被删也算改动
  }
};
/** 主仓引擎锁里登记的 sha256；锁缺失 / 不可解析 / 未登记该文件 → null。 */
function lockedShaOf(root, rel) {
  const h = readJson(path.join(root, '.dockmaster', 'engine.lock.json'))?.files?.[rel];
  return typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h) ? h.toLowerCase() : null;
}
/**
 * 返回 { ok: true, trusted: 'lock' | 'first-seen' }（基线通过）|
 *      { tampered: true, baselineFile }（与会话基线不一致）| { failed: true, message }（基线自身故障）。
 */
function checkTamper(root, sessionId) {
  try {
    const now = {
      t: Date.now(),
      policy: fileStamp(path.join(root, '.dockmaster', 'scripts', 'policy.mjs')),
      workflow: fileStamp(path.join(root, '.dockmaster', 'workflow.json')),
    };
    const locked = lockedShaOf(root, '.dockmaster/scripts/policy.mjs');
    const policyTrusted = locked !== null && locked === now.policy;
    const key = crypto.createHash('sha1').update(`${root}|${sessionId ?? ''}`).digest('hex');
    const baselineFile = path.join(BASELINE_DIR, `${key}.json`);
    let prev = null;
    try {
      prev = JSON.parse(fs.readFileSync(baselineFile, 'utf8'));
    } catch {
      /* 首次观察 / 基线损坏：损坏按首次处理并重建 */
    }
    const fresh = prev && typeof prev.t === 'number' && Date.now() - prev.t <= BASELINE_STALE_MS;
    if (fresh && (prev.workflow !== now.workflow || (!policyTrusted && prev.policy !== now.policy))) {
      return { tampered: true, baselineFile };
    }
    fs.mkdirSync(BASELINE_DIR, { recursive: true });
    fs.writeFileSync(baselineFile, JSON.stringify(now));
    return { ok: true, trusted: policyTrusted ? 'lock' : 'first-seen' };
  } catch (e) {
    return { failed: true, message: `防篡改基线维护失败：${e?.message ?? e}` };
  }
}

let policy;
try {
  process.chdir(loadRoot); // 进程与主检出对齐（审计已脚本锚定落主检出根，见 policy.mjs audit）
  // 篡改检查必须在 import 之前：被改写的 policy.mjs 里的顶层代码不该被执行
  const sessionId = typeof input.session_id === 'string' ? input.session_id : undefined;
  const tamper = checkTamper(loadRoot, sessionId);
  if (tamper.failed) delegateFailure(`防篡改基线维护失败（非自治会话已放行，建议人工核查 .dockmaster/ 是否被改动）：${tamper.message}`);
  if (tamper.tampered) {
    appendAuditDirect(loadRoot, {
      hook: 'policy-dispatch',
      tool: 'Bash',
      decision: 'blocked',
      reason: '红线文件被改动（主检出的 policy.mjs/workflow.json 与会话基线不一致），fail-closed',
      target: cmd.slice(0, 200),
    });
    console.error(
      `[policy-dispatch] 检测到红线文件被改动（主检出的 policy.mjs/workflow.json 与会话基线不一致），本次命令已拦截（fail-closed）。\n` +
        `若是人工合法修改：删除基线文件 ${tamper.baselineFile} 后重试即可（引擎面改动记得 refresh-lock 重签）。\n` +
        `若非你所为：立即终止会话，git diff 检查主检出 .dockmaster/ 下的改动。`
    );
    process.exit(2);
  }
  policy = await import(pathToFileURL(rootFor(['scripts', 'policy.mjs'])).href);
} catch (e) {
  // 委托失败：自治会话 fail-closed；非自治放行（fail-open）——红线引擎损坏不该把整台机器的会话卡死，
  // claude 系 worker 有独立的 policy-worker 注入兜底，此处告警留痕即可。
  delegateFailure(`委托 ${loadRoot} 的 policy.mjs 失败（非自治会话已放行）：${e?.message ?? e}`);
}

// 自治会话：以主检出策略模块的判定为准（与 policy-worker 同一函数）；加载前的内联信号是它的下界
let autonomous = inlineAutonomous;
try {
  autonomous = policy.sessionIsAutonomous ? policy.sessionIsAutonomous({ cwd, env: process.env }) === true : inlineAutonomous;
} catch {
  autonomous = inlineAutonomous; // workflow.json 损坏等：以加载前的内联信号为准
}
const session = { autonomous, sessionCwd: cwd };

// ── push 审查门禁（push-review-gate 卡，2026-11）───────────────────────────────────
// 既有 policy.mjs 对 git push 一刀切人工授权制；本闸在其上叠加「先审查后放行」的窄口：
//   - 纯分支 push 且目标非 main/develop → 放行（覆盖 publish 拦截）；
//   - 命中 main/develop：<envPrefix>_ALLOW_PUSH=1 人工旁路（显眼警告 + push-gate.log 留痕）或
//     24h 内 push-review 结论（HEAD 未变）→ 放行；否则拦截并给可操作三选一。
// 门禁只覆盖「纯 push 段 + publish 类拦截」：混入 tag/npm publish、force、解析不可靠、
// 非 push 段命中既有红线（含仅涉受保护端口）或 cd 跨仓 / --git-dir 改锚一律 defer 回既有
// 裁决（gate 侧放行前逐段二次核验，2026-11 round2）；端口等非 publish 拦截永不覆盖
// ——放行面相对既有红线只收窄不放大。
// 自治会话（2026-12 信任边界加固）：人工旁路（命令前缀与 hook 进程 env）不生效；审查结论只认
// **主检出**里由编排器落盘的那份（worktree 里 worker 写得出的不算），且一份结论只放行一次（闸侧账本）。
// 门禁模块装在本文件同目录（~/.dockmaster/hooks/push-gate.mjs，被守护 agent 写不到）；加载或
// 裁决失败一律 defer 走既有裁决（不新增放行、不卡死会话；安装漏拷文件只丢新文案不丢拦截）。
let gate = null;
let gateResult = null;
try {
  gate = await import(new URL('./push-gate.mjs', import.meta.url).href);
  gateResult = gate.evaluatePushGate({
    cmd, cwd, env: process.env, now: Date.now(), policy, autonomous,
    mainRoot: mainHasEngine ? mainRoot : null,
    // 保护分支清单与旁路名从主检出的 workflow.json 读：worktree 里那份是 worker 改得到的副本
    configRoot: loadRoot,
    bypassEnv: typeof gate.bypassEnvFor === 'function' ? gate.bypassEnvFor(loadRoot) : undefined,
  });
} catch (e) {
  if (autonomous) delegateFailure(`push 审查门禁裁决异常（检查 hook 安装是否含 push-gate.mjs）：${e?.message ?? e}`);
  console.error(`[policy-dispatch] push 审查门禁不可用（defer 走既有裁决；检查 hook 安装是否含 push-gate.mjs）：${e?.message ?? e}`);
}
// 注意：bypass 的警告与日志**不在**这里写——放行覆盖条件（含 verdict.rule==='publish'）
// 要到下面确认后才算数，命令若被端口等其他红线拦下就不存在「已发生的 bypass」，先写会留痕失真。

let verdict;
try {
  verdict = policy.evaluateCommand(cmd, session);
} catch (e) {
  // 非自治会话 fail-open：项目 workflow.json 损坏等会让 evaluateCommand 抛错（「配置损坏阻断启动」
  // 的语义止于 orchestrator；hook 崩溃退出只会让红线引擎从此静默失效，比放行更糟）
  delegateFailure(`裁决异常（非自治会话已放行，检查 ${loadRoot}/.dockmaster/workflow.json）：${e?.message ?? e}`);
}
if (verdict.allowed) {
  // 环境层与 policy-worker 同口径（2026-12-19 审查：此前只有文本层，未提交脚本在经本 dispatcher
  // 的 zcode / dsh worker 里完全放行）：被执行的脚本必须已提交进 HEAD 且未被再改动，
  // 脚本执行类命令还要过 package.json / .npmrc 的篡改校验。非自治会话沿用 fail-open，自治 fail-closed。
  let env = null;
  try {
    env = policy.interpreterScriptVerdict(cmd, cwd, undefined, session)
      ?? (policy.triggersScriptExecGuard(cmd) ? policy.scriptsTamperVerdict(cwd, session) : null);
  } catch (e) {
    delegateFailure(`环境校验异常（非自治会话已放行，检查 git 是否可用）：${e?.message ?? e}`);
  }
  if (env) {
    policy.audit({ hook: 'policy-dispatch', tool: 'Bash', decision: 'blocked', reason: env.reason, target: cmd.slice(0, 200) });
    console.error(
      `[policy-dispatch] 已拦截（项目：${loadRoot}${autonomous ? '，自治会话' : ''}）：${env.reason}\n${env.advice ?? ''}`.trimEnd()
    );
    process.exit(2);
  }
  policy.audit({ hook: 'policy-dispatch', tool: 'Bash', decision: 'allowed', ...(autonomous ? { reason: '自治会话' } : {}), target: cmd.slice(0, 200) });
  process.exit(0);
}
// 门禁放行覆盖：仅当「纯 push 段 + 既有裁决因 publish 红线拦截」三条同时成立
// （tag/npm publish 混入已在 gate 侧 defer，这里再验一道 rule 兜底）
if (
  gateResult &&
  gateResult.hasPush && !gateResult.hasTag && !gateResult.hasNpmPublish &&
  (gateResult.decision === 'allow-bypass' || gateResult.decision === 'allow-review' || gateResult.decision === 'pass-unprotected') &&
  verdict.rule === 'publish'
) {
  if (gateResult.decision === 'allow-bypass') {
    // 旁路真实落地的唯一时刻：放行覆盖已确认（命令不会再被其他红线拦下）——此时才警告+留痕
    console.error(gateResult.warning);
    gate.appendBypassLog(gateResult.logEntry ?? { ts: new Date().toISOString(), cwd, branch: '?', bypass: true });
  }
  if (gateResult.decision === 'allow-review' && gateResult.consume) {
    // 自治会话：审查结论一次性消费——账本写不进去就不放行（保证不了一份结论只放行一次）
    const consumed = gate.consumePushArtifact(gateResult.consume);
    if (!consumed.ok) {
      policy.audit({ hook: 'policy-dispatch', tool: 'Bash', decision: 'blocked', reason: `push 审查结论消费失败（自治会话 fail-closed）：${consumed.message}`, target: cmd.slice(0, 200) });
      console.error(`[policy-dispatch] push 审查结论无法登记为已使用（一次性账本写失败）：${consumed.message}\n本次 push 已拦截；检查主检出 .dockmaster/state/push-review/ 是否可写后重跑 orch push-review。`);
      process.exit(2);
    }
  }
  policy.audit({ hook: 'policy-dispatch', tool: 'Bash', decision: 'allowed', reason: `push 审查门禁放行（${gateResult.decision}${gateResult.detail ? '：' + gateResult.detail : ''}）`, target: cmd.slice(0, 200) });
  process.exit(0);
}
// 保护分支无审查要件：换成可操作三选一文案（仍拦截，exit 2）
if (gateResult?.decision === 'block' && gateResult.hasPush && verdict.rule === 'publish') {
  policy.audit({ hook: 'policy-dispatch', tool: 'Bash', decision: 'blocked', reason: gateResult.reason ?? 'push 审查门禁', target: cmd.slice(0, 200) });
  console.error(gateResult.message);
  process.exit(2);
}

policy.audit({ hook: 'policy-dispatch', tool: 'Bash', decision: 'blocked', reason: verdict.reason, target: cmd.slice(0, 200) });
console.error(
  `[policy-dispatch] 已拦截（项目：${loadRoot}${autonomous ? '，自治会话' : ''}）：${verdict.reason}\n${verdict.advice ?? ''}\n`.trimEnd() +
    `\n（orchestrator 自治会话红线，与 claude worker 同源；发布类动作永远人工。）`
);
process.exit(2);
