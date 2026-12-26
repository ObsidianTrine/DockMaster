// spawn-support.mjs 单测：worker 子进程 env 构造与 stdin 投递（2026-12-19 审查收口的回归锚；
// 2026-12 信任边界加固改为白名单构造——不变量：worker 拿不到白名单与 envPatch 之外的任何环境变量）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Writable, PassThrough } from 'node:stream';

import { workerEnv, writePrompt, controlPlaneEnvNames, autonomousSessionEnvName, workerEnvPassthrough, WORKER_ENV_ALLOWLIST, WORKER_ENV_ALLOW_PREFIX } from '../scripts/orchestrator/backends/spawn-support.mjs';
import { claudeSpawnInvocation, buildClaudeArgs, RESEARCH_TOOLS } from '../scripts/orchestrator/backends/claude-headless.mjs';
import { codexSpawnInvocation, buildCodexArgs } from '../scripts/orchestrator/backends/codex-headless.mjs';
import { dshSpawnInvocation, buildDshArgs } from '../scripts/orchestrator/backends/dsh-headless.mjs';
import { zcodeWorkerEnv, buildZcodeArgs } from '../scripts/orchestrator/backends/zcode-headless.mjs';
import { loadWorkflowConfig } from '../scripts/workflow-config.mjs';

const CONTROL_PLANE = [
  'AGENTS_LARK_VERIFICATION_TOKEN', 'AGENTS_LARK_SIGN_SECRET', 'AGENTS_NIGHTLY_WEBHOOK', 'AGENTS_ORCH_WEBHOOK',
  'ORCH_SEA_ADMIN_TOKEN', 'ORCH_GATEWAY_ADMIN_TOKEN', 'ORCH_SCHED_LOCK_HELD',
];

/** 表内（应下传）与表外（不得下传）的样本环境：覆盖白名单注释里的每一类。 */
const SAMPLE_ALLOWED = {
  PATH: '/usr/bin', HOME: '/home/u', USER: 'u', SHELL: '/bin/zsh', TMPDIR: '/t', TERM: 'dumb',
  LANG: 'zh_CN.UTF-8', LC_ALL: 'C', TZ: 'Asia/Shanghai', CI: '1',
  http_proxy: 'http://proxy.invalid:3128', HTTPS_PROXY: 'http://proxy.invalid:3128', NO_PROXY: 'localhost', ALL_PROXY: 'socks5://p:1',
  SSL_CERT_FILE: '/ca.pem', SSL_CERT_DIR: '/ca', NODE_EXTRA_CA_CERTS: '/node-ca.pem', CURL_CA_BUNDLE: '/curl-ca.pem', REQUESTS_CA_BUNDLE: '/req-ca.pem',
  XDG_CONFIG_HOME: '/xdg', XDG_RUNTIME_DIR: '/run',
  ANTHROPIC_BASE_URL: 'https://gateway.invalid', ANTHROPIC_MODEL: 'm', OPENAI_API_KEY: 'oai', CODEX_HOME: '/codex-home', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\git\\bash.exe',
  ORCH_ZCODE_CLI: '/opt/zcode.cjs',
  // zcode CLI 的路由与 provider 配置定位（真实 CLI 冒烟实测：缺这些 zcode 起不来）
  ZCODE_BASE_URL: 'https://zcode.invalid', ZCODE_OFFICIAL_ENDPOINT: 'https://zcode.invalid/api',
  ZCODE_BUILTIN_PROVIDER_CONFIG_FILE: '/builtin.json', ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/personal.json',
  ZAI_BUSINESS_BASE_URL: 'https://zai.invalid', ZAI_OAUTH_CLIENT_ID: 'cid', ZAI_OAUTH_ORIGIN: 'https://zai.invalid/oauth',
};
const SAMPLE_DENIED = {
  SSH_AUTH_SOCK: '/tmp/agent.sock', SSH_AGENT_PID: '42', GPG_TTY: 'tty', GPG_AGENT_INFO: 'g',
  GITHUB_TOKEN: 'ghp_x', GITHUB_PAT: 'x', NPM_TOKEN: 'npm', KUBECONFIG: '/k', DOCKER_HOST: 'tcp://x', AWS_SECRET_ACCESS_KEY: 'aws',
  ORCH_AHEAD4_TOKEN: 'tier-raw-name', // tiers.<n>.tokenEnv 的原始变量名：tier 生效时只该拿到 envPatch 换过的 ANTHROPIC_AUTH_TOKEN
  NODE_OPTIONS: '--import=./evil.mjs', NPM_CONFIG_REGISTRY: 'https://r', BASH_ENV: '/b',
  ORCH_GATEWAY_BASE: 'http://gw', ORCH_GATEWAY_ADMIN_TOKEN: 'admin', ORCH_SEA_ADMIN_TOKEN: 'sea', ORCH_POLICY_ENFORCE: '9', ORCH_RETRY_WAIT_MS: '1',
  ORCH_MOCK_WORKER_STATUS: 'stuck', ORCH_MOCK_DELAY_MS: '5', // mock 后端在编排器进程内读，从不进子进程
  MYSTERY: 'x', DBUS_SESSION_BUS_ADDRESS: 'unix:x',
};

