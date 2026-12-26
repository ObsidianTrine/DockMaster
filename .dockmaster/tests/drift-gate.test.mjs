// drift-gate.test.mjs — 漂移保险丝（不变量 c）的回归锚。钉住四条行为：
//   ① evaluateDrift 阈值边界：回溯失败率 = 20% 不降级、> 20% 降级（阈值可调不可关）；
//   ② 降级标记幂等：再次评估不覆盖首次降级时间；clearDegraded 只走人工（--clear）；
//   ③ 阈值取自 workflow.json driftThreshold；
//   ④ run 面：降级期间 L0 文档卡审查 0 阻塞也回人工（awaiting_human reason=drift_degraded），
//      不自动合入——保险丝生效时自动合并整体停摆。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { evaluateDrift, clearDegraded, readDegraded, degradedFile, DRIFT_THRESHOLD } from '../scripts/orchestrator/drift.mjs';
import { queueRoot } from '../scripts/orchestrator/queue.mjs';
import { makePort, cleanupPort, submitCard, runOrch, cardState, readEventsOf } from './helpers/port.mjs';

/** 最小 git 仓夹具：develop 分支 + .dockmaster/workflow.json——evaluateDrift 只消费这两样。 */
function miniRepo(workflow = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drift-'));
  const git = (...args) => spawnSync('git', args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init');
  git('symbolic-ref', 'HEAD', 'refs/heads/develop');
  git('config', 'user.email', 'drift@local');
  git('config', 'user.name', 'drift-test');
  fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(workflow));
  return { dir, git };
}

/** 在 develop 上给任务 <id> 落一笔合并提交；reverted=true 再补对应 revert（message 与 detectReverted 的 grep 对齐）。返回 merge sha。 */
function mergedTask({ dir, git }, id, reverted) {
  fs.writeFileSync(path.join(dir, `${id}.txt`), `${id}\n`);
  git('add', '-A');
  git('commit', '-q', '-m', `feat: ${id}`);
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).stdout.trim();
  if (reverted) {
    fs.writeFileSync(path.join(dir, `${id}.txt`), `reverted ${id}\n`);
    git('add', '-A');
    git('commit', '-q', '-m', `Revert "Merge branch 'feature/${id}'"`);
  }
  return sha;
}

/** 把自动合并账写进队列：merged/ 卡 + logs/<id>/events.jsonl 的 merged 事件（auto: true）。 */
function writeMergedCards(fx, ids, revertedMap) {
  for (const id of ids) {
    const sha = mergedTask(fx, id, revertedMap[id] === true);
    fs.mkdirSync(path.join(fx.dir, '.dockmaster', 'state', 'queue', 'merged'), { recursive: true });
    fs.writeFileSync(path.join(fx.dir, '.dockmaster', 'state', 'queue', 'merged', `${id}.md`), `---\nid: ${id}\ntype: docs\n---\n# 目标\n漂移统计桩卡。\n`);
    const logDir = path.join(fx.dir, '.dockmaster', 'state', 'logs', id);
    fs.mkdirSync(logDir, { recursive: true });
    fs.writeFileSync(path.join(logDir, 'events.jsonl'), `${JSON.stringify({ type: 'merged', merge_commit: sha, auto: true })}\n`);
  }
}

function rmFx(fx) {
  fs.rmSync(fx.dir, { recursive: true, force: true });
}

test('① evaluateDrift 阈值边界：回溯失败率 = 20% 不降级（恰在阈值不触发）、> 20% 降级并写标记', () => {
  const fx = miniRepo({ driftThreshold: 0.2 });
  try {
    assert.equal(DRIFT_THRESHOLD, 0.2, '缺省阈值常量');
    // 1/5 = 20%：恰在阈值上，不降级（> 才降——阈值是保险丝起点，不是误伤线）
    writeMergedCards(fx, ['aa', 'bb', 'cc', 'dd', 'ee'], { aa: true });
    const r1 = evaluateDrift(fx.dir, queueRoot(fx.dir));
    assert.equal(r1.autoTotal, 5);
    assert.equal(r1.autoReverted, 1);
    assert.equal(r1.rate, 0.2);
    assert.equal(r1.degraded, null);
    assert.equal(readDegraded(fx.dir), null);
    // 2/5 = 40% > 20%：降级并落 degraded.json
    mergedTask(fx, 'bb', true);
    const r2 = evaluateDrift(fx.dir, queueRoot(fx.dir));
    assert.equal(r2.rate, 0.4);
    assert.ok(r2.degraded, '超阈值必须降级');
    assert.match(r2.degraded.reason, /40% 超阈值 20%/);
    assert.deepEqual(r2.degraded.failed_tasks, ['aa', 'bb']);
    assert.equal(r2.degraded.auto_total, 5);
    assert.equal(fs.existsSync(degradedFile(fx.dir)), true);
  } finally {
    rmFx(fx);
  }
});

