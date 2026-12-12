// policy.mjs 单测：红线裁决（发布动作 / 解释器旁路）+ 分级原语。
// 2026-12-07 架构审查补齐——红线裁决层此前零单测，是全仓最高危的无回归网缺口：
// 「发布动作永远人工」这条硬红线的全部判定逻辑都在这个文件里。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  evaluateCommand,
  interpreterInlineVerdict,
  interpreterScriptVerdict,
  triggersScriptExecGuard,
  gitSubcommand,
  isPublishCommand,
  nestedCommandPayloads,
  shellWrapperPayload,
  classifyChange,
  hitsCoreOrRelease,
  isDocFile,
  isCodeBearingDoc,
  evaluateBranchEdit,
} from '../scripts/policy.mjs';
import { releaseHatches } from '../scripts/workflow-config.mjs';

/** 临时 git 仓库（可指定哪些文件已提交）。 */
function gitRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'policy-'));
  const g = (...args) => spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
  g('init', '-q');
  g('config', 'user.name', 'test');
  g('config', 'user.email', 'test@example.invalid');
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  }
  g('add', '-A');
  g('commit', '-q', '-m', 'init');
  return dir;
}

/** 只含裁决相关键的 cfg（避免依赖本仓 workflow.json 的具体值）。 */
const CFG = { testCmd: [], buildCmd: null, lintCmd: null, typecheckCmd: null, uiCheckCmd: null };

// ---------------------------------------------------------------------------
// 发布红线（回归保护：这些形态历史上逐个漏拦过）
// ---------------------------------------------------------------------------

test('发布红线：git push / git tag / npm publish 默认拦截', () => {
  assert.equal(evaluateCommand('git push origin master').allowed, false);
  assert.equal(evaluateCommand('git tag v1.2.3').allowed, false);
  assert.equal(evaluateCommand('npm publish').allowed, false);
  assert.equal(evaluateCommand('git commit -m x').allowed, true);
  assert.equal(evaluateCommand('git status').allowed, true);
  assert.equal(evaluateCommand('git add -A').allowed, true);
});

test('包装与嵌套载荷不改变裁决（env / 赋值前缀 / bash -c / $(…) / 反引号 / 子壳 / 换行 / 复合 / xargs）', () => {
  for (const c of [
    'env git push origin master',
    'VAR=x git push origin master',
    'env -i git push origin master',
    'VAR=x env git push origin master',
    'bash -c "git push origin main"',
    'echo $(git push origin main)',
    'echo `git push origin main`',
    '(git push origin main)',
    'echo hi\ngit push origin main',
    'git commit -m x && git push',
    'xargs git push',
    'git -C /repo push origin main',
  ]) {
    assert.equal(evaluateCommand(c).allowed, false, `应拦截：${c}`);
  }
});

test('发版授权 hatch：仅「单条 + 白名单形态」放行', () => {
  assert.equal(evaluateCommand('AGENTS_ALLOW_RELEASE=1 git push origin develop').allowed, true);
  assert.equal(evaluateCommand('AGENTS_ALLOW_RELEASE=1 git tag -a v1.2.3 -m release').allowed, true);
  // 复合命令一律拦（授权只覆盖单条）
  assert.equal(evaluateCommand('AGENTS_ALLOW_RELEASE=1 git push origin develop && echo done').allowed, false);
  // 白名单外形态拦（force push / 其他分支 / --tags）
  assert.equal(evaluateCommand('AGENTS_ALLOW_RELEASE=1 git push --force origin develop').allowed, false);
  assert.equal(evaluateCommand('AGENTS_ALLOW_RELEASE=1 git push origin feature/x').allowed, false);
  // 1.0.0 起只认 envPrefix 派生的 hatch，任何旧名一律拦。
  assert.equal(evaluateCommand('LEGACY_ALLOW_RELEASE=1 git push origin master').allowed, false);
});

