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

import { verifyLock, compareSemver, parseSemver, isSafeRel } from '../scripts/lib/lock.mjs';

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
 *  version 同时写进文件内容，升级前后可按内容分辨新旧；extraFiles 追加/覆盖任意相对路径；
 *  without 剔除默认引擎文件（构造故障注入等场景）。
 *  夹具刻意让 doctor 能全绿（host-sync 桩 + portabilityLint 配置与基线），这样才能断言「升级后 doctor 不红」。 */
function makeEngine(root, { version = '1.0.0', descriptorVersion = 2, layout, extraFiles = {}, without = [] } = {}) {
  const files = {
    [`${DM}/scripts/a.mjs`]: `export const a = '${version}';\n`,
    [`${DM}/scripts/lib/util.mjs`]: `export const util = '${version}';\n`,
    [`${DM}/hooks/h.mjs`]: `export const h = '${version}';\n`,
    // doctor 的 host 漂移检查会 spawn 宿主自己的 host-sync.mjs --check：桩脚本恒 0
    [`${DM}/scripts/host-sync.mjs`]: 'process.exit(0);\n',
    [`${DM}/portability-baseline.json`]: '{\n  "totals": {}\n}\n',
  };
  for (const rel of without) delete files[rel];
  for (const [rel, text] of Object.entries(extraFiles)) files[rel] = text;
  for (const [rel, text] of Object.entries(files)) write(root, rel, text);
  const manifest = {
    name: 'demo-engine', version, descriptorVersion,
    engine: { code: [`${DM}/scripts/`, `${DM}/hooks/`] },
    project: { config: [WORKFLOW] },
    portabilityLint: { scope: [`${DM}/scripts/`], baseline: `${DM}/portability-baseline.json` },
  };
  if (layout) manifest.layout = layout;
  writeJson(root, MANIFEST, manifest);
  writeWorkflow(root, { version: 1, projectName: 'demo-project', baseBranch: 'main', testCmd: 'npm test' });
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

// ---- upgrade：事务化升级 / 修剪 / 版本门 / 自检 ----

const STALE = [`${DM}/scripts/old.mjs`, `${DM}/scripts/legacy/deep.mjs`];
const OLD_ENGINE = { extraFiles: { [STALE[0]]: 'export const old = 1;\n', [STALE[1]]: 'export const deep = 1;\n' } };
const NEW_ENGINE = { version: '1.1.0', extraFiles: { [`${DM}/scripts/new.mjs`]: "export const newFile = '1.1.0';\n" } };
const content = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');
const backupDirs = (root) => {
  const d = path.join(root, DM, 'state', 'backups');
  return fs.existsSync(d) ? fs.readdirSync(d).sort() : [];
};

/** 宿主自己的 project 段：与引擎源的不同（源只有 config），合并后的 manifest 才是另一份。 */
const HOST_PROJECT = { config: [WORKFLOW], code: [`${DM}/project/gate/`] };

/** 旧引擎宿主（已重签锁）：宿主的锁里有 old.mjs 与 legacy/deep.mjs。 */
function makeOldHost(opts = OLD_ENGINE) {
  const dir = makeHost(opts);
  const manifest = readJson(dir, MANIFEST);
  manifest.project = HOST_PROJECT;
  writeJson(dir, MANIFEST, manifest);
  assert.equal(runInit(dir, ['refresh-lock']).status, 0);
  return dir;
}

test('upgrade 修剪：引擎源删掉的文件从宿主消失（旧锁有、新锁没有）并清理空目录；升级后引擎面与源的锁一致、doctor 不红', () => {
  const host = makeOldHost();
  const src = makeSource(NEW_ENGINE);
  try {
    assert.equal(runInit(host, ['doctor']).status, 0, '夹具前提：升级前 doctor 是绿的');
    const up = runInit(host, ['upgrade', '--from', src]);
    assert.equal(up.status, 0, up.out.slice(-1200));
    assert.match(up.out, /升级引擎面 1\.0\.0 → 1\.1\.0：更新 3、新增 1、不变 1/, '更新 a/h/util，新增 new.mjs，不变 host-sync 桩');
    assert.match(up.out, /已修剪 2 个陈旧引擎文件（在旧锁里、不在新锁里）：\r?\n\s+\.dockmaster\/scripts\/legacy\/deep\.mjs\r?\n\s+\.dockmaster\/scripts\/old\.mjs/, '逐个打印被修剪的文件');
    assert.match(up.out, /已清理因此变空的目录 1 个：\.dockmaster\/scripts\/legacy/);
    for (const rel of STALE) assert.equal(fs.existsSync(path.join(host, rel)), false, `${rel} 应被修剪`);
    assert.equal(fs.existsSync(path.join(host, DM, 'scripts', 'legacy')), false, '变空的目录应被清理');
    assert.equal(fs.existsSync(path.join(host, DM, 'scripts')), true, '顶层引擎目录不会被删');
    assert.match(content(host, `${DM}/scripts/a.mjs`), /1\.1\.0/, '引擎文件已是新版本');

    // 不变量 ①：升级后宿主引擎面与引擎源的锁完全一致（manifest 一项按目标合并结果重算）
    const manifest = readJson(host, MANIFEST);
    assert.equal(manifest.version, '1.1.0');
    assert.deepEqual(manifest.project, HOST_PROJECT, 'project 段保留目标自己的');
    const v = verifyLock(host, manifest);
    assert.equal(v.ok, true, `verifyLock 应 ok：missing=${v.missing} changed=${v.changed} extra=${v.extra}`);
    const { [MANIFEST]: srcMan, ...srcRest } = readJson(src, LOCK).files;
    const { [MANIFEST]: dstMan, ...dstRest } = readJson(host, LOCK).files;
    assert.deepEqual(dstRest, srcRest, '锁条目原样取自引擎源（不多不少）');
    assert.notEqual(dstMan, srcMan, 'manifest 的哈希按目标重算');

    // doctor 不红 + 结束时自动自检
    const doc = runInit(host, ['doctor']);
    assert.equal(doc.status, 0, `升级后 doctor 不红：${doc.out}`);
    assert.match(up.out, /── 自检（doctor；--skip-doctor 可跳过）──[\s\S]*✓ doctor 通过/, '升级结束自动跑 doctor');
    assert.match(up.out, /升级完成。下一步：\r?\n\s+node \.dockmaster\/project\/gate\/test-gate\.mjs/, '打印下一步（宿主门禁）');

    // 备份与事务日志：升级前副本按仓库相对路径存放；暂存目录已清理；契约根干净
    const [dirName] = backupDirs(host);
    assert.match(dirName, /^upgrade-\d{8}-\d{6}-\d{3}$/);
    const backupDir = path.join(host, DM, 'state', 'backups', dirName);
    assert.match(content(path.join(backupDir), `${DM}/scripts/a.mjs`), /1\.0\.0/, '备份里是升级前的副本');
    assert.equal(content(path.join(backupDir), STALE[0]), 'export const old = 1;\n', '被修剪的文件有备份');
    assert.equal(JSON.parse(content(path.join(backupDir), 'transaction.json')).status, 'applied');
    assert.deepEqual(contractRootStrays(host), [], '不变量 ④：契约根不出现备份文件（含补键式 upgrade 的配置备份）');
  } finally {
    rmRf(host);
    rmRf(src);
  }
});

test('upgrade --dry-run：只列计划，一个字节都不落盘（不建备份/暂存目录）', () => {
  const host = makeOldHost();
  const src = makeSource(NEW_ENGINE);
  try {
    const before = treeHash(host);
    const r = runInit(host, ['upgrade', '--from', src, '--dry-run']);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /\[dry-run\] 引擎文件 5 个：更新 3、新增 1、不变 1/);
    assert.match(r.out, /\[dry-run\] 将修剪 2 个陈旧引擎文件[^\r\n]*\r?\n\s+\.dockmaster\/scripts\/legacy\/deep\.mjs\r?\n\s+\.dockmaster\/scripts\/old\.mjs/, '只列不删');
    assert.match(r.out, /并清理因此变空的目录 1 个：\.dockmaster\/scripts\/legacy/);
    assert.equal(treeHash(host), before, 'dry-run 不改动任何文件');
    assert.equal(fs.existsSync(path.join(host, DM, 'state')), false, 'dry-run 不建备份/暂存目录');
  } finally {
    rmRf(host);
    rmRf(src);
  }
});

