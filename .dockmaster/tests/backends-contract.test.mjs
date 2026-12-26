// backends-contract.test.mjs — 四个真实后端（claude / zcode / codex / dsh 的 spawn()）的契约测试
// （p0-invariant-tests 卡 E3）。假 CLI（helpers/fake-cli-driver.cjs，按 FAKE_SPEC 切行为）经各后端
// 的 CLI 定位 seam 接入——不联网、不调用真实模型。覆盖四类：
//   ① 正常输出：usage 解析（各后端原生形态）、budget_snapshot 的 tokens_billable 口径（恒等于
//      billableTokens(tokens_in, tokens_out, tokens_cache_read)）、pid 可取；
//   ② 截断：最后一行半截 → 解析容错、结局仍由 close 给出（不抛、不挂）；
//   ③ 噪声：非 JSON 行 + stderr 429 签名 → 容错解析 + stderrTail 留痕（瞬态自动重试的口粮）；
//   ④ 挂起：不退出 → 熔断 killTree(pid) 后进程确实消失。
//   外加：seam 拒绝（ORCH_*_CLI 指向不存在）与 readonly 参数构造的行为面（argv/env 实拍）。
// 定位 seam：zcode/codex/dsh 的 ORCH_*_CLI 指向 .cjs 用当前 node 直跑；claude 的 spawn 写死
// PATH 形态（ORCH_CLAUDE_CLI 只作用探测），测试进程 PATH 前插假 bin（unix sh 包装 / win .cmd）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { claudeHeadlessBackend } from '../scripts/orchestrator/backends/claude-headless.mjs';
import { zcodeHeadlessBackend } from '../scripts/orchestrator/backends/zcode-headless.mjs';
import { codexHeadlessBackend } from '../scripts/orchestrator/backends/codex-headless.mjs';
import { dshHeadlessBackend } from '../scripts/orchestrator/backends/dsh-headless.mjs';
import { billableTokens } from '../scripts/orchestrator/budget.mjs';
import { killTree, isAlive } from '../scripts/orchestrator/kill-tree.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DRIVER = path.join(HERE, 'helpers', 'fake-cli-driver.cjs');

const CLI_ENV = { claude: null, zcode: 'ORCH_ZCODE_CLI', codex: 'ORCH_CODEX_CLI', dsh: 'ORCH_DSH_CLI' };
const BACKENDS = { claude: claudeHeadlessBackend, zcode: zcodeHeadlessBackend, codex: codexHeadlessBackend, dsh: dshHeadlessBackend };

/** 假 claude 可执行：spawn 写死 `claude`，测试把本目录前插到 PATH（unix shebang 脚本 / win .cmd）。 */
function makeClaudeBin() {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-bin-'));
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(bin, 'claude.cmd'), `@"${process.execPath}" "${DRIVER}" %*\r\n`);
  } else {
    const p = path.join(bin, 'claude');
    fs.writeFileSync(p, `#!/bin/sh\nexec "${process.execPath}" "${DRIVER}" "$@"\n`);
    fs.chmodSync(p, 0o755);
  }
  return bin;
}

const claudeBin = makeClaudeBin();
test.after(() => fs.rmSync(claudeBin, { recursive: true, force: true }));

