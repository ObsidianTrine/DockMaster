// engine-hygiene.test.mjs — 防回潮静态检查（p0-invariant-tests 卡 E5）。三条不变量：
//   ① 零第三方依赖：引擎面（scripts/**、hooks/**）所有 .mjs 的 import 说明符只能是
//      node: 内建或相对路径；package.json 不得出现任何依赖键（含 devDependencies）。
//   ② 逃生口名字快照棘轮：引擎源码里写死的 AGENTS_* 字面量（AGENTS_ALLOW_*、
//      AGENTS_AUTONOMOUS_SESSION 等）只允许出现在经 envPrefix 派生的缺省值与文档注释里。
//      现有出现位置登记在 ESCAPE_HATCH_SNAPSHOT（文件 → 字面量 → 次数 + 简注）；任何新增
//      出现位置都必须更新本清单并在 commit message 说明理由——新增即红，防"顺手再写死一个"。
//   ③ 收集完整性：tests/ 下一切测试文件都必须被 run-tests.mjs 的收集规则（根目录 *.test.mjs）
//      覆盖——命名不合规（foo.test.js、子目录里的用例）会被静默漏跑，这里钉死。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const ENGINE_DIRS = ['scripts', 'hooks'].map((d) => path.join(REPO, '.dockmaster', d));

function walkMjs(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMjs(p));
    else if (e.isFile() && e.name.endsWith('.mjs')) out.push(p);
  }
  return out;
}

// ---------------------------------------------------------------------------
// ① 零第三方依赖
// ---------------------------------------------------------------------------

test('零依赖：引擎面所有 .mjs 的 import 说明符只能是 node: 内建或相对路径', () => {
  const offenders = [];
  for (const dir of ENGINE_DIRS) {
    for (const file of walkMjs(dir)) {
      const src = fs.readFileSync(file, 'utf8');
      // 静态 import / re-export / 动态 import() 三种形态
      const specs = [
        ...src.matchAll(/(?:^|[^\w$])(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/g),
        ...src.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g),
        ...src.matchAll(/\bimport\s+['"]([^'"]+)['"]/g),
      ].map((m) => m[1]);
      for (const s of specs) {
        const ok = s.startsWith('node:') || s.startsWith('./') || s.startsWith('../');
        if (!ok) offenders.push(`${path.relative(REPO, file)}：'${s}'`);
      }
    }
  }
  assert.deepEqual(offenders, [], '引擎面出现非 node:/相对路径 的 import（第三方依赖回潮）：\n' + offenders.join('\n'));
});

test('零依赖：package.json 不得有任何依赖键（dependencies/optionalDependencies/peerDependencies/devDependencies 等）', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  const banned = ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies', 'bundledDependencies', 'peerDependenciesMeta'];
  const hits = banned.filter((k) => k in pkg);
  assert.deepEqual(hits, [], `package.json 出现依赖键：${hits.join(', ')}——引擎零第三方依赖是硬约定`);
});

// ---------------------------------------------------------------------------
// ② 逃生口名字快照棘轮
// ---------------------------------------------------------------------------

/**
 * 现有 AGENTS_* 字面量登记簿（文件 → 名字 → 次数）。简注说明出现形态：注释（envPrefix 派生的
 * 缺省名文档）/文案（给人看的操作指引）/缺省值（代码里作为 envPrefix 派生名的缺省字面量）。
 * 新增出现位置（新文件/新名字/同处次数变多）都必须更新此清单——棘轮只锁"增量不说明"。
 */
const ESCAPE_HATCH_SNAPSHOT = {
  'scripts/approval-listener.mjs': { AGENTS_LARK_VERIFICATION_TOKEN: { count: 1, note: '缺省值：审批凭据变量名随 envPrefix 派生，此为缺省前缀字面量' } },
  'scripts/feature-branch.mjs': { AGENTS_ALLOW_COLLISION_WINDOW: { count: 1, note: '注释×1：撞窗豁免键的缺省名——代码已收敛到 collisionHatchEnv() 经 envPrefix 派生（2026-12 加固集成收口，6→1）' } },
  'scripts/host-sync.mjs': { AGENTS_DIR: { count: 2, note: '投影目录常量名（.agents/skills 投影契约）' } },
  'scripts/init.mjs': { AGENTS_ALLOW_LOCK_DRIFT: { count: 1, note: '注释：doctor 锁漂移逃生口的缺省名' } },
  'scripts/policy.mjs': { AGENTS_ALLOW_RELEASE: { count: 2, note: '注释×2：授权 hatch 的 envPrefix 派生缺省名示例' } },
  'scripts/skill-doctor.mjs': { AGENTS_DIR: { count: 3, note: '注释：投影目录契约说明' } },
  'scripts/workflow-config.mjs': { AGENTS_ALLOW_RELEASE: { count: 1, note: '注释：envPrefix 语义文档' } },
  'hooks/guard-base.mjs': { AGENTS_ALLOW_BASE_EDIT: { count: 1, note: '注释：逃生口名字由 envPrefix 派生，此为缺省名' } },
  'hooks/push-gate.mjs': {
    AGENTS_ALLOW_PUSH: { count: 1, note: '缺省值：BYPASS_ENV 常量（旁路不生效的裁决在自治会话另有关卡）' },
    AGENTS_PUSH_GATE_LOG: { count: 3, note: '缺省值：push 审查日志文件名（envPrefix 派生缺省）' },
  },
};