test('upgrade --no-prune：陈旧文件保留并如实提示；doctor 把它们判为 extra；--skip-doctor 不跑自检', () => {
  const host = makeOldHost();
  const src = makeSource(NEW_ENGINE);
  try {
    const up = runInit(host, ['upgrade', '--from', src, '--no-prune', '--skip-doctor']);
    assert.equal(up.status, 0, up.out.slice(-1200));
    for (const rel of STALE) assert.equal(content(host, rel).length > 0, true, `${rel} 应保留`);
    assert.match(up.out, /--no-prune：保留了 2 个陈旧引擎文件：\.dockmaster\/scripts\/legacy\/deep\.mjs, \.dockmaster\/scripts\/old\.mjs。它们从此不在任何锁里/);
    assert.doesNotMatch(up.out, /── 自检/, '--skip-doctor 跳过自检');
    const doc = runInit(host, ['doctor', '--json']);
    assert.equal(doc.status, 1);
    assert.deepEqual(doctorCheck(doc, 'engine.lock').files.extra, [...STALE].sort());
  } finally {
    rmRf(host);
    rmRf(src);
  }
});

test('upgrade：不在任何锁里的多余文件不删（可能是宿主自有）——结尾提示，doctor 点名；自检的 error 不改变升级退出码', () => {
  const host = makeOldHost();
  const own = `${DM}/scripts/host-own.mjs`;
  write(host, own, 'host owned\n'); // 宿主自己的文件：不在旧锁里
  const src = makeSource(NEW_ENGINE);
  try {
    const up = runInit(host, ['upgrade', '--from', src]);
    assert.equal(up.status, 0, '升级事务成功即 0：自检发现的是升级前就有的宿主问题');
    assert.equal(content(host, own), 'host owned\n', '宿主自有文件不动');
    assert.match(up.out, /不在任何锁里的多余文件 1 个（可能是宿主自有，未改动；doctor 会点名）：\.dockmaster\/scripts\/host-own\.mjs/);
    const doc = runInit(host, ['doctor', '--json']);
    assert.deepEqual(doctorCheck(doc, 'engine.lock').files.extra, [own], 'doctor 点名到文件');
  } finally {
    rmRf(host);
    rmRf(src);
  }
});

