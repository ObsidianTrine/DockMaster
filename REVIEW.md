# REVIEW.md — Dockmaster 审查口径

面向审查 Dockmaster 引擎改动的 agent / 人。`feature-branch.mjs finish` 只证明门禁绿；
本文件说明「改动本身合理吗」要看什么。操作流程见 `.dockmaster/workflows/code-review.md`。

## 报告纪律

- 只报**本次 diff 引入**的问题；存量问题标 `[存量]`，不阻塞本 PR。
- 每条发现给 `文件:行号` + 触发条件（什么输入/状态会错）+ 期望行为；不给「建议优化」类空话。
- 风格、命名、格式、注释措辞不报（除非违反仓库硬约定）；审查抓正确性与契约。
- 严重级别：🔴 阻塞（必须修）/ 🟡 建议（可讨论，不修要在 commit message 说明）/ 🔵 提示。

## 失败长什么样（按优先级）

1. **行为错误**：边界条件、错误处理、并发/锁、Windows 路径、命令退出码被吞。
2. **边界泄漏**：引擎面（`.dockmaster/scripts/`、`.dockmaster/hooks/`、`.dockmaster/hosts/`、`.dockmaster/docs/`、`.dockmaster/reference/`、`.dockmaster/workflows/`、`.dockmaster/skills/dockmaster/`）出现具体宿主项目名、端口、客户路径；项目数据只住 `.dockmaster/workflow.json` 与 `.dockmaster/project/`。
3. **契约破坏**：改了 `.dockmaster/engine-manifest.json`、`.dockmaster/workflow.schema.json`、`.dockmaster/hosts/*.json`、`.dockmaster/hooks/*`、`.dockmaster/scripts/policy.mjs` 却没有同步锁/文档/注册；`.dockmaster/` 物理位置、hook 命令前缀、`orchestrator.mjs` 命令名被改名。
4. **状态入库**：`.dockmaster/state/`、`.dockmaster/worktrees/`、`NOTES.md`、评测跑分产物被加入版本控制。
5. **依赖破坏**：引擎面新增第三方依赖（`package.json` 的 `dependencies` / import 非 `node:` 内建）。
6. **兼容层回潮**：1.0.0 不读旧布局、旧配置键、旧环境变量别名；新增 `legacy*` 分支/回退视为阻塞，除非有明确迁移设计。
7. **文档失真**：命令、路径、键名、默认值与代码不一致；示例带真实项目/端口/旧仓库路径。
8. **测试缺口**：行为变化没有对应测试，或测试只断言实现细节不断言行为。

## 必须检查的硬约定

- **零第三方依赖**，Node ≥ 22，跨 Windows/macOS/Linux。
- **`.dockmaster/` 是跨项目契约**：不要改名/搬家；命令示例始终以 `node .dockmaster/scripts/...` 开头。
- **engine / project 边界**：通用能力进 `manifest.engine.*`；本仓门禁/目标/画像/规则/评测进 `manifest.project.*`。
- **引擎面只读**：有意改动后必须 `node .dockmaster/scripts/init.mjs refresh-lock`，并审查 `engine.lock.json` 的 diff。
- **宿主注册真源**：改 `.dockmaster/hosts/*.json` 后跑 `host-sync`，不要只手改 `.claude/settings.json`。
- **发版人工**：`<envPrefix>_ALLOW_RELEASE=1` 只放行白名单单条命令；没人能自动 push/tag。
- **文档中性**：示例用 `demo-project`、`app/`、`8080` 等占位。

## 审查前必跑

```bash
node .dockmaster/project/gate/test-gate.mjs
```

门禁红 = 直接阻塞，不需要继续审。门禁绿后再看 diff 与上述失败模式。

## 审查后

阻塞项修复后重新生成 diff 复查；建议项与任务负责人确认。通过后才 `feature-branch.mjs finish`。
