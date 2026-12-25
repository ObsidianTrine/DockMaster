# Dockmaster 引擎开发指南（AGENTS.md）

> 面向在**本仓**修改 Dockmaster 引擎的 agent / 人。使用编排器的操作手册在
> `.dockmaster/workflows/orchestrator.md`；本文件只写“改引擎时不能破的约定”。

## 项目概览

- 这是 Dockmaster 的**自举母仓**：`.dockmaster/` 既是引擎发行物，也是第一个宿主项目的配置。
- **layout v4**：引擎整体住 `.dockmaster/`（产品自有命名空间）；宿主项目自己的 `.agents/` 引擎零主权——唯一写入是技能投影 `.agents/skills/dockmaster/`（含 `.claude/skills/dockmaster/`）。新宿主接入 = 整目录拷 `.dockmaster/` + `node .dockmaster/scripts/init.mjs new`。
- 当前版本 **1.0.0**：`.dockmaster/engine-manifest.json` 是版本权威源，`package.json` 与 `engine.lock.json` 由测试锁死一致。
- 纯 Node 标准库，**零第三方依赖**；Node ≥ 22。
- `engine-manifest.json` 是 engine / project 唯一边界；`workflow.json` 是本仓的宿主描述符。

## 命令速查

| 用例 | 命令 |
|---|---|
| 引擎自测 | `node .dockmaster/scripts/run-tests.mjs` |
| 全量门禁 | `node .dockmaster/project/gate/test-gate.mjs` |
| 配置/宿主/锁自检 | `node .dockmaster/scripts/init.mjs doctor` |
| 重签引擎锁 | `node .dockmaster/scripts/init.mjs refresh-lock` |
| 可移植门禁 | `node .dockmaster/scripts/portability-lint.mjs` |
| 技能面校验 | `node .dockmaster/scripts/skill-doctor.mjs` |
| 宿主注册同步 | `node .dockmaster/scripts/host-sync.mjs [--check]` |
| 新宿主接入（宿主项目里跑） | `node .dockmaster/scripts/init.mjs new` |

## 工程硬性约定

1. **不得引入第三方依赖**；引擎面只用 Node 标准库。
2. **`.dockmaster/` 物理位置与命名空间边界是跨项目契约**：hooks 命令、worktree 根、hosts 注册、文档命令都写死这个前缀；不要改名/搬家。引擎代码不得引用 `.agents/` 下除 `skills` 投影外的任何路径（`portability-lint` hardPatterns 封禁回潮）。
3. **engine / project 边界**：
   - 会随引擎分发的通用能力 → `manifest.engine.*`；
   - 本仓自己的门禁/目标/画像/规则/评测 → `manifest.project.*`；
   - 引擎代码里不得出现具体项目名、端口、旧仓库路径；项目数据只住 `workflow.json` / `project/`。
4. **状态面永不入库**：`.dockmaster/state/`、`.dockmaster/worktrees/`、`NOTES.md`。
5. **改引擎面后必须重签锁**：`refresh-lock`，否则 `doctor` 判红。
6. **改宿主注册先改 `.dockmaster/hosts/*.json`**，再 `host-sync`；不要只手改 `.claude/settings.json`。改引擎技能（`.dockmaster/skills/dockmaster/`）后同样跑 `host-sync` 刷新投影。
7. **文档示例必须中性**：用 `demo-project`、`app/`、`8080` 等占位，不要写真实客户/项目名；文档里的命令、路径、键名、默认值必须与代码一致。
8. **不要重命名 `orchestrator.mjs`**：命令名是接口契约，Dockmaster 只是体系名。
9. **环境变量统一由 `workflow.json` 的 `envPrefix` 派生**（缺省 `AGENTS`）：新变量写成 `${envPrefix}_XXX`，不得新增写死的 `AGENTS_*`/`ORCH_*` 别名；密钥只走 env，不落盘。
10. **首个发行版起不设兼容层**：不读旧布局（layout v3 的共享 `.agents/` 引擎面）、旧配置键、旧环境变量别名；不要在引擎里新增 `legacy*` 回退或迁移分支。

## 多 Agent 并行开发

- 禁止直接在基准分支（`develop`）改代码文件；走 `node .dockmaster/scripts/feature-branch.mjs start <task-id>`。`main` 是发布分支，只接受经授权的 `develop` 发布合入；两者都受 hook 保护。
- 完整规程见 `.dockmaster/workflows/feature-branch.md`；审查口径见根 `REVIEW.md`，操作流程见 `.dockmaster/workflows/code-review.md`。
- 发版永远人工授权：见 `.dockmaster/workflows/release.md`；agent 不得自行 push/tag。

## 验证纪律

改完代码至少跑权威门禁（它串起引擎自测 + portability + skill + host 漂移 + metrics + doctor）：

```bash
node .dockmaster/project/gate/test-gate.mjs
```

未初始化 git 时门禁会跳过 doctor，初始化后必须重跑。全绿才算完成；有意的引擎面改动先确认 diff，再 `refresh-lock`。需要单项定位时再跑 `run-tests.mjs` / `portability-lint.mjs` / `skill-doctor.mjs` / `host-sync.mjs --check` / `init.mjs doctor`。
