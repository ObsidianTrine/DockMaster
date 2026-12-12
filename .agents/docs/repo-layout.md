# 目录布局（Dockmaster，layout v3）

> 本文件是 `.agents/` 目录结构的唯一权威地图。改目录先改这里，再改
> `engine-manifest.json` 的 `layout` 键与路径清单；不变量由
> `.agents/tests/repo-layout.test.mjs` 与 `agent-init doctor` 机械校验。

## 0. 一句话规则

**根目录只放契约；顶层引擎目录只读；写只发生在 `project/` 与 `state/`；
`state/` 永远不进 git。**

唯一例外是 `skills/`：宿主（DSH/Claude）只认 `.agents/skills` 这个物理位置，所以**引擎路由技能
与项目技能共处一目录**，归属改用 `engine-manifest.json` 的 `engine.docs` / `project.docs` 逐条声明。

## 1. 目标结构

```
.agents/
├── workflow.json                  ┐
├── workflow.schema.json           │ 契约面：引擎与项目之间的接口
├── engine-manifest.json           │ （唯一允许出现在根的文件）
├── engine.lock.json               │
├── portability-baseline.json      ┘
│
├── scripts/                       ← 引擎入口 + 内核 + 基建库
│   ├── orchestrator.mjs           （CLI 路由）
│   ├── orchestrator/              （内核模块；paths.mjs 是路径唯一出口）
│   ├── lib/                       （引擎维护工具共享库）
│   └── feature-branch.mjs / agent-init.mjs / host-sync.mjs / …
├── hooks/                         ← 宿主调用的短命进程（PreToolUse 等）
├── hosts/                         ← 宿主注册真源（claude/zcode/dsh JSON 描述符；dsh/branch-guard/ 随引擎分发）
├── profiles/                      ← 内置技术栈画像（node/python/cmake/…）
├── templates/                     ← 引擎模板面（format 声明 → 项目根落盘）
├── tests/                         ← 引擎自测（node:test，零依赖）
├── docs/                          ← 设计与权威说明（读者：人，读一次）
├── reference/                     ← 命令/配置/事件字典（读者：人，随时查）
├── conventions/                   ← 写作与 spec 评审规约（人 + prompt 注入）
├── workflows/                     ← 操作手册 + 固化 prompt 模板（人 + 机器）
├── skills/                        ← 技能面：引擎路由技能（dockmaster）+ 项目技能
│   ├── dockmaster/SKILL.md        （引擎：manifest engine.docs）
│   └── <项目技能>/SKILL.md         （项目：manifest project.docs）
│
├── project/                       ← 项目面：新项目必须整体重写
│   ├── gate/test-gate.mjs         （testCmd 的落点）
│   ├── goals.md                   （人工维护的目标罗盘）
│   ├── profiles/<项目>.json       （项目自定义画像）
│   └── evals/{review,discovery}/  （考题集）
│
├── state/                         ← 状态面：唯一可写运行期，全 gitignore
│   ├── queue/  logs/  specs/  drafts/  research/
│   ├── release-proposals/  push-review/  notify-digest/
│   ├── audit/policy.jsonl  degraded.json
│   └── .scheduler-lock.json  .run-*.lock  .task-*.lock
│
└── worktrees/                     ← 例外：git 拥有绝对路径，不随 state 迁移
```

### 1.1 技能面（`skills/`）

宿主对技能只做**一层扫描**：`<root>/<name>/SKILL.md`（嵌套目录不认）。本仓的 root 是
`.agents/skills`（DSH `project-agents` rank 200）；Claude Code 只读 `.claude/skills`，需要时做投影。

| 归属 | 登记位置 | 升级行为 |
|---|---|---|
| 引擎路由技能 `dockmaster/` | `engine.docs` | `agent-init upgrade` 覆盖 |
| 项目技能 `<name>/` | `project.docs` | 永不覆盖（项目面保护） |

- frontmatter 契约：`name` 必须等于目录名；`description` ≤500 字符（宿主 catalog 上限），且
  **不得用裸标量写 `: `**——YAML 会当嵌套映射，整条 frontmatter 解析失败，宿主静默跳过该技能。
