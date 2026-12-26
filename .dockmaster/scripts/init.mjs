#!/usr/bin/env node
// init.mjs — 把 .dockmaster/ 工具链落地到项目的一键初始化 / 自检 / 升级入口。
//
// 子命令（默认 init）：
//   node .dockmaster/scripts/init.mjs [init] [--defaults] [--force] [--dry-run]
//       幂等初始化：探测技术栈 → 生成或**增量补齐** workflow.json → 注册宿主 hook →
//       补 AGENTS.md / .gitignore / 引擎锁。已存在的 workflow.json 默认原样保留，
//       只补缺失的可移植键；--force 才按问答重建（覆盖前把旧配置备份到 .dockmaster/state/backups/）。
//       检测到外来配置（projectName ≠ 目录名，即整目录拷来的母仓配置）时提示改用 new。
//   node .dockmaster/scripts/init.mjs new [--defaults] [--dry-run]
//       **新项目接入**（把整个 .dockmaster/ 拷进项目后的唯一入口）：项目面重置为骨架
//       （templates/project-skeleton → project/）→ 清空运行期（state/ + worktrees/）→
//       按问答/探测链重建 workflow.json → 宿主 hook 注册 + 技能投影。交互模式先确认。
//   node .dockmaster/scripts/init.mjs migrate [--dry-run]
//       配置增量迁移：补 onboardingDocs/productPaths/securityScan/ci/knownIssuesDoc/
//       engineGuard 等缺失键，不覆盖任何既有值。1.0.0 起没有旧布局迁移——只认
//       layout v4（.dockmaster/state/ + .dockmaster/project/）。
//   node .dockmaster/scripts/init.mjs profile [--json]
//       只探测不写盘：命中的技术栈画像 + 建议配置。
//   node .dockmaster/scripts/init.mjs doctor [--json]
//       自检：配置 schema/未知键、layout 目录、baseBranch、host 漂移、portability-lint、
//       引擎锁漂移、.gitignore、AGENTS.md。有 error 退出 1（可接 CI）。
//   node .dockmaster/scripts/init.mjs refresh-lock [--dry-run]
//       只重签引擎锁（.dockmaster/engine.lock.json），不碰任何其它文件。引擎面（hooks/ 与
//       scripts/policy.mjs 等红线本体）被**有意**改动并经人工确认后，用它把新指纹落盘；
//       日常开发期临时放行用环境变量 <envPrefix>_ALLOW_LOCK_DRIFT=1（缺省 AGENTS_ALLOW_LOCK_DRIFT；doctor 把漂移降级为 warn）。
//   node .dockmaster/scripts/init.mjs upgrade --from <引擎源根或 .dockmaster 目录> [--dry-run] [--no-prune] [--skip-doctor]
//       用引擎源的引擎面覆盖本仓引擎面；项目面（workflow.json、project/ 等）永不删除。
//       事务化：备份（.dockmaster/state/backups/upgrade-<时间戳>/）→ 暂存并按源锁校验 → 应用 →
//       用新锁校验 → 落锁；提交前失败即回滚到升级前。版本门：拒绝降级；descriptorVersion /
//       layout.version 不同且无迁移步骤时拒绝。旧锁有、新锁没有的陈旧引擎文件默认修剪
//       （逐个打印；--no-prune 保留）；不在任何锁里的文件不动。结束后自动跑一次 doctor（--skip-doctor 跳过）。
//
// 其它开关：
//   --hooks-only       只补宿主 hook 注册，不碰 workflow.json / AGENTS.md
//   --skip-agents-md   不生成 AGENTS.md 骨架
//   --skip-templates   不落盘画像声明的格式/配置模板（.dockmaster/templates → 项目根）
//   字段覆盖：--project-name --base-branch --test-cmd --setup-cmd --build-cmd
//             --package-manager --protected-ports --core-paths --release-paths
//             --review-notes --ui-check-cmd --gateway-log-dir --env-prefix
//             （--protected-ports/--core-paths/--release-paths 是逗号分隔的列表；命令类 flag 各是
//               一条命令、不按逗号拆——多条命令直接在 workflow.json 里写数组；单值 flag 优先于问答）
//
// 只影响项目级配置（.dockmaster/、.claude/、.zcode/），不写任何用户级/全局文件。
// 零第三方依赖（.dockmaster/ 工具链红线）；纯 Node 标准库，跨三平台。

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { HOSTS, loadDescriptor, syncTarget, syncProjectSkills } from './host-sync.mjs';
import { loadProfileDefs, detectProfiles, detectRepo } from './lib/detect.mjs';
import { ensureDevelopBranch, INTEGRATION_BRANCH } from './lib/branches.mjs';
import { mergeProfiles, suggestConfig } from './lib/profiles.mjs';
import { atomicWriteText, backupFile, buildAgentsMd, ensureGitignore, gitignoreMissing, ensureTemplateFile, stampNow } from './lib/scaffold.mjs';
import {
  LOCK_FILE, computeEngineLock, writeLock, verifyLock, readLock, lockDriftLines, lockDriftSummary,
  hashEngineText, isSafeRel, parseSemver, compareSemver,
} from './lib/lock.mjs';
import { WORKFLOW_CONFIG_VERSION, loadWorkflowConfig } from './workflow-config.mjs';
import { checkAgainstBaseline } from './portability-lint.mjs';
import { loadLayout, projectPath, statePath } from './orchestrator/paths.mjs';

function die(msg, code = 1) {
  console.error(`✗ ${msg}`);
  process.exit(code);
}

function findRepoRoot() {
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      cwd: process.cwd(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (top) return path.resolve(top);
  } catch {
    /* 非 git 仓库：从脚本位置向上找 */
  }
  // 非 git：脚本位于 <repo>/.dockmaster/scripts/，向上两级即仓库根。
  // 不要继续向上找 .git，否则无 git 的环境会一路走到盘符根（D:\）导致找不到 .dockmaster。
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** git 输出（失败/非 git 仓库返回空串，调用方按空处理）。 */
function gitOut(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function parseArgs(argv) {
  const flags = new Map();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      positional.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags.set(key, next);
      i += 1;
    } else {
      flags.set(key, true);
    }
  }
  return { flags, positional };
}

function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/** workflow.json 命令键（testCmd/setupCmd）认可的三形态：非空字符串 / 非空字符串数组 / {win32?,unix?}
 *  平台映射。生成配置时原样落盘，不做任何字符串往返。 */
const isCommandList = (x) => (typeof x === 'string' ? !!x.trim() : Array.isArray(x) && x.some((s) => typeof s === 'string' && s.trim()));
const isCommandValue = (v) => isCommandList(v) || (isPlainObject(v) && ['win32', 'unix'].some((k) => hasOwn(v, k) && isCommandList(v[k])));

/** 项目环境探测 + 画像合并 + 建议配置（只读）。 */
function analyze(repoRoot) {
  const defs = loadProfileDefs(repoRoot);
  const ids = detectProfiles(repoRoot, defs);
  const repo = detectRepo(repoRoot);
  const merged = mergeProfiles(defs, ids);
  const suggested = suggestConfig(merged, repo);
  return { defs, ids, repo, merged, suggested };
}

/** 画像声明的格式模板落盘（.dockmaster/templates → 项目根）：只补缺、不覆盖。 */
function ensureFormatTemplates(repoRoot, { dryRun = false } = {}) {
  let merged;
  try {
    merged = analyze(repoRoot).merged;
  } catch {
    return [];
  }
  const entries = Array.isArray(merged.format) ? merged.format : [];
  const done = [];
  for (const entry of entries) {
    const r = ensureTemplateFile(repoRoot, entry, { dryRun });
    const relTo = path.relative(repoRoot, r.to).replace(/\\/g, '/');
    if (r.status === 'created') {
      console.log(`${dryRun ? '· [dry-run] 将落盘' : '✓ 已落盘'}格式模板：${relTo}（来自 .dockmaster/templates/${entry.template}）`);
    } else if (r.status === 'kept') {
      console.log(`· 格式模板已存在，保持不动：${relTo}`);
    } else if (r.status === 'missing') {
      console.warn(`⚠ 格式模板缺失，跳过：.dockmaster/templates/${entry.template}`);
    } else {
      console.warn(`⚠ 格式模板声明非法（to 必须是项目内相对路径），跳过：${JSON.stringify(entry)}`);
    }
    done.push(r);
  }
  return done;
}

/** 宿主 hook 注册：真源 .dockmaster/hosts/*.json，合并式写入；附带引擎技能投影。 */
function registerHooks(repoRoot) {
  const done = [];
  for (const [host, descriptorName] of Object.entries(HOSTS)) {
    if (!fs.existsSync(path.join(repoRoot, '.dockmaster', 'hosts', descriptorName))) continue; // 旧项目可能缺新宿主描述
    if (host !== 'claude' && !fs.existsSync(path.join(repoRoot, host === 'zcode' ? '.zcode' : `.${host}`))) continue;
    const descriptor = loadDescriptor(repoRoot, descriptorName);
    const r = syncTarget({ repoRoot, descriptor, mode: 'write' });
    console.log(`✓ 项目级 hook 已注册: ${r.target}${r.changed ? '' : '（已是最新）'}`);
    done.push(host);
  }
  for (const line of syncProjectSkills(repoRoot).lines) console.log(line);
  return done;
}

/**
 * 外来配置检测：projectName ≠ 目录名 = 多半是整目录拷贝带来的母仓/别的宿主配置。
 * init 不动它（幂等红线），只指路 new。
 */
