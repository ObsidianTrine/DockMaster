// task-lock.mjs — 任务级互斥锁：同一任务同一时刻最多一个 run 闭环进程在驱动。
// 防的都是"两个 worker 写同一个 worktree"：① 手动 run/resume/retry 与 drain（或
// 另一次手动操作）并发驱动同一张卡；② 旧实现靠 resume 时的孤儿清理"接管"（杀旧
// worker），但 worker_spawned 事件落盘前存在杀不掉的窄窗口。锁在 cmdRun 入口、
// worker spawn 之前持有，窗口从根上消除——后来者拿到明确报错，而不是悄悄杀掉
// 前者正在做的工作。
// 与 run-lock.mjs（调度器级：drain/nightly/scan --run 全局单实例）分两层：调度器
// 锁防"调度器双开"，任务锁防"同任务双驱动"；并行 drain 的不同任务各持各的任务
// 锁，互不影响。
//
// 实现收敛到 lib/mutex.mjs（与调度器锁、交管台单实例、feature-branch 的 .finish.lock /
// .batch.lock 同一个原语）。语义：
//   - 锁文件 .dockmaster/state/.run-<task-id>.lock 记 { pid, task, cmd, acquired_at, beat }
//   - 判活按心跳 beat（15s 一拍，工作线程续租——主线程被 spawnSync 冻住也照常）：
//     beat 静默超 60s = 陈锁，自动接管——崩溃不死锁，无需人工清理。pid 仅作诊断记录：
//     纯 isAlive(pid) 判活会被 pid 复用骗过（陈锁属主早已退出、pid 被新进程顶掉 = 假活
//     锁，后来者永远拿不到锁，还会把无辜进程当属主误杀）。无 beat 字段的锁视为陈锁。
//   - 释放只删自己持有的锁；进程退出（含 die/process.exit）由原语的 exit handler 兜底，
//     SIGKILL/断电残留的陈锁由下次进入接管
//   - 闭环正常落位（merged/awaiting-human/blocked/failed）由 cmdRun finally 显式释放
//   - 丢锁可感知：锁被别人接管后，持有者的下一次心跳即置 lost 并触发 onLost；
//     驱动方在关键动作前查 taskLockLost()（围栏）——丢锁者必须停止驱动

import fs from 'node:fs';
import path from 'node:path';
import { taskLockFile as stateTaskLockFile } from './paths.mjs';

import { invalidateSeqCache, logDir } from './events.mjs';
import { TASK_ID_RE } from './queue.mjs';
import { createMutex, mutexLooksLive, readMutex } from '../lib/mutex.mjs';

/** 持有期间心跳间隔 / 心跳静默判陈阈值（连续 ~3 个心跳未续）。 */
export const TASK_LOCK_BEAT_MS = 15_000;
export const TASK_LOCK_STALE_MS = 60_000;

/** 锁判活（等待方与旁观方共用）：beat 新鲜 = 活；无 beat 字段或损坏锁 = 陈锁。 */
export function taskLockLooksLive(info) {
  return mutexLooksLive(info, TASK_LOCK_STALE_MS);
}

export function taskLockPath(repoRoot, taskId) {
  if (!TASK_ID_RE.test(String(taskId))) {
    // 锁文件名内嵌 task id：挡住手改队列目录时可能出现的路径注入
    throw new Error(`任务 id "${taskId}" 不合法：只允许小写字母/数字/短横线`);
  }
  return stateTaskLockFile(repoRoot, taskId);
}

/** 读任务锁（abandon 守卫用）：无锁/损坏锁返回 null。 */
export function readTaskLock(repoRoot, taskId) {
  return readMutex(taskLockPath(repoRoot, taskId));
}

// 本进程持有的任务锁句柄（按锁文件路径）与同进程嵌套闭环的重入深度
const mutexes = new Map();
const reentrantDepth = new Map();

