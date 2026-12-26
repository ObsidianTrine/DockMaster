// mutex.test.mjs — 互斥锁原语（lib/mutex.mjs）回归锚：陈锁接管原子、心跳判陈、丢锁可感知、
// 两种心跳驱动。接管用真实子进程并发验证（不是摆终态）。全部落在 mkdtemp 临时目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createMutex, mutexLooksLive, readMutex, MUTEX_BEAT_FAILURES_MAX } from '../scripts/lib/mutex.mjs';

const MUTEX_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'lib', 'mutex.mjs')).href;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mutex-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** 起一个子进程跑一段使用原语的脚本（fs / createMutex / readMutex / sleepMs 已就位，可顶层 await）。 */
function spawnScript(body) {
  const code = `
    import fs from 'node:fs';
    import { createMutex, readMutex } from ${JSON.stringify(MUTEX_URL)};
    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const say = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
    ${body}
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env } });
  const out = { stdout: '', stderr: '', lines: [] };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    out.stdout += d;
    for (const l of d.split('\n')) {
      if (!l.trim()) continue;
      try { out.lines.push(JSON.parse(l)); } catch { /* 非 JSON 行（告警等）不计 */ }
    }
  });
  child.stderr.on('data', (d) => { out.stderr += d; });
  const done = new Promise((resolve) => child.on('close', (status) => resolve({ status, ...out })));
  return { child, out, done };
}

/** 等子进程吐出第一条满足条件的输出行（上限 10s）。 */
async function waitForLine(out, pred, what) {
  for (let i = 0; i < 200; i++) {
    const hit = out.lines.find(pred);
    if (hit) return hit;
    await sleep(50);
  }
  assert.fail(`等待超时：${what}\n${out.stderr}`);
}

const staleLock = (extra = {}) => JSON.stringify({ pid: 999_999, task: 'dead', beat: Date.now() - 120_000, ...extra });

// ---------------------------------------------------------------- 接管原子

test('两个真实子进程并发接管同一陈锁：恰有一个成功，落选者删不掉赢家的锁，不留认领残片', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'stale.lock');
  const goFlag = path.join(dir, 'go');
  const releaseFlag = path.join(dir, 'release');
  fs.writeFileSync(file, staleLock());
  const N = 4;
  const children = Array.from({ length: N }, (_, i) => spawnScript(`
    const m = createMutex(${JSON.stringify(file)}, { staleMs: 1000 });
    say({ ready: true });
    while (!fs.existsSync(${JSON.stringify(goFlag)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);
    const r = m.acquire({ info: { task: 'child-${i}' } });
    say({ held: r.held, tookOver: r.tookOver === true, pid: process.pid, owner: r.owner?.pid ?? null });
    if (r.held) {
      // 赢家等到放行才释放：落选者的那次尝试必须撞上赢家的活锁，而不是撞上「赢家已释放」的空位
      while (!fs.existsSync(${JSON.stringify(releaseFlag)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
      m.release();
    }
  `));
  t.after(() => { for (const c of children) c.child.kill(); });
  for (const c of children) await waitForLine(c.out, (l) => l.ready === true, '子进程就位');
  fs.writeFileSync(goFlag, ''); // 四个子进程都卡在起跑线上，同时放行
  const lines = [];
  for (const c of children) lines.push(await waitForLine(c.out, (l) => 'held' in l, '子进程报告抢锁结果'));
  const winners = lines.filter((l) => l.held);
  assert.equal(winners.length, 1, `恰有一个接管者成功\n${JSON.stringify(lines)}`);
  for (const l of lines.filter((x) => !x.held)) {
    assert.equal(l.owner, winners[0].pid, '落选者读到的是赢家的活锁，而不是把它删掉');
  }
  assert.equal(readMutex(file)?.pid, winners[0].pid, '赢家自持锁期间锁文件始终是它的');
  fs.writeFileSync(releaseFlag, '');
  const exits = await Promise.all(children.map((c) => c.done));
  for (const r of exits) assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.existsSync(file), false, '赢家释放后锁文件消失');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.includes('.claim.')), [], '不留认领残片');
});

test('陈锁接管是原子的：onTakeover 收到旧属主信息、tookOver 标记、新锁属主是自己', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'take.lock');
  fs.writeFileSync(file, staleLock({ cmd: 'run' }));
  const seen = [];
  const m = createMutex(file, { staleMs: 1000, onTakeover: (prev) => seen.push(prev) });
  const r = m.acquire({ info: { task: 'new-owner' } });
  assert.equal(r.held, true);
  assert.equal(r.tookOver, true);
  assert.deepEqual(seen.map((p) => [p.pid, p.cmd]), [[999_999, 'run']]);
  assert.equal(readMutex(file).pid, process.pid);
  assert.equal(readMutex(file).task, 'new-owner');
  assert.equal(m.owned(), true);
  m.release();
  assert.equal(fs.existsSync(file), false);
});

test('认领残片被下一次抢锁顺手清扫；新鲜的残片（可能是正在认领的同伴）不动', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'sweep.lock');
  const old = `${file}.claim.111.old`;
  const fresh = `${file}.claim.222.fresh`;
  fs.writeFileSync(old, '{}');
  fs.writeFileSync(fresh, '{}');
  const past = new Date(Date.now() - 300_000);
  fs.utimesSync(old, past, past);
  const m = createMutex(file, { staleMs: 1000 });
  assert.equal(m.acquire().held, true);
  assert.equal(fs.existsSync(old), false, '陈旧残片被清掉');
  assert.equal(fs.existsSync(fresh), true, '新鲜残片不动');
  m.release();
});

// ---------------------------------------------------------------- 判陈只看心跳

test('活锁不可夺：心跳新鲜时后来者拿不到并带回属主；释放后可再取', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'live.lock');
  const holder = spawnScript(`
    const m = createMutex(${JSON.stringify(file)}, { beatMs: 50, staleMs: 2000 });
    say({ held: m.acquire({ info: { task: 'holder' } }).held });
    await sleepMs(700);
    m.release();
  `);
  t.after(() => holder.child.kill());
  await waitForLine(holder.out, (l) => l.held === true, '持有者拿到锁');
  const challenger = createMutex(file, { staleMs: 2000 });
  const polls = [];
  const refused = challenger.acquire({ info: { task: 'challenger' }, waitMs: 200, poll: 50, onPoll: (p) => polls.push(p.owner?.task) });
  assert.equal(refused.held, false);
  assert.equal(refused.owner.task, 'holder');
  assert.ok(refused.waitMs >= 180 && polls.length >= 2, `有界等待期间按轮询回调属主：waitMs=${refused.waitMs} polls=${polls.length}`);
  assert.equal(challenger.owned(), false);
  const later = await challenger.acquireAsync({ info: { task: 'challenger' }, waitMs: 5000, poll: 50 });
  assert.equal(later.held, true, '持有者释放后等锁者拿到');
  const holderExit = await holder.done;
  assert.equal(holderExit.status, 0, holderExit.stderr);
  challenger.release();
});

test('持有者被 SIGKILL（心跳停更）后，等锁者按陈锁阈值接管', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'killed.lock');
  // 阈值取 1.5s：机器高负载时「子进程拿到锁 → 父进程读到」本身可能就要几百毫秒，阈值太紧会误判陈锁
  const victim = spawnScript(`
    const m = createMutex(${JSON.stringify(file)}, { beatMs: 50, staleMs: 1500 });
    m.acquire({ info: { task: 'victim' } });
    say({ held: true });
    setInterval(() => {}, 1000); // 像真实驱动进程一样常驻（心跳线程不钉事件循环，没有别的活儿进程会自然退出并释放锁）
    await new Promise(() => {});
  `);
  t.after(() => victim.child.kill());
  await waitForLine(victim.out, (l) => l.held === true, '受害者拿到锁');
  const waiter = createMutex(file, { staleMs: 1500 });
  const early = waiter.acquire();
  assert.equal(early.held, false, '心跳还新鲜：夺不走');
  assert.equal(early.owner?.task, 'victim');
  const closed = new Promise((resolve) => victim.child.on('close', (code, signal) => resolve({ code, signal })));
  assert.equal(victim.child.kill('SIGKILL'), true, '硬杀持有者');
  const killed = await closed;
  assert.ok(killed.signal === 'SIGKILL' || killed.code !== 0, '受害者是被硬杀的（没有走退出兜底释放）');
  assert.equal(fs.existsSync(file), true, '硬杀后锁文件残留（陈锁）');
  const took = await waiter.acquireAsync({ info: { task: 'waiter' }, waitMs: 12_000, poll: 100 });
  assert.equal(took.held, true, '心跳停更超过阈值后被接管');
  assert.equal(took.tookOver, true);
  assert.equal(readMutex(file).task, 'waiter');
  waiter.release();
});

test('判陈口径：只看 beat；pid 存活不构成活锁，无 beat 字段的锁按陈锁处置', () => {
  assert.equal(mutexLooksLive({ pid: 1, beat: Date.now() }), true);
  assert.equal(mutexLooksLive({ pid: 1, beat: Date.now() - 59_000 }), true);
  assert.equal(mutexLooksLive({ pid: 1, beat: Date.now() - 60_000 }), false, '静默达到阈值即陈');
  assert.equal(mutexLooksLive({ pid: 1, beat: Date.now() - 5_000 }, 1000), false, '阈值可调');
  assert.equal(mutexLooksLive({ pid: 1, cmd: 'drain' }), false, '无 beat = 陈锁（pid 看着活着也不算）');
  assert.equal(mutexLooksLive(null), false);
  assert.equal(mutexLooksLive({ beat: Date.now() }), false, '无 pid = 坏锁');
});

// ---------------------------------------------------------------- 丢锁可感知

test('丢锁被持有者感知：围栏立即失效、onLost 触发、置 lost 停心跳（thread 驱动）', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'lost.lock');
  const fired = [];
  const m = createMutex(file, { beatMs: 50, staleMs: 400 });
  assert.equal(m.acquire({ info: { task: 'mine' } }).held, true);
  m.onLost((reason) => fired.push(reason));
  // 模拟接管者（门禁桩同款写法：锁文件被换成别人、心跳新鲜）
  fs.writeFileSync(file, JSON.stringify({ pid: 999_999, task: 'other', beat: Date.now() }));
  assert.equal(m.owned(), false, '围栏以盘上锁文件为准，不必等心跳回执');
  for (let i = 0; i < 100 && fired.length === 0; i++) await sleep(20);
  assert.deepEqual(fired, ['taken_over'], '心跳发现 pid 不是自己 → 触发 onLost');
  assert.equal(m.isLost(), true);
  assert.equal(m.lostReason(), 'taken_over');
  assert.equal(m.isHeld(), false);
  assert.equal(m.beat(), false, '丢锁后不再续租');
  m.release();
  assert.equal(readMutex(file).pid, 999_999, '丢锁者的 release 不动接管者的锁');
});

test('心跳写失败不静默：连续写不进去按丢锁处理（beat_failed）', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'stuck.lock');
  const fired = [];
  const m = createMutex(file, { driver: 'timer', beatMs: 10, staleMs: 10_000 });
  assert.equal(m.acquire().held, true);
  m.onLost((reason) => fired.push(reason));
  fs.rmSync(file);
  fs.mkdirSync(file); // 锁路径被占成目录：每次心跳都打不开
  for (let i = 0; i < 200 && fired.length === 0; i++) await sleep(10);
  assert.deepEqual(fired, ['beat_failed']);
  assert.equal(m.isLost(), true);
  fs.rmdirSync(file);
});

test('已判陈的旧属主迟到的一拍盖不掉接管者的新锁（跨进程：旧属主是别的 pid）', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'late.lock');
  const beatFlag = path.join(dir, 'beat-now');
  const old = spawnScript(`
    const m = createMutex(${JSON.stringify(file)}, { driver: 'timer', beatMs: 60_000, staleMs: 1000 });
    m.acquire({ info: { task: 'old' } });
    say({ held: true });
    while (!fs.existsSync(${JSON.stringify(beatFlag)})) sleepMs(5);
    say({ lateBeat: m.beat(), owned: m.owned(), filePid: readMutex(${JSON.stringify(file)})?.pid ?? null, lost: m.isLost() });
  `);
  await waitForLine(old.out, (l) => l.held === true, '旧属主拿到锁');
  // 旧属主静默超过阈值（主线程冻住时的真实形态）：锁文件还是它的 pid，但 beat 早就停了
  const silent = readMutex(file);
  fs.writeFileSync(file, JSON.stringify({ ...silent, beat: Date.now() - 5000 }));
  const taker = createMutex(file, { staleMs: 1000 });
  assert.equal(taker.acquire({ info: { task: 'taker' } }).tookOver, true);
  fs.writeFileSync(beatFlag, '');
  const r = await old.done;
  assert.equal(r.status, 0, r.stderr);
  const report = r.lines.find((l) => 'lateBeat' in l);
  assert.equal(readMutex(file).pid, process.pid, '接管者的锁仍在原位');
  assert.equal(readMutex(file).task, 'taker');
  assert.equal(report.filePid, process.pid, '旧属主迟到的一拍没有把接管者的锁盖掉');
  assert.equal(report.lateBeat, false);
  assert.equal(report.owned, false, '旧属主感知到丢锁');
  assert.equal(report.lost, true);
  taker.release();
});

// ---------------------------------------------------------------- 两种心跳驱动

test('thread 驱动：主线程被同步阻塞期间心跳照常续租；timer 驱动则会停更（故仅作降级）', async (t) => {
  const dir = tmpDir(t);
  const blockMs = 600;
  const threaded = createMutex(path.join(dir, 'thread.lock'), { driver: 'thread', beatMs: 100, staleMs: 400 });
  assert.equal(threaded.acquire().held, true);
  await sleep(150); // 等线程起来并续过一拍
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
  assert.ok(Date.now() - readMutex(threaded.file).beat < 400, `阻塞 ${blockMs}ms 后 beat 仍未过陈锁阈值（工作线程在续租）`);
  assert.equal(threaded.owned(), true);
  threaded.release();

  const timed = createMutex(path.join(dir, 'timer.lock'), { driver: 'timer', beatMs: 100, staleMs: 400 });
  assert.equal(timed.acquire().held, true);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
  assert.ok(Date.now() - readMutex(timed.file).beat >= blockMs - 50, '定时器心跳随主线程一起冻结');
  timed.release();
});

test('两种驱动都持续续租，且读方全程读到的都是完整记录', async (t) => {
  for (const driver of ['thread', 'timer']) {
    const dir = tmpDir(t);
    const file = path.join(dir, `${driver}.lock`);
    const m = createMutex(file, { driver, beatMs: 40, staleMs: 10_000 });
    assert.equal(m.acquire({ info: { task: driver } }).held, true);
    const first = readMutex(file).beat;
    for (let i = 0; i < 40; i++) {
      const info = readMutex(file);
      assert.equal(info?.task, driver, `${driver}：第 ${i} 次读到完整记录`);
      await sleep(10);
    }
    assert.ok(readMutex(file).beat - first >= 200, `${driver}：beat 持续前进`);
    m.release();
  }
});

test('心跳覆写不改变文件宽度、保留调用方字段', async (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'width.lock');
  const m = createMutex(file, { driver: 'timer', beatMs: 20 });
  m.acquire({ info: { task: 't1', cmd: 'run', acquired_at: '2026-12-26T00:00:00.000Z' } });
  const size0 = fs.statSync(file).size;
  await sleep(120);
  const info = readMutex(file);
  assert.equal(fs.statSync(file).size, size0);
  assert.deepEqual([info.pid, info.task, info.cmd, info.acquired_at], [process.pid, 't1', 'run', '2026-12-26T00:00:00.000Z']);
  assert.ok(info.beat > Date.now() - 1000);
  m.release();
});

// ---------------------------------------------------------------- 释放与异常路径

test('release：只删自己持有的锁，幂等；本进程第二个句柄同样拿不到活锁', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'double.lock');
  const a = createMutex(file, { driver: 'timer' });
  const b = createMutex(file, { driver: 'timer' });
  assert.equal(a.acquire({ info: { task: 'a' } }).held, true);
  const second = b.acquire();
  assert.equal(second.held, false, '同一进程的另一个句柄也算「别人」——不读盘上的 pid 判重入');
  assert.equal(second.owner?.pid, process.pid);
  a.release();
  a.release(); // 幂等
  assert.equal(fs.existsSync(file), false);
  assert.equal(b.acquire().held, true);
  b.release();
});

test('认领尝试耗尽仍拿不到陈锁 → 返回 unremovable，不死循环、不动原锁文件', (t) => {
  const dir = tmpDir(t);
  const file = path.join(dir, 'frozen.lock');
  const text = staleLock();
  fs.writeFileSync(file, text);
  const m = createMutex(file, { staleMs: 1000, maxTakeovers: 0 });
  const r = m.acquire();
  assert.equal(r.held, false);
  assert.equal(r.unremovable, true);
  assert.equal(r.owner?.pid, 999_999);
  assert.equal(fs.readFileSync(file, 'utf8'), text, '原锁文件没被动过');
  assert.deepEqual(fs.readdirSync(dir), ['frozen.lock'], '没留残片');
});

test('MUTEX_BEAT_FAILURES_MAX：连续失败阈值是有限的小整数', () => {
  assert.ok(Number.isInteger(MUTEX_BEAT_FAILURES_MAX) && MUTEX_BEAT_FAILURES_MAX >= 2 && MUTEX_BEAT_FAILURES_MAX <= 5);
});
