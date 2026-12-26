// redact.mjs — 落盘前的文本脱敏（零依赖）：把已知密钥值与常见密钥形态掩成占位符。
// 2026-12 信任边界加固：全引擎此前没有任何脱敏函数，审计账记的是命令前 200 字原文——
// `curl -H "Authorization: Bearer …"`、`git push https://user:token@host/x`、`export FOO_TOKEN=…`
// 这类命令一旦进了审计账，凭据就随 state/ 落盘（含轮转文件）。本模块只做「字面替换 + 形态掩码」，
// 不求值、不解析命令——宁可多掩，不漏已知密钥。
//
// 两层，先字面后形态：
//   ① 已知密钥值：env 里名字命中 TOKEN | SECRET | KEY | PASSWORD | PASSWD | CREDENTIAL | AUTH
//      且值长 ≥ 8 的变量，其值在文本里逐次出现即替换为 `<redacted:NAME>`（长值优先，防短值
//      先替换破坏长值的字面）；同一个值被多个名字引用时取首个名字。
//   ② 常见密钥形态：sk- 密钥、GitHub / Slack / AWS 令牌、Bearer / Basic 凭据、JWT 三段、
//      PEM 私钥块、URL userinfo、`token=…` / `--password …` 这类键值对与命令行 flag。
// 占位符自身是幂等的：对已脱敏文本再跑一遍不改变已有占位符（审计链路可能多次经过）。

const SECRET_NAME_RE = /TOKEN|SECRET|KEY|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;
const MIN_SECRET_LEN = 8;

/**
 * 已知密钥条目：[{ name, value }]，按值长降序。env 缺省取 process.env。
 * 名字匹配大小写不敏感；值必须是字符串且长度 ≥ 8（短值太容易与普通文本撞车，宁漏不乱掩）。
 */
export function secretEnvEntries(env = process.env) {
  const seen = new Set();
  const out = [];
  for (const name of Object.keys(env ?? {})) {
    const value = env[name];
    if (typeof value !== 'string' || value.length < MIN_SECRET_LEN || !SECRET_NAME_RE.test(name)) continue;
    if (seen.has(value)) continue;
    seen.add(value);
    out.push({ name, value });
  }
  return out.sort((a, b) => b.value.length - a.value.length);
}

const PLACEHOLDER_PREFIX = '<redacted:';
const isPlaceholder = (s) => String(s ?? '').startsWith(PLACEHOLDER_PREFIX);

/** 形态掩码表：[正则, 替换]——整段换成占位符的形态。 */
const PATTERNS = [
  // PEM 私钥块（含未闭合的截断形态：BEGIN 之后到文本尾）
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, '<redacted:pem>'],
  // JWT 三段
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<redacted:jwt>'],
  // sk- 密钥（OpenAI / Anthropic / OpenRouter 等）
  [/\bsk-(?:ant-|proj-|or-|svcacct-)?[A-Za-z0-9_-]{16,}\b/g, '<redacted:api-key>'],
  // GitHub 令牌
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, '<redacted:github-token>'],
  // Slack 令牌
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, '<redacted:slack-token>'],
  // AWS access key id
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<redacted:aws-key>'],
];

/** 形态掩码表：[正则, 替换回调]——要保留上下文（scheme / 键名 / 引号）的形态；值已是占位符则原样保留。 */
const CALLBACK_PATTERNS = [
  // Authorization: Bearer <token> / Basic <b64> / Token <token>（保留 scheme 便于排障）
  [/\b(Bearer|Basic|Token)\s+([A-Za-z0-9._~+/-]{8,}={0,2})/gi, (m, scheme, cred) => (isPlaceholder(cred) ? m : `${scheme} <redacted:credential>`)],
  // URL userinfo：scheme://user:password@host → scheme://<redacted:url-creds>@host
  [/\b([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, (_m, scheme) => `${scheme}<redacted:url-creds>@`],
  // 键值对：token=… / "password": "…" / X-Auth-Token: …（值 ≥ 4 字符，遇空白 / 引号 / & / , / ] 止）。
  // 键名是标识符的尾段（MY_TOKEN=… 也算），且必须到标识符边界为止（tokenizer=… 不算）；
  // 键名与 = / : 之间允许一个闭合引号（JSON 形态 "password": "…"）
  [/(?<![A-Za-z0-9])((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token)(?![A-Za-z0-9])["']?\s*[=:]\s*)(["']?)([^\s"'&,\]]{4,})\2/gi,
    (m, lead, q, value) => (isPlaceholder(value) ? m : `${lead}${q}<redacted:credential>${q}`)],
  // 命令行 flag 的空格取值：--password abc / -token "abc"（值 ≥ 3 字符）
  [/(--?(?:password|passwd|pwd|token|secret|api[-_]?key|access[-_]?key)\s+)(["']?)([^\s"']{3,})\2/gi,
    (m, lead, q, value) => (isPlaceholder(value) ? m : `${lead}${q}<redacted:credential>${q}`)],
];

/**
 * 文本脱敏。非字符串入参原样返回（调用方不必各自判空）。
 * @param {string} text
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 */
export function redact(text, { env = process.env } = {}) {
  if (typeof text !== 'string' || text === '') return text;
  let out = text;
  for (const { name, value } of secretEnvEntries(env)) {
    if (out.includes(value)) out = out.split(value).join(`${PLACEHOLDER_PREFIX}${name}>`);
  }
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  for (const [re, rep] of CALLBACK_PATTERNS) out = out.replace(re, rep);
  return out;
}

const REDACT_DEEP_MAX_DEPTH = 16;

/**
 * 整条记录落盘 / 外发前的递归脱敏：字符串值（任意深度、含数组元素）逐个过 redact()，其余类型原样
 * 返回，不修改入参。决策留底这类「一个对象一次写出」的落点用它，不必逐字段点名。
 * @param {unknown} value
 * @param {{ env?: Record<string, string | undefined> }} [opts]
 */
export function redactDeep(value, opts = {}, depth = 0) {
  if (typeof value === 'string') return redact(value, opts);
  if (!value || typeof value !== 'object') return value;
  if (depth >= REDACT_DEEP_MAX_DEPTH) return '[redactDeep: 超出深度]';
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, opts, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v, opts, depth + 1)]));
}
