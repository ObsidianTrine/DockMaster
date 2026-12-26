// policy.mjs — orchestrator 集中策略引擎（Phase 2「策略守护完整版」核心，docs 2.5 interceptor 模式）。
// 单一事实来源：guard-base.mjs / policy-worker.mjs 都是它的薄壳 hook；
// 项目专属红线数据（受保护端口/核心路径/发布流水线）全部来自 .dockmaster/workflow.json
// （见 workflow-config.mjs）——缺省即关闭，代码不再携带任何项目专属数据，可移植到任意项目。
// 发布动作红线（push/tag/publish 人工授权制）与唯一的 escape hatch
// （`<envPrefix>_ALLOW_RELEASE=1` 命令前缀）硬编码在此，默认不可配置关闭（docs 第 8 章）。
// 零第三方依赖（.dockmaster/ 工具链红线）；audit 为 append-only JSONL，尽力而为不阻断。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import { toIsoLocal } from './orchestrator/events.mjs';
import { pathUnderRoots, resolveLayout } from './orchestrator/layout.mjs';
import { auditFile } from './orchestrator/paths.mjs';
import { loadWorkflowConfig, releaseHatches } from './workflow-config.mjs';
import { autonomousSessionEnvName } from './orchestrator/backends/spawn-support.mjs';
import { redact } from './lib/redact.mjs';

// ---------------------------------------------------------------------------
// 规则数据（配置驱动；hook 场景脚本锚定，orchestrator 场景经参数注入 repoRoot 配置）
// ---------------------------------------------------------------------------

/** 受保护端口（workflow.json protectedPorts，缺省空 = 不做端口红线）。cfg 可显式注入
 *  （evaluateCommand 单次评估读一次配置后透传），缺省读脚本锚定配置。 */
export function protectedPorts(cfg) {
  return (cfg ?? loadWorkflowConfig()).protectedPorts;
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 监听类命令的项目自备可执行名（workflow.json listenCommandNames，缺省空）。
 * node/tsx/npx/npm run 是语言生态通用形态永远参与拦截；项目自装 CLI 经配置注入
 * ——代码不携带任何项目专属命令名。
 */
export function listenCommandNames(cfg) {
  return (cfg ?? loadWorkflowConfig()).listenCommandNames;
}

/**
 * 基准分支集合（guard 的保护对象）。
 * workflow.json `baseBranches` 显式清单存在 = 保护集合为它 ∪ 合并目标（多基准分支仓库，
 * 如 develop+master）；缺省 = main + 合并目标（baseBranch，缺省 develop）。
 */
export function BASE_BRANCHES(cfg) {
  const c = cfg ?? loadWorkflowConfig();
  const target = c.baseBranch || 'develop';
  return [...new Set([...(c.baseBranches.length ? c.baseBranches : ['main']), target])];
}

/** 核心路径：改动即 L2（人工批准），自动合并永不放行。 */
export function corePaths(cfg) {
  return (cfg ?? loadWorkflowConfig()).corePaths;
}

/** 发布流水线：触及即 L3（永远人工）。 */
export function releasePaths(cfg) {
  return (cfg ?? loadWorkflowConfig()).releasePaths;
}

// ---------------------------------------------------------------------------
// 自治会话与逃生口（2026-12 信任边界加固）
// ---------------------------------------------------------------------------
// 发布闸口此前是「文本前缀即授权」：evaluateCommand 见到命令文本里的 `<envPrefix>_ALLOW_RELEASE=1`
// 就放行，分不清是人在环里敲的还是自治 worker 自己敲的。zcode 后端（yolo 模式，hook 是唯一防线）与
// dsh 后端下，worker 自己写这串前缀即可推保护分支 / 打 tag。现在：
//   ① 会话是否自治由两个信号判定（sessionIsAutonomous），任一命中即自治；
//   ② 自治会话里一切逃生口失效且显式拒绝（hatch-in-autonomous）——逃生口只在有人在环的会话有效；
//   ③ 逃生口的名字一律经 envPrefix 派生，引擎里不再有写死的 AGENTS_*。

/**
 * 逃生口环境变量名（全部由 envPrefix 派生，缺省 AGENTS 时与历史名字一致）：
 *   release      `<envPrefix>_ALLOW_RELEASE`        policy.mjs：发版白名单形态（push / tag）
 *   manualMerge  `<envPrefix>_ALLOW_MANUAL_MERGE`    policy.mjs：手工 git merge
 *   push         `<envPrefix>_ALLOW_PUSH`            hooks/push-gate.mjs：push 审查门禁的人工旁路
 *   baseEdit     `<envPrefix>_ALLOW_BASE_EDIT`       hooks/guard-base.mjs：基准分支直改
 * 不在此列但同属逃生口族（由 feature-branch.mjs / init.mjs 自己消费，自治会话里同样按
 * hatch-in-autonomous 拒）：`<envPrefix>_ALLOW_COLLISION_WINDOW`、`<envPrefix>_ALLOW_LOCK_DRIFT`。
 */
export function escapeHatchEnvNames(envPrefix) {
  const p = envPrefix || 'AGENTS';
  return {
    release: `${p}_ALLOW_RELEASE`,
    manualMerge: `${p}_ALLOW_MANUAL_MERGE`,
    push: `${p}_ALLOW_PUSH`,
    baseEdit: `${p}_ALLOW_BASE_EDIT`,
  };
}

/** 变量名是否是本项目的逃生口：`<envPrefix>_ALLOW_*` 前缀族（大小写不敏感——PowerShell 的 env: 名字不分大小写）。 */
export function isEscapeHatchName(name, envPrefix) {
  return new RegExp(`^${escapeRegExp(String(envPrefix || 'AGENTS'))}_ALLOW_[A-Za-z0-9_]+$`, 'i').test(String(name ?? ''));
}

/**
 * 段内是否带逃生口赋值（自治会话用，命中即拒）。认四类形态：
 *   - env / 赋值前缀位上的 `<envPrefix>_ALLOW_*=…`（`AGENTS_ALLOW_RELEASE=1 git push`、`env X=1 git …`、
 *     bash -c / $(…) / 子壳内的同形——嵌套载荷递归评估时前缀 token 原样带过去）；
 *   - `export` / `set` 逃生口（有无取值都算：启用一个已存在的逃生口同样是自我授权）；
 *   - PowerShell 的 `$env:<逃生口> = …` / `Set-Item env:<逃生口> …` / `[Environment]::SetEnvironmentVariable('<逃生口>', …)`。
 * 引号内的出现（提交信息、echo 的参数）在词位判定里都是数据，不算。
 * @returns {string | null} 命中的变量名
 */
function hatchAssignment({ seg, words, from, to, envPrefix }) {
  for (const w of words.slice(from, to)) {
    const eq = w.indexOf('=');
    if (eq > 0 && isEscapeHatchName(w.slice(0, eq), envPrefix)) return w.slice(0, eq);
  }
  if (/^(?:export|set)$/i.test(words[from] ?? '')) {
    const hit = words.slice(from + 1).find((w) => isEscapeHatchName(w.split('=')[0].replace(/^\$?env:/i, ''), envPrefix));
    if (hit) return hit.split('=')[0].replace(/^\$?env:/i, '');
  }
  const p = escapeRegExp(String(envPrefix || 'AGENTS'));
  // PowerShell 三形态：`$env:X = …`、`Set-Item env:X …`、`[Environment]::SetEnvironmentVariable('X', …)`
  // （引号里的名字 bare 看不见，词位看得见）；只在段里出现 env: / SetEnvironmentVariable 时才认
  const name = `${p}_ALLOW_[A-Za-z0-9_]*`;
  if (/\$env:|env:|SetEnvironmentVariable/i.test(seg)) {
    const envForm = new RegExp(`^(?:\\$?env:)?(${name})(?:=.*|[,)])?$`, 'i');
    const setterForm = new RegExp(`SetEnvironmentVariable\\(\\s*(${name})`, 'i');
    for (const w of words) {
      const hit = envForm.exec(w) ?? setterForm.exec(w);
      if (hit && isEscapeHatchName(hit[1], envPrefix)) return hit[1];
    }
  }
  return null;
}

/** hook 事件里的 shell 工具名（Claude Code 的 Bash / PowerShell，zcode 的 Bash，dsh 桥的 bash / pwsh）：
 *  这些工具的事件缺 tool_input.command 即畸形事件，fail-closed；别的事件名不归 shell 红线管。 */
export const SHELL_TOOL_RE = /^(?:Bash|PowerShell|Shell|bash|pwsh)$/i;

/** 自治会话里逃生口的裁决（hatch-in-autonomous）。 */
function hatchInAutonomousVerdict(name) {
  return {
    allowed: false,
    rule: 'hatch-in-autonomous',
    reason: `命令带逃生口 ${name}=…——逃生口只在有人在环的会话有效，自治会话不得自我授权（本会话由编排器派发，屏幕前没有人）`,
    advice: '发布 / 手工合并 / 推送 / 基准分支直改由人工在交互会话执行；任务范围内做不了的事按契约块自报 stuck，不要在自治会话里写逃生口。',
  };
}

/** worktrees 目录（相对项目根，正斜杠）：engine-manifest.json 的 `layout.worktrees`，缺省 .dockmaster/worktrees。
 *  按脚本锚定读一次并缓存；清单缺失 / 损坏回落缺省。 */
let worktreesRelCache = null;
export function worktreesDirRel() {
  if (worktreesRelCache !== null) return worktreesRelCache;
  let rel = '.dockmaster/worktrees';
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'engine-manifest.json'), 'utf8'));
    const declared = typeof manifest?.layout?.worktrees === 'string' ? manifest.layout.worktrees.trim() : '';
    if (declared) rel = declared.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  } catch { /* 清单缺失 / 损坏：缺省布局 */ }
  worktreesRelCache = rel;
  return rel;
}

/**
 * 会话是否自治（任一信号命中即自治）：
 *   ① 环境标记：workerEnv() 给每个经它构造的子进程环境注入 `<envPrefix>_AUTONOMOUS_SESSION=1`
 *      （取名函数只在工作进程侧导出一处：backends/spawn-support.mjs autonomousSessionEnvName），
 *      CLI 拉起的 hook 进程沿子进程树继承到它；
 *   ② 会话 cwd 落在 `<…>/<layout.worktrees>/<id>/` 之下（路径段匹配，兼容清单声明的 worktrees 目录）
 *      ——标记可能被洗掉（宿主自己起 headless CLI、env 白名单被改），worktree 目录本身仍是自治领地。
 * 四个薄壳（policy-worker / policy-zcode / policy-dispatch / guard-base）共用本函数。
 * @param {{ cwd?: string, env?: Record<string, string|undefined>, envPrefix?: string, worktreesDir?: string }} [p]
 */
export function sessionIsAutonomous({ cwd, env = process.env, envPrefix, worktreesDir } = {}) {
  // workflow.json 损坏时 loadWorkflowConfig 会抛——hook 里抛出去就是以崩溃码退出（= 放行）。这里自己兜住：
  // 前缀取不到就按任意前缀认标记（标记的后缀是固定的），cwd 信号不依赖配置。
  let prefix = envPrefix;
  if (!prefix) {
    try {
      prefix = loadWorkflowConfig().envPrefix;
    } catch {
      prefix = null;
    }
  }
  const marker = autonomousSessionEnvName(prefix ?? 'AGENTS');
  if (prefix ? env?.[marker] === '1' : Object.entries(env ?? {}).some(([k, v]) => k.endsWith('_AUTONOMOUS_SESSION') && v === '1')) return true;
  const dir = String(cwd ?? '').trim();
  if (!dir) return false;
  const rel = String(worktreesDir ?? worktreesDirRel()).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const ci = process.platform === 'win32';
  const norm = (s) => {
    const p = path.resolve(s).replace(/\\/g, '/').replace(/\/+$/, '');
    return ci ? p.toLowerCase() : p;
  };
  return new RegExp(`(?:^|/)${escapeRegExp(ci ? rel.toLowerCase() : rel)}/[^/]+(?:/|$)`).test(norm(dir));
}

/** L0 白名单：纯文档/测试/杂项，全部命中才可 L0。文档/测试根来自 cfg.layout
 *  （docRoots/testRoots，可移植描述符——Python tests/、C++ doc/ 等形态经配置接入），
 *  其余与项目无关的形态在此硬编码。
 *  `.dockmaster/` 不再整目录豁免（2026-10-31 评测集问题 7：守护器自身可被守护对象改写后走
 *  自动合并，守卫自持性破口，与 02 号卡同根）——守护器与评测题库改走 GUARD_SELF 的 L2；
 *  仅评测生成物 runs/ 保留窄 L0。queue/logs/worktrees/policy 等簿记目录本就 gitignore
 *  不进 diff，无需白名单。 */