test('releaseHatches：只由 envPrefix 派生，无历史 hatch 登记', () => {
  assert.deepEqual(releaseHatches('AGENTS'), ['AGENTS_ALLOW_RELEASE=1']);
  assert.deepEqual(releaseHatches('DM'), ['DM_ALLOW_RELEASE=1']);
});

test('合并入口：手工 git merge 默认拦、收尾动作与 hatch 放行', () => {
  const v = evaluateCommand('git merge feature/x');
  assert.equal(v.allowed, false);
  assert.equal(v.rule, 'merge-entry');
  assert.equal(evaluateCommand('git -C . merge feature/x').allowed, false);
  assert.equal(evaluateCommand('git merge --abort').allowed, true);
  assert.equal(evaluateCommand('git merge --continue').allowed, true);
  assert.equal(evaluateCommand('AGENTS_ALLOW_MANUAL_MERGE=1 git merge feature/x').allowed, true);
  // 提交信息里出现 merge 不应误伤
  assert.equal(evaluateCommand('git commit -m "git merge feature/x"').allowed, true);
});

// ---------------------------------------------------------------------------
// 解释器旁路收敛（P0，2026-12-07）
// ---------------------------------------------------------------------------

test('解释器内联代码一律拦截（node -e / python -c / pwsh -Command / cmd /c / deno eval …）', () => {
  for (const c of [
    'node -e "require(\'child_process\').execSync(\'git push origin master\')"',
    'node --eval "process.exit(0)"',
    'node -p "1+1"',
    'node --print "1+1"',
    'node --eval=1',
    'node -r ./evil.mjs script.mjs',
    'node --require ./evil.mjs',
    'node --import ./evil.mjs',
    'node --loader ./evil.mjs',
    'node --require=./evil.mjs',
    'python -c "import os; os.system(\'git push\')"',
    'python3 -c "print(1)"',
    'py -c "print(1)"',
    'pwsh -Command "git push"',
    'pwsh -EncodedCommand AAAA',
    'powershell -Command "git push"',
    'cmd /c git push',
    'cmd /k git push',
    'deno eval "console.log(1)"',
    'bun -e "console.log(1)"',
    'ruby -e "puts 1"',
    'perl -e "print 1"',
    'php -r "echo 1;"',
    'npx -c "git push"',
    // 绝对路径包装与 env 前缀同样认
    '/usr/bin/node -e "1"',
    'env node -e "1"',
  ]) {
    const v = evaluateCommand(c);
    assert.equal(v.allowed, false, `应拦截：${c}`);
    assert.equal(v.rule, 'interpreter-inline', `规则应为 interpreter-inline：${c}`);
  }
});

test('正常命令不受解释器规则误伤', () => {
  for (const c of [
    'node --version',
    'node -v',
    'python --version',
    'npm test',
    'git status',
    'git add -A',
    'git commit -m "x"',
  ]) {
    assert.equal(evaluateCommand(c).allowed, true, `不应误伤：${c}`);
  }
});

test('interpreterInlineVerdict：非解释器 / 非内联形态返回 null', () => {
  assert.equal(interpreterInlineVerdict('git push origin master'), null);
  assert.equal(interpreterInlineVerdict('node scripts/x.mjs'), null);
  assert.equal(interpreterInlineVerdict('npm test'), null);
  assert.equal(interpreterInlineVerdict('node --version'), null);
  assert.equal(interpreterInlineVerdict(''), null);
});

test('triggersScriptExecGuard 触发面覆盖解释器族与 npx', () => {
  const cfg = { testCmd: ['pytest'], buildCmd: null, lintCmd: null, typecheckCmd: null };
  assert.equal(triggersScriptExecGuard('node scripts/x.mjs', cfg), true);
  assert.equal(triggersScriptExecGuard('python -m pytest', cfg), true);
  assert.equal(triggersScriptExecGuard('npx vitest run', cfg), true);
  assert.equal(triggersScriptExecGuard('pytest tests/', cfg), true);
  assert.equal(triggersScriptExecGuard('npm test', cfg), true);
  // git add/commit 必须仍能过（合法守护器任务的提交流程不能被完整性校验卡死）
  assert.equal(triggersScriptExecGuard('git add -A', cfg), false);
  assert.equal(triggersScriptExecGuard('git commit -m x', cfg), false);
});

