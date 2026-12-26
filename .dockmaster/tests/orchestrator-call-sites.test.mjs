// orchestrator.mjs 顶层即执行 main()，无法进程内 import 做行为测试；这几条不变量只能以源码文本
// 断言钉住。来源：2026-12-19 审查的变异检验——删掉调用点的 readonly、去掉 await，全量用例仍全绿。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = fs.readFileSync(path.resolve(HERE, '..', 'scripts', 'orchestrator.mjs'), 'utf8');
// spawn 点分布在三个引擎文件（cmdRun/reviewer 家族 + push 审查船 + 看门狗）
const SOURCES = Object.fromEntries(
  ['scripts/orchestrator.mjs', 'scripts/orchestrator/push-review.mjs', 'scripts/orchestrator/watchdog.mjs'].map((rel) => [
    rel,
    fs.readFileSync(path.resolve(HERE, '..', rel), 'utf8'),
  ]),
);

/** 从源码文本提取每个 `.spawn({ ... })` 调用块（花括号配平，兼容块内的条件展开对象）。 */
function spawnBlocks(src) {
  const blocks = [];
  for (const m of src.matchAll(/\.spawn\(\{/g)) {
    const start = m.index + m[0].length - 1; // 指向 '{'
    let depth = 0;
    for (let i = start; i < src.length; i++) {
      if (src[i] === '{') depth++;
      else if (src[i] === '}') {
        depth--;
        if (depth === 0) {
          blocks.push(src.slice(start, i + 1));
          break;
        }
      }
    }
  }
  return blocks;
}

test('联网会话（web: true）一律显式带 readonly: true——不认 web 的后端（zcode / dsh）靠它才落只读档', () => {
  const spawns = [...SRC.matchAll(/backend\.spawn\(\{[\s\S]*?\}\)/g)].map((m) => m[0]);
  const web = spawns.filter((s) => /web:\s*true/.test(s));
  assert.ok(web.length >= 3, `应能找到联网会话的 spawn（找到 ${web.length} 处）`);
  for (const s of web) {
    assert.match(s, /readonly:\s*true/, `联网会话缺 readonly: true：\n${s}`);
  }
});

test('cmdRun 里装依赖被 await——同步形态会冻结任务锁的心跳，装依赖超 60 秒即被别的进程判陈接管', () => {
  const calls = SRC.split('\n').map((text, i) => [i + 1, text]).filter(([, text]) => /installWorkspaceDeps\(/.test(text) && !/^\s*(\/\/|import|function)\b/.test(text));
  assert.ok(calls.length >= 1, '应能找到装依赖的调用点');
  for (const [line, text] of calls) {
    assert.match(text, /await installWorkspaceDeps\(/, `L${line} 未 await：${text.trim()}`);
  }
});

test('显式角色契约：每个 backend.spawn 调用块都带 role——mock 判角色靠它，不再嗅探正文', () => {
  let seen = 0;
  for (const [file, src] of Object.entries(SOURCES)) {
    for (const block of spawnBlocks(src)) {
      const role = /role:\s*'([a-z-]+)'/.exec(block)?.[1];
      assert.ok(role, `${file} 有 spawn 块缺显式 role：\n${block.slice(0, 160)}`);
      seen += 1;
    }
  }
  assert.ok(seen >= 12, `引擎 spawn 调用点应 ≥ 12 处（找到 ${seen}——少了说明提取器坏了，别让本测试静默空转）`);
});

test('只读不变量 d：worker 之外的一切 spawn 点（reviewer/planner 家族/researcher/arbiter/dims-split/verifier/push-reviewer/watchdog）都必须 readonly: true——headless 白名单外自动拒绝，写与命令在权限层不可能发生', () => {
  const nonWorker = [];
  for (const [file, src] of Object.entries(SOURCES)) {
    for (const block of spawnBlocks(src)) {
      const role = /role:\s*'([a-z-]+)'/.exec(block)?.[1];
      if (role !== 'worker') nonWorker.push({ file, role, block });
    }
  }
  const roles = new Set(nonWorker.map((s) => s.role));
  // 逐个点名：每类会话都是一次「只读」契约，漏登记一个就漏一路只读防线
  for (const r of ['reviewer', 'planner', 'spec-planner', 'spec-reviewer', 'researcher', 'arbiter', 'dims-split', 'verifier', 'push-reviewer', 'watchdog']) {
    assert.ok(roles.has(r), `角色 ${r} 的 spawn 点应存在并参与本断言（找到的角色：${[...roles].sort().join(',')}）`);
  }
  for (const { file, role, block } of nonWorker) {
    assert.match(block, /readonly:\s*true/, `${file} 的 ${role} 会话缺 readonly: true（2026-12-19 审查口径：不认 web 的后端靠它落只读档，缺省即全权限）：\n${block.slice(0, 200)}`);
  }
});

test('worker 是唯一允许写的 spawn 点：恰好一处（cmdRun）且不带 readonly——带上会连 worker 一起锁死在只读档', () => {
  const worker = spawnBlocks(SOURCES['scripts/orchestrator.mjs']).filter((b) => /role:\s*'worker'/.test(b));
  assert.equal(worker.length, 1, `worker spawn 点应恰好一处（找到 ${worker.length}）`);
  assert.doesNotMatch(worker[0], /readonly:\s*true/);
});
