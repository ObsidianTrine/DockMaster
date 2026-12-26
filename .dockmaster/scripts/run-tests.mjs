#!/usr/bin/env node
// run-tests.mjs — 引擎自测入口（零依赖）：node .dockmaster/scripts/run-tests.mjs
// 收集 .dockmaster/tests/*.test.mjs 交给 node:test；不依赖 vitest/jest 等第三方框架。
//
// --coverage — 跨进程覆盖率并集（p0-invariant-tests 卡 E4）：给整棵测试子进程树设
//   NODE_V8_COVERAGE（node --test 与它派生的一切子进程——临时港里的 orchestrator、真实后端
//   契约桩——逐进程落 V8 JSON），结束后按引擎源文件（scripts/**、hooks/**）合并。测试跑的是
//   引擎的临时副本，路径按「/.dockmaster/ 之后的部分」折算回仓内源码。行覆盖剔除空行与纯
//   注释行（模板字面量/字符串内容按可执行近似——V8 不区分数据行，误差方向是略微低估覆盖）。
//   此前只透传 --experimental-test-coverage（仅主进程，函数覆盖 15%）与跨进程实测严重失真。
// --check — 与基线 .dockmaster/project/coverage-baseline.json 比较：总行覆盖或总函数覆盖
//   低于基线（0.5 个百分点容差）即退出非零并打印下降最多的文件（只升不降的棘轮）。
// --update-baseline — 重写基线（有意接受新水平时人工调用，diff 里可见水平变化）。
//   --check / --update-baseline 隐含 --coverage。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const testsDir = path.join(HERE, '..', 'tests');
const BASELINE_FILE = path.join(REPO, '.dockmaster', 'project', 'coverage-baseline.json');
const TOLERANCE_PCT = 0.5; // 总覆盖棘轮容差（个百分点）：吸收时序敏感用例的逐行抖动

let files;
try {
  files = fs.readdirSync(testsDir).filter((n) => n.endsWith('.test.mjs')).map((n) => path.join(testsDir, n)).sort();
} catch {
  console.error(`✗ 未找到测试目录 ${testsDir}`);
  process.exit(1);
}
if (!files.length) {
  console.error(`✗ ${testsDir} 下没有 *.test.mjs`);
  process.exit(1);
}

const argv = process.argv.slice(2);
const check = argv.includes('--check');
const updateBaseline = argv.includes('--update-baseline');
const coverage = argv.includes('--coverage') || check || updateBaseline;
for (const a of argv) {
  if (!['--coverage', '--check', '--update-baseline'].includes(a)) {
    console.error(`✗ 未知参数 ${a}（支持：--coverage --check --update-baseline）`);
    process.exit(2);
  }
}

const covDir = coverage ? fs.mkdtempSync(path.join(os.tmpdir(), 'orch-cov-')) : null;
const r = spawnSync(process.execPath, ['--test', ...files], {
  stdio: 'inherit',
  ...(coverage ? { env: { ...process.env, NODE_V8_COVERAGE: covDir } } : {}),
});
if (r.status !== 0) process.exit(r.status ?? 1); // 测试红是比覆盖率更响的失败：棘轮只在绿树上谈

if (!coverage) process.exit(0);

// ---------------------------------------------------------------------------
// V8 覆盖率合并（跨进程并集）
// ---------------------------------------------------------------------------

/** 每个源文件的行元数据缓存：每行起始偏移 + 行文本（剔除空行/纯注释行用）。 */
const lineMetaCache = new Map();
function lineMeta(file) {
  let m = lineMetaCache.get(file);
  if (!m) {
    const src = fs.readFileSync(file, 'utf8');
    const lines = src.split('\n');
    const starts = new Array(lines.length);
    let at = 0;
    for (let i = 0; i < lines.length; i++) {
      starts[i] = at;
      at += lines[i].length + 1;
    }
    m = { lines, starts, totalLength: src.length };
    lineMetaCache.set(file, m);
  }
  return m;
}

/** 纯注释/空行（不可执行）：trimmed 以注释起始/延续记号开头的行（// 与块注释形态）。 */
function isNonCodeLine(text) {
  const t = text.trim();
  return t === '' || t.startsWith('//') || t.startsWith('/*') || t.startsWith('*') || t.startsWith('*/');
}

const engineAcc = new Map(); // rel → { coveredLines:Set, funcAll:Set, funcCovered:Set }

function accFor(rel) {
  let a = engineAcc.get(rel);
  if (!a) {
    a = { execLines: new Set(), coveredLines: new Set(), funcAll: new Set(), funcCovered: new Set() };
    engineAcc.set(rel, a);
  }
  return a;
}

