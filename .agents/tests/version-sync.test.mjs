// version-sync.test.mjs — 版本权威源一致性：engine-manifest / package.json / engine.lock。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (rel) => JSON.parse(fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/^﻿/, ''));

test('engine-manifest.version 与 package.json / engine.lock 一致', () => {
  const man = read('.agents/engine-manifest.json');
  const pkg = read('package.json');
  const lock = read('.agents/engine.lock.json');
  assert.equal(pkg.version, man.version, 'package.json.version 必须与 engine-manifest.version 一致');
  assert.equal(lock.engine?.version, man.version, 'engine.lock.engine.version 必须与 engine-manifest.version 一致');
});

test('engine.lock 的引擎名与 manifest 一致', () => {
  const man = read('.agents/engine-manifest.json');
  const lock = read('.agents/engine.lock.json');
  assert.equal(lock.engine?.name, man.name);
});