function warnForeignConfig(repoRoot, wfPath) {
  let name = '';
  try {
    name = String(readJson(wfPath).projectName ?? '').trim();
  } catch {
    return; // 配置损坏由 doctor 报
  }
  const dirName = path.basename(repoRoot);
  if (name && name.toLowerCase() !== dirName.toLowerCase()) {
    console.warn(`⚠ workflow.json 的 projectName "${name}" ≠ 目录名 "${dirName}"——像整目录拷贝带来的外来配置（母仓的测试命令/分支红线会随它进来）。`);
    console.warn('  按新项目重建项目面：node .dockmaster/scripts/init.mjs new（--dry-run 可预览，不落盘）');
  }
}

/** 清目录内容（保留目录本身）；返回清理条数。 */
function cleanDirContents(dir, dryRun) {
  if (!fs.existsSync(dir)) return 0;
  let n = 0;
  for (const name of fs.readdirSync(dir)) {
    n += 1;
    if (!dryRun) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
  return n;
}

/**
 * new — 新项目接入：把整个 .dockmaster/ 拷进项目后的一条命令闭环。
 * 四步：项目面重置为骨架 → 清运行期 → 重建 workflow.json（复用 init --force 的探测链/问答）
 * → 宿主注册 + 技能投影（registerHooks 内）。项目面被替换的内容以 git 历史为备份，不另写 .bak。
 */
async function cmdNew(repoRoot, flags) {
  const dryRun = flags.get('dry-run') === true;
  const defaults = flags.get('defaults') === true;
  // 母仓保护放最前（比骨架检查还早）：new 用于宿主项目接入，在母仓里跑会打穿自举
  // 项目面（除非显式 --force）。目录名是最便宜的绊线，任何 checkout 都先过这一关。
  if (path.basename(repoRoot).toLowerCase() === 'dockmaster' && !flags.get('force')) {
    die('这是引擎母仓（目录名 Dockmaster）。new 用于宿主项目接入；确要在母仓重置项目面请加 --force。');
  }
  const skeleton = path.join(repoRoot, '.dockmaster', 'templates', 'project-skeleton');
  if (!fs.existsSync(path.join(skeleton, 'gate', 'test-gate.mjs'))) {
    die(`项目骨架缺失：${skeleton}（引擎发行面应自带 templates/project-skeleton/）`);
  }
  if (!defaults && !dryRun && process.stdin.isTTY) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    try {
      console.log('new 将执行：① project/ 重置为骨架（替换现有内容）② 清空 state/ + worktrees/ ③ 重建 workflow.json ④ 宿主注册 + 技能投影');
      const ans = (await rl.question('继续? [y/N]: ')).trim().toLowerCase();
      if (ans !== 'y' && ans !== 'yes') {
        console.log('· 已取消（未做任何改动）');
        return;
      }
    } finally {
      rl.close();
    }
  }

  console.log('── 1/4 项目面重置（templates/project-skeleton → project/）──');
  const projectDir = projectPath(repoRoot);
  if (!dryRun) fs.rmSync(projectDir, { recursive: true, force: true });
  const copied = [];
  copyRecursive(skeleton, projectDir, dryRun, copied, repoRoot);
  console.log(`${dryRun ? '· [dry-run] 将重置' : '✓ 已重置'}项目面：${copied.length} 个骨架文件${dryRun ? '' : '（原内容移除，可从 git 历史找回）'}`);

  console.log('── 2/4 清空运行期（state/ + worktrees/）──');
  const layout = loadLayout(repoRoot);
  const nState = cleanDirContents(path.join(repoRoot, layout.state), dryRun);
  const nWt = cleanDirContents(path.join(repoRoot, layout.worktrees), dryRun);
  console.log(`${dryRun ? '· [dry-run] 将清理' : '✓ 已清理'} state/ ${nState} 项、worktrees/ ${nWt} 项（母仓的队列/日志/worktree 残留不再被误认）`);

  console.log('── 3/4 重建 workflow.json（探测链 + 问答）──');
  const newFlags = new Map(flags);
  newFlags.set('force', true);
  await cmdInit(repoRoot, newFlags, { backupConfig: false });

  console.log('── 4/4 收尾 ──');
  // 引擎锁已在上一步 cmdInit 里落位（只补缺、不重签，见 ensureEngineLock）
  console.log('');
  console.log('✓ 新项目接入完成。下一步：');
  console.log('  node .dockmaster/scripts/init.mjs doctor    # 自检（按提示补 testCmd / protectedPorts）');
  console.log('  project/goals.md 是你的目标罗盘——把骨架占位换成项目真实目标。');
}

function ensureAgentsMd(repoRoot, ctx, { dryRun = false } = {}) {
  const agentsPath = path.join(repoRoot, 'AGENTS.md');
  if (fs.existsSync(agentsPath)) {
    console.log('✓ AGENTS.md 已存在，保持不动');
    return false;
  }
  if (!dryRun) atomicWriteText(agentsPath, buildAgentsMd(ctx));
  console.log(`${dryRun ? '· [dry-run] 将生成' : '✓'} AGENTS.md 骨架${dryRun ? '' : '（按项目实际填充）'}`);
  return true;
}

function syncHostsOrReport(repoRoot, dryRun) {
  if (!dryRun) return registerHooks(repoRoot);
  console.log('· [dry-run] 将同步项目级宿主 hook 注册（.dockmaster/hosts/*.json）');
  return [];
}

/** 从项目名/端口派生 engineGuard（只用于新建或缺失时补齐，不覆盖既有）。
 *  通用词（app/test/core…）不自动进 banned：它们会命中大量引擎通用文案。 */
const GENERIC_PROJECT_NAMES = new Set(['app', 'test', 'tests', 'core', 'main', 'api', 'web', 'cli', 'docs', 'src', 'lib', 'tool', 'tools', 'demo', 'project', 'service', 'server', 'client']);
function deriveEngineGuard(cfg) {
  const literals = [];
  const name = typeof cfg.projectName === 'string' ? cfg.projectName.trim() : '';
  if (name.length >= 3 && !GENERIC_PROJECT_NAMES.has(name.toLowerCase())) literals.push(name);
  for (const p of Array.isArray(cfg.protectedPorts) ? cfg.protectedPorts : []) {
    const s = String(p).trim();
    if (s) literals.push(s);
  }
  return {
    bannedLiterals: [...new Set(literals)],
    // 历史兼容项是项目数据：需要时由项目自己在 workflow.json 的 engineGuard.allowlist 登记。
    allowlist: [],
  };
}

/** 备份根：状态面下的 backups/（运行态，永不入库）。init --force / migrate / upgrade 覆盖前的副本都落这里——
 *  契约根（.dockmaster/ 根）只许有契约文件，此前写在那里的 workflow.json.bak 会让宿主引擎自测判红。 */
const backupsRoot = (repoRoot) => statePath(repoRoot, 'backups');
const configBackupDir = (repoRoot) => path.join(backupsRoot(repoRoot), 'config');

/** 增量迁移：只补缺失的可移植键，不覆盖任何既有值。 */
function migrateConfig(repoRoot, { dryRun = false, backupDir = configBackupDir(repoRoot) } = {}) {
  const wfPath = path.join(repoRoot, '.dockmaster', 'workflow.json');
  if (!fs.existsSync(wfPath)) return { ok: false, reason: 'workflow.json 不存在（先跑 init）', added: [] };
  let cfg;
  try {
    cfg = readJson(wfPath);
  } catch (e) {
    return { ok: false, reason: `workflow.json 解析失败：${e.message}`, added: [] };
  }
  if (!isPlainObject(cfg)) return { ok: false, reason: 'workflow.json 顶层不是对象', added: [] };

  const { suggested } = analyze(repoRoot);
  const added = [];
  const add = (key, value) => {
    if (hasOwn(cfg, key)) return;
    cfg[key] = value;
    added.push(key);
  };

  if (suggested.layout && Object.values(suggested.layout).some((v) => Array.isArray(v) && v.length)) add('layout', suggested.layout);
  add('onboardingDocs', ['AGENTS.md']);
  if (Array.isArray(suggested.productPaths) && suggested.productPaths.length) add('productPaths', suggested.productPaths);
  if (suggested.securityScan) add('securityScan', suggested.securityScan);
  if (suggested.ci) add('ci', suggested.ci);
  if (suggested.knownIssuesDoc) add('knownIssuesDoc', suggested.knownIssuesDoc);

  const guard = isPlainObject(cfg.engineGuard) ? cfg.engineGuard : null;
  if (!guard) {
    cfg.engineGuard = deriveEngineGuard(cfg);
    added.push('engineGuard');
  } else {
    if (!Array.isArray(guard.bannedLiterals)) {
      guard.bannedLiterals = deriveEngineGuard(cfg).bannedLiterals;
      added.push('engineGuard.bannedLiterals');
    }
    if (!Array.isArray(guard.allowlist)) {
      guard.allowlist = deriveEngineGuard(cfg).allowlist;
      added.push('engineGuard.allowlist');
    }
  }

  if (!added.length) return { ok: true, added: [] };
  const bak = dryRun ? null : backupFile(backupDir, wfPath);
  if (!dryRun) atomicWriteText(wfPath, `${JSON.stringify(cfg, null, 2)}\n`);
  return { ok: true, added, backup: bak, dryRun };
}

function writeEngineLock(repoRoot, { dryRun = false } = {}) {
  const manifestPath = path.join(repoRoot, '.dockmaster', 'engine-manifest.json');
  if (!fs.existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = readJson(manifestPath);
  } catch {
    return null;
  }
  const lock = computeEngineLock(repoRoot, manifest);
  if (!dryRun) writeLock(repoRoot, lock);
  return lock;
}

/**
 * init / new 路径的引擎锁落位（2026-12-19 审查收口）：只在锁文件缺失时生成（首次落位，没有
 * 基线可被洗白）；锁已在时只校验、不重签——重签是「人工确认引擎面改动」的动作，只属于显式的
 * refresh-lock（见 cmdRefreshLock 的注释：刻意不做成 init 的副作用）。此前这三条路径都顺手
 * writeEngineLock，任何一次 init 都会把引擎面漂移洗成新基线，doctor 的漂移判红形同虚设。
 * 返回 { status: 'none' | 'written' | 'ok' | 'drift', lock?, drift? }。
 */