function collectCoverage(covDir) {
  for (const name of fs.readdirSync(covDir)) {
    if (!(name.startsWith('coverage') && name.endsWith('.json'))) continue;
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(covDir, name), 'utf8'));
    } catch {
      continue; // 半截/损坏的进程覆盖率文件跳过（进程被杀时的已知形态），其余进程照常并入
    }
    for (const entry of data.result ?? []) {
      const rawUrl = String(entry.url ?? '');
      if (!rawUrl.startsWith('file://')) continue;
      let p;
      try {
        p = fileURLToPath(rawUrl);
      } catch {
        continue;
      }
      // 取**最后**一段 /.dockmaster/：worktree 内的引擎副本物理路径是
      // <主仓>/.dockmaster/worktrees/<task>/.dockmaster/scripts/...，取第一段会把
      // rel 折算成 worktrees/<task>/... 而被引擎面正则整批丢弃（2026-12 独立审查）
      const at = p.lastIndexOf('/.dockmaster/');
      if (at < 0) continue;
      const rel = p.slice(at + '/.dockmaster/'.length).replaceAll('\\', '/');
      // 只统计引擎面（scripts/**、hooks/**）——测试文件/门禁桩/宿主面不在棘轮范围
      if (!/^(scripts|hooks)\/.+\.mjs$/.test(rel)) continue;
      const repoFile = path.join(REPO, '.dockmaster', rel);
      if (!fs.existsSync(repoFile)) continue;
      const meta = lineMeta(repoFile);
      const a = accFor(rel);
      const allRanges = [];
      for (const fn of entry.functions ?? []) {
        const first = fn.ranges?.[0];
        if (!first) continue;
        // 模块顶层包装函数（空名 + 罩住全文件）不计函数覆盖分母——它只证明「被 import 过」
        const isModuleWrapper = fn.functionName === '' && first.startOffset === 0 && first.endOffset >= meta.totalLength - 1;
        if (!isModuleWrapper) {
          const key = `${fn.functionName}@${first.startOffset}`;
          a.funcAll.add(key);
          if ((first.count ?? 0) > 0) a.funcCovered.add(key);
        }
        for (const range of fn.ranges ?? []) allRanges.push({ s: range.startOffset, e: range.endOffset, c: range.count ?? 0 });
      }
      attributeLines(repoFile, allRanges, a);
    }
  }
}

/**
 * 逐行归属到「最内层包含区间」：V8 区间是嵌套的，函数体同时被模块顶层区间（count=1）盖住——
 * 按「任一覆盖区间 count>0 即覆盖」的并集口径会把只被 import 过的文件记成 100% 行覆盖
 * （首跑实证 98.3%）。行覆盖 = 最内层区间的 count>0；可执行行 = 落在任一区间内的非空/非注释行
 * （跨进程并集）。
 */
function attributeLines(repoFile, allRanges, a) {
  const { lines, starts } = lineMeta(repoFile);
  allRanges.sort((x, y) => x.s - y.s || y.e - x.e);
  let ri = 0;
  const active = [];
  for (let li = 0; li < lines.length; li++) {
    const off = starts[li];
    while (ri < allRanges.length && allRanges[ri].s <= off) active.push(allRanges[ri++]);
    for (let k = active.length - 1; k >= 0; k--) {
      if (active[k].e <= off) active.splice(k, 1);
    }
    if (isNonCodeLine(lines[li])) continue;
    let minLen = Infinity;
    let covered = false;
    for (const rg of active) {
      if (rg.s <= off && off < rg.e) {
        const len = rg.e - rg.s;
        if (len < minLen) {
          minLen = len;
          covered = rg.c > 0;
        } else if (len === minLen && rg.c > 0) {
          covered = true;
        }
      }
    }
    if (minLen < Infinity) {
      a.execLines.add(li + 1);
      if (covered) a.coveredLines.add(li + 1);
    }
  }
}

