// init-upgrade.test.mjs — init.mjs 升级 / 自检端到端：事务化升级（修剪 / 回滚 / 版本门 / 自检）、
// doctor 对锁漂移与配置错误点名、配置校验 fail-closed、备份不落契约根。
// init.mjs 顶层即执行 main()，无法进程内 import——统一 spawn 子进程，cwd 指向临时宿主仓。
// 临时宿主**必须 git init**：非 git 目录会让 init.mjs 的 findRepoRoot 回落到脚本所在的真仓库。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { verifyLock } from '../scripts/lib/lock.mjs';

const INIT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'init.mjs');
const DM = '.dockmaster';
const MANIFEST = `${DM}/engine-manifest.json`;
const LOCK = `${DM}/engine.lock.json`;
const WORKFLOW = `${DM}/workflow.json`;
/** 契约根白名单（与 tests/repo-layout.test.mjs 的 I1 同口径）：备份/临时文件不得出现在这里。 */
const ROOT_FILES = new Set(['engine-manifest.json', 'engine.lock.json', 'portability-baseline.json', 'workflow.json', 'workflow.schema.json']);
const ROOT_DIRS = new Set(['scripts', 'hooks', 'hosts', 'profiles', 'templates', 'tests', 'docs', 'reference', 'conventions', 'workflows', 'skills', 'project', 'state', 'worktrees']);

const runInit = (cwd, args) => {
  const r = spawnSync(process.execPath, [INIT, ...args], { cwd, encoding: 'utf8', input: '' });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};

const write = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const readJson = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const writeJson = (root, rel, obj) => write(root, rel, `${JSON.stringify(obj, null, 2)}\n`);
const writeWorkflow = (root, obj) => writeJson(root, WORKFLOW, obj);
const rmRf = (dir) => fs.rmSync(dir, { recursive: true, force: true });

/** 最小引擎夹具：三个引擎文件（其一在子目录 lib/）+ manifest + workflow.json。
 *  version 同时写进文件内容，升级前后可按内容分辨新旧；extraFiles 追加/覆盖任意相对路径。 */
function makeEngine(root, { version = '1.0.0', descriptorVersion = 2, layout, extraFiles = {} } = {}) {
  const files = {
    [`${DM}/scripts/a.mjs`]: `export const a = '${version}';\n`,
    [`${DM}/scripts/lib/util.mjs`]: `export const util = '${version}';\n`,
    [`${DM}/hooks/h.mjs`]: `export const h = '${version}';\n`,
  };
  for (const [rel, text] of Object.entries(extraFiles)) files[rel] = text;
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  const manifest = {
    name: 'demo-engine', version, descriptorVersion,
    engine: { code: [`${DM}/scripts/`, `${DM}/hooks/`] },
    project: { config: [WORKFLOW] },
  };
  if (layout) manifest.layout = layout;
  writeJson(root, MANIFEST, manifest);
  writeWorkflow(root, { version: 1, projectName: 'demo-project', baseBranch: 'main' });
}

/** 临时宿主仓（git init + 最小引擎）。 */
function makeHost(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-upg-'));
  spawnSync('git', ['init', '-q'], { cwd: dir });
  makeEngine(dir, opts);
  return dir;
}

/** 引擎源 = 宿主同款目录 + 自己的锁（完整发行面）。 */
function makeSource(opts = {}) {
  const dir = makeHost(opts);
  const r = runInit(dir, ['refresh-lock']);
  assert.equal(r.status, 0, `引擎源重签锁应成功：${r.out}`);
  return dir;
}

/** 目录树指纹（不含 .git 与运行态 state/）：被拒/回滚的升级不得改动目标任何受管文件。 */
function treeHash(root) {
  const h = createHash('sha256');
  const walk = (abs, rel) => {
    for (const name of fs.readdirSync(abs).sort()) {
      if (rel === '' && name === '.git') continue;
      if (rel === DM && name === 'state') continue;
      const r = rel ? `${rel}/${name}` : name;
      const p = path.join(abs, name);
      if (fs.statSync(p).isDirectory()) walk(p, r);
      else h.update(`${r}\0${fs.readFileSync(p)}\0`);
    }
  };
  walk(root, '');
  return h.digest('hex');
}

