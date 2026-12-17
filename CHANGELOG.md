# Changelog

**简体中文** ｜ [English](docs/en/CHANGELOG.md)
<!-- i18n-slot：新增语言时在上一行末尾追加链接（如 ｜ [日本語](docs/ja/CHANGELOG.md)），约定见 .dockmaster/conventions/docs-writing.md -->

本项目的所有显著变更都记录在本文件中。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## 未发布

### 更改

- **layout v4：引擎迁入 `.dockmaster/` 自有命名空间**（破坏性；首个发行版即 v4，无旧布局兼容）：引擎此前独占共享的 `.agents/` 约定目录，第三方宿主已有一套自己的 `.agents/` 时会撞用户资产、且引擎布局不变量（I1）会把宿主条目判成异常。现在引擎全部内容住 `.dockmaster/`（与 `.claude/`、`.zcode/` 同构），宿主的 `.agents/` 引擎零主权——唯一写入是技能投影（见 Added）。manifest `layout.version=4`；`portability-lint` hardPatterns 翻转为封禁 `.agents/` 引擎面路径回潮（`skills` 投影除外）；机器级 hook 安装位改为 `~/.dockmaster/hooks/`（已装 `~/.agents/hooks/` 的机器需重跑 `host-sync --install-machine`）；撞窗 marker 随迁 `.dockmaster/orchestrator/.orch-collision.flag`（外部机器级 host-guard 需用新版重装后契约才一致）。（commit fc1a92b）
- **`agent-init.mjs` 更名 `init.mjs`**：新宿主接入是高频入口，短名好记；引擎内 117 处引用与全部文档同步。子命令不变（`init / migrate / profile / doctor / refresh-lock / upgrade`）。
- `portability.md` 与 `releasing.md` 对「新宿主安装」的口径矛盾收口：统一为「整目录拷贝 `.dockmaster/` + `init.mjs new`」（`init` 对已有配置原样保留，会把母仓红线继承进新项目，不再是推荐路径）。

