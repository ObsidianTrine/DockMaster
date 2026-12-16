// portability-lint.mjs 单测：配置驱动模式、allowlist 豁免、基线棘轮。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { lintEngine, checkAgainstBaseline, collectPatterns } from '../scripts/portability-lint.mjs';

function repoWith({ manifest, cfg, code }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'portlint-'));
  fs.mkdirSync(path.join(dir, '.dockmaster', 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.dockmaster', 'engine-manifest.json'), JSON.stringify(manifest));
  fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify(cfg));
  fs.writeFileSync(path.join(dir, '.dockmaster', 'scripts', 'x.mjs'), code);
  return dir;
}

const manifest = {
  portabilityLint: {
    scope: ['.dockmaster/scripts/'],
    baseline: '.dockmaster/portability-baseline.json',
    deriveFromConfig: ['projectName', 'protectedPorts'],
    bannedPatterns: [],
  },
};

test('从 projectName / protectedPorts 派生模式', () => {
  const dir = repoWith({
    manifest,
    cfg: { projectName: 'acme', protectedPorts: ['9000'], engineGuard: { bannedLiterals: ['legacy'], allowlist: [] } },
    code: '// acme 9000 legacy\n',
  });
  const pats = collectPatterns(dir);
  assert.ok(pats.some((p) => p.id === 'config:projectName'));
  assert.ok(pats.some((p) => p.id === 'config:port:9000'));
  assert.ok(pats.some((p) => p.id === 'literal:legacy'));
});

test('allowlist 先抹除：兼容承诺不计入命中', () => {
  const dir = repoWith({
    manifest,
    cfg: {
      projectName: 'acme',
      protectedPorts: [],
      engineGuard: {
        bannedLiterals: ['acme'],
        allowlist: [{ id: 'legacy-env', pattern: 'ACME_[A-Z_]+' }],
      },
    },
    code: "const home = process.env.ACME_HOME;\n// acme leaked\n",
  });
  const { totals, hits } = lintEngine(dir);
  assert.equal(totals['literal:acme'], 1);
  assert.equal(hits.filter((h) => h.pattern === 'literal:acme').length, 1);
});

test('基线棘轮：超基线违规、等于基线通过', () => {
  const dir = repoWith({
    manifest,
    cfg: { projectName: 'acme', protectedPorts: [], engineGuard: { bannedLiterals: [], allowlist: [] } },
    code: '// acme\n',
  });
  const first = checkAgainstBaseline(dir);
  assert.equal(first.violations.length, 1);
  fs.writeFileSync(path.join(dir, '.dockmaster', 'portability-baseline.json'), JSON.stringify({ totals: first.totals }));
  const second = checkAgainstBaseline(dir);
  assert.equal(second.violations.length, 0);
});