function ensureEngineLock(repoRoot, { dryRun = false } = {}) {
  const manifestPath = path.join(repoRoot, '.dockmaster', 'engine-manifest.json');
  if (!fs.existsSync(manifestPath)) return { status: 'none' };
  let manifest;
  try {
    manifest = readJson(manifestPath);
  } catch {
    return { status: 'none' };
  }
  if (readLock(repoRoot)) {
    const v = verifyLock(repoRoot, manifest);
    return v.ok
      ? { status: 'ok', lock: v.lock }
      : { status: 'drift', drift: v };
  }
  const lock = computeEngineLock(repoRoot, manifest);
  if (!dryRun) writeLock(repoRoot, lock);
  return { status: 'written', lock };
}

function reportEngineLock(result, dryRun) {
  if (result.status === 'none') return;
  const n = Object.keys(result.lock?.files ?? {}).length;
  if (result.status === 'written') {
    console.log(`${dryRun ? '· [dry-run] 将写' : '✓ 已生成'}引擎锁（此前缺失；${n} 个文件）`);
  } else if (result.status === 'ok') {
    console.log(`✓ 引擎锁与引擎文件一致（${n} 个文件；未重签——重签只属于 refresh-lock）`);
  } else {
    const v = result.drift;
    console.warn(`⚠ 引擎锁漂移（${lockDriftSummary(v)}）：未重签——确认引擎面 diff 无误后跑 node .dockmaster/scripts/init.mjs refresh-lock；doctor 会把漂移判红`);
    for (const line of lockDriftLines(v)) console.warn(line);
  }
}

/**
 * refresh-lock：只重签引擎锁，不碰任何其它文件（2026-12-07 架构审查配套）。
 * doctor 把引擎锁漂移当 error 后，引擎面的**有意**改动需要一条明确的「人工确认后重签」
 * 通道——刻意不做成 init 的副作用，避免重签动作被顺手带过。
 */
function cmdRefreshLock(repoRoot, flags) {
  const dryRun = flags.get('dry-run') === true;
  const lock = writeEngineLock(repoRoot, { dryRun });
  if (!lock) die('未找到 .dockmaster/engine-manifest.json，无法计算引擎锁');
  const n = Object.keys(lock.files ?? {}).length;
  console.log(`${dryRun ? '· [dry-run] 将写' : '✓ 已重签'}引擎锁：.dockmaster/engine.lock.json（${n} 个文件，engine ${lock.engine?.version ?? '?'}）`);
  console.log('提示：重签 = 承认引擎面（含 hooks/ 与 scripts/policy.mjs 红线本体）的当前内容为基线，请先确认 diff。');
}

/** 生成/补全 workflow.json 的问答流程。 */
async function generateConfig(repoRoot, flags) {
  const defaults = flags.get('defaults') === true;
  const { repo, merged, suggested } = analyze(repoRoot);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  // def 可能是结构化命令（画像给的数组 / {win32,unix} 平台映射）：缺省生效时原样返回、原样落盘，不经
  // 字符串往返——此前 String(def) 再按逗号拆，命令自带逗号（如 mvn -Dtest=A,B）会被拆坏，平台映射
  // 会变成 "[object Object]"。命令的任何形态都不按逗号拆：多条命令在 workflow.json 里写数组。
  const show = (def) => (Array.isArray(def) ? def.join(' ; ') : String(def ?? ''));
  const ask = async (flagKey, prompt, def) => {
    const explicit = flags.get(flagKey);
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
    if (defaults || !process.stdin.isTTY) return def ?? '';
    const ans = (await rl.question(`${prompt} [${show(def)}]: `)).trim();
    return ans || (def ?? '');
  };

  try {
    const projectName = await ask('project-name', '项目展示名（通知标题/调度任务名）', repo.pkgName ?? path.basename(repoRoot));
    // 合并目标缺省 = 集成分支 develop（引擎不变量：活跃开发分支固定叫 develop；生产分支
    // main/master 由 productionBranch 管）。旧宿主显式改过基准的照旧尊重，问答里可覆盖。
    const baseBranch = await ask('base-branch', '合并目标分支（feature 分支的落点；缺省 develop，不存在会自动创建）', INTEGRATION_BRANCH);
    const testCmdRaw = await ask(
      'test-cmd',
      '验证命令（finish 与门禁都会跑；多条命令生成后在 workflow.json 里写成数组）',
      repo.testScript ?? (merged.ambiguous.testCmd ? '' : suggested.testCmd ?? ''),
    );
    const setupCmd = await ask(
      'setup-cmd',
      '环境准备命令（worktree 建好后自动跑；留空跳过）',
      repo.pm ? ({ npm: 'npm ci', pnpm: 'pnpm install --frozen-lockfile', yarn: 'yarn install --frozen-lockfile', bun: 'bun install --frozen-lockfile' }[repo.pm] ?? '') : suggested.setupCmd ?? '',
    );
    const buildCmd = await ask('build-cmd', '构建命令（留空 = 跳过 build 门禁）', repo.buildScript ?? suggested.buildCmd ?? '');
    const packageManager = await ask('package-manager', '包管理器（npm 系才启用 native addon 扫描）', repo.pm ?? suggested.packageManager ?? 'none');
    const protectedPorts = await ask('protected-ports', '受保护端口（逗号分隔，缺省不启用端口红线）', '');
    const reviewNotes = await ask('review-notes', '审查红线一句话（注入独立审查/spec 提示词，可留空）', '');
    const corePaths = await ask('core-paths', '核心路径（逗号分隔，改动即人工）', (suggested.corePaths ?? []).join(','));
    const releasePaths = await ask('release-paths', '发布流水线路径前缀（逗号分隔）', (suggested.releasePaths ?? []).join(','));
    const uiCheckCmd = await ask('ui-check-cmd', 'UI 冒烟命令（留空 = 不启用 ui_check）', '');
    const gatewayLogDir = await ask('gateway-log-dir', '网关请求日志目录（留空 = 关闭对账）', '');
    const envPrefix = await ask('env-prefix', '通知环境变量前缀（缺省 AGENTS）', 'AGENTS');

    const cfg = { version: WORKFLOW_CONFIG_VERSION, projectName, baseBranch };
    if (isCommandValue(testCmdRaw)) cfg.testCmd = testCmdRaw;
    if (isCommandValue(setupCmd)) cfg.setupCmd = setupCmd;
    // buildCmd 在 schema 与 loader 里都是纯字符串键（不是三形态命令），只认字符串
    if (typeof buildCmd === 'string' && buildCmd.trim()) cfg.buildCmd = buildCmd;
    if (packageManager && packageManager !== 'none') cfg.packageManager = packageManager;
    if (protectedPorts) cfg.protectedPorts = protectedPorts.split(',').map((s) => s.trim()).filter(Boolean);
    if (Array.isArray(corePaths) && corePaths.length) cfg.corePaths = corePaths;
    if (Array.isArray(releasePaths) && releasePaths.length) cfg.releasePaths = releasePaths;
    if (reviewNotes) cfg.reviewNotes = reviewNotes;
    if (uiCheckCmd) cfg.uiCheckCmd = uiCheckCmd;
    if (gatewayLogDir) cfg.gatewayLogDir = gatewayLogDir;
    if (envPrefix && envPrefix !== 'AGENTS') cfg.envPrefix = envPrefix;
    if (suggested.layout && Object.values(suggested.layout).some((v) => Array.isArray(v) && v.length)) cfg.layout = suggested.layout;
    cfg.onboardingDocs = ['AGENTS.md'];
    if (Array.isArray(suggested.productPaths) && suggested.productPaths.length) cfg.productPaths = suggested.productPaths;
    if (suggested.securityScan) cfg.securityScan = suggested.securityScan;
    if (suggested.ci) cfg.ci = suggested.ci;
    if (suggested.knownIssuesDoc) cfg.knownIssuesDoc = suggested.knownIssuesDoc;
    cfg.engineGuard = deriveEngineGuard(cfg);
    return cfg;
  } finally {
    rl.close();
  }
}

function printHandoff() {
  console.log('');
  console.log('════════ 手工收尾清单 ════════');
  console.log('1. 高级字段按需补进 .dockmaster/workflow.json：corePaths（改动即人工）/ releasePaths（发布流水线）/');
  console.log('   worker、review（执行与审查引擎）/ tiers（任务等级凭据）/ obs（网关观测适配器，未配置=观测全关）。');
  console.log('   字段说明见 .dockmaster/reference/orch-config.md 与 .dockmaster/docs/portability.md。');
  console.log('2. 修剪 playbook：.dockmaster/workflows/ 里项目专属手册按本项目重写；');
  console.log('   feature-branch / code-review / docs-sync / worktree-rescue / orchestrator 是通用手册，可留用。');
  console.log('3. 把 .claude/settings.json 一起提交进仓库——团队成员 clone 后开箱即受守卫保护。');
  console.log('   注册真源在 .dockmaster/hosts/*.json；改注册改那里再跑 node .dockmaster/scripts/host-sync.mjs。');
  console.log('4. headless worker 的 Bash 红线 hook 需用户级/机器级注册（见 .dockmaster/workflows/orchestrator.md）。');
  console.log('5. 自检：node .dockmaster/scripts/init.mjs doctor');
  console.log('6. nightly 定时巡检（可选）：node .dockmaster/scripts/orchestrator.mjs schedule install --dry-run');
}

