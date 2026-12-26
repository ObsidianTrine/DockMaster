// lock.mjs — 引擎安装锁（版本 + 每文件 sha256），供 doctor 检漂移、upgrade 对账。
// lock 文件是生成物，建议随仓库提交：团队成员 clone 后 doctor 能立刻发现引擎文件漂移。

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const LOCK_FILE = '.dockmaster/engine.lock.json';

/** 引擎指纹：文本文件按 LF 归一再哈希——同一内容在 LF/CRLF 检出下锁值一致，
 *  避免 Windows core.autocrlf=true 的仓库因检出换行而报假漂移。引擎面全部是文本文件。 */
function sha256Text(file) {
  return hashEngineText(fs.readFileSync(file, 'utf8'));
}

/** 文本 → 引擎指纹（与锁同口径）。供尚未落盘的内容预先算哈希：upgrade 的目标 manifest 是
 *  「源的引擎面 + 目标自己的 project 段」合并出来的，要在写盘之前就得到它将来的锁值。 */
export function hashEngineText(text) {
  return createHash('sha256').update(String(text).replace(/\r\n/g, '\n')).digest('hex');
}

/** 锁/清单里的条目是**数据**：仓库相对路径必须安全（不得绝对、不得含 .. 或反斜杠），
 *  否则 path.join(repoRoot, rel) 会把读写带出仓库根。 */
export function isSafeRel(rel) {
  return typeof rel === 'string' && rel !== ''
    && !path.isAbsolute(rel) && !/^[A-Za-z]:/.test(rel) && !rel.includes('\\')
    && rel.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

/** semver 解析（major.minor.patch[-prerelease][+build]；minor/patch 可缺省按 0）。不是 semver → null。 */
export function parseSemver(v) {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(String(v ?? '').trim());
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: m[2] === undefined ? 0 : Number(m[2]),
    patch: m[3] === undefined ? 0 : Number(m[3]),
    pre: m[4] ? m[4].split('.') : [],
  };
}

/** semver 比较：负数 a<b、0 相等、正数 a>b。有预发布标签的版本小于同号正式版（1.0.0-rc.1 < 1.0.0）。 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) throw new Error(`无法比较版本：${JSON.stringify(a)} / ${JSON.stringify(b)}`);
  for (const k of ['major', 'minor', 'patch']) {
    if (pa[k] !== pb[k]) return pa[k] - pb[k];
  }
  // 走到这里至少一方没有预发布标签：没有的一方更高（1.0.0-rc.1 < 1.0.0）
  if (pa.pre.length === 0 || pb.pre.length === 0) return pb.pre.length - pa.pre.length;
  for (let i = 0; i < Math.max(pa.pre.length, pb.pre.length); i += 1) {
    const x = pa.pre[i];
    const y = pb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x);
    const ny = /^\d+$/.test(y);
    if (nx && ny) {
      if (Number(x) !== Number(y)) return Number(x) - Number(y);
    } else if (nx !== ny) {
      return nx ? -1 : 1; // 数字标识符 < 字母标识符
    } else if (x !== y) {
      return x < y ? -1 : 1;
    }
  }
  return 0;
}

/** 递归收集文件（跳过隐藏目录与 node_modules）。 */
function walk(abs, out) {
  let st;
  try {
    st = fs.statSync(abs);
  } catch {
    return;
  }
  if (st.isFile()) {
    out.push(abs);
    return;
  }
  if (!st.isDirectory()) return;
  let entries;
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    walk(path.join(abs, e.name), out);
  }
}

/** 清单里 engine 面的全部文件（code + templates + tests + docs + manifest 自身）。 */
export function collectEngineFiles(repoRoot, manifest) {
  const rels = [];
  for (const key of ['code', 'templates', 'tests', 'docs']) {
    for (const rel of Array.isArray(manifest.engine?.[key]) ? manifest.engine[key] : []) rels.push(rel);
  }
  rels.push('.dockmaster/engine-manifest.json');

  const files = new Map(); // rel -> abs（去重）
  for (const rel of rels) {
    const abs = path.join(repoRoot, rel);
    const found = [];
    walk(abs, found);
    for (const f of found) {
      const r = path.relative(repoRoot, f).replace(/\\/g, '/');
      if (!files.has(r)) files.set(r, f);
    }
  }
  return [...files.values()].sort();
}

/** 计算锁内容。 */
export function computeEngineLock(repoRoot, manifest) {
  const files = collectEngineFiles(repoRoot, manifest);
  const map = {};
  for (const f of files) {
    map[path.relative(repoRoot, f).replace(/\\/g, '/')] = sha256Text(f);
  }
  return {
    engine: {
      name: manifest.name ?? 'dockmaster',
      version: manifest.version ?? '0.0.0',
      descriptorVersion: manifest.descriptorVersion ?? 1,
    },
    generatedAt: new Date().toISOString(),
    files: map,
  };
}

/** 读锁（缺失/损坏返回 null）。 */
export function readLock(repoRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(repoRoot, LOCK_FILE), 'utf8').replace(/^﻿/, ''));
  } catch {
    return null;
  }
}

/** 写锁（原子）。 */
export function writeLock(repoRoot, lock) {
  const file = path.join(repoRoot, LOCK_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(lock, null, 2)}\n`);
  fs.renameSync(tmp, file);
  return file;
}

/**
 * 对比锁与当前引擎文件。
 * @param {object} [lock=读盘上的锁] 显式给锁时按它对账（upgrade 在落盘新锁**之前**先验证目标）
 * @returns {{ok: boolean, missing: string[], changed: string[], extra: string[], lock: object|null}}
 */
export function verifyLock(repoRoot, manifest, lock = readLock(repoRoot)) {
  if (!lock || typeof lock !== 'object') return { ok: false, missing: [], changed: [], extra: [], lock: null };
  const current = computeEngineLock(repoRoot, manifest);
  const missing = [];
  const changed = [];
  for (const [rel, hash] of Object.entries(lock.files ?? {})) {
    if (!(rel in current.files)) missing.push(rel);
    else if (current.files[rel] !== hash) changed.push(rel);
  }
  const extra = Object.keys(current.files).filter((rel) => !(rel in (lock.files ?? {})));
  return { ok: !missing.length && !changed.length && !extra.length, missing, changed, extra, lock };
}

const DRIFT_HINTS = {
  missing: '锁里有、盘上没有（引擎文件被删）',
  changed: '内容与锁不符（引擎文件被改）',
  extra: '不在锁里：引擎旧版本的遗骸（重跑 init upgrade 会按旧锁修剪），或宿主自有文件（移出引擎目录或登记进 manifest）',
};

/** 锁漂移点名：每类一行标题 + 文件名（最多 limit 个，超出给计数）。只报计数不点名时，
 *  「extra=37」没人知道该删哪个文件——doctor 与 init 的漂移报告共用这一份。 */
export function lockDriftLines(v, limit = 20) {
  const lines = [];
  for (const kind of ['missing', 'changed', 'extra']) {
    const list = [...v[kind]].sort();
    if (!list.length) continue;
    lines.push(`  ${kind}（${list.length}；${DRIFT_HINTS[kind]}）：`);
    for (const rel of list.slice(0, limit)) lines.push(`    ${rel}`);
    if (list.length > limit) lines.push(`    …（另 ${list.length - limit} 个未列出）`);
  }
  return lines;
}

/** 漂移计数摘要（首行用；文件名见 lockDriftLines）。 */
export const lockDriftSummary = (v) => `missing=${v.missing.length} changed=${v.changed.length} extra=${v.extra.length}`;
