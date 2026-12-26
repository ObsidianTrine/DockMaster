// autoapprove-tier.test.mjs — B3 分级闸：autoapprove 超时委托合并与 cmdRun 合并闸门共用
// 同一份 autoMergeEligible 资格判定，不变量「sweep 永不合入 cmdRun 不会自动合入的卡」。
//   1. L3 卡（缺省 gate）超时 → 不合入，只升级提醒（autoapprove_escalated，去重）；
//   2. verdict=skipped（fastlane）不再建议合并——资格再干净也不委托；
//   3. gate=L0 且分类 L0、纯度干净 → 资格通过，超时委托合入（真实 finish）；
//   4. 缺 change_classification / scope_purity 记录 → fail-closed 不动作。
// 事件账手工伪造（ts 回拨 5 分钟跨过拍板窗口），sweep 跑真实 CLI——与 parallel-drain
// 的 autoapprove 用例同一夹具口径，全部产物随临时港删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { makePort, cleanupPort, submitCard, claimCard, runOrch, cardState, readEventsOf, portLines } from './helpers/port.mjs';
import { autoMergeEligible } from '../scripts/orchestrator/gates.mjs';

const types = (events) => events.map((e) => e.type);
const of = (events, type) => events.filter((e) => e.type === type);

function moveCardFile(port, id, from, to) {
  const dir = path.join(port, '.dockmaster', 'state', 'queue');
  fs.mkdirSync(path.join(dir, to), { recursive: true });
  fs.renameSync(path.join(dir, from, `${id}.md`), path.join(dir, to, `${id}.md`));
}

/** 卡落 awaiting-human 并伪造事件账（ts 回拨 5 分钟跨过 --timeout 1 的拍板窗口）。
 *  claimCard（feature-branch start）建 worktree/分支并落一笔提交——委托合入路径的 finish 有树可合。 */
function parkInGate(port, { id, gate = 'L0', withClassification = true, withPurity = true, verdict, level = 'L0' }) {
  const notes = `docs/notes-${id}.md`;
  submitCard(port, { id, hints: notes, gate });
  claimCard(port, id, notes, `${id}\n`);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(port, '.dockmaster', 'worktrees', id), encoding: 'utf8' }).trim();
  moveCardFile(port, id, 'running', 'awaiting-human');
  const qdir = path.join(port, '.dockmaster', 'state', 'logs', id);
  fs.mkdirSync(qdir, { recursive: true });
  const line = (event) => fs.appendFileSync(path.join(qdir, 'events.jsonl'), `${JSON.stringify({ ts: new Date(Date.now() - 5 * 60_000).toISOString(), ...event })}\n`);
  line({ type: 'gate_result', gate: 'npm_test', result: 'pass', head });
  if (withPurity) line({ type: 'gate_result', gate: 'scope_purity', result: 'pass' });
  if (withClassification) line({ type: 'gate_result', gate: 'change_classification', result: level });
  if (verdict) line({ type: 'review_verdict', ...verdict });
  line({ type: 'awaiting_human', reason: 'human_gate' });
  return head;
}

test('autoMergeEligible 纯函数：资格判定与 cmdRun 合并闸门同口径（缺记录/降级/越界一律 false）', () => {
  const meta = { gate: 'L0' };
  const cls = { level: 'L0' };
  const pure = { outside: [] };
  assert.equal(autoMergeEligible({ degraded: false, meta, classification: cls, purity: pure }), true);
  assert.equal(autoMergeEligible({ degraded: true, meta, classification: cls, purity: pure }), false, '降级即回人工');
  assert.equal(autoMergeEligible({ degraded: false, meta: { gate: 'L3' }, classification: cls, purity: pure }), false, 'L3 永不自动');
  assert.equal(autoMergeEligible({ degraded: false, meta: { gate: 'L0' }, classification: { level: 'L2' }, purity: pure }), false, '分级超声明上限');
  assert.equal(autoMergeEligible({ degraded: false, meta, classification: cls, purity: { outside: ['x'] } }), false, '范围越界');
  assert.equal(autoMergeEligible({ degraded: false, meta, classification: null, purity: pure }), false, '缺分类记录 fail-closed');
  assert.equal(autoMergeEligible({ degraded: false, meta, classification: cls, purity: null }), false, '缺纯度记录 fail-closed');
  assert.equal(autoMergeEligible({}), false);
});