- 由 `skill-doctor.mjs` 机器校验（frontmatter/描述长度/资源引用/清单登记），已进
  `project/gate/test-gate.mjs` 第 7 步。
- 正文预算 ≤160 行 / ≤8KB：超出就把细节下沉 `references/`，模板放 `templates/`，样例放 `assets/`。
- **改动走 feature-branch**：技能面与 `AGENTS.md`/`CLAUDE.md` 虽以 `.md` 落盘，但改它们等于改
  agent 行为（等价 prompt 代码），`policy.mjs` 的 `isCodeBearingDoc` 会在合并目标分支上拦截直改。

### 1.2 模板面（`templates/`）

`templates/` 存放**随引擎分发**的项目根配置模板（如 `.clang-format`）。画像用
`format: [{ "template": "clang-format/clang-format", "to": ".clang-format" }]` 声明，
`agent-init init` 按「只补缺、不覆盖」落盘到项目根；`doctor` 对缺失项给 warn（不阻断存量项目）。

模板文件**不得以点开头**：`agent-init` 的 `copyRecursive`（upgrade）与引擎锁的 `walk()`
都会跳过 `.` 开头的条目，点文件模板会静默缺席升级与漂移检查。模板本体命名为
`clang-format`，由声明的 `to` 映射到项目根 `.clang-format`。

## 2. 四条不变量

| 编号 | 不变量 | 校验点 |
|---|---|---|
| I1 | 根目录只有 5 个契约 JSON + 白名单目录 | `tests/repo-layout.test.mjs` |
| I2 | 引擎面无项目字面量、无旧状态面路径 | `portability-lint`（棘轮 + hardPatterns） |
| I3 | `state/` 下任何文件不得被 git 跟踪 | `doctor` / `repo-layout.test.mjs` |
| I4 | `project/` 下每个文件都被 `manifest.project.*` 覆盖 | `doctor` / `repo-layout.test.mjs` |

## 3. 为什么这样分

1. **可变性分离**：源码可回滚，状态不回滚；`state/` 一条 gitignore 规则即可清空。
2. **归属可见**：`project/` 是唯一需要新项目重写的目录，不再依赖 manifest 才能判断。
3. **写面收敛**：所有路径经 `scripts/orchestrator/paths.mjs` 解析，布局本身由 manifest 声明；
   搬目录只改声明，不改 60 处字面量。
4. **升级可控**：`agent-init upgrade` 只覆盖 `engine.*`，项目面永不删除；1.0.0 起布局固定为 layout v3，无旧路径回退。

## 4. 刻意的例外

| 例外 | 位置 | 理由 |
|---|---|---|
| `worktrees/` 不在 `state/` 下 | `.agents/worktrees/` | git worktree 元数据存绝对路径，迁移须 `git worktree repair`，风险远大于收益 |
| 撞窗 marker | `.agents/orchestrator/.orch-collision.flag` | writer 是仓库外的机器级 host-guard，路径是跨组件契约（manifest `layout.externalContracts`） |

## 5. 迁移与演进

1.0.0 起布局是固定契约（layout v3）：`state/` 与 `project/` 各只有一个位置，没有旧布局迁移命令，也不读取旧路径。

- 新项目：复制 `.agents/` 后跑 `agent-init init` 按契约生成/补齐。
- 存量项目：按 layout v3 人工重整（或重新初始化）后再接入 1.0.0；引擎不做旧路径兼容。
- 引擎升级：`agent-init upgrade --from <引擎源>` 只覆盖 `engine.*`，`project/` 永不覆盖。

## 6. 未来（非本次范围）

`orchestrator.mjs` 仍有约 5.7k 行：CLI 路由与命令实现混在一个文件。独立立项的下沉标准是
「入口只留 `case` 路由，每个 `cmdXxx` 落 `<cmd>.mjs`，单文件 ≤800 行」，与目录布局解耦。
文档四目录（`docs/ reference/ conventions/ workflows/`）按读者场景保留，不合并。