- **整合重构——门禁即验证、锁内只落钩（2026-12-12 并发优化）**：`feature-branch.mjs finish` 改为三段式：锁外 rebase → 锁外 `testCmd` 验证 → 持锁只做「复查基准 tip 与分支 tip 未变 → merge --no-ff → 清理」。`.finish.lock` 只罩秒级落钩，并发 finish 的验证不再互相排队；验证期间基准被推进则放锁重来（至多 3 次，仍失效回落持锁全量）。不变量不变：合入的树必须是针对确切基准 tip 验证过的那棵。撞窗预检由「命中即拒绝」改为**等编排器静默**（上限 10min，等待在锁外）。
- **门禁前预整合**：worker 收工后、门禁开跑前先把任务分支 rebase 到当前基准（`base_sync` 事件）——门禁与审查看的就是即将合入的树，门禁结论直接用于免验证落钩（此前门禁跑在旧基准上，整合时多半要全量重跑）。
- **合并冲突自愈（有界）**：预整合时 rebase 冲突当场打回 worker——回炉指令（冲突文件、基准上动了这些文件的提交、解决步骤）注入下一个 worker 会话，worker 用 `git rebase` 自己解决；整合阶段（approve / 自动合并 / 合并列车）的 rebase 冲突与同步后的整合验证失败同样打回（串行 drain 缺省路径此前遇这两种情形直接退出、把卡留给人工）。回炉次数受卡面 `budget.max_merge_retries`（缺省 2）约束，超限转 blocked 或留人工。`start` 为仓库打开 `rerere` 与 `merge.conflictStyle zdiff3`（Git ≥ 2.35；已显式设置则不覆盖）。
- **并发 drain 分区精确化**：分区对照面由「本进程子进程的改动声明」扩到**在途登记**（子进程 ∪ 别的终端的 `run` ∪ 交互 agent 认领的卡 ∪ 合并列车待整合的卡），判定面由声明面扩到在途 worktree 的**实际改动面**（卡写窄了照样拦）；分区判定由首段前缀改为完整固定前缀按段比较（`app/app.pro` 与 `app/src/**` 现在可并行）。挑卡按优先级（与串行 drain 同序，人工卡仍优先）；队首被在途挡住时与它相交的后车不许插队。
- **合并列车**：并发 drain 下自动合并卡的整合收口到 drain 父进程——子进程就绪即退（`merge_ready`），父进程在静默点把就绪卡一批整合、**一批只跑一次门禁**；在途未清空时只做免验证落钩。遗留的就绪卡有接续方：串行 `drain` 开头与 `autoapprove` sweep 都接续整合（sweep 不再把就绪卡当超时批示；别处还有任务在跑时只做免验证落钩），整合不了的留人；拿不到任务锁的卡本轮不带，仍是就绪态。人工闸门卡不走列车，`approve` 仍是即时合并。
- 合并队列 `feature-branch.mjs queue`：与基准或前序候选冲突的卡当场隔离（不再砍队尾），批验红了退回逐张整合定位元凶（不再缩批重跑）；不再因活跃编排器任务锁拒绝启动，改为等其静默。批验前在临时集成分支跑一遍 `setupCmd`（按验证命令同款超时收割）；新增批验现场锁 `.batch.lock`——现场是固定路径、建链与验证在整合锁之外，同一时间只许一个批量整合动它；回放前连批验现场一起复查，回放时逐张比对落钩的树与验证过的树；候选之间冲突但 rerere 有既往解法的，建链与回放都按既往解法续跑；回放失败先把主检出还原；回放前复查失效的逐张回退、以及合并后的 worktree 清理都在放锁之后跑；候选分支被别处合并清理的按 `gone` 跳过；hotfix 卡合并后同样落回合并欠条；避让等合并列车整合的卡。
- **已被别的整合合入、只是分支 / worktree 没清干净的卡**（如合并列车合完就崩、卡没落位）：`finish` / `approve` / 合并队列 / 合并列车不再撞零提交门、也不按「漏提交」跳过，而是补完清理并按已合并落位、记真正的那笔合并提交。只认「基准分支上有一笔合并提交的第二父提交正是它的 tip」的形态——从没提交过的分支不算，防假合并门不放宽。
- `finish` 的 rebase 冲突改为**退出码 3** + 冲突文件清单落 `.dockmaster/state/merge-conflicts/<task-id>.json`，整合验证失败改为**退出码 4**；`approve` 遇这两种情形分别以 3 / 4 退出并打印「人工解决 / retry 打回」两条出路（卡留在闸门）。
- worker 白名单放行 `git rebase`（`-i` / `--interactive` / `-x` / `--exec` 进禁用清单）；策略引擎新增 `rebase-args` 规则——只放行「把当前检出的分支同步到新基准」的形态，`--exec` / `-x`、`--update-refs`、`--root`、交互形态与第二个分支参数（含 `git rebase - <分支>`）一律拒（缩写、引号、环境变量前缀、`--opt=value` 等变形同样识别）；`-s` / `--strategy` 只认内置合并策略（自定义策略名会让 git 去执行 `git-merge-<名字>`）。另增 `git-exec-path` 规则：`git --exec-path=<dir>` / `GIT_EXEC_PATH` 指定别处 git 可执行目录的形态拒。
- `stats`：逐卡新增 `merge_conflicts` / `merge_reworks`，汇总新增 `total_merge_conflicts` / `total_merge_reworks` 与 `integration`（整合验证按形态计数、整合锁等待 / 验证耗时均值）；既有字段不动。
- **分支模型（Plan A+B）**：任务卡新增 `kind` 车道（`feature` 缺省 / `hotfix` / `chore` / `spike`），分支前缀、合并队列顺序与回合并义务由车道决定；`hotfix` 改为**主干先行**（修复落 `baseBranch`，再由 `backport` 拣选到 `productionBranch`），废弃「从生产分支开分支再回合主干」的旧路径（该路径的回合并义务只能靠人记）。
- `feature-branch.mjs` 新增**合并队列** `queue`：一批候选合并后跑一次 `testCmd`（冲突隔离、红批退回逐张的行为见上方 Changed）；单卡 `finish` 路径不变。
- `workflow.json` 新增 `productionBranch`（缺省 `main`）：`hotfix` 的回合并目标。
- **分支模型（Plan A）**：`develop` 成为活跃开发/集成分支（feature-branch 的起点与合并目标），`main` 收紧为发布分支，只接受经人工授权的 `develop` 发布合入。`workflow.json.baseBranch=develop`，`baseBranches` 仍保护 `main`。
- **Node 基线提升到 ≥ 22**（`.nvmrc` 固定 24）：`package.json.engines`、CI 矩阵与全部文档同步。
- 发布流程改为「`develop` 落版本/CHANGELOG → 人工授权合入 `main` → `main` 复跑门禁 → push/tag」，见 `.dockmaster/workflows/release.md`。
- CI 扩展：push 触发 `main` + `develop`，Node 22/24 × Ubuntu/Windows，macOS Node 24（PR/定时/手动），新增 mock drill 与原生覆盖率作业，并加每周定时任务。
- `scan` / `nightly` / `drift` / `reconcile` / `push-review` 的基准分支缺省统一为 `develop`（显式配置优先）。
- **许可证由「内部专有 / UNLICENSED」改为 MIT**：根 `LICENSE` 换成 MIT 全文，`package.json` 的 `license` 字段、README 许可段同步；对外发布形态定为公开仓库。

