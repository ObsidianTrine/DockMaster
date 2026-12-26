// cmdrun-matrix.test.mjs — cmdRun 回归矩阵（p0-invariant-tests 卡 E1）。mock 临时港 + 真实 git 拓扑，
// 把 37 个 ORCH_MOCK_* 故障开关里的关键面跑成行为断言（终态目录 + 关键事件 + 关键副作用）：
//   预算熔断：max_tokens / max_test_iterations / max_review_iterations（wall-clock 的假钟 trip 在
//     budget.test.mjs——max_wall_minutes 校验为正整数，e2e 会烧真钟，tripped 收敛路径由 max_tokens
//     用例共用覆盖）；多数 blocked 落位走 return 收敛（退出码 0），exitRun 只用于显式 die。
//   worker：stuck（有提交转审查/无提交落 blocked）、acceptance 自报缺口返工、spawn 异常兜底、
//     瞬时故障原地退避重试、no_commit 偏航（observe 只留痕 / actuate 熔断）；
//   审查：阻塞返工与 review_iteration 计数、引擎故障 fail-fast、契约行补问 fail-closed 与恢复、
//     双 critic 并集去重 / 单侧降级、审查段 token 记账 → 循环顶收敛熔断；
//   红线：受保护端口 / native 依赖（failed，不可调试；port_scan 只扫 workflow.json layout.codeRoots）；
//   自动合并边界（不变量 b）：gate L3 回人、gate L0 实际 L0 自动合入、实际 L2（corePaths）回人、
//     files_hint 越界回人。漂移降级回人在 drift-gate.test.mjs。
//   引水闸口径：files_hint 命中 corePaths 的卡在开航前被 pilotage 拦截（人工引水），因此 corePaths
//     场景一律用「hints 不碰核心路径、实际改动命中」的形态——这正是生产里 corePaths 卡的自然
//     到达方式（越界改动被门禁点名后回人）。期望以 docs §6.2/§6.5/§6.7/§6.8/§6.9 为准。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makePort, cleanupPort, submitCard, claimCard, gitIn, runOrch, cardState, readEventsOf, portLines, portFlag } from './helpers/port.mjs';

const ev = (events, type) => events.filter((e) => e.type === type);
const wtOf = (port, id) => path.join(port, '.dockmaster', 'worktrees', id);
const workerSessions = (events) => ev(events, 'worker_spawned').filter((e) => e.role === 'worker' && e.pid).length;

// 四个分组港：workflow 配置不同的场景共享一个港（每场景独立卡 id、串行跑）。
const PORT_A = makePort(); // 默认配置
const PORT_B = makePort({ workflow: { protectedPorts: [8080], packageManager: 'npm', layout: { codeRoots: ['app/'] } } }); // 红线
const PORT_C = makePort({ workflow: { corePaths: ['restricted'], review: { dualCritic: { enabled: true, secondModel: 'mock-second' } } } }); // 双 critic / 核心路径
const PORT_D = makePort({ workflow: { watchdog: { mode: 'actuate' } } }); // 偏航 actuate
test.after(() => {
  for (const p of [PORT_A, PORT_B, PORT_C, PORT_D]) cleanupPort(p);
});

// ---------------------------------------------------------------------------
// 预算熔断（不变量 a 的 run 面：熔断不可关闭——超限即 blocked，永不静默重试烧钱）
// ---------------------------------------------------------------------------

test('预算 max_tokens：mock worker 报 6000 可计费 tokens > 卡面 1000 → circuit_breaker + blocked，worktree 保留', () => {
  const id = 'aa-tok-trip';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt', extra: ['budget:', '  max_tokens: 1000'] });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock']);
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  assert.equal(ev(events, 'circuit_breaker').length, 1);
  assert.equal(ev(events, 'circuit_breaker')[0].reason, 'max_tokens');
  assert.equal(ev(events, 'blocked')[0].reason, 'budget:max_tokens');
  assert.ok(
    ev(events, 'budget_snapshot').some((e) => e.tokens_in === 4200 && e.tokens_out === 1800),
    'worker 会话的 usage 快照应留痕（4200+1800 = 6000 可计费 > 1000 上限）',
  );
  assert.equal(fs.existsSync(wtOf(PORT_A, id)), true, 'worktree 保留供人工处置');
  assert.equal(ev(events, 'merged').length, 0);
});

