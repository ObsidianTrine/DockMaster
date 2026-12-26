// stop.mjs — 急停（T-5 + B1 运行时安全卡）：单卡/全局两级闸文件 + 不依赖信号的轮询通路。
//
// 背景：此前只有 .watch-stop / .sail-stop / .vts-stop 三个按命令的全局文件，单卡跑飞只能
// 等预算熔断或 Ctrl-C 连坐整个调度器；run/drain 被信号/OOM 杀掉后 detached worker 不受影响
// 继续烧 token。本模块提供：
//   · 闸文件（均在 state/，不入库）：单卡 state/.stop-<task-id>、全局 state/.stop。
//     不变量：**全局闸存在 ⇒ 引擎不派发任何 worker**（run/drain/watch/sail/nightly/
//     scan --run/autoresume 全部在派发点检查；显式人工 run 也先 --clear 再 run）。
//   · createStopWatcher：unref 的轮询（缺省 5s；测试经 ORCH_MOCK_STOP_POLL_MS 收缩），
//     发现闸文件即触发一次 onStop——不经信号，Windows（process.kill 到非自己进程是
//     强制终止、跑不了信号处理）同样可用，是急停的**主通路**；信号只是 POSIX 增强。
//   · installRunSignalHandlers：SIGINT/SIGTERM/SIGHUP（win32 另加 SIGBREAK）→ onSignal，
//     返回还原函数。收到信号后由调用方 killTree 在跑进程树并收敛落位——父进程被信号
//     结束时 worker 不成孤儿。
// 闸文件与既有 .watch-stop 等按命令停止文件并存，全局闸优先（watch/sail 各自的循环
// 同时看两把闸，全局闸命中即停）。
//
// 零第三方依赖；纯 Node 标准库。模块级可变状态：无。

import fs from 'node:fs';
import path from 'node:path';
import { statePath } from './paths.mjs';
import { toIsoLocal } from './events.mjs';

/** 单卡急停闸：state/.stop-<task-id>。 */
export const taskStopGatePath = (repoRoot, taskId) => statePath(repoRoot, `.stop-${taskId}`);

/** 全局急停闸：state/.stop。 */
export const globalStopGatePath = (repoRoot) => statePath(repoRoot, '.stop');

/**
 * 写急停闸（幂等）：内容 JSON { ts, pid } 留痕（谁在何时落的闸）；写失败（state/ 未建等）
 * 由调用方兜底——先 mkdir 再写。返回闸路径。
 */
export function writeStopGate(file, pid = process.pid) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ ts: toIsoLocal(), pid }, null, 2)}\n`);
  return file;
}

/** 解除急停闸（幂等，不存在不报错）。返回是否真的删了文件。 */
export function clearStopGate(file) {
  try {
    fs.rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 读急停闸状态：'task' | 'global' | null（单卡闸优先——更具体的意图优先报告）。 */
export function readStopGate(repoRoot, taskId) {
  if (fs.existsSync(taskStopGatePath(repoRoot, taskId))) return 'task';
  if (fs.existsSync(globalStopGatePath(repoRoot))) return 'global';
  return null;
}

/**
 * 急停闸轮询器（cmdRun 用）：每 intervalMs 查一次单卡/全局闸，命中即触发一次 onStop(kind)
 * （'task' | 'global'）并自停——重复触发由调用方的 interrupted 锁存兜底，这里也防重入。
 * interval unref：不拖进程退出。返回 { stop() } 供调用方 finally 清理。
 */
export function createStopWatcher({ repoRoot, taskId, intervalMs = 5000, onStop }) {
  let stopped = false;
  const single = taskStopGatePath(repoRoot, taskId);
  const global = globalStopGatePath(repoRoot);
  const timer = setInterval(() => {
    if (stopped) return;
    let kind = null;
    try {
      if (fs.existsSync(single)) kind = 'task';
      else if (fs.existsSync(global)) kind = 'global';
    } catch { /* 盘上查不到按无闸处理，下一拍再查 */ }
    if (!kind) return;
    stopped = true;
    clearInterval(timer);
    try {
      onStop(kind);
    } catch { /* 回调异常不影响 watcher 收摊；调用方收敛点另有同步闸检查 */ }
  }, Math.max(100, intervalMs));
  timer.unref?.();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}

/**
 * run 闭环信号接线：SIGINT / SIGTERM / SIGHUP（win32 另加 SIGBREAK）→ onSignal(signal)。
 * Windows 上 process.kill 对非自己进程是强制终止、没有协作式信号处理——所以这只是
 * POSIX 增强，主通路是 createStopWatcher 的闸文件轮询（三平台一致）。
 * 返回还原函数（cmdRun finally 调，恢复缺省信号语义，不留跨任务监听）。
 */
export function installRunSignalHandlers({ onSignal }) {
  const signals = process.platform === 'win32'
    ? ['SIGINT', 'SIGTERM', 'SIGBREAK']
    : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  const installed = [];
  for (const sig of signals) {
    const h = () => {
      try {
        onSignal(sig);
      } catch { /* 信号回调异常不得让进程带着默认语义外的状态崩 */ }
    };
    try {
      process.on(sig, h);
      installed.push([sig, h]);
    } catch { /* 个别信号平台不可监听：跳过（闸文件通路仍在） */ }
  }
  return () => {
    for (const [sig, h] of installed) {
      try {
        process.removeListener(sig, h);
      } catch { /* 还原失败无害 */ }
    }
  };
}
