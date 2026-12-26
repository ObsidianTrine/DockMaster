// budget-gate.test.mjs — B2 全局日预算闸（T-6）：
//   1. dayUsage / windowTokensBillable 汇总口径（同 run 累计取增量、跨 run 重锚全记、
//      旧口径事件退化 tokens_in、昨日采样不计、mtime 预筛跳过昨天没动过的任务）；
//   2. token 上限超限：budgetGate 判否 + drain 不派发新卡（pending 原地）；
//   3. dailyCostUsd 配了但不可测且无 token 上限 = fail-closed 停新派发 + fleet 事件
//      budget_gate + 按日去重的标记文件；
//   4. 未配置上限：行为与现状一致（drain 正常跑完 mock 卡）、budgetGate 恒 ok；
//   5. watch 无人值守有界：缺省 96（DEFAULT_WATCH_MAX_CYCLES）；--max-cycles inf 无
//      每日上限配置被拒，配置后放行（stop 文件快速收尾验证放行路径）。
// 伪造事件账 + 真实 CLI 跑 drain/watch（临时港）；全部产物随临时港删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makePort, cleanupPort, submitCard, runOrch, cardState, readEventsOf } from './helpers/port.mjs';
import { dayUsage, windowTokensBillable, budgetGate, budgetGateSync, dailyLimitsOf, resetBudgetGateCache, localDayKey } from '../scripts/orchestrator/ledger.mjs';
import { DEFAULT_WATCH_MAX_CYCLES } from '../scripts/orchestrator.mjs';

const iso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();
const stateDir = (port) => path.join(port, '.dockmaster', 'state');

/** 在临时港 logs/<id>/events.jsonl 伪造事件（append）。 */
function fakeEvents(port, id, events) {
  const dir = path.join(stateDir(port), 'logs', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'events.jsonl'), events.map((e) => `${JSON.stringify({ ts: iso(), ...e })}\n`).join(''));
}

test('B2-1 dayUsage 汇总口径：同 run 累计取增量、跨 run 重锚全记、旧口径退化、昨日不计、mtime 预筛', () => {
  const events = [
    { ts: iso(-26 * 3600_000), type: 'budget_snapshot', tokens_in: 9000, tokens_billable: 9000 }, // 昨天：不计
    { ts: iso(-3 * 60_000), type: 'budget_snapshot', tokens_in: 1000, tokens_billable: 1000 },
    { ts: iso(-2 * 60_000), type: 'budget_snapshot', tokens_in: 2500, tokens_billable: 2500 }, // 同 run 累计：增量 1500
    { ts: iso(-1 * 60_000), type: 'budget_snapshot', tokens_in: 500, tokens_billable: 500 }, // 跌破前值 = 新 run：全记 500
    { ts: iso(-30_000), type: 'budget_snapshot', tokens_in: 400 }, // 旧口径事件（无 billable）：退化 tokens_in，新 run 重锚全记 400
    { ts: iso(-1000), type: 'worker_spawned', role: 'worker' },
  ];
  assert.equal(windowTokensBillable(events, Date.now() - 12 * 3600_000, Date.now()), 1000 + 1500 + 500 + 400);
  assert.equal(windowTokensBillable(events, Date.now() - 48 * 3600_000, Date.now() - 20 * 3600_000), 9000, '纯昨日窗口只计昨日采样');
});

test('B2-1b dayUsage 跳过今天没动过的任务目录（mtime 预筛）', () => {
  const port = makePort();
  try {
    fakeEvents(port, 'aa-fresh', [{ type: 'budget_snapshot', tokens_billable: 700 }]);
    fakeEvents(port, 'bb-stale', [{ type: 'budget_snapshot', tokens_billable: 99999 }]);
    const past = new Date(Date.now() - 30 * 3600_000);
    fs.utimesSync(path.join(stateDir(port), 'logs', 'bb-stale', 'events.jsonl'), past, past); // mtime 拨回昨天
    const u = dayUsage(port);
    assert.equal(u.day, localDayKey());
    assert.equal(u.tokensBillable, 700, '昨天没动过的任务不进日账');
    assert.deepEqual(u.tasks.map((t) => t.id), ['aa-fresh']);
  } finally {
    cleanupPort(port);
  }
});

test('B2-2 token 上限超限：budgetGate 判否，drain 不派发新卡（软闸：pending 原地）', async () => {
  const port = makePort({ workflow: { budget: { dailyTokensBillable: 100 } } });
  try {
    resetBudgetGateCache();
    fakeEvents(port, 'zz-fuel', [{ type: 'budget_snapshot', tokens_billable: 5000 }]);
    submitCard(port, { id: 'aa-budget', hints: `docs/notes-aa-budget.md` });
    const verdict = await budgetGate(port, { budget: { dailyTokensBillable: 100 } });
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason, /日 token 上限/);
    assert.equal(dailyLimitsOf({ budget: { dailyTokensBillable: 100 } }).dailyTokensBillable, 100);
    const r = runOrch(port, ['drain', '--backend', 'mock'], { __timeout: 120_000 });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /每日预算闸/);
    assert.equal(cardState(port, 'aa-budget'), 'pending', '超限后不派发新卡');
    assert.equal(of(readEventsOf(port, 'aa-budget'), 'worker_spawned').length, 0, '从未开工');
  } finally {
    cleanupPort(port);
  }
});

