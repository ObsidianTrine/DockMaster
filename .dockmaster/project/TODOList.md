# Dockmaster 后续事项清单（TODOList）

> 2026-12-07 建立（船东授权：按专家评审结论归档）。分三档：**待做**（按优先级，各条标注前置）、**缓做**（收益存疑，需数据/前置条件）、**不做**（明确关闭，防止重复评审）。
> 相关设计文档：`.dockmaster/docs/design-orchestrator.md`（体系设计）；评审结论见 2026-12-07 会话记录（未入库）。
> 2026-12-11 补入 T-4～T-7 / H-5～H-7：来源为当日专家代码评审（门禁 GREEN、204 用例、65 个顶层配置键逐一核查接线）。本批均为**缺陷、保险与一致性收口**，不含功能扩张，与下「运行期收敛纪律」不冲突。

## 待做（按优先级排序）

### T-4. 闭环主路径回归锚（P0，2026-12-11 评审新增）
- 现状：`.dockmaster/tests/` 下没有任何用例 import 或 spawn `.dockmaster/scripts/orchestrator.mjs`——闭环唯一自动验证是 `drill`，而它只覆盖 mock happy path（submit → run → awaiting-human），且只在 CI 独立 job 跑，**不在 `test-gate.mjs` 的六项里**。同样无直接单测的还有：`feature-branch.mjs`（980 行合并主路径）、`hooks/push-gate.mjs`（616 行 push 安全闸）、`reconcile.mjs` / `research.mjs` / `spec` / `sail` / `schedule` / `notify`。改坏 `cmdRun` 的状态迁移，`npm test` 与本地门禁仍会全绿。
- 待做：① `drill --backend mock` 并入 `test-gate.mjs`（秒级、不烧钱、不碰真队列）；② 补 `feature-branch finish` 的真实 git 拓扑单测（rebase / testCmd / `--no-ff` / NOTES 清理 / 零提交拒绝）；③ 补 push-gate 判定表单测（保护分支放行与拦截、defer 形态、HEAD 变化即失效）。
- 进度（2026-12-12，并发整合优化 `feature/parallel-integration`）：② 已补——`tests/integration.test.mjs`（finish 整合核心：落后 rebase / 快捷路径 / 复查失效 / 冲突退出 / rerere / 零提交 / 并发）与 `tests/merge-train.test.mjs`（批量整合）；另补 `tests/parallel-drain.test.mjs`（编排器闭环级：临时港 mock 真跑 `run` / `drain`——预整合、冲突回炉、合并列车、分区），「没有任何用例 spawn orchestrator.mjs」的现状部分收口。独立审查回归同日补入：批量整合的锁纪律（复查失效重新组批 / 连续失效退回逐张）、批验现场 setupCmd、分支消失、回合并欠条、合并队列避让列车、单卡复查回落锁内全量，以及列车生命周期（整合时冲突回炉 e2e、超限留人、任务锁被占、串行 drain 与 autoapprove sweep 接续）。① ③ 仍待做。
- 前置：无。**这是 T-2 拆分开工的前提**——先有锚再动刀。

### T-5. 单任务急停 `stop <task-id>`（P0，2026-12-11 评审新增）
- 现状：`abandon` 在闭环存活时主动拒绝（防误杀在跑 worker）；停止文件只有 `.watch-stop` / `.sail-stop` / `.vts-stop` 三个**全局**档位。24h 的 vts/watch 值班中，一张跑飞的卡只能等预算熔断，或 Ctrl-C 整个调度器（连坐其它在跑任务）。
- 待做：`stop <task-id>`——写 `.dockmaster/state/.stop-<task-id>`，run 循环在 turn 边界轮询后复用既有 `killTree`，按 blocked/failed 既有落位并留 `stopped` 事件；`vts tell` 信令表加 `stop` op（值更簿可见）。
- 前置：无（半天量级）。红线不变：只终止本任务进程树，不动调度器与其它任务。

### T-6. 无人值守总额成本闸（P0，2026-12-11 评审新增）
- 现状：per-task 预算硬顶齐备（turns / 可计费 token / wall / 迭代），但 `watch`、`nightly --auto N`、`vts` 只有**任务数**上限；唯一带美元闸的是 `sail --max-cost-usd`。无人值守跑一周，总量无天花板。
- 待做：state 内落日账（`events.jsonl` 已含网关实测价）+ `budget.dailyCostUsd` 软闸：超限只停**新派发**、在途继续、发通知；口径与 sail 燃油账一致（实测价不可得时回落事件账并标注口径）。
- 前置：先有 ≥1 周 `stats --cost` / `reconcile` 真数据用于定阈值。

