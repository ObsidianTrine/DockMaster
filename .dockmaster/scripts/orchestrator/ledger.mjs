// ledger.mjs — 全局日预算闸（T-6 / B2 运行时安全卡）：无人值守的总额天花板。
//
// 背景：per-task 预算硬顶齐备（turns / 可计费 token / wall / 迭代），但 watch 缺省 ∞ 周期、
// drain/sail 无总额上限——无人值守跑一周，总量无天花板。本模块提供：
//   · dayUsage：按本地日历日汇总全部任务事件账里的可计费 token（budget_snapshot；
//     旧事件退化 tokens_in——缓存读计入，读数偏保守 = 更早触闸，与熔断「不放松」同方向）。
//     只扫「今天动过」的任务目录（events.jsonl mtime ≥ 本地日零点——账本 append-only，
//     mtime 早于零点不可能有今日采样）+ 进程内缓存（mtime+size 未变不重读）：
//     drain/watch 每次派发决策都查，不能全量读历史。
//   · budgetGate（async）/ budgetGateSync：软闸判定——超限只停**新派发**（在途继续），
//     发一次通知、写 fleet 事件 budget_gate（按日去重）。成本口径三通道：
//       ① 网关实测（measureFuel，今日窗口）→
//       ② 事件账 token × 价目粗估（价目缓存 blendedPricePerMillion；事件无模型归属，
//          只做粗估，方向偏保守）→
//       ③ 都不可测：只配了 dailyCostUsd 而量不出 = **fail-closed 停新派发**（不变量
//          「配置了每日上限就一定量得出、量不出就停」）；配了 dailyTokensBillable 则
//          以 token 为准（token 账永远可读，不 fail-closed）。
//   · budgetGateSync：同步派发点（autoResumePass / orphanHealPass 的 spawnSync resume）
//     用——token 闸同步可判；成本闸取 30s 内的 async 判定缓存，无新鲜缓存即 fail-closed
//     （async 调用方都在紧邻的派发前跑过 budgetGate，正常路径缓存常新鲜）。
//
// 零第三方依赖；纯 Node 标准库。模块级可变状态：事件缓存与闸缓存（resetBudgetGateCache
// 供测试清）。

import fs from 'node:fs';
import path from 'node:path';

import { logsDir, statePath } from './paths.mjs';
import { readEvents } from './events.mjs';
import { measureFuel, readPricingTable, blendedPricePerMillion } from './cost.mjs';
import { appendFleetEvent } from './weather.mjs';
import { notify, orchWebhookEnvs } from './notify.mjs';
import { displayProjectName } from '../workflow-config.mjs';