test('预算 max_test_iterations：门禁连红（max=1，第 2 次失败超限）→ circuit_breaker，门禁恰好跑两轮', () => {
  const id = 'aa-iter-trip';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt', extra: ['budget:', '  max_test_iterations: 1'] });
  portFlag(PORT_A, 'gate-fail.flag', true);
  const before = portLines(PORT_A, 'gate-runs.txt');
  try {
    const r = runOrch(PORT_A, ['run', id, '--backend', 'mock']);
    assert.equal(r.status, 1);
    assert.equal(cardState(PORT_A, id), 'blocked');
    const events = readEventsOf(PORT_A, id);
    assert.equal(ev(events, 'circuit_breaker')[0]?.reason, 'max_test_iterations');
    assert.equal(ev(events, 'circuit_breaker')[0]?.detail, '2/1');
    assert.deepEqual(ev(events, 'debug_iteration').map((e) => [e.attempt, e.trigger]), [[1, 'test_failure'], [2, 'test_failure']]);
    assert.equal(portLines(PORT_A, 'gate-runs.txt') - before, 2, '调试子循环恰好两轮门禁');
  } finally {
    portFlag(PORT_A, 'gate-fail.flag', false);
  }
});

test('预算 max_review_iterations：审查每轮 2 阻塞（max=1，第 2 轮超限）→ review_iteration 计数独立 + circuit_breaker', () => {
  const id = 'aa-rev-iter-trip';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt', extra: ['budget:', '  max_review_iterations: 1'] });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_REVIEW_BLOCKERS: '2' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  assert.deepEqual(ev(events, 'review_iteration').map((e) => [e.attempt, e.max]), [[1, 1], [2, 1]], '审查返工独立于调试子循环计数');
  assert.equal(ev(events, 'circuit_breaker')[0]?.reason, 'max_review_iterations');
  assert.deepEqual(ev(events, 'review_verdict').map((e) => e.blockers), [2, 2]);
  assert.equal(workerSessions(events), 2, '两轮 worker 会话（reviewer 会话另计）');
});

// ---------------------------------------------------------------------------
// worker 面
// ---------------------------------------------------------------------------

test('worker 自报 stuck 且有提交：对冲转 reviewing（已有可验收产出不重做），worktree 保留', () => {
  const id = 'aa-stuck-divert';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt' });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_WORKER_STATUS: 'stuck' });
  assert.equal(r.status, 0);
  assert.equal(cardState(PORT_A, id), 'reviewing', 'stuck 对冲：有提交转审查而非 blocked');
  const stuck = ev(readEventsOf(PORT_A, id), 'stuck')[0];
  assert.equal(stuck.reason, 'worker 自报 stuck');
  assert.equal(stuck.diverted_to, 'reviewing');
  assert.ok(stuck.commits_ahead >= 1);
  assert.equal(fs.existsSync(wtOf(PORT_A, id)), true);
});

test('worker 自报 stuck 且零提交：落 blocked（防误伤真 stuck），原因可操作', () => {
  const id = 'aa-stuck-blocked';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt' });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_WORKER_STATUS: 'stuck', ORCH_MOCK_NO_COMMIT: '1' });
  assert.equal(r.status, 0, 'blocked 落位走 return 收敛（exitRun 只用于显式 die）');
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  assert.equal(ev(events, 'blocked')[0]?.reason, 'worker 自报 stuck');
  assert.equal(ev(events, 'blocked')[0]?.commits_ahead, 0, '零提交对账：不触发有产出转审查的对冲');
  assert.equal(ev(events, 'circuit_breaker').length, 0, 'stuck 不是熔断：不走 circuit_breaker 落位');
  assert.equal(ev(events, 'merged').length, 0);
});

test('worker 契约块自报 acceptance 缺口：不等门禁直接返工（acceptance_gap），超限熔断', () => {
  const id = 'aa-accept-gap';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt', extra: ['budget:', '  max_test_iterations: 1'] });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_WORKER_ACCEPTANCE: '0/2' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  assert.equal(ev(events, 'acceptance_shortfall').length, 2);
  assert.deepEqual(ev(events, 'debug_iteration').map((e) => e.trigger), ['acceptance_gap', 'acceptance_gap'], '自报缺口与测试失败共用调试计数但 trigger 可分');
  assert.equal(ev(events, 'circuit_breaker')[0]?.reason, 'max_test_iterations');
});

