// version-sync.test.mjs — 版本权威源一致性：engine-manifest / package.json / engine.lock。
// 母仓自举专属（宿主项目没有根 package.json 镜像，test-gate 按文件存在与否条件执行）。
// 位置在 .dockmaster/project/gate/ → 上溯三级是仓库根。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/^﻿/, ''));

test('engine-manifest.version 与 package.json / engine.lock 一致', () => {
  const man = read('.dockmaster/engine-manifest.json');
  const pkg = read('package.json');
  const lock = read('.dockmaster/engine.lock.json');
  assert.equal(pkg.version, man.version, 'package.json.version 必须与 engine-manifest.version 一致');
  assert.equal(lock.engine?.version, man.version, 'engine.lock.engine.version 必须与 engine-manifest.version 一致');
});

test('engine.lock 的引擎名与 manifest 一致', () => {
  const man = read('.dockmaster/engine-manifest.json');
  const lock = read('.dockmaster/engine.lock.json');
  assert.equal(lock.engine?.name, man.name);
});