test('upgrade 事务：应用阶段失败 → 回滚到升级前并报错（已覆盖的文件复原、新建的文件与目录撤销、暂存清理），目标不停在半新半旧', () => {
  // 宿主里 .dockmaster/scripts/lib 是一个普通文件（宿主自有），新引擎要往 scripts/lib/ 写 util.mjs。
  // 应用按路径排序：hooks/h.mjs 已覆盖成新版、hooks/sub/x.mjs 连同新目录 hooks/sub 已新建、
  // scripts/a.mjs 已覆盖之后，建 scripts/lib 才失败——三类改动都必须回滚。
  const host = makeOldHost({ without: [`${DM}/scripts/lib/util.mjs`] });
  write(host, `${DM}/scripts/lib`, 'host owned\n');
  const src = makeSource({ version: '1.1.0', extraFiles: { [`${DM}/hooks/sub/x.mjs`]: "export const x = '1.1.0';\n" } });
  try {
    assert.equal(runInit(host, ['refresh-lock']).status, 0);
    const before = treeHash(host);
    const up = runInit(host, ['upgrade', '--from', src]);
    assert.notEqual(up.status, 0, '升级失败应非 0');
    assert.match(up.out, /升级失败，已回滚到升级前：.*\.dockmaster\/scripts\/lib 被一个同名文件占用，无法创建目录/);
    assert.equal(treeHash(host), before, `目标回到升级前（含宿主自有的 scripts/lib 文件）：${up.out.slice(-800)}`);
    assert.match(content(host, `${DM}/hooks/h.mjs`), /1\.0\.0/, '已覆盖成新版本的文件被复原');
    assert.match(content(host, `${DM}/scripts/a.mjs`), /1\.0\.0/);
    assert.equal(fs.existsSync(path.join(host, DM, 'hooks', 'sub')), false, '事务新建的文件与目录被撤销');
    assert.equal(JSON.parse(content(host, MANIFEST)).version, '1.0.0', 'manifest 未被替换');
    assert.deepEqual(contractRootStrays(host), []);
    const names = backupDirs(host);
    assert.equal(names.length, 1, `只留备份目录，暂存目录已清理：${names.join(', ')}`);
    assert.equal(JSON.parse(content(path.join(host, DM, 'state', 'backups', names[0]), 'transaction.json')).status, 'rolled-back');
  } finally {
    rmRf(host);
    rmRf(src);
  }
});