/** @param {Map} flags 解析后的命令行开关
 *  @param {{backupConfig?: boolean}} [opts] backupConfig=false：重建配置前不备份旧 workflow.json（new 专用——
 *      被替换的是整目录拷来的母仓配置，以 git 历史为备份，且 new 刚清空 state/，不再往里写） */
function cmdInit(repoRoot, flags, opts = {}) {
  const hooksOnly = flags.get('hooks-only') === true;
  const force = flags.get('force') === true;
  const skipAgentsMd = flags.get('skip-agents-md') === true;
  const skipTemplates = flags.get('skip-templates') === true;
  const dryRun = flags.get('dry-run') === true;

  if (hooksOnly) {
    syncHostsOrReport(repoRoot, dryRun);
    console.log('');
    console.log(`${dryRun ? '· [dry-run] 将' : '✓ 已'}仅同步项目级宿主 hook 注册（workflow.json 与 AGENTS.md 未改动）`);
    return;
  }

  const wfPath = path.join(repoRoot, '.dockmaster', 'workflow.json');
  const exists = fs.existsSync(wfPath);

  if (exists && !force) {
    console.log(`· ${wfPath} 已存在，原样保留（要按问答重建请加 --force，覆盖前会备份到 ${path.relative(repoRoot, configBackupDir(repoRoot)).replace(/\\/g, '/')}/）`);
    warnForeignConfig(repoRoot, wfPath);
    const m = migrateConfig(repoRoot, { dryRun });
    if (m.ok && m.added.length) console.log(`${dryRun ? '· [dry-run] 将补齐' : '✓ 已补齐'}可移植配置键：${m.added.join(', ')}${m.backup ? `（备份 ${m.backup}）` : ''}`);
    else if (m.ok) console.log('· 可移植配置键已齐备');
    else console.warn(`⚠ ${m.reason}`);

    const gi = ensureGitignore(repoRoot, undefined, { dryRun });
    if (gi.changed) console.log(`${dryRun ? '· [dry-run] 将补 .gitignore：' : '✓ 已补 .gitignore：'}${gi.added.join(', ')}`);
    if (!skipTemplates) ensureFormatTemplates(repoRoot, { dryRun });
    syncHostsOrReport(repoRoot, dryRun);
    if (!skipAgentsMd) {
      let cfg = {};
      try {
        cfg = readJson(wfPath);
      } catch {
        /* 配置损坏时由 doctor 报错；init 不因读不到而崩 */
      }
      const a = analyze(repoRoot);
      ensureAgentsMd(repoRoot, {
        projectName: typeof cfg.projectName === 'string' && cfg.projectName.trim() ? cfg.projectName.trim() : path.basename(repoRoot),
        setupCmd: cfg.setupCmd ?? '',
        buildCmd: cfg.buildCmd ?? '',
        testCmd: cfg.testCmd ?? '',
        ports: Array.isArray(cfg.protectedPorts) ? cfg.protectedPorts : [],
        profiles: a.ids,
        layout: cfg.layout ?? a.suggested.layout,
        format: a.merged.format,
      }, { dryRun });
    }
    const lock = ensureEngineLock(repoRoot, { dryRun });
    reportEngineLock(lock, dryRun);
    printHandoff();
    return;
  }

  // 生成路径：无 workflow.json，或显式 --force
  return generateConfig(repoRoot, flags).then((cfg) => {
    if (exists && !dryRun && opts.backupConfig !== false) {
      const bak = backupFile(configBackupDir(repoRoot), wfPath);
      console.log(`✓ 原 workflow.json 已备份: ${bak}`);
    }
    if (!dryRun) atomicWriteText(wfPath, `${JSON.stringify(cfg, null, 2)}\n`);
    console.log(`${dryRun ? '· [dry-run] 将生成' : '✓ 已生成'} ${wfPath}`);
    if (!cfg.testCmd) console.log('⚠ testCmd 未配置（探测与问答均未给出验证命令）——请确认验证方式后补进 workflow.json。');

    // 集成分支不变量：新配置的合并目标是 develop 时，develop 必须真实存在（生产分支可以叫
    // main 或 master，由 productionBranch 管）。宿主只有 main 是常态——这里不建，迁移场景的
    // 第一次 start/finish 就会被基准分支卡死。显式配置的非 develop 基准不代建（doctor 报）。
    const baseName = cfg.baseBranch || INTEGRATION_BRANCH;
    if (baseName === INTEGRATION_BRANCH) {
      const r = ensureDevelopBranch(repoRoot, { productionBranch: cfg.productionBranch ?? 'main', dryRun });
      if (!r.ok) console.warn(`⚠ 集成分支 ${INTEGRATION_BRANCH} 未能就位：${r.reason}——手工 git branch ${INTEGRATION_BRANCH} <main/master> 后重跑 doctor`);
      else if (r.created) console.log(`${dryRun ? `· [dry-run] 将创建集成分支 ${INTEGRATION_BRANCH}（自 ${r.source}）` : `✓ 集成分支 ${INTEGRATION_BRANCH} 已自 ${r.source} 创建${r.switched ? `，主检出已切到 ${INTEGRATION_BRANCH}` : `（主检出未切换，请手工 git checkout ${INTEGRATION_BRANCH}）`}`}`);
    }

    const gi = ensureGitignore(repoRoot, undefined, { dryRun });
    if (gi.changed) console.log(`${dryRun ? '· [dry-run] 将补 .gitignore：' : '✓ 已补 .gitignore：'}${gi.added.join(', ')}`);
    if (!skipTemplates) ensureFormatTemplates(repoRoot, { dryRun });
    syncHostsOrReport(repoRoot, dryRun);
    if (!skipAgentsMd) {
      ensureAgentsMd(repoRoot, {
        projectName: cfg.projectName,
        setupCmd: cfg.setupCmd ?? '',
        buildCmd: cfg.buildCmd ?? '',
        testCmd: cfg.testCmd ?? '',
        ports: cfg.protectedPorts ?? [],
        profiles: analyze(repoRoot).ids,
        layout: cfg.layout,
        format: analyze(repoRoot).merged.format,
      }, { dryRun });
    }
    reportEngineLock(ensureEngineLock(repoRoot, { dryRun }), dryRun);
    printHandoff();
  });
}

function cmdMigrate(repoRoot, flags) {
  const dryRun = flags.get('dry-run') === true;
  const r = migrateConfig(repoRoot, { dryRun });
  if (!r.ok) die(r.reason);
  // 备份落在运行态目录：migrate 单独跑时不经过 init 的 .gitignore 补齐，这里兜一次「状态面永不入库」
  if (r.backup) {
    const gi = ensureGitignore(repoRoot, undefined, { dryRun });
    if (gi.changed) console.log(`✓ 已补 .gitignore：${gi.added.join(', ')}（备份在运行态目录，不入库）`);
  }
  if (!r.added.length) console.log('· 无需迁移：可移植配置键已齐备');
  else console.log(`${dryRun ? '· [dry-run] 将补齐' : '✓ 已补齐'}：${r.added.join(', ')}${r.backup ? `（备份 ${r.backup}）` : ''}`);
}

function cmdProfile(repoRoot, flags) {
  const a = analyze(repoRoot);
  const out = {
    profiles: a.ids.map((id) => ({ id, title: a.defs.get(id)?.title ?? id })),
    repo: a.repo,
    suggestions: a.suggested,
    ambiguous: a.merged.ambiguous,
    notes: a.merged.notes,
  };
  if (flags.get('json') === true) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(`命中的技术栈画像：${out.profiles.map((p) => `${p.id}（${p.title}）`).join('、') || '（无——需问答/项目画像）'}`);
  if (Object.keys(a.merged.ambiguous).length) console.log(`⚠ 多画像命令冲突（不会自动选）：${JSON.stringify(a.merged.ambiguous)}`);
  console.log('建议配置：');
  console.log(JSON.stringify(out.suggestions, null, 2));
}

/** doctor 的全部检查项（只读，不打印不退出）。upgrade 结束时原地复用做自检。
 *  @returns {{id: string, level: 'ok'|'warn'|'skip'|'error', message: string, [k: string]: unknown}[]} */