### 新增

- **`init.mjs new`——新项目接入一条命令**：整目录拷 `.dockmaster/` 到宿主项目后跑它，四步闭环：① `project/` 重置为骨架 ② 清空运行期（`state/` + `worktrees/`，母仓队列残留不再被误认）③ 按探测链/问答重建 `workflow.json` ④ 宿主 hook 注册 + 技能投影。交互模式先确认；母仓目录里跑会被拒（保护自举项目面）。`init` 对已有配置检测外来项目名（`projectName` ≠ 目录名）并提示改用 `new`。
- **项目骨架模板 `templates/project-skeleton/`**：中性 gate（引擎健康门禁，项目可改）+ 目标罗盘/TODOList/评测集/事故台账占位 + 最小合法 `metrics.json` / `rules.json`——新宿主开箱即有能跑的门禁，再按自己技术栈填肉。
- **技能投影（host-sync / init）**：引擎技能真源 `.dockmaster/skills/dockmaster/`，自动投影到宿主扫描位 `.agents/skills/dockmaster/` 与 `.claude/skills/dockmaster/`（宿主只认这两个物理位置的一层扫描）。投影带 `.dockmaster-projection.json` marker：有 marker = 引擎产物，引擎升级后整体刷新；无 marker 且 SKILL.md 不同 = 用户自有同名技能，永不覆盖。`host-sync --check` 把投影漂移与 hook 注册漂移同等对待（红即退 1）。
- `version-sync.test.mjs`（引擎版本 ↔ 根 `package.json` 镜像一致性）移出引擎测试进 `project/gate/`——它是母仓自举约束，宿主项目没有这个镜像，留在引擎测试会让 `run-tests.mjs` 在每个新宿主必红；母仓门禁按文件存在与否条件执行。

