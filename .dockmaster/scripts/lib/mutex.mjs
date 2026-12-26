// mutex.mjs — 跨进程互斥锁原语（任务锁 / 调度器锁 / 交管台单实例 / 整合锁 .finish.lock 与 .batch.lock
// 共用）。与同目录的 lock.mjs 无关：那是引擎指纹锁（verifyLock / computeEngineLock），这里才是互斥锁。
//
// 锁文件 = 一行紧凑 JSON：{ pid, …调用方信息（task / cmd / acquired_at / time 等）, beat }。字段与
// 此前的任务锁同款，外部工具照常可读。
//
// 三条不变量（各调用点的正确性全靠它们）：
//   ① 抢锁与陈锁接管都是原子的：同一把锁同一时刻只有一个持有者，且没有任何人的活锁会被别人删掉；
//   ② 判陈只看心跳：beat 静默 ≥ staleMs 即陈锁。pid 仅作诊断——纯 isAlive(pid) 会被 pid 复用骗过
//      （陈锁属主早已退出、pid 被新进程顶掉 = 假活锁，后来者永远拿不到）。无 beat 字段的锁文件
//      （升级窗口里旧版进程留下的、外部工具落的）一律按陈锁处置：1.0.0 起不设兼容层；
//   ③ 丢锁必然被持有者感知：心跳发现锁文件里的 pid 不是自己 → 置 lost、停心跳、触发 onLost。
//      调用方在关键操作前用 owned() 复查（围栏），丢锁者必须停止驱动。
//
// 陈锁接管为什么是 rename 而不是 rm：两个接管者同时看到陈锁，rm + wx 两步里后者会把前者刚建好的
// 新锁删掉——前者自以为持锁、实际无锁，第三者再进来就是双驱动。改成
// rename(lock → lock.claim.<pid>.<rand>)：rename 对同一个文件只成功一次，成功者独占认领，再 wx
// 重建；失败者（ENOENT）回到 wx 重试，读到的是赢家的活锁。
//
// 心跳为什么是「同一 fd 内读 → 校验 pid → 原地覆写」而不是 tmp+rename：rename 覆盖是按路径的。
// 已判陈的旧属主若恰有一拍迟到，会把接管者刚建的新锁整个盖掉——接管者反而丢锁、旧属主毫无感知。
// 心跳只写自己打开的那个 inode：锁被接管（rename 走）之后，写入只会落到已不在锁路径上的旧文件，
// 结构上盖不到别人的锁。beat 是同宽的毫秒数，覆写前后字节数不变，读方读到的始终是完整 JSON。
//
// 两种心跳驱动：thread（缺省）在工作线程里续租，主线程被同步调用冻住也照常；timer 是主线程
// setInterval，只适合主线程不让不出事件循环的场景。线程起不来时自动降级为 timer。另可随时调
// beat() 手动续一拍（同步脚本长段落之后的即时续租）。
//
// 零第三方依赖；只用 node: 内建。

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

export const MUTEX_BEAT_MS = 15_000; // 持有期间心跳间隔
export const MUTEX_STALE_MS = 60_000; // beat 静默超过它 = 陈锁（连续 ~3 拍未续）
export const MUTEX_POLL_MS = 2500; // 有界等待活锁的轮询间隔
/** 连续这么多拍心跳写不进去就按丢锁处理（再拖下去别人也会按陈锁接管，不如自己先停）。 */
export const MUTEX_BEAT_FAILURES_MAX = 3;