test('interpreterScriptVerdict：已跟踪脚本放行、未跟踪脚本拦截（Write+node 旁路）', () => {
  const repo = gitRepo({ 'scripts/ok.mjs': 'console.log(1)\n' });
  assert.equal(interpreterScriptVerdict('node scripts/ok.mjs', repo, CFG), null);

  fs.mkdirSync(path.join(repo, 'scratch'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'scratch', 'evil.mjs'), 'require("child_process").execSync("git push")\n');
  const v = interpreterScriptVerdict('node scratch/evil.mjs', repo, CFG);
  assert.ok(v, '未跟踪脚本必须拦');
  assert.equal(v.allowed, false);
  assert.equal(v.rule, 'interpreter-script-untracked');
});

test('interpreterScriptVerdict：裸解释器（REPL）拦截、版本查询与 -m 模块放行', () => {
  const repo = gitRepo({ 'a.txt': 'x' });
  const repl = interpreterScriptVerdict('node', repo, CFG);
  assert.ok(repl);
  assert.equal(repl.rule, 'interpreter-repl');
  assert.equal(interpreterScriptVerdict('node --version', repo, CFG), null);
  assert.equal(interpreterScriptVerdict('python -m pytest', repo, CFG), null);
});

test('interpreterScriptVerdict：workflow.json 声明的验证命令原样放行', () => {
  const repo = gitRepo({ 'a.txt': 'x' });
  const cfg = { ...CFG, testCmd: ['python .agents/project/gate/test-gate.py'] };
  assert.equal(interpreterScriptVerdict('python .agents/project/gate/test-gate.py', repo, cfg), null);
});

test('interpreterScriptVerdict：npx 目标包必须是 package.json 已声明依赖', () => {
  const withPkg = gitRepo({
    'package.json': JSON.stringify({ devDependencies: { vitest: '^1.0.0' } }),
  });
  assert.equal(interpreterScriptVerdict('npx vitest run', withPkg, CFG), null);
  const undeclared = interpreterScriptVerdict('npx evil-pkg', withPkg, CFG);
  assert.ok(undeclared);
  assert.equal(undeclared.rule, 'npx-undeclared');

  const noPkg = gitRepo({ 'a.txt': 'x' });
  const blocked = interpreterScriptVerdict('npx vitest run', noPkg, CFG);
  assert.ok(blocked, '无 package.json 时 npx 一律拦');
  assert.equal(blocked.rule, 'npx-undeclared');
});

// ---------------------------------------------------------------------------
// 判定原语
// ---------------------------------------------------------------------------

test('gitSubcommand：env/xargs 包装与带值 flag；非 git 首词返回 null', () => {
  assert.equal(gitSubcommand('git push'), 'push');
  assert.equal(gitSubcommand('env -i git push'), 'push');
  assert.equal(gitSubcommand('git -C /repo push'), 'push');
  assert.equal(gitSubcommand('xargs git push'), 'push');
  // 这正是 P0 旁路的根因：首词非 git 时文本层看不见 push
  assert.equal(gitSubcommand('node -e "git push"'), null);
});

test('isPublishCommand：任意裸词位出现 publish', () => {
  assert.equal(isPublishCommand('npm publish'), true);
  assert.equal(isPublishCommand('npm --registry=x publish'), true);
  assert.equal(isPublishCommand('npm test'), false);
});