test('worker spawn 异常（CLI 不可用形态）：异常兜底把卡送 blocked 而不是悬在 running/', () => {
  const id = 'aa-spawn-err';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt' });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_SPAWN_ERROR: '1' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_A, id), 'blocked');
  const failed = ev(readEventsOf(PORT_A, id), 'failed')[0];
  assert.match(failed?.reason ?? '', /异常中断.*spawn 注入失败/);
  assert.equal(fs.existsSync(wtOf(PORT_A, id)), true);
});

test('worker 瞬时故障（429 签名）：原地退避重试（收缩等待），重试预算耗尽后 blocked 而不是烧穿', () => {
  const id = 'aa-transient';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt' });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_TRANSIENT: '1', ORCH_RETRY_WAIT_MS: '10' });
  assert.equal(r.status, 0, '重试耗尽的 blocked 落位走 return 收敛');
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  assert.deepEqual(ev(events, 'worker_retry').map((e) => e.attempt), [1, 2, 3], '重试预算 MAX_WORKER_RETRIES=3');
  assert.ok(ev(events, 'worker_retry').every((e) => e.wait_ms <= 100), 'ORCH_RETRY_WAIT_MS 收缩等待生效（不烧 60s 退避）');
  assert.equal(workerSessions(events), 4, '首次 + 3 次原地重试，同一 prompt 不换现场');
  assert.match(ev(events, 'blocked')[0]?.reason ?? '', /未产出结果块/);
  assert.equal(ev(events, 'merged').length, 0);
});

test('偏航 no_commit（observe 缺省档）：连续 2 会话零提交只留痕（不熔断），流程走到审查返工超限才收敛', () => {
  const id = 'aa-xte-observe';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt', extra: ['budget:', '  max_review_iterations: 1'] });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_NO_COMMIT: '1', ORCH_MOCK_REVIEW_BLOCKERS: '1' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  const alarm = ev(events, 'xte_alarm').find((e) => e.rule === 'no_commit');
  assert.ok(alarm, 'observe 档连续 2 会话零提交应留 xte_alarm 痕');
  assert.equal(ev(events, 'circuit_breaker').some((e) => e.reason === 'xte_no_commit'), false, 'observe 档不熔断');
  assert.equal(ev(events, 'circuit_breaker')[0]?.reason, 'max_review_iterations', '收敛来自审查返工超限，不是偏航');
});

// ---------------------------------------------------------------------------
// 审查面
// ---------------------------------------------------------------------------

test('审查引擎故障（exit 1 无契约块）：fail-fast 落 blocked，错误文本留痕，不烧返工轮', () => {
  const id = 'aa-rev-fail';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt' });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_REVIEW_FAIL: '1' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  const engine = ev(events, 'review_engine_failed')[0];
  assert.equal(engine?.backend, 'mock');
  assert.equal(engine?.exitCode, 1);
  assert.match(engine?.stderr_tail ?? '', /unrecognized_model|Not logged in/);
  assert.equal(ev(events, 'review_iteration').length, 0, '引擎死了不是审查意见：不进返工');
});

test('契约行缺失 fail-closed：补问仍无 REVIEW_SUMMARY → 按保守 blockers=1 进返工，超限 blocked', () => {
  const id = 'aa-noverdict';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt', extra: ['budget:', '  max_review_iterations: 1'] });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_REVIEW_NOVERDICT: '1' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  const retries = ev(events, 'review_verdict_retry');
  assert.ok(retries.length >= 2);
  assert.ok(retries.every((e) => e.resolved === false), '补问两轮都没补出');
  assert.ok(ev(events, 'review_verdict').some((e) => e.blockers === -1), '保守判罚留痕（blockers=-1）');
  assert.equal(ev(events, 'circuit_breaker')[0]?.reason, 'max_review_iterations');
});