/** 读方遇坏 JSON 的退避时长：远大于一次小文件写入，远小于陈锁阈值。 */
const LOCK_READ_RETRY_MS = 80;
/** 陈锁 rename 被占（win 上读句柄 / 杀软）时的重试间隔；放回被占时的退避。 */
const CLAIM_RETRY_MS = 25;
const RESTORE_RETRIES = 3;
const RESTORE_RETRY_MS = 10;
/** 刚拿到锁后的快速续租期：头 SETTLE_BEATS 拍每 SETTLE_BEAT_MS 一拍——并发接管全发生在这一小段里。 */
export const SETTLE_BEAT_MS = 50;
export const SETTLE_BEATS = 10;
/**
 * 有争夺的建锁之后的归属确认窗口：盯满这段时间，结束时锁路径上仍是自己才算持有。宽度取「一次
 * 误抢（rename 走 → 复核 → 放回）」在最差调度下的量级——窗口里被别人 rename 走又放回的，等得到；
 * 被放回的旧锁顶掉的，等再久也不是自己的。没争夺（锁路径本来就空）的建锁不做这一步，零额外耗时。
 */
const OWNERSHIP_CONFIRM_MS = 150;
const OWNERSHIP_POLL_MS = 5;
/** 心跳看到「锁不是自己的」不立即判丢：隔几拍再看仍在别处才算——误抢后的放回是毫秒级。 */
const LOST_CONFIRM_TRIES = 3;
const LOST_CONFIRM_GAP_MS = 25;

const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));
SLEEP_CELL[0] = 1;

/** 同线程短睡（主线程阻塞期间工作线程的心跳照走）。 */
export function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_CELL, 0, 1, ms);
}

/**
 * 锁判活（纯函数，等待方与旁观方共用）：beat 新鲜 = 活；无 beat 字段、无 pid 或损坏锁 = 陈锁，
 * 可接管。
 */
export function mutexLooksLive(info, staleMs = MUTEX_STALE_MS, now = Date.now()) {
  if (!info || !Number.isInteger(info.pid)) return false;
  return Number.isFinite(info.beat) && now - info.beat < staleMs;
}

/**
 * 读锁 JSON：文件不存在（或读不了）返回 null；内容损坏先退避重读一次，仍坏才返回 null
 * （与 orchestrator/lockio.mjs 的 readLockJson 同语义——创建窗口的空文件、外部写者写到一半）。
 */
export function readMutex(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null; // 无锁 ≠ 损坏：不重读
  }
  try {
    return JSON.parse(text);
  } catch { /* 瞬时坏 JSON（创建窗口的空文件 / 外部写者写到一半）：退避后重读再定 */ }
  sleepSyncMs(LOCK_READ_RETRY_MS);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 单拍心跳：在同一个 fd 上「读 → 校验属主 → 原地覆写 beat」。只写自己打开的这个 inode——锁被
 * 接管（rename 走）后，写入只会落到旧文件上，盖不到接管者的新锁。
 * @returns {'ok'|'lost'|'retry'} lost = 锁已易主 / 已不在；retry = 瞬时失败（读到半截、被占用），下一拍再试
 */
