#!/usr/bin/env node
// policy-worker.mjs — orchestrator worker/reviewer 会话专用的 PreToolUse hook（Bash matcher）。
// 经 `claude --settings <file>` 只注入自治会话（docs 5.5/5.11），**不注册进
// 项目级 .claude/settings.json**——那里对人工会话同样生效，会误伤日常操作。
//
// 策略守护完整版（Phase 2）：裁决规则集中在 .dockmaster/scripts/policy.mjs
// （evaluateCommand，单一事实来源），本文件只剩壳；拦截与放行均写审计日志。
//
// 间接旁路收敛（P0，2026-11）：命令白名单与 evaluateCommand 都只看命令文本，
// worker 可把 git push 夹进 package.json scripts 再跑白名单 `npm test`（脚本载荷
// 不可见），也可篡改 worktree 内 hook/policy 副本使本 hook 失效。因此放行脚本执行
// 类命令（npm 家族 / testCmd·buildCmd）前加两层环境校验（见 policy.mjs 同名注释）：
//   - hookIntegrityVerdict：本 hook 以 worktree 相对路径运行（回退形态）时，对自身
//     与 policy.mjs 相对 git HEAD 做完整性校验（正常路径 hook 已锚定主仓，此处跳过);
//   - scriptsTamperVerdict：会话仓库 package.json / .npmrc 相对 git HEAD 有未提交改动即拒。
// 会话不在 git 仓库（无基线）时整体跳过；git 校验异常按 fail-closed 拒绝。
//
// 解释器旁路收敛（P0，2026-12-07 架构审查项）：worker 白名单放行裸 node/npx，而
// push/tag 判定只看首词是否为 git —— `Write(x.mjs)` + `node x.mjs` 或
// `node -e "…execSync('git push')"` 可完整绕过发布红线。三层收敛：
//   ① 内联代码 flag 在 evaluateCommand 内一律 deny（纯文本，不需要 cwd）；
//   ② interpreterScriptVerdict：被执行的脚本必须已提交进 git HEAD 且未被再改动；
//   ③ npx/dlx 目标包必须是 package.json 已声明依赖。
// triggersScriptExecGuard 的触发面同步扩到解释器族，hook 完整性校验对解释器命令同样生效。
//
// Hook contract（与 guard-base.mjs 一致）：exit 0 = allow；exit 2 = block，stderr 回传模型。
// 裁决引擎自身抛异常时 exit 2（fail-closed）：命令里夹 NUL 字节这类畸形输入最容易触发，
// 而它们恰恰是最该被拦下的输入；以崩溃码退出对 hook runner 同样是放行（2026-12-19 红队复查）。
//
// 信任边界加固（2026-12）：
//   - 畸形事件 fail-closed：stdin 非合法 JSON / 非对象 / shell 工具事件缺 tool_input.command →
//     exit 2 + 审计（此前 exit 0 且不审计——无法评估的输入等于放行）；
//   - 自治会话（policy.mjs sessionIsAutonomous：env 标记或 cwd 落在 worktrees 目录下）带会话上下文
//     裁决：逃生口一律拒、写目标不得逃出会话检出、不得再起 agent CLI、脚本基线建立不了即拒。

import { fileURLToPath } from 'node:url';
import {
  evaluateCommand,
  audit,
  triggersScriptExecGuard,
  scriptsTamperVerdict,
  hookIntegrityVerdict,
  interpreterScriptVerdict,
  sessionIsAutonomous,
  SHELL_TOOL_RE,
} from '../scripts/policy.mjs';

let raw = '';
for await (const chunk of process.stdin) raw += chunk;