/** 跑一次后端 spawn（进程内直调）：临时 env 注入 + 收集事件流。envPatch 是进子进程的正式通道。 */
async function runSpawn(backend, { spec, envPatch = {}, readonly = false, web = false, model = undefined, cliEnv = {}, prependPath = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-prompt-'));
  const promptFile = path.join(dir, 'prompt.md');
  fs.writeFileSync(promptFile, '# 目标\nFAKE PROMPT BODY（契约测试桩）\n');
  const saved = { ...cliEnv, PATH: process.env.PATH };
  const events = [];
  try {
    for (const [k, v] of Object.entries(cliEnv)) process.env[k] = v;
    if (prependPath) process.env.PATH = `${claudeBin}${path.delimiter}${process.env.PATH}`;
    const result = await BACKENDS[backend].spawn({
      promptFile,
      cwd: dir,
      onEvent: (e) => events.push(e),
      readonly,
      web,
      model,
      envPatch: { FAKE_SPEC: spec, ...envPatch },
    });
    return { result, events };
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const spawnedPid = (events) => events.find((e) => e.type === 'worker_spawned')?.pid;
const snapshots = (events) => events.filter((e) => e.type === 'budget_snapshot');

/** 通用不变量：每个 budget_snapshot 的 tokens_billable 恒等于可计费口径公式（防各后端口径漂移）。 */
function assertBillableInvariant(events, tag) {
  for (const s of snapshots(events)) {
    assert.equal(
      s.tokens_billable,
      billableTokens(s.tokens_in, s.tokens_out, s.tokens_cache_read),
      `${tag}：budget_snapshot 的 tokens_billable 必须与可计费口径公式一致`,
    );
  }
}

const sleep = (ms) => new Promise((r2) => setTimeout(r2, ms));
async function until(pred, what, deadlineMs = 10_000) {
  const at = Date.now();
  while (!pred()) {
    if (Date.now() - at > deadlineMs) assert.fail(`等待超时：${what}`);
    await sleep(50);
  }
}

// ---------------------------------------------------------------------------
// ① 正常输出：usage 解析 + tokens_billable 口径 + pid 可取
// ---------------------------------------------------------------------------

test('claude-ok：stream-json usage 解析（assistant 累计 + result 回填写 max），pid 可取', async () => {
  const { result, events } = await runSpawn('claude', { spec: 'claude-ok', prependPath: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'CLAUDE-CONTRACT-BLOCK');
  assert.equal(result.usage.tokensIn, 1800, 'result 回填：max(assistant 1500, result 1200+500+100)');
  assert.equal(result.usage.tokensOut, 260);
  assert.ok(Number.isInteger(spawnedPid(events)) && spawnedPid(events) > 0, 'worker_spawned 带 pid');
  const last = snapshots(events).at(-1);
  assert.deepEqual(
    { tokens_in: last.tokens_in, tokens_out: last.tokens_out, tokens_cache_read: last.tokens_cache_read, tokens_billable: last.tokens_billable },
    { tokens_in: 1800, tokens_out: 260, tokens_cache_read: 500, tokens_billable: 1560 },
    '可计费口径：(1800 − 缓存读 500) + 260',
  );
  assertBillableInvariant(events, 'claude');
});

test('zcode-ok：--json 单对象 usage（缓存读计入旧口径、billable 剔除），pid 可取', async () => {
  const { result, events } = await runSpawn('zcode', { spec: 'zcode-ok', cliEnv: { ORCH_ZCODE_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'Z-RESPONSE');
  assert.equal(result.usage.tokensIn, 850, 'inputTokens 500 + cacheRead 300 + cacheWrite 50');
  assert.equal(result.usage.tokensOut, 120);
  const last = snapshots(events).at(-1);
  assert.deepEqual(
    { tokens_in: last.tokens_in, tokens_out: last.tokens_out, tokens_cache_read: last.tokens_cache_read, tokens_billable: last.tokens_billable },
    { tokens_in: 850, tokens_out: 120, tokens_cache_read: 300, tokens_billable: 670 },
  );
  assert.ok(spawnedPid(events) > 0);
  assertBillableInvariant(events, 'zcode');
});

test('codex-ok：exec --json 事件流 usage（cached_input_tokens 并入）+ -o 最终消息即输出', async () => {
  const { result, events } = await runSpawn('codex', { spec: 'codex-ok', cliEnv: { ORCH_CODEX_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'CODEX-LAST-MESSAGE', '输出来自 -o 产物文件（编排器契约块解析面）');
  assert.equal(result.usage.tokensIn, 1000, 'input 800 + cached 200');
  assert.equal(result.usage.tokensOut, 150);
  const last = snapshots(events).at(-1);
  assert.deepEqual(
    { tokens_in: last.tokens_in, tokens_out: last.tokens_out, tokens_cache_read: last.tokens_cache_read, tokens_billable: last.tokens_billable },
    { tokens_in: 1000, tokens_out: 150, tokens_cache_read: 200, tokens_billable: 950 },
  );
  assert.ok(spawnedPid(events) > 0);
  assertBillableInvariant(events, 'codex');
});

test('dsh-ok：NDCL 事件流（step_end.usage 逐 step 快照 + final.text 即输出）', async () => {
  const { result, events } = await runSpawn('dsh', { spec: 'dsh-ok', cliEnv: { ORCH_DSH_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'DSH-FINAL');
  assert.equal(result.usage.tokensIn, 700);
  assert.equal(result.usage.tokensOut, 90);
  const last = snapshots(events).at(-1);
  assert.deepEqual(
    { tokens_in: last.tokens_in, tokens_out: last.tokens_out, tokens_cache_read: last.tokens_cache_read, tokens_billable: last.tokens_billable },
    { tokens_in: 700, tokens_out: 90, tokens_cache_read: 0, tokens_billable: 790 },
  );
  assert.ok(spawnedPid(events) > 0);
  assertBillableInvariant(events, 'dsh');
});

// ---------------------------------------------------------------------------
// ② 截断：最后一行半截——解析容错，结局由 close 给出（不抛、不挂、usage 不丢）
// ---------------------------------------------------------------------------

test('claude-truncated：result 行半截 → output 为空、assistant 段 usage 保留、正常 resolve', async () => {
  const { result, events } = await runSpawn('claude', { spec: 'claude-truncated', prependPath: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, '', '半截 result 行不可解析：output 为空（契约块缺失走既有保守路径）');
  assert.equal(result.usage.tokensIn, 1500, 'assistant 段的累计 usage 不因截断丢失');
  assert.equal(snapshots(events).length, 1);
  assertBillableInvariant(events, 'claude-truncated');
});

test('zcode-truncated：单对象断半 → 回落原始 stdout 当输出（契约块解析仍可能工作）', async () => {
  const { result, events } = await runSpawn('zcode', { spec: 'zcode-truncated', cliEnv: { ORCH_ZCODE_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, '{"response":"Z-RES', 'parseHeadlessJson 返回 null 时 output 回落原始 stdout');
  assert.equal(snapshots(events).length, 0, '残缺 usage 不入账');
  assertBillableInvariant(events, 'zcode-truncated');
});

test('codex-truncated：-o 产物缺失（早退形态）→ output 空、事件流 usage 照常入账', async () => {
  const { result, events } = await runSpawn('codex', { spec: 'codex-truncated', cliEnv: { ORCH_CODEX_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, '');
  assert.equal(result.usage.tokensIn, 1000, '完整那一行的 usage 快照保留');
  assert.equal(result.usage.tokensOut, 150);
  assertBillableInvariant(events, 'codex-truncated');
});

test('dsh-truncated：final 行半截 → output 空、step_end 的 usage 保留', async () => {
  const { result, events } = await runSpawn('dsh', { spec: 'dsh-truncated', cliEnv: { ORCH_DSH_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, '');
  assert.equal(result.usage.tokensIn, 700);
  assertBillableInvariant(events, 'dsh-truncated');
});

// ---------------------------------------------------------------------------
// ③ 噪声：非 JSON 行 + stderr 429 签名——容错解析 + stderrTail 留痕
// ---------------------------------------------------------------------------

test('claude-noise：非 JSON 行容错跳过，stderr 429 签名进 stderrTail（瞬态自动重试的口粮）', async () => {
  const { result, events } = await runSpawn('claude', { spec: 'claude-noise', prependPath: true });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'CLAUDE-CONTRACT-BLOCK', '噪声不掩盖真实载荷');
  assert.match(result.stderrTail, /429/);
  assert.equal(result.usage.tokensIn, 1800);
  assertBillableInvariant(events, 'claude-noise');
});

test('zcode-noise：日志混流下逐行回退仍能捞到带 response 的对象', async () => {
  const { result, events } = await runSpawn('zcode', { spec: 'zcode-noise', cliEnv: { ORCH_ZCODE_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'Z-RESPONSE');
  assert.match(result.stderrTail, /429/);
  assertBillableInvariant(events, 'zcode-noise');
});

test('codex-noise：非 JSON 告警行容错 + stderr 429 留痕 + usage 照常解析', async () => {
  const { result, events } = await runSpawn('codex', { spec: 'codex-noise', cliEnv: { ORCH_CODEX_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'CODEX-LAST-MESSAGE');
  assert.match(result.stderrTail, /429/);
  assert.equal(result.usage.tokensIn, 1000);
  assertBillableInvariant(events, 'codex-noise');
});

test('dsh-noise：NDCL 混流行容错 + stderr 429 留痕 + final.text 照常提取', async () => {
  const { result, events } = await runSpawn('dsh', { spec: 'dsh-noise', cliEnv: { ORCH_DSH_CLI: DRIVER } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.output, 'DSH-FINAL');
  assert.match(result.stderrTail, /429/);
  assertBillableInvariant(events, 'dsh-noise');
});

// ---------------------------------------------------------------------------
// ④ 挂起：不退出 → 熔断 killTree(pid) 后进程确实消失（不吞进程、不悬 spawn）
// ---------------------------------------------------------------------------

for (const backend of ['claude', 'zcode', 'codex', 'dsh']) {
  test(`${backend}-hang：永不退出 → killTree 后 spawn 收敛且进程确实消失`, async () => {
    // 只发起这一次 spawn：孤儿 spawn 的管道句柄会吊住测试进程事件循环（绝不留第二个）
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-hang-'));
    const promptFile = path.join(dir, 'prompt.md');
    fs.writeFileSync(promptFile, '# 目标\nFAKE PROMPT BODY\n');
    const cliEnv = backend === 'claude' ? {} : { [CLI_ENV[backend]]: DRIVER };
    const saved = { ...cliEnv, PATH: process.env.PATH };
    const events = [];
    try {
      for (const [k, v] of Object.entries(cliEnv)) process.env[k] = v;
      if (backend === 'claude') process.env.PATH = `${claudeBin}${path.delimiter}${process.env.PATH}`;
      const spawnPromise = BACKENDS[backend].spawn({
        promptFile,
        cwd: dir,
        onEvent: (e) => events.push(e),
        envPatch: { FAKE_SPEC: `${backend}-hang` },
      });
      await until(() => Number.isInteger(spawnedPid(events)) && isAlive(spawnedPid(events)), 'worker_spawned 带 pid 且进程活着');
      const pid = spawnedPid(events);
      killTree(pid);
      const outcome = await Promise.race([spawnPromise, sleep(15_000).then(() => 'TIMEOUT')]);
      assert.notEqual(outcome, 'TIMEOUT', 'killTree 后 spawn 必须收敛（close 触发 resolve）');
      assert.equal(isAlive(pid), false, '进程树确实消失（不留孤儿继续烧钱）');
      assert.equal(outcome.output ?? '', '');
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

// ---------------------------------------------------------------------------
// seam 与 readonly 参数构造（行为面：argv / env 实拍，与 spawn-support 单测的纯函数口径互证）
// ---------------------------------------------------------------------------

test('seam 拒绝：ORCH_*_CLI 指向不存在的文件 → spawn reject 且原因点名变量（zcode/codex/dsh）', async () => {
  for (const [backend, envName] of [['zcode', 'ORCH_ZCODE_CLI'], ['codex', 'ORCH_CODEX_CLI'], ['dsh', 'ORCH_DSH_CLI']]) {
    const missing = path.join(os.tmpdir(), `no-such-cli-${backend}.cjs`);
    fs.rmSync(missing, { force: true });
    await assert.rejects(
      runSpawn(backend, { spec: `${backend}-ok`, cliEnv: { [envName]: missing } }),
      new RegExp(envName),
      `${backend} 的 seam 必须校验文件存在性并给出可操作原因`,
    );
  }
});

test('readonly 参数实拍（zcode）：--mode plan + --disallowed-tools 整工具禁用（Edit/Write/Bash 在列）', async () => {
  const argvOut = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-argv-')), 'argv.json');
  try {
    const { events } = await runSpawn('zcode', { spec: 'zcode-ok', readonly: true, cliEnv: { ORCH_ZCODE_CLI: DRIVER }, envPatch: { FAKE_ARGV_OUT: argvOut } });
    assert.ok(spawnedPid(events) > 0);
    const snap = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
    const modeAt = snap.argv.indexOf('--mode');
    assert.deepEqual(snap.argv.slice(modeAt, modeAt + 2), ['--mode', 'plan'], 'reviewer 档必须 plan 只读');
    const dis = snap.argv.indexOf('--disallowed-tools');
    assert.notEqual(dis, -1);
    const list = snap.argv[dis + 1].split(',');
    for (const tool of ['Edit', 'Write', 'Bash']) assert.ok(list.includes(tool), `禁用清单须含 ${tool}（实际 ${snap.argv[dis + 1]}）`);
  } finally {
    fs.rmSync(path.dirname(argvOut), { recursive: true, force: true });
  }
});

test('readonly 参数实拍（claude）：--allowedTools 收敛只读三件套、无 acceptEdits', async () => {
  const argvOut = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-argv-')), 'argv.json');
  try {
    await runSpawn('claude', { spec: 'claude-ok', readonly: true, prependPath: true, envPatch: { FAKE_ARGV_OUT: argvOut } });
    const snap = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
    const at = snap.argv.indexOf('--allowedTools');
    assert.deepEqual(snap.argv.slice(at + 1, at + 4), ['Read', 'Glob', 'Grep']);
    assert.equal(snap.argv.includes('acceptEdits'), false);
    assert.equal(snap.argv.includes('Edit'), false);
  } finally {
    fs.rmSync(path.dirname(argvOut), { recursive: true, force: true });
  }
});

test('readonly 参数实拍（codex / dsh）：read-only 沙箱档落到 argv / DSH_PERMISSION_MODE', async () => {
  const argvOut = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'fake-argv-')), 'argv.json');
  try {
    const codex = await runSpawn('codex', { spec: 'codex-ok', readonly: true, cliEnv: { ORCH_CODEX_CLI: DRIVER }, envPatch: { FAKE_ARGV_OUT: argvOut } });
    const csnap = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
    const cs = csnap.argv.indexOf('-s');
    assert.deepEqual(csnap.argv.slice(cs, cs + 2), ['-s', 'read-only'], 'codex readonly 档 read-only 沙箱');
    assert.equal(codex.result.exitCode, 0);

    const dsh = await runSpawn('dsh', { spec: 'dsh-ok', readonly: true, cliEnv: { ORCH_DSH_CLI: DRIVER }, envPatch: { FAKE_ARGV_OUT: argvOut } });
    const dsnap = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
    assert.equal(dsnap.DSH_PERMISSION_MODE, 'read-only', 'dsh readonly 档经 DSH_PERMISSION_MODE 落 read-only');
    assert.equal(dsh.result.exitCode, 0);
  } finally {
    fs.rmSync(path.dirname(argvOut), { recursive: true, force: true });
  }
});
