// spawn-support.mjs — 后端 spawn 的公共收尾件：子进程 env 构造与 stdin 投递。
// 2026-12-19 审查收口。此前四个后端各自展开 `{ ...process.env, ...envPatch }`（编排器的全部
// 环境变量原样下传 worker），并用裸 `child.stdin.write(prompt)` 投递 prompt（管道先断即未捕获
// 异常）。两件事都与后端无关，收在这里一处维护。
// 2026-12 信任边界加固：worker 环境从「继承全部再剔控制面变量」改为**白名单构造**——黑名单挡不住
// 没列到的凭据（SSH_AUTH_SOCK、云凭据、GITHUB_TOKEN、各档位 token 的原始变量名……此前全部原样
// 继承）。现在子进程只拿到 WORKER_ENV_ALLOWLIST / ALLOW_PREFIX 与宿主 `worker.envPassthrough`
// 点名的变量，再叠加本会话 envPatch；每个经本模块构造的环境都带自治会话标记
// （autonomousSessionEnvName），hook 侧据此让逃生口失效（policy.mjs sessionIsAutonomous）。

import { loadWorkflowConfig } from '../../workflow-config.mjs';
import { SCHED_LOCK_ENV } from '../run-lock.mjs';

/**
 * 不下传给 worker 子进程的编排器控制面变量：
 *   - 审批回调凭据与外发通道（`${envPrefix}_LARK_VERIFICATION_TOKEN` / `_LARK_SIGN_SECRET` /
 *     `_NIGHTLY_WEBHOOK` / `_ORCH_WEBHOOK`）——worker 拿到 verification token 就能向本机的审批
 *     监听器伪造「人工批准」；
 *   - 网关与海况的管理 token（`ORCH_GATEWAY_ADMIN_TOKEN` / `ORCH_SEA_ADMIN_TOKEN`）——worker CLI
 *     只需要模型凭据，不需要管理面；
 *   - 调度锁豁免标记（`ORCH_SCHED_LOCK_HELD`）——它沿子进程树无界继承，worker 及其拉起的测试
 *     脚本再调 drain/nightly 会跳过调度锁。
 * 模型凭据（tier token、网关配置）由调用方经 envPatch 显式追加，不在此列。
 * 白名单之后它仍是第二道闸：宿主把它列进 `worker.envPassthrough` 也放不出（只有 envPatch——
 * 调用方代码——点名要带的才以调用方为准）。
 */
export function controlPlaneEnvNames(envPrefix = loadWorkflowConfig().envPrefix) {
  return [
    `${envPrefix}_LARK_VERIFICATION_TOKEN`,
    `${envPrefix}_LARK_SIGN_SECRET`,
    `${envPrefix}_NIGHTLY_WEBHOOK`,
    `${envPrefix}_ORCH_WEBHOOK`,
    'ORCH_GATEWAY_ADMIN_TOKEN',
    'ORCH_SEA_ADMIN_TOKEN',
    SCHED_LOCK_ENV,
  ];
}

/**
 * 自治会话标记的变量名：workerEnv() 给每个经它构造的子进程环境注入 `<envPrefix>_AUTONOMOUS_SESSION=1`。
 * 取名函数全引擎只在这里导出一处——hook 侧（policy.mjs sessionIsAutonomous）用同名函数取，
 * 两侧永不漂移。它沿子进程树继承：CLI 拉起的 hook 进程（policy-worker / policy-zcode /
 * policy-dispatch）读到的就是它。
 */
export function autonomousSessionEnvName(envPrefix = loadWorkflowConfig().envPrefix) {
  return `${envPrefix || 'AGENTS'}_AUTONOMOUS_SESSION`;
}