export function beatLockfile(file, pid) {
  let fd;
  try {
    fd = fs.openSync(file, 'r+');
  } catch (e) {
    return e?.code === 'ENOENT' ? 'lost' : 'retry';
  }
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(size);
    let n = 0;
    while (n < size) {
      const r = fs.readSync(fd, buf, n, size - n, n);
      if (r <= 0) break;
      n += r;
    }
    let info;
    try {
      info = JSON.parse(buf.toString('utf8', 0, n));
    } catch {
      return 'retry';
    }
    if (info?.pid !== pid) return 'lost';
    const next = Buffer.from(JSON.stringify({ ...info, beat: Date.now() }), 'utf8');
    if (next.length > size) {
      // 只有 beat 变、宽度不变，正常走不到这里；万一变长（字段被外部改过）就截掉重写
      fs.ftruncateSync(fd, 0);
      fs.writeSync(fd, next, 0, next.length, 0);
    } else {
      const padded = Buffer.alloc(size, 0x20); // 空格补齐：JSON.parse 容忍尾随空白
      next.copy(padded);
      fs.writeSync(fd, padded, 0, size, 0);
    }
    return 'ok';
  } catch {
    return 'retry';
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * 丢锁确认：beatLockfile 报 lost 之后调用。隔 LOST_CONFIRM_GAP_MS 再看、共 LOST_CONFIRM_TRIES 次，
 * 期间锁路径上一旦又是 pid 就返回 false（那只是别的接管者误抢后的认领窗口，锁正在被放回）。
 * 调用方（工作线程 / 主线程 beat）阻塞最多 ~75ms，只在已经观察到异常时才走到这里。
 * @returns {boolean} 确认真的丢锁
 */
export function confirmDispossessed(file, pid) {
  for (let i = 0; i < LOST_CONFIRM_TRIES; i++) {
    sleepSyncMs(LOST_CONFIRM_GAP_MS);
    if (readMutex(file)?.pid === pid) return false;
  }
  return true;
}

/** 有争夺的建锁之后的归属确认：盯满 OWNERSHIP_CONFIRM_MS，结束时锁路径上仍是自己才算持有。 */
function confirmOwnership(file) {
  const deadline = Date.now() + OWNERSHIP_CONFIRM_MS;
  for (let left = deadline - Date.now(); left > 0; left = deadline - Date.now()) sleepSyncMs(Math.min(OWNERSHIP_POLL_MS, left));
  return readMutex(file)?.pid === process.pid;
}

// ---------------------------------------------------------------------------
// 工作线程心跳（进程内单例：一条线程给本进程持有的所有锁续租）
// ---------------------------------------------------------------------------

const HEARTBEAT_WORKER = fileURLToPath(new URL('./mutex-heartbeat.mjs', import.meta.url));
// 工作线程按文件启动。显式传 execArgv 时 Node 会严格校验（缺省继承路径则由 Node 自动过滤），而
// 测试运行器 / 宿主的启动标志（--test-*、--stack-trace-limit 等）未必允许进线程；父进程若是
// node -e / --input-type 起的（测试夹具常见），继承的 eval 类标志更会让线程直接启动失败。
// 做法：从继承清单里去掉 eval 类标志起线程；Node 点名哪些标志非法就剔除哪些再试，实在不行空清单。
let workerExecArgv = process.execArgv.filter((a) => !/^(?:-e|--eval|-p|--print|--input-type(?:=|$))/.test(a));

function spawnHeartbeatWorker() {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return new Worker(HEARTBEAT_WORKER, { execArgv: workerExecArgv });
    } catch (e) {
      const m = /invalid execArgv flags: (.+?)$/.exec(String(e?.message ?? ''));
      if (!m) throw e;
      const bad = new Set(m[1].split(/,\s*/));
      workerExecArgv = workerExecArgv.filter((a, i, arr) => {
        if (bad.has(a)) {
          if (arr[i + 1] !== undefined && !arr[i + 1].startsWith('-')) arr[i + 1] = undefined; // 形如 "--flag 值" 的值一并去掉
          return false;
        }
        return a !== undefined;
      });
    }
  }
  return new Worker(HEARTBEAT_WORKER, { execArgv: [] });
}

const threadWatchers = new Map(); // file → (msg) => void
let heartbeatWorker = null;
let threadDemoted = false;

/** 线程不可用：把正在用它的句柄全部降级为 timer 驱动（一次性告警）。 */
function demoteThread(reason) {
  heartbeatWorker = null;
  if (!threadDemoted) {
    threadDemoted = true;
    console.error(`WARNING: 锁心跳线程不可用，改用主线程定时器续租（主线程同步阻塞超过 ${MUTEX_STALE_MS / 1000}s 时锁可能被接管）: ${reason}`);
  }
  const watchers = [...threadWatchers.values()];
  threadWatchers.clear();
  for (const notify of watchers) notify({ type: 'demote' });
}

