# 记忆系统概要设计（T-8 提案稿）

- **日期**：2026-12-17
- **性质**：概要设计 + TODOList 立项提案。**批准前不动任何引擎代码**（遵守 TODOList「运行期收敛纪律」：新功能先进清单评审）。
- **设计输入**：调研报告 `.dockmaster/project/research/2026-12-16-memory-system-survey.md`（13 产品、12 条共识）；本仓代码事实清单见 §13（全部经 2026-12-17 只读核查）。
- **规约对齐**：按 `.dockmaster/conventions/spec-review.md` 口径编写——现状定位用符号+函数名（行号仅辅助）、验收落 EARS 结构、规避模糊词、含融入位置论证与功能面盘点。批准后可直接派生 spec 三件套。
- **术语表**（全文统一，不换词）：**状态板** = `state/memory/STATUS.md`；**策展记忆** = `project/memory/`（索引 + 条目）；**候选** = `state/memory/candidates/` 下待人批示的记忆提案；**锚点** = 指回事件账的 `task/<task-id>#<seq>` 引用。

---

## 0. 治理定位与红线对账（先回答「能不能做」）

### 0.1 与 TODOList「不做」清单两条红线的边界

| 已关闭项 | 关闭理由（TODOList 原文） | 本设计的关系 | 差异论证 |
|---|---|---|---|
| 更复杂的 Router 记忆（上下文随行） | 「队列 = 唯一权威源 + 值更簿可重建」优于背上下文——重建即真相，无漂移 | **同哲学的延伸，非违背** | 状态板是队列七目录+events.jsonl 的**可重建投影**（§4.1），不是上下文随行；不向 worker 注入舰队状态（§4.2 注入面明确排除状态板） |
| 压缩 / 摘要类上下文工程 | worktree 隔离 + NOTES.md 四要素 + 事件溯源已替代；不可逆压缩是反模式 | **正交** | 本设计不做任何压缩/摘要：memory search 是事件账的**无损检索入口**（原始行原样返回）；策展记忆是 git 不承载的「决策叙事」补充面，条目可回查锚点对账，不可逆剔除一个都没有 |

### 0.2 与「运行期收敛纪律」的关系

本设计以提案进入评审；批准后领取 TODOList 条目编号（建议 **T-8**），按 §8 四期落地，每期独立可合并、独立验收。数据驱动义务照旧：阶段三（偏好提取）默认产出上限 5 条/夜，噪声可观（§4.3 候选批示率纳入 nightly 报告），两周数据后决定是否继续。

### 0.3 回归锚前置（T-2/T-4 纪律对账）

- 引擎自测现有 292 用例（含 `tests/parallel-drain.test.mjs` 编排器闭环级、`tests/integration.test.mjs` finish 整合、`tests/merge-train.test.mjs` 批量整合）为本设计的既有回归锚。
- 本设计不拆 `orchestrator.mjs` 单体（T-2 不动工）；阶段一在 `queue.mjs` 的 `moveCard` 加钩子属低风险增改，动刀路径有锚。
- 每期卡的完成条件 = 新增专项单测全绿 + `node .dockmaster/scripts/run-tests.mjs` 全绿；凡触及落位路径的期（阶段一）另加 `tests/parallel-drain.test.mjs` 专项通过。

---

## 1. 背景与目标

三个目标问题（承接调研报告 §2，编号沿用）：

- **A 跨会话接续**：新会话如何接上「上次干到哪」——含换机、重克隆（本地 `state/` 失效）场景
- **B 全局状态感知**：任一会话如何知道「项目现在整体在干什么」，不依赖 VTS 常驻进程
- **C 偏好沉淀**：用户批示（approve/reject/retry）中暴露的纠偏与习惯，跨会话积累复用

**非目标（显式排除）**：不做跨机 fleet 聚合（不做清单）；不做会话内容压缩/摘要（不做清单）；不做向量库/SQLite/任何第三方依赖（零依赖红线）；不改 worker 的任务级接续机制（NOTES.md + resume 已闭环）；不向 boat 注入舰队实时状态（§0.1）。

---

## 2. 现状与差距（代码事实级）

引用调研报告 §7 的盘点结论 + 本仓核查，差距收敛为四件：