test('workerEnv：白名单构造——表内下传、表外一律不下传（SSH_AUTH_SOCK / 云凭据 / 档位 token 原名 / NODE_OPTIONS …），envPatch 后叠加', () => {
  const env = { ...SAMPLE_ALLOWED, ...SAMPLE_DENIED, ...Object.fromEntries(CONTROL_PLANE.map((k) => [k, 'secret'])) };
  const out = workerEnv({ TIER_TOKEN: 'k', ANTHROPIC_AUTH_TOKEN: 'tier' }, { env, envPrefix: 'AGENTS', passthrough: [] });
  // 不变量②：输出键集 = 表内键 ∪ envPatch 键 ∪ 自治标记——多一个都没有
  const expected = [...Object.keys(SAMPLE_ALLOWED), 'TIER_TOKEN', 'ANTHROPIC_AUTH_TOKEN', 'AGENTS_AUTONOMOUS_SESSION'].sort();
  assert.deepEqual(Object.keys(out).sort(), expected, 'worker 环境不得出现白名单与 envPatch 之外的任何变量');
  for (const k of [...Object.keys(SAMPLE_DENIED), ...CONTROL_PLANE]) assert.equal(k in out, false, `${k} 不得下传 worker`);
  assert.equal(out.ANTHROPIC_AUTH_TOKEN, 'tier', 'envPatch 叠加在后（tier token 换掉父进程的全局凭据）');
  assert.equal(out.TIER_TOKEN, 'k');
  assert.deepEqual(controlPlaneEnvNames('AGENTS').sort(), [...CONTROL_PLANE].sort());

  // 自定义前缀：审批凭据与 webhook 的名字跟着 workflow.json 的 envPrefix 走；自治标记同名派生
  assert.ok(controlPlaneEnvNames('DEMO').includes('DEMO_LARK_VERIFICATION_TOKEN'));
  assert.equal(autonomousSessionEnvName('DEMO'), 'DEMO_AUTONOMOUS_SESSION');
  assert.equal(autonomousSessionEnvName(), 'AGENTS_AUTONOMOUS_SESSION', '缺省前缀 AGENTS');
  const custom = workerEnv(undefined, { env: { ...env, DEMO_LARK_VERIFICATION_TOKEN: 't' }, envPrefix: 'DEMO', passthrough: [] });
  assert.equal('DEMO_LARK_VERIFICATION_TOKEN' in custom, false);
  assert.equal('DEMO_LARK_SIGN_SECRET' in custom, false);
  assert.equal(custom.DEMO_AUTONOMOUS_SESSION, '1');
  assert.equal('AGENTS_AUTONOMOUS_SESSION' in custom, false, '标记名随前缀走，不留下别的名字');
});