/** 本地日历日键（YYYY-MM-DD）。 */
export function localDayKey(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 本地日零点（ms）。 */
function localDayStartMs(ms = Date.now()) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

// 进程内事件缓存：taskDir → { mtimeMs, size, events }（mtime+size 未变直接复用）。
const eventsCache = new Map();

function readTaskEventsCached(dir) {
  let st;
  try {
    st = fs.statSync(path.join(dir, 'events.jsonl'));
  } catch {
    return [];
  }
  const hit = eventsCache.get(dir);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.events;
  const events = readEvents(dir);
  eventsCache.set(dir, { mtimeMs: st.mtimeMs, size: st.size, events });
  return events;
}

/** 清进程内缓存（测试隔离用）。 */
export function resetBudgetGateCache() {
  eventsCache.clear();
  gateCache.clear();
}

/**
 * 一串事件里的窗口可计费 token（[startMs, endMs] 内的 budget_snapshot 采样增量游走）：
 * budget_snapshot 是「本 run 进程内累计值」——同进程内递增取差值；跌破前值 = 新 run 进程
 * （resume 预算归零）重新起表，当前值全记。首采样恰含窗口前的累计（昨夜跨零点续跑）由
 * last 游标吸收（与零点前的最后一条采样做差），不重复计入。
 */
export function windowTokensBillable(events, startMs, endMs) {
  let total = 0;
  let last = null;
  for (const e of Array.isArray(events) ? events : []) {
    if (e?.type !== 'budget_snapshot') continue;
    const ts = Date.parse(String(e.ts ?? ''));
    if (!Number.isFinite(ts) || ts < startMs || ts > endMs) continue;
    const v = Number.isFinite(e.tokens_billable) ? e.tokens_billable : Number.isFinite(e.tokens_in) ? e.tokens_in : 0;
    if (last === null || v < last) {
      total += v; // 新进程起表（或首采样）：当前值全记
      last = v;
    } else if (v > last) {
      total += v - last;
      last = v;
    }
  }
  return total;
}

/**
 * 全任务日账汇总。返回 { day, tokensBillable, costUsd: null, costVia: null, tasks }——
 * costUsd 留空由 budgetGate 的三通道判定回填（需要 async 的网关实测，这里只做 token 账）。
 */
export function dayUsage(repoRoot, { now = Date.now() } = {}) {
  const day = localDayKey(now);
  const dayStart = localDayStartMs(now);
  const root = logsDir(repoRoot);
  let ids = [];
  try {
    ids = fs.readdirSync(root).filter((n) => {
      if (n.startsWith('.')) return false;
      try {
        return fs.statSync(path.join(root, n)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    ids = []; // logs/ 不存在 = 零用量
  }
  const tasks = [];
  let tokensBillable = 0;
  for (const id of ids) {
    const dir = path.join(root, id);
    let mtime = 0;
    try {
      mtime = fs.statSync(path.join(dir, 'events.jsonl')).mtimeMs;
    } catch {
      continue; // 没有 events.jsonl 的目录（sail 报告等）不参与
    }
    if (mtime < dayStart) continue; // 今天没动过：不可能有今日采样（append-only）
    const tokens = windowTokensBillable(readTaskEventsCached(dir), dayStart, now);
    if (tokens > 0) {
      tasks.push({ id, tokens });
      tokensBillable += tokens;
    }
  }
  return { day, tokensBillable, costUsd: null, costVia: null, tasks };
}

/** 生效的日上限（非法/缺省 = null = 不设上限；非法值告警归 workflow-config 的 resolver）。 */
export function dailyLimitsOf(cfg) {
  const tok = cfg?.budget?.dailyTokensBillable;
  const usd = cfg?.budget?.dailyCostUsd;
  return {
    dailyTokensBillable: Number.isFinite(tok) && tok > 0 ? tok : null,
    dailyCostUsd: Number.isFinite(usd) && usd > 0 ? usd : null,
  };
}

/**
 * 事件账成本估算（网关实测不可得时的回落通道）：[startMs, endMs] 窗口内事件账可计费
 * token × 价目缓存粗混合价。价目缺失 = 不可估（ok:false）——调用方按 fail-closed 处置。
 */
export function estimateCostUsdFromEvents(repoRoot, { startMs, endMs = Date.now() } = {}) {
  const price = blendedPricePerMillion(readPricingTable(repoRoot));
  if (!Number.isFinite(price)) {
    return { ok: false, reason: '无价目表（网关价目缓存缺失，gatewayAdmin 未开启或从未取过价）——事件账成本不可估' };
  }
  const tokens = windowTokens(repoRoot, startMs, endMs);
  return { ok: true, usd: (tokens / 1e6) * price, tokens, via: 'events-estimate', pricePerMillion: price };
}

/** 窗口内全任务事件账可计费 token（mtime 预筛窗口起点，同 dayUsage 的目录游走）。 */
function windowTokens(repoRoot, startMs, endMs) {
  const root = logsDir(repoRoot);
  let ids = [];
  try {
    ids = fs.readdirSync(root).filter((n) => {
      if (n.startsWith('.')) return false;
      try {
        return fs.statSync(path.join(root, n)).isDirectory();
      } catch {
        return false;
      }
    });
  } catch {
    return 0;
  }
  let total = 0;
  for (const id of ids) {
    const dir = path.join(root, id);
    let mtime = 0;
    try {
      mtime = fs.statSync(path.join(dir, 'events.jsonl')).mtimeMs;
    } catch {
      continue;
    }
    if (mtime < startMs) continue;
    total += windowTokensBillable(readTaskEventsCached(dir), startMs, endMs);
  }
  return total;
}

// 闸判定缓存（按 repoRoot）：async budgetGate 的判定 30s 内复用——派发点高频调用，
// 网关实测不能每次全量触达；sync 派发点（budgetGateSync）也吃这份缓存。
const GATE_CACHE_MS = 30_000;
const gateCache = new Map();

function usageView(usage, costUsd, costVia) {
  return { ...usage, costUsd: costUsd ?? null, costVia: costVia ?? null };
}

/**
 * 全局日预算软闸（async）：超限只停**新派发**（在途继续）——调用方按 ok=false 停止派发
 * 并落日志/通知（本函数已带按日去重的通知 + fleet 事件）。返回
 * { ok, reason, usage, limits, day }。
 * 三通道成本口径见模块头注；量不出且只配了成本上限 = fail-closed。
 */
export async function budgetGate(repoRoot, cfg, { now = Date.now(), force = false } = {}) {
  const limits = dailyLimitsOf(cfg);
  if (limits.dailyTokensBillable == null && limits.dailyCostUsd == null) {
    return { ok: true, reason: null, usage: dayUsage(repoRoot, { now }), limits, day: localDayKey(now) };
  }
  const cached = gateCache.get(repoRoot);
  if (!force && cached && now - cached.at < GATE_CACHE_MS) return cached.verdict;
  const usage = dayUsage(repoRoot, { now });
  const verdict = { ok: true, reason: null, usage: usageView(usage), limits, day: usage.day };
  // token 闸：事件账永远可读——量得出，正常比较
  if (limits.dailyTokensBillable != null && usage.tokensBillable >= limits.dailyTokensBillable) {
    verdict.ok = false;
    verdict.reason = `日 token 上限已达：${usage.tokensBillable} / ${limits.dailyTokensBillable} 可计费 tokens`;
  }
  // 成本闸：网关实测 → 事件账×价目估算 → 都不可测 fail-closed（有 token 上限则以 token 为准）
  if (limits.dailyCostUsd != null) {
    const dayStart = localDayStartMs(now);
    const fuel = await measureFuel(repoRoot, cfg, { start: dayStart, end: now }).catch((e) => ({ measured: false, reason: String(e?.message ?? e) }));
    let usd = fuel.measured ? fuel.usd : null;
    let via = fuel.measured ? 'gateway' : null;
    let costNote = fuel.measured ? null : String(fuel.reason ?? '');
    if (usd == null) {
      const est = estimateCostUsdFromEvents(repoRoot, { startMs: dayStart, endMs: now });
      if (est.ok) {
        usd = est.usd;
        via = est.via;
        costNote = `事件账估算（粗混合价 ${est.pricePerMillion?.toFixed?.(2)} USD/M tokens）`;
      } else {
        costNote = est.reason;
      }
    }
    verdict.usage.costUsd = usd;
    verdict.usage.costVia = via;
    if (usd != null) {
      if (usd >= limits.dailyCostUsd && verdict.ok) {
        verdict.ok = false;
        verdict.reason = `日成本上限已达：${usd.toFixed(4)} / ${limits.dailyCostUsd} USD（${via === 'gateway' ? '网关实测' : '事件账估算'}）`;
      }
    } else if (limits.dailyTokensBillable == null) {
      // 不变量：配置了每日上限就一定量得出、量不出就停——只配了成本上限而完全无法计量
      verdict.ok = false;
      verdict.reason = `日成本上限 ${limits.dailyCostUsd} USD 已配置但今日成本不可测（${costNote ?? '实测与估算均不可得'}）——fail-closed 停新派发`;
    } else if (verdict.ok) {
      verdict.costNote = `成本不可测（${costNote ?? ''}）——按 dailyTokensBillable 口径执行（今日 ${usage.tokensBillable} tokens）`;
    }
  }
  gateCache.set(repoRoot, { at: now, verdict });
  if (!verdict.ok) announceBudgetGate(repoRoot, cfg, verdict);
  return verdict;
}

/**
 * 同步派发点的闸判定（autoResumePass / orphanHealPass 的 spawnSync resume 前用）：
 * token 闸同步可判；成本闸取 30s 内的 async 判定缓存——无新鲜缓存且配了成本上限 =
 * fail-closed（async 调用方都在紧邻的派发前跑过 budgetGate，正常路径缓存常新鲜；
 * 直接调用而未经 async 判定时按保守方向停，宁停勿烧）。
 */
export function budgetGateSync(repoRoot, cfg, { now = Date.now() } = {}) {
  const limits = dailyLimitsOf(cfg);
  if (limits.dailyTokensBillable == null && limits.dailyCostUsd == null) {
    return { ok: true, reason: null, usage: dayUsage(repoRoot, { now }), limits, day: localDayKey(now) };
  }
  const usage = dayUsage(repoRoot, { now });
  if (limits.dailyTokensBillable != null && usage.tokensBillable >= limits.dailyTokensBillable) {
    return { ok: false, reason: `日 token 上限已达：${usage.tokensBillable} / ${limits.dailyTokensBillable} 可计费 tokens`, usage: usageView(usage), limits, day: usage.day };
  }
  if (limits.dailyCostUsd == null) {
    return { ok: true, reason: null, usage: usageView(usage), limits, day: usage.day };
  }
  const cached = gateCache.get(repoRoot);
  if (cached && now - cached.at < GATE_CACHE_MS && cached.verdict.limits?.dailyCostUsd === limits.dailyCostUsd) {
    return cached.verdict;
  }
  return {
    ok: false,
    reason: `日成本上限 ${limits.dailyCostUsd} USD 已配置且当前无新鲜计量（30s 内无 async budgetGate 判定）——fail-closed 停新派发`,
    usage: usageView(usage),
    limits,
    day: usage.day,
  };
}

/** 超限的按日去重通报：写 state/logs/budget-gate.json 标记 + fleet 事件 budget_gate + 通知（尽力而为）。 */
function announceBudgetGate(repoRoot, cfg, verdict) {
  try {
    const markerFile = statePath(repoRoot, 'logs', 'budget-gate.json');
    let prev = null;
    try {
      prev = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    } catch { /* 无标记 = 今日未通报过 */ }
    if (prev?.day === verdict.day) return;
    fs.mkdirSync(path.dirname(markerFile), { recursive: true });
    fs.writeFileSync(markerFile, `${JSON.stringify({ day: verdict.day, at: new Date().toISOString(), reason: verdict.reason }, null, 2)}\n`);
    try {
      appendFleetEvent(repoRoot, 'budget_gate', { day: verdict.day, reason: String(verdict.reason).slice(0, 300), tokens_billable: verdict.usage.tokensBillable, cost_usd: verdict.usage.costUsd });
    } catch { /* fleet 留痕失败不阻断 */ }
    void notify({
      title: `${displayProjectName(cfg.projectName ?? '')} 每日预算闸`,
      body: `${verdict.reason}——只停新派发，在途任务继续；次日自动恢复（或调整 workflow.json budget.daily* 配置）。`,
      webhookEnvs: orchWebhookEnvs(repoRoot),
    }).catch(() => { /* 通知失败不阻断 */ });
  } catch { /* 通报是尽力而为 */ }
}