| 差距 | 现状事实 | 后果 |
|---|---|---|
| 无不依赖常驻进程的全局视图 | `rebuildWatchState`（vts.mjs:118）产出的 session.json 是可重建缓存且只在 VTS 进程存活时有意义；队列目录是事实源但只有单任务粒度 | 新会话/新窗口 30 秒全局感缺失 |
| 策展记忆面为零 | git 只承载代码 + `project/goals.md`（意图面）+ `project/TODOList.md`（事项面）；决策叙事（为什么这么改、用户否决过什么）无处沉淀 | 换机/重克隆后经验归零 |
| 批示经验不回流 | `human_gate {decision:'rejected', reason}`（gate.mjs:336）、`{decision:'retry', note}`（gate.mjs:359）已落事件账，但无任何读取-提取-回灌机制 | 同类错误反复人工纠正 |
| 跨任务检索缺入口 | events.jsonl append-only 留存全部历史（66 种事件类型，events.mjs），读取侧只有单任务时间线（`formatTimeline` events.mjs:77） | 「上次为什么驳回」类问题只能人工翻文件 |

---

## 3. 总体架构

### 3.1 三层拓扑

```
┌─ 策展记忆层（project/，入 git，跨机随仓库同步）─────────────────┐
│  project/memory/MEMORY.md        ← 索引，≤120 行，工具生成只读    │
│  project/memory/entries/*.md     ← 一文件一事实，≤40 行，带锚点    │
│  注入：sysLayer 八船 + reviewer，冻结快照式，正文按需读             │
└──────────────────────────────────────────────────────────────┘
┌─ 状态板层（state/，不入库，进程无关）──────────────────────────┐
│  state/memory/STATUS.md          ← 队列+事件账的可重建投影，≤80 行 │
│  写入：moveCard 钩子自动刷新；memory status --rebuild 重建        │
└──────────────────────────────────────────────────────────────┘
┌─ 情节检索层（state/ 既有数据 + 新检索入口）─────────────────────┐
│  state/logs/*/events.jsonl（66 种事件，事实源，已有）             │
│  state/memory/extract-state.json ← 提取光标（增量扫描位点）       │
│  state/memory/candidates/*.md    ← 候选记忆，待人批示             │
│  入口：memory search（无索引全扫）/ memory extract（nightly 调用） │
└──────────────────────────────────────────────────────────────┘
```

### 3.2 写者矩阵（单写者收敛，对齐调研共识 #11）

| 工件 | 唯一写者 | 触发 | 其余角色 |
|---|---|---|---|
| `state/memory/STATUS.md` | 编排器进程（moveCard 钩子内，try/catch 包裹） | 任一队列位移后 | `memory status --rebuild` 人工重建；boat/交互会话只读 |
| `project/memory/entries/*.md` | `memory promote` CLI（人工调用） | 人工批准候选后 | nightly 只产候选不落条目；boat 只读 |
| `project/memory/MEMORY.md` | `memory promote` / `memory rebuild-index`（从 entries 机械再生成，人不禁改——ZCode 同款纪律） | 随 promote | boat 只读 |
| `state/memory/candidates/*.md` | nightly 的提取步（持调度器锁）+ `memory extract` | 每夜/手动 | `memory list/promote/discard` 消费 |
| `state/memory/extract-state.json` | 提取步 | 每次扫描后 | — |

并发论证：nightly 全程持 `acquireSchedulerLock`（orchestrator.mjs:5355，run-lock.mjs:43）；promote 是人触发的短临界区 CLI，单实例；moveCard 钩子活在既有调度锁域内。三写者互斥成立，无需新锁。

### 3.3 融入位置论证（规约 §1.6 三问）

1. **既有功能面盘点**（与本意图相邻/重叠的入口逐一列出）：`status [task-id]`（队列全貌/单任务时间线，orchestrator.mjs）、`logs <task-id>`（事件时间线）、VTS 值更簿 + fleet 控制台（进程存活期视图）、`stats`（聚合统计）、`reconcile`（对账）、`drafts list/show`（提案审批面）、nightly（扫描→提案→落 drafts）、`project/goals.md`+`TODOList.md`（意图面/事项面）。
2. **融入位置**：新能力全部收进**既有 CLI 的一个新子命令族 `memory`**（`orchestrator.mjs main()` 加一个 `memory` 分支，见 §5 命令表）。状态板不是 `status` 的重复——`status` 是进程内拉取的队列视图，状态板是落盘的跨进程投影且含事件侧摘要（最近落位带 commit、受阻原因）；不复制 `status` 的输出格式，只引用其事实源。
3. **与既有路径关系**：全部为**扩展**（既有 CLI 加子命令族、既有 nightly 流水线加一步、既有 prompt 组装加一段），无并列新入口；候选审批面**刻意不**复用 drafts——理由三条：① `validateCard`（queue.mjs:354-465）的卡语义是任务卡，候选记忆塞进任务卡 schema 需放宽校验、污染两处语义；② drafts 有 gc 老化清退（`autoCleanDrafts`，orchestrator.mjs:5436 调 drafts-gc.mjs:402），候选记忆「等批示存数天」与「老化清退」生命周期冲突；③ promote 的落点是 `project/memory/` 而非队列，与 submit→run→merge 闭环无交集。