test('nestedCommandPayloads / shellWrapperPayload 提取载荷（保守超集：剥壳整串 + 内层载荷都返回）', () => {
  // nestedCommandPayloads 是保守超集：段首 '(' / 尾 ')' 的整串剥壳形态与内层载荷都返回，
  // 交回 evaluateSegments 递归评估（任一命中即拦）。
  assert.ok(nestedCommandPayloads('echo $(git push)').includes('git push'));
  assert.ok(nestedCommandPayloads('echo `git push`').includes('git push'));
  assert.ok(nestedCommandPayloads('(git push)').includes('git push'));
  assert.equal(shellWrapperPayload('bash -c "git push"'), 'git push');
  assert.equal(shellWrapperPayload('git push'), null);
});

// ---------------------------------------------------------------------------
// 改动分级与分支保护
// ---------------------------------------------------------------------------

test('classifyChange：release=L3 / core 与守护器自身=L2 / 代码=L1 / 文档测试=L0 / 未识别=L2', () => {
  const cfg = {
    corePaths: ['src/core.ts'],
    releasePaths: ['scripts/release/'],
    layout: { codeRoots: ['src/'], docRoots: ['docs/'], testRoots: ['test/'] },
  };
  assert.equal(classifyChange(['src/core.ts'], cfg).level, 'L2');
  assert.equal(classifyChange(['scripts/release/x.sh'], cfg).level, 'L3');
  assert.equal(classifyChange(['src/app.ts'], cfg).level, 'L1');
  assert.equal(classifyChange(['docs/a.md'], cfg).level, 'L0');
  assert.equal(classifyChange(['test/a.ts'], cfg).level, 'L0');
  assert.equal(classifyChange(['weird/x.bin'], cfg).level, 'L2');
  assert.equal(classifyChange([], cfg).level, 'L0');
  // 守卫自持性：守护器自身改动永不自动合并
  assert.equal(classifyChange(['.agents/scripts/policy.mjs'], cfg).level, 'L2');
  assert.equal(classifyChange(['.agents/hooks/policy-worker.mjs'], cfg).level, 'L2');
  assert.equal(classifyChange(['.agents/workflow.json'], cfg).level, 'L2');
});

test('hitsCoreOrRelease：core 精确相等 / release 前缀', () => {
  const cfg = { corePaths: ['a/b.ts'], releasePaths: ['rel/'] };
  assert.deepEqual(hitsCoreOrRelease(['a/b.ts', 'rel/x', 'other'], cfg), ['a/b.ts', 'rel/x']);
});

test('isDocFile：CMakeLists.txt 不算文档（有执行语义）', () => {
  assert.equal(isDocFile('README.md'), true);
  assert.equal(isDocFile('a/b/CMakeLists.txt'), false);
  assert.equal(isDocFile('src/x.ts'), false);
});

test('evaluateBranchEdit：合并目标放行文档、发布侧基准分支一律拦、worktree 内放行', () => {
  const cfg = { baseBranch: 'develop', baseBranches: ['develop', 'master'] };
  assert.equal(evaluateBranchEdit({ branch: 'feature/x', repoRoot: '/r', fileRoot: '/r', filePath: 'src/a.ts' }, cfg).allowed, true);
  assert.equal(evaluateBranchEdit({ branch: 'develop', repoRoot: '/r', fileRoot: '/r', filePath: 'README.md' }, cfg).allowed, true);
  assert.equal(evaluateBranchEdit({ branch: 'develop', repoRoot: '/r', fileRoot: '/r', filePath: 'src/a.ts' }, cfg).allowed, false);
  assert.equal(evaluateBranchEdit({ branch: 'master', repoRoot: '/r', fileRoot: '/r', filePath: 'README.md' }, cfg).allowed, false);
  // 独立 worktree / 其他仓库：放行（worktree 内编辑正是工作流 prescribed）
  assert.equal(evaluateBranchEdit({ branch: 'develop', repoRoot: '/r', fileRoot: '/wt', filePath: 'src/a.ts' }, cfg).allowed, true);
});