function doctorChecks(repoRoot) {
  const checks = [];
  // details（可选）：随检查项进 --json 的结构化明细，如锁漂移的文件清单
  const add = (id, level, message, details) => checks.push({ id, level, message, ...details });

  // 1) manifest
  let manifest = null;
  try {
    manifest = readJson(path.join(repoRoot, '.dockmaster', 'engine-manifest.json'));
    add('manifest', 'ok', 'engine-manifest.json 可读');
  } catch (e) {
    add('manifest', 'error', `engine-manifest.json 不可读：${e.message}`);
  }

  // 2) workflow.json
  const wfPath = path.join(repoRoot, '.dockmaster', 'workflow.json');
  let raw = null;
  if (!fs.existsSync(wfPath)) {
    add('config', 'error', '.dockmaster/workflow.json 不存在（先跑 init init）');
  } else {
    try {
      raw = readJson(wfPath);
      if (!isPlainObject(raw)) throw new Error('顶层不是对象');
      add('config', 'ok', 'workflow.json 可解析');
    } catch (e) {
      raw = null; // 后续配置检查以 loadWorkflowConfig 的结论为准，这里只报解析失败
      add('config', 'error', `workflow.json 不可解析：${e.message}`);
    }
  }

  // 3) 配置校验：与引擎运行时同一把尺——loadWorkflowConfig 抛错 = 所有引擎命令与 hook 都会拒绝启动
  //    （未知顶层键 fail-closed、version 比引擎新、顶层不是对象）；它只告警的问题（嵌套未知键、非法
  //    version）在这里归为 warn，逐条列出。
  if (raw) {
    const notes = [];
    try {
      loadWorkflowConfig(repoRoot, { onWarn: (m) => notes.push(m.replace(/^\[workflow-config\] /, '')) });
      add('config.keys', notes.length ? 'warn' : 'ok', notes.length
        ? `配置可加载，但有 ${notes.length} 处引擎会忽略/按缺省处理的问题：${notes.join('；')}`
        : '配置可加载：顶层键全部已知，version 在引擎支持范围内');
    } catch (e) {
      add('config.keys', 'error', e.message);
    }
  }

  // 4) 轻量类型校验 + 命令/layout 提示
  if (raw) {
    const typeChecks = [
      ['protectedPorts', (v) => Array.isArray(v)],
      ['corePaths', (v) => Array.isArray(v)],
      ['releasePaths', (v) => Array.isArray(v)],
      ['layout', (v) => isPlainObject(v)],
      ['engineGuard', (v) => isPlainObject(v)],
    ];
    for (const [key, ok] of typeChecks) {
      if (hasOwn(raw, key) && !ok(raw[key])) add(`config.type.${key}`, 'error', `${key} 类型不正确`);
    }
    if (!hasOwn(raw, 'testCmd')) add('config.testCmd', 'warn', 'testCmd 未配置：finish 会跳过验证步骤');
    if (!Array.isArray(raw.protectedPorts) || !raw.protectedPorts.length) add('config.protectedPorts', 'warn', 'protectedPorts 为空：端口红线未启用');
    if (isPlainObject(raw.layout)) {
      for (const key of ['codeRoots', 'testRoots', 'docRoots']) {
        for (const rel of Array.isArray(raw.layout[key]) ? raw.layout[key] : []) {
          if (!fs.existsSync(path.join(repoRoot, rel))) add(`layout.${key}:${rel}`, 'warn', `layout.${key} 指向的目录不存在：${rel}`);
        }
      }
    } else if (!hasOwn(raw, 'layout')) {
      add('config.layout', 'warn', 'layout 未配置：分级/巡检/端口扫描回落 node-ts 形态（src/、/test/、// 注释）');
    }
    if (!hasOwn(raw, 'engineGuard')) add('config.engineGuard', 'warn', 'engineGuard 未配置：可移植门禁没有项目字面量清单');
  }

  // 5) baseBranch 是否存在（显式配置原样校验；未配置缺省 develop——集成分支不变量，
  //    正常由 init/new/feature-branch 自动创建，缺失即提示补建）
  if (raw) {
    const cfgBase = typeof raw.baseBranch === 'string' && raw.baseBranch.trim() ? raw.baseBranch.trim() : null;
    const effective = cfgBase ?? INTEGRATION_BRANCH;
    try {
      const branches = execFileSync('git', ['branch', '--list', '--format=%(refname:short)'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      if (branches.includes(effective)) {
        add('git.baseBranch', 'ok', cfgBase ? `baseBranch ${effective} 存在` : `baseBranch 未配置，缺省 ${effective} 已存在`);
      } else {
        const hint = cfgBase
          ? `baseBranch ${effective} 不存在（当前分支：${branches.join(', ') || '无'}）——修正 workflow.json 或先建分支`
          : `baseBranch 未配置，缺省 ${effective} 不存在——init/new 会自动创建，或手工 git branch ${effective} main`;
        add('git.baseBranch', 'warn', hint);
      }
    } catch {
      add('git.baseBranch', 'skip', 'git 不可用，跳过分支检查');
    }
  }

  // 6) host 漂移
  try {
    const r = spawnSync(process.execPath, [path.join(repoRoot, '.dockmaster', 'scripts', 'host-sync.mjs'), '--check'], { cwd: repoRoot, encoding: 'utf8' });
    add('hosts', r.status === 0 ? 'ok' : 'error', r.status === 0 ? '宿主 hook 注册与 .dockmaster/hosts/*.json 一致' : `宿主 hook 注册漂移：${(r.stdout || r.stderr || '').trim().split(/\r?\n/).slice(-3).join(' / ')}`);
  } catch (e) {
    add('hosts', 'skip', `host-sync 不可用：${e.message}`);
  }

  // 7) portability-lint（双向棘轮：超基线违规、低于基线棘轮已松，都判红）
  try {
    const r = checkAgainstBaseline(repoRoot);
    const loose = r.loosened?.length ?? 0;
    const bad = r.violations.length + loose;
    add('portability', bad ? 'error' : 'ok', bad
      ? `基线失守：${r.violations.length} 个模式超出基线、${loose} 个低于基线（项目字面量只许住 workflow.json；低于基线跑 portability-lint --update-baseline 下调）`
      : `通过（${r.hits.length} 处存量在基线内）`);
  } catch (e) {
    add('portability', 'error', `portability-lint 失败：${e.message}`);
  }

  // 8) 引擎锁漂移（2026-12-07 架构审查：此前只 warn，「引擎面只读」在机器门禁上不成立——
  //    被篡改的 hooks/policy.mjs（红线本体）合并后门禁仍绿。现在漂移 = error，
  //    开发期临时放行 <envPrefix>_ALLOW_LOCK_DRIFT=1（降级 warn），有意改动经人工确认后
  //    用 `init.mjs refresh-lock` 重签。）
  if (manifest) {
    const lock = readLock(repoRoot);
    const lockDriftHatch = `${hatchPrefix(repoRoot)}_ALLOW_LOCK_DRIFT`;
    const allowDrift = process.env[lockDriftHatch] === '1';
    if (!lock) {
      add('engine.lock', allowDrift ? 'warn' : 'error', `引擎锁缺失——跑 node .dockmaster/scripts/init.mjs refresh-lock 生成（开发期临时放行：${lockDriftHatch}=1）`);
    } else {
      const v = verifyLock(repoRoot, manifest);
      if (v.ok) {
        add('engine.lock', 'ok', `引擎锁与文件一致（${lock.engine?.version ?? '?'}）`);
      } else {
        const tail = allowDrift
          ? `（${lockDriftHatch}=1 已降级为 warn）`
          : `——引擎面（hooks/ 与 scripts/policy.mjs 是红线本体）被改动即视为授权面被改：确认 diff 无误后跑 node .dockmaster/scripts/init.mjs refresh-lock 重签；开发期临时放行 ${lockDriftHatch}=1`;
        // 点名到文件：只报计数时「extra=37」没人知道该删哪个
        add(
          'engine.lock',
          allowDrift ? 'warn' : 'error',
          [`引擎锁漂移：${lockDriftSummary(v)}`, ...lockDriftLines(v), tail].join('\n'),
          { files: { missing: v.missing, changed: v.changed, extra: v.extra } },
        );
      }
    }
  }

  // 9) .gitignore / AGENTS.md
  const missing = gitignoreMissing(repoRoot);
  add('gitignore', missing.length ? 'warn' : 'ok', missing.length ? `.gitignore 缺运行期目录：${missing.join(', ')}` : '.gitignore 覆盖运行期目录');
  add('agents-md', fs.existsSync(path.join(repoRoot, 'AGENTS.md')) ? 'ok' : 'warn', fs.existsSync(path.join(repoRoot, 'AGENTS.md')) ? 'AGENTS.md 存在' : 'AGENTS.md 缺失');

  // 9c) 格式/配置模板：画像声明 format 时，项目根应已落盘（只 warn，不阻断存量项目）
  try {
    const entries = analyze(repoRoot).merged.format;
    if (!Array.isArray(entries) || !entries.length) {
      add('templates', 'skip', '当前项目画像未声明格式模板');
    } else {
      const missingTargets = [];
      const notes = [];
      for (const entry of entries) {
        const src = path.join(repoRoot, '.dockmaster', 'templates', String(entry.template ?? ''));
        const toFile = path.join(repoRoot, String(entry.to ?? ''));
        if (!fs.existsSync(src)) {
          notes.push(`引擎模板缺失 ${entry.template}`);
          continue;
        }
        if (!fs.existsSync(toFile)) {
          missingTargets.push(String(entry.to ?? ''));
          continue;
        }
        let same = false;
        try {
          same = fs.readFileSync(src).equals(fs.readFileSync(toFile));
        } catch {
          /* 读取失败按「不同」处理，不影响判定 */
        }
        notes.push(same ? `${entry.to} 已落盘` : `${entry.to} 已按项目定制`);
      }
      const templateBroken = notes.some((n) => n.startsWith('引擎模板缺失'));
      const parts = [];
      if (missingTargets.length) parts.push(`缺少 ${missingTargets.join('、')}（跑 init init 落盘）`);
      parts.push(...notes);
      add('templates', missingTargets.length || templateBroken ? 'warn' : 'ok', parts.join('；'));
    }
  } catch (e) {
    add('templates', 'warn', `格式模板检查失败：${e.message}`);
  }

  // 9b) 布局（layout v4）：状态面唯一、不被跟踪、项目面被 manifest 覆盖
  const layout = loadLayout(repoRoot);
  const stateDir = path.join(repoRoot, layout.state);
  const relState = path.relative(repoRoot, stateDir).replace(/\\/g, '/');
  add('layout', 'ok', fs.existsSync(stateDir) ? `状态面 ${relState}（layout v${layout.version || 4}）` : `状态面待创建：${relState}`);

  const trackedState = gitOut(repoRoot, ['ls-files', relState]);
  if (trackedState) add('layout.state-tracked', 'error', `状态面有 ${trackedState.split(/\r?\n/).length} 个文件被 git 跟踪（运行期产物不入库）`);

  if (manifest && isPlainObject(manifest.project)) {
    const roots = ['config', 'code', 'docs', 'evals'].flatMap((k) => (Array.isArray(manifest.project[k]) ? manifest.project[k] : []));
    const uncovered = [];
    const walkProject = (dir) => {
      let entries = [];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const abs = path.join(dir, e.name);
        if (e.isDirectory()) walkProject(abs);
        else {
          const rel = path.relative(repoRoot, abs).replace(/\\/g, '/');
          if (!roots.some((r) => rel === r || rel.startsWith(r.endsWith('/') ? r : `${r}/`))) uncovered.push(rel);
        }
      }
    };
    walkProject(path.join(repoRoot, layout.project));
    add('layout.project', uncovered.length ? 'warn' : 'ok', uncovered.length ? `project/ 下有 ${uncovered.length} 个文件未被 manifest.project 覆盖：${uncovered.slice(0, 5).join(', ')}` : '项目面文件全部被 manifest.project 覆盖');
  }

  // 10) 画像信息
  try {
    const a = analyze(repoRoot);
    add('profiles', a.ids.length ? 'ok' : 'warn', a.ids.length ? `命中画像：${a.ids.join(', ')}` : '未命中任何内置画像（需问答或项目画像）');
  } catch (e) {
    add('profiles', 'warn', `画像探测失败：${e.message}`);
  }

  return checks;
}

/** 输出 doctor 结果（文本或 --json）；返回 error 数，退出码由调用方决定。 */
function reportDoctor(checks, { json = false } = {}) {
  const errors = checks.filter((c) => c.level === 'error');
  if (json) {
    console.log(JSON.stringify({ ok: errors.length === 0, checks }, null, 2));
  } else {
    for (const c of checks) console.log(`${c.level === 'ok' ? '✓' : c.level === 'warn' ? '⚠' : c.level === 'skip' ? '·' : '✗'} [${c.id}] ${c.message}`);
    console.log(errors.length ? `\n✗ doctor 失败：${errors.length} 个 error` : '\n✓ doctor 通过');
  }
  return errors.length;
}

/** 逃生口前缀：与 policy.mjs 同源（workflow.json 的 envPrefix，缺省 AGENTS）。doctor 在配置本身报错时
 *  也要能跑完，所以不经过会抛错的 loadWorkflowConfig——只读原始 JSON 的这一个键。 */
function hatchPrefix(repoRoot) {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(repoRoot, '.dockmaster', 'workflow.json'), 'utf8').replace(/^\uFEFF/, ''));
    return typeof raw?.envPrefix === 'string' && raw.envPrefix.trim() ? raw.envPrefix.trim() : 'AGENTS';
  } catch {
    return 'AGENTS';
  }
}

