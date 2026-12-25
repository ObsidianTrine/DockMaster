# Changelog

**简体中文** ｜ [English](docs/en/CHANGELOG.md)
<!-- i18n-slot：新增语言时在上一行末尾追加链接（如 ｜ [日本語](docs/ja/CHANGELOG.md)），约定见 .dockmaster/conventions/docs-writing.md -->

本项目的所有显著变更都记录在本文件中。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## 未发布

### 安全

- **worker 现写现跑的脚本不再能绕过发布红线**（此前脚本只要 `git add` 进暂存区就能执行，未提交的脚本可以夹带 push/tag；现在必须已提交且与 HEAD 是同一个 blob，脚本位是目录、经标准输入传代码、不点名的 `node --test` 同样拒，shell 执行的脚本（`bash x.sh` / `source x.sh`）同样过基线，且对 zcode / dsh 的 worker 同样生效）。
- **自治会话的 git 子命令改为白名单**（许可 `add / commit / diff / status / log / show / rebase` 与只读查询；此前只拒 push / tag 两个名字，`git send-pack` 就能把发布分支挪走，`git difftool --extcmd` 是任意命令执行；自定义子命令如 `git lfs` 需要时走人工）。
- **自治会话拦住一批间接执行与写出的形态**（引号、ANSI-C 引用与反斜杠变形如 `node -"e"`、`node $'-e'`；`sudo / nohup / timeout / find -exec` 与 PowerShell `iex` 等包装头；命令位与 git 参数位上的变量展开；命令替换拼出的 flag 如 `-e$EMPTY`；裸 shell 从标准输入吃代码如 `curl … | sh`、`sh < x.sh`、`source <(…)`；`git -c`；危险的赋值前缀如 `GIT_EDITOR` / `NODE_OPTIONS` 与 PowerShell 的 `Set-Item env:`；输出重定向到会话检出之外；npx 的 `--call / --package`、npm 的 `--prefix / --node-options` 等）。
- **worker 不得直接调用引擎控制面**（`orchestrator.mjs`、`feature-branch.mjs` 的合并类子命令、`init.mjs` 的接入类子命令、`host-sync --install-machine` 在自治会话里被拒，路径与子命令的变形同样拦——批准与合并只属于编排器闭环与人工）。
- **指令面与守卫自身不再自动合并**（`AGENTS.md` / `CLAUDE.md`、`.dockmaster/` 下的 workflows、conventions、project/memory、tests、hosts、project/gate 与引擎锁文件改为需人工批准；`corePaths` 的目录条目按前缀生效）。
- **门禁快捷路径核对事件账**（`finish --skip-test` 只在事件账里有对应门禁记录时才免验证；此前报一个 sha 就能跳过验证）。
- **autoApprove 缺省关闭**（「超时即替人批准合并」改为显式启用；此前缺省开，`init new` 生成的宿主配置漏配即生效）。
- **审查裁决不被埋入的汇总行压低**（输出里多条 `REVIEW_SUMMARY` 并存时逐项取最大；此前取第一处匹配，diff 里埋一行 `blockers=0` 就能吞掉阻塞项）。
- **worker 子进程不再继承编排器的审批凭据与外发通道**（飞书审批 token、webhook、管理 token、调度锁豁免标记不下传；调研与仲裁会话在所有后端上都显式只读）。
- **引擎锁不再被 `init` 洗白**（`init` / `new` 只补缺不重签，重签只属于 `refresh-lock`；`upgrade` 以引擎源的锁为基线，源改过未重签或没有锁则在写入任何文件之前拒绝）。
- **push 审查门禁对 `git -c` 保守处理**（带临时配置的 push 不再按「只推当前分支」放行）。
- **策略 hook 在裁决引擎出错时不再放行**（此前畸形输入会让 hook 以崩溃码退出，对宿主等于放行；现在按拦截处理）。

### 更改

- **接入只有 `main`/`master` 分支的宿主时，集成分支 `develop` 自动创建**（引擎不变量：活跃开发/集成分支固定叫 `develop`，生产分支名字不限、由 `productionBranch` 管）。`init`/`new` 生成的配置缺省基准从「当前分支」改为 `develop`（此前只有 main 的新项目会把 feature 分支直接落在发布线上）；develop 缺失时 `feature-branch` 自动从生产分支（`productionBranch` → `main` → `master` → 当前检出）创建并把主检出切过去，空仓库把 unborn HEAD 指向 `develop`。显式配置的其他 `baseBranch` 原样尊重、不代建；`doctor` 对缺失的基准分支告警并给出补建命令。
- **portability 棘轮改双向**：存量降至基线以下同样红（此前只提示、照样放行——基线高于实况时，≤ 基线的新增违规会静默通过，棘轮悄悄松掉）。修复存量后必须 `--update-baseline` 下调基线，门禁才回绿；`doctor` 同步按「超基线 / 低于基线」两栏报告。

### 修复