test('契约行补问恢复：首轮缺汇总行、补问轮补出（resolved=true）→ 正常链路自动合入', () => {
  const id = 'aa-noverdict-once';
  submitCard(PORT_A, { id, hints: `docs/notes-${id}.md` });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_REVIEW_NOVERDICT_ONCE: '1', ORCH_MOCK_FILE: `docs/notes-${id}.md` });
  assert.equal(r.status, 0, r.out);
  assert.equal(cardState(PORT_A, id), 'merged');
  const events = readEventsOf(PORT_A, id);
  assert.equal(ev(events, 'review_verdict_retry').some((e) => e.resolved === true), true);
  const merged = ev(events, 'merged')[0];
  assert.equal(merged?.auto, true);
  assert.equal(fs.existsSync(path.join(PORT_A, `docs/notes-${id}.md`)), true, '产出已落基准');
  assert.equal(fs.existsSync(wtOf(PORT_A, id)), false, 'worktree 已清理');
  assert.equal(gitIn(PORT_A, ['branch', '--list', `feature/${id}`]), '', '分支已删除');
});

test('审查段 token 记账：reviewer 快照 50000 > 卡面 6500 → 审查返工 continue 回循环顶收敛熔断', () => {
  const id = 'aa-rev-tokens';
  submitCard(PORT_A, { id, hints: 'mock-worker-output.txt', extra: ['budget:', '  max_tokens: 6500', '  max_review_iterations: 1'] });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_REVIEW_TOKENS: '50000', ORCH_MOCK_REVIEW_BLOCKERS: '1' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_A, id), 'blocked');
  const events = readEventsOf(PORT_A, id);
  assert.ok(ev(events, 'budget_snapshot').some((e) => e.tokens_in === 50000), '审查会话的 usage 必须入账（审查段熔断此前失明的回归锚）');
  assert.equal(ev(events, 'circuit_breaker')[0]?.reason, 'max_tokens');
  assert.equal(ev(events, 'blocked')[0]?.reason, 'budget:max_tokens');
});

// ---------------------------------------------------------------------------
// 红线（failed，不可调试）
// ---------------------------------------------------------------------------

test('红线 port_scan：diff 在代码根监听受保护端口 8080 → 直接 failed（不进调试子循环）', () => {
  const id = 'bb-port-red';
  submitCard(PORT_B, { id, hints: ['app/**'] });
  claimCard(PORT_B, id, 'app/server.js', 'const http = require("node:http");\nhttp.createServer(() => {}).listen(8080);\n');
  const r = runOrch(PORT_B, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: 'app/mock-note.md' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_B, id), 'failed');
  const events = readEventsOf(PORT_B, id);
  const scan = ev(events, 'gate_result').find((e) => e.gate === 'port_scan');
  assert.equal(scan?.result, 'fail');
  assert.match(ev(events, 'failed')[0]?.reason ?? '', /红线门禁 port_scan/);
  assert.equal(ev(events, 'debug_iteration').length, 0, '红线不可调试：不进返工子循环');
  assert.equal(fs.existsSync(wtOf(PORT_B, id)), true, 'worktree 保留现场');
});

test('红线 native_scan：新增依赖带 binding.gyp 痕迹 → 直接 failed', () => {
  const id = 'bb-native-red';
  submitCard(PORT_B, { id, hints: ['package.json'] });
  claimCard(PORT_B, id, 'package.json', JSON.stringify({ name: 'port', version: '0.0.0', private: true, dependencies: { 'demo-native-dep': '1.0.0' } }));
  fs.mkdirSync(path.join(wtOf(PORT_B, id), 'node_modules', 'demo-native-dep'), { recursive: true });
  fs.writeFileSync(path.join(wtOf(PORT_B, id), 'node_modules', 'demo-native-dep', 'binding.gyp'), '{ "targets": [] }\n');
  const r = runOrch(PORT_B, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: 'docs/native-note.md' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_B, id), 'failed');
  const events = readEventsOf(PORT_B, id);
  const scan = ev(events, 'gate_result').find((e) => e.gate === 'native_scan');
  assert.equal(scan?.result, 'fail');
  assert.match(ev(events, 'failed')[0]?.reason ?? '', /红线门禁 native_scan/);
  assert.equal(ev(events, 'circuit_breaker').length, 0);
});

// ---------------------------------------------------------------------------
// 自动合并边界（不变量 b）
// ---------------------------------------------------------------------------