test('workerEnv：自治标记钉在 envPatch 之后（调用方覆盖不掉）；envPatch 点名要带的控制面变量仍以调用方为准', () => {
  const out = workerEnv({ AGENTS_AUTONOMOUS_SESSION: '0' }, { env: {}, envPrefix: 'AGENTS', passthrough: [] });
  assert.equal(out.AGENTS_AUTONOMOUS_SESSION, '1');
  const explicit = workerEnv({ ORCH_SCHED_LOCK_HELD: '1' }, { env: {}, envPrefix: 'AGENTS', passthrough: [] });
  assert.equal(explicit.ORCH_SCHED_LOCK_HELD, '1');
});

test('workerEnv：名字匹配大小写不敏感（Windows 的 Path / SystemRoot；curl 系的小写代理名），原键名原样保留', () => {
  const env = { Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', USERPROFILE: 'C:\\Users\\u', APPDATA: 'C:\\Users\\u\\AppData\\Roaming', ComSpec: 'C:\\Windows\\cmd.exe', USERDOMAIN: 'X', NO_PROXY: '*' };
  const out = workerEnv(undefined, { env, envPrefix: 'AGENTS', passthrough: [] });
  assert.deepEqual(Object.keys(out).sort(), ['APPDATA', 'ComSpec', 'NO_PROXY', 'Path', 'SystemRoot', 'USERPROFILE', 'AGENTS_AUTONOMOUS_SESSION'].sort());
  assert.equal(out.Path, 'C:\\Windows');
  // 白名单常量自身：LC_* / XDG_* 走前缀，精确名里不得混进凭据类
  assert.ok(!WORKER_ENV_ALLOWLIST.some((n) => /TOKEN|SECRET|PASSWORD|SSH|GPG|KUBE|DOCKER/.test(n) && !/^ANTHROPIC_|^OPENAI_/.test(n)));
  assert.deepEqual(WORKER_ENV_ALLOW_PREFIX, ['LC_', 'XDG_']);
});

test('workerEnv：宿主放行 worker.envPassthrough——精确名与 PREFIX_* 下传；控制面变量有第二道闸，放行清单也放不出', () => {
  const env = { PATH: '/usr/bin', SSH_AUTH_SOCK: '/s', FOO_A: 'a', FOO_B: 'b', FOOL: 'no', OTHER: 'x', ORCH_SCHED_LOCK_HELD: '1', ORCH_SEA_ADMIN_TOKEN: 't', ORCH_WHATEVER: 'w', AGENTS_LARK_SIGN_SECRET: 'l' };
  const out = workerEnv(undefined, { env, envPrefix: 'AGENTS', passthrough: ['SSH_AUTH_SOCK', 'FOO_*', 'ORCH_*'] });
  assert.equal(out.SSH_AUTH_SOCK, '/s');
  assert.equal(out.FOO_A, 'a');
  assert.equal(out.FOO_B, 'b');
  assert.equal('FOOL' in out, false, 'PREFIX_* 是下划线段的通配');
  assert.equal('OTHER' in out, false);
  assert.equal('ORCH_WHATEVER' in out, true, '非控制面的 ORCH_* 按宿主放行走');
  assert.equal('ORCH_SCHED_LOCK_HELD' in out, false, '控制面变量：第二道闸');
  assert.equal('ORCH_SEA_ADMIN_TOKEN' in out, false);
  assert.equal('AGENTS_LARK_SIGN_SECRET' in out, false);
  // 缺省从 workflow.json 的 worker.envPassthrough 读
  assert.deepEqual(workerEnvPassthrough({ worker: { envPassthrough: ['FOO_*'] } }), ['FOO_*']);
  assert.deepEqual(workerEnvPassthrough({}), []);
  assert.deepEqual(workerEnvPassthrough(), [], '未配置 = 空清单');
  const viaCfg = workerEnv(undefined, { env, envPrefix: 'AGENTS', passthrough: workerEnvPassthrough({ worker: { envPassthrough: ['FOO_*'] } }) });
  assert.equal(viaCfg.FOO_A, 'a');
  assert.equal('SSH_AUTH_SOCK' in viaCfg, false);
});

test('workflow-config：worker.envPassthrough 解析——缺省 []、非法条目告警丢弃、只有放行清单时节同样成立', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'envpass-'));
  fs.mkdirSync(path.join(dir, '.dockmaster'));
  const write = (worker) => fs.writeFileSync(path.join(dir, '.dockmaster', 'workflow.json'), JSON.stringify({ ...(worker === undefined ? {} : { worker }) }));
  try {
    write(undefined);
    assert.equal(loadWorkflowConfig(dir).worker, null, '无 worker 节维持 null（零行为变化）');
    write({ backend: 'mock' });
    assert.deepEqual(loadWorkflowConfig(dir).worker, { backend: 'mock', model: null, envPassthrough: [] }, '引擎键解析不变，节存在即带 envPassthrough');
    write({ envPassthrough: ['SSH_AUTH_SOCK', 'MYCI_*', 'bad-name', 'FOO*', 42, 'SSH_AUTH_SOCK'] });
    const cfg = loadWorkflowConfig(dir);
    assert.equal(cfg.worker.backend, null, '只有放行清单时 backend 为 null = 沿用缺省链');
    assert.deepEqual(cfg.worker.envPassthrough, ['SSH_AUTH_SOCK', 'MYCI_*'], '非法条目丢弃、重复去重');
    write({ envPassthrough: 'SSH_AUTH_SOCK' });
    assert.equal(loadWorkflowConfig(dir).worker, null, '非数组整体忽略：节里再无有效键即维持 null');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('各后端的 spawn 实参：环境经 workerEnv 构造——没有 envPatch 时同样不下传用户凭据与控制面变量，且都带自治标记', () => {
  const saved = Object.fromEntries(['ORCH_SCHED_LOCK_HELD', 'AGENTS_LARK_VERIFICATION_TOKEN', 'SSH_AUTH_SOCK', 'GITHUB_TOKEN'].map((k) => [k, process.env[k]]));
  process.env.ORCH_SCHED_LOCK_HELD = '1';
  process.env.AGENTS_LARK_VERIFICATION_TOKEN = 'secret';
  process.env.SSH_AUTH_SOCK = '/tmp/ssh-agent.sock';
  process.env.GITHUB_TOKEN = 'ghp_from_user_shell';
  try {
    const base = { cwd: '/repo', envPatch: { TIER_TOKEN: 'k' } };
    const envs = {
      claude: claudeSpawnInvocation('linux', [], base).options.env,
      codex: codexSpawnInvocation('linux', 'codex', [], base).options.env,
      dsh: dshSpawnInvocation('linux', 'dsh', [], base).options.env,
    };
    for (const [name, env] of Object.entries(envs)) {
      assert.equal('ORCH_SCHED_LOCK_HELD' in env, false, `${name}：调度锁豁免标记不下传`);
      assert.equal('AGENTS_LARK_VERIFICATION_TOKEN' in env, false, `${name}：审批凭据不下传`);
      assert.equal('SSH_AUTH_SOCK' in env, false, `${name}：ssh agent 不下传——worker 推不动受保护分支`);
      assert.equal('GITHUB_TOKEN' in env, false, `${name}：用户 shell 里的凭据不下传`);
      assert.equal(env.TIER_TOKEN, 'k', `${name}：tier 凭据照常透传`);
      assert.equal(env.AGENTS_AUTONOMOUS_SESSION, '1', `${name}：自治会话标记`);
      assert.ok(env.PATH ?? env.Path, `${name}：基础环境保留`); // Windows 的 process.env 键是 Path
    }
    // 此前没有 envPatch 时 options.env 不设、整份 process.env 靠继承——现在同样显式构造
    for (const env of [claudeSpawnInvocation('linux', [], { cwd: '/repo' }).options.env, codexSpawnInvocation('linux', 'codex', [], { cwd: '/repo' }).options.env, dshSpawnInvocation('linux', 'dsh', [], { cwd: '/repo' }).options.env]) {
      assert.equal('ORCH_SCHED_LOCK_HELD' in env, false);
      assert.equal('SSH_AUTH_SOCK' in env, false);
      assert.equal(env.AGENTS_AUTONOMOUS_SESSION, '1');
    }
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
});

test('联网只读会话显式带 readonly：不认 web 的后端也落只读档', () => {
  // claude：web 与 readonly 同给时仍是联网只读白名单（无 acceptEdits、无 worker 工具族）
  const claude = buildClaudeArgs({ maxTurns: 5, readonly: true, web: true });
  const tools = claude.slice(claude.indexOf('--allowedTools') + 1, claude.indexOf('--allowedTools') + 1 + RESEARCH_TOOLS.length);
  assert.deepEqual(tools, RESEARCH_TOOLS);
  assert.equal(claude.includes('acceptEdits'), false);
  // codex：只读沙箱 + 联网
  const codex = buildCodexArgs({ readonly: true, web: true, lastMessageFile: '/tmp/last.md' });
  assert.deepEqual(codex.slice(codex.indexOf('-s'), codex.indexOf('-s') + 2), ['-s', 'read-only']);
  assert.ok(codex.includes('tools.web_search=true'));
});

test('writePrompt：CLI 未读完 stdin 就退出（EPIPE）不再崩进程；只记录、由 close 给出结局', async () => {
  // 2026-12-19 审查实测：prompt 超过管道缓冲且 CLI 未读完就退出时，裸 write 的 EPIPE 是未捕获异常。
  const child = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const { noted, status, stderr } = await new Promise((resolve) => {
    let noted = null;
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c; });
    writePrompt(child, 'x'.repeat(200_000), (e) => { noted = e; });
    child.on('close', (code) => setTimeout(() => resolve({ noted, status: code, stderr }), 50));
  });
  assert.ok(noted, 'EPIPE 必须被记录，而不是外抛');
  assert.match(noted.message, /stdin/);
  assert.equal(status, 0, '结局仍由 close 给出（退出码原样）——不能被 stdin 的错误抢跑成启动失败');
});