function heartbeatThread() {
  if (heartbeatWorker) return heartbeatWorker;
  let w;
  try {
    w = spawnHeartbeatWorker();
  } catch (e) {
    demoteThread(String(e?.message ?? e));
    return null;
  }
  // 先挂监听、再 unref，且每次收发后重新 unref：挂 message 监听与后续收发都会把线程端口重新 ref
  // （Node 24 实测），顺序反了持过锁的进程会被这条线程钉住、永远不退出
  w.on('message', (msg) => {
    threadWatchers.get(msg?.file)?.(msg);
    w.unref();
  });
  w.on('error', (e) => { if (heartbeatWorker === w) demoteThread(String(e?.message ?? e)); });
  w.on('exit', (code) => { if (heartbeatWorker === w && code !== 0) demoteThread(`exit ${code}`); });
  w.unref(); // 不拖住进程退出
  heartbeatWorker = w;
  return w;
}

function postToWorker(msg) {
  if (!heartbeatWorker) return;
  heartbeatWorker.postMessage(msg);
  heartbeatWorker.unref();
}

/** 没有锁要续租就把线程收掉：常驻的空闲线程会钉住事件循环（实测），也白占一份内存。 */
function retireThreadIfIdle() {
  if (threadWatchers.size > 0 || !heartbeatWorker) return;
  const w = heartbeatWorker;
  heartbeatWorker = null; // 先摘引用：terminate 触发的 exit(非 0) 不得被当成线程故障
  w.terminate().catch(() => { /* 尽力而为 */ });
}

// 本进程当前持有的锁：进程退出时统一释放（die / process.exit 不跑 finally）
const heldMutexes = new Set();

// 兜底钩子在首次成功持锁时才注册，而不是模块加载时：各模块在加载期注册的退出钩子（如
// feature-branch 收尾时要先问 owned() 再撤批验现场）必须先于这里跑完，这里只兜「到最后还没放」的锁。
let exitHooked = false;

function ensureExitHook() {
  if (exitHooked) return;
  exitHooked = true;
  process.on('exit', () => {
    for (const m of [...heldMutexes]) {
      try {
        m.release();
      } catch { /* best effort */ }
    }
    const w = heartbeatWorker;
    heartbeatWorker = null; // 先摘引用：terminate 触发的 exit(非 0) 不得被当成线程故障
    try {
      w?.terminate();
    } catch { /* best effort */ }
  });
}

/** 清掉陈锁认领的残片：只有认领者 rename 成功后、删除之前崩掉才会留下，不影响正确性，顺手扫掉。 */
function sweepClaims(file, staleMs) {
  let entries;
  try {
    entries = fs.readdirSync(path.dirname(file));
  } catch {
    return;
  }
  const prefix = `${path.basename(file)}.claim.`;
  const now = Date.now();
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const p = path.join(path.dirname(file), name);
    try {
      if (now - fs.statSync(p).mtimeMs > staleMs) fs.rmSync(p, { force: true });
    } catch { /* 别的接管者刚清掉 / 读不了：跳过 */ }
  }
}

/**
 * 原子认领陈锁：rename(lock → lock.claim.<pid>.<rand>)，成功者独占。
 * 认领后必须独占复核：判陈的读与 rename 之间，锁可能已被别的接管者认领、新来者已在原路径建好
 * **新活锁**——此时 rename 抢走的是别人的活锁。复核发现是活锁就原样放回，按「他人持有」返回。
 * @returns {{outcome:'won'|'gone'|'busy'|'live', owner?:object}}
 *   won = 认领成功（旧锁已移走并删除）；gone = 文件已不在（被别人认领 / 属主刚释放）；
 *   busy = rename 被占（win 上读句柄 / 杀软），稍后重试；live = 误抢了活锁，已放回
 */
