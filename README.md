# Dockmaster

本机自治编码代理编排系统。命令行入口仍是 `.agents/scripts/orchestrator.mjs`；Dockmaster 是体系名（坞长），不是命令名。

- **零第三方依赖**：纯 Node 标准库，Node ≥ 22。
- **嵌入宿主项目**：引擎以 `.agents/` 目录随宿主仓库同进退；宿主只需要提供 `workflow.json` 与 `project/`。
- **自举母仓**：本仓库既是引擎源码，也是第一个宿主项目——Dockmaster 用自己开发自己。
- **状态不入库**：`.agents/state/` 与 `.agents/worktrees/` 是运行期目录，永远不提交。

## 快速开始（作为宿主项目使用）

当前推荐的最小流程（不要把母仓的 `workflow.json` / `project/` 一起复制）：

1. 只把引擎面复制到目标项目的 `.agents/` 下：按 `.agents/engine-manifest.json` 的 `engine.*` 清单（`scripts/`、`hooks/`、`hosts/`、`profiles/`、`templates/`、`tests/`、`docs/`、`reference/`、`conventions/`、`workflows/`、`skills/dockmaster/`）以及 `engine-manifest.json`、`workflow.schema.json`、`portability-baseline.json`。**不要**复制母仓的 `workflow.json`、`project/`、`state/`、`worktrees/`、`engine.lock.json`（前三个是宿主数据/运行态，锁由 `init` 生成）。
2. 在目标项目根运行：
   ```bash
   node .agents/scripts/agent-init.mjs init
   node .agents/scripts/agent-init.mjs doctor
   node .agents/scripts/run-tests.mjs
   ```
3. 按 `doctor` 提示补 `testCmd`、`protectedPorts`、`project/` 门禁等宿主数据。
4. `node .agents/scripts/host-sync.mjs` 生成并提交宿主的 `.claude/settings.json`。

 > 为什么不直接 `cp -r .agents`：母仓的 `workflow.json`、`project/`、`state/`、`worktrees/` 是 Dockmaster 自己的宿主数据与运行态；直接复制会让新项目继承母仓的 `projectName`/`testCmd`/红线，并把运行态带进版本库。目标仓已有 `.agents/` 时改用 `agent-init upgrade --from <本仓路径>`，它只覆盖 `engine.*`。

## 分支模型

- `develop`：活跃开发/集成分支。feature 分支从它起步、合并回它；日常改动与门禁都落在这里。
- `main`：发布分支。只接受经人工授权的 `develop` 发布合入，外加版本 tag；不直接接受功能改动。
- 两者都在 `workflow.json` 的 `baseBranches` 保护清单里，`guard-base` hook 拦截直改代码文件。

## 本仓开发（引擎母仓）

```bash
npm test                 # node .agents/scripts/run-tests.mjs（200+ 用例）
npm run gate             # 引擎自测 + doctor + host 漂移 + portability + skill + metrics
npm run doctor           # agent-init doctor（需要 git 仓库）
npm run lint:portability # 引擎代码项目字面量棘轮
npm run doctor:skills    # SKILL.md frontmatter/预算校验
npm run sync:hosts       # 按 .agents/hosts/*.json 同步宿主注册
npm run refresh-lock     # 改完引擎文件后重签 .agents/engine.lock.json
npm run drill            # mock 后端跑一遍编排闭环演习
npm run coverage         # 引擎自测 + Node 原生覆盖率报告
```

**改完引擎面（`manifest.engine.*`）必须跑 `npm run refresh-lock`**；否则 `doctor` 会把锁漂移判为 error。

## 目录地图

权威地图见 [`.agents/docs/repo-layout.md`](.agents/docs/repo-layout.md)。一句话规则：

> 根目录只放契约；顶层引擎目录只读；写只发生在 `project/` 与 `state/`；`state/` 永远不进 git。

- `.agents/engine-manifest.json`：engine / project 唯一边界声明；
- `.agents/workflow.json`：本仓的宿主描述符（项目名、命令、红线、布局）；
- `.agents/project/`：Dockmaster 自己的门禁、目标、画像、规则、评测集；
- `.agents/state/`、`.agents/worktrees/`：运行期，gitignore。

## 版本与发行

- 当前版本：**1.0.0**。权威源：`.agents/engine-manifest.json` 的 `version`；`package.json` 与 `.agents/engine.lock.json` 必须与它一致（有测试锁死）。
- 宿主升级：`node .agents/scripts/agent-init.mjs upgrade --from <本仓路径> [--dry-run]`，只覆盖 `manifest.engine.*`，项目面永不覆盖。
- 详细流程见 [`.agents/docs/releasing.md`](.agents/docs/releasing.md) 与 [`.agents/workflows/release.md`](.agents/workflows/release.md)。

## 文档索引

| 读者 | 文档 |
|---|---|
| 第一次接触 | 本 README |
| 使用编排器 | `.agents/workflows/orchestrator.md`、`reference/orch-commands.md` |
| 接续实现/评审 | `.agents/docs/design-orchestrator.md` |
| 移植/升级引擎 | `.agents/docs/portability.md`、`.agents/docs/repo-layout.md` |
| 改引擎本身 | `AGENTS.md`、`REVIEW.md`、`.agents/workflows/release.md` |
| 贡献与安全 | `CONTRIBUTING.md`、`SECURITY.md` |

## 许可证

MIT。详见根 [`LICENSE`](LICENSE)（Copyright © 2026 Dockmaster project contributors）。