---

## 4. 模块设计

### 4.1 M1 状态板（解目标 B）

**路径**：`state/memory/STATUS.md`（paths.mjs 新增导出 `memoryDir(repoRoot)`，写入点显式 mkdir——遵循 paths.mjs 头注「所有路径只经本模块解析」约定；state/ 面不需动 manifest）。

**文件全文样例**（即格式规范，行数上限 80）：

```markdown
# 港务状态板（可重建投影）

> 事实源：state/queue 七目录 + state/logs/<task-id>/events.jsonl。本文件损坏或过期时
> 运行 `node .dockmaster/scripts/orchestrator.mjs memory status --rebuild` 重建。
<!-- updated: 2026-12-17T10:30:00+08:00 revision: 42 -->

## 在途（running + reviewing）
- fix-export-fields ｜ 修复导出字段 ｜ 分区:app/export.mjs ｜ 船:claude-headless ｜ 自:10:02

## 待批示（awaiting-human）
- refactor-notes-clean ｜ gate:L3 ｜ 原因:静态门禁全过，等人工批复

## 受阻（blocked）
- migrate-v2-schema ｜ 原因:上游接口未定 ｜ hint:等 model_dock 契约

## 待跑（pending）
- docs-update-usage ｜ 提案来源:scanner

## 最近落位（≤8 条，新在前）
- 12-17 09:40 docs-research-memory ｜ merged(auto) ｜ b785008 ｜ 登记调研报告
- 12-16 18:05 ci-rename-gate ｜ merged ｜ 045d321 ｜ CI 工作流更名

## 指针
- 该干什么 → project/goals.md「当前主题」；事项台账 → project/TODOList.md
```

**触发点（唯一自动写入口）**：`moveCard(root, id, from, to)`（queue.mjs:544-554）——renameSync + syncSpecProgress 之后追加钩子调用 `refreshStatusSnapshot(root)`，try/catch 全包（快照失败不阻断状态机，失败降级为文件保持旧值）。`moveCard` 有约 40 个调用点，钩子放这里即一次覆盖全部白名单迁移；两处绕过白名单的旁路各自补一行显式调用：`forceSettleCard`（reconcile.mjs:494-503，裸 renameSync 落 merged）与 `cmdAbandon`（orchestrator.mjs:2349-2354，裸 renameSync 落 failed）。

**依赖防环**：新模块 `scripts/orchestrator/status-snapshot.mjs` 的 import 白名单 = `paths.mjs` + `events.mjs` + `lockio.mjs`，**禁止回引 queue.mjs**（queue.mjs → status-snapshot 静态单向；条目 frontmatter 用模块内自带 20 行简易读取，不引 loadCard）。

**写入纪律**：① 序列化全文与现文件逐字节比对，相同则跳过写（内容去抖，与 writeLock 去抖待办同款思路）；② 不同则经 `writeLockAtomic`（lockio.mjs:39，tmp+rename，Windows EPERM/EBUSY 退避重试）原子落盘——半写状态不可能出现。

**重建**：`refreshStatusSnapshot(root, { force: true })` 从七目录全量再生成（读目录清单 + 各卡 frontmatter 一行 + 终态卡尾部事件各 ≤5 条），本地毫秒级。`memory status` 读文件；文件不存在时现场生成并落盘（幂等）。

### 4.2 M2 策展记忆（解目标 A + C 静态半）

**目录**：`project/memory/MEMORY.md`（索引）+ `project/memory/entries/<slug>.md`（条目）。选 `project/` 而非 `state/` 的决定性理由：**入 git 随仓库同步 = 换机/重克隆零成本恢复；且 git worktree 天然携带全部被跟踪文件——worker 在 worktree 内可直接按索引路径读到条目全文**（`state/` 下的记忆 worktree 里不存在）。

