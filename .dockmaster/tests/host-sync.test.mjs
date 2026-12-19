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

test('回收：引擎名下的失效 hook 条目被移除，宿主自己的 hook 不碰（2026-12-19 审查）', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'hostsync-reclaim-'));
  try {
    // 引擎当前的 hook 脚本在位；改名/搬家前的旧路径下脚本已不存在（遗骸）
    for (const f of ['.dockmaster/hooks/guard-base.mjs', '.dockmaster/hooks/policy-audit.mjs', '.dockmaster/hooks/other.mjs', 'tools/hooks/mine.mjs']) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), '');
    }
    const doc = {
      hooks: {
        PreToolUse: [
          { matcher: 'Edit|Write', hooks: [
            { type: 'command', command: 'node old-place/hooks/guard-base.mjs' }, // 悬空遗骸
            { type: 'command', command: 'node .dockmaster/hooks/guard-base.mjs' },
            { type: 'command', command: 'node .dockmaster/hooks/other.mjs' }, // 引擎命名空间里但不在期望集合
            { type: 'command', command: 'node tools/hooks/mine.mjs' }, // 宿主自己的，脚本在位
            { type: 'command', command: 'node tools/my-guard.sh' },
          ] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'node old-place/hooks/policy-audit.mjs' }, { type: 'command', command: 'node .dockmaster/hooks/policy-audit.mjs' }] },
          { matcher: 'Legacy', hooks: [{ type: 'command', command: 'node .dockmaster/hooks/removed.mjs' }] },
          { matcher: 'UserOnly', hooks: [{ type: 'command', command: 'node tools/hooks/mine.mjs' }, { type: 'command', command: 'sh tools/x.sh' }] },
          { matcher: 'Mixed', hooks: [{ type: 'command', command: 'node .dockmaster/hooks/old.mjs' }, { type: 'command', command: 'node user.sh' }] },
          { matcher: 'Empty', hooks: [] },
        ],
      },
    };
    const desc = {
      file: 'f',
      eventPath: ['hooks', 'PreToolUse'],
      entries: [
        { matcher: 'Edit|Write', hooks: [{ type: 'command', command: 'node .dockmaster/hooks/guard-base.mjs' }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: 'node .dockmaster/hooks/policy-audit.mjs' }] },
      ],
    };
    assert.equal(mergeHostDoc(doc, desc, 'f', { baseDir: repo }), true, '有回收即算改动');
    const group = (m) => doc.hooks.PreToolUse.find((e) => e.matcher === m);
    const cmds = (m) => (group(m)?.hooks ?? []).map((h) => h.command);
    assert.deepEqual(cmds('Edit|Write'), ['node .dockmaster/hooks/guard-base.mjs', 'node tools/hooks/mine.mjs', 'node tools/my-guard.sh'], '声明组：悬空遗骸与不在期望集合的引擎 hook 摘掉，宿主自己的留着');
    assert.deepEqual(cmds('Bash'), ['node .dockmaster/hooks/policy-audit.mjs']);
    assert.equal(group('Legacy'), undefined, '描述文件不再声明、组里只剩引擎 hook：整组移除');
    assert.deepEqual(cmds('UserOnly'), ['node tools/hooks/mine.mjs', 'sh tools/x.sh'], '未声明的组里宿主自己的 hook 原样保留');
    assert.deepEqual(cmds('Mixed'), ['node user.sh'], '未声明的组：只摘引擎 hook');
    assert.deepEqual(group('Empty'), { matcher: 'Empty', hooks: [] }, '原本就空的组不动');
    assert.equal(mergeHostDoc(doc, desc, 'f', { baseDir: repo }), false, '回收后重跑幂等');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('悬空判定只对项目级目标生效：不给 baseDir 就只认引擎命名空间（机器级目标的相对路径运行时才解析）', () => {
  const doc = { hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node old-place/hooks/policy-audit.mjs' }, { type: 'command', command: 'node .dockmaster/hooks/policy-audit.mjs' }] }] } };
  const desc = { file: 'f', eventPath: ['hooks', 'PreToolUse'], entries: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node .dockmaster/hooks/policy-audit.mjs' }] }] };
  assert.equal(mergeHostDoc(doc, desc, 'f'), false, '没有 baseDir：无法判定脚本是否还在，不动');
  assert.equal(doc.hooks.PreToolUse[0].hooks.length, 2);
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

// ── 技能投影（layout v4）────────────────────────────────────────────
// 源固定为真引擎 .dockmaster/skills/dockmaster（host-sync 按脚本位置取源），
// 目标在临时宿主仓里，验证 marker 归属判定与漂移口径。
import { syncProjectSkills } from '../scripts/host-sync.mjs';

test('投影：缺失→落盘两个扫描位+marker；二次 write/check 无漂移', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-proj-'));
  try {
    const first = syncProjectSkills(repo, { mode: 'write' });
    assert.ok(first.lines.some((l) => l.includes('已投影')), `应有落盘文案：${first.lines.join(' | ')}`);
    for (const root of ['.agents', '.claude']) {
      const dest = path.join(repo, root, 'skills', 'dockmaster');
      assert.ok(fs.existsSync(path.join(dest, 'SKILL.md')), `${root} 投影应有 SKILL.md`);
      assert.ok(fs.existsSync(path.join(dest, '.dockmaster-projection.json')), `${root} 投影应有 marker`);
    }
    const again = syncProjectSkills(repo, { mode: 'write' });
    assert.ok(again.lines.every((l) => l.includes('已是最新')), `二次应为最新：${again.lines.join(' | ')}`);
    const check = syncProjectSkills(repo, { mode: 'check' });
    assert.equal(check.drift, false, 'check 不应报漂移');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('投影：引擎源升级（目标被篡改）→ check 报漂移，write 刷新回源内容', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-proj-'));
  try {
    syncProjectSkills(repo, { mode: 'write' });
    const dest = path.join(repo, '.agents', 'skills', 'dockmaster', 'SKILL.md');
    fs.writeFileSync(dest, 'stale\n'); // 有 marker → 是我们的产物 → 视为过期
    const check = syncProjectSkills(repo, { mode: 'check' });
    assert.equal(check.drift, true, '过期应报漂移');
    const write = syncProjectSkills(repo, { mode: 'write' });
    assert.ok(write.lines.some((l) => l.includes('已刷新')), `应刷新：${write.lines.join(' | ')}`);
    assert.notEqual(fs.readFileSync(dest, 'utf8'), 'stale\n', '刷新后不应再是旧内容');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test('投影：用户自有同名技能（无 marker 且 SKILL.md 不同）永不覆盖', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-proj-'));
  try {
    const dest = path.join(repo, '.agents', 'skills', 'dockmaster');
    fs.mkdirSync(dest, { recursive: true });
    fs.writeFileSync(path.join(dest, 'SKILL.md'), '# 我自己的 dockmaster 技能\n');
    const write = syncProjectSkills(repo, { mode: 'write' });
    assert.ok(write.lines.some((l) => l.includes('不覆盖')), `应跳过：${write.lines.join(' | ')}`);
    assert.equal(fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8'), '# 我自己的 dockmaster 技能\n', '用户内容必须原样');
    const check = syncProjectSkills(repo, { mode: 'check' });
    assert.equal(check.drift, true, 'check 应把无法收编的冲突报为漂移（提示人工处理）');
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