test('writePrompt：stdin 出错不丢 CLI 的诊断——退出码与 stderr 照常交给 close（审查：抢跑 reject 会让 429 等 stderr 丢失、卡直接落 blocked）', async () => {
  const child = spawn(process.execPath, ['-e', 'console.error("rate limited 429"); process.exit(7)'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const seen = await new Promise((resolve) => {
    let stderrTail = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => { stderrTail = (stderrTail + c).slice(-4000); });
    writePrompt(child, 'x'.repeat(200_000), (err) => { stderrTail = `${stderrTail}\n${err.message}`.trim(); });
    child.on('close', (code) => setTimeout(() => resolve({ code, stderrTail }), 50));
  });
  assert.equal(seen.code, 7, '退出码由 close 给出');
  assert.match(seen.stderrTail, /rate limited 429/, 'CLI 的 stderr 诊断保留');
  assert.match(seen.stderrTail, /stdin/, 'stdin 的错误也记在同一处');
});

test('zcodeWorkerEnv：zcode worker 的环境——剔控制面变量、强制红线开关、再叠加 envPatch', () => {
  const saved = process.env.ORCH_SCHED_LOCK_HELD;
  process.env.ORCH_SCHED_LOCK_HELD = '1';
  try {
    const env = zcodeWorkerEnv({ TIER_TOKEN: 'k' }, { env: { ...process.env, AGENTS_LARK_VERIFICATION_TOKEN: 't' }, envPrefix: 'AGENTS' });
    assert.equal(env.ORCH_POLICY_ENFORCE, '1', '红线开关必须注入——zcode worker 是 yolo，hook 是它唯一的防线');
    assert.equal('ORCH_SCHED_LOCK_HELD' in env, false);
    assert.equal('AGENTS_LARK_VERIFICATION_TOKEN' in env, false);
    assert.equal(env.TIER_TOKEN, 'k');
    assert.equal(env.AGENTS_AUTONOMOUS_SESSION, '1', '自治标记：zcode 机器级 hook 据此判自治会话');
    // envPatch 不得覆盖红线开关（以本后端决定为准）
    assert.equal(zcodeWorkerEnv({ ORCH_POLICY_ENFORCE: '0' }, { env: {} }).ORCH_POLICY_ENFORCE, '1');
    assert.equal(zcodeWorkerEnv({ AGENTS_AUTONOMOUS_SESSION: '0' }, { env: {}, passthrough: [] }).AGENTS_AUTONOMOUS_SESSION, '1');
  } finally {
    if (saved === undefined) delete process.env.ORCH_SCHED_LOCK_HELD; else process.env.ORCH_SCHED_LOCK_HELD = saved;
  }
});

test('只读档参数构造（不变量 d）：四个后端 readonly: true 时写/命令类工具被禁——权限层 fail-closed，不靠 prompt 自觉', () => {
  // claude（reviewer 档）：白名单收敛为只读三件套——无 acceptEdits、无 Edit/Bash 工具族
  const claude = buildClaudeArgs({ maxTurns: 3, readonly: true });
  const at = claude.indexOf('--allowedTools');
  assert.deepEqual(claude.slice(at + 1, at + 4), ['Read', 'Glob', 'Grep']);
  assert.equal(claude.includes('acceptEdits'), false);
  assert.equal(claude.includes('Edit'), false);
  assert.equal(claude.includes('Bash'), false);
  assert.equal(claude.includes('--disallowedTools'), false, '只读档靠白名单收敛，不靠禁用清单');
  // zcode（reviewer 档）：--mode plan（只读），不是 yolo
  const zc = buildZcodeArgs({ prompt: 'p', mode: 'plan' });
  const zm = zc.indexOf('--mode');
  assert.deepEqual(zc.slice(zm, zm + 2), ['--mode', 'plan']);
  assert.equal(zc.includes('yolo'), false);
  const zSrc = fs.readFileSync(new URL('../scripts/orchestrator/backends/zcode-headless.mjs', import.meta.url), 'utf8');
  assert.match(zSrc, /readonly \? 'plan' : 'yolo'/, 'zcode readonly 必须落 plan 只读档（整工具禁用双保险见 REVIEWER_DISALLOWED）');
  assert.match(zSrc, /REVIEWER_DISALLOWED = \[.*'Edit'.*'Write'.*'Bash'/s, 'zcode 只读会话的整工具禁用清单必须含写与命令类工具');
  // codex（reviewer 档）：read-only 沙箱，不放开 workspace-write；没要 web 就不放开联网
  const cx = buildCodexArgs({ readonly: true, lastMessageFile: '/tmp/last.md' });
  const cs = cx.indexOf('-s');
  assert.deepEqual(cx.slice(cs, cs + 2), ['-s', 'read-only']);
  assert.equal(cx.includes('workspace-write'), false);
  assert.equal(cx.includes('tools.web_search=true'), false);
  // dsh（reviewer 档）：--patch 排在 --json 之前（launcher 只认自己的旗标，顺序红线）；权限档映射 read-only
  const dsh = buildDshArgs({ patchFile: '/tmp/p.yml' });
  assert.deepEqual(dsh.slice(0, 2), ['--profile', 'headless']);
  assert.ok(dsh.indexOf('--patch') < dsh.indexOf('--json'), '--patch 必须排在 --json 之前（否则 app 报 unknown option）');
  assert.deepEqual(dsh.slice(-1), ['-']);
  const dSrc = fs.readFileSync(new URL('../scripts/orchestrator/backends/dsh-headless.mjs', import.meta.url), 'utf8');
  assert.match(dSrc, /readonly \? 'read-only' : 'workspace-write'/, 'dsh readonly 必须落 read-only 权限档');
});

test('writePrompt：正常管道不报错；没有 stdin 的子进程不抛', async () => {
  const stdin = new PassThrough();
  let called = null;
  writePrompt({ stdin }, 'hello', (e) => { called = e; });
  stdin.resume();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(called, null);
  assert.equal(stdin.writableEnded, true, '写入端已半关');
  // 流自身报错（非 EPIPE 的任意错误）同样只走 reject
  const broken = new Writable({ write(_c, _enc, cb) { cb(Object.assign(new Error('boom'), { code: 'EIO' })); } });
  const err = await new Promise((resolve) => writePrompt({ stdin: broken }, 'x', resolve));
  assert.match(err.message, /EIO/);
  writePrompt({ stdin: null }, 'x', () => { assert.fail('没有 stdin 不该报错'); });
});
