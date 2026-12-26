// redact.mjs 单测：已知密钥值的字面替换 + 常见密钥形态掩码 + 审计落盘前的接入（2026-12 信任边界加固）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { redact, redactDeep, secretEnvEntries } from '../scripts/lib/redact.mjs';
import { audit, readAudit, setAuditFile } from '../scripts/policy.mjs';
import { buildInteractiveCard, webhookPayload } from '../scripts/orchestrator/notify.mjs';
import { writeDecisionTrace } from '../scripts/orchestrator/trace.mjs';

const ENV = {
  GITHUB_TOKEN: 'ghp_literalFromEnv0123456789abcdef',
  DB_PASSWORD: 'hunter2hunter2',
  MY_SERVICE_KEY: 'k'.repeat(40),
  SHORT_TOKEN: 'abc', // 长度不足：不进已知密钥表
  PLAIN_VAR: 'just-a-value-0123456789', // 名字不含密钥词：不进表
};

test('已知密钥值：名字含 TOKEN/SECRET/KEY/PASSWORD/CREDENTIAL/AUTH 且值长 ≥ 8 才替换，占位符带原名', () => {
  const entries = secretEnvEntries(ENV);
  assert.deepEqual(entries.map((e) => e.name), ['MY_SERVICE_KEY', 'GITHUB_TOKEN', 'DB_PASSWORD'], '长值优先');
  assert.equal(redact('token is ghp_literalFromEnv0123456789abcdef ok', { env: ENV }), 'token is <redacted:GITHUB_TOKEN> ok');
  assert.equal(redact('pw=hunter2hunter2 key=kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk', { env: ENV }), 'pw=<redacted:DB_PASSWORD> key=<redacted:MY_SERVICE_KEY>');
  // 不进表的两类：短值、名字不含密钥词
  assert.equal(redact('abc just-a-value-0123456789', { env: ENV }), 'abc just-a-value-0123456789');
  // 名字大小写不敏感；非字符串值忽略
  assert.equal(redact('x ZZZZzzzz1234', { env: { db_secret: 'ZZZZzzzz1234', N: 42 } }), 'x <redacted:db_secret>');
  // 同一个值被多个名字引用：取首个名字，只替换一次
  assert.equal(redact('v duplicate-value-1', { env: { A_TOKEN: 'duplicate-value-1', B_SECRET: 'duplicate-value-1' } }), 'v <redacted:A_TOKEN>');
});

test('常见密钥形态：sk- / GitHub / Slack / AWS / Bearer / JWT / PEM / URL userinfo', () => {
  const r = (s) => redact(s, { env: {} });
  assert.equal(r('OPENAI_API_KEY=sk-proj-abcdefghijklmnopqrstuvwxyz0123456789'), 'OPENAI_API_KEY=<redacted:api-key>');
  assert.equal(r('key sk-abcdefghijklmnopqrstuvwxyz0123456789 end'), 'key <redacted:api-key> end');
  assert.equal(r('ghp_abcdefghijklmnopqrstuvwxyz0123456789 / github_pat_abcdefghijklmnopqrstuvwxyzABCDEFGH123456 / gho_abcdefghijklmnopqrstuvwxyz0123456789'),
    '<redacted:github-token> / <redacted:github-token> / <redacted:github-token>');
  assert.equal(r('xoxb-123456789012-abcdefghijkl'), '<redacted:slack-token>');
  assert.equal(r('aws AKIAIOSFODNN7EXAMPLE asia'), 'aws <redacted:aws-key> asia');
  assert.equal(r('curl -H "Authorization: Bearer abcdefghijklmnop.qrs" https://x.invalid'), 'curl -H "Authorization: Bearer <redacted:credential>" https://x.invalid');
  assert.equal(r('Authorization: Basic YWxpOnBhc3N3b3JkMTIz'), 'Authorization: Basic <redacted:credential>');
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  assert.equal(r(`id_token=${jwt} done`), 'id_token=<redacted:jwt> done');
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAx\n-----END RSA PRIVATE KEY-----';
  assert.equal(r(`key:\n${pem}\nafter`), 'key:\n<redacted:pem>\nafter');
  // 截断的 PEM（审计只留前 200 字时常见）：BEGIN 之后到文本尾一并掩掉
  assert.equal(r('-----BEGIN PRIVATE KEY-----\nMIIEowIBAAKCAQEAx'), '<redacted:pem>');
  assert.equal(r('git push https://alice:s3cretpass@github.com/acme/app.git'), 'git push https://<redacted:url-creds>@github.com/acme/app.git');
  assert.equal(r('https://user@host/x'), 'https://user@host/x', '只有用户名没有口令的 URL 不动');
});

test('键值对与命令行 flag：token= / "password": / X-Auth-Token: / --password …', () => {
  const r = (s) => redact(s, { env: {} });
  assert.equal(r('FOO_TOKEN=abcdefghijklmnop export'), 'FOO_TOKEN=<redacted:credential> export');
  assert.equal(r('"password": "hunter2hunter2", "user": "alice"'), '"password": "<redacted:credential>", "user": "alice"');
  assert.equal(r('-H "X-Auth-Token: abcdefghijkl"'), '-H "X-Auth-Token: <redacted:credential>"');
  assert.equal(r('curl -u alice https://x.invalid --password hunter2hunter2'), 'curl -u alice https://x.invalid --password <redacted:credential>');
  assert.equal(r('mysql -pdbpassword123 -e "select 1"'), 'mysql -pdbpassword123 -e "select 1"', '紧贴 flag 的取值不在形态表内（保守：不猜每个 CLI 的 flag 语法）');
  assert.equal(r('tokenizer=whitespace_based'), 'tokenizer=whitespace_based', '键名必须到标识符边界');
  assert.equal(r('token=ok'), 'token=ok', '值不足 4 字符不掩');
});

