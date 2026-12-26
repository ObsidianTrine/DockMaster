// events.test.mjs — 事件账（events.jsonl）完整性回归锚：断尾修复、持久化分级、seq 跨进程单调、
// 故障注入钩子。全部落在 mkdtemp 临时目录，不碰真实 .dockmaster/state/。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { appendEvent, invalidateSeqCache, lastSeq, readEvents, EVENT_FSYNC_SKIP } from '../scripts/orchestrator/events.mjs';

const EVENTS_MJS = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'orchestrator', 'events.mjs')).href;

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const ledgerOf = (dir) => path.join(dir, 'events.jsonl');
const line = (seq, type, extra = {}) => `${JSON.stringify({ ts: '2026-12-26T10:00:00.000+08:00', seq, type, ...extra })}\n`;
const types = (dir) => readEvents(dir).map((e) => e.type);
const seqs = (dir) => readEvents(dir).map((e) => e.seq);

/** 把文件的修改时间拨到过去：模拟「半行是崩溃残留，不是别的进程正写到一半」。 */
function ageFile(f, ms = 10_000) {
  const past = new Date(Date.now() - ms);
  fs.utimesSync(f, past, past);
}

/** 起一个子进程在本模块里跑一段脚本（events.mjs 按 import.meta.url 定位，cwd 无关）。 */
function runChild(code, env = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8', env: { ...process.env, ...env } });
}

// ---------------------------------------------------------------- 断尾修复（读侧）

test('readEvents：末行是完整 JSON、只缺换行——补一个换行保留它', (t) => {
  const dir = tmpDir(t);
  const f = ledgerOf(dir);
  fs.writeFileSync(f, line(1, 'task_accepted') + line(2, 'worktree_ready').trimEnd());
  ageFile(f);
  const evts = readEvents(dir);
  assert.deepEqual(evts.map((e) => e.type), ['task_accepted', 'worktree_ready'], '完整的末行被保留');
  assert.equal(fs.readFileSync(f, 'utf8').endsWith('\n'), true, '文件以换行收尾');
  assert.equal(lastSeq(dir), 2);
});

test('readEvents：末行是半行——截断到最后一个换行；整个文件只有半行则清空', (t) => {
  const dir = tmpDir(t);
  const f = ledgerOf(dir);
  fs.writeFileSync(f, line(1, 'worker_spawned', { pid: 4242 }) + line(2, 'worker_turn').slice(0, 20));
  ageFile(f);
  assert.deepEqual(types(dir), ['worker_spawned'], '半行被修掉，之前的行完好');
  assert.equal(fs.readFileSync(f, 'utf8'), line(1, 'worker_spawned', { pid: 4242 }), '盘上只剩完整行');

  fs.writeFileSync(f, line(1, 'worker_spawned').slice(0, 25));
  ageFile(f);
  assert.deepEqual(readEvents(dir), [], '只有半行的文件清空');
  assert.equal(fs.statSync(f).size, 0);
});

test('readEvents：刚写不久的半行不动盘（可能是别的进程正写到一半），视图里忽略', (t) => {
  const dir = tmpDir(t);
  const f = ledgerOf(dir);
  const text = line(1, 'task_accepted') + line(2, 'worker_spawned').slice(0, 18);
  fs.writeFileSync(f, text);
  assert.deepEqual(types(dir), ['task_accepted']);
  assert.equal(fs.readFileSync(f, 'utf8'), text, '年轻的半行原样留在盘上');
});

test('readEvents：修复失败不抛（只读文件）——返回修复后的视图、盘上原样', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) { t.skip(true, 'chmod 挡不住 root / Windows'); return; }
  const dir = tmpDir(t);
  const f = ledgerOf(dir);
  const text = line(1, 'task_accepted') + line(2, 'worker_spawned').slice(0, 18);
  fs.writeFileSync(f, text);
  fs.chmodSync(f, 0o444);
  ageFile(f);
  try {
    assert.deepEqual(types(dir), ['task_accepted'], '只读场景照常拿到修复后的视图');
    assert.equal(fs.readFileSync(f, 'utf8'), text, '盘上没被改动');
  } finally {
    fs.chmodSync(f, 0o644); // 临时目录的清理钩子先于本用例注册，这里必须自行恢复可删
  }
});

// ---------------------------------------------------------------- 断尾修复（写侧）