**条目格式**（一文件一事实，ZCode 同款双节结构）：

```markdown
---
name: review-gate-l3-批示习惯
description: 用户批 L3 闸时先看审查 findings 清单再裁决，不重读全 diff
type: feedback
source: task/review-pipeline-x#147
created: 2026-12-17
---

[Current]
L3 闸批示按 review_verdict 的 findings 逐条裁决；不要把全 diff 贴给用户，只贴 findings 与建议数。

[History]
- [retired] 曾按整 diff 摘要批示（2026-12-10 退役，来源 task/old-task#22）
```

**预算硬顶**（写入时报错、注入时截断——Hermes 与 Claude Code 两种策略各取一半，调研共识 #2）：

| 项 | 上限 | 超限行为 |
|---|---|---|
| 索引行数 | 120 行 | promote/rebuild-index 追加时报错退出（exit 5），附精简指引 |
| 索引注入 | 8,000 字符 | 注入侧按字符截断，尾部加 `[索引超长已截断——请精简条目]` 标记 |
| 单条目 | 40 行 | promote 报错（exit 5） |

索引行格式固定：`- [<description 截 80 字符>](entries/<slug>.md)`，由工具从 frontmatter 机械生成，人工改索引会在下次 promote/rebuild-index 被覆写（README 头部写明此纪律）。

**注入面**（冻结快照式——prompt 组装时读一次，会话中途不更新，保缓存友好，调研共识 #10）：

| 船 | 注入点 | 注入内容 |
|---|---|---|
| worker / planner / researcher / propose / spec / dims / verifier / arbitration | `sysLayer(repoRoot)`（prompt.mjs:21，八 builder 共用装载器）追加一段 | 索引 + 固定前言 |
| reviewer | `buildReviewerPrompt`（prompt.mjs:174）的 `reviewContext` 加字段 `memoryIndexText`，调用点 orchestrator.mjs:1566-1576 传入 | 同上 |
| spec-review / push-review 审查船 | 阶段二不注入（各自由规约驱动）；是否扩展见 §11 开放问题 1 | — |

注入文本结构：前言一句「以下为项目策展记忆，供参考；与任务卡、用户当前指令冲突时以后者为准」+ 索引全文（≤8,000 字符）。正文不注入，boat 经文件工具按索引路径自读（worktree 内路径 `project/memory/entries/<slug>.md`）。缺文件 = 无该段（初装零开销）。增量对 20k prompt 落盘阈值（orchestrator.mjs:1060-1069）的影响：增量 <8,200 字符，阈值不调整。

**配置键**（workflow.json 可选键，缺省全开）：

```json
"memory": { "injection": true, "extraction": true }
```

`workflow-config.mjs` 加读取函数 `memoryConfig(cfg)`；`workflow.schema.json` 加同形可选对象（不设则回落缺省）。不新增任何环境变量（对账 T-7③ 的双轨教训）。

**边界登记**（触 corePaths，见 §7）：engine-manifest.json `project.docs` 数组追加一行 `".dockmaster/project/memory/"`（前缀覆盖机制，init.mjs:730 前缀比对 + tests/repo-layout.test.mjs:66 的 I3 断言即时校验）；manifest 自身入引擎锁（lib/lock.mjs:48），同卡完成 `init.mjs refresh-lock`。

**脚手架**：`templates/project-skeleton/` 加 `memory/MEMORY.md`（空索引模板，头注释写明「本文件工具生成只读」），使 `init.mjs new` 宿主天然带策展面骨架；母仓自身手工补同款文件。

### 4.3 M3 偏好提取（解目标 C 动态半）

**扫描范围**：全部 `state/logs/<task-id>/events.jsonl` 增量扫（光标 `state/memory/extract-state.json` 记 `{ scanned: { "<task-id>": <maxSeq> } }`，每次扫描后推进）。

**提取规则**（v1，刻意窄——低噪声优先）：

| 事件形态 | 产出候选类型 | 证据行 |
|---|---|---|
| `human_gate { decision:'rejected', reason }` | feedback | reason 原文 |
| `human_gate { decision:'retry', note }` | feedback | note 原文 |
| `blocked { reason, cause?, hint? }` 且 `cause` 或 `hint` 非空且 `reason` 不属机械跳过清单 | project | cause/hint 原文 |

