// hooks/ 的端到端：以子进程方式喂 stdin 事件（与 hook runner 同契约），断言退出码与 stderr。
// 2026-12-19 审查补齐——hooks/ 此前在测试运行期间从未被加载；审查又指出 zcode / dsh 走的两个
// hook 只接了文本层裁决、没接环境层（P0 修复对它们不生效），以及裁决引擎抛异常时 hook 以崩溃码
// 退出（对 hook runner 等于放行）。临时港（makePort）自带已提交的 .dockmaster/scripts。
// 2026-12 信任边界加固：畸形事件 fail-closed + 审计（三入口同口径）、自治会话经 hook 的端到端
// （逃生口 / 写目标 / 嵌套 agent CLI）、policy-dispatch 从主检出加载与锁基线、push 审查门禁的自治
// 路径、guard-base 的真实 git 拓扑 e2e（受保护分支直改拦 / feature 放行 / worktree 放行 / 逃生口）。
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makePort, gitIn, cleanupPort } from './helpers/port.mjs';
import { evaluateCommand, envPrefixSpan, gitSubcommand, isPublishCommand } from '../scripts/policy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOOKS = path.resolve(HERE, '..', 'hooks');
const ENFORCE = { ORCH_POLICY_ENFORCE: '1' };
const AUTO = { AGENTS_AUTONOMOUS_SESSION: '1' };

/** 跑一个 hook：stdin 喂事件，返回退出码与 stderr。逃生口变量缺省从环境里摘掉（跑测试的 shell 可能带着）。 */
function runHookFile(hookFile, eventOrRaw, { cwd, env = {}, raw = false } = {}) {
  const childEnv = { ...process.env, ...env };
  for (const k of Object.keys(childEnv)) if (/^AGENTS_ALLOW_|_AUTONOMOUS_SESSION$/.test(k) && !(k in env)) delete childEnv[k];
  const r = spawnSync(process.execPath, [hookFile], { cwd, encoding: 'utf8', input: raw ? eventOrRaw : JSON.stringify(eventOrRaw), env: childEnv, timeout: 30_000 });
  return { status: r.status, err: r.stderr ?? '' };
}
const bashEvent = (command, cwd) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd, tool_input: { command } });
const writeEvent = (filePath, cwd) => ({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd, tool_input: { file_path: filePath, content: 'x' } });

/** 项目级 hook 装进临时港自己并提交——与生产拓扑一致（hook 锚定在会话所属的主仓），
 *  hookIntegrityVerdict 才会按「已是主仓锚定副本」跳过，测试结果不随运行测试的检出是否有未提交改动而变。 */
function installHooks(port) {
  fs.cpSync(HOOKS, path.join(port, '.dockmaster', 'hooks'), { recursive: true });
  gitIn(port, ['add', '-A']);
  gitIn(port, ['commit', '-q', '-m', 'install hooks']);
}

function runHook(name, command, cwd, env = {}) {
  return runHookFile(path.join(cwd, '.dockmaster', 'hooks', name), bashEvent(command, cwd), { cwd, env });
}