/**
 * worker 子进程环境白名单（精确名；名字匹配大小写不敏感，取舍见 workerEnv）。逐项注明为什么需要：
 *
 * (a) 进程 / OS 基础
 *   PATH / PATHEXT                  找可执行文件；Windows 上 claude / codex / dsh 都是 npm .cmd 包装，
 *                                   cmd.exe 靠 PATHEXT 才命中（spawn shell:true 形态）
 *   HOME / USERPROFILE / HOMEDRIVE / HOMEPATH
 *                                   各 CLI 的配置与凭据都住 home（~/.claude、~/.codex、~/.zcode、
 *                                   dsh 的 attach 配置）；git 也靠它定位全局配置
 *   USER / LOGNAME / USERNAME       git 在仓库未配 user.name 时回落系统用户名；CLI 日志标识
 *   SHELL                           CLI 的 shell 工具与用户 shell 探测（缺省回落 /bin/sh）
 *   COMSPEC / SYSTEMROOT / WINDIR  Windows：shell:true 走 cmd.exe；Node 的证书加载 / Winsock /
 *                                   加密 API 都依赖 SystemRoot
 *   TEMP / TMP / TMPDIR             临时文件（settings / overlay / 日志）
 *   APPDATA / LOCALAPPDATA / PROGRAMDATA
 *                                   Windows 各 CLI 的配置与缓存目录
 *   PROGRAMFILES / PROGRAMFILES(X86) / PROGRAMW6432
 *                                   已安装工具探测（Git Bash、VS BuildTools …）
 *   OS / PROCESSOR_ARCHITECTURE / NUMBER_OF_PROCESSORS
 *                                   工具链按平台 / 核数决并发与二进制形态（npm、原生模块编译）
 * (b) locale 与终端
 *   LANG / LC_* / TZ                输出编码与时间解析（日志时间戳、测试里的日期断言）
 *   TERM / COLORTERM                无 TTY 时的终端能力探测（缺省即无色）
 *   CI                              让被调工具走 CI 口径（无进度条、无交互、批量安装）
 * (c) 网络代理与 CA——模型网关常经代理与私有 CA 出网；大小写不敏感匹配同时覆盖 curl 系的
 *     小写标准名（http_proxy / https_proxy / no_proxy / all_proxy）
 *   HTTP_PROXY / HTTPS_PROXY / NO_PROXY / ALL_PROXY
 *   SSL_CERT_FILE / SSL_CERT_DIR    OpenSSL 系（git、python、curl）的私有 CA
 *   NODE_EXTRA_CA_CERTS             Node 系（claude CLI 等）的私有 CA——只是证书，不是代码加载面
 *   CURL_CA_BUNDLE / REQUESTS_CA_BUNDLE
 *                                   curl / python requests 的私有 CA
 * (d) XDG_*                         Linux 桌面的配置 / 缓存 / 运行时目录约定（部分 CLI 与 git 工具读它）
 * (e) 各 headless CLI 的认证与定位——以代码事实为准（四个后端 + tiers / provision / supply / cost）：
 *   ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY
 *                                   claude CLI 的凭据变量。tiers.mjs tierEnvPatch 与 provision.mjs
 *                                   经 envPatch 注入的正是 ANTHROPIC_AUTH_TOKEN（按任务换 token）；
 *                                   父进程里的同名变量是未配 tier 时的全局凭据——不下传则「未配 tier
 *                                   的宿主 worker 起不来」，与改造前行为一致
 *   ANTHROPIC_BASE_URL              模型网关地址（部署用 env 配路由时必需；网关 attach 的客户端
 *                                   配置写在 settings.json，此时它是无害的冗余）
 *   ANTHROPIC_MODEL / ANTHROPIC_SMALL_FAST_MODEL / ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL
 *                                   claude CLI 文档化的模型路由变量（编排器显式传 --model 时被覆盖）
 *   ANTHROPIC_CUSTOM_HEADERS        网关要求的附加请求头（同属认证面）
 *   OPENAI_API_KEY / OPENAI_BASE_URL / CODEX_HOME
 *                                   codex CLI 的凭据 / 路由 / 配置目录（路由模型通常由网关 attach
 *                                   烤入 config.toml；env 形态部署同样要能跑）
 *   CLAUDE_CODE_GIT_BASH_PATH       Windows 上 claude CLI 的 Bash 工具定位 Git Bash（非标准安装位）
 *   ORCH_CLAUDE_CLI / ORCH_ZCODE_CLI / ORCH_CODEX_CLI / ORCH_DSH_CLI
 *                                   CLI 定位 seam：编排器父进程读它决定 spawn 哪个可执行；桩脚本型
 *                                   CLI（.cjs/.mjs）被当前 node 直跑后若再拉同类子进程仍按同一定位。
 *                                   不含凭据
 *   ZCODE_BASE_URL / ZCODE_OFFICIAL_ENDPOINT / ZCODE_BUILTIN_PROVIDER_CONFIG_FILE /
 *   ZCODE_PERSONAL_PROVIDER_CONFIG_FILE / ZAI_BUSINESS_BASE_URL / ZAI_OAUTH_CLIENT_ID / ZAI_OAUTH_ORIGIN
 *                                   zcode CLI 的路由与 provider 配置定位：桌面版环境里 PATH 上的 zcode
 *                                   靠它们找到内置 / 个人 provider 配置，缺任一即「无法定位 CLI ZCode
 *                                   Built-in Provider Config」起不来（2026-12 真实 CLI 冒烟实测）。配置文件
 *                                   路径不是凭据本身（凭据在 HOME 下的文件里，Read 本就够得着）
 *
 * 刻意**不**在表里（宿主确需时写 `worker.envPassthrough`，含义见 workflow-config.mjs）：
 *   SSH_AUTH_SOCK / GPG_* / *_TOKEN / GITHUB_TOKEN / NPM_TOKEN / KUBECONFIG / DOCKER_* / 云凭据 /
 *   各档位 token 的原始变量名（tiers.<n>.tokenEnv——tier 生效时只该拿到 envPatch 换过的
 *   ANTHROPIC_AUTH_TOKEN）/ NODE_OPTIONS（代码加载面）/ NPM_CONFIG_*（可带 registry token 与
 *   node-options）/ ORCH_GATEWAY_BASE、ORCH_GATEWAY_ADMIN_TOKEN、ORCH_SEA_ADMIN_TOKEN（编排器父进程
 *   的管理面，子进程无消费方）/ ORCH_MOCK_*、ORCH_RETRY_WAIT_MS 等（编排器进程内读，从不进子进程）。
 * 强制签名（commit.gpgsign）的宿主 commit 会因缺 GPG_* 失败——那是宿主自己的取舍，显式放行即可。
 */
