// mutex-heartbeat.mjs — 互斥锁心跳线程入口（lib/mutex.mjs 的 thread 驱动用它，不单独运行）。
//
// 为什么心跳要单独一条线程：持锁方的主线程经常被同步调用冻住——编排器的 nightly / watch / sail
// 与交管台都是持调度锁期间 spawnSync 跑子命令（一冻就是几分钟），feature-branch 整个是同步脚本。
// 主线程上的定时器心跳跟着一起冻结，超过陈锁阈值锁就被判陈、被别的进程接管 = 双调度器 / 双
// finish。心跳挪到工作线程后，主线程冻多久都不影响续租；主线程醒来后的围栏（owned）再兜一层。
//
// 协议（parentPort 消息）：
//   父 → 子  { op:'watch', file, pid, gen, beatMs }   开始给 file 续租（gen = 父侧第几次持有，丢锁
//                                                     回执原样带回，防上一轮的迟到回执误伤新一轮）
//           { op:'unwatch', file }                   停止续租
//   子 → 父  { type:'lost', file, gen, reason }      续不上租了：taken_over（锁已易主 / 已不在）
//                                                     或 beat_failed（连续多次写失败）
// 只用 node: 内建；零第三方依赖。

import { parentPort } from 'node:worker_threads';

import { beatLockfile, confirmDispossessed, MUTEX_BEAT_FAILURES_MAX, SETTLE_BEAT_MS, SETTLE_BEATS } from './mutex.mjs';

const watches = new Map(); // file → { pid, gen, beatMs, settle, nextAt, failures }
let timer = null;

function reportLost(file, w, reason) {
  watches.delete(file);
  parentPort.postMessage({ type: 'lost', file, gen: w.gen, reason });
}

function tick() {
  timer = null;
  const now = Date.now();
  for (const [file, w] of watches) {
    if (now < w.nextAt) continue;
    // 刚拿到锁的头几拍加密（快速续租期）：并发接管全发生在这一小段里，丢锁要在这里就被发现
    const interval = w.settle > 0 ? Math.min(w.beatMs, SETTLE_BEAT_MS) : w.beatMs;
    if (w.settle > 0) w.settle -= 1;
    w.nextAt = now + interval;
    const r = beatLockfile(file, w.pid);
    if (r === 'retry') {
      // 写失败不静默：连续几拍写不进去，按丢锁处理（再拖下去别人也会按陈锁接管）
      if (++w.failures >= MUTEX_BEAT_FAILURES_MAX) reportLost(file, w, 'beat_failed');
    } else if (r === 'lost' && confirmDispossessed(file, w.pid)) {
      // 宽限复查后才判丢：别的接管者误抢后的认领窗口里锁只是暂时不在路径上，正在被放回
      reportLost(file, w, 'taken_over');
    } else {
      w.failures = 0;
    }
  }
  schedule();
}

/** 只在最近一拍到期时醒来：没有到期的 watch 时不占任何周期性唤醒。 */
function schedule() {
  if (timer) clearTimeout(timer);
  const now = Date.now();
  let next = Infinity;
  for (const w of watches.values()) next = Math.min(next, w.nextAt);
  if (!Number.isFinite(next)) return;
  timer = setTimeout(tick, Math.max(5, next - now));
}

parentPort.on('message', (m) => {
  if (!m || typeof m.file !== 'string') return;
  if (m.op === 'watch') {
    watches.set(m.file, { pid: m.pid, gen: m.gen, beatMs: m.beatMs, settle: SETTLE_BEATS, nextAt: Date.now() + Math.min(m.beatMs, SETTLE_BEAT_MS), failures: 0 });
  } else if (m.op === 'unwatch') {
    watches.delete(m.file);
  } else {
    return;
  }
  schedule();
});