/** 契约根不变量（repo-layout I1）：.dockmaster/ 根只有 5 个契约 JSON + 白名单目录。 */
function contractRootStrays(root) {
  return fs.readdirSync(path.join(root, DM)).filter((name) => {
    const st = fs.lstatSync(path.join(root, DM, name));
    return st.isDirectory() ? !ROOT_DIRS.has(name) : !ROOT_FILES.has(name);
  });
}

const doctorCheck = (r, id) => JSON.parse(r.stdout).checks.find((c) => c.id === id);

// ---- doctor：配置校验与引擎运行时同一把尺 ----

test('doctor：未知顶层键判 error 并给出近似键与修法；改正后 config.keys 回绿', () => {
  const dir = makeHost();
  try {
    writeWorkflow(dir, { version: 1, projectName: 'demo-project', baseBranch: 'main', testComnd: 'npm test' });
    const text = runInit(dir, ['doctor']);
    assert.notEqual(text.status, 0, '未知顶层键下 doctor 非 0');
    assert.match(text.out, /✗ \[config\.keys\] .*testComnd（你是不是想写 testCmd？）/);
    assert.match(text.out, /init\.mjs doctor/, '错误信息指路自检/修法');

    const json = runInit(dir, ['doctor', '--json']);
    assert.equal(json.status, 1);
    const report = JSON.parse(json.stdout);
    assert.equal(report.ok, false);
    assert.equal(report.checks.find((c) => c.id === 'config.keys').level, 'error');

    writeWorkflow(dir, { version: 1, projectName: 'demo-project', baseBranch: 'main', testCmd: 'npm test' });
    const fixed = runInit(dir, ['doctor', '--json']);
    assert.equal(doctorCheck(fixed, 'config.keys').level, 'ok', `改正后应回绿：${fixed.out}`);
  } finally {
    rmRf(dir);
  }
});

test('doctor：version 比引擎新判 error（指路 upgrade）；嵌套未知键只 warn，且 --json 的 stdout 不被告警污染', () => {
  const dir = makeHost();
  try {
    writeWorkflow(dir, { version: 2, projectName: 'demo-project', baseBranch: 'main' });
    const newer = runInit(dir, ['doctor', '--json']);
    const v = doctorCheck(newer, 'config.keys');
    assert.equal(v.level, 'error');
    assert.match(v.message, /version=2 超出本引擎支持的范围.*配置来自更新的引擎.*init\.mjs upgrade --from/);

    writeWorkflow(dir, { version: 1, projectName: 'demo-project', baseBranch: 'main', layout: { codeRootz: ['app/'] } });
    const nested = runInit(dir, ['doctor', '--json']);
    const n = doctorCheck(nested, 'config.keys');
    assert.equal(n.level, 'warn', `嵌套未知键是 warn 不是 error：${nested.out}`);
    assert.match(n.message, /layout 里有引擎会忽略的未知键：codeRootz/);
    assert.equal(nested.stderr.trim(), '', 'doctor 用 onWarn 收集告警，不往 stderr 另打一遍');
  } finally {
    rmRf(dir);
  }
});

// ---- doctor：锁漂移点名到文件 ----

test('doctor 对锁漂移点名：missing / changed / extra 各列文件名，--json 带完整文件清单', () => {
  const dir = makeHost();
  try {
    assert.equal(runInit(dir, ['refresh-lock']).status, 0);
    fs.unlinkSync(path.join(dir, DM, 'hooks', 'h.mjs')); // missing：锁里有、盘上没有
    write(dir, `${DM}/scripts/a.mjs`, 'tampered\n'); // changed：内容与锁不符
    write(dir, `${DM}/scripts/host-own.mjs`, 'host owned\n'); // extra：不在任何锁里
    const text = runInit(dir, ['doctor']);
    assert.notEqual(text.status, 0, '漂移下 doctor 非 0');
    assert.match(text.out, /✗ \[engine\.lock\] 引擎锁漂移：missing=1 changed=1 extra=1/);
    const block = text.out.slice(text.out.indexOf('[engine.lock]'));
    assert.match(block, /missing（1；[^\n]*\n\s+\.dockmaster\/hooks\/h\.mjs\n/, 'missing 点名');
    assert.match(block, /changed（1；[^\n]*\n\s+\.dockmaster\/scripts\/a\.mjs\n/, 'changed 点名');
    assert.match(block, /extra（1；[^\n]*\n\s+\.dockmaster\/scripts\/host-own\.mjs/, 'extra 点名');

    const json = runInit(dir, ['doctor', '--json']);
    assert.equal(json.status, 1);
    assert.deepEqual(doctorCheck(json, 'engine.lock').files, {
      missing: ['.dockmaster/hooks/h.mjs'],
      changed: ['.dockmaster/scripts/a.mjs'],
      extra: ['.dockmaster/scripts/host-own.mjs'],
    });
  } finally {
    rmRf(dir);
  }
});