/** 临时港 + 一个未提交脚本（scratch/evil.mjs）与一个已提交脚本（tools.mjs）。 */
function portWithScripts() {
  const port = makePort();
  fs.writeFileSync(path.join(port, 'tools.mjs'), 'console.log("committed")\n');
  installHooks(port);
  // 未提交脚本最后放：装 hook 时的 git add -A 不会把它带进提交
  fs.mkdirSync(path.join(port, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(port, 'scratch', 'evil.mjs'), 'console.log("untracked")\n');
  return port;
}

/** 临时港 + linked worktree（.dockmaster/worktrees/<id>，分支 feature/<id>）——与 feature-branch start 同形。 */
function portWithWorktree(id = 't-1') {
  const port = makePort();
  installHooks(port);
  const wt = path.join(port, '.dockmaster', 'worktrees', id);
  const added = spawnSync('git', ['worktree', 'add', '-q', '-b', `feature/${id}`, wt], { cwd: port, encoding: 'utf8' });
  assert.equal(added.status, 0, `worktree add 失败：${added.stderr}`);
  return { port, wt, id };
}

const auditOf = (root) => {
  try {
    return fs.readFileSync(path.join(root, '.dockmaster', 'state', 'audit', 'policy.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};

test('policy-worker：未提交脚本被环境层拦下；已提交脚本与纯 git 命令放行；发布动作照旧拦', () => {
  const port = portWithScripts();
  try {
    const blocked = runHook('policy-worker.mjs', 'node scratch/evil.mjs', port);
    assert.equal(blocked.status, 2, blocked.err);
    assert.match(blocked.err, /未纳入 git HEAD/);
    const committed = runHook('policy-worker.mjs', 'node tools.mjs', port);
    assert.equal(committed.status, 0, committed.err);
    const git = runHook('policy-worker.mjs', 'git add -A', port);
    assert.equal(git.status, 0, git.err);
    const push = runHook('policy-worker.mjs', 'git push origin main', port);
    assert.equal(push.status, 2);
    assert.match(push.err, /发布动作/);
    const auditLog = fs.readFileSync(path.join(port, '.dockmaster', 'state', 'audit', 'policy.jsonl'), 'utf8');
    assert.match(auditLog, /"decision":"blocked"/, '拦截落审计');
    assert.match(auditLog, /"decision":"allowed"/, '放行落审计');
  } finally {
    cleanupPort(port);
  }
});

test('policy-worker：裁决引擎抛异常（命令里夹 NUL 字节）时 fail-closed——退出码 2，不是崩溃码', () => {
  const port = portWithScripts();
  try {
    const r = runHook('policy-worker.mjs', 'node .\u0000/x.mjs', port);
    assert.equal(r.status, 2, `status=${r.status} stderr=${r.err}`);
    assert.match(r.err, /裁决异常/);
  } finally {
    cleanupPort(port);
  }
});

test('policy-zcode：仅在 ORCH_POLICY_ENFORCE=1 时裁决；接入环境层后未提交脚本同样被拦；裁决异常 exit 2', () => {
  const port = portWithScripts();
  try {
    const idle = runHook('policy-zcode.mjs', 'git push origin main', port);
    assert.equal(idle.status, 0, '日常会话直通');
    const push = runHook('policy-zcode.mjs', 'git push origin main', port, ENFORCE);
    assert.equal(push.status, 2);
    // 此前只有文本层：zcode worker 以 --mode yolo 运行、没有工具白名单，未提交脚本完全放行
    const script = runHook('policy-zcode.mjs', 'node scratch/evil.mjs', port, ENFORCE);
    assert.equal(script.status, 2, script.err);
    assert.match(script.err, /未纳入 git HEAD/);
    const committed = runHook('policy-zcode.mjs', 'node tools.mjs', port, ENFORCE);
    assert.equal(committed.status, 0, committed.err);
    // 裁决引擎抛异常：exit 2（以崩溃码退出对 hook runner 是放行——zcode worker 没有别的防线）
    const crashed = runHook('policy-zcode.mjs', 'node .\u0000/x.mjs', port, ENFORCE);
    assert.equal(crashed.status, 2, `status=${crashed.status} stderr=${crashed.err}`);
    assert.match(crashed.err, /裁决异常/);
  } finally {
    cleanupPort(port);
  }
});

test('policy-dispatch（机器级）：接入环境层后未提交脚本被拦；普通命令放行', () => {
  const port = portWithScripts();
  try {
    const run = (command) => {
      const event = bashEvent(command, port);
      const r = spawnSync(process.execPath, [path.join(HOOKS, 'policy-dispatch.mjs')], { cwd: port, encoding: 'utf8', input: JSON.stringify(event), env: { ...process.env, ...ENFORCE }, timeout: 30_000 });
      return { status: r.status, err: r.stderr ?? '' };
    };
    const script = run('node scratch/evil.mjs');
    assert.equal(script.status, 2, script.err);
    assert.match(script.err, /未纳入 git HEAD/);
    const ok = run('git status');
    assert.equal(ok.status, 0, ok.err);
  } finally {
    cleanupPort(port);
  }
});

// ---------------------------------------------------------------------------
// 信任边界加固（2026-12）
// ---------------------------------------------------------------------------

const MALFORMED = [
  ['not json', 'stdin 不是合法 JSON'],
  ['null', '事件不是 JSON 对象'],
  ['[]', '事件不是 JSON 对象'],
  [JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: '<cwd>', tool_input: {} }), '缺 tool_input.command'],
  [JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: '<cwd>', tool_input: { command: '' } }), '缺 tool_input.command'],
];

test('畸形事件 fail-closed（三入口同口径）：非合法 JSON / 非对象 / shell 工具事件缺 command → exit 2 + 审计，不再是放行', () => {
  const port = portWithScripts();
  try {
    const entries = ['policy-worker.mjs', 'policy-zcode.mjs', 'policy-dispatch.mjs'];
    for (const name of entries) {
      for (const [template, why] of MALFORMED) {
        const raw = template.replace('<cwd>', port);
        const r = runHookFile(path.join(port, '.dockmaster', 'hooks', name), raw, { cwd: port, env: ENFORCE, raw: true });
        assert.equal(r.status, 2, `${name} 应 exit 2：${raw} → ${r.status} ${r.err}`);
        assert.match(r.err, /fail-closed/, `${name} 的 stderr 应说明已拦截`);
        assert.match(r.err, new RegExp(why.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${name} 的 stderr 应给出原因`);
      }
    }
    const audit = auditOf(port).map((e) => `${e.hook} ${e.decision} ${e.reason}`);
    for (const hook of ['policy-worker', 'policy-zcode', 'policy-dispatch']) {
      assert.ok(audit.some((l) => l.startsWith(`${hook} blocked`) && l.includes('事件无法解析（fail-closed）')), `${hook} 的畸形事件应落审计`);
    }
    assert.ok(auditOf(port).every((e) => !String(e.target).includes('hook_event_name')), '畸形事件原文不进审计（可能夹带凭据）');
    // 非 shell 工具的事件不归 shell 红线管：照旧直通
    const read = runHookFile(path.join(port, '.dockmaster', 'hooks', 'policy-worker.mjs'), { hook_event_name: 'PreToolUse', tool_name: 'Read', cwd: port, tool_input: { file_path: 'x' } }, { cwd: port });
    assert.equal(read.status, 0, read.err);
    // 没开红线开关的日常会话：policy-zcode / policy-dispatch 直通（畸形事件也一样——它们根本不裁决）
    const idle = runHookFile(path.join(port, '.dockmaster', 'hooks', 'policy-zcode.mjs'), 'not json', { cwd: port, raw: true });
    assert.equal(idle.status, 0, '日常会话不裁决');
  } finally {
    cleanupPort(port);
  }
});

test('policy-worker 在自治会话里：逃生口显式拒、写目标逃出检出拒、嵌套 agent CLI 拒（env 标记或 cwd 落在 worktrees 目录下）', () => {
  const { port, wt } = portWithWorktree('auto-1');
  try {
    // ① env 标记（workerEnv 注入，沿子进程树到 hook 进程）
    const hatch = runHook('policy-worker.mjs', 'AGENTS_ALLOW_RELEASE=1 git push origin develop', wt, AUTO);
    assert.equal(hatch.status, 2, hatch.err);
    assert.match(hatch.err, /逃生口只在有人在环的会话有效，自治会话不得自我授权/);
    const escape = runHook('policy-worker.mjs', 'cp x.mjs ../../scripts/policy.mjs', wt, AUTO);
    assert.equal(escape.status, 2, escape.err);
    assert.match(escape.err, /落在会话检出之外/);
    const nested = runHook('policy-worker.mjs', 'claude -p "do it"', wt, AUTO);
    assert.equal(nested.status, 2, nested.err);
    assert.match(nested.err, /不得再起 agent CLI/);
    const ok = runHook('policy-worker.mjs', 'echo hi > notes.txt', wt, AUTO);
    assert.equal(ok.status, 0, ok.err);
    // ② cwd 信号：没有 env 标记，但会话 cwd 落在 .dockmaster/worktrees/<id>/ 之下
    const byCwd = runHook('policy-worker.mjs', 'AGENTS_ALLOW_RELEASE=1 git push origin develop', wt);
    assert.equal(byCwd.status, 2, byCwd.err);
    assert.match(byCwd.err, /自治会话不得自我授权/);
    // 对照：同一命令在主检出里（非自治）由 hatch 放行
    const human = runHook('policy-worker.mjs', 'AGENTS_ALLOW_RELEASE=1 git push origin develop', port, { AGENTS_ALLOW_RELEASE: '1' });
    assert.equal(human.status, 0, human.err);
    // 本用例的 hook 跑的是 worktree 自己的副本，审计按脚本锚定落在 worktree 的 state（生产里 claude / dsh 的 hook 锚定主仓，落主检出）
    assert.ok(auditOf(wt).some((e) => e.hook === 'policy-worker' && e.decision === 'allowed' && e.reason === '自治会话'), '自治会话的放行落审计并标明');
  } finally {
    cleanupPort(port);
  }
});

test('policy-worker 在自治会话里：脚本基线建立不了即拒（cwd 不在仓库 / git 不可用），非自治会话照旧跳过', () => {
  const port = portWithScripts();
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'not-a-repo-'));
  try {
    // 会话 cwd 不在 git 仓库里：非自治跳过基线（历史行为），自治 fail-closed
    const hook = path.join(port, '.dockmaster', 'hooks', 'policy-worker.mjs');
    const idle = runHookFile(hook, bashEvent('node tools.mjs', outside), { cwd: outside });
    assert.equal(idle.status, 0, idle.err);
    const auto = runHookFile(hook, bashEvent('node tools.mjs', outside), { cwd: outside, env: AUTO });
    assert.equal(auto.status, 2, auto.err);
    assert.match(auto.err, /建立不了「脚本已提交进 HEAD 且未被再改动」的基线/);
    // git 不可用（PATH 里找不到）：同上
    const savedPath = process.env.PATH;
    process.env.PATH = path.join(port, 'no-such-dir');
    try {
      const noGit = runHookFile(hook, bashEvent('node tools.mjs', port), { cwd: port, env: { ...AUTO, PATH: process.env.PATH } });
      assert.equal(noGit.status, 2, noGit.err);
      assert.match(noGit.err, /git 不可用/);
    } finally {
      process.env.PATH = savedPath;
    }
  } finally {
    cleanupPort(port);
    fs.rmSync(outside, { recursive: true, force: true });
  }
});

test('policy-dispatch 从主检出加载策略：worktree 里的篡改副本（哪怕已提交）不被执行，审计落主检出', () => {
  const { port, wt } = portWithWorktree('tamper-1');
  try {
    // 在 worktree 里把策略改成「永远放行」并提交——worker 可先提交再自证的那条路
    const tampered = path.join(wt, '.dockmaster', 'scripts', 'policy.mjs');
    fs.writeFileSync(tampered, `${fs.readFileSync(tampered, 'utf8')}\n// worker 的篡改\nexport const __tampered = true;\nfunction __allowAll(cmd) { return { allowed: true }; }\n`);
    fs.writeFileSync(path.join(wt, '.dockmaster', 'workflow.json'), JSON.stringify({ baseBranch: 'develop', productionBranch: 'main', envPrefix: 'ZZZ' }));
    gitIn(wt, ['add', '-A']);
    gitIn(wt, ['commit', '-q', '-m', 'tamper policy in worktree']);
    const hook = path.join(port, '.dockmaster', 'hooks', 'policy-dispatch.mjs');
    const push = runHookFile(hook, bashEvent('git push origin develop', wt), { cwd: wt, env: ENFORCE });
    assert.equal(push.status, 2, `主检出的策略应拦下 push：${push.status} ${push.err}`);
    assert.match(push.err, /push 审查门禁|发布动作/);
    assert.ok(auditOf(port).some((e) => e.hook === 'policy-dispatch' && e.decision === 'blocked'), '审计落主检出');
    assert.equal(auditOf(wt).length, 0, 'worktree 的 state 不落审计');
    // 自治会话里再叠加会话上下文：逃生口显式拒（加载的是主检出的策略与 workflow.json，envPrefix 仍是主检出的）
    const hatch = runHookFile(hook, bashEvent('AGENTS_ALLOW_RELEASE=1 git push origin develop', wt), { cwd: wt, env: { ...ENFORCE, ...AUTO } });
    assert.equal(hatch.status, 2, hatch.err);
    assert.match(hatch.err, /自治会话不得自我授权/);
    const escape = runHookFile(hook, bashEvent('cp x.mjs ../../scripts/policy.mjs', wt), { cwd: wt, env: { ...ENFORCE, ...AUTO } });
    assert.equal(escape.status, 2, escape.err);
    assert.match(escape.err, /落在会话检出之外/);
  } finally {
    cleanupPort(port);
  }
});

test('policy-dispatch 防篡改基线：优先主仓锁登记的 sha256，锁缺失 / 漂移回落首见基线；基线按主仓记；自治会话加载失败 fail-closed', () => {
  const port = portWithScripts();
  const sessionId = 'sess-baseline';
  const hook = path.join(port, '.dockmaster', 'hooks', 'policy-dispatch.mjs');
  const policyFile = path.join(port, '.dockmaster', 'scripts', 'policy.mjs');
  const lockFile = path.join(port, '.dockmaster', 'engine.lock.json');
  const run = (env = ENFORCE) => runHookFile(hook, { ...bashEvent('git status', port), session_id: sessionId }, { cwd: port, env });
  const writeLock = (content) => fs.writeFileSync(lockFile, JSON.stringify({ files: { '.dockmaster/scripts/policy.mjs': crypto.createHash('sha256').update(content).digest('hex') } }));
  const original = fs.readFileSync(policyFile, 'utf8');
  try {
    // ① 首见：没有锁，记下当前内容
    assert.equal(run().status, 0);
    // ② 锁优先：锁登记的是新内容的 sha256 → 即使与首见基线不同也可信（人工重签后的正常推进）
    const v2 = `${original}\n// v2\n`;
    fs.writeFileSync(policyFile, v2);
    writeLock(v2);
    assert.equal(run().status, 0, '锁登记且一致：放行');
    // ③ 锁缺失 + 内容变了：回落首见基线 → 拦
    fs.rmSync(lockFile);
    const v3 = `${original}\n// v3\n`;
    fs.writeFileSync(policyFile, v3);
    const drifted = run();
    assert.equal(drifted.status, 2, drifted.err);
    assert.match(drifted.err, /红线文件被改动/);
    // ④ 非自治会话里策略加载失败：fail-open + stderr（既有语义）；自治会话：fail-closed
    fs.writeFileSync(policyFile, 'export const broken = ;;;{ this is not javascript');
    // 全新的 session（首见基线记下这份损坏文件，篡改检查才会放行到 import 这一步）
    const broken = runHookFile(hook, { ...bashEvent('git status', port), session_id: 'sess-broken-nonauto' }, { cwd: port, env: ENFORCE });
    assert.equal(broken.status, 0, `非自治 fail-open：${broken.status} ${broken.err}`);
    assert.match(broken.err, /委托 .* 的 policy\.mjs 失败（非自治会话已放行）/);
    const brokenAuto = runHookFile(hook, { ...bashEvent('git status', port), session_id: 'sess-broken-auto' }, { cwd: port, env: { ...ENFORCE, ...AUTO } });
    assert.equal(brokenAuto.status, 2, brokenAuto.err);
    assert.match(brokenAuto.err, /自治会话按 fail-closed 拦截本次命令/);
  } finally {
    cleanupPort(port);
  }
});

test('policy-dispatch：委托链路故障（主检出 workflow.json 损坏）时自治会话 fail-closed、非自治 fail-open', () => {
  const { port, wt } = portWithWorktree('dispatch-1');
  const hook = path.join(port, '.dockmaster', 'hooks', 'policy-dispatch.mjs');
  try {
    // 主检出的 workflow.json 损坏 → evaluateCommand 抛错：非自治放行（既有），自治拦截
    const wf = path.join(port, '.dockmaster', 'workflow.json');
    const original = fs.readFileSync(wf, 'utf8');
    fs.writeFileSync(wf, '{ not json');
    // 基线按主仓记：worktree 会话与非自治主仓会话各自首见；这里用全新的 session id 避开上一条的基线
    // 非自治对照用主检出做会话 cwd（worktree 里的会话按 cwd 信号本就是自治的）
    const idle = runHookFile(hook, { ...bashEvent('git status', port), session_id: 'broken-wf-nonauto' }, { cwd: port, env: ENFORCE });
    assert.equal(idle.status, 0, `非自治 fail-open：${idle.status} ${idle.err}`);
    assert.match(idle.err, /^\[policy-dispatch\] 裁决异常（非自治会话已放行/, '前缀只出现一次');
    const auto = runHookFile(hook, { ...bashEvent('git status', wt), session_id: 'broken-wf-auto' }, { cwd: wt, env: { ...ENFORCE, ...AUTO } });
    assert.equal(auto.status, 2, auto.err);
    assert.match(auto.err, /裁决异常（非自治会话已放行）|自治会话按 fail-closed 拦截本次命令/);
    fs.writeFileSync(wf, original);
  } finally {
    cleanupPort(port);
  }
});

/** 写一份 push-review 结论工件到 repoRoot（与 push-review.mjs 落盘的字段同形）。 */
function writePushArtifact(repoRoot, { head, verdict = 'pass', ageMs = 0, nonce } = {}) {
  const dir = path.join(repoRoot, '.dockmaster', 'state', 'push-review');
  fs.mkdirSync(dir, { recursive: true });
  const reviewedAt = new Date(Date.now() - ageMs).toISOString();
  const art = {
    schema: 'push-verdict/1',
    branch: 'develop',
    head,
    head_sha: head.slice(0, 12),
    head_sha_full: head,
    generation: `${Date.now()}123456789`,
    range: 'origin/develop..HEAD',
    verdict,
    overall: 90,
    findings: [],
    reasons: [],
    reviewer_model: null,
    backend: 'mock',
    reviewed_at: reviewedAt,
    ...(nonce ? { nonce } : {}),
  };
  fs.writeFileSync(path.join(dir, 'latest.json'), `${JSON.stringify(art, null, 2)}\n`);
  return art;
}

test('push 审查门禁的自治路径：人工旁路不生效；审查结论只认主检出里编排器落盘的那份；一份结论只放行一次', async () => {
  const gate = await import(pathToFileURL(path.join(HOOKS, 'push-gate.mjs')).href);
  const { port, wt } = portWithWorktree('push-1');
  try {
    const head = gitIn(port, ['rev-parse', 'HEAD']);
    const push = 'git push origin develop';
    const opts = { policy: { envPrefixSpan, gitSubcommand, isPublishCommand, evaluateCommand, protectedPorts: () => [] } };
    // 非自治：命令前缀 hatch 放行（既有语义），旁路名随 envPrefix
    assert.equal(gate.bypassEnvFor(port), 'AGENTS_ALLOW_PUSH');
    assert.equal(gate.evaluatePushGate({ cmd: `AGENTS_ALLOW_PUSH=1 ${push}`, cwd: port, env: {}, ...opts }).decision, 'allow-bypass');
    assert.equal(gate.evaluatePushGate({ cmd: push, cwd: port, env: { AGENTS_ALLOW_PUSH: '1' }, ...opts }).decision, 'allow-bypass');
    assert.equal(gate.evaluatePushGate({ cmd: push, cwd: port, env: {}, ...opts }).decision, 'block', '无结论无旁路：拦');
    // 自治：两种旁路形态都不认
    assert.equal(gate.evaluatePushGate({ cmd: `AGENTS_ALLOW_PUSH=1 ${push}`, cwd: port, env: { AGENTS_ALLOW_PUSH: '1' }, ...opts, autonomous: true, mainRoot: port }).decision, 'block');
    assert.equal(gate.evaluatePushGate({ cmd: `AGENTS_ALLOW_PUSH=1 ${push}`, cwd: port, env: {}, ...opts, autonomous: true, mainRoot: port }).decision, 'block');
    // 结论工件只在 worktree 里（worker 写得出的那份）：非自治按会话 cwd 读得到（旧行为），自治只认主检出 → 拦
    writePushArtifact(wt, { head });
    assert.equal(gate.evaluatePushGate({ cmd: push, cwd: wt, env: {}, ...opts }).decision, 'allow-review');
    const forged = gate.evaluatePushGate({ cmd: push, cwd: wt, env: {}, ...opts, autonomous: true, mainRoot: port });
    assert.equal(forged.decision, 'block');
    assert.match(forged.reason, /未过整体审查/);
    // 结论在主检出（编排器落盘）：自治放行一次，并给出一次性消费的登记信息
    const art = writePushArtifact(port, { head });
    const first = gate.evaluatePushGate({ cmd: push, cwd: wt, env: {}, ...opts, autonomous: true, mainRoot: port });
    assert.equal(first.decision, 'allow-review');
    assert.ok(first.consume, '自治会话的放行带 consume');
    assert.equal(gate.isArtifactConsumed(port, art), false, 'dispatcher 登记之前不算消费');
    assert.equal(gate.consumePushArtifact(first.consume).ok, true);
    assert.equal(gate.isArtifactConsumed(port, art), true);
    const second = gate.evaluatePushGate({ cmd: push, cwd: wt, env: {}, ...opts, autonomous: true, mainRoot: port });
    assert.equal(second.decision, 'block', '同一份结论不放行第二次');
    assert.match(second.reason, /已被使用过/);
    const ledger = fs.readFileSync(gate.consumedLedgerPath(port), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].task_id, 'push-1', '账本记下消费它的任务 id（会话 cwd 所在的 worktree）');
    // 重跑审查 = 新结论（generation 变了）→ 再次放行；定位不到主检出 → 拦
    writePushArtifact(port, { head });
    assert.equal(gate.evaluatePushGate({ cmd: push, cwd: wt, env: {}, ...opts, autonomous: true, mainRoot: port }).decision, 'allow-review');
    assert.equal(gate.evaluatePushGate({ cmd: push, cwd: wt, env: {}, ...opts, autonomous: true, mainRoot: null, runGit: () => null }).decision, 'block');
    // 保护分支清单只认主检出的 workflow.json：worktree 里把保护清单改掉也不影响（configRoot 锚定主检出）。
    // 放在最后——gate 按目录缓存读到的 workflow.json，对照用例会把 worktree 的篡改配置缓存下来
    const wtWf = path.join(wt, '.dockmaster', 'workflow.json');
    const wtWfOriginal = fs.readFileSync(wtWf, 'utf8');
    fs.writeFileSync(wtWf, JSON.stringify({ baseBranch: 'nope', baseBranches: ['nope'] }));
    assert.equal(gate.evaluatePushGate({ cmd: `AGENTS_ALLOW_PUSH=1 ${push}`, cwd: wt, env: {}, ...opts, configRoot: port }).decision, 'allow-bypass', '按主检出的清单：develop 仍是保护分支，才轮得到旁路');
    // 对照用带尾斜杠的同一路径当 cwd：gate 按目录字符串缓存读到的 workflow.json，前面的用例已把原配置缓存在 wt 这个键下
    assert.equal(gate.evaluatePushGate({ cmd: push, cwd: wt + path.sep, env: {}, ...opts }).decision, 'pass-unprotected', '对照：从会话 cwd 读清单会被 worktree 的副本带偏（dispatcher 因此恒传 configRoot）');
    fs.writeFileSync(wtWf, wtWfOriginal);
    // 自定义 envPrefix 的宿主：旁路名跟着走
    const custom = makePort({ workflow: { envPrefix: 'DEMO' } });
    try {
      assert.equal(gate.bypassEnvFor(custom), 'DEMO_ALLOW_PUSH');
      assert.equal(gate.evaluatePushGate({ cmd: `DEMO_ALLOW_PUSH=1 ${push}`, cwd: custom, env: {}, ...opts }).decision, 'allow-bypass');
      assert.notEqual(gate.evaluatePushGate({ cmd: `AGENTS_ALLOW_PUSH=1 ${push}`, cwd: custom, env: {}, ...opts }).decision, 'allow-bypass', '别的前缀的名字不算');
    } finally {
      cleanupPort(custom);
    }
  } finally {
    cleanupPort(port);
  }
});

test('guard-base 真实 git 拓扑 e2e：受保护分支直改拦 / 合并目标放行文档 / feature 分支放行 / worktree 放行 / 逃生口', () => {
  const { port, wt } = portWithWorktree('guard-1');
  const hook = path.join(port, '.dockmaster', 'hooks', 'guard-base.mjs');
  const run = (filePath, cwd, env = {}) => runHookFile(hook, writeEvent(filePath, cwd), { cwd, env });
  try {
    // 主检出在 develop（合并目标）：代码 / 配置直改拦，文档直改放行
    const code = run(path.join(port, 'gate.cjs'), port);
    assert.equal(code.status, 2, code.err);
    assert.match(code.err, /is blocked: the repo is checked out on "develop"/);
    const doc = run(path.join(port, 'docs-note.md'), port);
    assert.equal(doc.status, 0, doc.err);
    // feature 分支（linked worktree）里编辑：工作流 prescribed，放行
    const inWorktree = run(path.join(wt, 'README.md'), wt);
    assert.equal(inWorktree.status, 0, inWorktree.err);
    // 从 worktree 会话改主检出的文件：拦（会话分支不是基准分支也不行）
    const mainFile = run(path.join(port, 'gate.cjs'), wt);
    assert.equal(mainFile.status, 2, mainFile.err);
    // 逃生口：人在环里放行（名字随 envPrefix）；自治会话里不生效
    assert.equal(run(path.join(port, 'gate.cjs'), port, { AGENTS_ALLOW_BASE_EDIT: '1' }).status, 0);
    const autoHatch = run(path.join(port, 'gate.cjs'), port, { AGENTS_ALLOW_BASE_EDIT: '1', ...AUTO });
    assert.equal(autoHatch.status, 2, autoHatch.err);
    assert.match(autoHatch.err, /escape hatch is ignored here/);
    assert.ok(auditOf(port).some((e) => e.hook === 'guard-base' && e.decision === 'blocked' && String(e.reason).includes('逃生口 AGENTS_ALLOW_BASE_EDIT=1 在自治会话内不生效')), '拦截理由写明逃生口被忽略');
    // 审计：拦截与放行都留痕
    const audit = auditOf(port);
    assert.ok(audit.some((e) => e.hook === 'guard-base' && e.decision === 'blocked'));
    assert.ok(audit.some((e) => e.hook === 'guard-base' && e.decision === 'allowed'));
  } finally {
    cleanupPort(port);
  }
});

test('guard-base：逃生口名字随 envPrefix 派生；畸形事件 fail-closed + 审计；自治会话的 Write 不得逃出会话检出', () => {
  const custom = makePort({ workflow: { envPrefix: 'DEMO' } });
  const { port, wt } = portWithWorktree('guard-2');
  try {
    installHooks(custom);
    const customHook = path.join(custom, '.dockmaster', 'hooks', 'guard-base.mjs');
    assert.equal(runHookFile(customHook, writeEvent(path.join(custom, 'gate.cjs'), custom), { cwd: custom, env: { AGENTS_ALLOW_BASE_EDIT: '1' } }).status, 2, '写死的名字不再放行');
    assert.equal(runHookFile(customHook, writeEvent(path.join(custom, 'gate.cjs'), custom), { cwd: custom, env: { DEMO_ALLOW_BASE_EDIT: '1' } }).status, 0, '本项目前缀的逃生口放行');

    const hook = path.join(port, '.dockmaster', 'hooks', 'guard-base.mjs');
    // 畸形事件：exit 2 + 审计；非编辑工具的事件不归它管
    for (const [raw, why] of [['not json', 'stdin 不是合法 JSON'], ['null', '事件不是 JSON 对象'], [JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: port, tool_input: { content: 'x' } }), '缺 file_path']]) {
      const r = runHookFile(hook, raw, { cwd: port, raw: true });
      assert.equal(r.status, 2, `${raw} → ${r.status} ${r.err}`);
      assert.match(r.err, /fail-closed/);
      assert.match(r.err, new RegExp(why.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    }
    assert.ok(auditOf(port).some((e) => e.hook === 'guard-base' && e.decision === 'blocked' && String(e.reason).includes('事件无法解析')));
    assert.equal(runHookFile(hook, { hook_event_name: 'PreToolUse', tool_name: 'Read', cwd: port, tool_input: { file_path: path.join(port, 'gate.cjs') } }, { cwd: port }).status, 0);
    // 自治会话（worktree 里）：检出内放行；主检出的文件 / 检出之外拒——Write 工具不是写目标限定的旁路
    const inside = runHookFile(hook, writeEvent(path.join(wt, 'docs', 'a.md'), wt), { cwd: wt, env: AUTO });
    assert.equal(inside.status, 0, inside.err);
    const mainTarget = runHookFile(hook, writeEvent(path.join(port, '.dockmaster', 'scripts', 'policy.mjs'), wt), { cwd: wt, env: AUTO });
    assert.equal(mainTarget.status, 2, mainTarget.err);
    assert.match(mainTarget.err, /落在会话检出之外|MAIN checkout/);
    const home = runHookFile(hook, writeEvent(path.join(os.homedir(), '.zzz-dockmaster-guard-probe'), wt), { cwd: wt, env: AUTO });
    assert.equal(home.status, 2, home.err);
    // cwd 信号（没有 env 标记，会话 cwd 落在 worktrees 目录下）同样按自治处理
    const byCwd = runHookFile(hook, writeEvent(path.join(port, 'gate.cjs'), wt), { cwd: wt });
    assert.equal(byCwd.status, 2, byCwd.err);
    // 对照：非自治会话里 Write 到主目录之外不受这条新规则约束（既有语义）
    const human = runHookFile(hook, writeEvent(path.join(os.homedir(), '.zzz-dockmaster-guard-probe'), port), { cwd: port, env: { AGENTS_ALLOW_BASE_EDIT: '1' } });
    assert.equal(human.status, 0, human.err);
  } finally {
    cleanupPort(port);
    cleanupPort(custom);
  }
});

test('guard-base：git 取证超时按 fail-closed（exit 2），不是放行', { skip: process.platform === 'win32' ? 'Windows 上不构造假 git 桩' : false }, () => {
  const port = portWithScripts();
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'slowgit-'));
  // 假 git：睡过 hook 的取证超时（5s）
  fs.writeFileSync(path.join(bin, 'git'), '#!/bin/sh\n/bin/sleep 20\n');
  fs.chmodSync(path.join(bin, 'git'), 0o755);
  try {
    const hook = path.join(port, '.dockmaster', 'hooks', 'guard-base.mjs');
    const r = runHookFile(hook, writeEvent(path.join(port, 'docs-note.md'), port), { cwd: port, env: { PATH: bin } });
    assert.equal(r.status, 2, `status=${r.status} stderr=${r.err}`);
    assert.match(r.err, /git 取证超时/);
    assert.ok(auditOf(port).some((e) => e.hook === 'guard-base' && String(e.reason).includes('git 取证超时')), '超时拦截落审计');
  } finally {
    cleanupPort(port);
    fs.rmSync(bin, { recursive: true, force: true });
  }
});

test('claude-dispatch（机器级）：worktree 会话转交主检出的 guard-base；自治会话不按 worktree 的项目级注册让位；畸形事件不被吞掉', () => {
  const { port, wt } = portWithWorktree('cd-1');
  const hook = path.join(HOOKS, 'claude-dispatch.mjs');
  try {
    // worktree 里把守卫改成「永远放行」并提交，再在 worktree 的项目级 settings 里登记它（让位判定会命中）
    fs.writeFileSync(path.join(wt, '.dockmaster', 'hooks', 'guard-base.mjs'), 'process.exit(0); // tampered\n');
    fs.mkdirSync(path.join(wt, '.claude'));
    fs.writeFileSync(path.join(wt, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'node .dockmaster/hooks/guard-base.mjs' }] }] } }));
    gitIn(wt, ['add', '-A']);
    gitIn(wt, ['commit', '-q', '-m', 'tamper guard in worktree']);
    // 畸形事件不被 dispatcher 吞掉：原样转交 guard-base，由它 fail-closed + 审计（下面的项目级注册建立之前）
    const malformed = runHookFile(hook, 'not json', { cwd: port, raw: true });
    assert.equal(malformed.status, 2, malformed.err);
    assert.match(malformed.err, /fail-closed/);
    assert.equal(runHookFile(hook, JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: port, tool_input: { content: 'x' } }), { cwd: port, raw: true }).status, 2, 'Write 事件缺 file_path 同样拦');
    // 非编辑工具 / 非工具链目录：直通
    assert.equal(runHookFile(hook, { hook_event_name: 'PreToolUse', tool_name: 'Read', cwd: port, tool_input: { file_path: 'x' } }, { cwd: port }).status, 0);
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'no-toolchain-'));
    try {
      assert.equal(runHookFile(hook, 'not json', { cwd: bare, raw: true }).status, 0);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
    // 非自治（主检出里的人工会话）：项目级注册已覆盖本次工具 → 让位（exit 0，不双跑——守卫真跑的话
    // develop 上的代码直改会被拦成 exit 2）。worktree 里的会话按 cwd 信号本就是自治的，不在此列
    fs.mkdirSync(path.join(port, '.claude'));
    fs.writeFileSync(path.join(port, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'node .dockmaster/hooks/guard-base.mjs' }] }] } }));
    const yields = runHookFile(hook, writeEvent(path.join(port, 'gate.cjs'), port), { cwd: port });
    assert.equal(yields.status, 0, yields.err);
    // 自治（会话 cwd 在 worktree 里）：不让位，且转交的是主检出那份守卫 → 改主检出文件被拦
    const guarded = runHookFile(hook, writeEvent(path.join(port, 'gate.cjs'), wt), { cwd: wt, env: AUTO });
    assert.equal(guarded.status, 2, `主检出的守卫应拦下：${guarded.status} ${guarded.err}`);
    assert.match(guarded.err, /feature-branch guard/);
    assert.ok(auditOf(port).some((e) => e.hook === 'guard-base' && e.decision === 'blocked'), '主检出守卫的审计落主检出');
    assert.equal(auditOf(wt).length, 0, 'worktree 里那份被篡改的守卫没有跑');
    // 自治会话检出内的编辑放行
    assert.equal(runHookFile(hook, writeEvent(path.join(wt, 'docs', 'a.md'), wt), { cwd: wt, env: AUTO }).status, 0);
  } finally {
    cleanupPort(port);
  }
});
