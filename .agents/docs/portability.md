# 可移植性（Portability）权威说明

> 面向「把 `.agents/` 拷到另一个项目」与「从模板升级引擎」的唯一权威文档。
> 命令清单见 [../reference/orch-commands.md](../reference/orch-commands.md)，配置键见
> [../reference/orch-config.md](../reference/orch-config.md)。

## 1. 边界：engine vs project

`.agents/engine-manifest.json` 是唯一边界声明：

| 段 | 含义 | 升级行为 |
|---|---|---|
| `engine.code` / `templates` / `tests` / `docs` | 随引擎分发的通用工具链 | `agent-init upgrade` 覆盖 |
| `project.config` | `.agents/workflow.json`、项目画像 | 只做增量迁移，永不覆盖红线值 |
| `project.code` / `docs` / `evals` | 项目自有门禁、领域手册、评测集 | 永不覆盖、永不删除 |

**layout v3 起，边界同时是目录边界**（完整地图见 [`repo-layout.md`](repo-layout.md)）：

- 根目录 = 契约（5 个 JSON）；
- 顶层引擎目录（`scripts/ hooks/ hosts/ profiles/ templates/ tests/ docs/ reference/ conventions/ workflows/ skills/`）= 只读；
- `project/` = 项目面，新项目整体重写；
- `state/` = 状态面，唯一可写运行期，永远不入库；
- `worktrees/` 是 git 拥有的例外。

物理位置由 `engine-manifest.json` 的 `layout` 键声明，引擎代码只经
`scripts/orchestrator/paths.mjs` 读取；清单仍负责升级对账。

## 2. 描述符 v2：项目形状全部归配置

`workflow.json` 里与语言/目录/网关形态有关的键（全部可选，缺省回落 node-ts 画像）：

| 键 | 作用 | 缺省 |
|---|---|---|
| `layout` | `{codeRoots,testRoots,docRoots,codeExts,commentSyntax}`：分级白名单、端口扫描、TODO 巡检、验收锚点共用 | `src/`、`test/`、`docs/`、TS/JS 族、`//` |
| `onboardingDocs` | prompt 系统层注入的约定文档；文件缺失降级为 `reviewNotes` 摘要，不崩 | `["AGENTS.md"]` |
| `knownIssuesDoc` | 已知问题账本路径；planner/propose 禁出卡红线 + 巡检信号 | 未配 = 关闭 |
| `productPaths` | 发版提案的产品面路径前缀；区分产品/基建提交、定 semver | `[]` = 全部按产品面计 |
| `pushReviewNotes` | push 审查项目专属纪律；配置后整组替换通用纪律 | `[]` |
| `securityScan` | `{cmd,format:"npm-audit"\|"pip-audit"}` | `npm audit --json`（pip-audit：包数组或 2.x `{dependencies}` 对象；工具 error JSON 判不可用，不冒充当 clean） |
| `ci` | `{workflowName}`：scan 匹配主干失败 run | `"test"` |
| `obs` | 网关观测适配器 `{apiPrefix,adminHeader,homeDir,homeEnvs,displayName}`；键缺失 = 观测全关 | 全关 |
| `release` | `{sectionLang}`：CHANGELOG「未发布」段头词 | 中文「未发布」 |
| `engineGuard` | 可移植门禁的项目字面量清单 `{bannedLiterals,allowlist}` | 空 |

JSON Schema 在 `.agents/workflow.schema.json`（编辑器补全/校验）；`agent-init doctor` 另做轻量
类型检查（不引入第三方 schema 校验器）。

`engineGuard` 是**项目数据**：旧项目名、旧端口、兼容承诺写在 `workflow.json`，不写进引擎清单。
`portability-lint` 还会从 `projectName`、`protectedPorts`、`obs.homeDir`、`knownIssuesDoc`
自动派生模式，避免重复登记。

### 2.1 模板落盘（format）

画像可声明格式/配置模板：

```json
"format": [{ "template": "clang-format/clang-format", "to": ".clang-format" }]
```

- `template` 相对 `.agents/templates/`，`to` 是项目根相对路径；
- `agent-init init` 逐项 `ensureTemplateFile`：缺失才复制（字节级、原子写），已有副本保持不动；
- `--dry-run` 只打印；`--skip-templates` 整体跳过；`doctor` 对缺失项给 warn；
- 内置 `cmake` / `qt-构建配置` / `meson` 画像已声明 clang-format；项目画像可按 `id` 覆盖。

模板文件**不得以点开头**（`upgrade` 的 `copyRecursive` 与引擎锁 `walk()` 都跳过点条目）。
`upgrade --from` 只更新 `.agents/templates/`，不回写项目根已落盘副本——是否同步由项目人工决定。

## 3. 初始化：一条命令自动适配

```bash
node .agents/scripts/agent-init.mjs init            # 幂等初始化（默认子命令）
node .agents/scripts/agent-init.mjs init --defaults # 非交互
node .agents/scripts/agent-init.mjs profile         # 只看探测结果，不写盘
node .agents/scripts/agent-init.mjs migrate         # 只补缺失的可移植键
node .agents/scripts/agent-init.mjs doctor          # 自检（CI 可跑，error 退出 1）
node .agents/scripts/agent-init.mjs upgrade --from <引擎源> [--dry-run]
```

1.0.0 起只认 layout v3（`.agents/state/` + `.agents/project/`），没有旧布局迁移命令，
也不读取旧状态面回退；旧项目需先按 1.0.0 的目录契约重整后再接入。

### 探测链

