# Changelog

**简体中文** ｜ [English](docs/en/CHANGELOG.md)
<!-- i18n-slot：新增语言时在上一行末尾追加链接（如 ｜ [日本語](docs/ja/CHANGELOG.md)），约定见 .dockmaster/conventions/docs-writing.md -->

本项目的所有显著变更都记录在本文件中。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## 未发布

## [1.0.0] - 2026-12-25

首个公开发行版：自治编码代理编排引擎——任务卡进、合并出的多 agent 闭环，自带记忆面、安全围栏与文档式样体系，零第三方依赖。

### 新增

- **自治编排闭环**：任务卡提交后自动走「worktree 隔离施工 → 机器门禁 → 独立 LLM 审查 → 人工/分级批示 → 合并」全链路；调试与审查返工子循环有界熔断，预算（轮次 / token / 耗时）默认强制。
- **多 agent 并行**：worktree 隔离 + 按改动面分区互斥 + 合并列车批量整合（一批任务只跑一次门禁）+ 合并队列冲突隔离；批验红了退回逐张定位元凶。
- **分支车道**：任务卡按类型分道（feature / hotfix / chore / spike），决定分支前缀与合并顺序；hotfix 主干先行，发布后自动提醒回合并。
- **集成分支自动就位**：活跃开发/集成分支固定为 `develop`，生产分支可以是 `main` 或 `master`（`productionBranch` 指定）；宿主仓库只有 main/master 也能直接接入——`develop` 缺失时自动创建。
- **记忆系统**：`memory status` 状态板一屏看清在途 / 待批示 / 阻塞；`project/memory/` 策展记忆沉淀项目决策与批示偏好（随仓库同步、自动注入各 agent 提示词）；nightly 把人工批示提炼成记忆候选；`memory search` 跨任务查历史批示与决策。
- **调研与规格**：research 产出带引用的调研报告（日期标注 / 双源交叉 / 逐字复核三道可信度防线）→ spec 三件套（需求 / 设计 / 任务，EARS 验收）→ 人工审阅后拆卡。
- **文档式样体系**：README / CHANGELOG / 概要设计 / 详细设计 / 调研报告五份式样模板 + `docs-lint` 结构检查 + 对外写作规范。
- **宿主接入一条命令**：整目录拷 `.dockmaster/` 后 `node .dockmaster/scripts/init.mjs new` 四步闭环（项目面重置 / 清运行期 / 重建配置 / 注册 + 技能投影），配中性项目骨架。
- **安全围栏**：自治会话的 git 子命令白名单，间接执行与注入形态拦截；worker 不持有发布凭据，push / tag / 发布合入永远人工授权；指令面与守卫自身的改动需人工批准；引擎锁防篡改，漂移即门禁红；审批凭据与外发通道不下传 worker。
- **引擎自测与工具面**：node:test 自测套件（400+ 用例）+ `npm run gate / doctor / drill / coverage` 工具脚本；弃船演习（drill）在 mock 后端零成本验证闭环。
- **跨平台**：Windows / macOS / Linux 全平台支持（进程树清理、路径处理与 CLI 探测均按平台差异处理）。

> 版本号权威源：`.dockmaster/engine-manifest.json` 的 `version`。
