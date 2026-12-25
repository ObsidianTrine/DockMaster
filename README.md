# Dockmaster

**简体中文** ｜ [English](docs/en/README.md)
<!-- i18n-slot：新增语言时在上一行末尾追加链接（如 ｜ [日本語](docs/ja/README.md)），约定见 .dockmaster/conventions/docs-writing.md -->

**本机自治编码代理编排系统**——把一句话任务编译成「拆卡 → 隔离施工 → 机器门禁 → 独立审查 → 合并」的完整闭环，多 agent 并行互不踩脚。命令行入口仍是 `.dockmaster/scripts/orchestrator.mjs`；Dockmaster 是体系名（坞长），不是命令名。

## 解决什么问题

- **AI 说做完了 ≠ 真做对了**：每张任务卡强制机器门禁 + 独立 LLM 审查双重验证，自报与实测不符时以实测为准。
- **多任务并行就互相踩**：worktree 隔离 + 按改动面分区互斥 + 合并列车批量整合，多 agent 同仓干活互不踩脚。
- **换个会话就失忆**：事件账 + 港务状态板 + 策展记忆三层记忆面，新会话 30 秒接上「项目现在在干什么、上次为什么那么决定」。

一句话：把「多个 AI 代理在一个仓库里可靠地干活」所需的全部机制，做成一个可整目录拷贝进任何项目的引擎目录。

## 工作原理

```
任务卡 ──► 调度 ──► worker（worktree 隔离施工）──► 静态门禁 ──► LLM 独立审查
            ▲                                        │失败（回炉，有界）      │通过
            │                                        └──────────────────────►│
            └─ 记忆面（状态板/策展记忆/检索）◄─ 事件账                     awaiting-human
                                                                            │人工/分级批示
                                                                            ▼
                                                                       merge --no-ff 合并
```

- **零第三方依赖**：纯 Node 标准库，Node ≥ 22。
- **嵌入宿主项目**：引擎以 `.dockmaster/` 目录随宿主仓库同进退；宿主只需要提供 `workflow.json` 与 `project/`。
- **自举母仓**：本仓库既是引擎源码，也是第一个宿主项目——Dockmaster 用自己开发自己。
- **状态不入库**：`.dockmaster/state/` 与 `.dockmaster/worktrees/` 是运行期目录，永远不提交。

## 快速开始（作为宿主项目使用）

整目录拷贝 + 一条命令接入（宿主已有一套自己的 `.agents/` 也不冲突——引擎住 `.dockmaster/` 自有命名空间，对宿主的 `.agents/` 只投影技能）：

```bash
# 在目标项目根
cp -r <Dockmaster 母仓>/.dockmaster .
node .dockmaster/scripts/init.mjs new        # 四步闭环：项目面重置为骨架 / 清运行期 / 重建配置 / 注册+投影
node .dockmaster/scripts/init.mjs doctor     # 按 doctor 提示补 testCmd、protectedPorts 等宿主数据
node .dockmaster/scripts/run-tests.mjs       # 引擎自测应全绿
```

> 为什么必须用 `new` 而不是普通 `init`：整目录拷贝会带来母仓的 `workflow.json`（项目名/分支红线/testCmd）、`project/` 与 `state/` 运行态，而 `init` 对已有配置**原样保留**——母仓红线会这样继承进新项目。`new` 负责把项目面重置为中性骨架（`templates/project-skeleton/`）、清掉运行期残留、按探测链重建配置；交互模式会先列出全部将被替换的内容。
> 存量宿主升级引擎面不用 `cp -r`：`node .dockmaster/scripts/init.mjs upgrade --from <母仓路径>` 只覆盖 `engine.*`，项目面永不删除。

## 分支模型

- `develop`：活跃开发/集成分支。feature 分支从它起步、合并回它；日常改动与门禁都落在这里。宿主仓库只有 `main`/`master` 也能直接接入——`develop` 缺失时引擎会自动创建（生产分支名由 `workflow.json` 的 `productionBranch` 指定，缺省 `main`）。
- `main`：发布分支。只接受经人工授权的 `develop` 发布合入，外加版本 tag；不直接接受功能改动。
- 两者都在 `workflow.json` 的 `baseBranches` 保护清单里，`guard-base` hook 拦截直改代码文件。

## 本仓开发（引擎母仓）

```bash
npm test                 # node .dockmaster/scripts/run-tests.mjs（400+ 用例）
npm run gate             # 引擎自测 + doctor + host 漂移 + portability + skill + metrics
npm run doctor           # init doctor（需要 git 仓库）
npm run lint:portability # 引擎代码项目字面量棘轮
npm run doctor:skills    # SKILL.md frontmatter/预算校验
npm run sync:hosts       # 按 .dockmaster/hosts/*.json 同步宿主注册
npm run refresh-lock     # 改完引擎文件后重签 .dockmaster/engine.lock.json
npm run drill            # mock 后端跑一遍编排闭环演习
npm run coverage         # 引擎自测 + Node 原生覆盖率报告
```

**改完引擎面（`manifest.engine.*`）必须跑 `npm run refresh-lock`**；否则 `doctor` 会把锁漂移判为 error。

## 目录地图

权威地图见 [`.dockmaster/docs/repo-layout.md`](.dockmaster/docs/repo-layout.md)。一句话规则：

> 根目录只放契约；顶层引擎目录只读；写只发生在 `project/` 与 `state/`；`state/` 永远不进 git。

- `.dockmaster/engine-manifest.json`：engine / project 唯一边界声明；
- `.dockmaster/workflow.json`：本仓的宿主描述符（项目名、命令、红线、布局）；
- `.dockmaster/project/`：Dockmaster 自己的门禁、目标、画像、规则、评测集；
- `.dockmaster/state/`、`.dockmaster/worktrees/`：运行期，gitignore。

## 版本与发行

- 当前版本：**1.0.0**。权威源：`.dockmaster/engine-manifest.json` 的 `version`；`package.json` 与 `.dockmaster/engine.lock.json` 必须与它一致（有测试锁死）。
- 宿主升级：`node .dockmaster/scripts/init.mjs upgrade --from <本仓路径> [--dry-run]`，只覆盖 `manifest.engine.*`，项目面永不覆盖。
- 详细流程见 [`.dockmaster/docs/releasing.md`](.dockmaster/docs/releasing.md) 与 [`.dockmaster/workflows/release.md`](.dockmaster/workflows/release.md)。

## 文档索引

| 读者 | 文档 |
|---|---|
| 第一次接触 | 本 README |
| 使用编排器 | `.dockmaster/workflows/orchestrator.md`、`reference/orch-commands.md` |
| 接续实现/评审 | `.dockmaster/docs/design-orchestrator.md` |
| 移植/升级引擎 | `.dockmaster/docs/portability.md`、`.dockmaster/docs/repo-layout.md` |
| 改引擎本身 | `AGENTS.md`、`REVIEW.md`、`.dockmaster/workflows/release.md` |
| 贡献与安全 | `CONTRIBUTING.md`、`SECURITY.md` |

## 许可证

MIT。详见根 [`LICENSE`](LICENSE)（Copyright © 2026 Dockmaster project contributors）。
