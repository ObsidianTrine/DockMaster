// stop.test.mjs — B1 急停与信号处理（T-5 + 运行时安全卡）。临时港 mock 真跑 orchestrator：
//   ① SIGTERM（仅 POSIX）→ run 进程收敛落位：worker_spawned 的 pid 不再存活、卡在 blocked/、
//      有 stopped 事件、任务锁已释放；
//   ② 不靠信号：写单卡闸文件 → 同样的收敛（三平台，Windows 主通路）；
//   ③ stop --all：全局闸落地后 drain 不再派发新卡（bb 留 pending）、在途卡收敛 blocked；
//   ④ 闸存在时 run / drain / watch 拒绝启动，stop --clear 后恢复；
//   ⑤ 被停止的卡不被 autoresume 自动续跑（drain 的自动续通道跳过 reason=stopped）。
// ORCH_MOCK_DELAY_MS 拉长 mock worker 会话，ORCH_MOCK_STOP_POLL_MS 收缩急停轮询到 200ms
// （ORCH_MOCK_ 测试命名空间）。全部产物随临时港删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { makePort, cleanupPort, submitCard, runOrch, cardState, readEventsOf } from './helpers/port.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const types = (events) => events.map((e) => e.type);
const of = (events, type) => events.filter((e) => e.type === type);
const mockEnv = (delay) => ({ ORCH_MOCK_DELAY_MS: String(delay), ORCH_MOCK_STOP_POLL_MS: '200' });

/** 异步跑一个临时港里的 orchestrator（返回 { status, out } 的 Promise；onSpawn 在进程
 *  起来时回调 pid——SIGTERM 用例要在 await 之前拿到它）。 */
function spawnOrch(port, args, extraEnv = {}, onSpawn = null) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(port, '.dockmaster', 'scripts', 'orchestrator.mjs'), ...args], {
      cwd: port,
      env: { ...process.env, ...extraEnv },
    });
    if (onSpawn) onSpawn(child.pid);
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    child.on('close', (status) => resolve({ status, out, pid: child.pid }));
  });
}

/** 轮询到条件成立（上限 30s——mock 会话秒级，测试收紧轮询 200ms）。 */
async function waitFor(pred, what) {
  for (let i = 0; i < 600; i++) {
    if (pred()) return;
    await sleep(50);
  }
  assert.fail(`等待超时：${what}`);
}

const stateDir = (port) => path.join(port, '.dockmaster', 'state');
const lockAlive = (port, id) => fs.existsSync(path.join(stateDir(port), `.run-${id}.lock`));

/** ①/② 共用的收敛断言：卡 blocked、stopped+blocked 事件、锁释放、worker pid 已死。 */
function assertConverged(port, id, { by }) {
  assert.equal(cardState(port, id), 'blocked', `卡应落 blocked/（实际 ${cardState(port, id)}）`);
  const events = readEventsOf(port, id);
  const stopped = of(events, 'stopped');
  assert.equal(stopped.length, 1, '有且仅有一条 stopped 事件');
  assert.equal(stopped[0].by, by);
  if (by === 'signal') assert.match(String(stopped[0].signal ?? ''), /^SIG/, 'stopped 事件带信号名');
  if (by === 'stop-file') assert.ok(stopped[0].scope, 'stop-file 事件带 scope');
  const blocked = of(events, 'blocked');
  assert.equal(blocked[blocked.length - 1]?.reason, 'stopped');
  assert.equal(lockAlive(port, id), false, '任务锁已随收敛释放');
  const spawned = of(events, 'worker_spawned').filter((e) => e.role === 'worker' && e.pid);
  assert.ok(spawned.length >= 1);
  const pid = spawned[spawned.length - 1].pid;
  let alive = true;
  try { process.kill(pid, 0); } catch { alive = false; }
  assert.equal(alive, false, `worker_spawned 记录的 pid=${pid} 不再存活`);
}

test('B1-② 单卡闸文件急停（不经信号，三平台主通路）：在跑 worker 被收敛落位 blocked', async () => {
  const port = makePort();
  try {
    const id = 'aa-stopfile';
    submitCard(port, { id, hints: `docs/notes-${id}.md` });
    const running = spawnOrch(port, ['run', id, '--backend', 'mock'], mockEnv(4000));
    await waitFor(() => of(readEventsOf(port, id), 'worker_spawned').some((e) => e.pid), 'worker 会话开工');
    assert.equal(cardState(port, id), 'running');
    fs.writeFileSync(path.join(stateDir(port), `.stop-${id}`), `${JSON.stringify({ ts: new Date().toISOString() })}\n`);
    const r = await running;
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /急停闸/);
    assertConverged(port, id, { by: 'stop-file' });
    assert.equal(fs.existsSync(path.join(stateDir(port), `.stop-${id}`)), true, '闸文件保留（解除权在 stop --clear）');
  } finally {
    cleanupPort(port);
  }
});