test('② 降级标记幂等：再次评估不覆盖首次降级时间；clearDegraded 人工清除后回 null', () => {
  const fx = miniRepo();
  try {
    writeMergedCards(fx, ['aa'], { aa: true });
    const first = evaluateDrift(fx.dir, queueRoot(fx.dir)); // 1/1 = 100% > 20%
    assert.ok(first.degraded);
    const firstAt = first.degraded.degraded_at;
    const again = evaluateDrift(fx.dir, queueRoot(fx.dir));
    assert.equal(again.degraded.degraded_at, firstAt, '已降级时不得覆盖首次降级时间（保险丝插入时刻必须可信）');
    assert.equal(again.degraded.reason, first.degraded.reason);
    assert.equal(clearDegraded(fx.dir), true, '人工 --clear 移除标记');
    assert.equal(readDegraded(fx.dir), null);
    assert.equal(fs.existsSync(degradedFile(fx.dir)), false);
    // 清除后同数据再评估会重新降级——保险丝只能人工拔，但坏数据还在它就会再插上（预期行为）
    const third = evaluateDrift(fx.dir, queueRoot(fx.dir));
    assert.ok(third.degraded);
    assert.notEqual(third.degraded.degraded_at, firstAt);
  } finally {
    rmFx(fx);
  }
});

test('③ 阈值取自 workflow.json driftThreshold（可调不可关）：0.5 时 2/5（40%）不降级', () => {
  const fx = miniRepo({ driftThreshold: 0.5 });
  try {
    writeMergedCards(fx, ['aa', 'bb', 'cc', 'dd'], { aa: true, bb: true });
    const r = evaluateDrift(fx.dir, queueRoot(fx.dir));
    assert.equal(r.rate, 0.5);
    assert.equal(r.threshold, 0.5);
    assert.equal(r.degraded, null, '恰在自定义阈值上不降级');
    mergedTask(fx, 'cc', true);
    assert.ok(evaluateDrift(fx.dir, queueRoot(fx.dir)).degraded, '超过自定义阈值照常降级——可调不可关');
  } finally {
    rmFx(fx);
  }
});

test('④ run 面：降级期间 L0 文档卡审查 0 阻塞也回人工（reason=drift_degraded），不合入、worktree 保留', () => {
  const port = makePort();
  try {
    const id = 'aa-driftgate';
    submitCard(port, { id, hints: `docs/notes-${id}.md` });
    fs.mkdirSync(path.join(port, '.dockmaster', 'state'), { recursive: true });
    fs.writeFileSync(
      path.join(port, '.dockmaster', 'state', 'degraded.json'),
      JSON.stringify({ degraded_at: new Date().toISOString(), reason: '测试注入：漂移降级生效中' }),
    );
    const r = runOrch(port, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: `docs/notes-${id}.md` });
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'awaiting-human');
    const events = readEventsOf(port, id);
    assert.ok(
      events.some((e) => e.type === 'gate_result' && e.gate === 'auto_merge_degraded' && e.result === 'skipped'),
      '自动合并因降级被跳过须留痕',
    );
    assert.equal(events.find((e) => e.type === 'awaiting_human')?.reason, 'drift_degraded');
    assert.equal(events.some((e) => e.type === 'merged'), false, '降级期不得自动合入');
    assert.equal(fs.existsSync(path.join(port, 'docs', `notes-${id}.md`)), false, '产出未落基准分支');
    assert.equal(fs.existsSync(path.join(port, '.dockmaster', 'worktrees', id)), true, 'worktree 保留供人工处置');
  } finally {
    cleanupPort(port);
  }
});