test('幂等：已脱敏文本再过一遍不变；非字符串入参原样返回；不传 env 读 process.env', () => {
  const once = redact('Authorization: Bearer abcdefghijklmnop FOO_TOKEN=abcdefghijklmnop', { env: {} });
  assert.equal(redact(once, { env: {} }), once);
  assert.equal(once, 'Authorization: Bearer <redacted:credential> FOO_TOKEN=<redacted:credential>');
  assert.equal(redact(undefined), undefined);
  assert.equal(redact(null), null);
  assert.equal(redact(42), 42);
  assert.equal(redact(''), '');
  const saved = process.env.DOCKMASTER_REDACT_TEST_TOKEN;
  process.env.DOCKMASTER_REDACT_TEST_TOKEN = 'from-process-env-0123456789';
  try {
    assert.equal(redact('x from-process-env-0123456789'), 'x <redacted:DOCKMASTER_REDACT_TEST_TOKEN>');
  } finally {
    if (saved === undefined) delete process.env.DOCKMASTER_REDACT_TEST_TOKEN; else process.env.DOCKMASTER_REDACT_TEST_TOKEN = saved;
  }
});

test('audit() 落盘前脱敏：命令里的密钥值与 Bearer 凭据不进审计账', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redact-audit-'));
  const file = path.join(dir, 'audit', 'policy.jsonl');
  // audit() 按 hook 进程的真实 env 脱敏：临时挂一个密钥变量模拟 hook 进程环境
  const saved = process.env.DOCKMASTER_TEST_AUDIT_TOKEN;
  process.env.DOCKMASTER_TEST_AUDIT_TOKEN = 'literalFromEnv0123456789abcdef';
  setAuditFile(file);
  try {
    audit({
      hook: 'policy-worker',
      tool: 'Bash',
      decision: 'allowed',
      reason: 'token is literalFromEnv0123456789abcdef',
      target: 'curl -H "Authorization: Bearer abcdefghijklmnop.qrs" https://x.invalid',
    });
    const raw = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(raw, /literalFromEnv0123456789abcdef|abcdefghijklmnop\.qrs/);
    const [entry] = readAudit(file);
    assert.equal(entry.reason, 'token is <redacted:DOCKMASTER_TEST_AUDIT_TOKEN>');
    assert.equal(entry.target, 'curl -H "Authorization: Bearer <redacted:credential>" https://x.invalid');
  } finally {
    if (saved === undefined) delete process.env.DOCKMASTER_TEST_AUDIT_TOKEN; else process.env.DOCKMASTER_TEST_AUDIT_TOKEN = saved;
    setAuditFile(null);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('redactDeep：整条记录递归脱敏——嵌套对象 / 数组元素的字符串过 redact，非字符串原样，入参不被修改', () => {
  const input = { a: 'token is ghp_literalFromEnv0123456789abcdef', b: { c: ['x', 'password=hunter2hunter2'], d: 7, e: null }, f: true };
  const out = redactDeep(input, { env: ENV });
  assert.equal(out.a, 'token is <redacted:GITHUB_TOKEN>');
  assert.equal(out.b.c[0], 'x');
  assert.doesNotMatch(out.b.c[1], /hunter2hunter2/);
  assert.deepEqual([out.b.d, out.b.e, out.f], [7, null, true]);
  assert.equal(input.a, 'token is ghp_literalFromEnv0123456789abcdef', '入参不被修改');
  assert.equal(redactDeep('plain', { env: ENV }), 'plain');
});

test('外发与留底落点脱敏：webhookPayload / buildInteractiveCard / writeDecisionTrace 不落凭据', () => {
  const saved = process.env.DOCKMASTER_TEST_NOTIFY_TOKEN;
  process.env.DOCKMASTER_TEST_NOTIFY_TOKEN = 'ghp_notifySecret0123456789abcdef';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-redact-sinks-'));
  try {
    const leak = `失败：curl -H "Authorization: Bearer abcdefghijklmnop.qrs" ${process.env.DOCKMASTER_TEST_NOTIFY_TOKEN}`;
    const bare = /notifySecret0123456789abcdef|abcdefghijklmnop\.qrs/;
    const payload = JSON.parse(webhookPayload('https://hooks.example.invalid/x', '卡 t1', leak, 'ts'));
    assert.doesNotMatch(JSON.stringify(payload), bare);
    for (const host of ['https://open.feishu.cn/open-apis/bot/v2/hook/x', 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send/x', 'https://hooks.slack.com/services/x']) {
      assert.doesNotMatch(webhookPayload(host, '卡 t1', leak, 'ts'), bare, host);
    }
    assert.doesNotMatch(buildInteractiveCard({ title: '通报', taskId: 't1', reason: leak }), bare);
    const file = writeDecisionTrace({ root: dir, taskId: 't1', kind: 'reviewer', input: `prompt ${process.env.DOCKMASTER_TEST_NOTIFY_TOKEN}`, output: 'ok', parsed: { note: 'password=hunter2hunter2' } });
    assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /notifySecret0123456789abcdef|hunter2hunter2/);
  } finally {
    if (saved === undefined) delete process.env.DOCKMASTER_TEST_NOTIFY_TOKEN; else process.env.DOCKMASTER_TEST_NOTIFY_TOKEN = saved;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