### T-7. 一致性与防御收口（P1，2026-12-11 评审新增）
- 现状（逐条实证）：① `docs/design-orchestrator.md` §6.15 仍写旧状态面路径 `.dockmaster/orchestrator/queue/…`（实际 `.dockmaster/state/queue/…`）；§9 第 3 行「审查后端 = 同后端新会话」与现状（缺省异构互审、CLI 不可用才回落同源）矛盾。② `reference/orch-commands.md` 漏登记 `vts` 整个命令族（usage 的 30 个命令缺 1 个）。③ 环境变量双轨：`envPrefix` 派生的 `<prefix>_ALLOW_RELEASE` 与硬编码 `AGENTS_ALLOW_BASE_EDIT` / `AGENTS_ALLOW_PUSH` / `AGENTS_ALLOW_MANUAL_MERGE` / `AGENTS_ALLOW_COLLISION_WINDOW` 及一批 `ORCH_*` 并存——宿主改 `envPrefix` 后逃生口静默失效（违反 AGENTS.md 第 9 条）。④ CLI 未集中校验 task-id（`approve` / `reject` / `retry` / `logs` 直接把 argv 拼进路径），而 `approval-listener` 的 task 来自 HTTP 回调体。⑤ `orchestrator.mjs` 参数解析 `--mode` 分支重复（后者为死代码）。
- 待做：文档三处对齐（并考虑加「usage() 命令集合 ⊆ orch-commands 表格」断言）；hook 侧逃生口统一走 `policy.mjs` 的 prefix 派生；`main()` 入口加一行 `TASK_ID_RE` 校验（全命令覆盖）；删死分支。
- 前置：无（合计半天量级）。

### T-8. 记忆系统：状态板 + 策展记忆 + 偏好提取 + 情节检索（P1，2026-12-17 立项）
- 现状：全局视图依赖 VTS 常驻（session.json 是可重建缓存）；批示经验（human_gate rejected/reason、retry/note）落账不回流；跨任务检索无入口；git 不承载决策叙事。
- 待做：四期落地（概要设计见 `.dockmaster/project/research/2026-12-17-memory-system-design.md`）——①状态板 `state/memory/STATUS.md`（moveCard 钩子自动刷新，可重建投影）；②策展记忆 `project/memory/`（入 git、索引≤120 行、sysLayer 八船+reviewer 注入）；③nightly 偏好提取→候选→`memory promote` 人工批示入库；④`memory search` 跨任务检索（无索引全扫）。
- 前置：无（阶段一有 parallel-drain 等既有锚）；阶段二触 corePaths 两项（engine-manifest.json / workflow.schema.json），保护思路见设计 §7。
- 数据驱动义务：阶段三上线两周后按候选批示率裁决 M3 去留。

### T-9. 安全加固结构性收尾（P1，2026-12-19 审查新增）