test('gate=L3 + 审查 0 阻塞：回人工闸门（永不自动），awaiting_human 留原因', () => {
  const id = 'cc-gate-l3';
  submitCard(PORT_A, { id, hints: `docs/notes-${id}.md`, gate: 'L3' });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: `docs/notes-${id}.md` });
  assert.equal(r.status, 0);
  assert.equal(cardState(PORT_A, id), 'awaiting-human');
  const events = readEventsOf(PORT_A, id);
  assert.equal(ev(events, 'review_verdict')[0]?.blockers, 0, '审查放行也要回人：卡面 gate 说了算');
  assert.match(ev(events, 'awaiting_human')[0]?.reason ?? '', /level L0 超出 gate L3 上限或 gate=L3/);
  assert.equal(ev(events, 'merged').length, 0);
  assert.equal(fs.existsSync(wtOf(PORT_A, id)), true);
});

test('gate=L0 + 实际 L0：四前提齐 → 自动合入（auto_merge 留痕 + merged auto:true），worktree 清理', () => {
  const id = 'cc-gate-l0-auto';
  submitCard(PORT_A, { id, hints: `docs/notes-${id}.md` });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: `docs/notes-${id}.md` });
  assert.equal(r.status, 0, r.out);
  assert.equal(cardState(PORT_A, id), 'merged');
  const events = readEventsOf(PORT_A, id);
  const auto = ev(events, 'auto_merge')[0];
  assert.equal(auto?.level, 'L0');
  assert.equal(auto?.gate, 'L0');
  assert.equal(ev(events, 'merged')[0]?.auto, true);
  assert.equal(fs.existsSync(path.join(PORT_A, `docs/notes-${id}.md`)), true, '产出落基准');
  assert.equal(fs.existsSync(wtOf(PORT_A, id)), false);
  assert.equal(gitIn(PORT_A, ['branch', '--list', `feature/${id}`]), '');
});

test('gate=L0 但实际 L2（实际改动命中 corePaths）：不静默合并 → 回人工，分级留痕点名 L2', () => {
  // 引水闸口径：hints 不碰核心路径（否则开航前就被 pilotage 拦截），实际改动命中
  // corePaths → classifyChange L2。此时越界与超上限同时成立，awaiting 原因取 scope_outside
  //（原因序：降级 > 越界 > 超上限），但 change_classification 事件把 L2 点名留痕。
  const id = 'cc-l2-core';
  submitCard(PORT_C, { id, hints: `docs/notes-${id}.md` });
  const r = runOrch(PORT_C, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: `restricted/${id}.js` });
  assert.equal(r.status, 0);
  assert.equal(cardState(PORT_C, id), 'awaiting-human');
  const events = readEventsOf(PORT_C, id);
  assert.ok(ev(events, 'gate_result').some((e) => e.gate === 'change_classification' && e.result === 'L2'), '实际分级 L2 留痕');
  assert.equal(ev(events, 'awaiting_human')[0]?.reason, 'scope_outside', '越界与超上限同时成立时原因取 scope_outside');
  assert.equal(ev(events, 'merged').length, 0, 'corePaths 改动不得静默合并');
  assert.equal(fs.existsSync(wtOf(PORT_C, id)), true);
});

test('files_hint 越界（scope outside）：回人工 reason=scope_outside，越界清单进事件线', () => {
  const id = 'cc-scope-out';
  submitCard(PORT_A, { id, hints: ['docs/**'] });
  const r = runOrch(PORT_A, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: 'app/rogue.txt' });
  assert.equal(r.status, 0);
  assert.equal(cardState(PORT_A, id), 'awaiting-human');
  const events = readEventsOf(PORT_A, id);
  assert.equal(ev(events, 'awaiting_human')[0]?.reason, 'scope_outside');
  const purity = ev(events, 'gate_result').find((e) => e.gate === 'scope_purity');
  assert.deepEqual(purity?.outside, ['app/rogue.txt'], '越界文件清单留痕');
  assert.equal(ev(events, 'merged').length, 0);
});

// ---------------------------------------------------------------------------
// 双 critic（PORT_C：实际改动命中 corePaths + secondModel）
// ---------------------------------------------------------------------------

