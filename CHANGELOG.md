# Changelog

**简体中文** ｜ [English](docs/en/CHANGELOG.md)
<!-- i18n-slot：新增语言时在上一行末尾追加链接（如 ｜ [日本語](docs/ja/CHANGELOG.md)），约定见 .dockmaster/conventions/docs-writing.md -->

本项目的所有显著变更都记录在本文件中。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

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