- 现状：2026-12-19 全面审查 + 两轮红队（探针 ~500 条）的**单点修复已合并 develop**（0624fd6 / c6ecb2f / d8a6ebd，395 GREEN；清单见 CHANGELOG 未发布段）。以下是审查确认、但不属于单点修复的**结构性**遗留，按危害排序。
- 待做：
  ① **文本策略之外的硬防线**：策略层判定的是命令文本，管不到 worker 用 Write 写出、自己 `git commit` 的脚本（执行先于审查，事后可 amend 抹掉）与「已提交的测试运行器把未跟踪测试文件跑一遍」。硬防线应在进程之外——worker 不持有 push 凭据、远端分支保护、主仓 `core.hooksPath` 下装 pre-push（拦 main/develop 直推与 force，覆盖所有客户端）、无网络出口的沙箱。
  ② **凭据化人工闸门**：`approve` / `retry` / `finish --skip-test` 没有「人在环」凭据（事件账里的 `human_gate: approved` 只是标签；交互会话的 hook 只审计不拦）。
  ③ **编排器拆分与循环依赖**（与 T-2 合流，补新证据）：`gate.mjs` / `autoapprove.mjs` 反向 import CLI 入口形成 6 节点循环；feature-branch 与编排器靠「子进程 + 退出码 + 环境变量」通信——`ORCHESTRATOR_GATE_HEAD` 旁路已堵（改核事件账），但通信方式应重构为可 import 的整合模块；`cmdRun` 单函数 ~1559 行。
  ④ **后端 capabilities 声明**：`web` / `maxTurns` / `model` / `worker_turn` 在 codex / zcode / dsh 被静默忽略（「接受但忽略」让调用方误以为有只读保证）；后端注册表散在 claude 文件与 orchestrator 的 16 行字面量分支里；14 个 spawn 点只有 worker / reviewer 有超时与 pid 跟踪。
  ⑤ **锁与进程生命周期统一**：四套锁实现、三种判活口径（装依赖已异步化，但判活口径未统一）；全引擎只有 `sail` 注册了信号处理（Ctrl-C 后 worker 成孤儿继续改 worktree）；`reviewing/` 状态无自动恢复路径（进程死在审查段只能人工 resume）。
  ⑥ **测试面**：hooks/ 与四个真实后端 `spawn()` 的契约测试（假 CLI 测畸形 / 截断 / 挂起 / 信号四类）；覆盖率阈值（2026-12-19 实测引擎代码行覆盖 51%，`hooks/` 曾整目录零执行——本轮已补 hooks 端到端 5 用例，真实后端 spawn 仍零执行）。
  ⑦ **一致性收口**（T-7 之外新增）：`release-check` 被 4 处注释当作「真正阻断点」引用但命令不存在；workflow.schema.json 无运行时消费者；`init upgrade` 无三方合并与宿主改动检测。
  ⑧ **approval-listener 链路**（功能未启用，启用前必修）：静态 verification token（worker env 已剔除，但回调本身无签名/时间窗）；approve 超 30s 被杀后 finish 在独立进程组继续合并，卡滞留并拖垮 sweep（`reconcile --fix-states` 只有人工入口）。
- 方法论（评审纪律）：**改 policy / 拦截规则必须先跑变形探针**——引号、ANSI-C 引用（$'…'）、展开拼 flag（`-e$EMPTY`）、包装头、命令替换——本轮红队两轮共 ~500 条探针，两轮都击穿过当时的文本规则（两字符级击穿见 CHANGELOG）。
- 前置：①②⑤ 无前置；③ 以 T-4 回归锚为前提；④⑥ 随下一次后端相关改造；⑧ 在启用飞书卡片批示前。

### T-1. CI webhook 瞭望哨细化
- 现状：`vts-hook.mjs event --kind ci --detail ... --meta ...` 通用事件通道已通（CI 侧跑脚本或落文件即可）；`.git/hooks/post-commit` 已可 `vts hook install`。
- 待做：与真实 CI 对接的适配（拉取最近失败 run → 落 `event-ci_result` 事件）；判定哪些 CI 信号值得开工单（建议接 `scan.smartFilter` LLM 慢通道过滤）。
- 前置：真实 CI 可访问；`stats` 观察一段时间事件噪声率后再决定是否自动开卡。

### T-2. 方案七b：orchestrator.mjs 拆分（6100+ 行单体）
- 按设计文档 §6.15 子系统边界分三步：① 状态机落位转移表抽出 → ② 熔断集合（budget/watchdog/xte/stuck/weatherHold）统一入口 → ③ 闸门编排（L0–L3 落位规则）抽出。
- 纪律：每步先补回归锚（tests/ 全绿 + mock 冒烟 + VDR 时间线字段不变）再动刀；拆分期间冻结功能变更。**回归锚的落地项见 T-4**（现状是闭环主路径本身无单测，先补锚再拆）。
- 触发条件：下一次对其功能改造动工前（维护性收益随改动频率上升）。

### T-3. duty 档真实运行验证
- 现状：duty 档代码与单测就绪；`workflow.json vts.mode` 仍为 observe（保守启动）。
- 待做：开启 `autopilot.enabled` + `autoSubmitTypes` 扩到 docs/bugfix，`vts.mode: "duty"` 跑 2–4 周真实运行；观察 `stats` 通过率 / 交管 duty 采纳率 / held 误挂率。
- 前置：连续一周 observe 档无异常提案噪声。

## 缓做（收益存疑，需数据或前置条件）

### H-1. IM 桥（飞书 / 企微 webhook 双向）
- 收益：人类注意力节省最大化（DeepSeek 全双工多通道）。
- 风险：不可信事件流入 + 机器控制权 = 提示词注入面（DeepSeek 自列为最大开放问题）。
- 前置：① 白名单发信人机制设计评审；② T-3 duty 档真实运行数据支撑；③ 桥只落信令文件走同一批示执行器（架构已预留）。