- `feature-branch.mjs train --result <file> [--gate <id>=<sha>]... [--fast-path-only] <task-id>...`：合并列车入口——整合点名的任务并把逐卡结果写 JSON，不动任务卡（并发 drain 的父进程调用）。
- `feature-branch.mjs finish --abort-on-conflict / --capture-output / --message "..."`：编排器路径用的冲突还原、验证输出捕获与自定义合并标题。
- 任务卡字段 `exclusive: true`（独占分区）与 `budget.max_merge_retries`（合并回炉次数上限，缺省 2）。
- 编排器模块 `orchestrator/rebase.mjs`（rebase / rerere 辅助）、`partition.mjs`（分区与挑卡纯函数）、`inflight.mjs`（在途登记）、`merge-train.mjs`（合并列车）、`integration.mjs`（finish 结构化退出码、复查次数、各项有界等待与整合最坏耗时预算的唯一定义处，feature-branch 与编排器侧共用）。
- 事件：`base_sync`、`merge_conflict`、`merge_rework`、`merge_rework_limit`、`merge_ready`、`merge_train`、`integration_verify`；舰队事件 `partition_overlap`。
- 回归锚：`tests/integration.test.mjs`（finish 整合核心）、`tests/merge-train.test.mjs`（批量整合）、`tests/partition.test.mjs`（分区 / 在途登记 / 就绪判定）、`tests/parallel-drain.test.mjs`（编排器级：预整合、冲突回炉、并发 drain + 列车、分区、列车生命周期）、`tests/integration-stats.test.mjs`；临时港夹具 `tests/helpers/port.mjs`。
- mock 后端：带「合并回炉」段的 worker 会话照指令解冲突（取基准一侧续跑；modify/delete 这类取不到的还原现场），回炉链路两端可端到端测试。
- `.dockmaster/scripts/orchestrator/lanes.mjs`：车道纯逻辑（分支前缀 / 分支名反解 / 合并顺序 / 回合并义务），零依赖可单测。
- `feature-branch.mjs backport <task-id>`：把 hotfix 提交 cherry-pick 到 `productionBranch` 并复跑门禁；冲突或门禁红自动回滚，欠条落 `state/backports/`（运行态不入库）。
- `feature-branch.mjs queue [--limit N] [--dry-run]`：合并队列（hotfix > feature > chore > spike）。
- `tests/merge-lanes.test.mjs`：车道校验 / hotfix→backport 全链 / 合并队列的真实 git 拓扑回归锚。
- `.github/`：Dependabot（仅 GitHub Actions）、CODEOWNERS、PR 模板、CodeQL（私有仓库需 GHAS，`ENABLE_CODEQL=true` 后启用）。
- 根 `SECURITY.md`、`CONTRIBUTING.md` 与 `.nvmrc`。
- `tests/syntax-check.test.mjs`：对 `manifest.engine.code` 全量跑 `node --check`。
- `run-tests.mjs --coverage`：透传 Node 原生覆盖率，供 CI 报告。
- 文档链接自检增加大小写精确比对（Windows/macOS 不再放过错误大小写）。

### 修复

- `feature-branch finish` 在 Windows 8.3 短路径下（`os.tmpdir()` 常见）误判「no worktree」：worktree 定位改为分支反解 + realpath 归一，清理改用 git 规范路径。
- 修正 orchestrator / scan 中写死的 `main` 缺省值，统一为 `develop`。
- 清理文档中残留的 `*.py` / `pip-audit` / 无远端 CI / `origin/main` 等与本仓现状不符的描述。
- 策略引擎此前不校验 `git rebase` 的参数：`git rebase --exec "<任意命令>" develop`、`git rebase develop main` 等形态可借 rebase 执行任意命令 / 改动别的分支——现按 `rebase-args` 规则拒（缩写、引号、环境变量前缀、`--onto=X` 等变形同样识别）。
- 策略引擎此前放过 git 经 xargs 调用的形态（`echo push | xargs git`、`echo "--exec git push" | xargs git rebase develop`）——现按 `git-stdin-args` 规则一律拒，`git ls-files | xargs git add` 这类 benign 形态也在内（把 git 命令连同参数写全即可）；`git ls-files -z | xargs -0 rm` 这类不经 xargs 跑 git 的不受影响。
- 批量整合把建链与验证挪到整合锁之外后，固定路径的批验现场曾失去保护：两个批量整合的验证窗口重叠时，后到的会拆掉前一个正在验证的现场，前者可能把没验证过的树回放上基准分支——现由批验现场锁串行化，并在回放前复查现场、回放时逐张比对树。
- 批量回放此前不处理 rerere 已按既往解法解掉的冲突，失败时也不还原主检出（留在 merge 态，die 文案建议的 `finish` 反被「mid-merge」挡住）——现与建链同款续跑，失败先 `merge --abort` 再报错。

## v1.0.0（未发布，待人工授权打 tag）

Dockmaster 引擎独立成母仓后的第一个稳定基线。

### 新增

- 根 `LICENSE`（MIT）与 `REVIEW.md`（审查口径：引擎边界、零依赖、锁、状态、文档中性化、无兼容层）。
- `.dockmaster/workflows/release.md`：发版提案 → 人工授权 → `<envPrefix>_ALLOW_RELEASE=1` 白名单命令的完整发布序。
- `.dockmaster/project/incidents/`：项目面事故账本，`metrics.json` 的 `sources.incidents` 指向这里。
- `tests/docs-links.test.mjs`：引擎文档本地链接自检（`manifest.engine.docs` 内相对链接必须可解析）。

### 更改