test('双 critic 并集去重：主 1 + 副 2（首条同条）→ 并集 2 去重 1，返工超限 blocked', () => {
  const id = 'cc-dual-union';
  submitCard(PORT_C, { id, hints: `docs/notes-${id}.md`, extra: ['budget:', '  max_review_iterations: 1'] });
  const r = runOrch(PORT_C, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: `restricted/${id}.js`, ORCH_MOCK_REVIEW_BLOCKERS: '1', ORCH_MOCK_REVIEW_SECOND_BLOCKERS: '2', ORCH_MOCK_REVIEW_SECOND_MODEL: 'mock-second' });
  assert.equal(r.status, 1);
  assert.equal(cardState(PORT_C, id), 'blocked');
  const events = readEventsOf(PORT_C, id);
  assert.ok(ev(events, 'review_spawned').some((e) => e.critic === 'second'), '每轮审查派一只副 critic');
  const second = ev(events, 'review_verdict').filter((e) => e.critic === 'second');
  assert.ok(second.length >= 1);
  assert.equal(second[0].union_blockers, 2, '主 1 + 副 2 - 同条 1 = 并集 2');
  assert.equal(second[0].union_deduped, 1);
  assert.equal(second[0].union_mode, 'deduped');
  assert.equal(ev(events, 'circuit_breaker')[0]?.reason, 'max_review_iterations');
});

test('双 critic 单侧故障降级：副 critic 引擎 exit 1 → review_critic_degraded 留痕，幸存主 critic 裁决生效', () => {
  const id = 'cc-dual-second-fail';
  submitCard(PORT_C, { id, hints: `docs/notes-${id}.md` });
  const r = runOrch(PORT_C, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: `restricted/${id}.js`, ORCH_MOCK_REVIEW_SECOND_FAIL: '1', ORCH_MOCK_REVIEW_SECOND_MODEL: 'mock-second' });
  assert.equal(r.status, 0, r.out);
  const events = readEventsOf(PORT_C, id);
  const degraded = ev(events, 'review_critic_degraded')[0];
  assert.equal(degraded?.critic, 'second');
  assert.equal(degraded?.reason, 'engine_exit');
  assert.equal(ev(events, 'review_verdict').find((e) => e.critic !== 'second')?.blockers, 0, '幸存主 critic 的裁决生效');
  assert.equal(cardState(PORT_C, id), 'awaiting-human', '核心路径卡回人工（不因副 critic 死而丢审查或放行合并）');
  assert.equal(ev(events, 'circuit_breaker').length, 0, '单侧失败降级：不丢审查也不熔断');
});

test('双 critic 副侧无契约：降级 reason=no_contract，主 critic 裁决照常', () => {
  const id = 'cc-dual-second-nv';
  submitCard(PORT_C, { id, hints: `docs/notes-${id}.md` });
  const r = runOrch(PORT_C, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: `restricted/${id}.js`, ORCH_MOCK_REVIEW_SECOND_NOVERDICT: '1', ORCH_MOCK_REVIEW_SECOND_MODEL: 'mock-second' });
  assert.equal(r.status, 0, r.out);
  const events = readEventsOf(PORT_C, id);
  assert.equal(ev(events, 'review_critic_degraded')[0]?.reason, 'no_contract');
  assert.equal(cardState(PORT_C, id), 'awaiting-human');
});

// ---------------------------------------------------------------------------
// 偏航 actuate（PORT_D：watchdog.mode=actuate）
// ---------------------------------------------------------------------------

test('偏航 no_commit（actuate）：连续 2 个 worker 会话零提交 → circuit_breaker xte_no_commit + blocked', () => {
  const id = 'dd-xte-actuate';
  submitCard(PORT_D, { id, hints: 'mock-worker-output.txt' });
  const r = runOrch(PORT_D, ['run', id, '--backend', 'mock'], { ORCH_MOCK_NO_COMMIT: '1', ORCH_MOCK_REVIEW_BLOCKERS: '1' });
  assert.equal(r.status, 0, 'actuate 熔断落位走 return 收敛');
  assert.equal(cardState(PORT_D, id), 'blocked');
  const events = readEventsOf(PORT_D, id);
  assert.equal(ev(events, 'circuit_breaker').length, 1);
  assert.equal(ev(events, 'circuit_breaker')[0]?.reason, 'xte_no_commit');
  assert.equal(workerSessions(events), 2, '连续两个零提交会话触发');
  assert.ok(ev(events, 'review_iteration').length >= 1, '第一轮经审查阻塞返工进入第二轮');
  assert.equal(ev(events, 'merged').length, 0);
});
