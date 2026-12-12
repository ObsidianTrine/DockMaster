# Changelog

## 未发布

### Changed

- **分支模型（Plan A+B）**：任务卡新增 `kind` 车道（`feature` 缺省 / `hotfix` / `chore` / `spike`），分支前缀、合并队列顺序与回合并义务由车道决定；`hotfix` 改为**主干先行**（修复落 `baseBranch`，再由 `backport` 拣选到 `productionBranch`），废弃「从生产分支开分支再回合主干」的旧路径（该路径的回合并义务只能靠人记）。
- `feature-branch.mjs` 新增**合并队列**（merge train）：一批候选合并后跑一次 `testCmd`，红则缩批定位元凶；单卡 `finish` 路径不变。
- `workflow.json` 新增 `productionBranch`（缺省 `main`）：`hotfix` 的回合并目标。
- **分支模型（Plan A）**：`develop` 成为活跃开发/集成分支（feature-branch 的起点与合并目标），`main` 收紧为发布分支，只接受经人工授权的 `develop` 发布合入。`workflow.json.baseBranch=develop`，`baseBranches` 仍保护 `main`。
- **Node 基线提升到 ≥ 22**（`.nvmrc` 固定 24）：`package.json.engines`、CI 矩阵与全部文档同步。
- 发布流程改为「`develop` 落版本/CHANGELOG → 人工授权合入 `main` → `main` 复跑门禁 → push/tag」，见 `.agents/workflows/release.md`。
- CI 扩展：push 触发 `main` + `develop`，Node 22/24 × Ubuntu/Windows，macOS Node 24（PR/定时/手动），新增 mock drill 与原生覆盖率作业，并加每周定时任务。
- `scan` / `nightly` / `drift` / `reconcile` / `push-review` 的基准分支缺省统一为 `develop`（显式配置优先）。
- **许可证由「内部专有 / UNLICENSED」改为 MIT**：根 `LICENSE` 换成 MIT 全文，`package.json` 的 `license` 字段、README 许可段同步；对外发布形态定为公开仓库。

### Added

- `.agents/scripts/orchestrator/lanes.mjs`：车道纯逻辑（分支前缀 / 分支名反解 / 合并顺序 / 回合并义务），零依赖可单测。
- `feature-branch.mjs backport <task-id>`：把 hotfix 提交 cherry-pick 到 `productionBranch` 并复跑门禁；冲突或门禁红自动回滚，欠条落 `state/backports/`（运行态不入库）。
- `feature-branch.mjs queue [--limit N] [--dry-run]`：合并队列（hotfix > feature > chore > spike）。
- `tests/merge-lanes.test.mjs`：车道校验 / hotfix→backport 全链 / 合并队列的真实 git 拓扑回归锚。
- `.github/`：Dependabot（仅 GitHub Actions）、CODEOWNERS、PR 模板、CodeQL（私有仓库需 GHAS，`ENABLE_CODEQL=true` 后启用）。
- 根 `SECURITY.md`、`CONTRIBUTING.md` 与 `.nvmrc`。
- `tests/syntax-check.test.mjs`：对 `manifest.engine.code` 全量跑 `node --check`。
- `run-tests.mjs --coverage`：透传 Node 原生覆盖率，供 CI 报告。
- 文档链接自检增加大小写精确比对（Windows/macOS 不再放过错误大小写）。

### Fixed

- `feature-branch finish` 在 Windows 8.3 短路径下（`os.tmpdir()` 常见）误判「no worktree」：worktree 定位改为分支反解 + realpath 归一，清理改用 git 规范路径。
- 修正 orchestrator / scan 中写死的 `main` 缺省值，统一为 `develop`。
- 清理文档中残留的 `*.py` / `pip-audit` / 无远端 CI / `origin/main` 等与本仓现状不符的描述。

## v1.0.0（未发布，待人工授权打 tag）

Dockmaster 引擎独立成母仓后的第一个稳定基线。

### Added

- 根 `LICENSE`（MIT）与 `REVIEW.md`（审查口径：引擎边界、零依赖、锁、状态、文档中性化、无兼容层）。
- `.agents/workflows/release.md`：发版提案 → 人工授权 → `<envPrefix>_ALLOW_RELEASE=1` 白名单命令的完整发布序。
- `.agents/project/incidents/`：项目面事故账本，`metrics.json` 的 `sources.incidents` 指向这里。
- `tests/docs-links.test.mjs`：引擎文档本地链接自检（`manifest.engine.docs` 内相对链接必须可解析）。

### Changed

- 版本统一为 `1.0.0`：`engine-manifest.version`、`package.json`、`engine.lock.json` 由测试锁死。
- 分支守卫 hook 更名为 `guard-base.mjs`（原先的 `guard-develop` / `guard-main` 名称只描述来源分支，不再符合通用引擎语义）；所有宿主注册、DSH 插件、文档同步更新。
- 宿主注册、CI 与门禁收敛：CI 只跑权威 `node .agents/project/gate/test-gate.mjs`（Node 22/24 × Ubuntu/Windows），不再逐项重复检查。
- `reference/orch-config.md` 按当前 schema 重写：移除陈旧“本仓取值”、重复键与来源项目残留；默认值以代码/schema 为准。
- 文档示例中性化：引擎面不再出现宿主项目名、端口、路径或旧仓库命令；`code-review.md`、`repo-layout.md`、`portability.md`、`design-orchestrator.md` 等同步修正。

### Removed

- **兼容层**（不设过渡期）：旧布局 `legacyStateRoots`、`agent-init migrate --layout`、`legacyScheduleNames`、`legacyReleaseHatches`、`LEGACY_ALLOW_RELEASE`、`NIGHTLY_WEBHOOK_ENV_CANONICAL`、旧审计账/旧 goals/旧状态面回退、旧 push-review 产物路径，以及 `AGENTS_ALLOW_BASE_EDIT` 的历史别名说明。
- **命令/配置别名**：`router` 子命令与 `workflow.json.router` 配置键删除（只认 `vts`）；tier 别名 `heavy`/`light` 删除（只认 `ahead-1..4`）；无 `beat` 字段的旧 finish/task 锁直接判陈（不再按 pid 兜底）。
- **旧环境变量别名**：删除来源项目的 tier token 与 webhook 变量别名，不设兼容期；tier tokenEnv 统一为 `<envPrefix>_TIER_AHEAD<N>_TOKEN`。
- **来源项目物料**：示例归档、五个宿主专用技能、宿主写作约定；全部移出仓库归档，不随 1.0.0 分发。
- `.agents/docs/TODOList.md` 迁入项目面 `.agents/project/TODOList.md`；评测 README 的来源项目红线与“模板项目/原项目回迁”措辞清除。

### Fixed

- CLI 可用性探测（claude/codex/dsh）在 Windows 上补回 `shell` 选项：`shellCommandline` 产出的单串命令现在能命中 PATH 上的 `.cmd` 包装；新增 `.agents/tests/backend-cli-probe.test.mjs` 回归用例，避免 `drain` 预检误判 CLI 不可用。
- `agent-init.mjs` 删除 `--layout` 迁移分支与旧状态面 doctor 检查，只认 layout v3；`layout` 缺省常量更名 `DEFAULT_LAYOUT`。
- `paths.test.mjs` / `policy.test.mjs` 移除旧布局与历史 hatch 断言，新增“旧路径不回退”用例。
- `policy-dispatch.mjs` 只写 `.agents/state/audit/policy.jsonl`，不再双读旧审计账。
- `.gitignore` 补 `*.bak`、`.claude/settings.local.json`；CI 加最小权限、并发取消与超时。
