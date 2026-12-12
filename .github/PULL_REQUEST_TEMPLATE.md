## 变更说明

<!-- 做了什么、为什么；关联任务卡 / issue 请写 id。 -->

## 变更类型

- [ ] 引擎面（`.agents/scripts/`、`.agents/hooks/`、`.agents/hosts/`、`.agents/docs/`、`.agents/reference/`、`.agents/workflows/`）
- [ ] 项目面（`.agents/project/`、`.agents/workflow.json`）
- [ ] 测试（`.agents/tests/`）
- [ ] CI / 仓库治理

## 验证

- [ ] `node .agents/project/gate/test-gate.mjs` 全绿
- [ ] 引擎面改动已 `node .agents/scripts/agent-init.mjs refresh-lock` 并审阅 `engine.lock.json` diff
- [ ] 宿主注册改动已跑 `node .agents/scripts/host-sync.mjs`，且 `--check` 绿

## 红线自查

- [ ] 未引入第三方依赖（Node 标准库 only，Node ≥ 22）
- [ ] 未提交 `.agents/state/`、`.agents/worktrees/`、`NOTES.md` 或评测跑分产物
- [ ] 引擎代码/文档未出现具体宿主项目名、端口、客户路径（示例已中性化）
- [ ] 未新增旧布局/旧配置键/旧环境变量别名的兼容层
- [ ] 用户可见行为变化已同步文档，命令/路径/键名/默认值与代码一致
- [ ] 发布动作（push / tag / 合入 `main`）保持人工授权，本 PR 未包含

## 风险与回滚

<!-- 影响面、已知限制、需要人工验证的判据；没有可写“无”。 -->