test('upgrade 事务：覆盖已存在文件时写失败（只读位）→ 已覆盖的文件复原、只读位原样保留', { skip: process.getuid?.() === 0 && 'root 不受只读位约束，注入无效' }, () => {
  const host = makeHost();
  const src = makeSource({ version: '1.1.0' });
  const ro = `${DM}/scripts/lib/util.mjs`; // 排序最后：它写失败时 a.mjs / h.mjs 已是新版
  try {
    assert.equal(runInit(host, ['refresh-lock']).status, 0);
    fs.chmodSync(path.join(host, ro), 0o444);
    const before = treeHash(host);
    const up = runInit(host, ['upgrade', '--from', src]);
    assert.notEqual(up.status, 0, '写失败应非 0');
    assert.match(up.out, /升级失败，已回滚到升级前/);
    assert.equal(treeHash(host), before, up.out.slice(-800));
    assert.equal(fs.statSync(path.join(host, ro)).mode & 0o777, 0o444, '只读位随备份复原');
  } finally {
    try {
      fs.chmodSync(path.join(host, ro), 0o644);
    } catch {
      /* 已不存在 */
    }
    rmRf(host);
    rmRf(src);
  }
});

test('版本门：拒绝降级（含预发布版低于正式版）；同版本允许重跑；被拒的升级一个字节都不写', () => {
  const host = makeHost({ version: '1.1.1' });
  const older = makeSource({ version: '1.0.0' });
  const pre = makeSource({ version: '1.1.1-rc.1' });
  const same = makeSource({ version: '1.1.1' });
  try {
    const before = treeHash(host);
    const down = runInit(host, ['upgrade', '--from', older]);
    assert.notEqual(down.status, 0);
    assert.match(down.out, /拒绝降级：引擎源 1\.0\.0 低于本仓 1\.1\.1/);
    const rc = runInit(host, ['upgrade', '--from', pre]);
    assert.notEqual(rc.status, 0);
    assert.match(rc.out, /拒绝降级：引擎源 1\.1\.1-rc\.1 低于本仓 1\.1\.1/);
    assert.equal(treeHash(host), before, '被拒的升级不动目标');
    assert.equal(fs.existsSync(path.join(host, DM, 'state')), false, '被拒的升级不建备份目录');

    const rerun = runInit(host, ['upgrade', '--from', same]);
    assert.equal(rerun.status, 0, rerun.out.slice(-800));
    assert.match(rerun.out, /升级引擎面 1\.1\.1 → 1\.1\.1：更新 0、新增 0、不变 4/, '同版本重跑：全部不变');
    assert.equal(runInit(host, ['doctor']).status, 0);
  } finally {
    for (const d of [host, older, pre, same]) rmRf(d);
  }
});