test('修复后第一条追加可解析：半行被截掉、新事件独占一行、seq 接全账最大值', (t) => {
  const dir = tmpDir(t);
  const f = ledgerOf(dir);
  fs.writeFileSync(f, line(1, 'task_accepted') + line(2, 'worker_spawned', { pid: 4242 }) + line(3, 'worker_turn').slice(0, 30));
  ageFile(f);
  const e = appendEvent(dir, 'worker_turn', { turn: 3 });
  assert.equal(e.seq, 3, '半行里的 seq 不可解析、不算数：接在最后一条完整事件之后');
  assert.deepEqual(types(dir), ['task_accepted', 'worker_spawned', 'worker_turn']);
  assert.equal(readEvents(dir).at(-1).turn, 3, '新事件没有被粘在半行上');
  assert.equal(fs.readFileSync(f, 'utf8').endsWith('\n'), true);
  // 追加走的是缓存快路径之后依然健康
  appendEvent(dir, 'worker_turn', { turn: 4 });
  assert.deepEqual(seqs(dir), [1, 2, 3, 4]);
});

test('末行是完整 JSON 只缺换行时追加：旧末行保留、新事件另起一行', (t) => {
  const dir = tmpDir(t);
  const f = ledgerOf(dir);
  fs.writeFileSync(f, line(1, 'task_accepted') + line(2, 'worker_spawned', { pid: 7 }).trimEnd());
  ageFile(f);
  const e = appendEvent(dir, 'worker_turn');
  assert.equal(e.seq, 3);
  assert.deepEqual(types(dir), ['task_accepted', 'worker_spawned', 'worker_turn']);
  assert.equal(readEvents(dir)[1].pid, 7);
});

test('年轻的半行没修掉时追加：先补换行封口，新事件照常可解析', (t) => {
  const dir = tmpDir(t);
  const f = ledgerOf(dir);
  fs.writeFileSync(f, line(1, 'task_accepted') + line(2, 'worker_spawned').slice(0, 18));
  const e = appendEvent(dir, 'worker_turn');
  assert.equal(e.seq, 2, 'seq 只按可解析的事件算');
  assert.deepEqual(types(dir), ['task_accepted', 'worker_turn']);
  const lines = fs.readFileSync(f, 'utf8').split('\n').filter((l) => l.trim());
  assert.equal(lines.length, 3, '半行被封口成独立的一行（读侧跳过），不再吞掉后一条');
});

// ---------------------------------------------------------------- seq 跨进程单调

test('两个写者交替追加（invalidateSeqCache 模拟跨进程）：seq 严格单调、不重复', (t) => {
  const dir = tmpDir(t);
  const writerA = [];
  const writerB = [];
  for (let i = 0; i < 20; i++) {
    writerA.push(appendEvent(dir, 'worker_turn', { writer: 'a' }));
    invalidateSeqCache(dir); // 另一个进程：没有本进程的缓存，只能从盘上对齐
    writerB.push(appendEvent(dir, 'worker_turn', { writer: 'b' }));
    invalidateSeqCache(dir);
  }
  assert.deepEqual(seqs(dir), Array.from({ length: 40 }, (_, i) => i + 1), '全账 seq = 1..40');
  assert.deepEqual(writerA.map((e) => e.seq), Array.from({ length: 20 }, (_, i) => i * 2 + 1));
  assert.deepEqual(writerB.map((e) => e.seq), Array.from({ length: 20 }, (_, i) => i * 2 + 2));
});

test('别的进程写过（盘上大小变了）：不清缓存也自动从盘上重新对齐', (t) => {
  const dir = tmpDir(t);
  appendEvent(dir, 'task_accepted'); // seq 1；此后本进程缓存 { seq: 1, size }
  fs.appendFileSync(ledgerOf(dir), line(9, 'budget_snapshot') + line(10, 'circuit_breaker', { reason: 'x' })); // 另一个进程直写
  const e = appendEvent(dir, 'blocked', { reason: 'budget:x' });
  assert.equal(e.seq, 11, '接上盘上最大 seq，而不是缓存里的 2');
  assert.deepEqual(seqs(dir), [1, 9, 10, 11]);
});

test('历史账里 seq 回跳 / 重复：从全账最大值续，不撞号', (t) => {
  const dir = tmpDir(t);
  fs.writeFileSync(ledgerOf(dir), line(5, 'task_accepted') + line(3, 'worker_turn') + line(5, 'worker_turn'));
  assert.equal(lastSeq(dir), 5, 'lastSeq 取全账最大值');
  assert.equal(appendEvent(dir, 'worker_turn').seq, 6);
});

test('真实双进程同时追加：每一行都可解析，事件一条不丢（行不粘连）', (t) => {
  const dir = tmpDir(t);
  const code = `
    const { appendEvent } = await import(${JSON.stringify(EVENTS_MJS)});
    const dir = ${JSON.stringify(dir)};
    for (let i = 0; i < 40; i++) appendEvent(dir, 'worker_turn', { i });
  `;
  const results = ['a', 'b'].map((w) => runChild(code, { WRITER: w }));
  for (const r of results) assert.equal(r.status, 0, r.stderr);
  const evts = readEvents(dir);
  assert.equal(evts.length, 80, '两个进程各 40 条全部落账');
  assert.equal(evts.filter((e) => e.type === 'worker_turn').length, 80);
});

