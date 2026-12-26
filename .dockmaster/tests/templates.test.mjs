// templates.test.mjs — 模板落盘、AGENTS.md 骨架与备份原语（scaffold.mjs）单测。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureTemplateFile, buildAgentsMd, backupFile } from '../scripts/lib/scaffold.mjs';

function tmpRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'templates-'));
  fs.mkdirSync(path.join(dir, '.dockmaster', 'templates', 'clang-format'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'templates', 'clang-format', 'clang-format'), 'ColumnLimit: 90\n');
  return dir;
}

test('ensureTemplateFile：缺失时落盘，二次运行保持不动', () => {
  const repo = tmpRepo();
  const entry = { template: 'clang-format/clang-format', to: '.clang-format' };
  const first = ensureTemplateFile(repo, entry);
  assert.equal(first.status, 'created');
  assert.equal(fs.readFileSync(path.join(repo, '.clang-format'), 'utf8'), 'ColumnLimit: 90\n');
  assert.equal(ensureTemplateFile(repo, entry).status, 'kept');
});

test('ensureTemplateFile：项目已有副本不被覆盖', () => {
  const repo = tmpRepo();
  fs.writeFileSync(path.join(repo, '.clang-format'), 'custom\n');
  const r = ensureTemplateFile(repo, { template: 'clang-format/clang-format', to: '.clang-format' });
  assert.equal(r.status, 'kept');
  assert.equal(fs.readFileSync(path.join(repo, '.clang-format'), 'utf8'), 'custom\n');
});

test('ensureTemplateFile：dry-run 不写盘', () => {
  const repo = tmpRepo();
  const r = ensureTemplateFile(repo, { template: 'clang-format/clang-format', to: '.clang-format' }, { dryRun: true });
  assert.equal(r.status, 'created');
  assert.equal(fs.existsSync(path.join(repo, '.clang-format')), false);
});

test('ensureTemplateFile：源缺失与目标非法', () => {
  const repo = tmpRepo();
  assert.equal(ensureTemplateFile(repo, { template: 'nope/x', to: '.x' }).status, 'missing');
  assert.equal(ensureTemplateFile(repo, { template: 'clang-format/clang-format', to: '../escape' }).status, 'invalid');
  assert.equal(ensureTemplateFile(repo, { template: 'clang-format/clang-format', to: 'D:/abs/.clang-format' }).status, 'invalid');
});

test('buildAgentsMd：声明 format 时包含代码格式节', () => {
  const md = buildAgentsMd({
    projectName: 'acme',
    format: [{ template: 'clang-format/clang-format', to: '.clang-format' }],
  });
  assert.ok(md.includes('## 代码格式'));
  assert.ok(md.includes('.clang-format'));
});

test('backupFile：副本落在指定备份目录而不是原文件旁边（契约根不出现 .bak）；同一时间戳不互相覆盖', () => {
  const repo = tmpRepo();
  const file = path.join(repo, '.dockmaster', 'workflow.json');
  const backupDir = path.join(repo, '.dockmaster', 'state', 'backups', 'config');
  try {
    assert.equal(backupFile(backupDir, file, 'x'), null, '原文件不存在 → null，且不建备份目录');
    assert.equal(fs.existsSync(backupDir), false);

    fs.writeFileSync(file, '{"version":1}');
    const first = backupFile(backupDir, file, '20261226-101112-345');
    assert.equal(first, path.join(backupDir, 'workflow.json.20261226-101112-345.bak'));
    assert.equal(fs.readFileSync(first, 'utf8'), '{"version":1}');
    assert.deepEqual(fs.readdirSync(path.join(repo, '.dockmaster')).sort(), ['state', 'templates', 'workflow.json'], '原文件旁边不得出现 .bak');

    fs.writeFileSync(file, '{"version":2}');
    const second = backupFile(backupDir, file, '20261226-101112-345');
    assert.equal(second, path.join(backupDir, 'workflow.json.20261226-101112-345.2.bak'), '同一时间戳的第二次备份追加序号');
    assert.equal(fs.readFileSync(first, 'utf8'), '{"version":1}', '前一份备份不被覆盖');

    assert.match(path.basename(backupFile(backupDir, file)), /^workflow\.json\.\d{8}-\d{6}-\d{3}(\.\d+)?\.bak$/, '缺省时间戳形态 YYYYMMDD-HHMMSS-mmm');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
