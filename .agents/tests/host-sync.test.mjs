// host-sync.mjs 单测：合并语义（已有配置一个字节都不许丢）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mergeHostDoc, readJson, detectIndent } from '../scripts/host-sync.mjs';

test('合并：保留其他键、按 matcher 追加、按 type+command 去重', () => {
  const doc = {
    env: { FOO: '1' },
    permissions: { allow: ['Read'] },
    hooks: {
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'existing.sh' }] }],
      PostToolUse: [{ matcher: 'Write', hooks: [] }],
    },
  };
  const desc = {
    file: '.claude/settings.json',
    eventPath: ['hooks', 'PreToolUse'],
    defaults: { 'hooks.enabled': true },
    entries: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: 'existing.sh' }, { type: 'command', command: 'new.sh' }] },
      { matcher: 'Write', hooks: [{ type: 'command', command: 'guard.mjs' }] },
    ],
  };
  const changed = mergeHostDoc(doc, desc, 'test');
  assert.equal(changed, true);
  assert.deepEqual(doc.env, { FOO: '1' });
  assert.deepEqual(doc.permissions, { allow: ['Read'] });
  assert.equal(doc.hooks.enabled, true);
  assert.equal(doc.hooks.PreToolUse.find((e) => e.matcher === 'Bash').hooks.length, 2);
  assert.equal(doc.hooks.PreToolUse.find((e) => e.matcher === 'Write').hooks[0].command, 'guard.mjs');
  assert.equal(doc.hooks.PostToolUse.length, 1);
});

test('重复合并无副作用（幂等）', () => {
  const doc = { hooks: { PreToolUse: [] } };
  const desc = { file: 'f', eventPath: ['hooks', 'PreToolUse'], entries: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'x.mjs' }] }] };
  assert.equal(mergeHostDoc(doc, desc, 'f'), true);
  assert.equal(mergeHostDoc(doc, desc, 'f'), false);
  assert.equal(doc.hooks.PreToolUse[0].hooks.length, 1);
});

test('目标结构不是对象/数组时拒绝覆盖', () => {
  assert.throws(() => mergeHostDoc({ hooks: [] }, { file: 'f', eventPath: ['hooks', 'PreToolUse'], entries: [] }, 'f'));
  assert.throws(() => mergeHostDoc({ hooks: { PreToolUse: {} } }, { file: 'f', eventPath: ['hooks', 'PreToolUse'], entries: [] }, 'f'));
});

test('readJson 容忍 BOM 与空文件；非法 JSON 报错', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostsync-'));
  const bom = path.join(dir, 'bom.json');
  fs.writeFileSync(bom, '﻿{"a":1}');
  assert.deepEqual(readJson(bom), { a: 1 });
  const empty = path.join(dir, 'empty.json');
  fs.writeFileSync(empty, '');
  assert.deepEqual(readJson(empty), {});
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{');
  assert.throws(() => readJson(bad));
});

test('detectIndent：识别 4 空格与 tab', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hostsync-'));
  const f4 = path.join(dir, 'f4.json');
  fs.writeFileSync(f4, '{\n    "a": 1\n}\n');
  assert.equal(detectIndent(f4), 4);
  const ft = path.join(dir, 'ft.json');
  fs.writeFileSync(ft, '{\n\t"a": 1\n}\n');
  assert.equal(detectIndent(ft), '\t');
});