// 畸形事件：exit 2 + 审计（与 policy-zcode / policy-dispatch / guard-base 同口径）。事件原文不进审计
// （畸形输入可能夹带凭据），只记原因与字节数。
function malformed(why) {
  audit({ hook: 'policy-worker', tool: 'Bash', decision: 'blocked', reason: `事件无法解析（fail-closed）：${why}`, target: `<unparseable hook event, ${raw.length} bytes>` });
  console.error(`[policy-worker] 无法评估本次工具调用，已拦截（fail-closed）：${why}\nhook 事件应是含 tool_input.command 的 JSON 对象；若反复出现请检查宿主发出的 hook 事件格式。`);
  process.exit(2);
}

let input;
try {
  input = JSON.parse(raw);
} catch {
  malformed('stdin 不是合法 JSON');
}
if (input === null || typeof input !== 'object' || Array.isArray(input)) malformed('事件不是 JSON 对象');

const rawCommand = input.tool_input?.command;
// 事件名明确是 shell 工具却没有命令文本 = 无法评估；非 shell 工具 / 未带工具名的事件不归 shell 红线管
if (rawCommand === undefined && input.tool_name !== undefined && !SHELL_TOOL_RE.test(String(input.tool_name))) process.exit(0);
if (typeof rawCommand !== 'string' || !rawCommand.trim()) malformed('shell 工具事件缺 tool_input.command');
const cmd = rawCommand;
// 会话 cwd：claude CLI 注入（hook 进程 cwd 与它一致，取 input 更可靠，测试可直接伪造）
const sessionCwd = String(input.cwd ?? process.cwd()) || process.cwd();
// 自治会话：workerEnv 注入的标记沿子进程树继承到 hook 进程；cwd 落在 worktrees 目录下是第二信号
const session = { autonomous: sessionIsAutonomous({ cwd: sessionCwd, env: process.env }), sessionCwd };

function block(verdict) {
  audit({ hook: 'policy-worker', tool: 'Bash', decision: 'blocked', reason: verdict.reason, target: cmd.slice(0, 200) });
  console.error(`[policy-worker] 已拦截：${verdict.reason}\n${verdict.advice ?? ''}`.trimEnd());
  process.exit(2);
}

let verdict;
try {
  // ① 文本层：命令红线的全部规则（发布动作 / git 白名单 / 解释器内联与标准输入 / 引擎控制面 / 包装头 …）
  verdict = evaluateCommand(cmd, session);
  // ② 环境层：worker 权限白名单放行裸 node/npx，文本层看不见被执行的脚本——
  //    要求脚本已提交进 HEAD 且未被再改动，npx 目标包必须是 package.json 已声明依赖。
  //    只对解释器命令生效，git add/commit 等不受影响。
  if (!verdict || verdict.allowed !== false) verdict = interpreterScriptVerdict(cmd, sessionCwd, undefined, session);
  // ③ 环境校验只对「会执行 package.json scripts / 配置的 test·build 命令」的命令触发：
  //    其他命令（git add/commit 等）不读 scripts，不构成夹带面；且 hook 自身文件有未提交
  //    改动时必须仍能 git add/commit（合法守护器任务的提交流程不能被自己的完整性校验卡死）。
  if (!verdict && triggersScriptExecGuard(cmd)) {
    verdict = hookIntegrityVerdict(fileURLToPath(import.meta.url), sessionCwd) ?? scriptsTamperVerdict(sessionCwd, session);
  }
} catch (e) {
  audit({ hook: 'policy-worker', tool: 'Bash', decision: 'blocked', reason: `裁决异常（fail-closed）：${e?.message ?? e}`, target: cmd.slice(0, 200) });
  console.error(`[policy-worker] 裁决异常，本次命令已拦截（fail-closed）：${e?.message ?? e}\n若是误伤：检查 git 是否可用、.dockmaster/scripts/policy.mjs 与 .dockmaster/workflow.json 是否完好。`);
  process.exit(2);
}

if (verdict) {
  block(verdict);
}

audit({ hook: 'policy-worker', tool: 'Bash', decision: 'allowed', ...(session.autonomous ? { reason: '自治会话' } : {}), target: cmd.slice(0, 200) });
process.exit(0);
