// workflow-config.mjs 单测：descriptor v2 键解析与缺省回落。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadWorkflowConfig, KNOWN_TOP_LEVEL_KEYS } from '../scripts/workflow-config.mjs';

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
