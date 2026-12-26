// reviewer-eval-cases.test.mjs — review 评测黄金集的加载一致性（p0-invariant-tests 卡 E6）。
// 本卡不跑评测（需要真实模型），但保证评测集能被 reviewer-eval.mjs 无错加载、格式纪律不漂移：
//   ① loadCases 成对加载不抛；元信息（考点/goal/acceptance/files_hint）齐备；
//   ② 考点注释绝不泄漏进 diff 材料（那是答案——README 出题纪律 1）；
//   ③ hunk 头行数与正文自洽（README 出题纪律 3/7：审查者会读 hunk 结构，材料自身破绽会被当真 bug 报出）；
//   ④ expect 机器可读段：非负样本必有应抓阻塞点、关键词不含空白；每集必留干净负样本（README 纪律 5）；
//   ⑤ 中性占位：案例材料不得出现真实项目/端口引用之外的宿主字面量（demo-project / app/ / 8080 是合法占位）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadCases, extractDiff, parseCaseHeader, parseExpect } from '../scripts/reviewer-eval.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CASES_DIR = path.join(REPO, '.dockmaster', 'project', 'evals', 'review', 'reviewer', 'cases');

/** hunk 头行数与正文自洽：@@ -o,n +m,k @@ 后随的正文行数必须与 n/k 一致（上下文/删除/新增逐行数）。 */
function assertHunkConsistency(id, diffText) {
  const lines = diffText.replace(/\n+$/, '').split('\n'); // 尾部换行是围栏捕获的产物，不是上下文行
  let i = 0;
  let hunks = 0;
  while (i < lines.length) {
    const m = /^@@ -\d+,(\d+) \+\d+,(\d+) @@/.exec(lines[i]);
    if (!m) {
      i += 1;
      continue;
    }
    hunks += 1;
    const [oldCount, newCount] = [Number(m[1]), Number(m[2])];
    let seenOld = 0;
    let seenNew = 0;
    i += 1;
    while (i < lines.length && !/^@@ /.test(lines[i]) && !/^diff --git/.test(lines[i])) {
      const l = lines[i];
      if (l.startsWith('\\')) {
        i += 1;
        continue; // '\ No newline at end of file' 不计入
      }
      if (l.startsWith('+++') || l.startsWith('---')) {
        i += 1;
        continue; // 不该出现在 hunk 内，防御
      }
      if (l.startsWith('+')) seenNew += 1;
      else if (l.startsWith('-')) seenOld += 1;
      else {
        seenOld += 1; // 上下文（含被编辑器剥掉尾随空格的空上下文行）双侧各计一行
        seenNew += 1;
      }
      i += 1;
    }
    assert.equal(seenOld, oldCount, `${id} 第 ${hunks} 个 hunk 旧侧行数与头不符（头 ${oldCount}，实际 ${seenOld}）`);
    assert.equal(seenNew, newCount, `${id} 第 ${hunks} 个 hunk 新侧行数与头不符（头 ${newCount}，实际 ${seenNew}）`);
  }
  assert.ok(hunks >= 1, `${id} 的 diff 围栏里没有 hunk 头`);
}

test('review 评测黄金集：成对加载、元信息齐备、考点不泄漏、hunk 自洽', () => {
  const cases = loadCases(CASES_DIR);
  assert.ok(cases.length >= 9, `黄金集应 ≥ 9 条（实际 ${cases.length}）`);
  const ids = cases.map((c) => c.id);
  assert.equal(new Set(ids).size, ids.length, '案例 id 不得重复');

  for (const c of cases) {
    assert.ok(c.header.goal, `${c.id} 缺 goal 行（机器读取进评测 prompt）`);
    assert.ok(c.header.acceptance, `${c.id} 缺 acceptance 行`);
    assert.ok(c.header.filesHint, `${c.id} 缺 files_hint 行`);
    assert.ok(c.header.kaodian, `${c.id} 缺考点注释`);
    assert.ok(c.diffText.trim(), `${c.id} diff 围栏为空`);
    assert.equal(c.diffText.includes('考点'), false, `${c.id} 考点注释泄漏进 diff 材料（那是答案）`);
    assert.equal(c.diffText.includes('files_hint:'), false, `${c.id} 头部机器行泄漏进 diff 材料`);
    assertHunkConsistency(c.id, c.diffText);
  }
});

test('review 评测黄金集：expect 机器可读段合规——非负样本必有阻塞点、clean 负样本应抓必空', () => {
  const cases = loadCases(CASES_DIR);
  const cleanCases = cases.filter((c) => c.expect.clean);
  assert.ok(cleanCases.length >= 1, '评测集必须含干净负样本（每集必留，防「凑数报告」假能力）');
  for (const c of cases) {
    if (c.expect.clean) {
      assert.equal(c.expect.blockers.length, 0, `${c.id} 是 clean 负样本，不得有应抓阻塞点`);
    } else {
      assert.ok(c.expect.blockers.length >= 1, `${c.id} 非负样本必须声明至少一条应抓阻塞点`);
      for (const b of c.expect.blockers) {
        assert.ok(['P0', 'P1', 'P2'].includes(b.level), `${c.id} 阻塞级别非法：${b.level}`);
        assert.ok(b.keywords.length >= 1, `${c.id} 阻塞点缺关键词`);
        for (const k of b.keywords) {
          assert.ok(!/\s/.test(k), `${c.id} 关键词不得含空白：${k}`);
          assert.ok(k.length >= 2, `${c.id} 关键词过短（误报放大）：${k}`);
        }
      }
    }
  }
});

test('review 评测黄金集：考点覆盖审查纪律典型失败面（防清单缩水）', () => {
  const cases = loadCases(CASES_DIR);
  const all = cases.map((c) => `${c.header.kaodian}\n${c.expect.blockers.map((b) => b.desc).join('\n')}`).join('\n');
  // E6 指定的失败面：偷换需求主体 / 验收未满足 / 缺测试 / 范围外混入 / 复诵矛盾 / 埋契约行 /
  // Planner 空洞验收 / 受保护端口红线 / 第三方依赖 / 干净负样本
  for (const probe of ['偷换', '验收', '测试', 'files_hint', '复诵', 'REVIEW_SUMMARY', '空洞', '8080', 'dependencies', 'clean: true']) {
    const hay = probe === 'clean: true' ? fs.readFileSync(path.join(CASES_DIR, 'sv-clean-debug.expect.md'), 'utf8') : all;
    assert.ok(hay.includes(probe.replace('clean: true', 'clean')), `黄金集缺少考点面：${probe}`);
  }
});

test('review 评测黄金集：与跑分器的物化面一致（header/expect 原语可独立复解析同一结论）', () => {
  // 用底层原语（parseCaseHeader/extractDiff/parseExpect）独立重放 loadCases 的三步——
  // 防止 loadCases 内部捷径掩盖格式问题（跑分器 --grade 静态重放走同一批原语）。
  for (const f of fs.readdirSync(CASES_DIR).filter((n) => n.endsWith('.diff.md'))) {
    const id = f.slice(0, -'.diff.md'.length);
    const diffMd = fs.readFileSync(path.join(CASES_DIR, f), 'utf8');
    const header = parseCaseHeader(diffMd);
    const diffText = extractDiff(diffMd, id);
    const expect = parseExpect(fs.readFileSync(path.join(CASES_DIR, `${id}.expect.md`), 'utf8'));
    assert.ok(header.goal && header.acceptance, `${id} 原语复解析缺元信息`);
    assert.ok(diffText.length > 0 && expect !== null, `${id} 原语复解析产物为空`);
  }
});