- 版本统一为 `1.0.0`：`engine-manifest.version`、`package.json`、`engine.lock.json` 由测试锁死。
- 分支守卫 hook 更名为 `guard-base.mjs`（原先的 `guard-develop` / `guard-main` 名称只描述来源分支，不再符合通用引擎语义）；所有宿主注册、DSH 插件、文档同步更新。
- 宿主注册、CI 与门禁收敛：CI 只跑权威 `node .dockmaster/project/gate/test-gate.mjs`（Node 22/24 × Ubuntu/Windows），不再逐项重复检查。
- `reference/orch-config.md` 按当前 schema 重写：移除陈旧“本仓取值”、重复键与来源项目残留；默认值以代码/schema 为准。
- 文档示例中性化：引擎面不再出现宿主项目名、端口、路径或旧仓库命令；`code-review.md`、`repo-layout.md`、`portability.md`、`design-orchestrator.md` 等同步修正。

### 移除

- **兼容层**（不设过渡期）：旧布局 `legacyStateRoots`、`init migrate --layout`、`legacyScheduleNames`、`legacyReleaseHatches`、`LEGACY_ALLOW_RELEASE`、`NIGHTLY_WEBHOOK_ENV_CANONICAL`、旧审计账/旧 goals/旧状态面回退、旧 push-review 产物路径，以及 `AGENTS_ALLOW_BASE_EDIT` 的历史别名说明。
- **命令/配置别名**：`router` 子命令与 `workflow.json.router` 配置键删除（只认 `vts`）；tier 别名 `heavy`/`light` 删除（只认 `ahead-1..4`）；无 `beat` 字段的旧 finish/task 锁直接判陈（不再按 pid 兜底）。
- **旧环境变量别名**：删除来源项目的 tier token 与 webhook 变量别名，不设兼容期；tier tokenEnv 统一为 `<envPrefix>_TIER_AHEAD<N>_TOKEN`。
- **来源项目物料**：示例归档、五个宿主专用技能、宿主写作约定；全部移出仓库归档，不随 1.0.0 分发。
- `.dockmaster/docs/TODOList.md` 迁入项目面 `.dockmaster/project/TODOList.md`；评测 README 的来源项目红线与“模板项目/原项目回迁”措辞清除。
- **记忆系统（T-8 四期）**：给编排器装上三层记忆面——`memory status` 港务状态板一屏看清在途/待批示/阻塞（跨会话 30 秒接上全局）；`project/memory/` 策展记忆沉淀项目决策与批示偏好（随仓库跨机同步，自动注入各船 prompt）；nightly 自动把人工批示翻成记忆候选；`memory search` 跨任务查历史批示与决策（commit 431ead5、e73ae1c、444a120、f0ce92c）。
- **记忆系统实测修复**：任务提交后状态板即时刷新（此前待跑段滞后到下一次位移）；中文批示的候选不再被 slug 校验拒收（commit eec1d4d）。
- **文档式样 V2**：README / CHANGELOG / 概要设计 / 详细设计 / 调研报告五份式样模板（每节带内容义务与可裁剪声明）+ `docs-lint.mjs` 结构检查 + research / spec prompt 自动附加式样参考；对外文档写作规范自 modeldock 收编（用户视角五原则、条目从提交翻译、反例对照、自检清单）（commit 4076fc3、0a9729c）。

### 修复

- CLI 可用性探测（claude/codex/dsh）在 Windows 上补回 `shell` 选项：`shellCommandline` 产出的单串命令现在能命中 PATH 上的 `.cmd` 包装；新增 `.dockmaster/tests/backend-cli-probe.test.mjs` 回归用例，避免 `drain` 预检误判 CLI 不可用。
- `init.mjs` 删除 `--layout` 迁移分支与旧状态面 doctor 检查，只认 layout v3；`layout` 缺省常量更名 `DEFAULT_LAYOUT`。
- `paths.test.mjs` / `policy.test.mjs` 移除旧布局与历史 hatch 断言，新增“旧路径不回退”用例。
- `policy-dispatch.mjs` 只写 `.dockmaster/state/audit/policy.jsonl`，不再双读旧审计账。
- `.gitignore` 补 `*.bak`、`.claude/settings.local.json`；CI 加最小权限、并发取消与超时。
