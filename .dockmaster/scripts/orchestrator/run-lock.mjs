// run-lock.mjs — 调度器互斥锁：同一时刻最多一个调度器（drain / nightly / scan --run）
// 在跑。防两类真实撞车：① nightly 定时与白天手动 drain 并发，pickNextCard 窗口期
// 同时选中同一张卡 → 两个 worker 写同一个 worktree；② 上一晚 --auto drain 未跑完，
// 次日定时又拉起一个 nightly。手动单卡 run 不抢调度器锁（人工明确意图）——同一
// 任务的串行由任务级锁保证（task-lock.mjs：同任务同时只允许一个 run 闭环进程）。
//
// 实现收敛到 lib/mutex.mjs（与任务锁、交管台单实例、feature-branch 的 .finish.lock 同一原语）。语义：
//   - 锁文件 .dockmaster/state/.scheduler-lock.json 记 { pid, cmd, acquired_at, beat }
//   - 判活按心跳 beat（15s 一拍，工作线程续租）：持锁的 nightly / watch / sail 常以 spawnSync
//     跑子命令、主线程一冻就是几分钟——心跳跟着主线程一起冻会被误判陈锁，所以续租在工作线程；
//     beat 静默超 60s = 陈锁，自动接管——崩溃不死锁，无需人工清理。此前按 isAlive(pid) 判活：
//     持锁进程挂死或 pid 被复用，陈锁就成了后来者永远拿不到的假活锁
//   - 子进程豁免：父调度器（nightly --auto spawn drain / scan --run spawn run）
//     注入 SCHED_LOCK_ENV，子进程见到即不再抢锁（否则必然自我死锁）

import fs from 'node:fs';
import path from 'node:path';
import { schedulerLockFile } from './paths.mjs';
import { createMutex, readMutex } from '../lib/mutex.mjs';

export const SCHED_LOCK_ENV = 'ORCH_SCHED_LOCK_HELD';
/** 心跳间隔 / 判陈阈值（与任务锁同数值；锁被持进程心跳停更这么久即可被接管）。 */
export const SCHED_LOCK_BEAT_MS = 15_000;
export const SCHED_LOCK_STALE_MS = 60_000;

export function schedulerLockPath(repoRoot) {
  return schedulerLockFile(repoRoot);
}

/** 读调度器锁：无锁/损坏锁返回 null。 */
export function readSchedulerLock(repoRoot) {
  return readMutex(schedulerLockPath(repoRoot));
}

// 本进程持有的调度器锁句柄（按仓库根）
const mutexes = new Map();

function mutexFor(repoRoot) {
  const key = path.resolve(repoRoot);
  let m = mutexes.get(key);
  if (!m) {
    m = createMutex(schedulerLockPath(key), {
      beatMs: SCHED_LOCK_BEAT_MS,
      staleMs: SCHED_LOCK_STALE_MS,
      onTakeover: (prev) => console.log(`[orchestrator] 接管陈旧调度器锁（pid=${prev?.pid ?? '?'} 心跳已静默，${prev?.cmd ?? 'unknown'}）`),
    });
    mutexes.set(key, m);
  }
  return m;
}

/**
 * 抢调度器锁。返回 true（已持有，含接管陈锁）或 false（他人持有且存活）。
 * acquired 回调形式不采用——调用方需要「失败即退出」的同步语义，release 由
 * releaseSchedulerLock 显式调用（进程死亡时陈锁自动被下次接管，不强求 finally）。
 *
 * 获取必须原子（wx 创建 + EEXIST 重读判活、陈锁经 rename 认领接管，见 lib/mutex.mjs）：
 * 旧实现「先 readLock 判活再直写」有 TOCTOU——两个调度器（定时 nightly 与手动
 * drain 撞点、或陈锁接管窗口）同时判「无锁/陈锁」会都写入成功双双起跑，正是
 * 本文件头注要防的「pickNextCard 窗口期同时选中同一张卡」。拿不走的陈锁返回
 * unremovable 让调用方提示手动清理，不死循环。
 * opts.onLost(reason)：锁被别人接管后的回调（围栏）；此后 schedulerLockLost() 为真。
 */
export function acquireSchedulerLock(repoRoot, name = 'scheduler', { onLost = null } = {}) {
  // 父调度器已持锁的子进程（drain/run 被 nightly/scan spawn）：豁免
  if (process.env[SCHED_LOCK_ENV] === '1') return { held: true, inherited: true };
  const p = schedulerLockPath(repoRoot);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const m = mutexFor(repoRoot);
  if (onLost) m.onLost(onLost);
  const r = m.acquire({ info: { cmd: name, acquired_at: new Date().toISOString() } });
  if (r.held) return { held: true, inherited: false };
  return {
    held: false,
    owner: r.owner ?? { pid: null, cmd: name },
    ...(r.unremovable ? { unremovable: true } : {}),
  };
}

/** 围栏查询：本进程曾持有调度器锁、但已被别人接管——见到 true 必须停止调度。 */
export function schedulerLockLost(repoRoot) {
  return mutexes.get(path.resolve(repoRoot))?.isLost() === true;
}

export function releaseSchedulerLock(repoRoot) {
  mutexes.get(path.resolve(repoRoot))?.release();
}

/**
 * 抢调度器锁 + 有界重试（2026-11-11 巡航修复）：detached autoapprove sweep 由 drain 落位
 * 拉起、先睡满拍板窗口再扫——多卡 drain 全程持锁超过窗口时，旧实现单次抢锁失败即退出，
 * 本轮自动批示整体静默落空。改为有界重试：每轮失败 log 一行、间隔 intervalMs 再抢，
 * maxAttempts 轮耗尽 log 放弃返回 { held:false }（交给下一轮周期 sweep 兜底）。
 * 每次重试都重新走 acquireSchedulerLock——持有者中途放锁 / 陈锁自动接管都自然生效。
 * intervalMs/maxAttempts 可注入（测试收紧用）；生产缺省 60s × 10 次。
 */
export async function acquireSchedulerLockRetry(repoRoot, name = 'scheduler', { intervalMs = 60_000, maxAttempts = 10 } = {}) {
  let lock = acquireSchedulerLock(repoRoot, name);
  for (let attempt = 1; !lock.held && attempt <= maxAttempts; attempt++) {
    console.log(`⏸ 调度器锁被持（pid=${lock.owner?.pid ?? '?'}，${lock.owner?.cmd ?? ''}）——${Math.round(intervalMs / 1000)}s 后重试（${attempt}/${maxAttempts}）……`);
    await new Promise((r) => setTimeout(r, intervalMs));
    lock = acquireSchedulerLock(repoRoot, name);
  }
  if (!lock.held) {
    console.log(`⏸ 调度器锁重试 ${maxAttempts} 次仍被持（pid=${lock.owner?.pid ?? '?'}）——本轮 ${name} 放弃，等下一轮周期 sweep。`);
  }
  return lock;
}

/** spawn 子进程时传播「父已持锁」豁免（drain/nightly 内部 spawn 的 run/drain 子进程用）。 */
export function childEnvForHeldLock() {
  return { [SCHED_LOCK_ENV]: '1' };
}
