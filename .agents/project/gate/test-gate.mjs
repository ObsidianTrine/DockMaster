#!/usr/bin/env node
// test-gate.mjs — Dockmaster 母仓门禁（workflow.json 的 testCmd）。
//
// 串起引擎自测与各层自检：任一项非 0 即 RED。
// 未初始化 git 时跳过 agent-init doctor（doctor 依赖 git 根定位），并在输出里明确告警；
// 初始化 git 后必须重跑本门禁。

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

function hasGit() {
  const r = spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: REPO, encoding: 'utf8' });
  return r.status === 0 && String(r.stdout).trim() === 'true';
}

const checks = [
  ['engine tests', '.agents/scripts/run-tests.mjs', []],
  ['portability lint', '.agents/scripts/portability-lint.mjs', []],
  ['skill doctor', '.agents/scripts/skill-doctor.mjs', []],
  ['host drift', '.agents/scripts/host-sync.mjs', ['--check']],
  ['metrics doctor', '.agents/scripts/metrics.mjs', ['doctor']],
];

let red = false;
for (const [name, rel, args] of checks) {
  const script = path.join(REPO, rel);
  if (!fs.existsSync(script)) {
    console.error(`[gate] ${name}: MISSING ${rel}`);
    red = true;
    continue;
  }
  const r = spawnSync(process.execPath, [script, ...args], { cwd: REPO, stdio: 'inherit' });
  const ok = r.status === 0;
  console.log(`[gate] ${name}: ${ok ? 'PASS' : 'FAIL'}`);
  red ||= !ok;
}

if (hasGit()) {
  const doctor = path.join(REPO, '.agents/scripts/agent-init.mjs');
  const r = spawnSync(process.execPath, [doctor, 'doctor'], { cwd: REPO, stdio: 'inherit' });
  const ok = r.status === 0;
  console.log(`[gate] engine doctor: ${ok ? 'PASS' : 'FAIL'}`);
  red ||= !ok;
} else {
  console.warn('[gate] 未初始化 git，跳过 engine doctor；初始化 git 后必须重跑本门禁');
}

console.log(`[gate] RESULT: ${red ? 'RED' : 'GREEN'}`);
process.exit(red ? 1 : 0);