test('B1-① SIGTERM 急停（POSIX）：父进程收敛落位，worker 不成孤儿', { skip: process.platform === 'win32' }, async () => {
  const port = makePort();
  try {
    const id = 'aa-sigterm';
    submitCard(port, { id, hints: `docs/notes-${id}.md` });
    let runPid = null;
    const running = spawnOrch(port, ['run', id, '--backend', 'mock'], mockEnv(4000), (pid) => { runPid = pid; });
    await waitFor(() => of(readEventsOf(port, id), 'worker_spawned').some((e) => e.pid), 'worker 会话开工');
    // mock 的 worker_spawned pid = run 进程自身（进程内 mock）；对 run 进程发 SIGTERM，
    // 断言它不再走「默认退出」而是收敛落位（stopped → blocked → finally 放锁）。
    process.kill(runPid, 'SIGTERM');
    const r = await running;
    assert.equal(r.status, 0, `SIGTERM 后应收敛退出而非裸死（exit=${r.status}）\n${r.out}`);
    assertConverged(port, id, { by: 'signal' });
    assert.equal(of(readEventsOf(port, id), 'stopped')[0].signal, 'SIGTERM');
  } finally {
    cleanupPort(port);
  }
});

test('B1-③ stop --all：全局闸落地后 drain 不再派发新卡，在途卡收敛 blocked', async () => {
  const port = makePort();
  try {
    const aa = 'aa-stop-all';
    const bb = 'bb-stop-all';
    submitCard(port, { id: aa, hints: `docs/notes-${aa}.md` });
    submitCard(port, { id: bb, hints: `docs/notes-${bb}.md` });
    const draining = spawnOrch(port, ['drain', '--backend', 'mock'], mockEnv(5000));
    await waitFor(() => of(readEventsOf(port, aa), 'worker_spawned').some((e) => e.pid), '第一张卡开工');
    const stopped = runOrch(port, ['stop', '--all']);
    assert.equal(stopped.status, 0, stopped.out);
    assert.match(stopped.out, /全局急停闸已落/);
    const r = await draining;
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /急停生效/, 'drain 收官前报告急停');
    // stop --all 落全局闸并（POSIX）对锁属主发 SIGTERM——两条通路谁先锁存都算收敛
    assertConverged(port, aa, { by: of(readEventsOf(port, aa), 'stopped')[0].by });
    assert.equal(cardState(port, bb), 'pending', '第二张卡不再派发');
    assert.equal(of(readEventsOf(port, bb), 'worker_spawned').length, 0, 'bb 从未开工');
    assert.equal(fs.existsSync(path.join(stateDir(port), '.stop')), true, '全局闸保留');
  } finally {
    cleanupPort(port);
  }
});

test('B1-④ 闸存在时 run/drain/watch 拒绝启动；stop --clear 后恢复', async () => {
  const port = makePort();
  try {
    const id = 'aa-gated';
    submitCard(port, { id, hints: `docs/notes-${id}.md` });
    // 单卡闸：run 拒绝
    runOrch(port, ['stop', id]);
    const r1 = runOrch(port, ['run', id, '--backend', 'mock'], { __timeout: 60_000 });
    assert.notEqual(r1.status, 0, '单卡闸存在时 run 拒绝启动');
    assert.match(r1.out, /stop --clear aa-gated/);
    assert.equal(cardState(port, id), 'pending', '卡留 pending 未动');
    // 全局闸：run / drain / watch 都拒绝
    runOrch(port, ['stop', '--all']);
    const r2 = runOrch(port, ['run', id, '--backend', 'mock'], { __timeout: 60_000 });
    assert.notEqual(r2.status, 0, '全局闸存在时显式 run 也拒绝');
    assert.match(r2.out, /stop --clear/);
    const r3 = runOrch(port, ['drain', '--backend', 'mock'], { __timeout: 60_000 });
    assert.equal(r3.status, 0, r3.out);
    assert.match(r3.out, /全局急停闸生效中/);
    const r4 = runOrch(port, ['watch', '--interval', '0', '--max-cycles', '1', '--backend', 'mock'], { __timeout: 60_000 });
    assert.equal(r4.status, 0, r4.out);
    assert.match(r4.out, /全局急停闸生效中/);
    assert.equal(cardState(port, id), 'pending', '闸期间没有任何派发');
    // 解除后恢复：mock 正常合入（L0 文档卡）
    const cleared = runOrch(port, ['stop', '--clear']);
    assert.match(cleared.out, /已解除全局急停闸/);
    runOrch(port, ['stop', '--clear', id]); // 单卡闸也解除（--clear 只动一把）
    // ORCH_MOCK_FILE 显式钉住改动面：无延时的 mock 缺省写 mock-worker-output.txt（未知
    // 文件 → 分级 L2 → 落 awaiting-human，不是本用例要的「解除后正常合入」）
    const r5 = runOrch(port, ['run', id, '--backend', 'mock'], { ORCH_MOCK_FILE: `docs/notes-${id}.md`, __timeout: 120_000 });
    assert.equal(r5.status, 0, r5.out);
    assert.equal(cardState(port, id), 'merged', '解除闸后 run 正常跑完');
  } finally {
    cleanupPort(port);
  }
});