// ---------------------------------------------------------------- 持久化与句柄

test('fsync 分级：高频流水 worker_turn 不 fsync，其余类型（计数器类 / 状态迁移类）逐条 fsync', (t) => {
  const dir = tmpDir(t);
  const real = fs.fsyncSync;
  const synced = [];
  fs.fsyncSync = (fd) => { synced.push(fd); return real.call(fs, fd); };
  t.after(() => { fs.fsyncSync = real; });
  assert.deepEqual([...EVENT_FSYNC_SKIP], ['worker_turn']);

  appendEvent(dir, 'worker_turn', { turn: 1 });
  assert.equal(synced.length, 0, 'worker_turn 免 fsync');

  const durable = [
    'debug_iteration', 'review_iteration', 'merge_rework', 'worker_spawned', 'circuit_breaker', 'blocked', 'failed',
    'awaiting_human', 'human_gate', 'auto_merge', 'auto_merge_decision', 'merged', 'merge_ready', 'review_verdict',
    'gate_result', 'budget_snapshot', 'task_accepted', 'some_future_type',
  ];
  for (const type of durable) appendEvent(dir, type);
  assert.equal(synced.length, durable.length, '计数器类 / 状态迁移类 / 未登记的新类型每条 fsync 一次');
  assert.equal(readEvents(dir).length, durable.length + 1);
});

test('不缓存 fd：连续追加后进程打开的 fd 数不增长', { skip: process.platform === 'win32' ? 'Windows 无 /dev/fd' : false }, (t) => {
  const openFdCount = () => {
    const a = fs.readdirSync('/dev/fd').length;
    const b = fs.readdirSync('/dev/fd').length;
    return Math.max(a, b);
  };
  const dir = tmpDir(t);
  for (let i = 0; i < 25; i++) appendEvent(dir, 'worker_turn'); // 预热
  const before = openFdCount();
  for (let i = 0; i < 200; i++) appendEvent(dir, 'worker_turn', { i });
  const after = openFdCount();
  assert.equal(after, before, `追加 200 条后打开的 fd 数应不变（before=${before} after=${after}）`);
});

// ---------------------------------------------------------------- 故障注入钩子

test('ORCH_MOCK_FAULT_AFTER_EVENT：写完第 n 条该类型事件后以指定退出码退出', (t) => {
  const dir = tmpDir(t);
  const code = `
    const { appendEvent } = await import(${JSON.stringify(EVENTS_MJS)});
    const dir = ${JSON.stringify(dir)};
    appendEvent(dir, 'worker_spawned', { pid: 1 });
    appendEvent(dir, 'worker_turn');
    appendEvent(dir, 'worker_spawned', { pid: 2 });
    appendEvent(dir, 'worker_spawned', { pid: 3 }); // 不该执行到
  `;
  const r = runChild(code, { ORCH_MOCK_FAULT_AFTER_EVENT: 'worker_spawned#2#7' });
  assert.equal(r.status, 7, `退出码应为钩子指定的 7\n${r.stderr}`);
  assert.deepEqual(readEvents(dir).map((e) => [e.type, e.pid ?? null]), [
    ['worker_spawned', 1],
    ['worker_turn', null],
    ['worker_spawned', 2],
  ], '死在写完第 2 条 worker_spawned 之后，且它已落账');
});

test('ORCH_MOCK_FAULT_AFTER_EVENT：不设或写坏时零影响（全部事件写完、退出码 0）', (t) => {
  const dir = tmpDir(t);
  const code = `
    const { appendEvent } = await import(${JSON.stringify(EVENTS_MJS)});
    const dir = ${JSON.stringify(dir)};
    appendEvent(dir, 'worker_spawned', { pid: 1 });
    appendEvent(dir, 'worker_spawned', { pid: 2 });
  `;
  for (const env of [{}, { ORCH_MOCK_FAULT_AFTER_EVENT: '' }, { ORCH_MOCK_FAULT_AFTER_EVENT: 'worker_spawned#0#7' }, { ORCH_MOCK_FAULT_AFTER_EVENT: 'worker_spawned#2#x' }, { ORCH_MOCK_FAULT_AFTER_EVENT: 'other#1#7' }]) {
    const r = runChild(code, env);
    assert.equal(r.status, 0, `env=${JSON.stringify(env)}\n${r.stderr}`);
  }
  assert.equal(readEvents(dir).length, 10, '5 次运行 × 2 条全部落账');
});
