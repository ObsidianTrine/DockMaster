#!/usr/bin/env node
// package-engine.mjs — 母仓发版工具：把指定 tag 的引擎面打成 GitHub Release 资产包 + SHA256SUMS。
//
// 分发边界（portability.md「源码发布」模型）：Dockmaster 零构建、源码即产物，引擎以
// `.dockmaster/` 目录嵌入宿主仓。资产包只含**引擎面**：
//   • 文件清单 = 同 tag 的 `.dockmaster/engine.lock.json` 的 files 键（已签名的精确引擎面，
//     含 engine-manifest.json 与 workflow.schema.json 本体）；
//   • 追加 `.dockmaster/engine.lock.json` 本体——宿主 `init.mjs upgrade --from` 以引擎源的
//     锁为基线，包里没有锁升级就无从校验；
//   • 不含宿主项目面（workflow.json / project/*，归 `init new` 骨架重建）与任何运行期目录。
// zip 内路径带 `.dockmaster/` 前缀，宿主解压到仓根即得引擎目录。
// 零第三方依赖；压缩容器用 `git archive --format=zip`（git 本就是引擎硬依赖，跨三平台）。
//
// 用法：node .dockmaster/project/release/package-engine.mjs <tag> [--out <dir>]
//   node .dockmaster/project/release/package-engine.mjs v1.0.0
// 退出码：0 = 产出 zip + SHA256SUMS；1 = tag/manifest/lock 缺失或 git archive 失败。

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function die(msg) {
  console.error(`✗ ${msg}`);
  process.exit(1);
}

const REPO = (() => {
  try {
    return path.resolve(execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
  }
})();

const tag = process.argv[2];
if (!tag || tag.startsWith('--')) die('用法：node .dockmaster/project/release/package-engine.mjs <tag> [--out <dir>]（tag 形如 v1.0.0）');
const outIdx = process.argv.indexOf('--out');
const outDir = path.resolve(outIdx > 0 ? process.argv[outIdx + 1] ?? 'release-assets' : path.join(REPO, 'release-assets'));

const show = (rel) => {
  try {
    return execFileSync('git', ['show', `${tag}:${rel}`], { cwd: REPO, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  } catch {
    return null;
  }
};

const lockText = show('.dockmaster/engine.lock.json');
if (!lockText) die(`tag ${tag} 上没有 .dockmaster/engine.lock.json——发版前必须 refresh-lock 并合入 main`);
let lock;
try {
  lock = JSON.parse(lockText.replace(/^﻿/, ''));
} catch (e) {
  die(`引擎锁不可解析：${e.message}`);
}
const faceFiles = Object.keys(lock.files ?? {});
if (!faceFiles.length) die('引擎锁 files 为空——锁损坏，先在源仓 refresh-lock');

// 自保校验：清单本体与 schema 是引擎面的身份文件，缺了说明锁与清单失配
for (const must of ['.dockmaster/engine-manifest.json', '.dockmaster/workflow.schema.json']) {
  if (!faceFiles.includes(must)) die(`引擎锁未覆盖 ${must}——manifest.engine 声明失配，先修边界再打包`);
}

// 打包清单 = 引擎面 + 锁本体（upgrade --from 的基线）
const packageFiles = [...new Set([...faceFiles, '.dockmaster/engine.lock.json'])].sort();

const manifestText = show('.dockmaster/engine-manifest.json');
let engineVersion = 'unknown';
try {
  engineVersion = JSON.parse(manifestText.replace(/^﻿/, '')).version ?? engineVersion;
} catch { /* 版本展示用，失败不阻断 */ }
if (!tag.slice(1).startsWith(String(engineVersion))) {
  console.warn(`⚠ tag ${tag} 与引擎版本 ${engineVersion} 不同缀——确认这是要打的版本`);
}

fs.mkdirSync(outDir, { recursive: true });
const zipPath = path.join(outDir, `dockmaster-engine-${tag.slice(1)}.zip`);
try {
  execFileSync('git', ['archive', '--format=zip', '-o', zipPath, tag, '--', ...packageFiles], { cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'] });
} catch (e) {
  die(`git archive 失败：${String(e.message).trim()}`);
}

const zip = fs.readFileSync(zipPath);
const sha = createHash('sha256').update(zip).digest('hex');
const sumsPath = path.join(outDir, 'SHA256SUMS');
fs.writeFileSync(sumsPath, `${sha}  ${path.basename(zipPath)}\n`);

console.log(`✓ 引擎资产包：${zipPath}`);
console.log(`  引擎版本 ${engineVersion}，${packageFiles.length} 个文件（引擎面 ${faceFiles.length} + 锁本体 1）`);
console.log(`  SHA256：${sha}`);
console.log(`  SHA256SUMS：${sumsPath}`);