function summarize() {
  const rows = [];
  for (const [rel, a] of engineAcc) {
    const total = a.execLines.size;
    const covered = a.coveredLines.size;
    const funcs = a.funcAll.size;
    const funcsHit = a.funcCovered.size;
    rows.push({
      rel,
      total,
      covered,
      funcs,
      funcsHit,
      linePct: total ? (covered / total) * 100 : 100,
      funcPct: funcs ? (funcsHit / funcs) * 100 : 100,
    });
  }
  rows.sort((x, y) => x.linePct - y.linePct);
  const totals = rows.reduce(
    (s, r) => ({ lines: s.lines + r.total, covered: s.covered + r.covered, funcs: s.funcs + r.funcs, funcsHit: s.funcsHit + r.funcsHit }),
    { lines: 0, covered: 0, funcs: 0, funcsHit: 0 },
  );
  return {
    rows,
    totals: {
      linePct: totals.lines ? (totals.covered / totals.lines) * 100 : 0,
      funcPct: totals.funcs ? (totals.funcsHit / totals.funcs) * 100 : 0,
      files: rows.length,
      linesTotal: totals.lines,
      linesCovered: totals.covered,
      funcsTotal: totals.funcs,
      funcsCovered: totals.funcsHit,
    },
  };
}

if (!covDir || !fs.existsSync(covDir)) {
  console.error('✗ 未找到 NODE_V8_COVERAGE 产物目录——覆盖率收集失败');
  process.exit(1);
}
collectCoverage(covDir);
try {
  fs.rmSync(covDir, { recursive: true, force: true });
} catch {}

const { rows, totals } = summarize();
console.log('\n── 跨进程覆盖率（scripts/** + hooks/**，行/函数并集）──');
for (const r2 of rows) {
  console.log(`  ${String(r2.linePct.toFixed(1)).padStart(5)}% 行  ${String(r2.funcPct.toFixed(1)).padStart(5)}% 函数  ${r2.rel}  (${r2.covered}/${r2.total} 行, ${r2.funcsHit}/${r2.funcs} 函数)`);
}
console.log(`  合计：行 ${totals.linePct.toFixed(1)}%（${totals.linesCovered}/${totals.linesTotal}）  函数 ${totals.funcPct.toFixed(1)}%（${totals.funcsCovered}/${totals.funcsTotal}）  文件 ${totals.files}`);

if (updateBaseline) {
  fs.writeFileSync(
    BASELINE_FILE,
    `${JSON.stringify({ totals: { linePct: Number(totals.linePct.toFixed(2)), funcPct: Number(totals.funcPct.toFixed(2)) }, files: Object.fromEntries(rows.map((r2) => [r2.rel, { linePct: Number(r2.linePct.toFixed(2)), funcPct: Number(r2.funcPct.toFixed(2)) }])) }, null, 2)}\n`,
  );
  console.log(`✓ 基线已重写：${path.relative(REPO, BASELINE_FILE)}（棘轮抬到当前水平，请审查 diff）`);
  process.exit(0);
}

if (check) {
  let baseline;
  try {
    baseline = JSON.parse(fs.readFileSync(BASELINE_FILE, 'utf8'));
  } catch {
    console.error(`✗ 读不到基线 ${path.relative(REPO, BASELINE_FILE)}——先跑 --update-baseline 固化当前水平`);
    process.exit(1);
  }
  const declines = rows
    .map((r2) => {
      const base = baseline.files?.[r2.rel];
      return { rel: r2.rel, lineDrop: base ? base.linePct - r2.linePct : 0, funcDrop: base ? base.funcPct - r2.funcPct : 0 };
    })
    .filter((d) => d.lineDrop > 0.05 || d.funcDrop > 0.05)
    .sort((x, y) => Math.max(y.lineDrop, y.funcDrop) - Math.max(x.lineDrop, x.funcDrop));
  const lineRegress = totals.linePct < (baseline.totals?.linePct ?? 0) - TOLERANCE_PCT;
  const funcRegress = totals.funcPct < (baseline.totals?.funcPct ?? 0) - TOLERANCE_PCT;
  if (lineRegress || funcRegress) {
    console.error(`\n✗ 覆盖率棘轮：总行 ${totals.linePct.toFixed(2)}% / 总函数 ${totals.funcPct.toFixed(2)}% 低于基线 ${baseline.totals?.linePct} / ${baseline.totals?.funcPct}（容差 ${TOLERANCE_PCT}pt）`);
    if (declines.length) {
      console.error('  下降最多的文件：');
      for (const d of declines.slice(0, 10)) console.error(`    ${d.rel}  行 -${d.lineDrop.toFixed(1)}pt  函数 -${d.funcDrop.toFixed(1)}pt`);
    }
    process.exit(1);
  }
  console.log(`✓ 覆盖率棘轮通过：行 ${totals.linePct.toFixed(2)}% ≥ 基线 ${baseline.totals?.linePct}%，函数 ${totals.funcPct.toFixed(2)}% ≥ 基线 ${baseline.totals?.funcPct}%（容差 ${TOLERANCE_PCT}pt）${declines.length ? `；文件级下降 ${declines.length} 处在总覆盖容差内` : ''}`);
}
process.exit(0);