function claimStale(file, staleMs) {
  const claim = `${file}.claim.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    fs.renameSync(file, claim);
  } catch (e) {
    return { outcome: e?.code === 'ENOENT' ? 'gone' : 'busy' };
  }
  // 空文件 = 有进程正在建锁（wx 与写入之间的空窗）：那是一把活锁，立即放回，不给第三者留空路径
  let size = -1;
  try {
    size = fs.statSync(claim).size;
  } catch { /* 认领件已不在：按陈锁往下走，下方的删除同样会落空 */ }
  if (size === 0) {
    restoreClaim(claim, file);
    return { outcome: 'live', owner: { pid: null } };
  }
  const claimed = readMutex(claim);
  if (mutexLooksLive(claimed, staleMs)) {
    restoreClaim(claim, file);
    return { outcome: 'live', owner: claimed };
  }
  try {
    fs.rmSync(claim, { force: true });
  } catch { /* 残片由下一次接管清扫 */ }
  return { outcome: 'won' };
}

/**
 * 把误抢的活锁放回原路径。放回必须成功：rename 原子覆盖，认领窗口（锁路径短暂空出）里钻进来的
 * 新锁被顶掉——被顶掉的一方是刚建锁的新来者，它会在建锁后的复查 / 快速续租期（头 0.5s 每 50ms
 * 一拍）立刻感知丢锁；而原属主早已复查过「我持有」，不能让它无声无息地丢锁。
 * @returns {boolean} 是否放回成功（放不回去只剩文件系统持续拒绝一种情况：此时旧属主同样靠
 *   心跳 / 围栏感知丢锁，同一时刻仍只有一个持有者）
 */
function restoreClaim(claim, file) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(claim, file);
      return true;
    } catch (e) {
      // win：目标被读句柄 / 杀软短暂占住时报 EPERM/EBUSY——退避重试
      if (attempt < RESTORE_RETRIES && e?.code !== 'ENOENT') {
        sleepSyncMs(RESTORE_RETRY_MS);
        continue;
      }
    }
    try {
      fs.rmSync(claim, { force: true });
    } catch { /* 残片由下一次接管清扫 */ }
    return false;
  }
}

/**
 * 建一把锁的句柄。同一个锁文件在一个进程里只应有一个句柄在持（同进程重入由调用方自己计数）。
 * @param file 锁文件绝对路径
 * @param {object} [opts]
 * @param {number} [opts.beatMs] 心跳间隔（缺省 15s）
 * @param {number} [opts.staleMs] 判陈阈值（缺省 60s）
 * @param {number} [opts.pollMs] 有界等待的轮询间隔
 * @param {'thread'|'timer'} [opts.driver] 心跳驱动（缺省 thread）
 * @param {number} [opts.maxTakeovers] 陈锁认领的最大尝试次数，超过返回 unremovable
 * @param {(previous: object|null) => void} [opts.onTakeover] 接管陈锁后的回调（打日志用）
 * @param {(reason: string) => void} [opts.onLost] 丢锁回调：reason = taken_over｜beat_failed
 */
export function createMutex(file, {
  beatMs = MUTEX_BEAT_MS,
  staleMs = MUTEX_STALE_MS,
  pollMs = MUTEX_POLL_MS,
  driver = 'thread',
  maxTakeovers = 2,
  onTakeover = null,
  onLost = null,
} = {}) {
  let held = false;
  let lost = false;
  let lostReason = null;
  let gen = 0; // 第几次持有：线程的丢锁回执带 gen，上一轮的迟到回执不误伤新一轮
  let timer = null;
  let inThread = false;
  let useTimer = driver === 'timer';
  let beatFailures = 0;
  const lostCallbacks = new Set(onLost ? [onLost] : []);

  const api = {};

  function stopTimer() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function startTimer() {
    stopTimer();
    const fast = Math.min(beatMs, SETTLE_BEAT_MS);
    if (beatMs <= fast) {
      timer = setInterval(() => api.beat(), beatMs);
      timer.unref(); // 不拖住进程退出
      return;
    }
    // 快速续租期（头 SETTLE_BEATS 拍加密）：并发接管全发生在刚拿到锁的这一小段里，丢锁要尽早被发现
    let settleLeft = SETTLE_BEATS;
    timer = setInterval(() => {
      if (--settleLeft <= 0) {
        stopTimer();
        timer = setInterval(() => api.beat(), beatMs);
        timer.unref();
        return;
      }
      api.beat();
    }, fast);
    timer.unref();
  }

  function onThreadMessage(msg) {
    if (msg?.type === 'lost') {
      // 回执送达时盘上可能已经变回自己的（误抢后放回）：以盘上为准
      if (msg.gen === gen && (msg.reason !== 'taken_over' || readMutex(file)?.pid !== process.pid)) markLost(msg.reason);
    } else if (msg?.type === 'demote' && held) {
      inThread = false;
      useTimer = true;
      startTimer();
    }
  }

  function stopHeartbeat() {
    stopTimer();
    if (inThread) {
      inThread = false;
      threadWatchers.delete(file);
      postToWorker({ op: 'unwatch', file });
      retireThreadIfIdle();
    }
  }

  function startHeartbeat() {
    if (useTimer) {
      startTimer();
      return;
    }
    const w = heartbeatThread();
    if (!w) {
      useTimer = true;
      startTimer();
      return;
    }
    threadWatchers.set(file, onThreadMessage);
    inThread = true;
    postToWorker({ op: 'watch', file, pid: process.pid, gen, beatMs });
  }

  function markLost(reason) {
    if (!held) return;
    held = false;
    lost = true;
    lostReason = reason;
    stopHeartbeat();
    heldMutexes.delete(api);
    for (const cb of lostCallbacks) {
      try {
        cb(reason);
      } catch (e) {
        console.error(`ERROR: 锁丢失回调抛错（${file}）: ${String(e?.message ?? e).trim()}`);
      }
    }
  }

  /** 一次完整的抢锁尝试（含陈锁接管的全部重试）。 */
  function attemptAcquire(info) {
    let tookOver = false;
    let claimedPrev = null; // 被本进程认领掉的那把陈锁的原属主信息
    let contended = false; // 本次尝试撞到过已有的锁（接管 / 与人竞争）：建锁后要做归属确认
    for (let claims = 0; ; ) {
      let fd = null;
      try {
        fd = fs.openSync(file, 'wx');
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
      if (fd !== null) {
        try {
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, ...info, beat: Date.now() }));
        } finally {
          fs.closeSync(fd);
        }
        // 有争夺才做归属确认：建锁的空窗 / 别人的认领窗口里，这把锁可能被 rename 走又放回（等得到），
        // 或被放回的旧锁顶掉（等不到）——确认不到就回到循环重试，绝不把短暂的假持有报给调用方
        if (contended && !confirmOwnership(file)) {
          if (claims >= maxTakeovers) return { held: false, owner: readMutex(file) ?? undefined };
          claims += 1;
          continue;
        }
        // 接管回调只在确认持有之后触发：认领了陈锁不等于拿到了锁（窗口里可能被别人抢先建锁）
        if (tookOver) onTakeover?.(claimedPrev);
        return { held: true, tookOver, previous: claimedPrev };
      }
      contended = true;
      const cur = readMutex(file);
      // 读不到是因为路径刚空出来（别的接管者认领走了陈锁 / 属主刚释放）：回去 wx 公平竞争，
      // 绝不按「坏锁 = 陈锁」去 rename——那会抢走新来者正在建的锁
      if (cur === null && !fs.existsSync(file)) continue;
      if (mutexLooksLive(cur, staleMs)) return { held: false, owner: cur };
      if (claims >= maxTakeovers) return { held: false, owner: cur ?? undefined, unremovable: true };
      claims += 1;
      const claim = claimStale(file, staleMs);
      if (claim.outcome === 'busy') {
        sleepSyncMs(CLAIM_RETRY_MS);
        continue;
      }
      if (claim.outcome === 'live') return { held: false, owner: claim.owner ?? cur };
      if (claim.outcome === 'won') {
        tookOver = true;
        claimedPrev = cur ?? claimedPrev;
      }
      // won / gone 都回到 wx：won 之后自己重建；gone = 被别的接管者认领或属主刚释放，读到的是赢家的活锁
    }
  }

  /** 发起一次抢锁（内部含陈锁接管重试）；成功即开始心跳。 */
  function take(info) {
    sweepClaims(file, staleMs);
    const r = attemptAcquire(info);
    if (r.held) {
      held = true;
      lost = false;
      lostReason = null;
      beatFailures = 0;
      gen += 1;
      heldMutexes.add(api);
      ensureExitHook();
      startHeartbeat();
    }
    return r;
  }

  function acquire({ info = {}, waitMs = 0, poll = pollMs, onPoll = null } = {}) {
    const startedAt = Date.now();
    for (;;) {
      const r = take(info);
      if (r.held || r.unremovable || waitMs <= 0) return { ...r, waitMs: Date.now() - startedAt };
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= waitMs) return { ...r, waitMs: elapsedMs };
      if (onPoll) onPoll({ owner: r.owner, elapsedMs });
      sleepSyncMs(Math.min(poll, waitMs - elapsedMs));
    }
  }

  async function acquireAsync(opts = {}) {
    const { waitMs = 0, poll = pollMs, onPoll = null } = opts;
    const startedAt = Date.now();
    for (;;) {
      const r = take(opts.info ?? {});
      if (r.held || r.unremovable || waitMs <= 0) return { ...r, waitMs: Date.now() - startedAt };
      const elapsedMs = Date.now() - startedAt;
      if (elapsedMs >= waitMs) return { ...r, waitMs: elapsedMs };
      if (onPoll) onPoll({ owner: r.owner, elapsedMs });
      await new Promise((resolve) => setTimeout(resolve, Math.min(poll, waitMs - elapsedMs)));
    }
  }

  Object.assign(api, {
    file,
    /**
     * 抢锁（同步；等待期间主线程冻结——本进程别的锁若用 timer 驱动会停心跳，thread 驱动不受影响）。
     * waitMs > 0 时对活锁有界等待（每轮 onPoll({ owner, elapsedMs })），到期返回 { held:false, owner }。
     * 成功返回 { held:true, tookOver, previous, waitMs }（previous = 接管时被顶掉的旧属主信息）；
     * 拿不到返回 { held:false, owner, unremovable?, waitMs }。
     */
    acquire,
    /** 抢锁（异步）：等待期间让出事件循环，本进程持有的其它锁（无论哪种驱动）心跳照走。 */
    acquireAsync,
    /** 只释放自己持有的锁；已被接管（锁文件里不是自己的 pid）时不动接管者的锁。幂等。 */
    release() {
      const wasHeld = held;
      held = false;
      stopHeartbeat();
      heldMutexes.delete(api);
      if (!wasHeld) return;
      try {
        if (readMutex(file)?.pid === process.pid) fs.rmSync(file, { force: true });
      } catch { /* 锁已不在 */ }
    },
    /** 手动续一拍（同步脚本长段落之后的即时续租）。返回是否续上；围栏请用 owned()。 */
    beat() {
      if (!held) return false;
      const r = beatLockfile(file, process.pid);
      if (r === 'ok') {
        beatFailures = 0;
        return true;
      }
      if (r === 'lost') {
        if (confirmDispossessed(file, process.pid)) markLost('taken_over');
      } else if (++beatFailures >= MUTEX_BEAT_FAILURES_MAX) {
        markLost('beat_failed'); // 心跳写失败不静默：连续写不进去按丢锁处理
      }
      return false;
    },
    /** 围栏：本进程此刻仍持有这把锁（以盘上锁文件为准，不依赖还没送达的心跳回执）。 */
    owned() {
      return held && !lost && readMutex(file)?.pid === process.pid;
    },
    isHeld: () => held,
    isLost: () => lost,
    lostReason: () => lostReason,
    /** 追加丢锁回调（可在 acquire 之后注册）。 */
    onLost(cb) {
      if (cb) lostCallbacks.add(cb);
    },
  });
  return api;
}
