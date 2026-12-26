// fake-cli-driver.cjs — 真实后端契约测试的假 CLI（E3）。按 FAKE_SPEC 环境变量切行为：
//   <backend>-ok         正常输出（各后端的原生形态，见各分支）
//   <backend>-truncated  最后一行半截（无换行 + 非法 JSON）→ 解析容错，结局仍由 close 给出
//   <backend>-noise      非 JSON 行/日志混流 + stderr 429 签名 → 解析容错 + stderrTail 留痕
//   <backend>-hang       永不退出（interval 保活、stdin EOF 不理）→ 熔断 killTree 的靶子
// backend ∈ claude | zcode | codex | dsh。行为口径与各后端源码/头注对齐：
//   claude  stream-json 行事件（assistant.usage 累计 + result 回填）；prompt 走 stdin。
//   zcode   --json 单对象 { response, usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } }；prompt 走 argv。
//   codex   exec --json NDJSON 事件流（info.total_token_usage / usage）；prompt 走 stdin，最终消息写 -o <file>。
//   dsh     --json NDCL 事件流（phase=step_end.usage / final.text / error.message）；prompt 走 stdin。
// FAKE_ARGV_OUT 设置时把 argv 与关键环境变量快照写盘（readonly 参数构造的行为面断言用）。
'use strict';
const fs = require('node:fs');

const spec = process.env.FAKE_SPEC ?? 'claude-ok';
const [backend, mode] = spec.split('-');

if (process.env.FAKE_ARGV_OUT) {
  fs.writeFileSync(
    process.env.FAKE_ARGV_OUT,
    JSON.stringify({ argv: process.argv.slice(2), DSH_PERMISSION_MODE: process.env.DSH_PERMISSION_MODE ?? null, FAKE_SPEC: spec }, null, 2),
  );
}

let stdinText = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdinText += c; });
process.stdin.resume(); // stdin 型 CLI 必须消费 prompt（不读完就退出会触发 EPIPE 路径，那是另一条契约）

const write = (s) => process.stdout.write(s);
const line = (o) => write(`${JSON.stringify(o)}\n`);

const payloads = {
  claude: () => {
    line({ type: 'assistant', message: { id: 'msg_12345678', usage: { input_tokens: 1000, cache_read_input_tokens: 400, cache_creation_input_tokens: 100, output_tokens: 200 }, content: [{ type: 'text', text: 'thinking' }, { type: 'tool_use', name: 'Read' }] } });
    line({ type: 'result', result: 'CLAUDE-CONTRACT-BLOCK', usage: { input_tokens: 1200, cache_read_input_tokens: 500, cache_creation_input_tokens: 100, output_tokens: 260 } });
  },
  zcode: () => {
    line({ response: 'Z-RESPONSE', usage: { inputTokens: 500, outputTokens: 120, cacheReadTokens: 300, cacheWriteTokens: 50 } });
  },
  codex: () => {
    line({ id: 'ev1', info: { total_token_usage: { input_tokens: 800, cached_input_tokens: 200, output_tokens: 150 } } });
    const at = process.argv.indexOf('-o');
    if (at > 0) fs.writeFileSync(process.argv[at + 1], 'CODEX-LAST-MESSAGE');
  },
  dsh: () => {
    line({ type: 'session' });
    line({ phase: 'step_end', usage: { inputTokens: 700, outputTokens: 90 } });
    line({ type: 'final', text: 'DSH-FINAL' });
  },
};

function emitBody() {
  if (mode === 'ok') {
    payloads[backend]();
    return 0;
  }
  if (mode === 'truncated') {
    // 前一行完整，最后一行半截（无换行、JSON 断在半途）——进程正常退出
    if (backend === 'zcode') write('{"response":"Z-RES');
    else if (backend === 'codex') {
      line({ id: 'ev1', info: { total_token_usage: { input_tokens: 800, cached_input_tokens: 200, output_tokens: 150 } } });
      write('{"id":"ev2","info":{"total_token_usage":{"input_tok');
    } else if (backend === 'dsh') {
      line({ phase: 'step_end', usage: { inputTokens: 700, outputTokens: 90 } });
      write('{"type":"final","te');
    } else {
      line({ type: 'assistant', message: { id: 'msg_12345678', usage: { input_tokens: 1000, cache_read_input_tokens: 400, cache_creation_input_tokens: 100, output_tokens: 200 }, content: [] } });
      write('{"type":"result","res');
    }
    return 0;
  }
  if (mode === 'noise') {
    write('WARN: unrecognized flag ignored\n[notice] upstream maintenance\n');
    process.stderr.write('request failed: 429 too many requests (ECONNRESET)\n');
    payloads[backend]();
    return 0;
  }
  return 0;
}

if (mode === 'hang') {
  // 永不退出：interval 保活；stdin EOF、SIGINT 都不理——只能被 killTree 收拾
  setInterval(() => {}, 60_000);
  process.on('SIGINT', () => {});
} else if (backend === 'zcode') {
  // zcode 的 stdio 是 ['ignore', …]：stdin 不流动，prompt 走 argv——启动即输出即退出
  try { emitBody(); } catch { /* 尽力而为 */ }
} else {
  // stdin 型（claude/codex/dsh）：消费完 prompt 再输出退出（不读完就退会走 EPIPE，那是另一条契约）
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    try { emitBody(); } catch { /* 尽力而为 */ }
    process.exit(0);
  };
  process.stdin.on('end', finish);
  setTimeout(finish, 3000).unref(); // 兜底：stdin 迟迟不关也按时交卷
}