机械跳过清单（模块常量 `MECHANICAL_BLOCK_REASONS`）：`max_test_iterations`、`max_review_iterations`、`max_merge_retries`、`config_drift`、`gate_preflight_failed`。`approved` 批示与 `awaiting_human` 不提取（前者无 reason 字段，后者原因多为流程态）。

**去重**：锚点（`task/<task-id>#<seq>`）已存在于任一条目 `source` 或任一候选 `anchors` 时跳过。

**上限**：每次运行（nightly 或手动 `memory extract`）至多产 5 个候选，超出部分留待下轮（光标仍推进，防积压重复扫描——被上限截掉的事件视为已消费）。

**候选格式**（`state/memory/candidates/memc-<YYYYMMDD-HHMMSS>-<slug>.md`）：

```markdown
---
id: memc-20261217-093012-l3-findings-first
type: feedback
anchors:
  - task/review-pipeline-x#147
evidence: |
  reject 原因：不要贴全 diff，只看 findings 清单
---

## 拟记条目（promote 时写入 project/memory/entries/）
name: l3-findings-first
description: 用户批 L3 闸按 findings 清单裁决，不贴全 diff
body: |
  [Current]
  L3 闸批示按 review_verdict 的 findings 逐条裁决；不要把全 diff 贴给用户。
```

**审批面**：`memory list`（一行一候选：id｜type｜证据首行｜锚点数）、`memory promote <id>`（锚点核验→密钥扫描→行数校验→写条目→再生成索引→删候选）、`memory discard <id>`。nightly 报告尾加一行候选计数（数据驱动义务：两周后按批示率决定 M3 去留）。

**接入点**：`cmdNightly`（orchestrator.mjs:5353）在 `runScan`（5414-5423）之后、`autoSubmitProposals`（5430）之前插入 `runMemoryExtraction(repoRoot, { dry:false })` 一步；`memory extract --dry` 供人工预览。

### 4.4 M4 情节检索（解目标 A 深问句）

**CLI**：`memory search "<query>" [--limit N] [--scope all|events|cards|research]`

- 扫描域：events = `state/logs/*/events.jsonl`；cards = `state/queue/{7 目录}/*.md`；research = `state/research/**/*.md`。缺省 all。**不含 worktree NOTES.md**——finish 成功即清理（feature-branch.mjs:1260），落位后无此文，纳入反而制造「时有时无」的假象。
- 匹配语义：整行大小写不敏感子串匹配（中文天然子串命中；英文无词干还原——显式声明的能力边界）；命中计次作排序权重，次序按文件修改时间新者先。
- 输出样例：

```
$ orch memory search "驳回" --scope events
state/logs/fix-export-fields/events.jsonl:12  human_gate {"decision":"rejected","reason":"导出格式不对，应保留表头"}
state/logs/migrate-v2/events.jsonl:31        human_gate {"decision":"rejected","reason":"…"}
2 hits / 2 tasks（展示每命中行 ≤200 字符截断）
```

- 退出码：0 = 有命中；1 = 无命中。无索引无缓存，每次全扫（本地 MB 级，秒级完成；不设性能验收数值，只验功能正确）。

### 4.5 跨切面

**密钥防线**（promote 与候选生成两处都扫；调研共识 #12，本仓「密钥只走 env」红线）：正则清单钉死于模块常量 `SECRET_PATTERNS`——`/sk-[A-Za-z0-9]{16,}/`、`/gh[pousr]_[A-Za-z0-9]{20,}/`、`/\b(AKIA|ASIA)[A-Z0-9]{16}\b/`、`/(?:api[_-]?key|token|secret|password)\s*[:=]\s*[^"'\s]{8,}/i`。命中即拒绝（exit 3），报模式名+行号。

**锚点核验**（调研报告「可信度防线」移植）：promote 逐条核验 `task/<task-id>#<seq>`——读该任务 events.jsonl 确认 seq 存在；核验失败 exit 2。

**软约束定位**：注入前言钉死「与任务卡/用户当前指令冲突时以后者为准」（Claude Code 官方口径：记忆是上下文非强制，硬约束归 hook/规则文件）。

---

## 5. CLI 命令表（`orchestrator.mjs memory <sub>`）