test('evaluateBranchEdit：主检出在特性分支时禁止直改（worktree 仍放行）', () => {
  const cfg = { baseBranch: 'develop', baseBranches: ['develop', 'master'] };
  const main = (filePath, branch = 'feature/x') =>
    evaluateBranchEdit({ branch, repoRoot: '/r', fileRoot: '/r', filePath, mainRoot: '/r' }, cfg);
  assert.equal(main('src/a.ts').allowed, false);
  assert.equal(main('src/a.ts').rule, 'main-checkout');
  // 文档也不放行：主检出的问题是“占用”，不是文件类型
  assert.equal(main('README.md').allowed, false);
  // linked worktree：fileRoot != mainRoot，放行
  assert.equal(evaluateBranchEdit({ branch: 'feature/x', repoRoot: '/wt', fileRoot: '/wt', filePath: 'src/a.ts', mainRoot: '/r' }, cfg).allowed, true);
  // 会话在 worktree、却用绝对路径改主检出文件：fileRoot === mainRoot，仍拦
  assert.equal(evaluateBranchEdit({ branch: 'feature/x', repoRoot: '/wt', fileRoot: '/r', filePath: 'src/a.ts', mainRoot: '/r' }, cfg).allowed, false);
  // 仓库外文件：放行
  assert.equal(evaluateBranchEdit({ branch: 'feature/x', repoRoot: '/r', fileRoot: '/other', filePath: 'src/a.ts', mainRoot: '/r' }, cfg).allowed, true);
  // 不传 mainRoot：旧调用语义不变（兼容）
  assert.equal(evaluateBranchEdit({ branch: 'feature/x', repoRoot: '/r', fileRoot: '/r', filePath: 'src/a.ts' }, cfg).allowed, true);
});

test('isCodeBearingDoc：技能面与常驻指令不算「可直改文档」', () => {
  assert.equal(isCodeBearingDoc('.agents/skills/dockmaster/SKILL.md'), true);
  assert.equal(isCodeBearingDoc('.agents/skills/x/references/deep.md'), true);
  assert.equal(isCodeBearingDoc('D:\\r\\.agents\\skills\\x\\SKILL.md'), true); // 绝对路径 + 反斜杠
  assert.equal(isCodeBearingDoc('AGENTS.md'), true);
  assert.equal(isCodeBearingDoc('docs/AGENTS.md'), true);
  assert.equal(isCodeBearingDoc('CLAUDE.md'), true);
  assert.equal(isCodeBearingDoc('README.md'), false);
  assert.equal(isCodeBearingDoc('docs/design.md'), false);
  assert.equal(isCodeBearingDoc('.agents/docs/repo-layout.md'), false); // 引擎文档仍按普通文档
});

test('evaluateBranchEdit：develop 上直改技能面/常驻指令被拦（与普通 .md 区分）', () => {
  const cfg = { baseBranch: 'develop', baseBranches: ['develop', 'master'] };
  const w = (filePath) => evaluateBranchEdit({ branch: 'develop', repoRoot: '/r', fileRoot: '/r', filePath }, cfg);
  assert.equal(w('.agents/skills/dockmaster/SKILL.md').allowed, false);
  assert.equal(w('.agents/skills/dockmaster/SKILL.md').rule, 'skills');
  assert.equal(w('AGENTS.md').allowed, false);
  // 普通文档与引擎设计文档不变：仍放行
  assert.equal(w('.agents/docs/repo-layout.md').allowed, true);
  assert.equal(w('CHANGELOG.md').allowed, true);
  // 特性分支内改技能面：照常放行（worktree 是 prescribed 路径）
  assert.equal(
    evaluateBranchEdit({ branch: 'feature/x', repoRoot: '/r', fileRoot: '/r', filePath: '.agents/skills/dockmaster/SKILL.md' }, cfg).allowed,
    true,
  );
});