test('逃生口名字棘轮：引擎面 AGENTS_* 字面量的出现位置与登记簿完全一致——新增必须先更新登记簿', () => {
  const found = {};
  const re = /AGENTS_[A-Z0-9_]+/g;
  for (const dir of ENGINE_DIRS) {
    for (const file of walkMjs(dir)) {
      const rel = path.relative(path.join(REPO, '.dockmaster'), file).replaceAll('\\\\', '/');
      for (const m of fs.readFileSync(file, 'utf8').matchAll(re)) {
        (found[rel] ??= {})[m[0]] = (found[rel]?.[m[0]] ?? 0) + 1;
      }
    }
  }
  const problems = [];
  for (const [file, names] of Object.entries(found)) {
    for (const [name, count] of Object.entries(names)) {
      const reg = ESCAPE_HATCH_SNAPSHOT[file]?.[name];
      if (!reg) problems.push(`未登记：${file} 的 ${name}（×${count}）——新写死的 AGENTS_* 字面量必须更新 ESCAPE_HATCH_SNAPSHOT 并说明（envPrefix 派生缺省值/文档注释才可豁免）`);
      else if (reg.count !== count) problems.push(`次数漂移：${file} 的 ${name} 登记为 ×${reg.count}，实际 ×${count}——请核对后更新登记簿`);
    }
  }
  for (const [file, names] of Object.entries(ESCAPE_HATCH_SNAPSHOT)) {
    for (const [name, reg] of Object.entries(names)) {
      const actual = found[file]?.[name] ?? 0;
      if (actual !== reg.count) problems.push(`登记失效：${file} 的 ${name} 已不在引擎面（登记 ×${reg.count}）——更新登记簿`);
    }
  }
  assert.deepEqual(problems, [], '逃生口字面量棘轮违例：\n' + problems.join('\n'));
});

// ---------------------------------------------------------------------------
// ③ 收集完整性：tests/ 下一切用例都必须被 run-tests.mjs 收到
// ---------------------------------------------------------------------------

test('收集完整性：tests 根目录的 .mjs 只能是 *.test.mjs 或 helpers/；子目录与别的扩展名都会被 run-tests 静默漏跑', () => {
  const testsDir = path.join(REPO, '.dockmaster', 'tests');
  const collected = (n) => n.endsWith('.test.mjs'); // run-tests.mjs 的收集谓词（保持同步）
  const entries = fs.readdirSync(testsDir, { withFileTypes: true });
  const problems = [];
  for (const e of entries) {
    if (e.isDirectory()) {
      if (e.name === 'helpers') continue; // 夹具目录：不收集是约定
      // 子目录里的 .test.* 会被静默漏跑（helpers 之外不允许测试子目录）
      const stray = walkMjs(path.join(testsDir, e.name)).filter((p) => /(^|\/)[^/]*\.test\./.test(p));
      if (stray.length) problems.push(`子目录 ${e.name}/ 里的测试不会被收集：${stray.map((p) => path.relative(testsDir, p)).join(', ')}`);
      continue;
    }
    if (!e.name.endsWith('.mjs')) {
      if (/\.(test|spec)\.(m?js|cjs)$/.test(e.name)) problems.push(`${e.name}：测试必须命名 *.test.mjs（当前扩展名不会被 run-tests 收集）`);
      continue;
    }
    if (!collected(e.name)) problems.push(`${e.name}：tests 根目录的 .mjs 必须命名 *.test.mjs（否则被 run-tests 静默漏跑）`);
  }
  const collectedCount = entries.filter((e) => e.isFile() && collected(e.name)).length;
  assert.ok(collectedCount >= 50, `run-tests 应收集到全部测试文件（当前 ${collectedCount}——收集谓词若改动请同步本断言）`);
  assert.deepEqual(problems, [], '测试收集完整性违例：\n' + problems.join('\n'));
});