function cmdDoctor(repoRoot, flags) {
  process.exit(reportDoctor(doctorChecks(repoRoot), { json: flags.get('json') === true }) ? 1 : 0);
}

function copyRecursive(src, dest, dryRun, copied, root) {
  let st;
  try {
    st = fs.statSync(src);
  } catch {
    return;
  }
  if (st.isDirectory()) {
    if (!dryRun) fs.mkdirSync(dest, { recursive: true });
    for (const name of fs.readdirSync(src)) {
      if (name.startsWith('.') && name !== '.dockmaster') continue; // 跳过 .git 等
      copyRecursive(path.join(src, name), path.join(dest, name), dryRun, copied, root);
    }
    return;
  }
  if (!dryRun) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
  copied.push(path.relative(root, dest).replace(/\\/g, '/'));
}

const MANIFEST_REL = '.dockmaster/engine-manifest.json';
const WORKFLOW_REL = '.dockmaster/workflow.json';

/** 版本门（升级的任何写入之前）。同版本允许重跑（幂等）。
 *  descriptorVersion / layout.version 与目标不同、且本引擎没有对应迁移步骤时拒绝：upgrade 只换引擎面
 *  文件，不迁移配置、不搬迁目录——硬升会让宿主的 workflow.json / state/ / project/ 与新引擎对不上。 */
function gateUpgradeVersions(src, dst) {
  if (!dst) return; // 目标没有 manifest：全新安装，没有可比的基线
  if (!parseSemver(src.version) || !parseSemver(dst.version)) {
    die(`无法比较引擎版本（引擎源 ${JSON.stringify(src.version)} / 本仓 ${JSON.stringify(dst.version)}；应为 semver，如 1.2.3）——拒绝升级。请修正 engine-manifest.json 的 version 后重试`);
  }
  if (compareSemver(src.version, dst.version) < 0) {
    die(`拒绝降级：引擎源 ${src.version} 低于本仓 ${dst.version}。要回到旧版本请从升级前副本（.dockmaster/state/backups/upgrade-<时间戳>/）或 git 历史恢复，不要用 upgrade`);
  }
  const v = (x) => (Number.isInteger(x) ? `v${x}` : '未声明');
  if (src.descriptorVersion !== dst.descriptorVersion) {
    die(`descriptorVersion 不同（引擎源 ${v(src.descriptorVersion)} / 本仓 ${v(dst.descriptorVersion)}），而本版本的 upgrade 没有对应的配置迁移步骤——拒绝升级。请等带迁移步骤的引擎版本，或按该版本的发行说明手工迁移 workflow.json 与 engine-manifest.json 后再升级`);
  }
  if (src.layout?.version !== dst.layout?.version) {
    die(`layout.version 不同（引擎源 ${v(src.layout?.version)} / 本仓 ${v(dst.layout?.version)}），而本版本的 upgrade 没有对应的目录布局迁移步骤——拒绝升级（upgrade 只替换引擎面文件，不搬迁 state/ 与 project/）。请按该版本的发行说明手工迁移后再升级`);
  }
}

/** 升级事务日志（落备份目录）：进程中途被杀时，接手者据此知道哪些文件被覆盖/新建、该从哪恢复。 */
function writeTransaction(backupDir, journal) {
  atomicWriteText(path.join(backupDir, 'transaction.json'), `${JSON.stringify(journal, null, 2)}\n`);
}

/** 上次没跑完的升级（日志状态停在 applying = 进程在应用阶段被杀，回滚没来得及执行）。 */
function incompleteUpgrades(repoRoot) {
  const root = backupsRoot(repoRoot);
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || !e.name.startsWith('upgrade-')) continue;
    const dir = path.join(root, e.name);
    try {
      if (readJson(path.join(dir, 'transaction.json'))?.status === 'applying') out.push(dir);
    } catch {
      /* 没有可读日志的目录不是升级事务 */
    }
  }
  return out;
}

/** 逐级建目录，记录**新建**的各级目录（仓库相对路径，供回滚删除）。中途撞上同名文件即报错。 */
function mkdirTracked(repoRoot, absDir, createdDirs) {
  let cur = repoRoot;
  for (const seg of path.relative(repoRoot, absDir).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    if (fs.existsSync(cur)) {
      if (!fs.statSync(cur).isDirectory()) throw new Error(`${path.relative(repoRoot, cur).replace(/\\/g, '/')} 被一个同名文件占用，无法创建目录`);
      continue;
    }
    fs.mkdirSync(cur);
    createdDirs.push(path.relative(repoRoot, cur).replace(/\\/g, '/'));
  }
}

/** 删除 files 后会变空的目录（子目录在前；只看到二级目录为止，.dockmaster/scripts 这类顶层引擎目录不删）。 */
function dirsEmptiedBy(repoRoot, files) {
  const doomed = new Set(files);
  const out = [];
  const visit = (abs, rel) => {
    let allGone = true;
    for (const name of fs.readdirSync(abs)) {
      const childRel = `${rel}/${name}`;
      if (doomed.has(childRel)) continue;
      if (fs.statSync(path.join(abs, name)).isDirectory()) {
        if (visit(path.join(abs, name), childRel)) out.push(childRel);
        else allGone = false;
      } else allGone = false;
    }
    return allGone;
  };
  for (const rootRel of new Set(files.map((f) => f.split('/').slice(0, 2).join('/')))) {
    if (fs.existsSync(path.join(repoRoot, rootRel))) visit(path.join(repoRoot, rootRel), rootRel);
  }
  return out;
}

/** 回滚：删除事务新建的文件与目录，把备份拷回被覆盖/删除的文件（先删再拷：目标可能是只读位）。逐项尽力，
 *  不因单项失败中断。@returns {string[]} 未能恢复的项（空 = 已回到升级前）。 */
function rollbackUpgrade(repoRoot, backupDir, journal) {
  const failed = [];
  for (const rel of journal.created) {
    try {
      // 清单是「计划新建」（先于写入落盘），其中可能有从未创建的：按不存在处理，不要让
      // rmSync 在「父路径是普通文件」等场景抛 ENOTDIR 把一次完整回滚误报成未完成
      const target = path.join(repoRoot, rel);
      if (fs.existsSync(target)) fs.rmSync(target, { force: true });
    } catch (e) {
      failed.push(`${rel}（新建文件删除失败：${e.message}）`);
    }
  }
  for (const [rel, meta] of Object.entries(journal.backedUp)) {
    const target = path.join(repoRoot, rel);
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.rmSync(target, { force: true });
      fs.copyFileSync(path.join(backupDir, rel), target);
      if (Number.isInteger(meta.mode)) {
        try {
          fs.chmodSync(target, meta.mode & 0o777);
        } catch {
          /* 平台不认权限位时按缺省权限落盘 */
        }
      }
    } catch (e) {
      failed.push(`${rel}（恢复失败：${e.message}）`);
    }
  }
  for (const rel of [...journal.createdDirs].reverse()) {
    try {
      fs.rmdirSync(path.join(repoRoot, rel));
    } catch {
      /* 非空 = 里面有没能删掉的新文件，已在 failed 里 */
    }
  }
  return failed;
}

const relOf = (repoRoot, abs) => path.relative(repoRoot, abs).replace(/\\/g, '/');

/**
 * upgrade：事务化升级引擎面。
 *   版本门（不写盘）→ 计划 → 备份 → 暂存并按源锁校验 → 应用 → 用新锁对目标校验 → 落锁提交；
 *   提交前任一步失败 → 从备份回滚到升级前，任何失败路径下目标不会停在半新半旧。
 * 修剪：「旧锁（宿主升级前的 engine.lock.json）里有、新锁（引擎源）里没有」= 引擎删掉/改名的陈旧文件，
 *   默认删除并逐个打印；--dry-run 只列；--no-prune 保留。不在任何锁里的文件不动（可能是宿主自有）：
 *   结尾提示、doctor 点名。
 */