| 命令 | 作用 | 退出码 |
|---|---|---|
| `memory status` | 打印状态板；文件缺失时现场生成 | 0 |
| `memory status --rebuild` | 从队列+事件账强制重建 | 0 |
| `memory list` | 列候选（一行一条） | 0（空集也 0） |
| `memory extract [--dry]` | 手动跑提取扫描；--dry 只打印不落盘 | 0 |
| `memory promote <id>` | 批准候选→写条目→重建索引 | 0 成功 / 2 锚点缺失 / 3 密钥命中 / 4 slug 冲突 / 5 超预算 |
| `memory discard <id>` | 丢弃候选 | 0 / 1 id 不存在 |
| `memory search "<q>" [--limit N] [--scope S]` | 跨任务检索（limit 缺省 20，上限 100） | 0 有命中 / 1 无命中 |
| `memory rebuild-index` | 从 entries 机械再生成 MEMORY.md | 0 / 5 超预算 |

命令登记：`main()` 加 `memory` 分支 + `.dockmaster/reference/orch-commands.md` 补行（对账 T-7② 同类登记义务）。

---

## 6. 工件生命周期五态（规约 §1.6 工业档的等价覆盖）

本设计无 GUI 面（orchestrator 是 CLI + 文件工件产品，`spec.industrialDesign` 的原型/四件套要求针对控制台页面——声明不适用及替代：以「CLI 输出样例 + 工件全文样例」承担原型职责，§4 已给全）。工件生命周期五态逐一覆盖：

| 态 | STATUS.md | 策展记忆 |
|---|---|---|
| 初装 | 文件不存在 → `memory status` 现场生成 | 目录/空索引不存在 → 注入自动缺席、promote 前置校验建目录 |
| 正常 | 与队列一致（内容去抖保证不空转） | 索引 = entries 投影 |
| 漂移 | 旁路路径（forceSettle/cmdAbandon）漏钩 → 显式补挂两处 + `--rebuild` 兜底 | 人工直改条目 → rebuild-index 覆写索引（只读纪律） |
| 损坏 | tmp+rename 使半写不可能；人为破坏 → frontmatter 注释行解析失败判损坏 → --rebuild | 条目 frontmatter 坏 → promote/rebuild-index 对该文件报错跳过并列名 |
| 重建 | `memory status --rebuild`（幂等，重建即真相） | `memory rebuild-index` |

---

## 7. 引擎边界与 corePaths 保护声明

| 触达面 | 红线依据（workflow.json corePaths / reviewNotes） | 保护思路 |
|---|---|---|
| `engine-manifest.json`（阶段二：project.docs 加一行） | corePaths 首项 | 纯增量数组行；doctor 的 layout.project 检查（init.mjs:715-736）与 I3 断言（tests/repo-layout.test.mjs:66）在同卡完成条件内显式执行；同卡 `init.mjs refresh-lock`（manifest 入锁，lib/lock.mjs:48） |
| `workflow.schema.json`（阶段二：memory 可选键） | corePaths 第二项 | 纯增量可选键，不设即缺省；schema 校验既有测试全绿作完成条件 |
| `paths.mjs` / `prompt.mjs` / `queue.mjs` / `orchestrator.mjs` / 新模块 | 引擎代码面（engine.code 前缀覆盖） | feature worktree 标准流程；portability-lint 自动覆盖（scope 含 scripts/）；完成条件含 run-tests 全绿 + parallel-drain 专项（阶段一） |

其余红线逐条对账：零第三方依赖（全部 node:fs/path 实现）；状态面不入库（state/memory/ 在既有 .gitignore 的 `.dockmaster/state/` 前缀内，零改动）；引擎代码无宿主字面量（示例均用占位 task-id）；不新增环境变量；git 行为只用 renameSync（Git 2.23 约束无涉——不引入新 git 子命令）。

---

## 8. 实施计划（四期，DAG：一 → 二 → 三；四建议在一后合入避免 main() 改动冲突）

### 阶段一：状态板（半天量级）——解目标 B
- **改动**：`paths.mjs`（+`memoryDir`）；新建 `scripts/orchestrator/status-snapshot.mjs`；`queue.mjs`（moveCard 钩子，queue.mjs:554 前）；`reconcile.mjs`（forceSettleCard 补挂，494-503）；`orchestrator.mjs`（cmdAbandon 补挂 2349-2354 + `memory status` 子命令）；新建 `tests/memory-snapshot.test.mjs`。
- **验收（EARS）**：
  - WHEN 任一 moveCard 迁移完成 THEN STATUS.md 在 1 次写内反映新位置且含该卡标识
  - WHEN 连续 20 次迁移且内容未变 THEN 磁盘写次数为 0（内容去抖生效，用写计数桩验证）
  - WHEN STATUS.md 被人为破坏 THEN `memory status` 输出损坏提示且 exit 0，`--rebuild` 后内容与队列一致
  - WHEN forceSettleCard 与 cmdAbandon 各执行一次 THEN 快照同步更新
  - WHEN 快照模块抛错 THEN moveCard 主流程不受影响（注入故障桩验证 rename 已完成且 exit 码不变）

