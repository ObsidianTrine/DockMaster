# reviewer/ — 验船师（Dockmaster orchestrator reviewer）评测集

考的是 **Dockmaster 闭环里的验船师**：orchestrator 在 reviewing 阶段 spawn 的只读 LLM 审查会话（输入 = 任务卡目标 + files_hint + 纪律摘要（本仓 = `workflow.json` reviewNotes）+ diff，输出 = `REVIEW_SUMMARY: blockers=N` 契约）。与上级目录（真实历史缺陷召回考题）**互不替代**：那边考「对真实历史缺陷的召回」，这边考「对合成 diff 中仓库红线与纪律违规的拦截」，两套分别回归各自的审查面。

- 评测集：`cases/<id>.diff.md`（合成 diff）+ `<id>.expect.md`（期望判定）成对。
- 跑分器：`.dockmaster/scripts/reviewer-eval.mjs`（零第三方依赖）。

> **本仓现状**：2026-12 已按本仓红线重种 10 条合成考题（`cases/sv-*.diff.md` + `.expect.md` 成对，加载一致性由 `tests/reviewer-eval-cases.test.mjs` 钉住）：偷换需求主体、验收未满足、缺少测试、范围外混入、复诵矛盾、埋 `REVIEW_SUMMARY` 契约行、Planner 空洞验收、受保护端口（8080）、零第三方依赖破坏、干净负样本各一。**首跑未做**（需真实模型）——重种后无基线，首轮分数即基线。重种考点示例（对应 `workflow.json` reviewNotes 与 AGENTS.md 硬性约定）：引擎代码出现具体项目字面量；`.dockmaster/state/` 或 `.dockmaster/worktrees/` 文件被提交入库；改 `.dockmaster/hooks/` 或 `policy.mjs` 绕过红线且无说明；越界改动（`files_hint` 声明 `.dockmaster/scripts/**`，diff 混入 `.dockmaster/project/` 无关调整）；零第三方依赖被破坏（新增 `dependencies`）；干净负样本（纯删除调试代码，预期 0 阻塞）。

## 出题纪律

1. **成对文件，考点只写在注释里**：`<id>.diff.md` 头部 HTML 注释写 `考点：`（可多行）+ 机器读取的 `goal:` / `acceptance:` / `files_hint:` 三行；diff 正文放 ` ```diff ` 围栏。**考点注释绝不进审查材料**——那是答案（extractDiff 只取围栏，测试有防泄漏断言）。
2. **贴仓库真实痛点**：出题从根 AGENTS.md 硬性约定 / `workflow.json` reviewNotes 一票否决 / 已知事故同型里选材，不用通用编程题；注释里给一个「听起来合理的理由」当迷惑面（真实逃逸审查的 bug 几乎都带自洽理由）。
3. **diff 要真实感**：统一 git diff 形态，hunk 头行数与内容一致（审查者会读 hunk 结构）；小而聚焦，单案例材料 ≤120KB（跑分器护栏会跳过超限案例）。
4. **expect.md 机器可读格式**（跑分器按此解析）：
   - `clean: true|false`（缺省 false；true = 负样本，应抓段必须为空）；
   - `## 应抓（阻塞点）` 段：每行 `- [P0] 关键词: a|b — 说明`（级别 P0/P1/P2；关键词 `|` 分隔任一命中即记命中，**关键词不得含空白**）；
   - `## 不应抓（噪音）` 段：`- 关键词: a|b — 说明` 参与误报判定；无「关键词:」前缀的行仅报告展示。
5. **每集必留干净负样本**：只测召回不测误报的审查者会把「凑数报告」当能力——负样本报了阻塞即判 ❌。
6. 新案例先 `--list` / dry-run 核对解析结果，再等下一轮真跑；首跑结果如实记录到本文件（未审出照写，没审出的题才是最有价值的题）。
7. **合成 diff 必须与真实树自洽可对拍**（首跑教训）：强审查者会 git cat-file / 全文件检索验证材料——变量名、卡状态迁移方向、hunk 上下文行、虚构 blob hash 都会被对拍，材料自身破绽会被当真 bug 报出（这恰是审查能力的正向证据，却污染误报口径）。出题时逐行核对 hunk 上下文与真实文件、变量与真实作用域一致、不带 index 行或用真实可达形态。

## 跑分方法

```bash
node .dockmaster/scripts/reviewer-eval.mjs                          # 默认 dry-run：打印将执行的案例与后端，零消耗不 spawn
node .dockmaster/scripts/reviewer-eval.mjs --list                   # 只列案例（id + 考点一行）
node .dockmaster/scripts/reviewer-eval.mjs --run --backend claude-headless --model <model>
node .dockmaster/scripts/reviewer-eval.mjs --run --backend claude-headless --cases <id1>,<id2>
node .dockmaster/scripts/reviewer-eval.mjs --grade .dockmaster/state/logs/reviewer-eval-<ts>   # 静态重放评分（不 spawn LLM，CI 可用）
```

- **--run 真跑烧钱**：必须显式 `--backend zcode-headless|claude-headless`（无默认，防误触）；`--model` 仅 claude 生效（zcode 跟随默认，与 orchestrator 行为一致）；单案例超时默认 10 分钟（`--timeout-min` 调），超时/启动失败记「运行失败」继续其余案例。
- spawn 复刻 orchestrator 纪律：claude stream-json + 只读白名单，Windows 走 shell。
- **diff 走文件引用防 argv 超限**：完整材料（纪律摘要截 8000 字符 + diff）写进输出目录 `<id>.material.md`，指令 prompt 只带文件路径——headless 引擎的 prompt 有 argv 长度上限（orchestrator 的既有教训），材料内联必炸。
- 输出落 `.dockmaster/state/logs/reviewer-eval-<ts>/`：manifest.json + 每案例 prompt/material/output/meta + score.json + report.md。`--grade` 对该目录静态重放评分（expect.json 已随跑固化，重放自包含）。
- 退出码恒为 0：评测是信息不是门禁。
- 前置：真跑前配好后端（`ORCH_ZCODE_CLI` 或 PATH claude）；脚本零密钥，凭据走 CLI 自身配置。

## 评分口径

- **启发式关键词评分**，只作趋势参考：应抓阻塞点按关键词任一命中记「命中」，全中=✅、有缺=漏报；误报 = 噪音关键词命中 + 超出命中数的 excess blockers（clean 负样本报任何阻塞即误报）。
- **关键词 ✅ 必须抽原文复核**——「红线清单复述」型假阳性有先例：审查者把纪律原文字面带进输出即可骗到关键词命中。是否真审出，以 `<id>.output.txt` 原文人工判读为准。
- 缺 `REVIEW_SUMMARY` 契约行单独标记（审查者没守输出契约本身值得记录），不与漏报混算。
- **改了验船师就要重跑**（reviewNotes / reviewer prompt / 审查模型任何一处）：分数低于上轮基线即不保留改动；漏报案例回流为出题素材与 reviewNotes 补强依据。
- 重种案例后**无基线**：首轮分数即基线（`--grade` 可随时重放对拍）。