export const WORKER_ENV_ALLOWLIST = [
  // (a) 进程 / OS 基础
  'PATH', 'PATHEXT',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  'USER', 'LOGNAME', 'USERNAME',
  'SHELL',
  'COMSPEC', 'SYSTEMROOT', 'WINDIR',
  'TEMP', 'TMP', 'TMPDIR',
  'APPDATA', 'LOCALAPPDATA', 'PROGRAMDATA',
  'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432',
  'OS', 'PROCESSOR_ARCHITECTURE', 'NUMBER_OF_PROCESSORS',
  // (b) locale 与终端（LC_* 是前缀，见 WORKER_ENV_ALLOW_PREFIX）
  'LANG', 'TZ', 'TERM', 'COLORTERM', 'CI',
  // (c) 网络代理与 CA
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE',
  // (e) headless CLI 的认证与定位
  'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_CUSTOM_HEADERS',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME',
  'CLAUDE_CODE_GIT_BASH_PATH',
  'ZCODE_BASE_URL', 'ZCODE_OFFICIAL_ENDPOINT',
  'ZCODE_BUILTIN_PROVIDER_CONFIG_FILE', 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE',
  'ZAI_BUSINESS_BASE_URL', 'ZAI_OAUTH_CLIENT_ID', 'ZAI_OAUTH_ORIGIN',
  'ORCH_CLAUDE_CLI', 'ORCH_ZCODE_CLI', 'ORCH_CODEX_CLI', 'ORCH_DSH_CLI',
];

/** 前缀放行（不含宿主 envPassthrough）：(b) LC_* 与 (d) XDG_*。 */
export const WORKER_ENV_ALLOW_PREFIX = ['LC_', 'XDG_'];