test('版本门：descriptorVersion / layout.version 与目标不同且没有迁移步骤 → 拒绝并说明', () => {
  const layout4 = { version: 4, state: `${DM}/state`, project: `${DM}/project`, worktrees: `${DM}/worktrees` };
  const host = makeHost({ layout: layout4 });
  const newerLayout = makeSource({ version: '1.1.0', layout: { ...layout4, version: 5 } });
  const newerDescriptor = makeSource({ version: '1.1.0', descriptorVersion: 3, layout: layout4 });
  const ok = makeSource({ version: '1.1.0', layout: layout4 });
  try {
    const before = treeHash(host);
    const lay = runInit(host, ['upgrade', '--from', newerLayout]);
    assert.notEqual(lay.status, 0);
    assert.match(lay.out, /layout\.version 不同（引擎源 v5 \/ 本仓 v4），而本版本的 upgrade 没有对应的目录布局迁移步骤——拒绝升级/);
    const desc = runInit(host, ['upgrade', '--from', newerDescriptor]);
    assert.notEqual(desc.status, 0);
    assert.match(desc.out, /descriptorVersion 不同（引擎源 v3 \/ 本仓 v2），而本版本的 upgrade 没有对应的配置迁移步骤——拒绝升级/);
    assert.equal(treeHash(host), before, '被拒的升级不动目标');
    assert.equal(fs.existsSync(path.join(host, DM, 'state')), false);
    // 版本号与 descriptor / layout 都对得上才放行
    const up = runInit(host, ['upgrade', '--from', ok, '--skip-doctor']);
    assert.equal(up.status, 0, up.out.slice(-800));
    assert.equal(JSON.parse(content(host, MANIFEST)).descriptorVersion, 2);
  } finally {
    for (const d of [host, newerLayout, newerDescriptor, ok]) rmRf(d);
  }
});

test('upgrade：发现上次中断的升级事务（日志停在 applying）时提示先恢复；本次仍可升级', () => {
  const host = makeOldHost();
  const src = makeSource(NEW_ENGINE);
  try {
    const staleDir = path.join(host, DM, 'state', 'backups', 'upgrade-20260101-000000-000');
    fs.mkdirSync(staleDir, { recursive: true });
    write(host, `${DM}/state/backups/upgrade-20260101-000000-000/transaction.json`, JSON.stringify({ status: 'applying' }));
    const up = runInit(host, ['upgrade', '--from', src, '--skip-doctor']);
    assert.equal(up.status, 0, up.out.slice(-800));
    assert.match(up.stderr, /发现未完成的升级事务：.*upgrade-20260101-000000-000.*先恢复再升级/);
  } finally {
    rmRf(host);
    rmRf(src);
  }
});

// ---- 版本门的零件：semver 比较与锁条目路径安全 ----

test('compareSemver：数值段逐位比较、预发布版低于正式版、数字标识符低于字母标识符；minor/patch 可缺省', () => {
  const sign = (a, b) => Math.sign(compareSemver(a, b));
  assert.equal(sign('1.2.3', '1.2.3'), 0);
  assert.equal(sign('1.10.0', '1.9.9'), 1, '按数值而非字典序');
  assert.equal(sign('1.0.0', '1.0.1'), -1);
  assert.equal(sign('1.0', '1.0.0'), 0, '缺省段按 0');
  assert.equal(sign('v1.0.0', '1.0.0'), 0, '容忍前导 v');
  assert.equal(sign('1.1.1-rc.1', '1.1.1'), -1, '预发布版低于正式版（回归：此前符号写反，降级门形同虚设）');
  assert.equal(sign('1.1.1', '1.1.1-rc.1'), 1);
  assert.equal(sign('1.0.0-alpha', '1.0.0-alpha.1'), -1, '预发布标识符多者更高');
  assert.equal(sign('1.0.0-alpha.1', '1.0.0-beta'), -1);
  assert.equal(sign('1.0.0-1', '1.0.0-alpha'), -1, '数字标识符低于字母标识符');
  assert.equal(sign('1.0.0-2', '1.0.0-10'), -1, '数字标识符按数值');
  assert.equal(sign('1.0.0+build.5', '1.0.0'), 0, '构建元数据不参与比较');
  assert.equal(parseSemver('not-semver'), null);
  assert.equal(parseSemver(''), null);
  assert.throws(() => compareSemver('abc', '1.0.0'), /无法比较版本/);
});

test('isSafeRel：锁/清单条目只接受仓库内相对路径（拒绝绝对路径、..、反斜杠、空段）', () => {
  assert.equal(isSafeRel('.dockmaster/scripts/init.mjs'), true);
  assert.equal(isSafeRel('a/../b'), false);
  assert.equal(isSafeRel('/etc/passwd'), false);
  assert.equal(isSafeRel('C:/Windows/x'), false);
  assert.equal(isSafeRel('a\\b'), false);
  assert.equal(isSafeRel('a//b'), false);
  assert.equal(isSafeRel(''), false);
  assert.equal(isSafeRel(undefined), false);
});