test('B3-1：L3 卡（缺省 gate）超时 → 不合入，只升级提醒（autoapprove_escalated）且去重', async () => {
  const port = makePort({ workflow: { autoApprove: { enabled: true } } });
  try {
    const id = 'aa-tier-l3';
    parkInGate(port, {
      id,
      gate: 'L3',
      verdict: { verdict: 'approve', blockers: 0, suggestions: 0, notes: 0 },
      level: 'L0', // 分级再干净也救不了 L3：声明面就是全人工
    });
    const r = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'awaiting-human', '不合入');
    const events = readEventsOf(port, id);
    const escalated = of(events, 'autoapprove_escalated');
    assert.equal(escalated.length, 1, '有且仅有一条升级提醒事件');
    assert.equal(escalated[0].reason, 'not_eligible');
    assert.equal(escalated[0].gate, 'L3');
    assert.equal(types(events).includes('autoapprove_decision'), false, '没有委托决策');
    assert.equal(of(events, 'merged').length, 0);
    assert.equal(portLines(port, 'gate-runs.txt'), 0, '没跑 finish（门禁一次都没跑）');
    assert.match(r.out, /资格不符只升级提醒（不合入）：aa-tier-l3/);
    // 再扫一轮：去重——不再重复升级
    const r2 = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(r2.status, 0, r2.out);
    assert.equal(of(readEventsOf(port, id), 'autoapprove_escalated').length, 1, '升级提醒去重');
  } finally {
    cleanupPort(port);
  }
});

test('B3-2：verdict=skipped（fastlane）不再建议合并——资格再干净也不委托', async () => {
  const port = makePort({ workflow: { autoApprove: { enabled: true } } });
  try {
    const id = 'aa-tier-skip';
    parkInGate(port, {
      id,
      gate: 'L0',
      verdict: { verdict: 'skipped', reason: 'fastlane' },
      level: 'L0',
    });
    const r = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'awaiting-human', '不合入');
    const events = readEventsOf(port, id);
    assert.equal(types(events).includes('autoapprove_decision'), false);
    assert.equal(types(events).includes('autoapprove_escalated'), false, 'skipped 是 fail-closed 不动作，不是升级提醒');
    const skipped = of(events, 'autoapprove_skipped');
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].reason, 'no_verdict');
  } finally {
    cleanupPort(port);
  }
});

test('B3-3：gate=L0 且分类 L0、纯度干净 → 超时委托合入（真实 finish）', async () => {
  const port = makePort({ workflow: { autoApprove: { enabled: true } } });
  try {
    const id = 'aa-tier-l0';
    parkInGate(port, {
      id,
      gate: 'L0',
      verdict: { verdict: 'approve', blockers: 0, suggestions: 0, notes: 0 },
      level: 'L0',
    });
    const r = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'merged', '资格通过：委托合入');
    const events = readEventsOf(port, id);
    assert.equal(of(events, 'autoapprove_decision')[0]?.decision, 'merge');
    assert.equal(of(events, 'merged')[0]?.auto, true);
    assert.equal(types(events).includes('autoapprove_escalated'), false);
  } finally {
    cleanupPort(port);
  }
});

test('B3-4：缺 change_classification / scope_purity 记录 → fail-closed 不动作', async () => {
  const port = makePort({ workflow: { autoApprove: { enabled: true } } });
  try {
    const id = 'aa-tier-norecord';
    parkInGate(port, {
      id,
      gate: 'L0',
      withClassification: false,
      withPurity: false,
      verdict: { verdict: 'approve', blockers: 0, suggestions: 0, notes: 0 },
    });
    const r = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'awaiting-human', '不合入');
    const events = readEventsOf(port, id);
    assert.equal(types(events).includes('autoapprove_decision'), false);
    assert.equal(types(events).includes('autoapprove_escalated'), false, '缺记录是不动作，不是升级');
    const skipped = of(events, 'autoapprove_skipped');
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].reason, 'no_eligibility');
  } finally {
    cleanupPort(port);
  }
});

test('B3-5：分级超声明上限（gate=L1、分类 L2）→ 升级提醒不合入；纯度越界同理', async () => {
  const port = makePort({ workflow: { autoApprove: { enabled: true } } });
  try {
    const id = 'aa-tier-l1l2';
    parkInGate(port, {
      id,
      gate: 'L1',
      verdict: { verdict: 'approve', blockers: 0, suggestions: 0, notes: 0 },
      level: 'L2',
    });
    const r = runOrch(port, ['autoapprove', '--timeout', '1']);
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'awaiting-human');
    const events = readEventsOf(port, id);
    assert.equal(of(events, 'autoapprove_escalated')[0]?.level, 'L2');
    assert.equal(types(events).includes('autoapprove_decision'), false);
  } finally {
    cleanupPort(port);
  }
});
