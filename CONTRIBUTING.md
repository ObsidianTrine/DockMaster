# 贡献指南

## 环境

- Node.js ≥ 22（`.nvmrc` 固定为 24）。
- 零第三方依赖：引擎面只允许 Node 标准库，不要新增 `dependencies`。
- 不需要安装步骤；worktree 产出即可直接跑门禁。

## 分支模型

- `develop`：活跃开发/集成分支。所有功能与修复都合并到这里。
- `main`：发布分支。只接受经人工授权的 `develop` 发布合入与版本 tag。
- 两者都在保护清单里，**不要直接编辑**；用 feature-branch 工作流：

```bash
node .dockmaster/scripts/feature-branch.mjs start <task-id>
# 在 .dockmaster/worktrees/<task-id>/ 内修改并提交
node .dockmaster/scripts/feature-branch.mjs finish <task-id>
```

完整规程见 `.dockmaster/workflows/feature-branch.md`。合并前按 `.dockmaster/workflows/code-review.md`
用全新上下文审查 diff（口径见根 `REVIEW.md`）。

## 提交前

```bash
node .dockmaster/project/gate/test-gate.mjs
```

全绿才算完成。单项定位可跑 `run-tests.mjs` / `portability-lint.mjs` / `skill-doctor.mjs` /
`host-sync.mjs --check` / `init.mjs doctor`。引擎面有意改动需确认 diff 后
`node .dockmaster/scripts/init.mjs refresh-lock`；改 `.dockmaster/hosts/*.json` 后跑 `host-sync`。

## 改动约定

- **engine / project 边界**：通用能力进 `manifest.engine.*`；本仓门禁/目标/画像/规则/评测进
  `manifest.project.*`。引擎代码与引擎文档不得出现具体宿主项目名、端口、旧仓库路径。
- **状态永不入库**：`.dockmaster/state/`、`.dockmaster/worktrees/`、`NOTES.md`。
- **无兼容层**：1.0.0 不读旧布局、旧配置键、旧环境变量别名；不要新增 `legacy*` 回退。
- **环境变量**由 `workflow.json` 的 `envPrefix` 派生（缺省 `AGENTS`）；密钥只走 env，不落盘。
- **发布永远人工**：agent 不得自行 push / tag / 合入 `main`；授权流程见
  `.dockmaster/workflows/release.md`。
- 文档示例保持中性（`demo-project`、`app/`、`8080` 等占位），命令/路径/键名/默认值与代码一致。

## Pull Request

- 目标分支 `develop`；用 `.github/PULL_REQUEST_TEMPLATE.md` 的红线自查。
- CI 必须全绿（Ubuntu/Windows × Node 22/24；macOS Node 24 在 PR 与定时任务跑）。
- 行为变化附测试；纯文档改动可走 `finish --skip-test`，但 PR 仍需门禁绿。
