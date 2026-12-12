// paths.mjs 单测：layout v3 状态面/项目面解析（1.0.0 起只认新布局，无旧路径回退）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadLayout,
  resetLayoutCache,
  stateRoot,
  queueDir,
  auditFile,
  goalsFile,
  projectPath,
  worktreesRoot,
  externalContractPath,
} from '../scripts/orchestrator/paths.mjs';

function tmpRepo(manifest = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'paths-'));
  fs.mkdirSync(path.join(dir, '.agents'), { recursive: true });
  if (manifest) fs.writeFileSync(path.join(dir, '.agents', 'engine-manifest.json'), JSON.stringify(manifest));
  resetLayoutCache();
  return dir;
}

const MANIFEST = {
  layout: {
    version: 3,
    state: '.agents/state',
    project: '.agents/project',
    worktrees: '.agents/worktrees',
    externalContracts: { collisionMarker: '.agents/orchestrator/.orch-collision.flag' },
  },
};

test('无 manifest：缺省 layout v3 路径，状态面未创建时指向新路径', () => {
  const repo = tmpRepo();
  const l = loadLayout(repo);
  assert.equal(l.state, '.agents/state');
  assert.equal(l.project, '.agents/project');
  assert.equal(stateRoot(repo), path.join(repo, '.agents', 'state'));
  assert.equal(queueDir(repo), path.join(repo, '.agents', 'state', 'queue'));
});

test('旧状态目录存在也不回退：stateRoot 只认 manifest.layout.state', () => {
  const repo = tmpRepo(MANIFEST);
  fs.mkdirSync(path.join(repo, '.agents', 'orchestrator', 'queue'), { recursive: true });
  resetLayoutCache();
  assert.equal(stateRoot(repo), path.join(repo, '.agents', 'state'));
  assert.equal(queueDir(repo), path.join(repo, '.agents', 'state', 'queue'));
});

test('审计账固定为 state/audit/policy.jsonl（不读旧文件）', () => {
  const repo = tmpRepo(MANIFEST);
  fs.mkdirSync(path.join(repo, '.agents', 'policy'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'policy', 'audit.jsonl'), '{}\n');
  resetLayoutCache();
  assert.equal(auditFile(repo), path.join(repo, '.agents', 'state', 'audit', 'policy.jsonl'));
});

test('goals.md 固定为 project/goals.md（不读旧状态面）', () => {
  const repo = tmpRepo(MANIFEST);
  fs.mkdirSync(path.join(repo, '.agents', 'orchestrator'), { recursive: true });
  fs.writeFileSync(path.join(repo, '.agents', 'orchestrator', 'goals.md'), '# goals\n');
  resetLayoutCache();
  assert.equal(goalsFile(repo), path.join(repo, '.agents', 'project', 'goals.md'));
});

test('project/worktrees/外部契约路径按 manifest 解析', () => {
  const repo = tmpRepo(MANIFEST);
  assert.equal(projectPath(repo, 'gate', 'test-gate.py'), path.join(repo, '.agents', 'project', 'gate', 'test-gate.py'));
  assert.equal(worktreesRoot(repo), path.join(repo, '.agents', 'worktrees'));
  assert.equal(
    externalContractPath(repo, 'collisionMarker'),
    path.join(repo, '.agents', 'orchestrator', '.orch-collision.flag'),
  );
});