test('doctor 点名每类最多 20 个 + 计数；--json 仍是完整清单', () => {
  const dir = makeHost();
  try {
    assert.equal(runInit(dir, ['refresh-lock']).status, 0);
    for (let i = 1; i <= 25; i += 1) write(dir, `${DM}/hooks/extra-${String(i).padStart(2, '0')}.mjs`, 'x\n');
    const text = runInit(dir, ['doctor']);
    const block = text.out.slice(text.out.indexOf('[engine.lock]'));
    assert.match(block, /extra（25；/);
    assert.equal((block.match(/\.dockmaster\/hooks\/extra-\d+\.mjs/g) ?? []).length, 20, '文本只列 20 个');
    assert.match(block, /另 5 个未列出/);
    assert.equal(doctorCheck(runInit(dir, ['doctor', '--json']), 'engine.lock').files.extra.length, 25, 'JSON 列全');
  } finally {
    rmRf(dir);
  }
});

// ---- 备份不落契约根（repo-layout I1）：init --force / migrate ----

const listConfigBackups = (root) => {
  const d = path.join(root, DM, 'state', 'backups', 'config');
  return fs.existsSync(d) ? fs.readdirSync(d).sort() : [];
};

test('init --force / migrate：配置备份落 .dockmaster/state/backups/ 并打印路径；契约根不出现 .bak；dry-run 不落盘', () => {
  const dir = makeHost();
  try {
    const original = fs.readFileSync(path.join(dir, WORKFLOW), 'utf8');
    const forced = runInit(dir, ['init', '--force', '--defaults']);
    assert.equal(forced.status, 0, `init --force 应成功：${forced.out.slice(-600)}`);
    assert.match(forced.out, /原 workflow\.json 已备份: .*\.dockmaster[/\\]state[/\\]backups[/\\]config[/\\]workflow\.json\.\d{8}-\d{6}-\d{3}.*\.bak/, '输出打印备份路径');
    const backups = listConfigBackups(dir);
    assert.equal(backups.length, 1);
    assert.equal(fs.readFileSync(path.join(dir, DM, 'state', 'backups', 'config', backups[0]), 'utf8'), original, '备份是覆盖前的原文');
    assert.notEqual(fs.readFileSync(path.join(dir, WORKFLOW), 'utf8'), original, '配置已重建');
    assert.deepEqual(contractRootStrays(dir), [], '契约根不得出现 .bak（宿主引擎自测的 I1 不变量）');

    // migrate：补键前同样只往 state/backups/ 写备份；--dry-run 一个字节都不落
    writeWorkflow(dir, { version: 1, projectName: 'demo-project', baseBranch: 'main' });
    const before = listConfigBackups(dir);
    const dry = runInit(dir, ['migrate', '--dry-run']);
    assert.equal(dry.status, 0, dry.out);
    assert.match(dry.out, /\[dry-run\] 将补齐/);
    assert.deepEqual(listConfigBackups(dir), before, 'dry-run 不写备份');
    const mig = runInit(dir, ['migrate']);
    assert.equal(mig.status, 0, mig.out);
    assert.match(mig.out, /已补齐：.*（备份 .*\.dockmaster[/\\]state[/\\]backups[/\\]config[/\\]/);
    assert.equal(listConfigBackups(dir).length, before.length + 1);
    assert.deepEqual(contractRootStrays(dir), []);
    // 运行态目录不入库：migrate 自己兜了 .gitignore 的托管段
    assert.match(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), /\.dockmaster\/state\//);
  } finally {
    rmRf(dir);
  }
});
