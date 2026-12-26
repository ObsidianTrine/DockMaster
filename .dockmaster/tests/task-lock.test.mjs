// task-lock.test.mjs — 任务锁与调度器锁（收敛到 lib/mutex.mjs 之后的调用点语义回归锚）：
// 真实子进程并发接管恰一个成功、活锁不可夺、心跳停更可接管、丢锁被持有者感知、
// 调度锁不再因 pid 复用被永久占用、同任务双 run 互斥。全部落在 mkdtemp 临时仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const TASK_LOCK_URL = pathToFileURL(path.join(ROOT, 'scripts', 'orchestrator', 'task-lock.mjs')).href;
const RUN_LOCK_URL = pathToFileURL(path.join(ROOT, 'scripts', 'orchestrator', 'run-lock.mjs')).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

import { acquireTaskLock, releaseTaskLock, readTaskLock, taskLockPath } from '../scripts/orchestrator/task-lock.mjs';
import { acquireSchedulerLock, releaseSchedulerLock, acquireSchedulerLockRetry, childEnvForHeldLock } from '../scripts/orchestrator/run-lock.mjs';

function tmpRepo(t) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'tlock-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.mkdirSync(path.join(repo, '.dockmaster', 'state'), { recursive: true });
  return repo;
}

/** 起一个子进程跑一段使用任务锁 / 调度器锁的脚本（say 输出 JSON 行；默认常驻）。 */
function spawnScript(body, { resident = true, env = {} } = {}) {
  const code = `
    import fs from 'node:fs';
    const { acquireTaskLock, releaseTaskLock, taskLockLost, readTaskLock, taskLockPath } = await import(${JSON.stringify(TASK_LOCK_URL)});
    const { acquireSchedulerLock, releaseSchedulerLock } = await import(${JSON.stringify(RUN_LOCK_URL)});
    const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    ${body}
    ${resident ? "setInterval(() => {}, 1000); await new Promise(() => {});" : ""}
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env, ...env } });
  const out = { pid: child.pid, lines: [], stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    for (const l of d.split('\n')) {
      if (!l.trim()) continue;
      try { out.lines.push(JSON.parse(l)); } catch { /* 非 JSON 行不计 */ }
    }
  });
  child.stderr.on('data', (d) => { out.stderr += d; });
  out.exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  return { child, out };
}

async function waitForLine(out, pred, what, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const hit = out.lines.find(pred);
    if (hit) return hit;
    await sleep(20);
  }
  assert.fail(`等待超时：${what}\n${out.stderr}`);
}

const staleBeat = () => Date.now() - 120_000;

// ---------------------------------------------------------------- 任务锁

test('同任务双 run 互斥：另一个进程持锁时后来者拿到明确拒绝（带属主 pid），拿不到锁', async (t) => {
  const repo = tmpRepo(t);
  const holder = spawnScript(`
    const r = acquireTaskLock(${JSON.stringify(repo)}, 'task-mutex', 'run');
    say({ held: r.held, pid: process.pid });
  `);
  t.after(() => holder.child.kill());
  const h = await waitForLine(holder.out, (l) => 'held' in l, '持有者拿到任务锁');
  assert.equal(h.held, true);

  const later = spawnScript(`
    const r = acquireTaskLock(${JSON.stringify(repo)}, 'task-mutex', 'run');
    say({ held: r.held, owner: r.owner?.pid ?? null, task: r.owner?.task ?? null, cmd: r.owner?.cmd ?? null });
  `, { resident: false });
  const l = await waitForLine(later.out, (l) => 'held' in l, '后来者被拒');
  assert.equal(l.held, false, '同任务第二个 run 拿不到锁');
  assert.equal(l.owner, h.pid, '拒绝信息带属主 pid');
  assert.equal(l.cmd, 'run');
  const exit = await later.out.exited;
  assert.equal(exit.code, 0);
});

test('同进程嵌套 acquire 是重入豁免：held:true、深度配对，最外层 release 才真正放锁', (t) => {
  const repo = tmpRepo(t);
  const first = acquireTaskLock(repo, 'task-reent', 'run');
  assert.equal(first.held, true);
  const second = acquireTaskLock(repo, 'task-reent', 'retry');
  assert.equal(second.held, true, '同进程嵌套闭环不是双开');
  releaseTaskLock(repo, 'task-reent'); // 内层释放：只减计数
  assert.equal(readTaskLock(repo, 'task-reent')?.pid, process.pid, '锁文件还在（外层仍持有）');
  releaseTaskLock(repo, 'task-reent'); // 最外层释放
  assert.equal(readTaskLock(repo, 'task-reent'), null, '锁文件已删');
});

test('两个真实子进程并发抢同一张卡的任务锁：恰有一个成功，落选者看到赢家的活锁', async (t) => {
  const repo = tmpRepo(t);
  const goFlag = path.join(repo, 'go');
  const N = 4;
  const children = Array.from({ length: N }, (_, i) => spawnScript(`
    say({ ready: true });
    while (!fs.existsSync(${JSON.stringify(goFlag)})) await sleepMs(2);
    const r = acquireTaskLock(${JSON.stringify(repo)}, 'task-race', 'run');
    say({ held: r.held, pid: process.pid, owner: r.owner?.pid ?? null });
    if (r.held) await sleepMs(300);
  `, { resident: false }));
  for (const c of children) await waitForLine(c.out, (l) => l.ready === true, '子进程就位');
  fs.writeFileSync(goFlag, '');
  const lines = [];
  for (const c of children) lines.push(await waitForLine(c.out, (l) => 'held' in l, '抢锁结果'));
  const winners = lines.filter((l) => l.held);
  assert.equal(winners.length, 1, `恰有一个成功\n${JSON.stringify(lines)}`);
  for (const l of lines.filter((x) => !x.held)) assert.equal(l.owner, winners[0].pid);
  const exits = await Promise.all(children.map((c) => c.out.exited));
  for (const e of exits) assert.equal(e.code, 0, '全部干净退出（没有残留锁）');
  assert.equal(readTaskLock(repo, 'task-race'), null, '赢家释放后锁消失');
});

test('心跳停更（持有者被硬杀）后陈锁可接管；接管者清 seq 缓存的联动不炸', async (t) => {
  const repo = tmpRepo(t);
  const victim = spawnScript(`
    const r = acquireTaskLock(${JSON.stringify(repo)}, 'task-stale', 'run');
    say({ held: r.held });
  `);
  t.after(() => victim.child.kill());
  await waitForLine(victim.out, (l) => l.held === true, '受害者拿到锁');
  const closed = new Promise((resolve) => victim.child.on('close', resolve));
  victim.child.kill('SIGKILL');
  await closed;
  assert.notEqual(readTaskLock(repo, 'task-stale'), null, '硬杀后锁文件残留');
  // 快进时钟：属主已死、心跳永远停在这拍——把 beat 拨到过去等价于等满 60s 陈锁阈值
  fs.writeFileSync(taskLockPath(repo, 'task-stale'), JSON.stringify({ pid: victim.out.pid, task: 'task-stale', cmd: 'run', beat: staleBeat() }));

  const taker = spawnScript(`
    const r = acquireTaskLock(${JSON.stringify(repo)}, 'task-stale', 'resume');
    say({ held: r.held, pid: process.pid });
    if (r.held) await sleepMs(200);
    releaseTaskLock(${JSON.stringify(repo)}, 'task-stale');
  `, { resident: false });
  const taken = await waitForLine(taker.out, (l) => 'held' in l, '接管者拿到锁');
  assert.equal(taken.held, true, '心跳停更超阈值后被接管');
  const exit = await taker.out.exited;
  assert.equal(exit.code, 0, taker.out.stderr.slice(0, 400));
  assert.equal(readTaskLock(repo, 'task-stale'), null);
});

test('丢锁被持有者感知：锁被别人接管后 onLost 触发、taskLockLost 置位', async (t) => {
  const repo = tmpRepo(t);
  const p = taskLockPath(repo, 'task-lost');
  const m = spawnScript(`
    acquireTaskLock(${JSON.stringify(repo)}, 'task-lost', 'run', { onLost: (reason) => say({ lost: reason }) });
    say({ held: true });
  `);
  t.after(() => m.child.kill());
  await waitForLine(m.out, (l) => l.held === true, '持有者拿到锁');
  // 接管者（外部写法：锁文件换成别人、心跳新鲜）
  fs.writeFileSync(p, JSON.stringify({ pid: 999_999, task: 'task-lost', cmd: 'other', beat: Date.now() }));
  const evicted = await waitForLine(m.out, (l) => l.lost !== undefined, '丢锁回执', 15_000);
  assert.equal(evicted.lost, 'taken_over');
});

test('外部落的活锁（心跳新鲜、pid 是活进程）夺不走；同 pid 但心跳陈旧（pid 复用形态）可接管', (t) => {
  const repo = tmpRepo(t);
  const p = taskLockPath(repo, 'task-recycled');
  // 形态①：锁文件里的 pid 是本进程（必然存活）但心跳新鲜 —— 视为他人活锁
  fs.writeFileSync(p, JSON.stringify({ pid: process.pid, task: 'task-recycled', cmd: 'run', beat: Date.now() }));
  const refused = acquireTaskLock(repo, 'task-recycled', 'run');
  assert.equal(refused.held, false, '心跳新鲜就不夺（哪怕 pid 看着是活进程）');
  releaseTaskLock(repo, 'task-recycled'); // 未持有：空操作
  // 形态②：同一个 pid（仍存活）但心跳早已静默 —— 旧 isAlive 判活会把它当假活锁永久占用
  fs.writeFileSync(p, JSON.stringify({ pid: process.pid, task: 'task-recycled', cmd: 'run', beat: staleBeat() }));
  const taken = acquireTaskLock(repo, 'task-recycled', 'run');
  assert.equal(taken.held, true, '判陈只看心跳：pid 存活拦不住接管');
  assert.equal(readTaskLock(repo, 'task-recycled').pid, process.pid);
  releaseTaskLock(repo, 'task-recycled');
});

// ---------------------------------------------------------------- 调度器锁

test('调度器锁：他人活锁拒绝 → 释放后再取；pid 存活但心跳陈旧不被永久占用（pid 复用形态）', (t) => {
  const repo = tmpRepo(t);
  const p = path.join(repo, '.dockmaster', 'state', '.scheduler-lock.json');
  const a = acquireSchedulerLock(repo, 'drain');
  assert.equal(a.held, true);
  const b = acquireSchedulerLock(repo, 'nightly');
  assert.equal(b.held, false, '活锁拒绝');
  assert.equal(b.owner?.cmd, 'drain');
  releaseSchedulerLock(repo);
  assert.equal(fs.existsSync(p), false);
  // pid 复用形态：pid 写成必然存活的进程（本进程），但心跳早已静默
  fs.writeFileSync(p, JSON.stringify({ pid: process.pid, cmd: 'nightly', acquired_at: '2026-01-01T00:00:00.000Z', beat: staleBeat() }));
  const taken = acquireSchedulerLock(repo, 'drain');
  assert.equal(taken.held, true, '不再按 isAlive(pid) 判活——挂死 / 复用的 pid 不能永久占用');
  releaseSchedulerLock(repo);
});

test('调度器锁的子进程豁免（SCHED_LOCK_ENV）保持原语义；无 beat 字段的外部锁按陈锁处置', async (t) => {
  const repo = tmpRepo(t);
  const p = path.join(repo, '.dockmaster', 'state', '.scheduler-lock.json');
  fs.writeFileSync(p, JSON.stringify({ pid: 424242, cmd: 'legacy-writer', acquired_at: 'x' })); // 无 beat
  const r = acquireSchedulerLock(repo, 'drain');
  assert.equal(r.held, true, '无 beat 字段 = 陈锁，直接接管');
  releaseSchedulerLock(repo);
  const env = childEnvForHeldLock();
  assert.deepEqual(env, { ORCH_SCHED_LOCK_HELD: '1' });
  const exempt = spawnScript(`
    const r = acquireSchedulerLock(${JSON.stringify(repo)}, 'run-child');
    say({ held: r.held, inherited: r.inherited === true });
  `, { resident: false, env });
  const line = await waitForLine(exempt.out, (l) => 'held' in l, '豁免子进程');
  assert.equal(line.held, true);
  assert.equal(line.inherited, true);
});

test('调度器锁等锁重试（acquireSchedulerLockRetry）：持有者中途放锁后重试轮拿到', async (t) => {
  const repo = tmpRepo(t);
  const p = path.join(repo, '.dockmaster', 'state', '.scheduler-lock.json');
  fs.writeFileSync(p, JSON.stringify({ pid: 999_999, cmd: 'drain', acquired_at: 'x', beat: Date.now() }));
  const waiter = acquireSchedulerLockRetry(repo, 'autoapprove', { intervalMs: 50, maxAttempts: 30 });
  // 持有者（外部）在第 2 轮前放锁
  setTimeout(() => { try { fs.rmSync(p, { force: true }); } catch { /* 已不在 */ } }, 120);
  const r = await waiter;
  assert.equal(r.held, true, '持有者放锁后重试轮拿到');
  releaseSchedulerLock(repo);
});