test('B1-⑤ 被停止的卡不被 autoresume 自动续跑（drain 的自动续通道跳过 reason=stopped）', async () => {
  const port = makePort();
  try {
    const id = 'aa-stopped-noresume';
    submitCard(port, { id, hints: `docs/notes-${id}.md` });
    const running = spawnOrch(port, ['run', id, '--backend', 'mock'], mockEnv(2500));
    await waitFor(() => of(readEventsOf(port, id), 'worker_spawned').some((e) => e.pid), 'worker 会话开工');
    fs.writeFileSync(path.join(stateDir(port), `.stop-${id}`), '');
    await running;
    assert.equal(cardState(port, id), 'blocked');
    // stop --clear 后 drain：自动续扫描 blocked/，reason=stopped 必须不被续跑
    runOrch(port, ['stop', '--clear', id]);
    const r = runOrch(port, ['drain', '--backend', 'mock'], { __timeout: 120_000 });
    assert.equal(r.status, 0, r.out);
    assert.equal(cardState(port, id), 'blocked', '被停止的卡不自动续跑');
    const events = readEventsOf(port, id);
    assert.equal(of(events, 'auto_resume').length, 0, '没有 auto_resume 事件');
    assert.equal(of(events, 'speculative_resume').length, 0, '没有被投机重探');
    // 每会话两条 worker_spawned（编排器一条无 pid + 后端带 pid 一条，parallel-drain 同口径）：
    // 按带 pid 的数——仍只有急停前那一个 worker 会话
    assert.equal(of(events, 'worker_spawned').filter((e) => e.pid).length, 1, '仍只有急停前那一个 worker 会话');
  } finally {
    cleanupPort(port);
  }
});

test('B1-⑥ 审查段急停（2026-12 独立审查补）：reviewer 被急停收敛为 stopped，绝不误报 review_engine_failed', async () => {
  // worker 快（共享延时 800ms）、reviewer 慢（REVIEW_DELAY 6s）+ REVIEW_FAIL（引擎级失败形态）
  // ——急停闸在 reviewer 窗口内落地（review spawn 检查已过），reviewer close 进故障分支时
  // pollStopGate 已置位：按 stopped 语义收敛（修复前这里记 review_engine_failed，人工被引去修引擎）。
  const port = makePort();
  try {
    const id = 'aa-review-stop';
    submitCard(port, { id, hints: `docs/notes-${id}.md` });
    const env = { ...mockEnv(800), ORCH_MOCK_REVIEW_DELAY_MS: '6000', ORCH_MOCK_REVIEW_FAIL: '1' };
    const running = spawnOrch(port, ['run', id, '--backend', 'mock'], env);
    await waitFor(() => of(readEventsOf(port, id), 'worker_spawned').some((e) => e.pid), 'worker 会话开工');
    await new Promise((r) => setTimeout(r, 1500)); // worker 会话（800ms）已过、reviewer 窗口（~1s–7s）内
    const stopped = runOrch(port, ['stop', id]);
    assert.equal(stopped.status, 0, stopped.out);
    const r = await running;
    assert.equal(r.status, 0, `审查段急停应收敛退出（exit=${r.status}）\n${r.out}`);
    // stop 命令在 POSIX 上先给锁属主发 SIGTERM——signal 与 stop-file 谁先锁存都算收敛（B1-③ 同口径）
    assertConverged(port, id, { by: process.platform === 'win32' ? 'stop-file' : 'signal' });
    const events = readEventsOf(port, id);
    assert.equal(of(events, 'review_engine_failed').length, 0, '审查段急停不得记 review_engine_failed');
    assert.ok(of(events, 'review_spawned').length >= 1, '审查会话确实到过（覆盖故障分支，而非审查 spawn 前收敛）');
    assert.equal(of(events, 'circuit_breaker').length, 0, '不是预算熔断（急停与熔断口径分立）');
  } finally {
    cleanupPort(port);
  }
});