### H-2. worker 会话中途插话（真·全双工）
- 现状：`follow` 会话边界单工送达（fixup / 审查返工 / resume 都是注入点，代价有限）。
- 待做条件：真实运行数据显示「会话边界等待」造成实际返工浪费；需改造 spawn 方式（流式 stdin 或 resume 链），复杂度高。

### H-3. 异构审查恢复（数据驱动）
- 现状：审查模型随网关默认（同源互审回归）；异构性仅剩高风险卡 dualCritic（secondModel=glm-5.3）。
- 触发条件：`stats` 的 review_divergence 指标（2026-12-07 已实现）显示同源 blockers 命中率显著偏低（漏检）时——把 `workflow.json review.model` 写死回异构模型即可，一行配置。

### H-4. P3 智能分诊
- 瞭望哨候选信号 → LLM 慢通道分诊（是否值得开工单）。eventfilter.mjs 的 smartFilter 机制已备，纯接线；建议与 T-1 CI 信号噪声率数据一起决策。

### H-5. 任务依赖 / DAG（2026-12-11 评审新增）
- 现状：队列是平铺优先级，`depends_on` 在引擎里零命中；spec 拆出的多卡只有 `progress.json` 记录完成态，**无排序保证**——A 卡依赖 B 卡代码时只能人工串行，或靠 files_hint 分区互斥偶然挡住。
- 待做条件：出现「同一批 spec 卡必须按序执行」的真实痛感（当前可用 spec 内人工分批绕过）。方案：卡面 `depends_on: [id]`，`pickNextCard` 跳过未满足者（留 pending 可见、不阻塞其它卡），`spec build` 按 tasks 拓扑序写入。

### H-6. 合并后回滚入口（2026-12-11 评审新增）
- 现状：`drift` 只统计「别人 revert 了我」；引擎自身没有 `rollback <task-id>`。自动合并后发现坏改动只能人工 `git revert`，且这块不留痕进队列与 metrics 台账。
- 待做条件：自动合并占比上升或出现一次真实的坏自动合并后再做。方案：反向补丁走 feature-branch 同一门禁，写 `rolled_back` 事件，让 drift 的回溯失败率从「外部信号」变成「自有台账」。

### H-7. 运行效率与观测面（2026-12-11 评审新增）
- 现状：调试子循环每轮跑全量 `testCmd`（仅 docs-only 卡有 `testCmdL0` 快路径）；观测只落本地报告，无 Prometheus/OTel 导出，多仓聚合靠 `fleet-console` 逐仓 spawn `stats`。
- 待做条件：「大仓全量测试拖慢调试轮次」或「多港口规模化」的真实数据出现后再立项；当前形态够用。

## 不做（明确关闭，防止重复评审）

| 事项 | 理由 |
|---|---|
| 跨机 fleet / 远程执行环境 | 本机单仓工具无此需求；DeepSeek 该模块面向云端部署形态 |
| worker 内 sub-agent 委派工具 | DeepSeek 实验：模型从不主动委派（5 次运行 0 次）；架构层已用「多卡拆分 + Worker 池」强制解决 |
| 更复杂的 Router 记忆（上下文随行） | 「队列 = 唯一权威源 + 值更簿可重建」设计优于 Router 背上下文——重建即真相，无漂移 |
| 压缩 / 摘要类上下文工程 | 体系已用「worktree 隔离 + 会话边界结构化交接（NOTES.md 四要素）+ 事件溯源」替代；不可逆压缩是已知反模式 |

## 运行期收敛纪律（2026-12-07 评审结论）

功能密度已接近过设计水位——**转入数据驱动**：以 2–4 周真实运行数据（`stats` 通过率、预算熔断命中率、review_divergence、交管 duty 采纳率）驱动下一步，不再按论文对表加功能。新想法先进本清单评审，不直接动代码。

2026-12-11 补记：本批 T-4～T-7 不属功能扩张，是**缺陷与保险**——T-4 补闭环回归锚（T-2 拆分的开工前提），T-5 补人的刹车，T-6 补无人值守的总额闸，T-7 是文档/命名/入参校验的一致性收口。其中 T-4 / T-5 / T-7 无前置条件，可随时插队开工；T-6 与 H-5～H-7 仍按上述数据驱动纪律等触发条件。
