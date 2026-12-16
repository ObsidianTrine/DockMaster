# 安全策略

## 支持范围

Dockmaster 以 `.dockmaster/` 目录嵌入宿主仓库分发。安全修复只保证落在最新 `main` 发布线上；
宿主应及时用 `node .dockmaster/scripts/init.mjs upgrade --from <母仓路径>` 跟进。

## 报告漏洞

**不要开公开 issue。** 请通过 GitHub 仓库的 **Security → Report a vulnerability**
（私密漏洞报告）提交，并尽量包含：

- 受影响版本（`.dockmaster/engine-manifest.json` 的 `version`）与宿主平台；
- 复现步骤、影响面（命令执行 / 信息泄露 / 状态破坏 / 权限绕过）；
- 已知的缓解方式。

维护者会先确认收到，再给出修复与披露时间线。未经协调，请勿公开细节或利用代码。

## 在范围内

- `.dockmaster/hooks/`、`.dockmaster/scripts/policy.mjs` 的权限与红线绕过；
- 编排器 worker / reviewer 会话的权限越界、提示注入导致的越权执行；
- 密钥、token、webhook URL 进入日志、事件或版本库；
- 发布 / push / 合并人工闸门的绕过。

## 不在范围内

- 需要本机既有管理员权限或物理访问的攻击；
- 宿主自己写入 `workflow.json` / `project/` 的恶意配置（配置即代码，按宿主信任边界处理）；
- 第三方模型服务、CLI 或网关自身的漏洞（请报告给对应厂商）。