`.agents/profiles/*.json` 内置画像：`node / python / cmake / meson / qt-构建配置 / rust / go`。
项目可在 `.agents/project/profiles/*.json` 增加/覆盖画像（按 `id` 覆盖）。

探测只看 marker（`any` / `all` / `anyGlobs` / `none`），命中多个画像时：

- `layout`：数组并集；
- 命令：多个画像给出不同值时**留空并标 ambiguous**，不臆造；交互模式追问，
  `--defaults` 下留空并提示手补；
- `package.json` 的 `scripts.test/build` 优先于画像缺省（更接近项目真实入口）。

### 幂等语义

- `workflow.json` 已存在：**原样保留**，只补缺失的 `layout/onboardingDocs/productPaths/
  securityScan/ci/knownIssuesDoc/engineGuard`；不自动改命令与红线。
- `--force`：按问答重建，覆盖前写 `.bak`。
- 宿主 hook：真源 `.agents/hosts/*.json`，合并式写入，不覆盖用户其他配置。
- `.gitignore`：只补缺失行，放进托管段，已覆盖则不动。
- `AGENTS.md`：缺失才写。
- `engine.lock.json`：初始化/升级后写引擎文件哈希。

## 4. 门禁与自检

```bash
node .agents/scripts/portability-lint.mjs           # 引擎代码项目字面量棘轮
node .agents/scripts/host-sync.mjs --check          # 宿主注册漂移
node .agents/scripts/agent-init.mjs doctor          # 上述 + 配置/分支/layout/lock/gitignore
node .agents/scripts/run-tests.mjs                  # 引擎自测（node:test，零依赖）
```

`portability-lint` 的基线在 `.agents/portability-baseline.json`，**只降不升**：
新增违规即红；修复后 `--update-baseline` 下调。除棘轮模式外，manifest 的
`portabilityLint.hardPatterns` 是**不可豁免的结构不变量**（如旧状态面路径回潮），
命中即红、基线管不到；豁免只能写进 pattern 的 `except` 并附理由。

`engine.lock.json` 漂移默认是 **error**（引擎面只读的机器门禁）：确认 diff 属有意改动后跑
`node .agents/scripts/agent-init.mjs refresh-lock` 重签；开发期临时放行用
`AGENTS_ALLOW_LOCK_DRIFT=1`（doctor 降级为 warn）。

## 5. 移植到新项目

```bash
# 目标项目根（尚无 .agents/）
cp -r <Dockmaster 母仓>/.agents .
node .agents/scripts/agent-init.mjs init
node .agents/scripts/agent-init.mjs doctor
node .agents/scripts/run-tests.mjs
```

目标仓已有 `.agents/` 时不要 `cp -r` 覆盖（会冲掉项目面与 workflow.json）——改用
`agent-init upgrade --from <Dockmaster 母仓路径>`，它只覆盖 `engine.*`，`project.*` 永不删除。

手工收尾：

1. 检查 `workflow.json` 的 `testCmd`（探测不出来时为空——不臆造）；
2. `protectedPorts` 必须人工确认；
3. 项目物一律放 `.agents/project/`（门禁、目标罗盘、画像、评测集、宿主插件），并在
   `engine-manifest.json` 的 `project.*` 登记——`doctor` 会反向校验是否有漏登记；
4. `.claude/settings.json` 随仓库提交；ZCode/DSH 项目按 `hosts/*.json` 同步/安装；
5. 若项目用网关观测，补 `obs`；不用网关则保持缺失（观测全关）；
6. 确认画像声明的格式模板已落盘（如根 `.clang-format`）——`agent-init init` 会自动补，缺失时 `doctor` 给 warn。

## 6. 升级：当前项目 → 模板 / 模板 → 当前项目

宿主项目以 Dockmaster 母仓为源升级引擎面：

```bash
# 在宿主项目根
node .agents/scripts/agent-init.mjs upgrade --from <Dockmaster 母仓路径> --dry-run
node .agents/scripts/agent-init.mjs upgrade --from <Dockmaster 母仓路径>
node .agents/scripts/agent-init.mjs doctor
```

`upgrade` 只覆盖源清单的 `engine.*` 路径；目标的 `project.*` 路径一律跳过。`workflow.json`
只做增量迁移。升级是**加法**：源清单里已删除的引擎文件不会从目标仓删除——需要清理时按
`doctor` 的锁漂移报告人工处理。

> 注意：`upgrade` 会复制源项目的引擎文档/测试。跨项目升级前先确认源仓的
> `engine-manifest.json` 已把项目专属手册放进 `project.docs`，否则会把领域手册带过去。

## 7. 本仓当前画像（Dockmaster 自举）

- 项目画像：内置 `node` 画像 + `workflow.json` 显式布局（无项目自定义画像）；
- `testCmd`：`node .agents/project/gate/test-gate.mjs`（引擎自测 + doctor + host 漂移 + 可移植/技能/指标自检）；
- `layout`：代码根 `.agents/scripts/`、`.agents/hooks/`，测试根 `.agents/tests/`，文档根 `.agents/docs/` 等；
- `obs`：未配置——观测面全关（本仓不使用外部网关）；
- `engineGuard.bannedLiterals`：源项目历史字面量（见 `workflow.json` 的 `engineGuard`，文档不重复列举），用于防止引擎再次被具体项目语境污染。

> 这是“引擎母仓”的画像，不是模板值。新宿主应按自己的技术栈重写 `workflow.json` 与 `project/`，
> 不要复制这里的项目名、路径或端口。
