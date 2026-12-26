// workflow-config.mjs 单测：descriptor v2 键解析与缺省回落 + 配置结构校验（版本门 / 未知键）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadWorkflowConfig, KNOWN_TOP_LEVEL_KEYS, WORKFLOW_CONFIG_VERSION, findUnknownTopLevelKeys, suggestKnownKeys,
} from '../scripts/workflow-config.mjs';

const wf = (obj) => ({ '.dockmaster/workflow.json': JSON.stringify(obj) });
const noop = () => {};

function tmpRepo(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfcfg-'));
  fs.mkdirSync(path.join(dir, '.dockmaster'), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return dir;
}

test('缺省：画像回落 src/、onboardingDocs=[AGENTS.md]、各观测面关闭', () => {
  const repo = tmpRepo();
  const cfg = loadWorkflowConfig(repo);
  assert.deepEqual(cfg.layout.codeRoots, ['src/']);
  assert.deepEqual(cfg.onboardingDocs, ['AGENTS.md']);
  assert.equal(cfg.knownIssuesDoc, null);
  assert.deepEqual(cfg.productPaths, []);
  assert.deepEqual(cfg.pushReviewNotes, []);
  assert.deepEqual(cfg.securityScan, { cmd: null, format: 'npm-audit' });
  assert.deepEqual(cfg.ci, { workflowName: 'test' });
  assert.deepEqual(cfg.obs, { apiPrefix: null, adminHeader: null, homeDir: null, homeEnvs: [], displayName: null });
});

test('显式配置全链生效', () => {
  const repo = tmpRepo({
    '.dockmaster/workflow.json': JSON.stringify({
      layout: { testRoots: ['tests/'], codeExts: ['.py'], commentSyntax: ['#'] },
      onboardingDocs: ['CONTRIBUTING.md'],
      knownIssuesDoc: 'BUGS.md',
      productPaths: ['app/'],
      pushReviewNotes: ['红线 A'],
      securityScan: { cmd: 'pip-audit -f json', format: 'pip-audit' },
      ci: { workflowName: 'ci' },
      obs: { apiPrefix: '/_gw', adminHeader: 'x-gw-admin', homeDir: '.mygw', homeEnvs: ['MYGW_HOME'], displayName: 'MyGw' },
    }),
  });
  const cfg = loadWorkflowConfig(repo);
  assert.deepEqual(cfg.layout.testRoots, ['tests/']);
  assert.deepEqual(cfg.layout.codeExts, ['.py']);
  assert.deepEqual(cfg.onboardingDocs, ['CONTRIBUTING.md']);
  assert.equal(cfg.knownIssuesDoc, 'BUGS.md');
  assert.deepEqual(cfg.productPaths, ['app/']);
  assert.deepEqual(cfg.pushReviewNotes, ['红线 A']);
  assert.equal(cfg.obs.apiPrefix, '/_gw');
  assert.equal(cfg.obs.homeDir, '.mygw');
});

test('engineGuard 是已知顶层键', () => {
  assert.equal(KNOWN_TOP_LEVEL_KEYS.has('engineGuard'), true);
  assert.equal(KNOWN_TOP_LEVEL_KEYS.has('layout'), true);
  assert.equal(KNOWN_TOP_LEVEL_KEYS.has('obs'), true);
});

test('BOM 容错', () => {
  const repo = tmpRepo({ '.dockmaster/workflow.json': '﻿{"projectName":"x"}' });
  const cfg = loadWorkflowConfig(repo);
  assert.equal(cfg.projectName, 'x');
});

test('autoApprove 缺省关：「超时即替人批准合并」只允许显式 opt-in（2026-12-19 审查）', () => {
  // init new 生成的 workflow.json 不写这个键——此前缺省开，新宿主漏配即生效
  const off = loadWorkflowConfig(tmpRepo({ '.dockmaster/workflow.json': '{"version":1}' }));
  assert.equal(off.autoApprove.enabled, false);
  assert.equal(off.autoApprove.timeoutMinutes, 3, '窗口与限次的缺省不变，只是不再默认启用');
  const on = loadWorkflowConfig(tmpRepo({ '.dockmaster/workflow.json': '{"version":1,"autoApprove":{"enabled":true,"timeoutMinutes":5}}' }));
  assert.deepEqual(on.autoApprove, { enabled: true, timeoutMinutes: 5, maxAutoRetry: 1, specBuild: { enabled: false } });
});

// ---- 配置结构校验（版本门 / 未知键）：配置错误不静默失效 ----

test('未知顶层键 fail-closed：拒绝加载，错误信息列键名 + 近似键 + 修法（此前只 warn，拼错的键让功能静默关闭）', () => {
  const repo = tmpRepo(wf({ version: 1, projectName: 'demo-project', testComnd: 'npm test', protctedPorts: ['8080'], base_branch: 'main', totallyNew: 1 }));
  assert.deepEqual(findUnknownTopLevelKeys(JSON.parse(fs.readFileSync(path.join(repo, '.dockmaster', 'workflow.json'), 'utf8'))).sort(), ['base_branch', 'protctedPorts', 'testComnd', 'totallyNew']);
  assert.throws(() => loadWorkflowConfig(repo, { onWarn: noop }), (e) => {
    assert.match(e.message, /拒绝加载/);
    assert.match(e.message, /testComnd（你是不是想写 testCmd？）/);
    assert.match(e.message, /protctedPorts（你是不是想写 [^）]*protectedPorts？）/);
    assert.match(e.message, /base_branch（你是不是想写 baseBranch？）/);
    assert.match(e.message, /、totallyNew。/, '无近似键的未知键只列键名');
    assert.match(e.message, /改正拼写或删除/, '给出修法');
    assert.match(e.message, /orch-config\.md/, '指向合法键清单');
    assert.match(e.message, /init\.mjs doctor/, '指向自检命令');
    return true;
  });
});

test('近似键提示：大小写与下划线差异优先，其次编辑距离（短键更严）', () => {
  assert.deepEqual(suggestKnownKeys('TESTCMD', KNOWN_TOP_LEVEL_KEYS), ['testCmd']);
  assert.deepEqual(suggestKnownKeys('gate_Timeout_Minutes', KNOWN_TOP_LEVEL_KEYS), ['gateTimeoutMinutes']);
  assert.deepEqual(suggestKnownKeys('reviewMaxTurn', KNOWN_TOP_LEVEL_KEYS), ['reviewMaxTurns']);
  assert.deepEqual(suggestKnownKeys('ci', KNOWN_TOP_LEVEL_KEYS), [], '已知键本身不是候选');
  assert.deepEqual(suggestKnownKeys('zz', KNOWN_TOP_LEVEL_KEYS), [], '短键编辑距离阈值 1：不硬凑');
});

test('version 版本门：比引擎新 → 报错「配置来自更新的引擎」并指路 upgrade；同版本 / 缺失正常加载', () => {
  const newer = WORKFLOW_CONFIG_VERSION + 1;
  assert.throws(() => loadWorkflowConfig(tmpRepo(wf({ version: newer, projectName: 'demo-project' }))), (e) => {
    assert.match(e.message, new RegExp(`version=${newer} 超出本引擎支持的范围（最高 ${WORKFLOW_CONFIG_VERSION}）`));
    assert.match(e.message, /配置来自更新的引擎/);
    assert.match(e.message, /init\.mjs upgrade --from/);
    return true;
  });
  // 版本门先于未知键：新引擎的配置带着本引擎不认识的键时，报的是「升级引擎」而不是一堆键名
  assert.throws(() => loadWorkflowConfig(tmpRepo(wf({ version: newer, someFutureKey: true }))), /配置来自更新的引擎/);
  const same = loadWorkflowConfig(tmpRepo(wf({ version: WORKFLOW_CONFIG_VERSION, projectName: 'demo-project' })), { onWarn: noop });
  assert.equal(same.version, WORKFLOW_CONFIG_VERSION);
  const unversioned = loadWorkflowConfig(tmpRepo(wf({ projectName: 'demo-project' })), { onWarn: noop });
  assert.equal(unversioned.version, null, 'version 缺失 = 未标注，照常加载');
});

test('version 非法（字符串 / 小数 / 0）：集中告警一次、不阻断，返回值按历史口径为 null 或原数', () => {
  for (const bad of ['1', 1.5, 0, -1]) {
    const notes = [];
    const cfg = loadWorkflowConfig(tmpRepo(wf({ version: bad })), { onWarn: (m) => notes.push(m) });
    assert.equal(notes.length, 1, `version=${JSON.stringify(bad)} 应恰好告警一次：${notes.join(' | ')}`);
    assert.match(notes[0], new RegExp(`version 应为正整数（当前 ${JSON.stringify(bad)}）`));
    assert.equal(cfg.projectName.length > 0, true, '配置其余部分照常生效');
  }
});

test('嵌套对象的未知键：只告警不阻断，全部经 onWarn（带所在对象路径与近似键）；开放对象不告警', () => {
  const notes = [];
  const cfg = loadWorkflowConfig(tmpRepo(wf({
    version: 1,
    obs: { apiPrefix: '/_gw', homeDirr: '.mygw' },
    layout: { codeRoots: ['app/'], codeRootz: ['x/'] },
    gates: { cppSyntax: { enabled: true, enabledd: true } },
    testCmd: { win32: ['run --x=1'], unxi: ['run --x=2'] },
    worker: { backend: 'claude', anythingGoes: true }, // $defs.engine：additionalProperties true，不告警
  })), { onWarn: (m) => notes.push(m) });
  assert.equal(cfg.obs.apiPrefix, '/_gw', '已知嵌套键照常生效');
  assert.deepEqual(cfg.layout.codeRoots, ['app/']);
  assert.equal(notes.length, 4, notes.join(' | '));
  const all = notes.join('\n');
  assert.match(all, /的 obs 里有引擎会忽略的未知键：homeDirr（你是不是想写 homeDir？）/);
  assert.match(all, /的 layout 里有引擎会忽略的未知键：codeRootz（你是不是想写 codeRoots？）/);
  assert.match(all, /的 gates\.cppSyntax 里有引擎会忽略的未知键：enabledd（你是不是想写 enabled？）/);
  assert.match(all, /的 testCmd 里有引擎会忽略的未知键：unxi/, '平台映射形态（$ref）里无近似键的未知键也点名');
});

test('嵌套未知键的缺省告警出口是 console.warn（带 [workflow-config] 前缀），不再静默', () => {
  const repo = tmpRepo(wf({ version: 1, layout: { codeRootz: ['x/'] } }));
  const seen = [];
  const orig = console.warn;
  console.warn = (m) => seen.push(String(m));
  try {
    loadWorkflowConfig(repo);
  } finally {
    console.warn = orig;
  }
  assert.equal(seen.length, 1);
  assert.match(seen[0], /^\[workflow-config\] .*codeRootz/);
});

test('顶层不是 JSON 对象：报错而不是 TypeError 崩溃', () => {
  assert.throws(() => loadWorkflowConfig(tmpRepo({ '.dockmaster/workflow.json': '[1,2]' })), /顶层必须是 JSON 对象（当前是数组）/);
  assert.throws(() => loadWorkflowConfig(tmpRepo({ '.dockmaster/workflow.json': '"x"' })), /顶层必须是 JSON 对象（当前是string）/);
  assert.deepEqual(findUnknownTopLevelKeys(null), []);
});