### 阶段二：策展记忆 + 注入（1 天量级）——解目标 A + C 静态半
- **改动**：`engine-manifest.json`（project.docs +1 行）；`workflow.schema.json`（memory 可选键）；`workflow-config.mjs`（memoryConfig）；`prompt.mjs`（sysLayer 追加段 + buildReviewerPrompt 加参）；`orchestrator.mjs`（reviewer 调用点传参 1566-1576 + memory promote/discard/rebuild-index/list 子命令）；`templates/project-skeleton/memory/MEMORY.md`（新模板）；新建 `scripts/orchestrator/memory-store.mjs` + `tests/memory-store.test.mjs`；既有 prompt builder 测试文件追加注入断言（buildWorkerPrompt/buildReviewerPrompt 符号级）；母仓补 `project/memory/MEMORY.md` 空索引。
- **验收（EARS）**：
  - WHEN project/memory/MEMORY.md 存在 THEN buildWorkerPrompt 产物含索引段与冲突时以后者为准前言
  - WHEN 文件不存在 THEN 产物不含该段（字节级断言）
  - WHEN injection:false THEN 八船与 reviewer 产物均不含该段
  - WHEN promote 合法候选 THEN 条目落盘、索引含对应行、候选文件删除、exit 0
  - WHEN 候选含 sk- 形态串 THEN exit 3 且不落盘
  - WHEN 锚点 seq 不存在 THEN exit 2
  - WHEN 索引达 121 行 THEN promote/rebuild-index exit 5
  - WHEN doctor 与 I3 测试运行 THEN project/memory/ 被覆盖断言通过，refresh-lock 后锁校验通过

### 阶段三：偏好提取（1 天量级）——解目标 C 动态半（依赖阶段二的 promote 落点）
- **改动**：`paths.mjs`（+candidates 路径函数）；新建 `scripts/orchestrator/memory-extract.mjs`；`orchestrator.mjs`（cmdNightly 5414 后插一步 + memory extract/list/promote 接线——promote 主体在阶段二已建，此处补候选侧）；新建 `tests/memory-extract.test.mjs`。
- **验收（EARS）**：
  - WHEN 存在 rejected 带原因事件 THEN 产 1 个 feedback 候选且锚点指向该 seq
  - WHEN blocked.reason 属机械清单 THEN 零候选
  - WHEN 同锚点二次扫描 THEN 零新增（光标推进）
  - WHEN 单轮命中 8 条 THEN 仅落 5 个候选且下轮不重复消费被截事件
  - WHEN --dry THEN 打印候选且 candidates 目录与光标文件零写入
  - WHEN nightly 全程 THEN 提取步在调度器锁域内执行（无新锁引入）

### 阶段四：情节检索（半天量级）——解目标 A 深问句
- **改动**：新建 `scripts/orchestrator/memory-search.mjs`；`orchestrator.mjs`（memory search 子命令）；新建 `tests/memory-search.test.mjs`；`reference/orch-commands.md` 登记。
- **验收（EARS）**：
  - WHEN events 域存在含「驳回」的行 THEN 命中且行号、任务 id 正确
  - WHEN 查询含中文 THEN 子串命中（无需分词）
  - WHEN --scope cards THEN events 文件不被扫描
  - WHEN 全域无命中 THEN exit 1 且 stdout 为空汇总行
  - WHEN --limit 3 THEN 至多输出 3 命中

---

## 9. 总验收口径

每期独立绿：`node .dockmaster/scripts/run-tests.mjs` 全绿（既有 292 用例 + 新增专项）+ 期专项断言全过；阶段一加 `tests/parallel-drain.test.mjs`；阶段二加 doctor + I3 + refresh-lock 校验。全部四期落地后跑一次全量门禁 `node .dockmaster/project/gate/test-gate.mjs` GREEN 收口。

## 10. 风险与缓解