/**
 * env 名匹配大小写不敏感：Windows 的环境块本就大小写不敏感（process.env 的键可能是 Path / SystemRoot），
 * 且 curl 系代理变量的小写形态（http_proxy）是另一批标准名——统一按小写比对最简单也最可预期。
 * 类 Unix 的取舍：环境本应大小写敏感，不敏感匹配只会多放进「同名不同大小写」的变量（如用户自己
 * 导出的 `lang=…`），而变量名由宿主的父进程决定、worker 影响不了——过宽面不构成边界缺口。
 */
const normName = (name) => String(name ?? '').toLowerCase();

/** 宿主放行清单（workflow.json `worker.envPassthrough`）：精确名或 `PREFIX_*`。非法条目已在 loader 丢弃。 */
export function workerEnvPassthrough(cfg = loadWorkflowConfig()) {
  const list = cfg?.worker?.envPassthrough;
  return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x) : [];
}

/**
 * worker 子进程的环境：白名单构造，剔掉控制面变量，再叠加本会话显式追加的 envPatch（envPatch 里
 * 点名要带的变量以调用方为准），最后钉上自治会话标记（放在 envPatch 之后，调用方覆盖不掉）。
 * @param {Record<string,string>} [envPatch]
 * @param {{ env?: Record<string,string|undefined>, envPrefix?: string, passthrough?: string[] }} [opts]
 *   passthrough 显式给出时覆盖 workflow.json 的 `worker.envPassthrough`（测试用）。
 */
export function workerEnv(envPatch, { env = process.env, envPrefix, passthrough } = {}) {
  const prefix = envPrefix ?? loadWorkflowConfig().envPrefix;
  const allow = new Set(WORKER_ENV_ALLOWLIST.map(normName));
  const allowPrefix = WORKER_ENV_ALLOW_PREFIX.map(normName);
  for (const item of passthrough ?? workerEnvPassthrough()) {
    const n = normName(item);
    if (n.endsWith('_*')) allowPrefix.push(n.slice(0, -1));
    else allow.add(n);
  }
  const deny = new Set(controlPlaneEnvNames(prefix).map(normName));
  const out = {};
  for (const key of Object.keys(env)) {
    if (env[key] === undefined) continue;
    const k = normName(key);
    if (deny.has(k)) continue;
    if (!allow.has(k) && !allowPrefix.some((p) => k.startsWith(p))) continue;
    out[key] = env[key];
  }
  return Object.assign(out, envPatch ?? {}, { [autonomousSessionEnvName(prefix)]: '1' });
}

/**
 * 向子进程 stdin 投递 prompt 并半关写入端。管道先断（CLI 提前退出、没读完 stdin、prompt 超过
 * 管道缓冲）时 write/end 以 EPIPE 异步报错——不挂监听就是未捕获异常，整个 run 进程当场崩溃
 * （2026-12-19 审查实测：prompt 超 64KB 且 CLI 未读完即退出必现）。只记录、不抢跑：管道先断时
 * CLI 的 close 才是结局——退出码与 stderr 尾巴（429、Invalid API key…）驱动既有的瞬态识别与重试；
 * 在这里 reject 会把它们全丢掉，上游没有 catch，卡直接落 blocked（2026-12-19 审查）。监听器留在
 * 管道上，之后同类错误不再外抛。
 * @param {{ stdin?: import('node:stream').Writable | null }} child
 * @param {(err: Error) => void} onError 只做记录（后端把它并进 stderrTail）
 */
export function writePrompt(child, prompt, onError = () => {}) {
  const stdin = child?.stdin;
  if (!stdin) return;
  const fail = (err) => onError(new Error(`向 CLI 的 stdin 写入 prompt 失败（${err?.code ?? err?.message ?? '管道已关闭'}）——CLI 可能提前退出或未读取 stdin`));
  stdin.on('error', fail);
  try {
    stdin.write(prompt);
    stdin.end();
  } catch (err) {
    fail(err);
  }
}