function mutexFor(repoRoot, taskId, p) {
  let m = mutexes.get(p);
  if (!m) {
    m = createMutex(p, {
      beatMs: TASK_LOCK_BEAT_MS,
      staleMs: TASK_LOCK_STALE_MS,
      onTakeover: (prev) => {
        const why = Number.isFinite(prev?.beat) ? '心跳已静默' : '属主已退出';
        console.log(`[orchestrator] 接管陈旧任务锁（task=${taskId}，pid=${prev?.pid ?? '?'} ${why}）`);
        // 接管者的下一次 appendEvent 重新从盘上对齐 seq——防同任务跨进程双写 seq 冲突（events.mjs 缓存配套）
        invalidateSeqCache(logDir(repoRoot, taskId));
      },
    });
    mutexes.set(p, m);
  }
  return m;
}

/** 心跳单拍（导出供测试直驱）：给本进程持有的这把锁立刻续一拍，返回是否仍在持有。 */
export function taskLockBeatOnce(p) {
  return mutexes.get(p)?.beat() ?? false;
}

/**
 * 围栏查询：本进程曾持有这把任务锁、但已被别人接管（心跳已确认）——调用方见到 true 必须停止驱动。
 * 还没感知到的瞬间以 owned 为准：本进程此刻确实持有（以盘上锁文件为准）。
 */
export function taskLockLost(repoRoot, taskId) {
  try {
    return mutexes.get(taskLockPath(repoRoot, taskId))?.isLost() === true;
  } catch {
    return false;
  }
}

export function taskLockOwned(repoRoot, taskId) {
  try {
    return mutexes.get(taskLockPath(repoRoot, taskId))?.owned() === true;
  } catch {
    return false;
  }
}

/**
 * 抢任务锁。返回 { held: true } 或 { held: false, owner, unremovable? }——
 * 调用方按 held 分流：false 即 die（带 owner pid 的可操作提示）。
 * opts.onLost(reason)：锁被别人接管后的回调（围栏）；此后 taskLockLost() 为真。
 * 本进程已持同把锁 → 重入豁免（held:true，深度计数保护锁文件生命周期）——按本进程内存里的
 * 持有状态判，不读盘上的 pid（陈锁属主恰好是复用到的同号 pid 时，读盘会把别人的死锁当成重入）。
 */
export function acquireTaskLock(repoRoot, taskId, name = 'run', { onLost = null } = {}) {
  const p = taskLockPath(repoRoot, taskId);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const m = mutexFor(repoRoot, taskId, p);
  // 重入深度表（按锁文件路径）：同进程嵌套 acquire/release 的配对计数。
  // 场景：交互闸门 [b] 打回重试（humanGateInteractive → doRetry）在外层 cmdRun 仍持锁时
  // 再调 cmdRun——同一驱动者嵌套闭环，不是「双开」。此前无豁免：acquire 见到自己的 pid
  // 也按「他人持有」die 自指报错，卡滞留 running/、临时目录泄漏。
  if (m.isHeld()) {
    reentrantDepth.set(p, (reentrantDepth.get(p) ?? 0) + 1);
    return { held: true, reentrant: true };
  }
  if (onLost) m.onLost(onLost);
  const r = m.acquire({ info: { task: taskId, cmd: name, acquired_at: new Date().toISOString() } });
  if (r.held) {
    reentrantDepth.set(p, 1);
    return { held: true };
  }
  return {
    held: false,
    owner: r.owner ?? { pid: null, task: taskId, cmd: name },
    ...(r.unremovable ? { unremovable: true } : {}),
  };
}

export function releaseTaskLock(repoRoot, taskId) {
  const p = taskLockPath(repoRoot, taskId);
  // 重入深度>1：内层（同进程嵌套闭环）释放不动锁文件，只减计数——锁还归外层持有
  const depth = reentrantDepth.get(p) ?? 0;
  if (depth > 1) {
    reentrantDepth.set(p, depth - 1);
    return;
  }
  reentrantDepth.delete(p);
  // 只释放自己持有的锁（已被接管时不动接管者的锁）；没持有过则是空操作
  mutexes.get(p)?.release();
}
