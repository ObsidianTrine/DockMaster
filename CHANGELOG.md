# Changelog

**简体中文** ｜ [English](docs/en/CHANGELOG.md)
<!-- i18n-slot：新增语言时在上一行末尾追加链接（如 ｜ [日本語](docs/ja/CHANGELOG.md)），约定见 .dockmaster/conventions/docs-writing.md -->

本项目的所有显著变更都记录在本文件中。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## 未发布

### 安全

- **worker 现写现跑的脚本不再能绕过发布红线**（此前脚本只要 `git add` 进暂存区就能执行，未提交的脚本可以夹带 push/tag；现在必须已提交且未被再改动）。
- **worker 会话拦截更多 git 伪装形态**（绝对路径或带引号的 git、经 `command`/`sudo`/`find -exec` 包装的 git、`git -c` 临时配置、别名、`git config` 写入；此前这些都被当作「非 git 命令」放行）。
- **worker 不得直接调用引擎控制面**（`orchestrator.mjs`、`feature-branch.mjs` 的合并类子命令、`init.mjs` 的接入类子命令、`host-sync --install-machine` 在自治会话里被拒——批准与合并只属于编排器闭环与人工）。
- **指令面与守卫自身不再自动合并**（`AGENTS.md`/`CLAUDE.md`、`.dockmaster/` 下的 workflows、conventions、project/memory、tests、hosts、project/gate 与引擎锁文件改为需人工批准；`corePaths` 的目录条目按前缀生效）。
- **门禁快捷路径核对事件账**（`finish --skip-test` 只在事件账里有对应门禁记录时才免验证；此前报一个 sha 就能跳过验证）。
- **`autoApprove` 缺省关闭**（「超时即替人批准合并」改为显式启用；此前缺省开，`init new` 生成的宿主配置漏配即生效）。
- **审查裁决不被埋入的汇总行压低**（输出里多条 `REVIEW_SUMMARY` 并存时逐项取最大；此前取第一处匹配，diff 里埋一行 `blockers=0` 就能吞掉阻塞项）。
- **worker 子进程不再继承编排器的审批凭据与外发通道**（飞书审批 token、webhook、管理 token、调度锁豁免标记不下传；调研与仲裁会话在所有后端上都显式只读）。
- **引擎锁不再被 `init` 洗白**（`init`/`new`/`upgrade` 只补缺不重签，重签只属于 `refresh-lock`；`upgrade` 以引擎源的锁为基线，源改过未重签则拒绝升级）。
- **push 审查门禁对 `git -c` 保守处理**（带临时配置的 push 不再按「只推当前分支」放行）。

### 修复

- **worker 进程树的孙进程不再成为孤儿**（组长先退出时也补发 SIGKILL；此前只有组长还活着才升级，忽略 SIGTERM 的孙进程会一直留着）。
- **装依赖期间任务锁心跳不再停更**（依赖安装改为异步；此前同步执行会冻结心跳，超过 60 秒即被别的进程判为陈锁接管，出现两个 worker 写同一个 worktree）。
- **向 CLI 写入大 prompt 不再崩溃整个 run 进程**（stdin 管道先断时的 EPIPE 转为启动失败走重试）。
- **宿主配置里的失效 hook 被自动回收**（引擎 hook 改名或搬家后，`host-sync` 会移除指向旧脚本的旧命令；此前只增不删，旧命令每次工具调用都先失败一次）。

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
