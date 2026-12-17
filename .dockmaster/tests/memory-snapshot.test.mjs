// memory-snapshot.test.mjs — T-8 阶段一：港务状态板（status-snapshot.mjs）回归锚。
// 覆盖：moveCard 钩子联动、内容去抖、revision 递增、损坏重建、写失败不阻断状态机、
// 最近落位排序与上限、failed 不上板。夹具 = 临时目录手工摆 queue/logs 树（status-snapshot
// 从调用方传入的 state 根推导兄弟目录，不依赖真实仓库根——与模块头注的夹具契约一致）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildStatusBody, refreshStatusSnapshot, STATUS_FILENAME } from '../scripts/orchestrator/status-snapshot.mjs';
import { moveCard } from '../scripts/orchestrator/queue.mjs';
import { appendEvent } from '../scripts/orchestrator/events.mjs';

const ALL_STATES = ['pending', 'running', 'reviewing', 'awaiting-human', 'merged', 'failed', 'blocked'];

/** 摆一个最小 state 根：queue 七目录 + logs/。返回 state 根路径。 */
function mkState(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 't8-snap-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const s of ALL_STATES) fs.mkdirSync(path.join(dir, 'queue', s), { recursive: true });
  fs.mkdirSync(path.join(dir, 'logs'), { recursive: true });
  return dir;
}

function mkCard(stateRoot, state, id, frontmatter = '') {
  const body = `---\nid: ${id}\ntype: bugfix\npriority: normal\n${frontmatter}---\n\n# 目标\n做点事\n`;
  fs.writeFileSync(path.join(stateRoot, 'queue', state, `${id}.md`), body);
}

function readSnapshot(stateRoot) {
  return fs.readFileSync(path.join(stateRoot, 'memory', STATUS_FILENAME), 'utf8');
}

function revisionOf(text) {
  return Number.parseInt(/revision:\s*(\d+)/.exec(text)?.[1] ?? '0', 10);
}

test('moveCard 钩子：位移后状态板自动落盘并反映新位置与事件侧信息', (t) => {
  const dir = mkState(t);
  mkCard(dir, 'running', 'fix-a', 'files_hint: [app/export.mjs]\ngate: L2\n');
  appendEvent(path.join(dir, 'logs', 'fix-a'), 'worker_spawned', { backend: 'mock', pid: 1 });

  const queueRoot = path.join(dir, 'queue');
  moveCard(queueRoot, 'fix-a', 'running', 'awaiting-human');

  const text = readSnapshot(dir);
  assert.match(text, /# 港务状态板（可重建投影）/);
  assert.match(text, /## 待批示（awaiting-human）\n- fix-a ｜ gate:L2/);
  assert.match(text, /revision: 1/);
});

test('内容去抖：无位移的第二次刷新 skipped 且 revision 不空转', (t) => {
  const dir = mkState(t);
  mkCard(dir, 'pending', 'job-1');
  const first = refreshStatusSnapshot(dir);
  assert.equal(first.written, true);
  const second = refreshStatusSnapshot(dir);
  assert.equal(second.skipped, true);
  assert.equal(second.written, false);
  assert.equal(revisionOf(readSnapshot(dir)), 1);
});

test('revision 递增：内容变化时 +1，去抖时不增', (t) => {
  const dir = mkState(t);
  mkCard(dir, 'pending', 'job-1');
  refreshStatusSnapshot(dir);
  mkCard(dir, 'pending', 'job-2');
  refreshStatusSnapshot(dir);
  assert.equal(revisionOf(readSnapshot(dir)), 2);
});

test('损坏重建：marker 缺失按重建处理，force 全量重写', (t) => {
  const dir = mkState(t);
  mkCard(dir, 'blocked', 'stuck-1');
  const file = path.join(dir, 'memory', STATUS_FILENAME);
  fs.mkdirSync(path.join(dir, 'memory'), { recursive: true });
  fs.writeFileSync(file, '人为写坏的半截内容');

  const r = refreshStatusSnapshot(dir, { force: true });
  assert.equal(r.ok, true);
  const text = readSnapshot(dir);
  assert.match(text, /# 港务状态板（可重建投影）/);
  assert.match(text, /## 受阻（blocked）\n- stuck-1 ｜ 原因:—/);
  assert.equal(revisionOf(text), 1); // 无 marker → 从 1 起算
});

test('快照写失败不阻断状态机：memory 路径被文件占位时 moveCard 照常完成', (t) => {
  const dir = mkState(t);
  mkCard(dir, 'running', 'fix-b');
  fs.writeFileSync(path.join(dir, 'memory'), '同名普通文件占位，mkdirSync 必失败');

  const queueRoot = path.join(dir, 'queue');
  moveCard(queueRoot, 'fix-b', 'running', 'reviewing'); // 不抛即通过
  assert.ok(fs.existsSync(path.join(queueRoot, 'reviewing', 'fix-b.md')));
  const r = refreshStatusSnapshot(path.join(queueRoot, '..'));
  assert.equal(r.ok, false);
  assert.ok(r.error);
});

test('最近落位：新在前、至多 8 条、带 commit 前 7 位', (t) => {
  const dir = mkState(t);
  const pad = (n) => String(n).padStart(2, '0');
  for (let i = 1; i <= 10; i++) {
    const id = `done-${pad(i)}`;
    mkCard(dir, 'merged', id);
    const logDir = path.join(dir, 'logs', id);
    fs.mkdirSync(logDir, { recursive: true });
    const ts = `2026-12-17T09:${pad(i)}:00.000+08:00`;
    fs.writeFileSync(
      path.join(logDir, 'events.jsonl'),
      `${JSON.stringify({ ts, seq: 1, type: 'merged', merge_commit: `commit${pad(i)}abc` })}\n`
    );
  }
  const text = buildStatusBody(dir);
  const rows = text.split('\n').filter((l) => l.startsWith('- ') && l.includes(' ｜ merged'));
  assert.equal(rows.length, 8);
  assert.match(rows[0], /done-10/); // 09:10 最新在前
  assert.match(rows[7], /done-03/);
  assert.ok(rows[0].endsWith('commit1')); // merge_commit 取前 7 位（"commit10abc" → "commit1"）
  assert.doesNotMatch(text, /done-01 ｜ merged/); // 第 9、10 旧的被截掉（done-02 也一样）
});

test('failed 不上板：终态卡只出现在最近落位（merged）叙事里', (t) => {
  const dir = mkState(t);
  mkCard(dir, 'failed', 'dead-1');
  const text = buildStatusBody(dir);
  assert.doesNotMatch(text, /dead-1/);
});

test('空队列：全段落为（无）占位，结构稳定', (t) => {
  const dir = mkState(t);
  const text = buildStatusBody(dir);
  for (const title of ['在途（running + reviewing）', '待批示（awaiting-human）', '受阻（blocked）', '待跑（pending）', '最近落位（≤8 条，新在前）']) {
    const seg = new RegExp(`## ${title.replace(/[()（）+]/g, '\\$&')}\\n- （无）`);
    assert.match(text, seg);
  }
});