| 风险 | 缓解 |
|---|---|
| 注入挤占上下文/缓存失效率上升 | 索引 ≤8,000 字符硬截断；冻结快照式注入；`memory.injection` 一键关（workflow.json） |
| 候选噪声（提取误产低价值记忆） | v1 只扫人工批示三形态 + 机械跳过清单 + 5 条/夜上限；nightly 报告暴露批示率，两周数据驱动去留 |
| 状态板与队列漂移误导用户 | 头部「可重建投影」声明 + `--rebuild` 一键重建；漂移仅发生于两处已补挂的旁路之外（人为手改文件） |
| 记忆失真（过时条目误导后续决策） | 条目带锚点可回查；[History] 退役留痕；注入前言钉死「冲突以当前指令为准」；软约束不进 hook |
| 索引被人手改后与 entries 失配 | 索引只读纪律写进文件头；promote/rebuild-index 机械覆写 |

## 11. 开放问题（[NEEDS CLARIFICATION]，均附裁决时机与人）

1. spec-review / push-review 审查船是否也注入索引？——阶段二实施前由用户裁决（本设计默认不注入，理由：两个审查面各自由规约驱动，索引与 rubric 叠加收益未经数据验证）。
2. 状态板是否注入 planner（帮助其避开在途工作重复立项）？——本设计默认不注入（易变面 + §0.1 边界）；若用户要，阶段二加一个开关位。裁决时机：批准 T-8 时。
3. 候选审批面独立目录 vs 复用 drafts——本设计选独立目录（§3.3 三条理由）；用户可在评审时推翻，推翻则阶段三改走 drafts + drafts-gc 白名单。裁决时机：批准 T-8 时。
4. 提取是否扩展到交互会话痕迹（NOTES.md / 手写批示）？——本设计 v1 不做（范围收敛）；积累两周候选数据后随 M3 去留一并裁决。裁决人：用户。

## 12. TODOList 立项提案（批准即可粘贴）

> ### T-8. 记忆系统：状态板 + 策展记忆 + 偏好提取 + 情节检索（P1，2026-12-17 立项）
> - 现状：全局视图依赖 VTS 常驻（session.json 是可重建缓存）；批示经验（human_gate rejected/reason、retry/note）落账不回流；跨任务检索无入口；git 不承载决策叙事。
> - 待做：四期落地（概要设计见 `.dockmaster/project/research/2026-12-17-memory-system-design.md`）——①状态板 `state/memory/STATUS.md`（moveCard 钩子自动刷新，可重建投影）；②策展记忆 `project/memory/`（入 git、索引≤120 行、sysLayer 八船+reviewer 注入）；③nightly 偏好提取→候选→`memory promote` 人工批示入库；④`memory search` 跨任务检索（无索引全扫）。
> - 前置：无（阶段一有 parallel-drain 等既有锚）；阶段二触 corePaths 两项（engine-manifest.json / workflow.schema.json），保护思路见设计 §7。
> - 数据驱动义务：阶段三上线两周后按候选批示率裁决 M3 去留。

## 13. 依据来源

- 调研报告：`.dockmaster/project/research/2026-12-16-memory-system-survey.md`（2026-12-16，13 产品一手核实）
- 代码事实（2026-12-17 只读核查）：prompt.mjs:21/49/174/578/937/1089/1165、orchestrator.mjs:679-685/961-991/1060-1069/1454/1566-1576/1885-1888/2349-2354/3403-3424/5353-5562、queue.mjs:35-52/354-465/499-501/524/544-554、gate.mjs:175/203-205/294-331/333-342/359、events.mjs:32-144、reconcile.mjs:494-503、feature-branch.mjs:781-800/1092-1312/1589、merge-train.mjs:196-247、nightly-state.mjs:20-71、vts.mjs:7-9/46-59/118-126/427-440、run-lock.mjs:43-100、task-lock.mjs:28-176、lockio.mjs:17-81、init.mjs:715-736、lib/lock.mjs:43-48、tests/repo-layout.test.mjs:66-77、engine-manifest.json:63-101、workflow.json 全键、workflow-config.mjs:275/1422、scan.mjs:480-514/528-531/715-723、drafts-gc.mjs:402
- 仓内规约：`conventions/spec-review.md`（§1 模糊词黑名单、§1.6 融入论证、§4 L0 清单）、`docs/design-orchestrator.md` §6.2/§6.3/§8/§10、TODOList.md「不做」清单与运行期收敛纪律