test('B2-3 dailyCostUsd 配了但不可测且无 token 上限 = fail-closed 停新派发 + budget_gate 事件按日去重', async () => {
  const port = makePort({ workflow: { budget: { dailyCostUsd: 1 } } });
  try {
    resetBudgetGateCache();
    submitCard(port, { id: 'aa-cost', hints: `docs/notes-aa-cost.md` });
    const r = runOrch(port, ['drain', '--backend', 'mock'], { __timeout: 120_000 });
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /每日预算闸/);
    assert.match(r.out, /不可测/, 'fail-closed 理由说明量不出');
    assert.equal(cardState(port, 'aa-cost'), 'pending');
    // fleet 事件 + 标记文件（通知去重锚）
    const fleet = path.join(stateDir(port), 'logs', 'fleet.jsonl');
    const evts = fs.existsSync(fleet) ? fs.readFileSync(fleet, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : [];
    const gates = evts.filter((e) => e.type === 'budget_gate');
    assert.equal(gates.length, 1, 'fleet 有且仅有一条 budget_gate');
    assert.equal(gates[0].day, localDayKey());
    const marker = JSON.parse(fs.readFileSync(path.join(stateDir(port), 'logs', 'budget-gate.json'), 'utf8'));
    assert.equal(marker.day, localDayKey());
    // 再跑一次 drain：仍拦截，但不再重复发 fleet 事件（按日去重）
    const r2 = runOrch(port, ['drain', '--backend', 'mock'], { __timeout: 120_000 });
    assert.equal(r2.status, 0, r2.out);
    const evts2 = fs.readFileSync(fleet, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
    assert.equal(evts2.filter((e) => e.type === 'budget_gate').length, 1, 'budget_gate 按日去重');
  } finally {
    cleanupPort(port);
  }
});

test('B2-3b budgetGateSync：无新鲜 async 判定缓存且配了成本上限 = fail-closed（宁停勿烧）', async () => {
  const port = makePort();
  try {
    resetBudgetGateCache();
    const cfg = { budget: { dailyCostUsd: 5 } };
    assert.equal(budgetGateSync(port, cfg).ok, false, '无缓存 = fail-closed');
    assert.match(budgetGateSync(port, cfg).reason, /fail-closed/);
    assert.equal(budgetGateSync(port, { budget: {} }).ok, true, '未配置上限恒放行');
  } finally {
    cleanupPort(port);
  }
});

test('B2-4 未配置上限：行为与现状一致（drain 正常跑完 mock 卡）', async () => {
  const port = makePort();
  try {
    resetBudgetGateCache();
    submitCard(port, { id: 'aa-nolimit', hints: `docs/notes-aa-nolimit.md` });
    const v = await budgetGate(port, {});
    assert.equal(v.ok, true, '无上限恒放行');
    // ORCH_MOCK_FILE 钉住改动面（无延时的 mock 缺省写 mock-worker-output.txt → 分级 L2 → awaiting-human）
    const r = runOrch(port, ['drain', '--backend', 'mock'], { ORCH_MOCK_FILE: 'docs/notes-aa-nolimit.md', __timeout: 180_000 });
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /每日预算闸/);
    assert.equal(cardState(port, 'aa-nolimit'), 'merged', '无上限时行为与现状一致');
  } finally {
    cleanupPort(port);
  }
});

test('B2-5 watch 无人值守有界：缺省 96；--max-cycles inf 无每日上限被拒、配置后放行', async () => {
  const port = makePort({ workflow: { budget: { dailyTokensBillable: 1_000_000 } } });
  try {
    resetBudgetGateCache();
    assert.equal(DEFAULT_WATCH_MAX_CYCLES, 96);
    // inf + 无上限配置 → 拒绝（非零退出 + 可操作信息）。用无 budget 键的另一港验拒绝分支：
    const port2 = makePort();
    try {
      const r = runOrch(port2, ['watch', '--max-cycles', 'inf', '--interval', '0'], { __timeout: 60_000 });
      assert.notEqual(r.status, 0, 'inf 无每日上限配置被拒');
      assert.match(r.out, /每日预算上限/);
    } finally {
      cleanupPort(port2);
    }
    // inf + 已配置每日上限 → 放行（预写 .watch-stop 让第一周期快速退出，验证的是放行而非循环）
    fs.mkdirSync(path.join(stateDir(port)), { recursive: true });
    fs.writeFileSync(path.join(stateDir(port), '.watch-stop'), '');
    const r = runOrch(port, ['watch', '--max-cycles', 'inf', '--interval', '0'], { __timeout: 60_000 });
    assert.equal(r.status, 0, r.out);
    assert.doesNotMatch(r.out, /仅在配置了每日预算上限时允许/);
  } finally {
    cleanupPort(port);
  }
});

function of(events, type) {
  return events.filter((e) => e.type === type);
}