function cmdUpgrade(repoRoot, flags) {
  const from = typeof flags.get('from') === 'string' ? flags.get('from').trim() : '';
  if (!from) die('缺少 --from <引擎源根或 .dockmaster 目录>');
  const dryRun = flags.get('dry-run') === true;
  const prune = flags.get('no-prune') !== true;

  for (const dir of incompleteUpgrades(repoRoot)) {
    console.warn(`⚠ 发现未完成的升级事务：${relOf(repoRoot, dir)}（上次升级在应用阶段被中断，目标可能半新半旧）。它的 transaction.json 记录了被覆盖/新建的文件与升级前副本——先恢复再升级；重跑会以当前状态为新的回滚基线。`);
  }

  // ── 1. 预检：以下任何一步拒绝都不写盘 ──
  const fromAbs = path.resolve(repoRoot, from);
  const srcAgents = fromAbs.endsWith('.dockmaster') ? fromAbs : path.join(fromAbs, '.dockmaster');
  if (!fs.existsSync(path.join(srcAgents, 'engine-manifest.json'))) die(`${srcAgents} 不是引擎模板（缺 engine-manifest.json）`);
  let srcManifest;
  try {
    srcManifest = readJson(path.join(srcAgents, 'engine-manifest.json'));
  } catch (e) {
    die(`${srcAgents}/engine-manifest.json 不可解析：${e.message}`);
  }
  if (!isPlainObject(srcManifest)) die(`${srcAgents}/engine-manifest.json 顶层不是对象`);

  // 引擎源的锁先过校验，再动目标的任何文件（2026-12-19 审查：此前「拒绝升级」发生在所有写入之后，
  // 目标已被改成半完成状态）：
  //   - 没有锁 = 不是完整的引擎发行面（完整的发行面自带锁），不能当基线；
  //   - 锁与源自己的引擎文件不一致 = 源改过未重签，同样不能当基线——否则 upgrade 就成了
  //     把任意改动盖成新基线的通道。
  const srcRoot = path.dirname(srcAgents);
  const srcLock = readLock(srcRoot);
  if (!srcLock || !isPlainObject(srcLock.files)) {
    die(`${srcAgents} 没有 engine.lock.json（或它不可解析）——不是完整的引擎发行面，拒绝升级。先在引擎源里生成锁（node .dockmaster/scripts/init.mjs refresh-lock）再试。`);
  }
  const sv = verifyLock(srcRoot, srcManifest);
  if (!sv.ok) {
    die(`引擎源自身的锁与引擎文件不一致（${lockDriftSummary(sv)}），拒绝以它为基线升级。先在引擎源里确认 diff 并重签（node .dockmaster/scripts/init.mjs refresh-lock），或换一个干净的引擎源。`);
  }
  // 锁的条目接下来会被当成路径逐个读写：必须都是仓库内的安全相对路径
  const unsafe = Object.keys(srcLock.files).filter((rel) => !isSafeRel(rel));
  if (unsafe.length) die(`引擎源的锁含非法路径（绝对路径 / .. / 反斜杠），拒绝升级：${unsafe.slice(0, 5).join(', ')}${unsafe.length > 5 ? '…' : ''}`);

  let dstManifest = null;
  try {
    dstManifest = readJson(path.join(repoRoot, MANIFEST_REL));
  } catch {
    dstManifest = null;
  }
  gateUpgradeVersions(srcManifest, dstManifest);
  const oldLock = dstManifest ? readLock(repoRoot) : null; // 宿主现有的锁：陈旧文件的身份依据，必须在任何改动之前读

  // ── 2. 计划（不写盘；dry-run 到此为止）──
  // 项目面保护：目标 manifest 的 project 路径一律不覆盖
  const protectedPaths = [];
  for (const key of ['config', 'code', 'docs', 'evals']) {
    for (const rel of Array.isArray(dstManifest?.project?.[key]) ? dstManifest.project[key] : []) protectedPaths.push(rel);
  }
  const isProtected = (rel) => protectedPaths.some((p) => rel === p || rel.startsWith(p.endsWith('/') ? p : `${p}/`));

  // manifest 合并：引擎面/版本取源，project 段与基线路径保留目标自己的
  // （project 段是项目数据；整文件覆盖会把源项目的门禁/手册路径带过来）
  const mergedManifest = {
    ...srcManifest,
    project: dstManifest?.project ?? { config: [WORKFLOW_REL] },
    portabilityLint: {
      ...(srcManifest.portabilityLint ?? {}),
      baseline: dstManifest?.portabilityLint?.baseline ?? srcManifest.portabilityLint?.baseline ?? '.dockmaster/portability-baseline.json',
    },
  };
  const manifestText = `${JSON.stringify(mergedManifest, null, 2)}\n`;
  // 锁的基线取引擎源的 files，只把 manifest 这一项换成目标合并后 manifest 的哈希：目标的
  // manifest = 源的引擎面 + 目标自己的 project 段与基线路径，与源的 manifest 不是同一份，而锁把
  // manifest 自身也哈希了（2026-12-19 审查：原样照抄源的锁，升级后 doctor 必红）。其余条目保持
  // 源的——拷贝不完整时校验会报 missing，而不是被「对目标现算」盖成新基线。
  const newLock = { ...srcLock, generatedAt: new Date().toISOString(), files: { ...srcLock.files, [MANIFEST_REL]: hashEngineText(manifestText) } };

  const fileState = (rel) => {
    const target = path.join(repoRoot, rel);
    if (!fs.existsSync(target)) return 'add';
    if (fs.statSync(target).isDirectory()) return 'blocked';
    try {
      return hashEngineText(fs.readFileSync(target, 'utf8')) === srcLock.files[rel] ? 'same' : 'update';
    } catch {
      return 'update'; // 读不了（权限等）：按「将被覆盖」处理，备份阶段会再报错
    }
  };
  const files = Object.keys(srcLock.files).filter((rel) => rel !== MANIFEST_REL).sort()
    .map((rel) => ({ rel, protected: isProtected(rel), state: fileState(rel) }));
  const blocked = files.filter((f) => f.state === 'blocked');
  if (blocked.length) die(`目标路径被同名目录占用，无法写入引擎文件：${blocked.map((f) => f.rel).join(', ')}——先移走这些目录再升级（未做任何改动）`);
  const toApply = files.filter((f) => !f.protected);
  const skipped = files.filter((f) => f.protected);
  const count = (state) => toApply.filter((f) => f.state === state).length;

  const newRels = new Set(Object.keys(newLock.files));
  const stale = oldLock && isPlainObject(oldLock.files)
    ? Object.keys(oldLock.files).filter((rel) => isSafeRel(rel) && !newRels.has(rel) && !isProtected(rel) && fs.existsSync(path.join(repoRoot, rel))).sort()
    : [];
  const pruned = prune ? stale : [];
  const keptStale = prune ? [] : stale;
  const emptiedDirs = dirsEmptiedBy(repoRoot, pruned);
  const migration = migrateConfig(repoRoot, { dryRun: true }); // 只取「将补哪些键」用于展示；真正写入在事务内

  if (dryRun) {
    console.log(`· [dry-run] 升级引擎面 ${dstManifest?.version ?? '（未安装）'} → ${srcManifest.version}（来自 ${srcAgents}）`);
    console.log(`· [dry-run] 引擎文件 ${toApply.length} 个：更新 ${count('update')}、新增 ${count('add')}、不变 ${count('same')}${skipped.length ? `；跳过项目面 ${skipped.length} 项` : ''}`);
    if (pruned.length) console.log(`· [dry-run] 将修剪 ${pruned.length} 个陈旧引擎文件（在旧锁里、不在新锁里）：\n${pruned.map((rel) => `    ${rel}`).join('\n')}${emptiedDirs.length ? `\n  并清理因此变空的目录 ${emptiedDirs.length} 个：${emptiedDirs.join(', ')}` : ''}`);
    if (keptStale.length) console.log(`· [dry-run] --no-prune：保留 ${keptStale.length} 个陈旧引擎文件（doctor 会把它们判为锁漂移 extra）：${keptStale.join(', ')}`);
    if (dstManifest && !oldLock) console.log('· [dry-run] 宿主没有 engine.lock.json：无法识别陈旧引擎文件，本次不修剪');
    if (migration.ok && migration.added.length) console.log(`· [dry-run] 将补齐配置键：${migration.added.join(', ')}`);
    console.log(`· [dry-run] 备份与暂存将写入 ${relOf(repoRoot, backupsRoot(repoRoot))}/upgrade-<时间戳>/（本次未落盘）`);
    return;
  }

  // ── 3-6. 事务 ──
  const stamp = stampNow();
  let name = `upgrade-${stamp}`;
  for (let n = 2; fs.existsSync(path.join(backupsRoot(repoRoot), name)); n += 1) name = `upgrade-${stamp}.${n}`;
  const backupDir = path.join(backupsRoot(repoRoot), name);
  const stageDir = path.join(backupsRoot(repoRoot), `.${name}.staging`);
  const journal = {
    status: 'planning',
    startedAt: new Date().toISOString(),
    engine: { from: dstManifest?.version ?? null, to: srcManifest.version, source: srcAgents },
    // rel -> { mode }：被覆盖/删除前的副本（按仓库相对路径存在本目录）
    backedUp: {},
    // 本次事务新建的文件与目录（回滚时删除）
    created: [],
    createdDirs: [],
    pruned: [],
    removedDirs: [],
  };
  let verified = null;
  let m = null;
  try {
    fs.rmSync(stageDir, { recursive: true, force: true }); // 上次中断遗留的暂存
    fs.mkdirSync(backupDir, { recursive: true });
    writeTransaction(backupDir, journal);

    // 3) 备份：将被覆盖/删除/改写的每个目标文件
    const toBackup = [...new Set([...toApply.filter((f) => f.state !== 'add').map((f) => f.rel), ...pruned, MANIFEST_REL, LOCK_FILE, WORKFLOW_REL])];
    for (const rel of toBackup) {
      const target = path.join(repoRoot, rel);
      if (!fs.existsSync(target) || !fs.statSync(target).isFile()) continue;
      fs.mkdirSync(path.dirname(path.join(backupDir, rel)), { recursive: true });
      fs.copyFileSync(target, path.join(backupDir, rel));
      journal.backedUp[rel] = { mode: fs.statSync(target).mode };
    }
    writeTransaction(backupDir, journal);
    console.log(`✓ 已备份 ${Object.keys(journal.backedUp).length} 个文件 → ${relOf(repoRoot, backupDir)}/`);

    // 4) 暂存 + 按引擎源的锁校验：目标被碰到之前，先确认副本完整（源在预检之后被改、拷贝损坏都在这里拦）
    for (const f of toApply) {
      fs.mkdirSync(path.dirname(path.join(stageDir, f.rel)), { recursive: true });
      fs.copyFileSync(path.join(srcRoot, f.rel), path.join(stageDir, f.rel));
    }
    const corrupted = toApply.map((f) => f.rel).filter((rel) => hashEngineText(fs.readFileSync(path.join(stageDir, rel), 'utf8')) !== srcLock.files[rel]);
    if (corrupted.length) {
      throw new Error(`暂存副本与引擎源的锁不一致（引擎源在升级过程中被改动，或拷贝损坏）：${corrupted.slice(0, 5).join(', ')}${corrupted.length > 5 ? '…' : ''}`);
    }
    console.log(`✓ 已暂存 ${toApply.length} 个文件，按引擎源的锁校验通过`);

    // 5) 应用。新建文件清单**先于**任何写入落盘：进程中途被杀时，磁盘上的日志必须覆盖所有
    //    可能已新建的文件/目录（多列无害——回滚按 force 删除）。
    journal.status = 'applying';
    journal.created = toApply.filter((f) => f.state === 'add').map((f) => f.rel);
    writeTransaction(backupDir, journal);
    for (const f of toApply) {
      const target = path.join(repoRoot, f.rel);
      const dirsBefore = journal.createdDirs.length;
      mkdirTracked(repoRoot, path.dirname(target), journal.createdDirs);
      if (journal.createdDirs.length !== dirsBefore) writeTransaction(backupDir, journal);
      fs.copyFileSync(path.join(stageDir, f.rel), target);
    }
    atomicWriteText(path.join(repoRoot, MANIFEST_REL), manifestText);
    for (const rel of pruned) {
      fs.rmSync(path.join(repoRoot, rel), { force: true });
      journal.pruned.push(rel);
    }
    for (const rel of emptiedDirs) {
      try {
        fs.rmdirSync(path.join(repoRoot, rel));
        journal.removedDirs.push(rel);
      } catch {
        /* 不为空（有未列入的条目）就留着 */
      }
    }
    m = migrateConfig(repoRoot, { backupDir });
    writeTransaction(backupDir, journal);

    // 6) 用新锁对目标校验 → 落锁提交
    verified = verifyLock(repoRoot, mergedManifest, newLock);
    const fatal = [...verified.missing, ...verified.changed].filter((rel) => !isProtected(rel));
    if (fatal.length) {
      throw new Error(`应用后目标与引擎源的锁不一致（${lockDriftSummary(verified)}）：${fatal.slice(0, 5).join(', ')}${fatal.length > 5 ? '…' : ''}`);
    }
    writeLock(repoRoot, newLock);
    journal.status = 'applied';
    journal.finishedAt = new Date().toISOString();
    writeTransaction(backupDir, journal);
  } catch (e) {
    const failed = rollbackUpgrade(repoRoot, backupDir, journal);
    fs.rmSync(stageDir, { recursive: true, force: true });
    journal.error = e.message;
    journal.rollbackFailed = failed;
    journal.status = failed.length ? 'rollback-incomplete' : 'rolled-back';
    try {
      writeTransaction(backupDir, journal);
    } catch {
      /* 日志写不进去也不影响下面的报错 */
    }
    if (failed.length) {
      die(`升级失败：${e.message}\n回滚未完成——以下文件未能恢复到升级前，目标可能半新半旧；请手工从 ${backupDir} 按相对路径拷回：\n${failed.map((x) => `    ${x}`).join('\n')}`);
    }
    die(`升级失败，已回滚到升级前：${e.message}\n（升级前副本与事务日志：${backupDir}）`);
  }
  fs.rmSync(stageDir, { recursive: true, force: true });

  // ── 提交完成之后的收尾（失败只告警，不回滚：引擎面已按新锁校验一致）──
  console.log(`✓ 升级引擎面 ${dstManifest?.version ?? '（未安装）'} → ${srcManifest.version}：更新 ${count('update')}、新增 ${count('add')}、不变 ${count('same')}（来自 ${srcAgents}）`);
  if (skipped.length) console.log(`· 跳过项目面 ${skipped.length} 项：${skipped.slice(0, 8).map((f) => f.rel).join(', ')}${skipped.length > 8 ? '…' : ''}`);
  if (pruned.length) {
    console.log(`✓ 已修剪 ${pruned.length} 个陈旧引擎文件（在旧锁里、不在新锁里）：`);
    for (const rel of pruned) console.log(`    ${rel}`);
    if (journal.removedDirs.length) console.log(`✓ 已清理因此变空的目录 ${journal.removedDirs.length} 个：${journal.removedDirs.join(', ')}`);
  }
  // 注意：--no-prune 之后这些文件就**不再在任何锁里**（本次已换上新锁），下次 upgrade 认不出它们，
  // 不会再提「重跑可修剪」——只能手工处理。
  if (keptStale.length) console.warn(`⚠ --no-prune：保留了 ${keptStale.length} 个陈旧引擎文件：${keptStale.join(', ')}。它们从此不在任何锁里，doctor 会一直判为锁漂移（extra）；确认不要了请手工删除`);
  if (dstManifest && !oldLock) console.warn('⚠ 宿主此前没有 engine.lock.json：无法识别陈旧引擎文件，本次未修剪');
  if (m?.ok && m.added.length) console.log(`✓ 已补齐配置键：${m.added.join(', ')}（原配置备份在 ${relOf(repoRoot, backupDir)}/）`);
  const protectedDrift = [...verified.missing, ...verified.changed].filter(isProtected);
  if (protectedDrift.length) console.warn(`⚠ 项目面保护，未覆盖 ${protectedDrift.length} 个与引擎源不同的文件（doctor 会把它们判为锁漂移）：${protectedDrift.slice(0, 8).join(', ')}${protectedDrift.length > 8 ? '…' : ''}`);
  const extras = verified.extra.filter((rel) => !keptStale.includes(rel));
  if (extras.length) console.warn(`⚠ 不在任何锁里的多余文件 ${extras.length} 个（可能是宿主自有，未改动；doctor 会点名）：${extras.slice(0, 20).join(', ')}${extras.length > 20 ? '…' : ''}`);
  console.log(`✓ 已写引擎锁（基线取自引擎源；${Object.keys(newLock.files).length} 个文件），应用后校验一致`);
  try {
    registerHooks(repoRoot);
  } catch (e) {
    console.warn(`⚠ 宿主 hook 注册 / 技能投影同步失败：${e.message}——引擎面已升级完成，可重跑 node .dockmaster/scripts/init.mjs --hooks-only`);
  }
  console.log('✓ 升级完成。下一步：');
  console.log('  node .dockmaster/project/gate/test-gate.mjs   # 宿主门禁（引擎自测 + doctor）');
  console.log(`  升级前副本在 ${relOf(repoRoot, backupDir)}/（运行态，不入库）；回退 = 把其中文件按相对路径拷回`);
  if (flags.get('skip-doctor') === true) {
    console.log('· 已跳过自检（--skip-doctor）；之后可手动跑 node .dockmaster/scripts/init.mjs doctor');
  } else {
    console.log('── 自检（doctor；--skip-doctor 可跳过）──');
    // 自检是「顺带」的：它自己出错不能把一次已提交的升级变成非 0 退出
    try {
      if (reportDoctor(doctorChecks(repoRoot))) console.log('⚠ 自检有 error：按上面的提示修复（多数是升级前就存在的宿主配置问题），不影响本次升级结果');
    } catch (e) {
      console.warn(`⚠ 自检未能完成：${e.message}——引擎面已升级完成，可手动跑 node .dockmaster/scripts/init.mjs doctor`);
    }
  }
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0] ?? 'init';
  const repoRoot = findRepoRoot();
  if (!fs.existsSync(path.join(repoRoot, '.dockmaster'))) die(`未找到 ${repoRoot}/.dockmaster（请在项目根目录运行）`);

  switch (command) {
    case 'init':
      await cmdInit(repoRoot, flags);
      break;
    case 'new':
      await cmdNew(repoRoot, flags);
      break;
    case 'migrate':
      cmdMigrate(repoRoot, flags);
      break;
    case 'profile':
      cmdProfile(repoRoot, flags);
      break;
    case 'doctor':
      cmdDoctor(repoRoot, flags);
      break;
    case 'refresh-lock':
      cmdRefreshLock(repoRoot, flags);
      break;
    case 'upgrade':
      cmdUpgrade(repoRoot, flags);
      break;
    default:
      die(`未知子命令 "${command}"；可用：new / init / migrate / profile / doctor / refresh-lock / upgrade`);
  }
}

await main();
