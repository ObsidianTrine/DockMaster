// events.mjs — orchestrator 事件日志（append-only JSONL）。
// 一份 events.jsonl 同时服务三个用途：崩溃恢复（重建上下文）、成本核算
// （budget_snapshot 累计）、Phase 3 质量漂移统计。设计见 docs 5.4。

import fs from 'node:fs';
import path from 'node:path';
import { logsDir } from './paths.mjs';
import { redactDeep } from '../lib/redact.mjs';

/** ISO8601 带本地时区（如 2026-10-01T14:30:00.123+08:00），比 UTC Z 更贴合人读。 */
export function toIsoLocal(d = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const oh = pad(Math.floor(Math.abs(off) / 60));
  const om = pad(Math.abs(off) % 60);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${oh}:${om}`
  );
}

export function logDir(repoRoot, taskId) {
  return path.join(logsDir(repoRoot), taskId);
}

function eventsFile(dir) {
  return path.join(dir, 'events.jsonl');
}

// ---------------------------------------------------------------------------
// 账本完整性：断尾修复、持久化、跨进程 seq 对齐（读侧 loadLedger 与写侧 appendEvent 共用）
// ---------------------------------------------------------------------------
// 事件账是崩溃恢复的事实源，而「崩溃」恰恰发生在写入途中：进程被杀 / 断电会留下一个没有换行的
// 末行。旧实现读侧只是跳过它、写侧照常续写——下一条事件就粘在半行后面一起变得无法解析，丢的
// 可能正是 worker_spawned 的 pid。这里两头都守：
//   · 读侧（loadLedger）：末行是完整 JSON 对象 → 补一个换行保留；是半行 → 截断到最后一个换行
//     （整个文件只有半行则清空）。修复失败不抛——只读文件系统上的 status / stats 必须照常出结果，
//     返回值始终是「修复后的视图」。
//   · 写侧（appendEvent）：每次追加前比对盘上文件大小，与缓存不一致（别的进程写过）就从盘上
//     重新对齐到全账最大 seq；半行没修掉（可能是别的进程正写到一半）就先补一个换行封口——
//     新事件永不粘在半行上。

/** 半行比这更年轻就不截断：可能只是别的进程正写到一半（一次追加是单次 write，毫秒级完成）。 */
const TAIL_REPAIR_GRACE_MS = 2_000;

/**
 * 免 fsync 的事件类型：逐工具调用一条的高频流水，丢了不影响任何计数或状态迁移。其余类型
 * （计数器类 / 状态迁移类 / 会话边界的 budget_snapshot 等）写后一律 fsync——白名单式「关键
 * 集合」会在新增关键类型时漏登记，默认持久更稳。取舍依据：macOS 的 fsync 是 F_FULLFSYNC，
 * 实测约 19ms/次，逐事件 fsync 会把事件密集的会话与测试套件明显拖慢；而真正高频的只有 worker_turn。
 */
export const EVENT_FSYNC_SKIP = new Set(['worker_turn']);

function statOrNull(f) {
  try {
    return fs.statSync(f);
  } catch {
    return null;
  }
}

function parseLines(text) {
  const events = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // 半行/损坏行：只可能是崩溃残留的最后一行，忽略
    }
  }
  return events;
}

/** 全账最大 seq：历史账里若已有回跳 / 重复，只有从最大值续才不会撞号。 */
function maxSeqOf(events) {
  let max = 0;
  for (const e of events) if (Number.isInteger(e?.seq) && e.seq > max) max = e.seq;
  return max;
}

/**
 * 读账本并修断尾。返回修复后的视图 { events, seq, size, endsWithNewline }：size 是盘上字节数，
 * endsWithNewline=false 表示末尾的半行没能修掉（写侧据此先补换行）。
 */
function loadLedger(f) {
  let st = statOrNull(f);
  if (!st) return { events: [], seq: 0, size: 0, endsWithNewline: true };
  let text;
  try {
    text = fs.readFileSync(f, 'utf8');
  } catch {
    return { events: [], seq: 0, size: st.size, endsWithNewline: true };
  }
  if (text.endsWith('\n')) {
    const events = parseLines(text);
    return { events, seq: maxSeqOf(events), size: st.size, endsWithNewline: true };
  }
  const cut = text.lastIndexOf('\n') + 1;
  const head = text.slice(0, cut);
  const tail = text.slice(cut);
  let complete = false;
  try {
    const v = JSON.parse(tail);
    complete = v !== null && typeof v === 'object';
  } catch { /* 半行 */ }
  const freshWrite = Date.now() - st.mtimeMs < TAIL_REPAIR_GRACE_MS;
  // endsWithNewline=false = 末尾的半行还在盘上（没修掉）；写侧见到它就先补换行封口
  let endsWithNewline = false;
  if (complete) {
    // 末行完整、只缺换行：补一个换行保留。并发下也安全——多出来的空行读侧会忽略
    try {
      fs.appendFileSync(f, '\n');
      endsWithNewline = true;
    } catch { /* 只读场景：视图照常返回 */ }
  } else if (!freshWrite) {
    try {
      fs.truncateSync(f, Buffer.byteLength(head));
      endsWithNewline = true;
    } catch { /* 只读场景：视图照常返回 */ }
  }
  // else：刚写不久的半行，可能是别的进程正写到一半——不动盘，只在视图里忽略它
  const events = parseLines(complete ? `${text}\n` : head);
  const after = statOrNull(f) ?? st;
  return { events, seq: maxSeqOf(events), size: after.size, endsWithNewline };
}

/** 读取全部事件（容错：进程被杀可能留下最后半行——顺手修复，见 loadLedger）。 */
export function readEvents(dir) {
  return loadLedger(eventsFile(dir)).events;
}

/** 账本当前最大 seq（无账 / 无合法 seq 返回 0）。 */
export function lastSeq(dir) {
  return loadLedger(eventsFile(dir)).seq;
}

// appendEvent 的 seq 缓存（agents-hygiene-batch）：worker 每 turn 两条事件、长任务累计数百条，
// 逐条经 lastSeq 全文件重读重解析是 O(n²) 写放大。进程内缓存 { seq, size, endsWithNewline }：
// 盘上大小与缓存一致 = 没有别的进程写过，直接自增；不一致才落盘重新对齐——读侧 lastSeq /
// readEvents 保持全量读（崩溃恢复语义不变）。task-lock 接管陈锁时经 invalidateSeqCache 清一次
// 对应目录的缓存。
const seqCache = new Map();

/** 清除目录的 seq 缓存：下一次 appendEvent 重新从盘上对齐真实 seq（task-lock 接管陈锁时调用）。 */
export function invalidateSeqCache(dir) {
  seqCache.delete(dir);
}

let fsyncWarned = false;

/**
 * 追加即落盘：单次 write 写完一整行，再按类型决定是否 fsync。不缓存 fd：open / close 合计不到
 * 0.2ms（fsync 才是大头），而长期持有的 fd 在 Windows 上会让刚写过的目录进入 delete-pending
 * （测试与归档清理删不掉目录），账本被移走后还会续写到旧 inode。
 */
function writeEvent(f, data, type) {
  const buf = Buffer.from(data, 'utf8');
  const fd = fs.openSync(f, 'a');
  try {
    // 常规文件一次写完；万一短写就续写到底，绝不主动留下半行
    for (let off = 0; off < buf.length;) {
      const n = fs.writeSync(fd, buf, off, buf.length - off);
      if (n <= 0) break;
      off += n;
    }
    if (!EVENT_FSYNC_SKIP.has(type)) {
      try {
        fs.fsyncSync(fd);
      } catch (e) {
        // 事件已进页缓存、本进程与进程崩溃后都读得到，只是断电可能丢：降级为告警，不让闭环崩
        if (!fsyncWarned) {
          fsyncWarned = true;
          console.error(`WARNING: 事件账 fsync 失败（已写入，断电可能丢失）: ${String(e?.message ?? e).trim()}`);
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
}

// 故障注入钩子（仅测试用，不属于任何运行期配置）：ORCH_MOCK_FAULT_AFTER_EVENT="<type>#<n>#<exitCode>"
// 存在时，本进程写完第 n 条该类型事件后立即 process.exit(exitCode)——给崩溃恢复类测试制造
// 「事件刚落盘进程就死」的现场。不设时只多一次 process.env 属性读取，零行为变化。
const faultCounts = new Map();

function faultHook(type) {
  const spec = process.env.ORCH_MOCK_FAULT_AFTER_EVENT;
  if (!spec) return;
  const [wantType, nRaw, codeRaw] = spec.split('#');
  if (wantType !== type) return;
  const n = Number.parseInt(nRaw, 10);
  const code = Number.parseInt(codeRaw, 10);
  if (!Number.isInteger(n) || n < 1 || !Number.isInteger(code)) return;
  const seen = (faultCounts.get(type) ?? 0) + 1;
  faultCounts.set(type, seen);
  if (seen === n) process.exit(code);
}

/**
 * 追加一个事件（seq 自动递增；同步 append 一整行，避免交错）。seq 跨进程**尽力**单调：
 * 以盘上文件大小探知别的进程写过，写过就对齐到全账最大 seq 再续。如实记（2026-12 独立审查）：
 * 两个进程在同一瞬间双双 miss 缓存仍会各取同一 max seq——毫秒级重号窗口存在；闭环的
 * 单驱动者约束（任务锁）把实际写者收敛为单进程，并行短窗口写者（follow/orphan-heal/
 * sweep）只影响观测排序，不影响崩溃恢复语义。
 */
export function appendEvent(dir, type, fields = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const f = eventsFile(dir);
  let view = seqCache.get(dir);
  if (view) {
    const st = statOrNull(f);
    if (!st || st.size !== view.size) view = undefined; // 别的进程写过（或账本被移走）：落盘重新对齐
  }
  if (!view) {
    const ledger = loadLedger(f);
    view = { seq: ledger.seq, size: ledger.size, endsWithNewline: ledger.endsWithNewline };
  }
  const seq = view.seq + 1;
  // 事件账是凭据的潜在落点（stderr 尾巴、失败原因常带命令与报错原文）——字符串值统一脱敏
  const event = { ts: toIsoLocal(), seq, type, ...redactDeep(fields) };
  const body = JSON.stringify(event) + '\n';
  // 末尾的半行没修掉（可能是别的进程正写到一半）：先补一个换行把它封口，新事件绝不粘在半行上
  const data = view.endsWithNewline ? body : `\n${body}`;
  writeEvent(f, data, type);
  seqCache.set(dir, { seq, size: view.size + Buffer.byteLength(data), endsWithNewline: true });
  faultHook(type);
  return event;
}

/** 生成人类可读的时间线（status/logs 命令用）。 */
export function formatTimeline(events) {
  return events
    .map((e) => {
      const extra = Object.entries(e)
        .filter(([k]) => !['ts', 'seq', 'type'].includes(k))
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
        .join(' ');
      return `${e.seq}  ${e.ts}  ${e.type}${extra ? '  ' + extra : ''}`;
    })
    .join('\n');
}

// ---------------------------------------------------------------------------
// 读侧事件折叠（批处理）：events.jsonl 本身 append-only 不动，只折叠读视图
// ---------------------------------------------------------------------------

/** 默认折叠的高频噪音型：逐 turn 两条（流式后端每个工具调用各一条），读侧只需要
 *  「发生过 N 次 + 最后一条长什么样」。其余类型不折叠——attempt/reason 等业务字段
 *  逐条都有信息量，折叠反而丢上下文。 */
export const COALESCE_TYPES = ['worker_turn', 'budget_snapshot'];

/**
 * 连续同型事件折叠成事件形状的视图对象（ts 取末条、附 count / first_ts），供
 * formatTimeline / watchdogTimelineSummary 等既有格式化器直接消费。只折叠 types
 * 白名单内的连续段；非白名单事件原样透传（视图返回原事件对象）。maxEntries 对
 * 折叠后的视图做尾部截取（控制在读侧 prompt 预算内）。
 */
export function coalesceEvents(events, { types = COALESCE_TYPES, maxEntries = Infinity } = {}) {
  const set = new Set(types);
  const groups = [];
  for (const e of events ?? []) {
    const prev = groups[groups.length - 1];
    if (prev && prev.type === e.type && set.has(e.type)) {
      prev.count += 1;
      prev.lastTs = e.ts ?? prev.lastTs;
      prev.sample = e;
    } else {
      groups.push({ type: e?.type ?? 'unknown', count: 1, firstTs: e.ts, lastTs: e.ts, sample: e });
    }
  }
  const view = groups.map((g) => {
    if (g.count === 1) return g.sample;
    const { seq, ...rest } = g.sample ?? {};
    return { ts: g.lastTs, seq, type: g.type, count: g.count, first_ts: g.firstTs, ...rest };
  });
  return view.length > maxEntries ? view.slice(-maxEntries) : view;
}

// ---------------------------------------------------------------------------
// follow-up inbox（订阅直通）：运行中任务的中途补充指令
// ---------------------------------------------------------------------------

function inboxFile(dir) {
  return path.join(dir, 'inbox.md');
}

/** 追加一条补充指令（`## <ts>` 分段；append 单次写，与 events.jsonl 同样的原子性假设）。 */
export function appendInbox(dir, text, ts = toIsoLocal()) {
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(inboxFile(dir), `\n## ${ts}\n${String(text).trimEnd()}\n`);
}

/**
 * 读 inbox 条目（[{ts, text}]），按 `## ` 分段解析；无头的裸内容（手写 inbox）视作
 * 单条匿名条目。尾部截取：条数与总字符双上限——注入段拼在 prompt 尾部，zcode argv
 * 30000 字符上限的预算要留给任务本体。
 */
export function readInbox(dir, { maxEntries = 20, maxChars = 4000 } = {}) {
  const f = inboxFile(dir);
  if (!fs.existsSync(f)) return [];
  const entries = [];
  let cur = null;
  for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
    if (line.startsWith('## ')) {
      if (cur) entries.push(cur);
      cur = { ts: line.slice(3).trim(), text: [] };
    } else if (cur) {
      cur.text.push(line);
    } else if (line.trim()) {
      cur = { ts: '', text: [line] };
    }
  }
  if (cur) entries.push(cur);
  const norm = entries.map((e) => ({ ts: e.ts, text: e.text.join('\n').trim() })).filter((e) => e.text);
  let tail = norm.slice(-maxEntries);
  let total = tail.reduce((n, e) => n + e.text.length, 0);
  while (tail.length > 1 && total > maxChars) {
    total -= tail[0].text.length;
    tail = tail.slice(1);
  }
  return tail;
}