const L0_ALLOW_FIXED = [/\.md$/i, /^CHANGELOG\.md$/i, /^LICENSE$/i, /^\.gitignore$/, /^\.dockmaster\/project\/evals\/review\/runs\//];

/** 守护器自身与评测题库：改动一律 L2（人工批准），自动合并永不放行。
 *  workflow.json 是红线数据本体；scripts/hooks 是守卫代码；skills 是 agent 指令面；
 *  review-evals/cases 改动即改审查评测口径。
 *  2026-12-19 审查收口——此前下面这些面按 `.md` / testRoots 落 L0（自动合并档），而它们要么
 *  是注入每个 agent prompt 的指令面，要么是守卫自持的另一半：
 *    - workflows/（playbook 全文注入）、conventions/（审查纪律）、project/memory/（策展记忆索引）：
 *      worker 改一行 .md 被 L0 自动合并，此后每张卡的 prompt 都被持久注入——指令面的自修改回路；
 *    - tests/（引擎自测）、project/gate/（门禁脚本）、hosts/（宿主 hook 注册）：改弱它们等于改弱门禁；
 *    - engine.lock.json / engine-manifest.json / workflow.schema.json / portability-baseline.json：
 *      锁与清单是「引擎面未被改动」的凭证，改 lock 就能让被改过的引擎文件校验通过。
 *  常驻指令文档（onboardingDocs / AGENTS.md / CLAUDE.md）另见 isOnboardingDoc（随 workflow.json 配置走）。 */
const GUARD_SELF = [
  /^\.dockmaster\/scripts\//, /^\.dockmaster\/hooks\//, /^\.dockmaster\/skills\//, /^\.dockmaster\/workflow\.json$/i, /^\.dockmaster\/project\/evals\/review\//,
  /^\.dockmaster\/tests\//, /^\.dockmaster\/project\/gate\//, /^\.dockmaster\/hosts\//, /^\.dockmaster\/workflows\//,
  /^\.dockmaster\/conventions\//, /^\.dockmaster\/project\/memory\//,
  /^\.dockmaster\/(?:engine-manifest|engine\.lock|workflow\.schema|portability-baseline)\.json$/i,
];

/** 常驻指令文档：全文进 agent prompt 的 onboardingDocs（workflow.json 配置，缺省 AGENTS.md）与
 *  仓库内任意层级的 AGENTS.md / CLAUDE.md（agent 按目录就近加载）。改它等于改 agent 行为。 */
function isOnboardingDoc(f, cfg) {
  if (/(^|\/)(AGENTS|CLAUDE)\.md$/i.test(f)) return true;
  return (cfg?.onboardingDocs ?? []).some((d) => String(d ?? '').replace(/\\/g, '/').replace(/^\.\//, '') === f);
}

// ---------------------------------------------------------------------------
// Bash 命令红线（policy-worker 的裁决核心）
// ---------------------------------------------------------------------------

const basename = (t) => String(t ?? '').split(/[\\/]/).pop() ?? '';
const isEnvWord = (t) => /^env(\.exe)?$/i.test(basename(t));

/** env 前缀解析：`env [自身 flag...] [NAME=VALUE...] <command>`（无 env 时只吞 NAME=VALUE）。
 *  返回命令位下标 i、前缀里是否带发版 hatch 赋值 auth、env -S 的命令串值 sPayload。
 *  认 env 自身 flag：-i/-0/--ignore-environment/-- 等——flag 占住命令位时 `env -i git push`
 *  曾被判「首词非 git」漏拦（2026-10-31 评测集问题 1）；-u/--unset 连同无 '=' 的下一 token
 *  （变量名）一起跳；`--` 之后不再有 env 自身 flag（NAME=VALUE 仍可出现）。env 本体按
 *  basename 判定（/usr/bin/env 同认）。env 与赋值前缀**任意交错**都吞（`VAR=x env git push`
 *  组合形态曾因两分支互斥漏拦、hatch 经 env 包裹绕白名单——2026-11-02 夜间复审回归，热修）。
 *  冷门形态（env -S 独立值吞后的二义）保守落安全侧。 */
export function envPrefixSpan(tokens, start, hatches = []) {
  let i = start;
  let auth = false;
  let sPayload = null;
  const assignment = (t) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(t);
  let inEnv = false;
  let optionsDone = false;
  while (i < tokens.length) {
    const t = tokens[i];
    if (isEnvWord(t)) {
      inEnv = true;
      optionsDone = false; // 每个 env 自带一轮选项期
      i += 1;
      continue;
    }
    if (assignment(t)) {
      if (hatches.includes(t)) auth = true;
      i += 1;
      continue;
    }
    if (inEnv && !optionsDone && t === '--') { optionsDone = true; i += 1; continue; }
    if (inEnv && !optionsDone && /^-/.test(t)) {
      // -S/--split-string 的值是「拆分后即所执行命令」的一个 shell 词：值内空格会被 tokenizer
      // 切断（`env -S "FOO=1 git push"` 的值是一个引号词），按「词内剩余 + 行内余部」重组，
      // 交回调用方递归评估（重组是保守超集：真命令同时被主循环的命令位扫描覆盖）
      const sAttached = /^-S(.+)$/.exec(t) ?? /^--split-string=(.+)$/.exec(t);
      if (sAttached) sPayload = (sAttached[1] + ' ' + tokens.slice(i + 1).join(' ')).trim();
      else if (t === '-S' || t === '--split-string') sPayload = tokens.slice(i + 1).join(' ');
      i += 1;
      if ((t === '-u' || t === '--unset') && i < tokens.length && !tokens[i].includes('=')) i += 1;
      continue;
    }
    break; // 命令位
  }
  return { i, auth, sPayload };
}

/** 词归一：剥引号与反斜杠（"push"、pu\sh 到 git 那里都是 push）——供仍按裸文本切词的调用方使用。 */
const normWord = (t) => String(t ?? '').replace(/["'\\]/g, '');

/**
 * 近似 shell 分词（够用即可，拿不准的落安全侧）。返回：
 *   words      引号成对剥除后的词——引号内不分词、相邻拼接（"fin"ish → finish），引号外的 \x 按 x
 *   sepWords   同上，但引号外的反斜杠当路径分隔符（.dockmaster\scripts\x.mjs → .dockmaster/scripts/x.mjs）
 *   pathWords  与 words 同一组词边界（下标一一对应）的「路径视角」：引号剥除、反斜杠一律当分隔符且
 *              不吞下一个字符（PowerShell 的 ..\..\x → ../../x；words 视角会把 \. 当转义吃成 ...x）。
 *              写目标判定用它取路径——Windows 的 shell 工具是 PowerShell，反斜杠不是转义符
 *   bare       与输入等长的「引号外字符」文本（引号内置空格）——分隔符、重定向这类语法位只在这里认
 * 为什么需要它：规则按裸文本匹配时，引号与反斜杠这些 shell 语法本身就是绕过面——`node -"e" "…"`、
 * `--eval\=…`、`fin\ish` 到 shell 那里分别是 -e、--eval=…、finish（2026-12-19 红队复查实测：
 * 此前两个字符就能击穿内联代码规则与引擎控制面规则）。不求值参数展开与命令替换：命令替换由
 * nestedCommandPayloads 另行递归评估，命令位上是展开结果的另行拒绝（expanded-command）。
 */
export function shellWords(seg) {
  const s = String(seg ?? '');
  const n = s.length;
  const bareChars = new Array(n).fill(' ');
  const words = [];
  const sepWords = [];
  const pathWords = [];
  let cur = '';
  let sep = '';
  let start = -1; // 当前词在原文里的起点（pathWords 取原文切片用）
  let end = 0; // 当前词已消费到的原文终点（不含）
  let quote = null;
  let ansiC = false; // $'…'（bash / zsh / ksh）：引号里的反斜杠转义会被解释
  const push = () => {
    if (cur !== '') {
      words.push(cur);
      sepWords.push(sep);
      pathWords.push(s.slice(start, end).replace(/["']/g, '').replace(/\\/g, '/'));
    }
    cur = '';
    sep = '';
    start = -1;
  };
  const add = (k, ch, sepCh = ch) => {
    if (start < 0) start = k;
    cur += ch;
    sep += sepCh;
    end = k + 1;
  };
  for (let k = 0; k < n; k++) {
    const c = s[k];
    if (quote === "'") {
      if (c === "'") { quote = null; ansiC = false; }
      else if (ansiC && c === '\\' && k + 1 < n) {
        const d = ansiEscape(s, k + 1);
        add(k, d.ch);
        end = k + 1 + d.len;
        k += d.len;
      } else add(k, c);
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '\\' && k + 1 < n && '$`"\\\n'.includes(s[k + 1])) { add(k, s[k + 1]); end = k + 2; k += 1; }
      else add(k, c);
      continue;
    }
    // $'…' / $"…"：按对应的引号处理，$ 只是引用方式的前缀（`node $'-e'` 到 shell 那里就是 -e）
    if (c === '$' && (s[k + 1] === "'" || s[k + 1] === '"')) { quote = s[k + 1]; ansiC = s[k + 1] === "'"; k += 1; continue; }
    if (c === "'" || c === '"') { quote = c; continue; }
    if (c === '\\' && k + 1 < n) {
      if (s[k + 1] === '\n') { k += 1; continue; } // 行尾续行：整体消失，不留分隔符
      add(k, s[k + 1], `/${s[k + 1]}`);
      end = k + 2;
      k += 1;
      continue;
    }
    bareChars[k] = c; // 含换行：切段靠 bare 里的分隔符（空格记不记都一样，换行必须记）
    if (/\s/.test(c)) { push(); continue; }
    add(k, c);
  }
  push();
  return { words, sepWords, pathWords, bare: bareChars.join('') };
}

/** $'…' 里的反斜杠转义（\n \t \xHH \uHHHH …）：返回解码后的字符与消耗的长度。 */
function ansiEscape(str, i) {
  const c = str[i];
  const simple = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', e: '\x1b', '\\': '\\', "'": "'", '"': '"' };
  if (c in simple) return { ch: simple[c], len: 1 };
  if (c === 'x' || c === 'u' || c === 'U') {
    const hex = str.slice(i + 1, i + 1 + (c === 'x' ? 2 : c === 'u' ? 4 : 8));
    if (/^[0-9a-fA-F]+$/.test(hex)) {
      const code = parseInt(hex, 16);
      return { ch: code <= 0x7f ? String.fromCharCode(code) : '\ufffd', len: 1 + hex.length };
    }
  }
  return { ch: c, len: 1 };
}

/**
 * 按引号状态切段：分隔符（; & | 换行）只在引号外起作用——提交信息里的 `; git tag …` 是数据不是
 * 命令（此前按正则硬切，`git commit -m "a; git tag b"` 被当成两条命令拦下，而本仓的提交信息
 * 高频提到 git push / tag）。`2>&1` / `&>` 是重定向语法，不是分隔符。
 * pipeIn = 本段承接上一段的管道输出；sepAfter = 本段之后的分隔符原文（`&&` / `;` / `|` / `&` …
 * 或空串 = 末段）——自治会话追踪 `cd` 时据此判断「后台化的 cd 不改当前目录」。
 */
export function splitSegments(command) {
  const text = String(command ?? '').replace(/\r\n?/g, '\n');
  const neutral = shellWords(text).bare.replace(/>&|&>/g, '  ');
  const out = [];
  const re = /[;&|\n]+/g;
  let last = 0;
  let separator = '';
  for (let m = re.exec(neutral); m; m = re.exec(neutral)) {
    const piece = text.slice(last, m.index).trim();
    if (piece) out.push({ text: piece, pipeIn: separator.includes('|'), sepAfter: m[0] });
    separator = m[0];
    last = m.index + m[0].length;
  }
  const tail = text.slice(last).trim();
  if (tail) out.push({ text: tail, pipeIn: separator.includes('|'), sepAfter: '' });
  return out;
}

/** shell 语法字（不是命令）：`{ x; }`、`! x`、`then x`、`do x`……剥掉后按其后的命令评估。 */
const SHELL_SYNTAX_RE = /^(?:\{|\}|!|then|do|else|elif|fi|done|if|while|until)$/;
/** 不取参数的 shell 内建包装：剥掉后按其后的命令评估（`command -v git` 仍只算探测）。 */
const SHELL_BUILTIN_RE = /^(?:command|builtin|exec)$/;
/**
 * 「再起一条命令」的包装头：各自的参数语法不同（timeout <时长> <命令>、sudo -u <用户> <命令>、
 * nice -n <值> <命令>……），文本层解析不可靠——自治会话里一律拒（2026-12-19 红队复查：
 * `nohup node x`、`timeout 30 node x` 让解释器规则与引擎控制面规则整体落空）。
 */
const COMMAND_WRAPPER_RE = /^(?:sudo|doas|nohup|time|nice|eval|watch|timeout|parallel|script|strace|ltrace|su|pkexec|caffeinate|arch|setsid|stdbuf|ionice|taskset|chrt|prlimit|flock|unshare|nsenter|systemd-run|firejail|proxychains|proxychains4|torsocks|torify|open|start|Start-Process|Start-Job|Start-ThreadJob|iex|Invoke-Expression|icm|Invoke-Command)$/i;
/** 「对其结果再执行一条命令」的谓词：find 家族的 -exec 系——被执行命令的语法依赖位置，文本层不解析。 */
const EXEC_PREDICATE_RE = /^-(?:exec|execdir|ok|okdir)$/i;
/** 词里的 shell 展开（$VAR、${…}、$(…)、反引号）。判定 flag / 子命令是否「由展开拼成」时先去掉它：
 *  `-e$X`、`${X}-e`、`--import=$X` 在变量为空时就是 -e / --import=。 */
const EXPANSION_RE = /\$\{[^}]*\}|\$\([^)]*\)|\$[A-Za-z_@#*?$!-][A-Za-z0-9_]*|`[^`]*`/g;
const stripExpansions = (t) => String(t ?? '').replace(EXPANSION_RE, '');
const hasExpansion = (t) => /[$`]/.test(String(t ?? ''));

const ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const isAssignment = (t) => ASSIGNMENT_RE.test(String(t ?? ''));

/**
 * 危险的赋值前缀：`GIT_EDITOR='sh -c …' git commit`、`GIT_CONFIG_COUNT=… git commit`、
 * `NODE_OPTIONS=--import=… node x.mjs`、`GIT_EXTERNAL_DIFF=… git diff` 分别等价于被拒的
 * `git -c`、`node --import` 与任意命令执行（2026-12-19 红队复查实测）。不关编辑器的形态留出路口：
 * `GIT_EDITOR=true` 这类「只是让 git 不开编辑器」的取值放行（rebase --continue 在 headless 下需要）。
 */
const SAFE_ENV_ASSIGNMENT_RE = /^(?:GIT_(?:EDITOR|SEQUENCE_EDITOR|PAGER)|EDITOR|VISUAL|PAGER)=(?:true|:|cat)$/;
const DANGEROUS_ENV_NAME_RE = /^(?:GIT_[A-Z0-9_]+|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_NO_WARNINGS|PYTHON[A-Z_]*|PERL5[A-Z_]*|RUBY[A-Z_]*|BUN_INSPECT|DENO_[A-Z_]+|BASH_ENV|ENV|PROMPT_COMMAND|LD_[A-Z_]+|DYLD_[A-Z_]+|NPM_CONFIG_[A-Z_]+|npm_config_[a-z_]+|PATH|CDPATH|IFS|SHELL)$/;

/** git 本体按 basename 认：git / git.exe / /usr/bin/git / "git"（大小写不敏感——Windows 与 macOS 的文件系统不区分）。 */
const isGitWord = (t) => /^git(?:\.exe)?$/i.test(basename(normWord(t)));

/** 旧式连字符程序名（git-push origin main）与 git <子命令> 是同一件事。 */
const DASHED_GIT_RE = /^git-([a-z][a-z-]*)(?:\.exe)?$/i;

/** 包装头：这些命令/关键字之后的 git 不是命令位上的 git（command / sudo / nohup / time … 与
 *  shell 的 then/do/!/{），文本层对「实际执行哪条 git」没有把握。evaluateSegments 已先剥掉
 *  shell 语法字与内建包装、并拒绝再起命令的包装头，这里留给直接调用 gitCommandTokens 的调用方。 */
const GIT_WRAP_HEAD_RE = /^(?:command|exec|builtin|sudo|doas|nohup|time|nice|eval|watch|timeout|parallel|then|do|else|elif|!|\{)$/i;
/** find 家族的执行谓词：`find . -exec git push {} \;`——git 紧跟在谓词之后。 */
const GIT_EXEC_PREDICATE_RE = /^-(?:exec|execdir|ok|okdir)$/i;

/** 段内是否出现 find 家族的执行谓词（-exec 及其变体）。 */
const effHasExecPredicate = (ws) => ws.some((t) => EXEC_PREDICATE_RE.test(t));

/** 能执行代码的目标词：解释器、npx、npm 家族、git、引擎脚本、脚本文件。xargs 之后出现即拒。 */
function isCodeLauncher(word) {
  const base = basename(String(word ?? ''));
  return INTERPRETER_RE.test(base) || NPX_RE.test(base) || NPM_FAMILY_RE.test(base) || isGitWord(word)
    || SCRIPT_EXT_RE.test(String(word ?? '')) || engineScriptMatch(word) !== null;
}

/**
 * git 命令解析：env/赋值前缀剥离（envPrefixSpan）→ xargs 包装剥离 → git [flag 参数...]
 * <子命令> <参数...>，兼容 -C repo / -c a=b 等带值 flag。`VAR=x git push`、`env -i git push`、
 * `… | xargs git push` 均曾被判「非 git 命令」漏拦（2026-10-31 评测集问题 1/3）。
 * 返回 null（不是 git 命令）或 { sub, args, viaXargs, foreignExec }：sub 为第一个子命令（没有子
 * 命令时为 null——经 xargs 时它来自标准输入，调用方据此拒）；args 是子命令之后的参数词；
 * foreignExec = 指定了别处的 git 可执行目录（--exec-path=<dir> / GIT_EXEC_PATH）——旧版 git 的
 * 子命令是外部脚本，等于让 git 去跑那个目录里的程序。
 * 2026-12-19 审查收口（此前只认「命令位恰为字面量 git」，以下形态都被判成非 git 命令而放行）：
 *   obfuscated     git 本体不是字面量 git（/usr/bin/git、"git"、git.exe）——白名单按字面量写，形态一变即绕过
 *   wrapped        git 经包装头/执行谓词间接调用（command git push、sudo git push、find -exec git …）
 *   inlineConfig   带 -c / --config-env 临时配置——能改写别名/编辑器/分页器/凭据助手，等于间接执行任意命令
 *   elsewhere      带 -C / --git-dir / --work-tree 把操作落到别的检出——`git -C <主仓> commit` 等于直接往基准分支提交
 */
export function gitCommandTokens(cmd) {
  const tokens = String(cmd).trim().split(/\s+/);
  const { i: start } = envPrefixSpan(tokens, 0);
  let j = start;
  let foreignExec = tokens.slice(0, start).some((t) => /^GIT_EXEC_PATH=/.test(t));
  // xargs 包装：xargs 之后只要出现 git 这个词就按「git 经 xargs 调用」论处（调用方一律拒）——
  // xargs 的取值 flag 因平台而异（-J / -d / -I…），按 flag 逐词推断哪个是命令并不可靠
  if (/^xargs(\.exe)?$/i.test(basename(tokens[j]))) {
    if (tokens.slice(j + 1).some(isGitWord)) return { sub: null, args: [], viaXargs: true, foreignExec: false };
    return null;
  }
  const words = tokens.map(normWord);
  // command -v / -V git 只是查 git 在不在，不执行它
  const probeOnly = /^command$/i.test(words[j]) && ['--', '-v', '-V'].includes(words[j + 1]);
  const wrapped = !probeOnly && (
    (GIT_WRAP_HEAD_RE.test(words[j]) && tokens.slice(j + 1).some(isGitWord))
    || words.slice(j + 1).some((t, k) => isGitWord(t) && GIT_EXEC_PREDICATE_RE.test(words[j + k]))
  );
  if (wrapped) return { sub: null, args: [], viaXargs: false, foreignExec: false, wrapped: true };
  if (!isGitWord(tokens[j])) return null;
  if (tokens[j] !== 'git') return { sub: null, args: [], viaXargs: false, foreignExec: false, obfuscated: true };
  const marks = {};
  for (let k = j + 1; k < tokens.length; k++) {
    const t = normWord(tokens[k]);
    if (t === '-c' || t === '--config-env' || t.startsWith('--config-env=')) {
      marks.inlineConfig = true;
      if (!t.includes('=')) k += 1; // 带值 flag：跳过它的参数
      continue;
    }
    if (t === '-C' || t === '--git-dir' || t === '--work-tree' || t.startsWith('--git-dir=') || t.startsWith('--work-tree=')) {
      marks.elsewhere = true;
      if (!t.includes('=')) k += 1; // 带值 flag：跳过它的参数
      continue;
    }
    if (t === '--exec-path' || t.startsWith('--exec-path=')) marks.foreignExec = true;
    if (t.startsWith('-')) continue; // --quiet 等无值 flag
    const args = tokens.slice(k + 1).map(normWord);
    return { sub: t, args, viaXargs: false, foreignExec: !!marks.foreignExec, ...passMarks(marks) }; // 第一个子命令
  }
  return { sub: null, args: [], viaXargs: false, foreignExec: !!marks.foreignExec, ...passMarks(marks) };
}

/** gitCommandTokens 只在标记位为真时才带上对应键（既有调用方按形状做深比较）。 */
function passMarks(marks) {
  const out = {};
  if (marks.inlineConfig) out.inlineConfig = true;
  if (marks.elsewhere) out.elsewhere = true;
  return out;
}

/**
 * 自治会话许可的 git 子命令（2026-12-19 红队复查：此前只拒 push / tag 两个名字——`git send-pack <主仓> HEAD:refs/heads/main`
 * 就能把发布分支挪走，`fetch .` / `update-ref` / `checkout --ignore-other-worktrees` 能改写基准分支，
 * `difftool --extcmd` / `filter-branch` 是无配置的任意命令执行，`update-index --assume-unchanged` 能让
 * 「与 HEAD 一致」的校验失真）。改白名单，与 claude 后端的工具白名单（claude-headless.mjs 的
 * BASE_TOOL_PATTERNS：add / commit / diff / status / log / show / rebase）同一口径，再补一组只读查询——
 * 不带工具白名单的后端（zcode / dsh）由此拿到与 claude 相同的 git 许可面。
 * 表外的内置子命令一律拒；别名与自定义命令（git lfs …）同样拒。另有限定形态的见 GIT_RESTRICTED_FORMS。
 */
const GIT_WORKER_SUBCOMMANDS = new Set((
  'add stage commit diff status log show rebase push tag merge checkout branch worktree config '
  + 'blame grep ls-files rev-parse rev-list merge-base describe shortlog ls-tree cat-file show-branch name-rev '
  + 'for-each-ref check-ignore check-attr check-ref-format verify-commit verify-tag count-objects diff-tree diff-files '
  + 'diff-index cherry patch-id interpret-trailers stripspace hash-object help version whatchanged show-ref restore'
).split(' '));

/** 许可但限定形态的子命令：只认只读 / 收尾形态，其余参数一律拒。 */
const GIT_RESTRICTED_FORMS = {
  checkout: (args) => args.includes('--'), // 只认还原路径形态（git checkout -- <路径>）；切分支会绕过合并闸门直改基准分支
  branch: (args) => !args.some((a) => /^-{1,2}(?:d|D|m|M|c|C|delete|move|copy|edit-description|u|set-upstream-to|unset-upstream)(?:$|\b)/.test(a)), // 只读列举
  worktree: (args) => args[0] === 'list', // 增删移 worktree 会破坏别的任务
};

/** git config 的写形态：带写 flag，或给出「名字 + 取值」两个位置参数（读只有名字一个）。
 *  显式带读 flag（--get / --list …）的按读论处——`--file <文件> --get <名字>` 的位置参数是文件不是取值。
 *  flag 按前缀从严识别（git 接受无歧义缩写：--unset-a、--remo）。 */
export function isGitConfigWrite(args) {
  const WRITE_FLAGS = ['--add', '--unset', '--unset-all', '--replace-all', '--edit', '--rename-section', '--remove-section'];
  const READ_FLAGS = ['--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '--name-only', '--show-origin', '--show-scope', '--default'];
  const words = (args ?? []).map(String);
  const abbrev = (list, a) => list.some((f) => (a === '-e' && f === '--edit') || (a.startsWith('--') && a.length >= 3 && f.startsWith(a)));
  if (words.some((a) => abbrev(WRITE_FLAGS, a))) return true;
  if (words.some((a) => a === '-l' || abbrev(READ_FLAGS, a))) return false;
  return words.filter((a) => !a.startsWith('-')).length >= 2;
}

/**
 * 引擎脚本路径的识别：一个词的两种读法都试——反斜杠当分隔符（Windows 写法 .dockmaster\scripts\x.mjs）
 * 与当转义符（feature-branch\.mjs）——并且先按路径语义归一（折叠 //、./、../：.dockmaster//scripts/./x.mjs
 * 与 .dockmaster/scripts/x.mjs 是同一个文件；2026-12-19 红队复查：不归一时这些变体都不命中）。
 * 返回匹配到的脚本名（小写），不是引擎控制面脚本返回 null。
 */
const ENGINE_SCRIPT_RE = /\.dockmaster\/scripts\/(orchestrator|feature-branch|init|host-sync|approval-listener)\.mjs$/i;
function engineScriptMatch(word, sepView) {
  for (const c of new Set([String(word ?? ''), String(sepView ?? '')])) {
    const m = ENGINE_SCRIPT_RE.exec(path.posix.normalize(c.replace(/\\/g, '/')));
    if (m) return m[1].toLowerCase();
  }
  return null;
}

/**
 * 引擎控制面入口裁决（纯文本）：状态机与合并闸门归编排器闭环与人工——worker 自己跑
 * approve / finish 等于给自家改动盖章（2026-12-19 审查：`finish --skip-test`、`approve`
 * 对 worker 会话的裁决都是放行，且没有任何「人在环」凭据）。只认脚本路径 + 子命令：
 *   orchestrator.mjs / approval-listener.mjs            整体拒
 *   feature-branch.mjs start|finish|queue|train|backport 拒（list 只读，放行）
 *   init.mjs init|new|upgrade|migrate                   拒（接入类操作；doctor / profile / refresh-lock 放行——
 *                                                       worker 改了引擎文件要在本分支重签锁才过得了门禁，重签结果进 diff 受 L2 审查）
 *   host-sync.mjs --install-machine                     拒（写用户级配置，影响本机所有项目；项目级同步只写本检出，放行）
 * 引擎的验证类脚本（run-tests / portability-lint / skill-doctor …）不在其列。
 * @returns {null | {allowed:false, rule:string, reason:string, advice:string}}
 */
export function engineControlVerdict(seg, sepSeg = seg) {
  const parsed = shellWords(seg);
  return engineControlWords(parsed.words, shellWords(sepSeg).sepWords);
}

/** engineControlVerdict 的词数组形态（evaluateSegments 已分好词时直接传，不重复分词）。 */
function engineControlWords(words, sepWords) {
  if (!words.length) return null;
  const { i } = envPrefixSpan(words, 0);
  const head = basename(words[i] ?? '');
  let k = -1;
  if (INTERPRETER_RE.test(head)) {
    // 解释器 + 脚本：在余下的词里找引擎脚本路径本身（不猜哪个词是脚本——带值 flag 的取值
    // 会被当成脚本名而漏判）；内联代码形态已由 interpreterInlineVerdict 先拦
    k = words.findIndex((t, idx) => idx > i && engineScriptMatch(t, sepWords[idx]) !== null);
  } else if (SCRIPT_EXT_RE.test(head)) {
    k = i; // 直接执行（./x.mjs、/abs/x.mjs）
  }
  if (k < 0) return null;
  const tool = engineScriptMatch(words[k], sepWords[k]);
  if (!tool) return null;
  const deny = (detail) => ({
    allowed: false,
    rule: 'engine-control',
    reason: `自治会话不得直接调用引擎控制面（${tool}.mjs${detail}）：队列状态机、合并闸门与宿主注册归编排器闭环与人工闸门——worker 自己 approve / finish 等于给自家改动盖章`,
    advice: '任务卡范围内的工作完成后按契约块自报；合并与批准由编排器或人工执行。',
  });
  const rest = words.slice(k + 1);
  const opaque = (t) => /[$`]/.test(t); // shell 展开：展开出来是什么文本层看不见
  const first = rest[0] ?? '';
  const subTok = rest.find((t) => !t.startsWith('-')) ?? '';
  const sub = subTok.toLowerCase();
  const flags = rest.filter((t) => t.startsWith('-'));
  let denied = false;
  if (tool === 'orchestrator' || tool === 'approval-listener') denied = true;
  else if (tool === 'feature-branch') denied = opaque(subTok) || ['start', 'finish', 'queue', 'train', 'backport'].includes(sub);
  else if (tool === 'init') {
    // flag 之后还可以跟位置参数（`init --defaults x` 实跑的是 init）：第一个词就是子命令，flag 开头即默认子命令
    denied = opaque(first) || first === '' || first.startsWith('-') || ['init', 'new', 'upgrade', 'migrate'].includes(first.toLowerCase());
  } else if (tool === 'host-sync') {
    denied = flags.some((t) => opaque(t) || t.toLowerCase() === '--install-machine');
  }
  return denied ? deny(subTok && !opaque(subTok) && !subTok.startsWith('-') ? ` ${sub}` : '') : null;
}

/** git 子命令（gitCommandTokens 的常用切片）：非 git 命令返回 null。 */
export function gitSubcommand(cmd) {
  return gitCommandTokens(cmd)?.sub ?? null;
}

/**
 * `git rebase` 的参数裁决（worker 白名单放行 rebase 后的红线收口，2026-12-12 独立审查阻塞项）：
 * 自治会话里的 rebase 只用来把当前检出的分支同步到基准——不开编辑器、不执行任意命令、不动别的分支。
 *   --exec / -x（含 =形态、缩写 --ex…、短选项簇）    每个提交后跑任意 shell，等于把发布红线整个让出去
 *   -s / --strategy 取值不在内置策略里                git 会去执行 git-merge-<取值> 这个外部程序
 *   --update-refs（含缩写）                          顺手改写别的分支引用
 *   -i / --interactive / --edit-todo（含缩写）        开编辑器：headless 下只会挂到超时
 *   --root                                            从根提交重放整条历史，不是「同步到基准」；带分支时动的还不是当前分支
 *   第二个位置参数 <branch>（`git rebase a b`、`--onto a b <branch>`、`git rebase - b`）  rebase 的不是当前分支
 *     —— 单独的 `-` 是 `@{-1}`（上一次检出的分支）的速记，git 同样把它当 upstream，按位置参数计
 * 取值与选项分离的选项（--onto / --strategy / -X / --empty…，含缩写）后面那个词不算位置参数；
 * `--opt=value` 形态的取值已附着，**不再吞下一个词**（`--onto=X -xcmd` 曾因此漏拦）；认不出的词形
 * 一律按位置参数计（宁可多拦）。词先剥引号与反斜杠（"--e"xec、-\x 到 git 那里都是 --exec / -x）；
 * 受限选项按「是它的前缀」从严识别（--ex 即 --exec；git 本就不接受的歧义缩写一并拒）。
 * 返回拒绝理由；null = 放行。
 */
export function rebaseVerdict(args) {
  const RESTRICTED = ['--exec', '--edit-todo', '--interactive', '--update-refs', '--root'];
  const VALUE_OPTIONS = ['--onto', '--strategy-option', '--whitespace', '--empty'];
  const MERGE_STRATEGIES = new Set(['recursive', 'ort', 'resolve', 'octopus', 'ours', 'subtree']);
  // --strategy 及其缩写；`--strategy-…` 开头的是 --strategy-option（取值是合并选项，不是策略名）。
  // 两边都匹配的缩写（--st）git 本就判歧义报错，这里按策略名校验取值，落安全侧
  const isStrategyOption = (name) => '--strategy'.startsWith(name) && !name.startsWith('--strategy-');
  const deny = (what) => `git rebase ${what}：自治会话里的 rebase 只用来同步当前检出的分支——不带 --exec/-x、--update-refs、--root、交互形态（-i / --interactive / --edit-todo），也不带第二个分支参数`;
  const denyStrategy = (value) => `git rebase -s/--strategy ${value}：只认 git 内置的合并策略（${[...MERGE_STRATEGIES].join(' / ')}）——自定义策略名会让 git 去执行 git-merge-<名字> 这个外部程序`;
  let positionals = 0;
  let expectValue = false; // 下一个词是取值（不计位置参数）
  let expectStrategy = false; // 下一个词是 -s / --strategy 的取值
  let optionsDone = false;
  for (const raw of args) {
    const tok = String(raw).replace(/["'\\]/g, '');
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (expectStrategy) {
      expectStrategy = false;
      if (!MERGE_STRATEGIES.has(tok)) return denyStrategy(tok);
      continue;
    }
    if (!optionsDone && tok === '--') {
      optionsDone = true;
      continue;
    }
    if (!optionsDone && tok.startsWith('--')) {
      const eq = tok.indexOf('=');
      const name = eq >= 0 ? tok.slice(0, eq) : tok;
      if (RESTRICTED.some((o) => o.startsWith(name))) return deny(tok);
      if (isStrategyOption(name)) {
        if (eq >= 0 && !MERGE_STRATEGIES.has(tok.slice(eq + 1))) return denyStrategy(tok.slice(eq + 1));
        if (eq < 0) expectStrategy = true;
      } else if (eq < 0 && VALUE_OPTIONS.some((o) => o.startsWith(name))) {
        expectValue = true;
      }
      continue;
    }
    if (!optionsDone && tok.startsWith('-')) {
      if (tok === '-') { // @{-1} 的速记：按位置参数计（`git rebase - develop` 动的是 develop）
        positionals += 1;
        continue;
      }
      for (let k = 1; k < tok.length; k++) {
        const ch = tok[k];
        if (ch === 'x' || ch === 'i') return deny(tok);
        if (ch === 's') { // -s<策略>：取值附着在后面；没附着则下一个词是取值
          const attached = tok.slice(k + 1);
          if (attached) {
            if (!MERGE_STRATEGIES.has(attached)) return denyStrategy(attached);
          } else {
            expectStrategy = true;
          }
          break;
        }
        if (ch === 'X' || ch === 'C') { // 取值附着在后面，或写成下一个词（-X ours / -C 3）
          if (k === tok.length - 1) expectValue = true;
          break;
        }
        if (ch === 'S') break; // 可选取值只认附着形态（-S<keyid>）：下一个词不是它的值
      }
      continue;
    }
    positionals += 1;
  }
  return positionals >= 2 ? deny('<branch> 位置参数') : null;
}

/** 发版授权 hatch（`<envPrefix>_ALLOW_RELEASE=1` 命令前缀）唯一放行的形态——
 *  推 main / master / develop（发布分支与收尾对齐）、推/删 v<semver> tag、打 annotated / 删本地 v<semver> tag。
 *  --tags、force push、其他分支/ref、多 ref、轻量 tag、npm publish 永不在白名单。 */
const RELEASE_TAG = 'v\\d+\\.\\d+\\.\\d+';
const RELEASE_ALLOW = [
  new RegExp(`^git push origin main$`),
  new RegExp(`^git push origin master$`),
  new RegExp(`^git push origin develop$`),
  new RegExp(`^git push origin ${RELEASE_TAG}$`),
  new RegExp(`^git push origin :refs/tags/${RELEASE_TAG}$`),
  new RegExp(`^git tag -a ${RELEASE_TAG} -m .+$`),
  new RegExp(`^git tag -d ${RELEASE_TAG}$`),
];

/** shell 包装段（bash/sh/zsh [-lc] '载荷'，兼容 env 前缀与绝对路径）的载荷提取：非包装返回 null。
 *  env 前缀经 envPrefixSpan 解析（认自身 flag：`env -i bash -c …` 曾因 -i 占位漏识别包装）；
 *  here-string（`bash <<< '载荷'`）与 -c 同为「shell 执行一段文本」的包装形态，一并提取
 *  （here-string 附着词 `<<<git …` 保守按整串载荷处理）。
 *  换行切段后载荷必落在单段内（换行本身也是切段符，heredoc 体各行已各自成段），token
 *  重组后剥首尾引号交回递归评估。 */
export function shellWrapperPayload(seg) {
  const tokens = String(seg).trim().split(/\s+/);
  const { i } = envPrefixSpan(tokens, 0);
  // shell 名按 basename 判定（/bin/bash、/usr/local/bin/zsh、C:\tools\bash 等绝对路径同认）
  if (!/^(?:ba|z|)sh(\.exe)?$/i.test(basename(tokens[i]))) return null;
  for (let j = i + 1; j < tokens.length; j++) {
    const tok = tokens[j];
    const hereString = /^<{3}/.test(tok);
    // -c 可藏在选项簇里（bash -lc "…"、zsh -xc '…'）：簇里带 c 即执行其后那段文本
    const dashC = tok === '-c' || /^-[a-zA-Z]*c[a-zA-Z]*$/.test(tok);
    if (dashC || hereString) {
      // 载荷保留 env 前缀 token（含 AGENTS_ALLOW_RELEASE 授权 hatch——白名单形态在包装内同样有效），
      // 只剥掉 shell 本体与 -c；首尾参数的引号会破坏后续 gitSubcommand 的 token 判定，分别剥掉
      const args = hereString ? [tok.slice(3), ...tokens.slice(j + 1)].filter(Boolean) : tokens.slice(j + 1);
      if (args.length) {
        args[0] = args[0].replace(/^['"]/, '');
        args[args.length - 1] = args[args.length - 1].replace(/['"]$/, '');
      }
      const payload = [...tokens.slice(0, i), ...args].join(' ').trim();
      return payload || null;
    }
    if (!tok.startsWith('-')) continue; // 取值选项的值（-o pipefail、--rcfile <文件>）：接着找 -c
  }
  return null; // 无 -c 的交互式调用：无载荷
}

/** npm/yarn/pnpm publish 检测：首词（经 env 前缀剥离，按 basename 认 .cmd/.js 包装与
 *  绝对路径）为 npm 家族，且其后任意裸词位出现 publish——`npm --registry=… publish` /
 *  `npm -w pkg publish` 曾因「publish 紧跟 npm」的相邻正则漏拦（2026-10-31 评测集问题 4）。
 *  保守近似：`npm run publish`、`npm install publish`（包名恰为 publish 的罕见形态）同样
 *  拦，落安全侧。 */
export function isPublishCommand(seg) {
  const tokens = String(seg).trim().split(/\s+/);
  const { i } = envPrefixSpan(tokens, 0);
  if (!/^(?:npm|yarn|pnpm)(?:\.(?:cmd|js|exe))?$/i.test(basename(tokens[i]))) return false;
  return tokens.slice(i + 1).includes('publish');
}

// ---------------------------------------------------------------------------
// 解释器旁路收敛（P0，2026-12-07 架构审查项）
// ---------------------------------------------------------------------------
// 威胁模型：worker 权限白名单放行裸 `node`/`npx`（backends/claude-headless.mjs
// allowedTools），而本文件的 push/tag 判定只看「首词是否为 git」（gitSubcommand）。
// 二者组合成完整旁路：
//   node -e "require('child_process').execSync('git push origin master')"
//   Write(scratch/x.mjs) → node scratch/x.mjs
// 命令文本首词非 git → 不触发 push/tag 判定；triggersScriptExecGuard 此前只认 npm 家族
// 与 testCmd/buildCmd 前缀 → 也不触发 scriptsTamper/hookIntegrity 环境校验。
// 「发布动作永远人工」这条硬红线在自治会话中可被完整绕过。
//
// 收敛三层（与既有「间接旁路收敛」同哲学，fail-closed）：
//   ① 内联代码 flag 一律 deny（evaluateSegments 内，纯文本判定，不需要 cwd）；
//   ② 解释器执行脚本文件必须「已提交进 HEAD 且未被再改动」（interpreterScriptVerdict，需
//      sessionCwd）——worker 现写现跑、或只 git add 未 commit 的脚本都进不来；已提交的脚本
//      进 diff，受 classifyChange 与 LLM 审查覆盖；
//   ③ npx/dlx 只能跑 package.json 已声明的依赖（本仓无 package.json = 一律拦）。
// 三层都不依赖 prompt 自觉，且每层都有对应单测（tests/policy.test.mjs）。

/** 解释器首词（含 Windows 包装后缀）。python 系含 py/python3；pwsh/powershell/cmd 覆盖
 *  Windows shell；ruby/perl/php 覆盖常见脚本语言。 */
export const INTERPRETER_RE =
  /^(?:node|nodejs|deno|bun|python|python3|py|pwsh|powershell|cmd|ruby|perl|php)(?:\.(?:exe|cmd|js|bat))?$/i;

/** 内联代码 flag（独立词形态）。-e/--eval（node/bun/ruby/perl）、-p/--print（node 求值并打印）、
 *  -c/--command（python/pwsh）、-r/--require（node 预加载任意模块 = 任意代码执行）、-r（php 内联）、
 *  --import/--loader/--experimental-loader（node ESM 预加载）、-Command 与 -EncodedCommand
 *  （PowerShell）、/c 与 /k（cmd）。 */
const INLINE_FLAG_RE =
  /^(?:-e|--eval|-p|--print|-c|--command|-r|--require|--import|--loader|--experimental-loader|-Command|-EncodedCommand|-EncodedArguments|-enc|\/c|\/k)$/i;

/** 内联代码 flag（= 附着形态）：--eval=… / --print=… / --command=… / --require=… / --import=…。 */
const INLINE_ATTACHED_RE = /^--(?:eval|print|command|require|import|loader|experimental-loader|eval-file)=/i;

/** npx 系首词（跑 registry 包 = 任意代码执行面）。 */
const NPX_RE = /^(?:npx|bunx|pnpmx)(?:\.(?:exe|cmd|js))?$/i;

/** 脚本文件扩展名（判定「解释器 + 脚本路径」形态）。 */
const SCRIPT_EXT_RE = /\.(?:mjs|cjs|js|jsx|ts|tsx|py|pyw|ps1|psm1|sh|bash|zsh|rb|pl|php|bat|cmd)$/i;

const stripQuotes = (t) => String(t ?? '').replace(/^['"]/, '').replace(/['"]$/, '');

/**
 * 解释器内联代码裁决（纯文本，不需要 cwd；在 evaluateSegments 内逐段调用）。
 * 命中即 deny —— 内联代码的载荷对文本策略层完全不可见，是最直接的旁路面。
 * @returns {null | {allowed:false, rule:string, reason:string, advice:string}}
 */
export function interpreterInlineVerdict(seg) {
  const { words } = shellWords(seg);
  if (!words.length) return null;
  const { i } = envPrefixSpan(words, 0);
  const head = basename(words[i] ?? '');
  const isNpx = NPX_RE.test(head);
  if (!INTERPRETER_RE.test(head) && !isNpx) return null;
  const rest = words.slice(i + 1);
  const deny = (flag, what) => ({
    allowed: false,
    rule: 'interpreter-inline',
    reason: `解释器 ${head} ${what} ${flag}——载荷对红线判定不可见（可夹带 git push/tag/监听受保护端口），一律拦截`,
    advice: '改用已纳入 git 的脚本文件（先提交，再执行），或把验证命令写进 workflow.json 的 testCmd/buildCmd/lintCmd/typecheckCmd。',
  });
  // deno/bun 的 eval 子命令（无 flag 形态）
  if (/^(?:deno|bun)$/i.test(head)) {
    const sub = rest.find((t) => !t.startsWith('-'));
    if (sub && /^(?:eval|repl)$/i.test(sub)) return deny(sub, '携带内联代码子命令');
  }
  for (const t of rest) {
    // 词已经过 shell 分词：-"e"、-e''、--eval\=…、$'-e' 到这里都是 -e / --eval=…（2026-12-19 红队复查的击穿形态）。
    // 再按「去掉展开后的词形」判一遍：-e$EMPTY、${X}-e、--import=$X 在变量为空时就是内联 flag
    for (const form of new Set([t, stripExpansions(t)])) {
      if (INLINE_FLAG_RE.test(form) || INLINE_ATTACHED_RE.test(form)) return deny(t, '携带内联代码 flag');
      // npx：-c/--call 执行一段命令串，-p/--package 改写包来源（绕开「必须是已声明依赖」的检查）
      if (isNpx && /^--?(?:c|call|p|package)(?:=|$)/i.test(form)) return deny(t, '用');
    }
  }
  return null;
}

/**
 * 解释器脚本执行裁决（环境层，需 sessionCwd；policy-worker 在放行前调用）。
 * 规则：
 *   - 裸解释器无参数（REPL，从 stdin 读代码）→ deny；
 *   - 解释器 + 脚本路径：脚本必须已纳入 git HEAD（`git cat-file -e HEAD:<path>`）且工作区
 *     副本与 HEAD 一致（`git diff --quiet HEAD -- <path>`），并且落在会话仓库内。未跟踪/
 *     仅暂存未提交/已提交后又改动/仓库外脚本一律 deny；
 *   - npx/dlx：目标包必须已在会话仓库 package.json 的依赖里声明；无 package.json → deny。
 * 会话不在 git 仓库（无基线）时整体跳过——与 scriptsTamperVerdict 同口径（测试临时目录零回归）。
 * @returns {null | {allowed:false, rule:string, reason:string, advice:string}}
 */
export function interpreterScriptVerdict(cmd, sessionCwd, cfg = loadWorkflowConfig(), { autonomous = false } = {}) {
  const { words } = shellWords(cmd);
  if (!words.length) return null;
  const { i } = envPrefixSpan(words, 0);
  const head = basename(words[i] ?? '');
  const isNpx = NPX_RE.test(head);
  const shellLike = SHELL_HEAD_RE.test(head); // `bash <脚本>`、`source <脚本>`：执行的脚本文件同样过基线
  if (!INTERPRETER_RE.test(head) && !isNpx && !shellLike) return null;
  const rest = words.slice(i + 1).filter(Boolean);
  if (!rest.length) {
    if (shellLike) return null; // 裸 shell 无 stdin 来源：管道 / 重定向形态已由文本层拦下
    return {
      allowed: false,
      rule: 'interpreter-repl',
      reason: `裸解释器 ${head}（无参数 = REPL，从 stdin 读入代码执行）——等价于任意代码执行面，一律拦截`,
      advice: '把要跑的逻辑写成已纳入 git 的脚本文件（先提交再执行），或用 workflow.json 的 testCmd/buildCmd。',
    };
  }
  // 配置里声明过的验证命令（testCmd/buildCmd/lintCmd/typecheckCmd/uiCheckCmd）
  const declared = [...(cfg?.testCmd ?? []), cfg?.buildCmd, cfg?.lintCmd, cfg?.typecheckCmd, cfg?.uiCheckCmd]
    .filter(Boolean)
    .map((e) => String(e).trim());
  const whole = String(cmd ?? '').trim();
  const isDeclared = declared.some((e) => whole === e || whole.startsWith(`${e} `));
  // 会话仓库（脚本基线的锚）：非自治会话里定位不到就跳过校验（测试临时目录零回归）；自治会话里
  // 定位不到 = 建立不了基线，fail-closed
  if (!sessionCwd) return autonomous ? noScriptBaselineVerdict('会话 cwd 未知') : null;
  const topProbe = gitToplevelProbe(sessionCwd);
  if (!topProbe.top) return autonomous ? noScriptBaselineVerdict(topProbe.error ?? '会话 cwd 不在 git 仓库内') : null;
  const top = topProbe.top;
  if (isNpx) {
    // 声明的验证命令（如 `npx vitest run`）包名由配置担保；其余 npx 的目标包必须是已声明依赖
    return isDeclared ? null : npxPackageVerdict(head, rest, top);
  }
  // -m/--module（python -m pytest 等）：跑的是已安装模块，worker 在 worktree 里装不了模块
  // （npm install 会被 scriptsTamperVerdict 与网络面挡住），不构成「现写现跑」旁路 → 放行。
  if (rest.some((t) => t === '-m' || t === '--module')) return null;
  if (shellLike) {
    // shell：第一个位置参数就是要执行的脚本（-c <文本> 的载荷由文本层递归评估，这里不管）
    if (rest[0] !== undefined && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(rest[0])) return null;
    const script = rest.find((t) => t !== '-' && !t.startsWith('-') && !/^(?:[\d*]*&?)[<>]/.test(t));
    if (!script) return null;
    return scriptBaselineVerdict(head, script, { sessionCwd, top, declared: isDeclared });
  }
  const positional = rest.filter((t) => t !== '-' && !t.startsWith('-'));
  // 脚本位上是目录（含 `.` / `..`）：解释器会跑它的入口文件，看不出跑的是哪份脚本（`node .` 实测可跑未提交的 index.js）
  const first = positional[0];
  if (first && (first === '.' || first === '..' || isDirectoryUnder(sessionCwd, first))) {
    return scriptDeny(head, first, 'interpreter-script-dir', '是目录（解释器会执行它的入口文件）', '写明要执行的脚本文件');
  }
  // 所有像脚本的路径参数都过基线——不猜哪个词是脚本：取值 flag 的值、参数位里的第二个脚本，只要像脚本
  // 就同样校验（`node --conditions a.mjs evil.mjs` 真正执行的是第二个，此前只查第一个非 flag 词）。
  for (const target of positional.filter((t) => SCRIPT_EXT_RE.test(t))) {
    const v = scriptBaselineVerdict(head, target, { sessionCwd, top, declared: isDeclared });
    if (v) return v;
  }
  return null;
}

/** npx / bunx / pnpmx 的目标包必须是会话仓库 package.json 里声明的依赖；无 package.json → deny。 */
function npxPackageVerdict(head, rest, top) {
  const pkg = rest.find((t) => !t.startsWith('-'));
  if (!pkg) return null; // npx --version 等
  const pkgJsonPath = path.join(top, 'package.json');
  if (!fs.existsSync(pkgJsonPath)) {
    return {
      allowed: false,
      rule: 'npx-undeclared',
      reason: `${head} ${pkg}：会话仓库没有 package.json，无法确认 ${pkg} 是已声明依赖——npx 可从 registry 拉任意包执行，一律拦截`,
      advice: '把依赖写进 package.json 并提交后再跑；或把验证命令写进 workflow.json 的 testCmd/buildCmd。',
    };
  }
  let deps = {};
  try {
    const pj = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8').replace(/^\uFEFF/, ''));
    for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
      Object.assign(deps, pj?.[sec] ?? {});
    }
  } catch {
    return {
      allowed: false,
      rule: 'npx-undeclared',
      reason: `${head} ${pkg}：package.json 不可解析，无法确认依赖声明（fail-closed）`,
      advice: '修复 package.json 后重试。',
    };
  }
  const name = pkg.startsWith('@') ? pkg.split('/').slice(0, 2).join('/') : pkg.split('/')[0];
  if (!(name in deps)) {
    return {
      allowed: false,
      rule: 'npx-undeclared',
      reason: `${head} ${pkg}：${name} 未在 package.json 依赖里声明——npx 会从 registry 拉包执行（任意代码执行面），一律拦截`,
      advice: `把 ${name} 加进 devDependencies 并提交后再跑；或改用 workflow.json 的 testCmd/buildCmd。`,
    };
  }
  return null;
}

function isDirectoryUnder(cwd, rel) {
  try {
    return fs.statSync(path.isAbsolute(rel) ? rel : path.resolve(cwd, rel)).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 单个脚本的基线裁决。基线是 HEAD，不是 index：worker 白名单含 git add——Write(x.mjs) → git add →
 * node x.mjs 三步就能让一个从未被提交、不进任何 diff、不受分级与审查覆盖的脚本通过校验
 * （2026-12-19 审查 P0，此前这里查的是 ls-files 即暂存区）。两条都成立才放行：
 *   ① 已纳入 HEAD（对象库里有这个路径）——未跟踪 / 仅暂存未提交都不算；
 *   ② 工作区副本与 HEAD 是同一个 blob——已提交后又改动的脚本，跑的不是受审查的那份。
 * 声明的验证命令（testCmd 调用的门禁脚本等）只查 ②：未跟踪时无基线可判、仓库外的脚本本就不归
 * 本仓管；但「已提交后被改过」照样拒——改过的门禁脚本未提交就能跑，等于自己给自己判卷。
 */
function scriptBaselineVerdict(head, target, { sessionCwd, top, declared }) {
  const abs = path.isAbsolute(target) ? target : path.resolve(sessionCwd, target);
  // HEAD 基线查询交给 git 按脚本目录自行解析：`git -C <脚本目录>` + `<rev>:./<文件>`，
  // 解释器对相对路径的解析与此一致。仓库归属判定用两层，缺一即「仓库外」：
  //   ① git 自己判——脚本目录的 --show-toplevel 必须命中会话仓（嵌套仓 toplevel 不同 → 外部）；
  //   ② Node 侧 realpath.native 包含兜底——toplevel 字符串相等可能被运行环境骗过
  //     （2026-12-25 CI Windows runner 实证：非仓库的 tmpdir 兄弟目录拿到了与会话仓相同的
  //     toplevel 输出，误入 untracked 分支）；realpath.native 顺带把 8.3 短名 / 分隔符 / 大小写
  //     形态归一，避开裸字符串比对的恒失配问题。
  const scriptDir = path.dirname(abs);
  const scriptName = path.basename(abs);
  const gitOut = (args) => spawnSync('git', ['-C', scriptDir, ...args], { encoding: 'utf8', timeout: GIT_EVIDENCE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  const scriptTop = gitOut(['rev-parse', '--show-toplevel']);
  const realOf = (p) => { try { return fs.realpathSync.native(p); } catch { return null; } };
  const sessionRoot = realOf(top);
  const scriptRoot = scriptTop.status === 0 && scriptTop.stdout.trim() ? realOf(scriptTop.stdout.trim()) : null;
  const scriptDirReal = realOf(scriptDir);
  const sameRepo = scriptRoot && sessionRoot && scriptRoot === sessionRoot;
  const contained = scriptDirReal && sessionRoot && (scriptDirReal === sessionRoot || scriptDirReal.startsWith(`${sessionRoot}${path.sep}`));
  if (!sameRepo || !contained) {
    // 不在任何仓库，或落在另一个（嵌套的）仓库里——会话仓库的 HEAD 管不到它
    if (declared) return null;
    return scriptDeny(head, target, 'interpreter-script-outside', '不在会话仓库内', '把脚本挪进仓库并提交后再执行');
  }
  const committed = gitOut(['rev-parse', '--verify', '--quiet', `HEAD:./${scriptName}`]);
  if (committed.status !== 0) {
    if (declared) return null;
    return scriptDeny(head, target, 'interpreter-script-untracked', '未纳入 git HEAD', '先提交（git add … && git commit）再重跑');
  }
  // 比对 blob id 而不是 `git diff --quiet HEAD`：后者走 index 的 stat 缓存，
  // `git update-index --assume-unchanged | --skip-worktree` 能让改过的文件看起来没变。
  // hash-object 对工作区文件按路径属性做与提交时相同的 clean 过滤，两者可直接比较。
  const working = gitOut(['hash-object', '--', `./${scriptName}`]);
  if (working.status !== 0 || working.stdout.trim() !== committed.stdout.trim()) {
    return scriptDeny(head, target, 'interpreter-script-dirty', '相对 git HEAD 有未提交改动', '先提交（git add … && git commit）再重跑');
  }
  return null;
}

/** 解释器脚本拒绝裁决（interpreterScriptVerdict 的两个基线分支共用文案骨架）。 */
function scriptDeny(head, target, rule, what, fix) {
  return {
    allowed: false,
    rule,
    reason: `解释器 ${head} 执行的脚本 ${target} ${what}——现写现改现跑的脚本可夹带 git push/tag 等红线动作（命令文本层看不见载荷），一律拦截`,
    advice: `改动确属本任务 → ${fix}（提交后进 diff，受改动分级与 LLM 审查覆盖）；非本意改动 → 还原或删除该文件。`,
  };
}

// ---------------------------------------------------------------------------
// 间接旁路校验（P0：headless worker 红线旁路收敛，2026-11）
// ---------------------------------------------------------------------------
// 威胁模型：worker 有 worktree 内 Edit/Write 权限，命令白名单（npm test/run、testCmd）
// 与 hook 都只看命令文本——worker 可把 git push 夹进 package.json 的 scripts 再跑白名单
// `npm test`（脚本载荷对两层防线不可见），也可篡改 worktree 内 hook/policy 副本使拦截失效。
// 收敛分两层：
//   ① 结构层（claude-headless.writeWorkerSettings）：hook 命令锚定主仓绝对路径——worker
//      写不到主仓，执行的 hook 永远是干净副本；
//   ② 环境层（本节，policy-worker 在放行脚本执行类命令前调用）：
//      - scriptsTamperVerdict：会话仓库 package.json 相对 git HEAD 有未提交改动即拒（提交
//        后的 package.json 改动由 classifyChange 的 L2 人工门禁兜底）；
//      - hookIntegrityVerdict：hook 以 worktree 相对路径运行（回退形态）时，对 hook 自身与
//        policy.mjs 相对 git HEAD 做完整性校验，被改即拒。
// 会话不在 git 仓库（无 HEAD 基线）时整体跳过——无基线即无可篡改的锚，生产 worker 会话
// 恒在 worktree 内，不受影响；测试临时目录也靠这条保持零回归。

const NPM_FAMILY_RE = /^(?:npm|pnpm|yarn|bun)(?:\.(?:cmd|js|exe))?$/i;

/**
 * 判定命令是否落在「会执行 package.json scripts 或配置的 test/build 命令」的放行面
 * （policy-worker 环境校验的触发器）。npm 家族首词（经 env 前缀剥离、按 basename 认
 * 包装与绝对路径）全认——install/rebuild 同样跑生命周期脚本，一并从严；npx 等非家族
 * 首词靠 testCmd/buildCmd 前缀匹配兜住（testCmd 本身来自 workflow.json，worker 篡改
 * 也只影响 hook 读到的配置，CLI 侧 --allowedTools 在 spawn 时已固化，双保险）。
 */
export function triggersScriptExecGuard(cmd, cfg = loadWorkflowConfig()) {
  const c = String(cmd ?? '').trim();
  if (!c) return false;
  const tokens = c.split(/\s+/);
  const { i } = envPrefixSpan(tokens, 0);
  const head = basename(tokens[i]);
  if (NPM_FAMILY_RE.test(head)) return true;
  // 解释器族同样会执行「不可见的载荷」（脚本文件 / 内联代码），纳入环境校验触发面
  // （P0 2026-12-07）：hook 完整性校验与 package.json 篡改校验对解释器命令同样生效。
  if (INTERPRETER_RE.test(head) || NPX_RE.test(head)) return true;
  const entries = [...(cfg.testCmd ?? []), cfg.buildCmd, cfg.lintCmd, cfg.typecheckCmd].filter(Boolean);
  return entries.some((e) => c === e || c.startsWith(`${e} `));
}

/** git 工作树相对 HEAD 的指定路径是否有未提交改动（含已暂存）。
 *  返回 'clean' | 'dirty' | 'no-baseline'（非仓库/未出生 HEAD）| 'error'。 */
function headDiffState(repoDir, pathspecs) {
  const probe = spawnSync('git', ['-C', repoDir, 'rev-parse', '--verify', 'HEAD'], {
    encoding: 'utf8',
    timeout: GIT_EVIDENCE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (probe.status !== 0) return 'no-baseline';
  const r = spawnSync('git', ['-C', repoDir, 'diff', '--quiet', 'HEAD', '--', ...pathspecs], {
    encoding: 'utf8',
    timeout: GIT_EVIDENCE_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.status === 0) return 'clean';
  if (r.status === 1) return 'dirty';
  return 'error';
}

/** hook 内全部 git 取证的超时：hook 卡死不能堵死会话；超时按取证失败处理（自治会话 fail-closed，非自治保持既有容错）。 */
const GIT_EVIDENCE_TIMEOUT_MS = 5000;

/** 会话 cwd 所属仓库的 toplevel：{ top, error }——top 为 null 时 error 说明原因（git 不可用 / 超时 /
 *  不在仓库内）。非自治调用方只要 top（gitToplevel），自治会话据 error fail-closed。 */
function gitToplevelProbe(cwd) {
  if (!cwd) return { top: null, error: '会话 cwd 未知' };
  let r;
  try {
    r = spawnSync('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: GIT_EVIDENCE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return { top: null, error: `git 取证失败（${e?.message ?? e}）` };
  }
  if (r.error) return { top: null, error: r.error.code === 'ETIMEDOUT' ? `git rev-parse 超时（${GIT_EVIDENCE_TIMEOUT_MS}ms）` : `git 不可用（${r.error.code ?? r.error.message}）` };
  const top = (r.stdout ?? '').trim();
  return r.status === 0 && top ? { top, error: null } : { top: null, error: '会话 cwd 不在 git 仓库内' };
}

/** 会话 cwd 所属仓库的 toplevel；定位不到（不在 git 仓库 / git 不可用 / 超时）返回 null。 */
function gitToplevel(cwd) {
  return gitToplevelProbe(cwd).top;
}

/** 自治会话里建立不了脚本基线（cwd 未知 / git 不可用或超时 / 不在仓库内）的 fail-closed 裁决。 */
function noScriptBaselineVerdict(why) {
  return {
    allowed: false,
    rule: 'script-baseline-unavailable',
    reason: `${why}——建立不了「脚本已提交进 HEAD 且未被再改动」的基线，自治会话按 fail-closed 拒绝执行（非自治会话跳过基线校验）`,
    advice: '确认 git 可用、会话 cwd 在仓库内之后重试。',
  };
}

/** 会话 cwd 所在仓库的「主仓根」：linked worktree 经 --git-common-dir 解析到主 .git；
 *  普通仓库/主仓会话返回仓库自身。git 不可用返回 null。 */
export function mainRepoRootOf(cwd) {
  try {
    const r = spawnSync('git', ['-C', cwd, 'rev-parse', '--git-common-dir'], {
      encoding: 'utf8',
      timeout: GIT_EVIDENCE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const common = (r.stdout ?? '').trim();
    if (r.status === 0 && common) {
      const dotGit = path.resolve(cwd, common);
      if (fs.existsSync(dotGit)) return path.dirname(dotGit);
    }
  } catch { /* git 不可用 */ }
  return null;
}

const sameDir = (a, b) => {
  const norm = (p) => path.resolve(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  return norm(a) === norm(b) && norm(a) !== '';
};

/**
 * package.json / .npmrc 篡改校验：会话仓库的 package.json 或 .npmrc 相对 git HEAD 有未提交改动
 * （含已暂存、未跟踪）→ 拒绝脚本执行类命令（fail-closed）。clean / 无基线 → null（放行）。
 * .npmrc（2026-12-19 红队复查补入）：`node-options=…` / `script-shell=…` 能经它注入执行选项。
 * 按 blob 比对而不走 `git diff`：后者依赖 index 的 stat 缓存，`git update-index --assume-unchanged |
 * --skip-worktree` 能让改过的文件看起来没变。
 */
export function scriptsTamperVerdict(sessionCwd, { autonomous = false } = {}) {
  // 非自治会话：定位不到会话仓库 / 未出生 HEAD 就跳过（测试临时目录零回归）；自治会话：建立不了基线即拒
  if (!sessionCwd) return autonomous ? noScriptBaselineVerdict('会话 cwd 未知') : null;
  const topProbe = gitToplevelProbe(sessionCwd);
  if (!topProbe.top) return autonomous ? noScriptBaselineVerdict(topProbe.error ?? '会话 cwd 不在 git 仓库内') : null;
  const top = topProbe.top;
  if (gitStr(top, ['rev-parse', '--verify', '--quiet', 'HEAD']) === null) return autonomous ? noScriptBaselineVerdict('无法读取会话仓库的 HEAD') : null;
  const tampered = ['package.json', '.npmrc'].find((rel) => {
    if (!fs.existsSync(path.join(top, rel))) return false;
    const committed = gitStr(top, ['rev-parse', '--verify', '--quiet', `HEAD:./${rel}`]);
    return committed === null || gitStr(top, ['hash-object', '--', `./${rel}`]) !== committed;
  });
  if (!tampered) return null;
  return {
    rule: 'scripts-tamper',
    reason: `${tampered} 相对 git HEAD 有未提交改动（含未跟踪）——npm test/run 会执行其中的 scripts 与配置，未提交的改动一律先拦（防把 git push 等红线夹带进脚本载荷）`,
    advice: `恢复办法：改动确属本任务 → 先提交（git add ${tampered} && git commit）再重跑；非本意改动 → git restore ${tampered} 还原或删除。`,
  };
}

/** git 命令的 stdout（trim）；非 0 退出返回 null。 */
function gitStr(repoDir, args) {
  try {
    const r = spawnSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', timeout: GIT_EVIDENCE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
    return r.status === 0 ? r.stdout.trim() : null;
  } catch {
    return null;
  }
}

/**
 * policy hook 自身完整性校验（结构层的兜底）：hook 命令已锚定主仓时（writeWorkerSettings 的正常
 * 路径）hook 副本 worker 写不到，直接放行；当 hook 以 linked worktree 的副本运行（回退形态：相对
 * 路径、旧 settings）时，把 hook 文件与它 import 的 policy.mjs **逐字节对比主仓里的同名副本**——
 * 不再比 worktree 自己的 git HEAD：worker 可以先 `git commit` 再自证（2026-12 信任边界加固）。
 * 已提交的守护器改动由 classifyChange 的 GUARD_SELF L2 人工门禁兜底。主仓没有对应副本（非标准
 * 拓扑、测试临时港）时回落到 worktree 自身相对 git HEAD 的校验。
 */
export function hookIntegrityVerdict(hookFile, sessionCwd) {
  if (!hookFile || !sessionCwd) return null;
  const hookDir = path.dirname(path.resolve(hookFile));
  const hookRepo = path.resolve(hookDir, '..', '..'); // <repo>/.dockmaster/hooks/x.mjs → <repo>
  const sessionMain = mainRepoRootOf(sessionCwd);
  if (!sessionMain) return null; // 会话不在 git 仓库：无锚点（测试临时目录），跳过
  if (sameDir(hookRepo, sessionMain)) return null; // hook 已是主仓锚定副本（worker 写不到），无需自检
  const deny = (baseline) => ({
    rule: 'hook-tamper',
    reason: `policy hook 自身或其策略文件（.dockmaster/hooks/${path.basename(hookFile)} / .dockmaster/scripts/policy.mjs）与${baseline}不一致——worktree 里的副本可能被篡改，脚本执行类命令先拦（fail-closed）`,
    advice: '恢复办法：还原 worktree 里的 .dockmaster/hooks 与 .dockmaster/scripts/policy.mjs；守护器改动确属本任务时，让 hook 以主仓绝对路径运行（writeWorkerSettings 的正常路径），或先合并再跑。',
  });
  const hookName = path.basename(hookFile);
  const mainHook = path.join(sessionMain, '.dockmaster', 'hooks', hookName);
  const mainPolicy = path.join(sessionMain, '.dockmaster', 'scripts', 'policy.mjs');
  if (fs.existsSync(mainHook) && fs.existsSync(mainPolicy)) {
    const bytes = (f) => { try { return fs.readFileSync(f); } catch { return null; } };
    const hookBytes = bytes(hookFile);
    const policyBytes = bytes(path.join(hookDir, '..', 'scripts', 'policy.mjs'));
    if (hookBytes && policyBytes && hookBytes.equals(bytes(mainHook)) && policyBytes.equals(bytes(mainPolicy))) return null;
    return deny('会话主仓里的副本');
  }
  const rel = (p) => {
    const r = path.relative(hookRepo, path.resolve(p));
    return r.split(path.sep).join('/');
  };
  const state = headDiffState(hookRepo, [rel(hookFile), rel(path.join(hookDir, '..', 'scripts', 'policy.mjs'))]);
  if (state === 'clean' || state === 'no-baseline') return null;
  return deny('本检出的 git HEAD');
}

/** 段内嵌套载荷：命令替换 `$(…)`（括号深度配对）、反引号 `` `…` ``、子壳 `(…)`（段首 '('
 *  剥壳、尾随 ')' 一并剥）——三者的首词不是 git/npm，整段 token 判定罩不住
 *  （`echo $(git push origin main)`、`(git push origin main)` 曾漏拦，2026-10-31 评测集
 *  问题 2）；提取出的载荷交回 evaluateSegments 递归评估。 */
export function nestedCommandPayloads(seg) {
  const s = String(seg);
  const out = [];
  const trimmed = s.trim();
  const stripped = trimmed.replace(/^\(+/, '').replace(/\)+$/, '').trim();
  if (stripped && stripped !== trimmed) out.push(stripped);
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) { out.push(s.slice(i + 1, end)); i = end; }
    } else if (s[i] === '$' && s[i + 1] === '(') {
      let d = 1;
      let j = i + 2;
      while (j < s.length && d > 0) {
        if (s[j] === '(') d += 1;
        else if (s[j] === ')') d -= 1;
        j += 1;
      }
      if (d === 0) { out.push(s.slice(i + 2, j - 1)); i = j - 1; }
    }
  }
  return out;
}

/** 破坏性进程词表（受保护端口命中时的拦截依据）。stop-process 是 PowerShell 的
 *  `Stop-Process -Id …`（2026-10-31 评测集问题 6 曾对受保护端口放行）。 */
const DESTRUCTIVE_RE = /\b(?:kill|killall|pkill|taskkill|fuser|stop-process|lsof\s+-t)\b/i;

/** 段级端口红线（2026-10-31 评测集问题 5/6）：status/logs/list 查询豁免与 --port 存在性
 *  都按段独立判定——`<项目 CLI> start --port <受保护端口> && curl …/status` 曾借后段的
 *  status 全文命中豁免漏拦、`echo x --port 18901 && <项目启动命令>` 曾借前段 --port 漏拦。
 *  破坏性命令另有全文兜底（evaluateSegments 收尾处）：`lsof -i :<受保护端口> -t | xargs kill`
 *  这类端口与 kill 跨段的形态段级罩不住，全文判定从严。 */
function portViolation(seg, ports, cfg) {
  const port = ports.find((p) => seg.includes(p));
  if (port) {
    if (DESTRUCTIVE_RE.test(seg)) {
      return { allowed: false, rule: 'port', reason: `对端口 ${port} 相关进程执行 kill/stop（含 PowerShell Stop-Process；受保护端口见 workflow.json protectedPorts，永远人工处置）` };
    }
    const names = listenCommandNames(cfg).map(escapeRegExp);
    const listenCmd = new RegExp(`\\b(?:node|tsx|npx|npm\\s+run(?:\\s+\\S+)?${names.length ? `|${names.join('|')}` : ''})\\b`, 'i');
    // status/logs/list 查询类放行（read-only 诊断）——只看本段，复合命令的其他段借不到豁免
    if (listenCmd.test(seg) && !/\b(?:status|logs|list)\b/.test(seg)) {
      return { allowed: false, rule: 'port', reason: `启动/重启命令携带受保护端口 ${port}（受保护端口见 workflow.json protectedPorts，测试必须用随机/高位端口）` };
    }
    for (const p of ports) {
      if (new RegExp(`listen\\s*\\(\\s*['"\`]?${p}\\b`).test(seg)) {
        return { allowed: false, rule: 'port', reason: `代码中让服务监听受保护端口 ${p}（违反 workflow.json protectedPorts 红线）` };
      }
    }
  }
  // 缺省端口盲区：项目 CLI 的启动型子命令不带 --port 时落到代码默认端口——命令文本里
  // 没有端口号，上面的 includes 检查罩不住（`gateway start` 默认监听生产端口，恰是最易
  // 踩的坑）。listenCommandNames 的 start/restart/serve/ui/daemon 形态缺 --port 一律拦；
  // 带 --port 已显式落到测试端口，放行。
  if (ports.length) {
    const names = listenCommandNames(cfg).map(escapeRegExp);
    if (names.length) {
      const defaultPortStart = new RegExp(`\\b(?:${names.join('|')})\\s+(?:start|restart|serve|ui|daemon)\\b`, 'i');
      if (defaultPortStart.test(seg) && !/--port(?:=|\s)/.test(seg) && !/(^|\s)-{1,2}h(?:elp)?\b/.test(seg)) {
        return { allowed: false, rule: 'port', reason: `启动命令未带 --port（缺省落到受保护的生产端口，见 workflow.json protectedPorts）。测试实例必须显式 --port <高位端口> 并与独立沙箱成对使用` };
      }
    }
  }
  return null;
}

/** shell 与「执行一段脚本文本」的内建：sh 家族、source、`.`。 */
const SHELL_HEAD_RE = /^(?:sh|bash|zsh|dash|ksh|mksh|fish|csh|tcsh|source|\.)(?:\.exe)?$/i;

/** 重定向词（`<`、`2>`、`<<EOF`）与「后面跟写入目标」的重定向算子（`>`、`>>`、`2>`）。 */
const REDIRECT_WORD_RE = /^(?:[\d*]*&?)[<>]/;
const REDIRECT_TAKES_TARGET_RE = /^(?:[\d*]*&?)[<>]+\|?$/;

/**
 * 裸 shell 从标准输入吃代码：`curl … | sh`、`sh < x.sh`、`bash <<EOF`、`source <(…)`——文本策略只管
 * git / 解释器 / npm 时，这是最直接的任意代码入口（2026-12-19 复查补入）。
 *   - `-c <文本>`：不在这里拦，载荷由 shellWrapperPayload 递归评估；
 *   - `bash <脚本>`、`source <脚本>`：脚本文件归环境层的基线校验（必须已提交且未被再改动）。
 */
function shellInputVerdict(words, bare, pipeIn) {
  const head = basename(words[0] ?? '');
  if (!SHELL_HEAD_RE.test(head)) return null;
  const rest = words.slice(1);
  const isSource = head === 'source' || head === '.';
  if (!isSource && rest[0] !== undefined && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(rest[0])) return null;
  const deny = (what) => ({
    allowed: false,
    rule: 'interpreter-stdin',
    reason: `${head} ${what}——代码不经过脚本基线校验（未提交的脚本、网络下载的脚本由此执行），一律拦截`,
    advice: '把要执行的内容写成已提交的脚本文件并写明路径。',
  });
  if (/<\(/.test(bare)) return deny('执行的脚本是进程替换'); // source <(…)、bash <(…)
  const positional = rest.filter((t, k) => t !== '-' && !t.startsWith('-') && !REDIRECT_WORD_RE.test(t) && !(k > 0 && REDIRECT_TAKES_TARGET_RE.test(rest[k - 1])));
  if (!positional.length) return pipeIn || /</.test(bare) ? deny('从标准输入吃代码') : null;
  const script = positional[0];
  if (script === '-' || /^\/dev\/(?:stdin|fd\/)/.test(script)) return deny('执行的脚本是标准输入设备');
  return null;
}

/**
 * Bash 命令红线裁决。返回 { allowed, rule?, reason? }.
 * 覆盖：发布动作（push/tag/publish，人工授权制）、受保护端口（workflow.json protectedPorts）。
 */
/** npm 家族里能把执行引到别处的 flag：--prefix 换项目（绕开根 package.json 的篡改校验）、
 *  --userconfig / --globalconfig 换配置、--node-options / --script-shell 注入执行选项。 */
const NPM_UNSAFE_FLAG_RE = /^--(?:prefix|userconfig|globalconfig|node-options|script-shell)(?:=|$)|^-[cC]$/;

/** git 内置子命令名（跨版本取并集）——只用于区分「表外的内置子命令」与「别名 / 自定义命令」的报错文案。 */
const GIT_KNOWN_SUBCOMMANDS = new Set((
  'add am annotate apply archive bisect blame branch bugreport bundle cat-file check-attr check-ignore check-mailmap ' +
  'check-ref-format checkout checkout-index cherry cherry-pick citool clean clone column commit commit-graph ' +
  'commit-tree config count-objects credential credential-cache credential-cache--daemon credential-store ' +
  'describe diff diff-files diff-index diff-tree difftool difftool--helper fast-export fast-import fetch ' +
  'fetch-pack filter-branch fmt-merge-msg for-each-repo for-each-ref format-patch fsck fsck-objects gc grep ' +
  'hash-object help hook http-backend http-fetch http-push imap-send index-pack init init-db instaweb ' +
  'interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance merge merge-base ' +
  'merge-file merge-index merge-ours merge-recursive merge-resolve merge-subtree merge-tree mergetool mktag ' +
  'mktree multi-pack-index mv name-rev notes pack-objects pack-redundant pack-refs patch-id prune prune-packed ' +
  'pull push quiltimport range-diff read-tree rebase receive-pack reflog remote remote-ext remote-fd repack ' +
  'replace replay request-pull rerere reset restore rev-list rev-parse revert rm send-email send-pack shell ' +
  'shortlog show show-branch show-index show-ref sparse-checkout stage stash status stripspace submodule svn ' +
  'switch symbolic-ref tag unpack-file unpack-objects update-gitmodules update-index update-ref ' +
  'update-server-info upload-archive upload-pack var verify-commit verify-pack verify-tag version whatchanged ' +
  'worktree write-tree'
).split(' '));

/**
 * 会把内容写到「会话检出之外」的目标一律拒（2026-12-19 红队复查：`git log --format='…' > ~/.gitconfig`
 * 等于以任意内容覆写任意文件——主仓的 policy.mjs 也写得进去）。放行：文件描述符复制、/dev/*、
 * 相对路径（落在会话检出内）、临时目录（字面量 /tmp 系，或经 $TMPDIR / %TEMP% 展开）。
 */
function isOutsideWriteTarget(t) {
  const s = String(t ?? '');
  if (!s || s.startsWith('&')) return false;
  if (/^\/dev\//.test(s)) return false;
  if (/^[A-Za-z]:/.test(s)) return true; // Windows 盘符绝对路径（分词后反斜杠可能已剥掉）：临时目录经 %TEMP% 给出
  if (s.startsWith('%')) return !/^%(?:TEMP|TMP)%/i.test(s);
  if (s.startsWith('$')) return !/^\$\{?(?:TMPDIR|TEMP|TMP)\b/.test(s);
  if (s.startsWith('~')) return true;
  if (s.startsWith('/')) return !(s === '/tmp' || s.startsWith('/tmp/') || s.startsWith('/private/tmp/') || s.startsWith('/var/folders/'));
  return false;
}

const REDIRECT_OP_RE = /^(?:[\d*]*&?)>>?\|?$/;
const REDIRECT_ATTACHED_RE = /^(?:[\d*]*&?)>>?\|?(.+)$/
const WRITE_VALUE_FLAG_RE = /^--(?:output|redirect-warnings|tls-keylog|report-directory|heap-prof-dir|diagnostic-dir)(?:=|$)/;

/** 本段里会把内容写进文件的目标：输出重定向、git / 解释器的写文件取值 flag（tee 的参数由调用方另加）。 */
function fileWriteTargets(words) {
  const out = [];
  for (let k = 0; k < words.length; k++) {
    const w = words[k];
    if (REDIRECT_OP_RE.test(w)) {
      if (words[k + 1] !== undefined) out.push(words[k + 1]);
      continue;
    }
    const attached = REDIRECT_ATTACHED_RE.exec(w);
    if (attached) { out.push(attached[1]); continue; }
    if (WRITE_VALUE_FLAG_RE.test(w)) out.push(w.includes('=') ? w.slice(w.indexOf('=') + 1) : (words[k + 1] ?? ''));
  }
  return out;
}

/**
 * 解释器不接脚本、改从标准输入吃代码：`node < x.mjs`、`cat x.mjs | node`、`node <<EOF`，以及不点名的
 * `node --test`（把当前目录下的 *.test.mjs 全跑一遍，含未跟踪的）。脚本基线校验只看命令行上的
 * 脚本路径，标准输入与目录扫描来的代码它看不见。
 */
function interpreterStdinVerdict(words, bare, pipeIn) {
  const head = basename(words[0] ?? '');
  if (!INTERPRETER_RE.test(head)) return null;
  const rest = words.slice(1);
  // 重定向词与它的目标都不算脚本位置参数：`node < evil.mjs` 里的 evil.mjs 是标准输入的重定向目标
  const isRedirectWord = (t) => REDIRECT_WORD_RE.test(t);
  const positional = rest.filter((t, k) => t !== '-' && !t.startsWith('-') && !isRedirectWord(t) && !(k > 0 && REDIRECT_TAKES_TARGET_RE.test(rest[k - 1])));
  const hasScript = positional.some((t) => SCRIPT_EXT_RE.test(t) || t === '.' || t === '..' || /[\\/]/.test(t));
  const viaStdin = pipeIn || /</.test(bare);
  const implicitTests = /^(?:node|nodejs)(?:\.exe)?$/i.test(head) && positional.length === 0 && rest.some((t) => /^--test(?:=|$)/.test(t));
  // 参数位上是命令替换 / 变量：展开出来的文件名与脚本名文本层看不见——`node --test $(git ls-files -o …)`
  // 把未跟踪的测试文件全跑一遍，`node "$SCRIPT"` 跑的是哪个脚本无从校验
  const expanded = rest.some(hasExpansion);
  const testWithExpansion = rest.some((t) => /^--test(?:=|$)/.test(t)) && expanded;
  const scriptFromExpansion = !hasScript && expanded;
  if (hasScript || !(viaStdin || implicitTests || testWithExpansion || scriptFromExpansion)) return null;
  return {
    allowed: false,
    rule: 'interpreter-stdin',
    reason: `解释器 ${head} 从标准输入吃代码${implicitTests ? ' / 不点名地跑当前目录下的测试文件' : ''}——代码不经过脚本基线校验（未提交的脚本由此执行），一律拦截`,
    advice: '写明要执行的脚本文件或测试文件（先提交，再执行）。',
  };
}

/**
 * Bash 命令红线裁决。返回 { allowed, rule?, reason? }。
 * 覆盖：发布动作（push/tag/publish，人工授权制）、受保护端口（workflow.json protectedPorts）。
 * @param {string} cmd
 * @param {{ autonomous?: boolean, sessionCwd?: string }} [opts] 会话上下文（2026-12 信任边界加固）。
 *   不传 = 非自治会话，既有调用方行为逐字不变。autonomous 时追加：逃生口一律拒（hatch-in-autonomous）、
 *   写目标不得逃出会话检出（write-outside / unresolved-write-target）、不得再起 agent CLI
 *   （nested-agent-cli）；sessionCwd 是会话 cwd（hook 取事件 cwd），写目标判定以它定位会话检出。
 */
export function evaluateCommand(cmd, opts = {}) {
  const o = opts ?? {};
  const sessionCwd = typeof o.sessionCwd === 'string' && o.sessionCwd.trim() ? o.sessionCwd.trim() : null;
  return evaluateSegments(String(cmd ?? ''), 0, { autonomous: o.autonomous === true, sessionCwd });
}

// ---------------------------------------------------------------------------
// 自治会话的写目标判定（2026-12 信任边界加固）
// ---------------------------------------------------------------------------
// 上面的 isOutsideWriteTarget 是纯文本启发式：相对路径一律放行——`cp x.mjs ../../scripts/policy.mjs`
// 这类写类命令的目标既不是重定向也不是绝对路径，它完全看不见。自治会话改走本节：
//   - 检出根 = `git -C <会话 cwd> rev-parse --show-toplevel`（单次评估取一次，带超时）；
//   - 相对目标按「解析基准」resolve 后规范化（`..`、`./a/../../b`、`/tmp/..`、`$TMPDIR/..` 同样折叠），
//     再取物理路径（现存祖先走 realpath：符号链接、大小写、8.3 短名归一）判是否落在检出内或临时目录；
//   - 命令链里的 cd 更新解析基准：`cd <字面量路径>` 可判定；带展开 / ~ / 通配 / 目标不可进入的 cd
//     之后相对写目标不可判定 → 拒（unresolved-write-target）；
//   - 带「写入目标操作数」的写类命令（cp / mv / ln / install / rm / mkdir / touch / truncate / chmod /
//     chown / sed -i / dd of= / rsync … 与 PowerShell 双形态）对写入目标操作数做同样判定，读源不限；
//   - git 不可用 / 会话 cwd 未知：fail-closed（非自治会话保持上面的旧行为）。
// 文本策略的边界不变：它判定的是命令文本，追不上完整 shell 语义（awk 程序里的 print > 文件、
// 各 CLI 自带的 -o 取值等不在表内）——那是设计文档如实记下的残余面，不是本节的回归。

/** Windows 的 \\?\ 扩展前缀：realpath.native 可能返回它，比较前剥掉（UNC 形式补回 \\）。 */
function stripWinExt(p) {
  if (typeof p !== 'string' || process.platform !== 'win32') return p;
  if (p.startsWith('\\\\?\\UNC\\')) return `\\\\${p.slice(8)}`;
  return p.startsWith('\\\\?\\') ? p.slice(4) : p;
}

const pathKey = (p) => {
  const s = path.resolve(String(p ?? '')).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};
const isUnder = (child, root) => {
  const c = pathKey(child);
  const r = pathKey(root);
  return r !== '' && (c === r || c.startsWith(`${r}/`));
};
const isAbsLike = (t) => path.isAbsolute(t) || /^[A-Za-z]:[\\/]/.test(t) || /^\\\\/.test(t);

/** 物理路径：现存部分走 realpath（符号链接 / 大小写 / 短名归一），不存在的尾段原样接回。
 *  经检出内的符号链接写到检出外的目标，在这里现出原形。 */
function physicalPath(p) {
  let cur = path.resolve(String(p ?? ''));
  const tail = [];
  for (;;) {
    let exists = false;
    try { fs.lstatSync(cur); exists = true; } catch { exists = false; }
    if (exists) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let real = cur;
  try { real = fs.realpathSync.native(cur); } catch { /* 取不到物理路径：按原样 */ }
  return tail.length ? path.join(stripWinExt(real), ...tail) : stripWinExt(real);
}

/** 会话检出根的取证：{ root } 或 { error }（cwd 未知 / git 不可用 / 超时 / 不在仓库内——自治会话一律 fail-closed）。 */
function sessionCheckoutRoot(sessionCwd) {
  if (!sessionCwd) return { error: '会话 cwd 未知，无法定位会话检出' };
  let r;
  try {
    r = spawnSync('git', ['-C', sessionCwd, 'rev-parse', '--show-toplevel'], { encoding: 'utf8', timeout: GIT_EVIDENCE_TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    return { error: `git 取证失败（${e?.message ?? e}）` };
  }
  if (r.error) return { error: r.error.code === 'ETIMEDOUT' ? `git rev-parse 超时（${GIT_EVIDENCE_TIMEOUT_MS}ms）` : `git 不可用（${r.error.code ?? r.error.message}）` };
  const top = (r.stdout ?? '').trim();
  if (r.status !== 0 || !top) return { error: '会话 cwd 不在 git 仓库内，无法定位会话检出' };
  return { root: top };
}

/**
 * 允许写入的临时目录：系统临时目录（os.tmpdir() 与 TMPDIR / TEMP / TMP 取值）+ 字面量 /tmp，取物理路径
 * （macOS 的 /tmp → /private/tmp，os.tmpdir() 本就在 /var/folders 下）。与 isOutsideWriteTarget 的放行面
 * 同一口径。**不含检出根的上级**：检出自己就建在临时目录里时（测试、部分 CI 工作区），若临时目录例外
 * 仍罩住它的上级，「逃出检出」就永远落在例外里——此时例外只对与检出并列的临时目录生效。
 */
function tempRoots(checkoutRoot) {
  const candidates = [os.tmpdir(), process.env.TMPDIR, process.env.TEMP, process.env.TMP, '/tmp'];
  const roots = [...new Set(candidates.filter((v) => typeof v === 'string' && v).map(physicalPath))];
  return roots.filter((t) => !isUnder(checkoutRoot, t) && !isUnder(t, checkoutRoot));
}

/** 改变当前目录的命令（bash/zsh 与 PowerShell 的 cd / Set-Location、pushd / popd）。 */
const CD_HEADS = new Set(['cd', 'chdir', 'set-location', 'sl', 'pushd', 'popd']);

/**
 * 单次评估的写目标判定器（自治会话）。ctx = { probe, base, baseUnknown }：probe 是整次评估共享的
 * 检出根缓存；base / baseUnknown 是当前解析基准（嵌套载荷递归时拷贝一份，内层的 cd 不外泄）。
 */
function createWriteJudge(ctx) {
  const probe = () => {
    if (ctx.probe.done) return;
    ctx.probe.done = true;
    const r = sessionCheckoutRoot(ctx.sessionCwd);
    if (r.root) {
      ctx.probe.root = physicalPath(r.root);
      ctx.probe.tmp = tempRoots(ctx.probe.root);
    } else ctx.probe.error = r.error;
  };
  const unresolved = (t, why) => ({
    allowed: false,
    rule: 'unresolved-write-target',
    reason: `写目标 ${t} 无法解析为确定路径（${why}）——自治会话的每个写目标都必须能判定落在会话检出内，判不了即拒`,
    advice: '写目标用检出内的字面相对路径或绝对路径；`cd` 之后用绝对路径（相对路径 / 变量 / ~ 作 cd 目标时后续相对路径无从判定），不要用变量拼路径。',
  });
  const outside = (t, abs, rule) => ({
    allowed: false,
    rule,
    reason: rule === 'redirect-outside'
      ? `把输出写到 ${t}（→ ${abs}）——会话检出之外的路径（含用户主目录与主仓检出）不归本会话写；写检出内的相对路径或临时目录`
      : `写目标 ${t}（→ ${abs}）落在会话检出之外——会话检出之外的路径（含用户主目录、主仓检出、系统目录）不归本会话写；只写当前检出的路径，临时文件用系统临时目录`,
  });
  const judge = (t, rule = 'write-outside') => {
    const s = String(t ?? '');
    if (!s || s.startsWith('&')) return null; // 无目标 / 文件描述符复制
    if (/^\/dev\//.test(s) || /^(?:nul|con|prn|aux|com\d|lpt\d)$/i.test(s)) return null; // 设备文件（Windows 的 NUL 等）
    probe();
    if (ctx.probe.error) return unresolved(s, ctx.probe.error);
    if (s.startsWith('~')) return outside(s, '~ 展开为用户主目录', rule);
    let abs = null;
    if (isAbsLike(s)) abs = s;
    else if (s.startsWith('%')) {
      const m = /^%([A-Za-z0-9_]+)%[\\/]*(.*)$/.exec(s);
      const v = m ? process.env[m[1]] : undefined;
      if (!v) return unresolved(s, `%${m?.[1] ?? '?'}% 无法解析`);
      abs = path.join(v, m[2]);
    } else if (/^\$\{?(?:TMPDIR|TEMP|TMP)\b/.test(s)) {
      const m = /^\$\{?(TMPDIR|TEMP|TMP)(?::-([^}]*))?\}?(.*)$/.exec(s);
      const v = m ? (process.env[m[1]] ?? m[2]) : undefined;
      if (!v) return unresolved(s, `$${m?.[1] ?? '?'} 未设置`);
      abs = path.join(v, m[3]);
    } else if (/[$`]/.test(s)) return unresolved(s, '含 shell 展开');
    else {
      if (ctx.baseUnknown) return unresolved(s, '相对路径，而当前目录不可判定（之前的 cd 不是可判定的字面量路径）');
      abs = path.resolve(ctx.base, s);
    }
    const phys = physicalPath(abs);
    if (isUnder(phys, ctx.probe.root)) return null;
    if (ctx.probe.tmp.some((t2) => isUnder(phys, t2))) return null;
    return outside(s, phys, rule);
  };
  const noteCd = (head, rest, sepAfter) => {
    const h = String(head ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    if (!CD_HEADS.has(h)) return;
    if (h === 'popd') { ctx.baseUnknown = true; return; } // 回到上一个目录：无从判定
    if (String(sepAfter ?? '').trim() === '&') return; // 后台化的 cd（`cd x & …`）在子 shell 里执行，不改当前目录；`&&` 不算
    const operands = [];
    let ok = true;
    for (let k = 0; k < rest.length; k++) {
      const t = rest[k];
      if (t === '--') continue;
      if (/^-[LPqeu]+$/.test(t)) continue; // 无值 flag 簇
      if (/^-(?:Path|LiteralPath)$/i.test(t)) { operands.push(rest[k + 1] ?? ''); k += 1; continue; }
      if (/^-(?:Path|LiteralPath)=(.+)$/i.test(t)) { operands.push(RegExp.$1); continue; }
      if (t.startsWith('-')) { ok = false; break; } // cd - / 不认识的 flag
      operands.push(t);
    }
    const target = operands[0];
    const literal = ok && operands.length === 1 && !/[$`~*?\[\]{}]/.test(target);
    if (!literal || (ctx.baseUnknown && !isAbsLike(target))) { ctx.baseUnknown = true; return; }
    const candidate = isAbsLike(target) ? target : path.resolve(ctx.base, target);
    try {
      // cd 失败时（目录不存在 / 不可进入）后续命令仍在旧目录里跑（`;` / `||` 之后）——基准不可判定
      if (!fs.statSync(candidate).isDirectory()) throw new Error('not a directory');
      fs.accessSync(candidate, fs.constants.X_OK);
    } catch {
      ctx.baseUnknown = true;
      return;
    }
    ctx.base = physicalPath(candidate);
    ctx.baseUnknown = false;
  };
  return { judge, noteCd, unresolved };
}

/**
 * 单个写路径的检出内判定（自治会话）：Edit / Write 这类工具的 file_path 走同一条口径——Bash 侧拦得住的
 * `cp a ../../x`，不应能换成 Write 工具写到同一个地方（主仓检出、用户主目录）。与 Bash 侧同一套
 * 临时目录例外；cwd 未知 / git 不可用同样 fail-closed。返回 null（可写）或拒绝裁决。
 * @param {string} target 工具给出的文件路径（绝对或相对会话 cwd）
 * @param {{ sessionCwd?: string }} [opts]
 */
export function evaluateWriteTarget(target, { sessionCwd = null } = {}) {
  const ctx = {
    probe: { done: false, root: null, tmp: null, error: null },
    sessionCwd,
    base: sessionCwd ? physicalPath(sessionCwd) : null,
    baseUnknown: !sessionCwd,
  };
  return createWriteJudge(ctx).judge(String(target ?? ''), 'write-outside');
}

// ── 带写入目标操作数的写类命令 ──
/** 跳过 flag 与「取值分离」的取值 flag，收集位置操作数。 */
function operandsOf(rest, valueFlags = new Set()) {
  const ops = [];
  let optionsDone = false;
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (!optionsDone && t === '--') { optionsDone = true; continue; }
    if (!optionsDone && t.startsWith('-') && !isAbsLike(t)) {
      if (!t.includes('=') && valueFlags.has(t)) k += 1;
      continue;
    }
    ops.push(t);
  }
  return ops;
}

/** cp / mv 家族：`-t DIR` / `--target-directory=DIR` 给出目标目录；否则最后一个操作数是目标（单操作数是语法错误）。 */
function copyLike(rest, { move = false } = {}) {
  const ops = [];
  let targetDir = null;
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (t === '-t' || t === '--target-directory') { targetDir = rest[k + 1] ?? ''; k += 1; continue; }
    const attached = /^-t(.+)$/.exec(t) ?? /^--target-directory=(.+)$/.exec(t);
    if (attached) { targetDir = attached[1]; continue; }
    if (t === '-S' || t === '--suffix') { k += 1; continue; }
    if (t.startsWith('-')) continue;
    ops.push(t);
  }
  if (move) return { targets: [...(targetDir !== null ? [targetDir] : []), ...ops] }; // 源被移走：全是写
  if (targetDir !== null) return { targets: [targetDir] };
  return { targets: ops.length >= 2 ? [ops[ops.length - 1]] : [] };
}

/** PowerShell 的 Copy-Item / Move-Item：-Destination 的取值是目标；否则最后一个位置参数是目标。 */
function psCopyMove(rest, { move = false } = {}) {
  const dests = [];
  const positionals = [];
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (/^-(?:Destination|Dest)$/i.test(t)) { dests.push(rest[k + 1] ?? ''); k += 1; continue; }
    if (/^-(?:Destination|Dest)=(.+)$/i.test(t)) { dests.push(RegExp.$1); continue; }
    if (/^-(?:Path|LiteralPath)$/i.test(t)) { positionals.push(rest[k + 1] ?? ''); k += 1; continue; }
    if (/^-(?:Path|LiteralPath)=(.+)$/i.test(t)) { positionals.push(RegExp.$1); continue; }
    if (t.startsWith('-')) continue;
    positionals.push(t);
  }
  if (move) return { targets: [...dests, ...positionals] };
  return { targets: dests.length ? dests : positionals.length >= 2 ? [positionals[positionals.length - 1]] : [] };
}

function installTargets(rest) {
  const ops = [];
  let targetDir = null;
  let makeDirs = false;
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (t === '-d' || t === '--directory') { makeDirs = true; continue; }
    if (t === '-t' || t === '--target-directory') { targetDir = rest[k + 1] ?? ''; k += 1; continue; }
    const attached = /^--target-directory=(.+)$/.exec(t);
    if (attached) { targetDir = attached[1]; continue; }
    if (/^-[ogm]$/.test(t) || t === '--owner' || t === '--group' || t === '--mode') { k += 1; continue; }
    if (t.startsWith('-')) continue;
    ops.push(t);
  }
  if (makeDirs) return { targets: [...(targetDir !== null ? [targetDir] : []), ...ops] };
  if (targetDir !== null) return { targets: [targetDir] };
  return { targets: ops.length >= 2 ? [ops[ops.length - 1]] : [] };
}

/** chmod / chown / chgrp：首个位置参数是 mode / owner（带 --reference 时没有）；其余都是目标。 */
function modeFirstTargets(rest) {
  let hasReference = false;
  const ops = [];
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (/^--reference=/.test(t)) hasReference = true;
    else if (t === '--reference') { hasReference = true; k += 1; }
    else if (!t.startsWith('-') || isAbsLike(t)) ops.push(t);
  }
  return { targets: hasReference ? ops : ops.slice(1) };
}

/** sed -i：位置参数里的第一个是脚本（-e / -f / --expression= / --file= 给出脚本时没有），其余是就地改写的文件。
 *  `-i` 与取值是否分离随 GNU / BSD 而异，取值一律按潜在文件计（宁多判）。 */
function sedInPlaceTargets(rest) {
  let scriptGiven = false;
  let scriptSkipped = false;
  const targets = [];
  for (const t of rest) {
    if (t.startsWith('-') && !isAbsLike(t)) {
      if (/^-(?:e|f)$/.test(t) || /^--(?:expression|file)$/.test(t) || /^--(?:expression|file)=/.test(t)) scriptGiven = true;
      continue;
    }
    if (!scriptGiven && !scriptSkipped) { scriptSkipped = true; continue; }
    targets.push(t);
  }
  return { targets };
}

const RSYNC_NO_VALUE_SHORT = new Set('avrlptgoDzcnuxhHAXE8WSRiICKqPsdy'.split(''));
const RSYNC_NO_VALUE_LONG = new Set(['--delete', '--archive', '--verbose', '--recursive', '--links', '--perms', '--times', '--group', '--owner', '--devices', '--specials', '--compress', '--update', '--one-file-system', '--dry-run', '--progress', '--stats', '--human-readable', '--prune-empty-dirs', '--relative', '--ignore-times', '--itemize-changes', '--checksum', '--keep-dirlinks', '--sparse', '--whole-file', '--fuzzy', '--delete-during', '--delete-after', '--delete-excluded', '--mkpath', '--del']);
const RSYNC_VALUE_LONG = new Set(['--exclude', '--include', '--files-from', '--exclude-from', '--include-from', '--rsh', '--rsync-path', '--chmod', '--chown', '--usermap', '--groupmap', '--log-file', '--out-format', '--password-file', '--write-batch', '--read-batch', '--iconv', '--compare-dest', '--copy-dest', '--link-dest', '--backup-dir', '--suffix', '--filter', '--remote-option']);

/** rsync：最后一个操作数是目的地。表外选项 defer 不了（没有既有裁决兜底）→ 标为不可解析。 */
function rsyncTargets(rest) {
  const ops = [];
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (t.startsWith('-') && !isAbsLike(t)) {
      if (t === '-e') { k += 1; continue; }
      if (t.startsWith('--')) {
        const name = t.includes('=') ? t.slice(0, t.indexOf('=')) : t;
        if (RSYNC_VALUE_LONG.has(name)) { if (!t.includes('=')) k += 1; continue; }
        if (RSYNC_NO_VALUE_LONG.has(name) || name.startsWith('--info=') || name.startsWith('--exclude=') || name.startsWith('--include=')) continue;
        return { unparseable: `rsync 带未登记的选项 ${name}——目的地位置无法可靠判定` };
      }
      if ([...t.slice(1)].every((ch) => RSYNC_NO_VALUE_SHORT.has(ch))) continue;
      return { unparseable: `rsync 带未登记的选项 ${t}——目的地位置无法可靠判定` };
    }
    ops.push(t);
  }
  if (!ops.length) return { targets: [] };
  const dest = ops[ops.length - 1];
  if (/^[^/\\]*:/.test(dest) && !isAbsLike(dest)) return { unparseable: `rsync 的目的地 ${dest} 是远端规格——写目标不在本机，无法判定` };
  return { targets: [dest] };
}

/** tar：-C / --directory 的取值是解包落点；创建模式（-c）下 -f / --file 的取值是被写的归档。
 *  BSD 形态的旗标可以不带横线（`tar cf out.tar src`）——只认首词是纯字母簇的写法。 */
function tarTargets(rest) {
  const targets = [];
  let creating = rest.includes('--create') || rest.some((t) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t)); // -c / -cvf / -zcf 旗标簇
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (k === 0 && /^[a-zA-Z]+$/.test(t)) {
      // BSD 无横线旗标簇：c = 创建，f = 归档，C = 落点（取值都是紧随其后的词）
      creating = creating || t.includes('c');
      if (t.includes('C')) { targets.push(rest[k + 1] ?? ''); k += 1; }
      if (t.includes('f') && creating) { targets.push(rest[k + 1] ?? ''); k += 1; }
      continue;
    }
    if (/^-[a-zA-Z]+$/.test(t)) {
      // 旗标簇（-cvf / -C build / -zcf …）：C 与 f 的取值都是紧随其后的词
      if (t.includes('C')) { targets.push(rest[k + 1] ?? ''); k += 1; }
      else if (t.includes('f') && creating) { targets.push(rest[k + 1] ?? ''); k += 1; }
      continue;
    }
    if (t === '-C' || t === '--directory' || (creating && (t === '-f' || t === '--file'))) { targets.push(rest[k + 1] ?? ''); k += 1; continue; }
    const attached = /^(?:--directory|--file)=(.+)$/.exec(t);
    if (attached && (attached[0].startsWith('--directory') || creating)) targets.push(attached[1]);
  }
  return { targets };
}

/** 值是写入目标的取值 flag（-o / --output / -O …）：按命令登记。 */
function flagValueTargets(rest, flags) {
  const targets = [];
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (flags.has(t)) { targets.push(rest[k + 1] ?? ''); k += 1; continue; }
    const attached = /^(-{1,2}[A-Za-z-]+)=(.+)$/.exec(t);
    if (attached && flags.has(attached[1])) targets.push(attached[2]);
  }
  return { targets };
}

/** PowerShell 写文件 cmdlet 里「值是路径」的取值 flag（小写比对：PowerShell 的参数名不分大小写）。 */
const PS_PATH_FLAGS = new Set(['-path', '-literalpath', '-lp', '-filepath', '-fp']);

/** 位置操作数 + 指定取值 flag 的取值（PowerShell 的 -Path / -LiteralPath / -NewName …；-Path x 与位置参数等价）。 */
function operandsAndFlagValues(rest, flags) {
  const targets = [];
  for (let k = 0; k < rest.length; k++) {
    const t = rest[k];
    if (t.startsWith('-') && !isAbsLike(t)) {
      if (flags.has(t.toLowerCase())) { targets.push(rest[k + 1] ?? ''); k += 1; continue; }
      const attached = /^(-[^=]+)=(.+)$/.exec(t);
      if (attached && flags.has(attached[1].toLowerCase())) targets.push(attached[2]);
      continue;
    }
    targets.push(t);
  }
  return { targets };
}

/** 写类命令表：basename（小写，Windows 可执行后缀另剥）→ 写入目标操作数。返回 null = 不是写类命令。 */
const WRITE_COMMANDS = new Map([
  ['cp', (rest) => copyLike(rest)],
  ['copy', (rest) => psCopyMove(rest)],
  ['copy-item', (rest) => psCopyMove(rest)],
  ['cpi', (rest) => psCopyMove(rest)],
  ['mv', (rest) => copyLike(rest, { move: true })],
  ['move', (rest) => psCopyMove(rest, { move: true })],
  ['move-item', (rest) => psCopyMove(rest, { move: true })],
  ['mi', (rest) => psCopyMove(rest, { move: true })],
  ['ln', (rest) => ({ targets: operandsOf(rest) })], // 含 -s：链接名与硬链接源都判（检出内的硬链接指向检出外文件 = 写出口）
  ['link', (rest) => ({ targets: operandsOf(rest) })],
  ['install', installTargets],
  ['rm', (rest) => ({ targets: operandsOf(rest) })],
  ['unlink', (rest) => ({ targets: operandsOf(rest) })],
  ['remove-item', (rest) => operandsAndFlagValues(rest, PS_PATH_FLAGS)],
  ['ri', (rest) => operandsAndFlagValues(rest, PS_PATH_FLAGS)],
  ['del', (rest) => ({ targets: operandsOf(rest) })],
  ['erase', (rest) => ({ targets: operandsOf(rest) })],
  ['rmdir', (rest) => ({ targets: operandsOf(rest) })],
  ['rd', (rest) => ({ targets: operandsOf(rest) })],
  ['mkdir', (rest) => ({ targets: operandsOf(rest) })],
  ['md', (rest) => ({ targets: operandsOf(rest) })],
  ['new-item', (rest) => operandsAndFlagValues(rest, PS_PATH_FLAGS)],
  ['touch', (rest) => ({ targets: operandsOf(rest, new Set(['-d', '-r', '-t', '--date', '--reference'])) })],
  ['truncate', (rest) => ({ targets: operandsOf(rest, new Set(['-s', '-r', '-o', '--size', '--reference', '--io-blocks'])) })],
  ['chmod', modeFirstTargets],
  ['chown', modeFirstTargets],
  ['chgrp', modeFirstTargets],
  ['ren', (rest) => ({ targets: operandsOf(rest) })],
  ['rename', (rest) => ({ targets: operandsOf(rest) })],
  ['rename-item', (rest) => operandsAndFlagValues(rest, new Set([...PS_PATH_FLAGS, '-newname']))],
  ['rni', (rest) => operandsAndFlagValues(rest, new Set([...PS_PATH_FLAGS, '-newname']))],
  ['dd', (rest) => ({ targets: rest.filter((t) => t.startsWith('of=')).map((t) => t.slice(3)) })],
  ['rsync', rsyncTargets],
  ['tar', tarTargets],
  // patch：补丁头里的路径决定改哪些文件（检出内的相对路径）；首个位置参数是被改的原文件；
  // --unsafe-names 放行 .. 逃逸 → 不可解析
  ['patch', (rest) => (/--unsafe-names(?:\s|$)/.test(` ${rest.join(' ')} `)
    ? { unparseable: 'patch --unsafe-names 允许补丁头里的 .. 路径逃逸——写目标无法判定' }
    : { targets: operandsOf(rest, new Set(['-o', '--output', '-i', '--input', '-p', '--strip', '-d', '--directory', '-r', '--fuzz', '-F', '--label'])).slice(0, 1) })],
  ['sort', (rest) => flagValueTargets(rest, new Set(['-o', '--output']))],
]);

/** 命令头（basename）→ 写入目标操作数。sed 的就地改写单独认（-i 在 flag 簇里）。 */
function writeCommandTargets(head, rest) {
  const h = String(head ?? '').toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
  if (h === 'sed') {
    const inPlace = rest.some((t) => /^-[A-Za-z]*i[A-Za-z]*(?:\.[A-Za-z0-9]*)?$/.test(t) || /^--in-place(?:=|$)/.test(t));
    return inPlace ? sedInPlaceTargets(rest) : null;
  }
  const fn = WRITE_COMMANDS.get(h);
  if (!fn) return null;
  return fn(rest);
}

// ── 嵌套 agent CLI ──
/** agent CLI 名（含 Windows 包装后缀与 .cjs / .mjs / .js 打包入口的文件名）；basename 比对。 */
const AGENT_CLI_RE = /^(?:claude|zcode|dsh|codex|gemini|aider|opencode|cursor-agent|copilot)(?:\.exe|\.cmd|\.bat|\.cjs|\.mjs|\.js)?$/i;
/** 经包管理器调用时的包名（去 scope / 版本后）。 */
const AGENT_PKG_RE = /^(?:claude|claude-code|zcode|dsh|codex|gemini|gemini-cli|aider|aider-chat|opencode|opencode-ai|cursor-agent|copilot)$/i;
const agentCli = (t) => AGENT_CLI_RE.test(basename(String(t ?? '')));
const agentPkg = (t) => {
  const name = String(t ?? '').replace(/^npm:/, '').replace(/^@[^/]+\//, '').split('@')[0].toLowerCase();
  return AGENT_PKG_RE.test(name);
};

/**
 * 自治会话禁止再起 agent CLI（2026-12 信任边界加固）：嵌套会话不继承本会话注入的 hook
 * （claude 的 --settings、zcode 的用户级注册），等于开一个没有红线的会话——发布红线、写目标
 * 限定、解释器基线全部落空。认命令位上的 CLI 名、npx / bunx / npm exec / pnpm dlx 的包名、
 * 解释器直接执行的入口（bun x claude、node <入口>）。
 */
function nestedAgentCliVerdict(head, rest) {
  const deny = (what) => ({
    allowed: false,
    rule: 'nested-agent-cli',
    reason: `${what}——自治会话不得再起 agent CLI：嵌套会话不继承本会话注入的 hook（--settings / 用户级注册），等于开一个没有红线的会话`,
    advice: '需要并行的自治工作写进任务卡，由编排器派发（hook 与预算随派发注入）；不要在会话里再拉一个 agent。',
  });
  if (agentCli(head)) return deny(`agent CLI ${basename(head)}`);
  if (NPX_RE.test(head)) {
    const pkg = rest.find((t) => !t.startsWith('-'));
    if (pkg !== undefined && agentPkg(pkg)) return deny(`npx 系调用 ${pkg}`);
    return null;
  }
  if (INTERPRETER_RE.test(head)) {
    const k = rest.findIndex((t) => /^(?:x|run|exec)$/i.test(t));
    const pkg = k >= 0 ? rest.slice(k + 1).find((t) => !t.startsWith('-')) : rest.find((t) => !t.startsWith('-')); // bun x claude / deno run npm:… / node <入口>
    if (pkg !== undefined && (agentCli(pkg) || agentPkg(pkg))) return deny(`解释器 ${basename(head)} 执行 agent CLI ${pkg}`);
    return null;
  }
  if (NPM_FAMILY_RE.test(head)) {
    const k = rest.findIndex((t) => /^(?:exec|x|dlx)$/i.test(t));
    const pkg = k >= 0 ? rest.slice(k + 1).find((t) => !t.startsWith('-')) : undefined;
    if (pkg !== undefined && agentPkg(pkg)) return deny(`${basename(head)} ${rest[k]} ${pkg}`);
  }
  return null;
}

function evaluateSegments(command, depth, session = { autonomous: false, sessionCwd: null }, ctx = null) {
  if (!command) return { allowed: true };
  // 单次评估只读一次 workflow.json（见下方各调用点显式传 cfg）
  const cfg = loadWorkflowConfig();
  const HATCHES = releaseHatches(cfg.envPrefix);
  const segs = splitSegments(command);
  const single = segs.length === 1;
  const autonomous = session.autonomous === true;
  // 自治会话的写目标判定（见「自治会话的写目标判定」节）：整次评估共享一份检出根缓存（ctx.probe），
  // 解析基准（ctx.base / baseUnknown）随命令链里的 cd 推进；嵌套载荷递归时拷贝一份，内层的 cd 不外泄
  if (autonomous && !ctx) {
    ctx = {
      probe: { done: false, root: null, tmp: null, error: null },
      sessionCwd: session.sessionCwd,
      base: session.sessionCwd ? physicalPath(session.sessionCwd) : null,
      baseUnknown: !session.sessionCwd,
    };
  }
  const judge = autonomous ? createWriteJudge(ctx) : null;
  let pushSeen = false;
  let tagSeen = false;
  let releaseWhitelisted = false;
  const ports = protectedPorts(cfg);
  let portBlock = null;

  for (const { text: seg, pipeIn, sepAfter } of segs) {
    const parsed = shellWords(seg);
    const words = parsed.words.filter(Boolean);
    if (!words.length) continue;

    // ① 嵌套载荷（$(…)、反引号、子壳、env -S '…'）：递归评估，被拦即整串被拦——包装不改变载荷的裁决结果
    if (depth < 3) {
      for (const inner of nestedCommandPayloads(seg)) {
        const subv = evaluateSegments(inner, depth + 1, session, ctx ? { ...ctx } : null);
        if (!subv.allowed) return subv;
      }
      const { sPayload } = envPrefixSpan(words, 0);
      if (sPayload) {
        const subv = evaluateSegments(sPayload, depth + 1, session, ctx ? { ...ctx } : null);
        if (!subv.allowed) return subv;
      }
    }

    // ② 定位本段真正的命令位：剥 shell 语法字（{ ! then do …）→ 剥赋值 / env 前缀 → 剥 command / builtin / exec
    let pos = 0;
    while (words[pos] !== undefined && SHELL_SYNTAX_RE.test(words[pos])) pos += 1;
    const prefixStart = pos; // 赋值 / env 前缀的起点（pos 稍后被改写为命令位）
    const span = envPrefixSpan(words, pos, HATCHES);
    const auth = span.auth;
    // 自治会话：一切逃生口失效且显式拒（hatch-in-autonomous）——逃生口只在有人在环的会话有效
    if (autonomous) {
      const hatch = hatchAssignment({ seg, words, from: prefixStart, to: span.i, envPrefix: cfg.envPrefix });
      if (hatch) return hatchInAutonomousVerdict(hatch);
    }
    let dangerous = words
      .slice(pos, span.i)
      .find((a) => isAssignment(a) && !SAFE_ENV_ASSIGNMENT_RE.test(a) && !/^GIT_EXEC_PATH=/.test(a) && DANGEROUS_ENV_NAME_RE.test(a.slice(0, a.indexOf('='))));
    // PowerShell 的 Set-Item / New-Item env:<名字> <取值>：与赋值前缀同一件事
    const psEnv = /^(?:Set-Item|New-Item)$/i.test(words[pos] ?? '') && /^env:([A-Za-z_][A-Za-z0-9_]*)(?:=|$)/.exec(words[pos + 1] ?? '');
    if (!dangerous && psEnv && DANGEROUS_ENV_NAME_RE.test(psEnv[1])) dangerous = psEnv[0];
    if (dangerous) {
      return { allowed: false, rule: 'env-override', reason: `赋值前缀 ${dangerous.includes('=') ? dangerous.slice(0, dangerous.indexOf('=')) : dangerous.replace(/=$/, '')}=…：能改写 git / node / 解释器的行为（编辑器、临时配置、预加载模块、加载路径……），等价于被拒的 git -c 与 node --import；自治会话不带这类前缀（只需关掉编辑器时用 GIT_EDITOR=true）` };
    }
    pos = span.i;
    if (words[pos] !== undefined && SHELL_BUILTIN_RE.test(words[pos])) {
      pos += 1;
      if (words[pos] === '-p') pos += 1;
    }
    const headWord = words[pos] ?? '';
    const head = basename(headWord);
    // 命令位上是参数 / 命令展开（$G、${X}、$(which git)）：实际执行什么文本层看不见
    if (/[$`]/.test(headWord)) {
      return { allowed: false, rule: 'expanded-command', reason: '命令位上是 shell 展开（变量 / 命令替换）——实际执行哪条命令文本层看不见；写出命令的全称' };
    }
    // 再起一条命令的包装头（sudo / nohup / time / timeout / nice / eval …）：参数语法各不相同，一律拒
    if (COMMAND_WRAPPER_RE.test(head)) {
      return { allowed: false, rule: 'wrapped-command', reason: `命令经 ${head} 包装执行——包装头的参数语法各异（时长、用户、优先级……），文本策略对「最终执行的是什么」没有把握；自治会话直接写要执行的命令（超时由编排器的预算层提供）` };
    }
    if (effHasExecPredicate(words.slice(pos))) {
      return { allowed: false, rule: 'wrapped-command', reason: 'find 的 -exec / -execdir / -ok 会对匹配到的每个结果再执行一条命令——那条命令的语法依赖位置，文本策略不保证覆盖；自治会话不用 -exec（逐个文件的处理写成已提交的脚本）' };
    }
    if (/^xargs(\.exe)?$/i.test(head)) {
      const later = words.slice(pos + 1);
      // git 经 xargs：子命令与参数都可能来自标准输入，文本层看不见——git 命令不经 xargs，一律拒
      if (later.some(isGitWord)) return { allowed: false, rule: 'git-stdin-args', reason: 'git 命令经 xargs 调用时，子命令与参数可能来自标准输入，文本策略看不见——把 git 命令连同参数写全' };
      if (later.some(isCodeLauncher)) return { allowed: false, rule: 'wrapped-command', reason: '命令经 xargs 调用——参数可能来自标准输入，文本策略看不见最终执行的是什么；把命令连同参数写全' };
    }
    // git-push 这类旧式连字符程序名与 git push 是同一件事
    const dashed = DASHED_GIT_RE.exec(head);
    const effWords = dashed ? ['git', dashed[1].toLowerCase(), ...words.slice(pos + 1)] : words.slice(pos);
    const effSepWords = dashed ? ['git', dashed[1].toLowerCase(), ...parsed.sepWords.slice(pos + 1)] : parsed.sepWords.slice(pos);
    if (!effWords.length) continue;
    const effSeg = effWords.join(' ');
    // 路径视角（与 effWords 同下标）：写目标判定从这里取路径——PowerShell 的反斜杠不是转义符
    const effPath = dashed ? ['git', dashed[1].toLowerCase(), ...parsed.pathWords.slice(pos + 1)] : parsed.pathWords.slice(pos);

    // 自治会话不得再起 agent CLI（嵌套会话不继承本会话注入的 hook）
    if (autonomous) {
      const nested = nestedAgentCliVerdict(head, effPath.slice(1));
      if (nested) return nested;
    }

    // ③ 解释器：内联代码 flag、从标准输入吃代码
    const inlineV = interpreterInlineVerdict(effSeg);
    if (inlineV) return inlineV;
    const stdinV = interpreterStdinVerdict(effWords, parsed.bare, pipeIn) ?? shellInputVerdict(effWords, parsed.bare, pipeIn);
    if (stdinV) return stdinV;
    // ④ 引擎控制面（approve / finish / 接入类操作 …）：队列状态机与合并闸门不归 worker 自己执笔
    const engineV = engineControlWords(effWords, effSepWords);
    if (engineV) return engineV;
    // ⑤ 写文件的目标不得落在会话检出之外
    const operands = effPath.slice(1).filter((t) => !t.startsWith('-'));
    if (judge) {
      // 自治会话：先按本段的 cd 推进解析基准，再收集全部写目标（重定向 / tee / PowerShell 写 cmdlet /
      // 写类命令的写入操作数），逐个规范化后判是否落在会话检出内
      judge.noteCd(head, effPath.slice(1), sepAfter);
      const targets = fileWriteTargets(effPath).map((t) => ({ t, rule: 'redirect-outside' }));
      if (/^tee(?:\.exe)?$/i.test(head)) targets.push(...operands.map((t) => ({ t, rule: 'write-outside' })));
      // PowerShell 的写文件 cmdlet：位置参数（或 -FilePath / -Path 的取值）就是写入目标
      if (/^(?:Out-File|Set-Content|Add-Content)$/i.test(head)) targets.push(...operands.map((t) => ({ t, rule: 'redirect-outside' })));
      const writeCmd = writeCommandTargets(head, effPath.slice(1));
      if (writeCmd?.unparseable) return judge.unresolved(writeCmd.unparseable, '写入目标位置无法可靠判定');
      if (writeCmd) targets.push(...writeCmd.targets.map((t) => ({ t, rule: 'write-outside' })));
      if (targets.length) {
        for (const { t, rule } of targets) {
          const v = judge.judge(t, rule);
          if (v) return v;
        }
      }
    } else {
      const writeTargets = fileWriteTargets(effWords);
      if (/^tee(?:\.exe)?$/i.test(head)) writeTargets.push(...effWords.slice(1).filter((t) => !t.startsWith('-')));
      if (/^(?:Out-File|Set-Content|Add-Content)$/i.test(head)) writeTargets.push(...effWords.slice(1).filter((t) => !t.startsWith('-')));
      const outside = writeTargets.find(isOutsideWriteTarget);
      if (outside) {
        return { allowed: false, rule: 'redirect-outside', reason: `把输出写到 ${outside}——会话检出之外的路径（含用户主目录与主仓检出）不归本会话写；写相对路径或临时目录` };
      }
    }
    // ⑥ npm 家族里能把执行引到别处的 flag
    if (NPM_FAMILY_RE.test(head)) {
      const bad = effWords.slice(1).find((t) => NPM_UNSAFE_FLAG_RE.test(t));
      if (bad) return { allowed: false, rule: 'npm-unsafe-flag', reason: `npm 家族的 ${bad}——能换项目 / 换配置 / 注入执行选项，绕开 package.json 的篡改校验；自治会话不带这些 flag` };
    }
    // ⑦ shell 包装载荷（bash -c '…'、bash -lc "…"）：递归评估
    if (depth < 3) {
      const wrapper = shellWrapperPayload(effSeg);
      if (wrapper) {
        const subv = evaluateSegments(wrapper, depth + 1, session, ctx ? { ...ctx } : null);
        if (!subv.allowed) return subv;
      }
    }

    // ⑧ git
    // 指定别处的 git 可执行目录（赋值前缀在剥前缀时已拿掉，这里在原词上判）：旧版 git 的子命令是外部脚本，
    // 等于让 git 去跑那个目录里的程序
    if ((dashed || isGitWord(headWord)) && words.slice(0, span.i).some((t) => /^GIT_EXEC_PATH=/.test(t))) {
      return { allowed: false, rule: 'git-exec-path', reason: 'git --exec-path=<dir> / GIT_EXEC_PATH 指定的是「去哪个目录找 git 子命令程序」——自治会话只用系统自带的 git' };
    }
    const gc = gitCommandTokens(effSeg);
    const sub = gc?.sub ?? null;
    if (gc?.viaXargs) {
      return { allowed: false, rule: 'git-stdin-args', reason: 'git 命令经 xargs 调用时，子命令与参数可能来自标准输入，文本策略看不见——把 git 命令连同参数写全' };
    }
    // 指定别处的 git 可执行目录：旧版 git 的子命令是外部脚本，等于让 git 去跑那个目录里的程序
    if (gc?.foreignExec) {
      return { allowed: false, rule: 'git-exec-path', reason: 'git --exec-path=<dir> / GIT_EXEC_PATH 指定的是「去哪个目录找 git 子命令程序」——自治会话只用系统自带的 git' };
    }
    // 2026-12-19 审查收口：以下形态此前都被判成「非 git 命令」或未加限制而放行
    if (gc?.obfuscated) {
      return { allowed: false, rule: 'git-obfuscated', reason: 'git 以非字面量形态调用（绝对路径 / 带引号 / git.exe）——权限白名单与红线判定都按字面量 git 写，形态一变即绕过；直接写 git <子命令>' };
    }
    if (gc?.wrapped) {
      return { allowed: false, rule: 'git-wrapped', reason: 'git 经其他程序包装或间接调用（find -exec git …）——文本策略只对「命令位上的字面量 git」有把握；直接写 git <子命令>' };
    }
    if (gc?.inlineConfig) {
      return { allowed: false, rule: 'git-inline-config', reason: 'git -c / --config-env 临时配置能改写别名、编辑器、分页器、凭据助手——等于让 git 去执行任意命令，文本层看不见；自治会话不带 -c' };
    }
    if (sub === 'rebase') {
      const why = rebaseVerdict(gc.args);
      if (why) return { allowed: false, rule: 'rebase-args', reason: why };
    }
    if (gc?.elsewhere) {
      return { allowed: false, rule: 'git-elsewhere', reason: 'git -C / --git-dir / --work-tree 把操作落到别的检出——`git -C <主仓> commit` 等于绕过合并闸门直接往基准分支提交；自治会话只操作当前检出' };
    }
    if (sub && !GIT_WORKER_SUBCOMMANDS.has(sub)) {
      // 表外的内置子命令一律拒；别名与自定义命令同样拒——`git config alias.p push` 之后的 `git p` 就是 push，按名字看不见
      return GIT_KNOWN_SUBCOMMANDS.has(sub)
        ? { allowed: false, rule: 'git-not-allowed', reason: `git ${sub} 不在自治会话的许可清单内（许可：add / commit / diff / status / log / show / rebase 与只读查询）——${sub} 能改写分支、执行外部命令或把内容写到检出之外` }
        : { allowed: false, rule: 'git-unknown-subcommand', reason: `git ${sub}：不是 git 内置子命令（别名或自定义命令）——别名可指向 push / tag 或任意命令，文本层按名字看不见；用内置子命令的全称` };
    }
    // 子命令位置与「限定形态 / 参数逐项裁决」的子命令的参数位上不能是 shell 展开：展开出来的可能是
    // push、-D、--exec……文本层看不见。`git commit -m "$MSG"` 这类参数位上的展开不受影响。
    if (dashed || isGitWord(headWord)) {
      const subToken = effWords.slice(1).find((t) => !t.startsWith('-'));
      if (subToken !== undefined && hasExpansion(subToken)) {
        return { allowed: false, rule: 'git-subcommand-form', reason: 'git 的子命令位置上是 shell 展开——实际执行哪个子命令文本层看不见；写出子命令的全称' };
      }
      if (['branch', 'checkout', 'worktree', 'config', 'rebase', 'merge'].includes(sub) && gc.args.some(hasExpansion)) {
        return { allowed: false, rule: 'git-subcommand-form', reason: `git ${sub} 的参数位上是 shell 展开——展开出来的可能是删分支 / 改写分支 / 任意命令的选项；这类子命令的参数写全称` };
      }
    }
    if (sub && GIT_RESTRICTED_FORMS[sub] && !GIT_RESTRICTED_FORMS[sub](gc.args)) {
      const hint = { checkout: '还原文件写 git checkout -- <路径>（或 git restore <路径>）；切分支不在自治会话许可内', branch: '只读列举可用；删 / 改 / 建分支不在自治会话许可内', worktree: '只读列举可用；增删移 worktree 会破坏别的任务' }[sub];
      return { allowed: false, rule: 'git-subcommand-form', reason: `git ${sub} 的这一形态不在自治会话许可内——${hint}` };
    }
    if (sub === 'config' && isGitConfigWrite(gc.args)) {
      return { allowed: false, rule: 'git-config-write', reason: 'git config 写入（名字+取值 / --add / --unset …）：可植入别名、把 core.hooksPath 指向自己写的 hook——编排器随后在主仓里跑 git 时就会执行它；自治会话只读配置（git config <名字>、--get、--list）' };
    }
    // 合并入口收口（2026-12-09）：手工 git merge 会绕过 feature-branch finish 的 rebase、
    // testCmd、.finish.lock 串行化与 worktree 清理。finish 内部直接 execFileSync('git', ...)
    // 不经过本策略，不受影响；--abort/--continue/--quit 是收尾动作，放行。
    // 逃生口名字经 envPrefix 派生（此前写死 AGENTS_*，自定义前缀的宿主这条例外永远不生效）；
    // 只认赋值前缀位上的 token（此前按整段文本正则，提交信息里出现同样字符串也会放行）
    const manualMergeHatch = `${cfg.envPrefix || 'AGENTS'}_ALLOW_MANUAL_MERGE=1`;
    if (sub === 'merge' && !/--(?:abort|continue|quit)\b/.test(effSeg)
        && !words.slice(prefixStart, span.i).includes(manualMergeHatch)) {
      return {
        allowed: false,
        rule: 'merge-entry',
        reason: `手工 git merge（绕过 feature-branch finish 的 rebase/门禁/.finish.lock/清理）。请用 node .dockmaster/scripts/feature-branch.mjs finish <task-id>；确需手工合并时由人在环里以 ${manualMergeHatch} 前缀单条执行并说明理由（自治会话内逃生口无效）`,
      };
    }
    if (sub === 'push') {
      pushSeen = true;
      if (single && auth && RELEASE_ALLOW.some((re) => re.test(effSeg))) releaseWhitelisted = true;
    } else if (sub === 'tag' && !/-l|--list/.test(effSeg)) {
      tagSeen = true;
      if (single && auth && RELEASE_ALLOW.some((re) => re.test(effSeg))) releaseWhitelisted = true;
    }
    // npm publish 红线段级判定（变体形态见 isPublishCommand 注释）
    if (isPublishCommand(effSeg)) {
      return { allowed: false, rule: 'publish', reason: 'npm publish（对外发布，永远人工）' };
    }
    // 端口红线逐段独立判定（豁免词/缺 --port 不再全文共享，见 portViolation 注释）
    if (!portBlock && ports.length) portBlock = portViolation(effSeg, ports, cfg);
  }

  // 红线 1：发布动作人工授权制——默认拦截。用户明确授权发版（release.md「代理发布」）时，
  // 单条命令前缀 <envPrefix>_ALLOW_RELEASE=1 且整串命中白名单形态才放行；复合命令一律拦
  if (pushSeen) {
    if (releaseWhitelisted && !tagSeen) return { allowed: true, rule: 'release-hatch' };
    return { allowed: false, rule: 'publish', reason: 'git push（发布动作人工授权制：默认拦截。代理发布须用户明确授权，按 release.md「代理发布」节以 <envPrefix>_ALLOW_RELEASE=1 前缀仅单条执行白名单形态）' };
  }
  if (tagSeen) {
    if (releaseWhitelisted) return { allowed: true, rule: 'release-hatch' };
    return { allowed: false, rule: 'publish', reason: 'git tag（打 tag 触发 Release，人工授权制：同 git push，见 release.md「代理发布」）' };
  }
  // 破坏性命令全文兜底：端口与 kill 跨段（`lsof -i :<受保护端口> -t | xargs kill`）时段级各自
  // 都不构成「带端口的破坏」，全文同现从严拦——豁免词/--port 的段级化只放宽查询类，不放宽破坏类
  if (!portBlock && ports.length) {
    const portAnywhere = ports.find((p) => command.includes(p));
    if (portAnywhere && DESTRUCTIVE_RE.test(command)) {
      return { allowed: false, rule: 'port', reason: `对端口 ${portAnywhere} 相关进程执行 kill/stop（含 PowerShell Stop-Process；受保护端口见 workflow.json protectedPorts，永远人工处置）` };
    }
  }
  if (portBlock) return portBlock;
  return { allowed: true };
}

// ---------------------------------------------------------------------------
// 分支保护（guard-base 的裁决核心；git 调用留在 hook，这里只做纯判断）
// ---------------------------------------------------------------------------

/** 非源代码类文档扩展名（无执行语义）：基准分支可直改。CI 工作流 yml、hook 注册与包清单
 *  json 等带执行语义的配置不在其列，仍走 feature-branch（.github/workflows 属 L3 发布流水线）。
 *  CMakeLists.txt 是 .txt 后缀的构建配置（有执行语义），绝不按文档放行。 */
export const DOC_FILE_RE = /\.(md|markdown|txt|rst|adoc)$/i;

/** 判定「真文档」：DOC_FILE_RE 命中且不是 CMakeLists.txt（.txt 后缀的构建脚本）。 */
export function isDocFile(filePath) {
  const p = String(filePath ?? '');
  return DOC_FILE_RE.test(p) && !/CMakeLists\.txt$/i.test(p);
}

/** 「带执行语义的文档」：后缀是 .md，但改它就是改 agent 行为，基准分支不得直改。
 *  - `.dockmaster/skills/**`：技能 = 路由 + 流程 + 硬约束，命中即注入模型上下文，等价 prompt 代码。
 *    （2026-12 实证：技能面整批改动全是 .md，按 DOC_FILE_RE 会被放行，绕过 feature-branch。）
 *  - `AGENTS.md` / `CLAUDE.md`：常驻指令，每个会话都读。
 *  路径只做归一化后缀/前缀比对（不解析 realpath）：绝对路径与仓库相对路径都能命中。 */
export const CODE_BEARING_DOC_RE = [/(^|\/)\.dockmaster\/skills\//i, /(^|\/)(AGENTS|CLAUDE)\.md$/i];

/** 判定「带执行语义的文档」（技能面 / 常驻指令）。 */
export function isCodeBearingDoc(filePath) {
  const p = String(filePath ?? '').replace(/\\/g, '/');
  return CODE_BEARING_DOC_RE.some((re) => re.test(p));
}

/**
 * 基准分支直改裁决。branch/repoRoot/fileRoot 由 hook 用 git 取得后传入；cfg 可显式注入
 * （测试 / repoRoot 锚定场景），缺省读脚本锚定配置。
 * 放行条件：基准分支按下方矩阵；非基准分支仅当文件不在主检出（mainRoot 未传或 fileRoot !=
 * mainRoot）时放行——主检出被切到特性分支时禁止直接编辑（main-checkout），linked worktree
 * 内编辑才是工作流 prescribed。
 * 严格度分两档：合并目标分支（baseBranch）放行非源代码类文档直改；其余受保护分支（main/master
 * 等发布侧）一律拦——只接受合入，文档也不例外。
 * 路径只比 git 自己产出的 repoRoot/fileRoot（同机同源，形式必然一致），绝不拿 Node 侧解析的
 * filePath 字符串参与比对：Windows 上 fs.realpath 不展开 8.3 短名（CI 的 TEMP 是
 * C:\Users\RUNNER~1\...，git 输出 runneradmin 长名），此前拿 filePath 与 repoRoot 做前缀比对
 * 永远失配，导致 Windows CI 漏拦。git 认得短名路径且稳定输出长名，fileRoot === repoRoot
 * 即「文件在本仓库」的充分判定。
 */
export function evaluateBranchEdit({ branch, repoRoot, fileRoot, filePath, mainRoot }, cfg) {
  const c = cfg ?? loadWorkflowConfig();
  const norm = (p) => String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const mergeTarget = c.baseBranch || 'develop';
  const onBase = BASE_BRANCHES(c).includes(branch);
  // 主检出占用防护（2026-12-09）：主检出当前不在基准分支时，禁止直接编辑主检出文件。
  // 只认 fileRoot（文件自身 git 根）与 mainRoot（--git-common-dir 的父目录）：
  //   fileRoot === mainRoot  = 文件在主检出；
  //   fileRoot 为 linked worktree（.dockmaster/worktrees/<id>）= 工作流 prescribed，放行。
  // 从 worktree 的绝对路径改主检出文件同样命中（不看会话 cwd），堵住“worker 在 worktree、
  // 却用绝对路径改主目录”的旁路。mainRoot 由 hook 取证传入；旧调用不传时行为不变。
  if (!onBase && mainRoot && fileRoot && norm(fileRoot) === norm(mainRoot)) {
    return {
      allowed: false,
      rule: 'main-checkout',
      reason: `主检出当前在 "${branch}"（非基准分支 "${mergeTarget}"），禁止直接编辑主检出文件；请用 feature-branch worktree（feature-branch.mjs start），主检出保持 ${mergeTarget}`,
    };
  }
  if (!onBase) return { allowed: true, reason: '非基准分支' };
  if (!repoRoot) return { allowed: true, reason: '无法定位仓库' };
  if (!fileRoot) return { allowed: true, reason: '文件不在 git 仓库内' };
  if (norm(fileRoot) !== norm(repoRoot)) return { allowed: true, reason: '文件属于独立 worktree 或其他仓库' };
  // 发布侧基准分支（非合并目标）一律拦截（代码与文档）：只接受合并/hotfix 合入。
  if (branch !== mergeTarget) return { allowed: false, reason: `基准分支 ${branch} 直改（含文档，只接受合入）` };
  // 合并目标分支放行非源代码类文档直改（CHANGELOG/README 等对外文档的既定实践）；
  // 代码与带执行语义的配置（CI 工作流 yml、hook/包清单 json 等）仍走 feature-branch。
  // 技能面与常驻指令虽以 .md 落盘，但改它们等于改 agent 行为，按「有执行语义」处理。
  if (isDocFile(filePath)) {
    if (isCodeBearingDoc(filePath)) {
      return { allowed: false, rule: 'skills', reason: `基准分支 ${branch} 直改技能面/常驻指令（技能即 prompt 代码，改行为须走 feature-branch）` };
    }
    return { allowed: true, reason: '基准分支文档直改（非源代码类文档）' };
  }
  return { allowed: false, reason: `基准分支 ${branch} 直改` };
}

// ---------------------------------------------------------------------------
// 改动分级（L0/L1 自动合并的裁决原语；闸门摘要先行展示）
// ---------------------------------------------------------------------------

/**
 * 按改动文件集合分级（取最高级）。corePaths/releasePaths 可显式注入（orchestrator 场景
 * 传入 repoRoot 配置），缺省读脚本锚定配置：
 *   L3 发布流水线（workflow.json releasePaths）——永远人工
 *   L2 核心路径（workflow.json corePaths）/ package.json / 未识别文件（保守归高）——人工批准
 *   L1 普通代码改动（cfg.layout.codeRoots 下）
 *   L0 纯文档/测试（cfg.layout.docRoots/testRoots + 与项目无关的固定形态）
 */
// corePaths / releasePaths 的命中判定：classifyChange 与 hitsCoreOrRelease 共用同一匹配口径
// （防两处口径漂移），匹配语义改动只改这里。两者都是「路径前缀按段」——条目既可以是文件
// （`.dockmaster/scripts/policy.mjs`）也可以是目录（`src/core/`、`.dockmaster/hooks/`，尾斜杠
// 可省）：目录条目罩住其下全部文件。core 此前是精确相等，workflow.json 里按目录声明的核心路径
// 永不命中（2026-12-19 审查：母仓的 hosts/、hooks/ 两条是死配置，只靠别处的兜底规则接着）。
export const isPathUnder = (f, p) => f === p || f.startsWith(p.endsWith('/') ? p : `${p}/`);
const isCorePathHit = (f, core) => core.some((p) => isPathUnder(f, p));
const isReleasePathHit = (f, release) => release.some((p) => f.startsWith(p)); // 保持字符串前缀（比路径段更宽，发布面宁宽勿漏）

/**
 * 改动文件集合中命中 corePaths/releasePaths 的文件（分级同源口径：按路径段前缀）。
 * 双 critic 触发等消费方复用，勿自行重写匹配；package.json 与
 * GUARD_SELF 的保守归高不在此列——未识别文件的保守 L2 不算「卡面声明的核心面」。
 */
export function hitsCoreOrRelease(changedFiles, cfg) {
  const files = (changedFiles ?? []).map((f) => String(f).replace(/\\/g, '/'));
  const core = corePaths(cfg);
  const release = releasePaths(cfg);
  return files.filter((f) => isCorePathHit(f, core) || isReleasePathHit(f, release));
}

export function classifyChange(changedFiles, cfg) {
  const files = (changedFiles ?? []).map((f) => String(f).replace(/\\/g, '/'));
  if (!files.length) return { level: 'L0', reasons: ['无改动'] };
  const core = corePaths(cfg);
  const release = releasePaths(cfg);
  // 项目布局（可移植描述符）：注入 cfg 可能是部分对象（测试只给 corePaths/releasePaths），
  // 必须经 resolveLayout 回落 node-ts 画像——缺省即可运行
  const layout = resolveLayout(cfg?.layout);
  const reasons = [];
  let level = 'L0';
  const bump = (l, why) => {
    reasons.push(why);
    const order = ['L0', 'L1', 'L2', 'L3'];
    if (order.indexOf(l) > order.indexOf(level)) level = l;
  };
  for (const f of files) {
    if (isReleasePathHit(f, release)) bump('L3', `${f}（发布流水线）`);
    else if (isOnboardingDoc(f, cfg)) bump('L2', `${f}（常驻指令文档：全文进 agent prompt）`);
    else if (GUARD_SELF.some((re) => re.test(f))) bump('L2', `${f}（守护器自身/指令面/评测题库，守卫自持性）`);
    else if (isCorePathHit(f, core) || f === 'package.json') bump('L2', `${f}（核心路径）`);
    else if (L0_ALLOW_FIXED.some((re) => re.test(f)) || pathUnderRoots(f, layout.docRoots) || pathUnderRoots(f, layout.testRoots)) {
      /* L0 候选，保持当前级别 */
    } else if (pathUnderRoots(f, layout.codeRoots)) bump('L1', `${f}（普通代码改动）`);
    else bump('L2', `${f}（未识别文件，保守归高）`);
  }
  if (reasons.length === 0) reasons.push(level === 'L0' ? '纯文档/测试改动' : '混合改动');
  return { level, reasons: [...new Set(reasons)] };
}

// ---------------------------------------------------------------------------
// 审计（拦截与放行都留痕；尽力而为，失败不阻断 hook）
// ---------------------------------------------------------------------------
// 落盘前脱敏（2026-12 信任边界加固）：reason / target 里的已知密钥值与常见密钥形态一律掩成
// <redacted:…>——命令原文常带 `Authorization: Bearer …`、`https://user:token@…`，审计账不得成为
// 凭据的第二个落点（见 lib/redact.mjs）。

let auditFileOverride = null;
/** 测试注入审计文件路径；生产路径 = 脚本锚定 <repoRoot>/.dockmaster/state/audit/policy.jsonl
 *  （hook 进程 cwd 是任意客户端工作目录，可能与仓库根无关——锚定策略见 workflow-config.mjs
 *  「锚定策略」节，2026-11-17：此前锚 process.cwd()，会话 cwd 在仓库子目录时审计落错位）。 */
export function setAuditFile(p) {
  auditFileOverride = p;
}

// audit.jsonl 每次 Edit/Write/Bash 都追加、无界增长（2026-10-29 已 638KB/2531 行）——按大小
// 轮转，先例：orchestrator.mjs 的 nightly.log 5MB（NIGHTLY_LOG_MAX）。只留一代、不引入配置项。
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;

// 缺省审计落盘脚本锚定：policy.mjs 随仓库装在 <repoRoot>/.dockmaster/scripts/，往上一级两级即
// repoRoot——会话 cwd 深于仓库根（如 .dockmaster/state）时审计仍落仓库根单一文件。
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_ANCHORED_REPO_ROOT = path.resolve(HERE, '..', '..');

export function audit({ hook, tool, decision, reason, target }) {
  const file = auditFileOverride ?? auditFile(SCRIPT_ANCHORED_REPO_ROOT);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > AUDIT_ROTATE_BYTES) fs.renameSync(file, `${file}.1`);
    } catch {
      /* 首次不存在（尚无审计）/ Windows 目标被句柄占用：跳过轮转，不阻断本次审计 */
    }
    fs.appendFileSync(file, JSON.stringify({ ts: toIsoLocal(), hook, tool, decision, reason: redact(reason), target: redact(target) }) + '\n');
  } catch {
    /* 审计失败不影响裁决 */
  }
}

// ---------------------------------------------------------------------------
// 并行调度分区（多 worker 按 files_hint 分区派任务，docs 10.6）
// ---------------------------------------------------------------------------

/** 每条 hint 取首个通配段之前的固定前缀全段：`src/net/x.ts` → `src/net/x.ts`，
 *  `src/**` → `src`，`.github/workflows/` → `.github/workflows`；反斜杠写法归一为正斜杠。
 *  任一 hint 首段即通配（`**`、`*.md`——可能命中任何路径）→ 返回 null（独占）。 */
function hintFixedPrefixes(hints) {
  const set = new Set();
  for (const h of (hints ?? []).map((x) => String(x).replace(/\\/g, '/'))) {
    const fixed = [];
    for (const seg of h.split('/')) {
      if (seg.includes('*') || seg.includes('?')) break;
      if (seg) fixed.push(seg);
    }
    if (!fixed.length) return null; // 完全通配 → 独占
    set.add(fixed.join('/'));
  }
  return set;
}

/** 两个固定前缀是否可能覆盖同一文件：相等，或一方是另一方的上级目录（按段，不做字符串前缀）。 */
function prefixesIntersect(x, y) {
  return x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`);
}

/**
 * 判定两个任务的 files_hint 是否可能改动同一片文件（并行互斥判定）。
 * 口径（2026-12-12 并发优化）：比较**完整固定前缀**，按段判父子——`src/a.ts` 与 `src/b.ts`、
 * `src/net/**` 与 `src/ui/**` 可并行；`src/**` 与 `src/net/x.ts` 相交。此前只比首段，
 * 单一顶层目录下的项目（代码都在 src/ 或 .dockmaster/ 下）任意两张卡两两相交，
 * 并发调度的实际并发度退化为 1。
 * 保守面保留（宁可串行不可冲突）：任一 hint 首段即通配 / 未声明 → 相交（独占）。
 */
export function hintsOverlap(a, b) {
  const A = hintFixedPrefixes(a);
  const B = hintFixedPrefixes(b);
  if (!A || !B) return true;
  if (!A.size || !B.size) return true;
  for (const x of A) {
    for (const y of B) {
      if (prefixesIntersect(x, y)) return true;
    }
  }
  return false;
}

/**
 * files_hint 与路径清单是否相交（引水闸的文件级精确口径；与 hintsOverlap 同一套前缀判定）。
 * 专供引水闸（pilotageReason）：只有 hint 与清单真重叠（同文件 / 清单条目目录下）才值得
 * 人审——2026-11-16 夜航实证：粗口径下 src/ 下任何卡全撞闸、drain 永不派出。
 * 保守面保留（宁误勿漏）：完全通配（**、*）→ 独占相交；未声明 files_hint → 相交（与
 * hintsOverlap「未声明 = 独占」同款）；清单为空 → 不相交（航道未设限）。
 */
export function hintsIntersectExact(a, b) {
  const A = hintFixedPrefixes(a);
  const B = hintFixedPrefixes(b);
  if (!A || !B) return true;
  if (!B.size) return false; // 清单为空 = 航道未设限（调用方另有守卫，纯函数口径自洽）
  if (!A.size) return true; // 未声明 files_hint = 可能动任何文件 → 保守相交
  for (const x of A) {
    for (const y of B) {
      if (x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)) return true;
    }
  }
  return false;
}

/** 读取审计日志（容错半行）。 */
export function readAudit(file) {
  try {
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        try {
          return JSON.parse(l);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}