- **worker 进程树的孙进程不再成为孤儿**（Unix：组长先退出时也等到宽限期后对整组补 SIGKILL；此前只有组长还活着才升级，忽略 SIGTERM 的孙进程会一直留着）。
- **装依赖期间任务锁心跳不再停更，挂死会超时终止**（依赖安装改为异步并设 30 分钟超时；此前同步执行会冻结心跳，超过 60 秒即被别的进程判为陈锁接管，出现两个 worker 写同一个 worktree）。
- **向 CLI 写入大 prompt 不再崩溃整个 run 进程**（stdin 管道先断只记录，结局仍由 CLI 的退出码与输出给出，重试逻辑照常）。
- **宿主配置里引擎遗留的失效 hook 被回收**（指向 `.dockmaster/hooks/` 却不在当前描述里的旧命令在同步时移除；「悬空的引擎形态 hook」要清用新增的 `host-sync --prune`，已有仓库升级后跑一次即可）。
- **提交信息里的 `; git tag …` 不再被误拦**（命令按引号状态切段，引号内的分隔符是数据）。

## [1.0.0] - 2026-12-17

首个公开发行版：自治编码代理编排引擎——任务卡进、合并出的多 agent 闭环，自带记忆面与文档式样体系，零第三方依赖。

### 新增

- **自治编排闭环**：任务卡提交后自动走「worktree 隔离施工 → 静态门禁 → 独立 LLM 审查 → 人工/分级批示 → 合并」全链路；调试与审查返工子循环有界熔断，预算（turns/token/耗时）默认强制。
- **多 agent 并行**：worktree 隔离 + 按改动面分区互斥 + 合并列车批量整合（一批只跑一次门禁）+ 合并队列冲突隔离；批验红了退回逐张定位元凶。
- **分支车道**：任务卡按 `kind` 分道（feature/hotfix/chore/spike），决定分支前缀与合并顺序；hotfix 主干先行、发布后自动回合并。
- **记忆系统**：`memory status` 港务状态板一屏看清在途/待批示/阻塞（跨会话 30 秒接上全局）；`project/memory/` 策展记忆沉淀项目决策与批示偏好（随仓库跨机同步、自动注入各船 prompt）；nightly 自动把人工批示翻成记忆候选；`memory search` 跨任务查历史批示与决策（commit 431ead5、e73ae1c、444a120、f0ce92c）。
- **调研与规格**：research 产出带引用的调研报告（引用日期/双源交叉/逐字复核三道可信度防线）→ spec 三件套（requirements/design/tasks，EARS 验收）→ 人工审阅后拆卡。
- **文档式样体系**：README/CHANGELOG/概要设计/详细设计/调研报告五份式样模板（每节带内容义务与可裁剪声明）+ `docs-lint` 结构检查 + 对外文档写作规范（用户视角五原则、条目从提交翻译、反例对照、自检清单）（commit 4076fc3、0a9729c）。
- **宿主接入一条命令**：整目录拷 `.dockmaster/` 后 `init.mjs new` 四步闭环（项目面重置/清运行期/重建配置/注册+技能投影），配中性项目骨架模板（commit fc1a92b）。
- **引擎自测与工具面**：零第三方依赖的 node:test 自测套件 + `npm run gate/doctor/drill/coverage` 等工具脚本；弃船演习（drill）mock 闭环不烧真钱。

### 更改

- **引擎迁入 `.dockmaster/` 自有命名空间（layout v4）**：第三方宿主已有一套自己的 `.agents/` 也不冲突，宿主的 `.agents/` 引擎零主权（只投影技能）；机器级 hook 安装位随之迁至 `~/.dockmaster/hooks/`（commit fc1a92b）。
- **`agent-init.mjs` 更名 `init.mjs`**：新宿主接入是高频入口，短名好记；子命令不变（`init / migrate / profile / doctor / refresh-lock / upgrade`）。
- **分支模型**：`develop` 为活跃开发/集成分支，`main` 收紧为发布分支（只接受人工授权的发布合入）；两分支均在 hook 保护清单内。
- **发布流程**：`develop` 落版本与 CHANGELOG → 人工授权合入 `main` → `main` 复跑门禁 → push/tag 永远人工授权。
- **并发整合优化**：`finish` 改三段式（验证不排队、锁内只落钩）、门禁前预整合、合并冲突有界自愈回炉、分区判定精确化（commit 9b1f345）。
- **许可证改为 MIT**，对外发布形态定为公开仓库；Node 基线提升到 ≥ 22。

### 修复

- 策略引擎安全加固：`git rebase` 参数白名单（交互/`--exec`/双分支形态一律拒）、git 经 xargs 间接调用拒止、`--exec-path` 指定外部 git 目录拒止。
- Windows 兼容一批：8.3 短路径下 worktree 误判「no worktree」、CLI 可用性探测补回 `shell` 选项（PATH 上的 `.cmd` 包装可命中）。
- 批量整合的验证窗口并发覆盖防护：批验现场由专属锁串行化，回放前复查现场并逐张比对落钩的树。

> 版本说明：`[1.0.0]` 与 engine-manifest `version=1.0.0` 对应；发布动作（合入 `main`、打 tag）永远人工授权。此后新的显著变更从新的「未发布」段重新开始记录。
