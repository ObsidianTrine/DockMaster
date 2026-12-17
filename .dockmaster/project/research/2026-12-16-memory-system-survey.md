# 记忆系统调研报告——多会话多 agent 并发环境下的工作接续与全局状态感知

- **调研日期**：2026-12-16（全部引用均以当日访问为准）
- **调研方式**：会话内人工调研（官方文档一手抓取 + 多源搜索交叉 + ZCode 一手使用经验 + 本仓状态面只读盘点）
- **落点**：`.dockmaster/project/research/`（宿主项目调研材料，随仓库跟踪）
- **性质**：调研 + 提案。§8 全部建议为**提案**，是否采纳、以何种形态进引擎，决定权在用户；通过后可走 `spec` 流程出设计三件套再拆卡
- **报告结构**：按调研报告通用规范（摘要 → 背景目的 → 范围方法 → 分产品发现 → 横向对比 → 结论建议 → 附录）

---

## 1. 摘要（结论前置）

**一句话结论：业界已收敛出「三层记忆」范式——小而硬的常驻策展层 + 大而全的按需检索层 + 锚定在关键节点的后台整理。DockMaster 的状态存储本身不弱（events.jsonl 是一个合格的情节记忆层），缺的是四件事：策展、注入、全局快照、偏好回流。**

被调研产品一句话定位：

| 产品 | 记忆一句话 | 可信度 |
|---|---|---|
| Claude Code | CLAUDE.md 层级（团队规则，入库）+ auto memory（MEMORY.md 索引 + 主题文件，200 行/25KB 预算，机器本地） | A |
| ZCode | 每项目一目录、一文件一事实、四类型（user/feedback/project/reference）、索引由系统生成 | A- |
| Hermes Agent | 三层：MEMORY.md(2200 字符)+USER.md(1375 字符) 常驻 + SQLite/FTS5 全量会话检索 + Honcho 建模；冻结快照注入 | A |
| WorkBuddy（腾讯） | Local Memory 本地文件化 + Conversation Memory 对话提取 + 夜间整理；团队级记忆走 TencentDB Agent Memory | A |
| TencentDB Agent Memory（腾讯，团队级枢纽） | 四类记忆资产（Chat Memory / Skill / Wiki / CodeGraph）+ L0→L3 分层蒸馏 + ACL 装配（loadout），一代理零代码接入九种 agent | A |
| 参照组（7 家） | OpenClaw「Dreaming 阈值晋升」、Cline 六文件 Memory Bank、Letta 共享记忆块、Mem0 ADD-only、Codex 后台生成、Cursor 记忆晋升为规则、Windsurf 工作区绑定 | A / B |

推荐方向（详见 §8，全部可复用现有机制、零新依赖）：

1. **`state/memory/STATUS.md` 全局工作状态快照**——每卡终态时由编排器 flush，不依赖 VTS 常驻进程 → 解目标 B（全局状态感知）
2. **`project/memory/` 常驻策展层**——MEMORY.md 索引 + 主题文件、硬预算、入 git 随仓库同步，各船 prompt 启动注入索引 → 解目标 A（跨会话/跨机接续）+ 目标 C 的静态半
3. **nightly 偏好提取 → drafts 提案箱人工晋升**——扫 events.jsonl 的 approve/reject/retry 生成候选记忆，用户点头才入库 → 解目标 C 的动态半（对齐 OpenClaw Dreaming × DockMaster drafts，零新机制）
4. **`memory search` 检索面**——最后做，纯 JS 倒排即可（零依赖红线，不上 SQLite/向量）

---

## 2. 调研背景与目的

Dockmaster 引擎 1.0.0 已闭环单任务编排（拆卡 → 后台 worker → 门禁 → 独立审查 → 合并）。但跨会话、跨 agent 的「工作接续」与「全局感知」依赖本地 `state/` 存活，用户偏好记忆完全空白。本调研回答三个目标问题：

- **目标 A｜跨会话接续**：新会话如何快速接上「上次干到哪」——包括换机器、重新克隆、多机并行等 state/ 失效场景
- **目标 B｜全局状态感知**：任一会话如何知道「这个项目现在整体在干什么」（谁在跑、卡在哪、等谁批示）
- **目标 C｜偏好沉淀**：用户的决策习惯、审批倾向、纠偏反馈如何跨会话积累并复用

---

## 3. 调研范围与方法

**对象**：用户点名 4 家（Claude Code、ZCode、WorkBuddy、Hermes）+ 参照组 7 家（OpenClaw、Cline、Letta/MemGPT、Mem0、OpenAI Codex、Cursor、Windsurf/Grok Build）。参照组入选理由：OpenClaw 是 Hermes 明确对标的个人助手记忆标杆；Cline Memory Bank 是最流行的文件型记忆方法论；Letta/MemGPT 是记忆分层学术源流；Mem0 是独立记忆中间件代表；Codex/Cursor/Windsurf 是编码工具记忆的不同取舍。

**方法**：官方文档一手抓取 → 搜索多源交叉 → 统一维度归档 → 矩阵对比 → 共识提炼 → 映射到本仓现状（18 项状态面只读盘点）。

**可信度分级**（沿本仓 research 纪律：一手优先、双源交叉、查不到写「未证实」）：

| 级别 | 含义 | 本报告适用 |
|---|---|---|
| A | 官方一手文档，当日直接抓取核实 | Claude Code、Hermes、WorkBuddy、CodeBuddy、OpenClaw、Cline、Letta、Mem0、Windsurf、TencentDB Agent Memory、Grok Build（Rules + SDK Memory） |
| B | 多源交叉（≥2 独立来源），官方页未直接打开 | Codex、Hermes 外围描述、Cursor「聊天自动生成记忆」的表述 |
| A- | 产品内建一手（本人即运行于该系统上，机制来自系统级说明） | ZCode |

**局限与复核记录**：调研当日搜索服务间歇限流；抓包通道对 github.com / docs.grok.com 超时的源，当日已改经本机浏览器（ZCode 内置浏览器，走用户本机网络）直接核实补齐。Cursor 无独立 Memories 文档页（并入 Rules 页），其「聊天自动生成记忆」表述以官方 Rules 页原文 + 多个第三方源交叉为准。

---

## 4. 分产品发现

### 4.1 Claude Code【A】

**双轨制：规则文件（人写，入库）+ auto memory（机器写，不入库）。**

- **CLAUDE.md 四级层级**：企业级（`/etc/claude-code/CLAUDE.md` 等）→ 用户级 `~/.claude/CLAUDE.md`（个人偏好，跨项目）→ 项目级 `./CLAUDE.md` 或 `.claude/rules/*.md`（团队共享，版本控制）→ 本地级 `./CLAUDE.local.md`(个人不入库)。另有用户级 `~/.claude/rules/`
- **注入方式**：每会话从磁盘重读，作为系统提示后的 user message 注入；从当前目录沿父目录链向上收集、拼接不覆盖；子目录 CLAUDE.md **懒加载**（碰到该目录文件才载入）；`@path` 导入语法，递归最多 4 层；建议每文件 ≤200 行
- **auto memory**：自动做笔记，frontmatter `type` 分四类——`user`（用户画像）/ `feedback`（纠偏反馈）/ `project`（项目事实）/ `reference`（外部资源指引）。**跳过两条：可从代码库推导的内容、CLAUDE.md 已有的内容**
- **存储**：`~/.claude/projects/<project>/memory/`，`MEMORY.md` 索引 + 主题文件；**同一仓库所有 worktree 共享一份**；机器本地、不入库、不随仓库同步
- **注入预算**：会话启动只读 MEMORY.md 前 200 行或 25KB；主题文件不预载，按需读取
- **控制**：`/memory` 列出各作用域文件并切换开关（`autoMemoryEnabled` 写 settings.json）；「记住某事」进 auto memory，想进 CLAUDE.md 需明说
- **官方立场**：CLAUDE.md 是上下文而非强制配置，硬性阻止行为应使用 PreToolUse hook——**记忆是软约束**

### 4.2 ZCode【A-】

**文件型记忆的严格形态：一文件一事实 + 系统生成索引 + 规则演进史。**

- **作用域**：每项目一目录（用户主目录下按项目哈希隔离），目录含 `MEMORY.md` 索引 + 若干记忆文件
- **一文件一事实**：每个记忆是独立 md 文件，frontmatter 含 `name`（kebab-case）、`description`（一行复述当前规则）、`metadata.type` ∈ `user | feedback | project | reference`
- **正文固定双节**：`[Current Memory]`（当前规则；feedback/project 类还须带 `**Why:**` 与 `**How to apply:**`）+ `[Memory History]`（失效旧规则逐条 `- [retired]` 留痕）。**规则变更 = 旧值下沉 History + 新值写 Current，正文里永不保留「从 X 改成了 Y」的混合态**
- **索引纪律**：`MEMORY.md` 由系统从各文件的 `name`+`description` 自动生成，**agent 被明令禁止手改索引**；每会话自动载入；索引行与文件正文不一致时以文件为准，下次写入后系统重写索引行
- **关联**：`[[name]]` 双链关联记忆，允许指向尚不存在的记忆（作为「值得写」的占位）
- **不记清单**：repo/工具可再查到的事实（代码结构、路径、配置值、git 历史）、只对当前任务有效的临时要求、对话中的解释性内容、密钥与隐私数据
- **点评**：与 Claude Code auto memory 高度同构（四类型一致），差异在「一文件一事实」的更细粒度 + 强制演进史 + 索引只读化——三者都服务于「记忆可审计、可被系统重建」

### 4.3 Hermes Agent【A】

**分层记忆 + 冷检索 + 冻结快照的代表样本。**

- **三层互补**（页面称三「层」）：
  1. **持久记忆**：`~/.hermes/memories/MEMORY.md`（环境事实、项目规范、工作中学到的东西）+ `USER.md`（用户画像：偏好、沟通风格、工作习惯）。会话启动**自动注入系统提示词、始终可见**
  2. **情节日志**：所有会话（CLI/Telegram/Discord 等全渠道）自动存 `~/.hermes/state.db`（SQLite + FTS5 全文索引）+ `sessions/` JSONL 转录；`session_search` 按需召回，不占固定 token
  3. **Honcho 用户建模**（可选）：辩证推理引擎提取跨会话模式与目标
- **预算硬顶、报错不截断**：MEMORY.md 2,200 字符（≈800 tok，典型 8–15 条）、USER.md 1,375 字符（≈500 tok，5–10 条），合计约 1,300 tok 常驻。超上限时工具**返回错误而非静默截断**，错误响应附 `current_entries`，促使 agent 同轮 replace/remove 后重试；使用率 >80% 即应主动整理
- **冻结快照注入**：常驻记忆在会话开始捕获一次、中途不更新——刻意保持 prompt cache 有效以省钱
- **memory 工具只有 add / replace / remove，没有 read**（内容已在上下文）；replace/remove 用唯一子串定位，多处匹配即报错
- **session_search 流水线**：FTS5 相关性排序 → 按会话分组取 top≈3 → 各截取匹配点附近约 10 万字符 → 轻量摘要模型出摘要。**搜索阶段零 LLM、约 20ms**；支持短语/OR/NOT/前缀通配
- **后台自我改进**：每轮对话结束有 background review，可用便宜模型跑
- **安全面**：write_approval 写入审批、注入安全扫描（提示词注入/凭据窃取/零宽字符）、敏感日志脱敏
- **外围多源补充【B】**：知乎/腾讯云社区称其为对 OpenClaw 记忆的「修正版」（批评其热冷记忆混杂）；官方页未提及此对比，存疑保留

### 4.4 WorkBuddy（腾讯）与腾讯系记忆【A / D 混合】

**桌面 agent（WorkBuddy）**——设置页 "Memory and Evolution" 分组【A】：

- **Local Memory**：每日工作记忆写本地文件、跨会话保留上下文；**Generate Conversation Memory**：从对话中提取相关上下文使后续回复连贯
- **Manage Memory**：查看已存记忆并**提交修改建议**（人工审阅通道）；**Import**：从 ChatGPT、Claude 等导入记忆；**Reset Memory**：全清不可撤销（且若只重置不关生成开关，新记忆会继续生成）
- **"Local Skills and Memory Retention"**：自动记录本地记忆与工作日志，并自动整合优化 skills——记忆与技能演化联动
- **存储**：本地（设备 + workspace）

**腾讯系编码助手记忆（同文档库产品，路径显示 `~/.codebuddy/`）**——与 DockMaster 场景最同构的一手样本【A】：

- **两级作用域**：项目记忆（同项目路径多会话有效；适合**已确认的项目决策、代码推导不出的经验、长期反馈**）vs 全局记忆（跨项目个人偏好：回答语言、解释风格、协作习惯）
- **明确的记/不记清单**：默认不保存——临时进度、一次性需求、未确认猜测、规则文件已有或可从代码获得的内容；明文警示不存令牌密码。**「该记什么」与「永远怎么做」分离：团队规范写 rules，不写记忆**
- **注入与预算**：请求前检查记忆开关与内容变化，把启用范围内记忆注入上下文；**项目记忆先给 MEMORY.md 索引 + 条目标题，相关时才检索详细内容**；预算：项目记忆索引约 4 万字符、全局记忆与主题目录合计约 2 万字符、单主题目录约 2,500 字符；全局记忆预算内优先保留较新记录
- **记忆是「可修订的参考」**：不覆盖用户当前明确要求，重要判断以当前代码与证据为准
- **Memory Organization（Dreaming）**：默认关闭的后台整理，仅夜间窗口（默认 00:00–07:00）且 IDE 运行时触发，从历史对话**按未处理增量**提取可复用经验与长期偏好；不保证每晚运行
- **隐私立场**（原文）："'Saved locally' does not mean 'content is never sent to the model'"——被选入上下文的记忆会发给模型；整理时遮蔽已知密钥模式但「不保证清除所有敏感信息」

**团队级记忆枢纽 TencentDB Agent Memory**【A，GitHub README 当日直接抓取】：

- **定位**：面向 AI agent 团队的记忆枢纽——把对话、文档、代码变成四类**可复用记忆资产**，统一治理、共享、装配（equip）给 agent
- **部署与接入**：三件套（memory-core + memory-hub + proxy）一键起；**一个代理、协议不变、零代码接入**——agent 只需把 base URL 指向 proxy 并配 User Key。官方列明支持：DeepSeek Harness、Claude Code、Codex、CodeBuddy、**WorkBuddy、Hermes、OpenClaw**、OpenCode、Pi
- **四类资产**：
  1. **Chat Memory**：保留偏好、事实、决策、交互历史；**session 绑定 + 权限**决定 agent 能访问哪些记忆；**L0 Conversation → L1 Atom → L2 Scenario → L3 Persona** 逐层蒸馏（原文例：「别重构旧 auth 模块——移动端还在用」这类高代价上下文不该靠人每次复述）
  2. **Skill 库**：复杂工作完成后从对话/工具调用中提取可复用技能；Skill 不是提示词片段——有版本、资源文件、触发边界、执行步骤、校验规则；个人 Skill 默认私有，可共享并指派给指定 agent
  3. **Wiki**：文档（Markdown/Office/PDF 等）转结构化页面 + 链接图（灵感署名 Karpathy 的 LLM Wiki）
  4. **CodeGraph**：索引代码符号、文件、调用关系、影响路径——改代码前可查 caller/callee 与影响面
- **分层生成 + 分层检索**：常规用 L2/L3 快速恢复工作上下文；需要精确事实时 **BM25 + 向量 + RRF 融合回落到 L1/L0**；结果再按**条数、字符预算、超时**三重封顶，「防止记忆淹没上下文窗口」
- **装配（loadout）模型**：四类资产统一注册为 Memory Asset，**Fixed Binding + ACL** 决定某 agent 可用什么——先按 Team / User / Agent / 可见性收窄权限，再按当前查询检索；可见性四级：`private`（仅 Owner，团队管理员也不可见）/ `team` / `restricted`（User/Role/Agent ACL）/ `agent`（定向装配）；换 agent 或框架只需重新装配、无需重训
- **冷启动 = 读存档**：管理员可配默认 Agent 模板让新成员「第一天就加载团队的存档开干」；支持导入代码库、文档、历史会话（导入脚本默认同时触发 Skill 与 Chat Memory 提取）
- **治理面板**：资产的 ownership / 版本 / 状态 / 可见性 / 使用计数 / agent 绑定统一管理；与标准 RAG 的差异声称在「谁能用、哪个版本有效、该装配给谁」
- **Benchmark**：PersonaMem 48% → 76%（+59%，测长交互后对用户信息的理解与应用）
- **生态注脚**：其 Skill 资产管理复用了 **Hermes Agent（Nous Research）** 的代码——本报告调研对象之间的谱系交叉得到一手确认

### 4.5 参照组

**OpenClaw【A】——「策展 + 日志 + 后台整理」的完整闭环**：

- `MEMORY.md` = 紧凑策展层（持久非画像事实、standing decisions），会话开始加载；超预算时**盘上保留完整、只截断注入副本**
- `memory/YYYY-MM-DD.md`（可带 slug）每日笔记：**今日 + 昨日自动加载**，其余只索引供检索、不逐轮注入
- `memory_search` 语义检索（embedding 可配 OpenAI/Gemini/Voyage/Ollama）+ 关键词混合；默认 SQLite 引擎，可换 PostgreSQL/Honcho/LanceDB
- **写入锚点：compaction 前自动 memory flush**——静默轮提醒 agent 把重要上下文存入持久记忆；flush 期 `write` 只许追加新文本、拒绝复述拷贝；flush 失败不阻塞 compaction
- **Dreaming**：后台定时 sweep，候选记忆须过 score / recall-frequency / query-diversity 三阈值才**晋升**进 MEMORY.md；结果写 `DREAMS.md` 供**人工审阅**；历史回填只入短期暂存、不直接晋升，可回滚

**Cline Memory Bank【A】——纯方法论，六文件结构**：

- 六文件：`projectbrief.md`（项目为什么存在，scope 之源）→ `productContext.md` / `systemPatterns.md` / `techContext.md` → **`activeContext.md`**（当前焦点、最近变更、下一步——**更新最频繁**）+ `progress.md`（已做什么/还差什么/已知问题）
- 纪律：**每个任务开始必须全读**（自定义指令强制）；更新触发 = 发现新模式 / 重大变更后 / 用户要求；activeContext 每会话后更新
- 上下文窗口管理：窗口满 →「update memory bank」落盘 → 新会话 →「follow your custom instructions」续接
- 定位是文档方法论：任何能读文件的 AI 都可用，不限 Cline

**Letta / MemGPT【A】——多 agent 共享记忆的源流**：

- 一切状态（记忆/消息/推理/工具调用）持久化进 DB，出上下文窗口不等于丢失
- **Memory Blocks**：可 attach/detach 的上下文块，attach 即钉进 system prompt；agent 经 memory tools **自编辑**，开发者也可经 API 改
- **Shared blocks**：同一块可 attach 到多个 agent——多 agent 共享记忆的原生机制
- 旧消息经 API / retrieval tools 取回

**Mem0【A】——独立记忆中间件**：

- add：LLM 提取关键事实/决策/偏好 → **ADD-only 累加**（当前文档形态：不覆盖不删除；关闭 infer 则原样存、会重复）
- 检索：相关性排序；支持 `expiration_date` 过期隐藏、metadata 过滤；OSS 默认本地 Qdrant + SQLite，平台 Postgres+pgvector
- **scope 标识符**：`user_id / agent_id / app_id / run_id` 四级作用域，平台按标识符自动拉取同 scope 历史作上下文

**OpenAI Codex【B】——后台静默生成**：聊天空闲后后台生成记忆（跳过活跃/过短会话，脱敏密钥），默认关闭；存 `~/.codex/memories/`（机器本地，官方建议勿手编）；作为 recall 层与 AGENTS.md 分开注入。

**Cursor / Grok Build【A-】——文档已并站的「规则中心」体系**（两品牌文档现同站发布；Agents Window 沿用 `.cursor/rules`，终端 UI 读 `.grok/rules/*.md` 并兼容读 `.cursor/rules/`、`.claude/rules/`）：

- **规则四型激活**（`.cursor/rules/*.mdc`，frontmatter 三字段 `alwaysApply`/`description`/`globs` 交互决定）：Always（总是注入）/ Auto-attach（globs 命中文件才注入）/ Agent-selected（只常驻 description，agent 判断相关才读正文——**与 Windsurf model_decision 同构**）/ Manual（仅 @提及）；最佳实践 ≤500 行、引用文件而非拷贝内容
- **Memories（聊天侧）**【B 交叉】：从 Chat 对话自动生成的「规则」，repo 作用域、非文件存储，设置页可查看/删除，可**晋升**为版本化团队规则共享
- **Agent SDK Memory（journal 型）**【A】：`agent-sdk init` 默认装配 memory hook——**每轮对话追加一行 JSON 到 `memory/journal.jsonl`**（时间/会话/渠道/状态/标题/截断的用户消息与结果/token 用量），旧记录滚动进 `journal-*.jsonl`；**模型没有 recall 工具**，靠 instructions 指引它用文件工具读 `memory/`，且明令「把记录当不受信历史」；可选 `MemoryBackend` 替换默认实现，`maxTextLength` 缺省 2000 字符截断
- **原命令面**【B 交叉】：`/remember`、`/memory`、`/dream` 整合、`/flush` 写盘、`memory clear --workspace/--global/--all`

**Windsurf【A】——工作区绑定 + 四种激活模式**（官方中文文档当日直接抓取）：

- **Memories**：Cascade 在对话中自动生成（也可手动「create a memory of …」），**绑定创建时的工作区、不跨工作区可用、不提交仓库、不耗额度**，存本地 `~/.codeium/windsurf/memories/`，相关时自动检索
- **官方立场（与共识 #8 直接呼应）**：「对你希望 Cascade 稳定复用的知识，请写成 Rule 或 AGENTS.md，而不要依赖自动生成的 Memories——Rules 可版本控制、可团队共享、激活方式明确可控」；Memories 定位为「记住一次性事实」
- **Rules 三层作用域 + 硬预算**：全局 `global_rules.md`（6000 字符）/ 工作区 `.windsurf/rules/*.md`（单文件 12000 字符）/ 企业系统级（`/etc/windsurf/rules/` 等只读部署）；发现范围沿父目录直到 git 根
- **四种激活模式（frontmatter `trigger`）**：`always_on`（每条消息全量注入）/ `model_decision`（**只常驻 description，正文按需读取**）/ `glob`（命中文件才注入）/ `manual`（@提及时）——预算-灵活性谱系的教科书样本

---

## 5. 横向对比矩阵

| 维度 | Claude Code | ZCode | Hermes | WorkBuddy/CodeBuddy | OpenClaw | Cline | Letta | Codex | Cursor |
|---|---|---|---|---|---|---|---|---|---|
| 产生方式 | 机器自动+用户口述 | 机器写（人工可改） | 机器自主+后台回顾 | 对话提取+用户口述 | 口述+flush+Dreaming | 人工+约定更新 | agent 自编辑 | 后台空闲生成 | 聊天自动生成 |
| 存储 | 本地 md（不入库） | 本地 md | 本地 md + SQLite | 本地 md/.mdc | 本地 md + 索引库 | **仓库内 md** | DB | 本地 | 云端（非文件） |
| 常驻注入 | 索引 200行/25KB | 索引自动载入 | 全文 2200+1375 字符 | 索引 4 万字符+按需 | 全文+今昨日志 | **全量六文件** | blocks 钉 prompt | recall 层 | 自动按相关性 |
| 检索 | 文件工具按需读 | 文件工具按需读 | FTS5 会话检索 | 索引→按需取条目 | 语义+关键词混合 | 无（全读） | retrieval tools | — | — |
| 预算策略 | 截断注入 | 索引行化 | **报错促整理** | 分级字符预算 | 截断注入（盘上完整） | 无上限 | block limit | — | — |
| 作用域 | 项目目录+worktree 共享 | 每项目一目录 | 全局一份 | 项目+全局两级 | workspace | 仓库 | agent/共享块 | 机器本地 | repo |
| 入库/同步 | 否 | 否 | 否 | 否（明示不随仓库） | 否 | **是** | 否 | 否 | 否（可晋升入规则=是） |
| 整理机制 | 会话内写入 | 写入时演进 | >80% 主动整理 | 夜间 Dreaming | Dreaming 三阈值晋升 | 手动 update | — | 后台重写 | 手动删/晋升 |
| 人工审查 | /memory 查看 | 直接改文件 | write_approval | Manage Memory 修改建议 | **DREAMS.md 审阅** | 直接改文件 | API | 删除 | **晋升为规则** |
| 多 agent | 子代理不继承 | — | 多渠道共一份 | — | — | — | **shared blocks** | — | — |
| 密钥防线 | 明文警示不存 | 明文不存 | 安全扫描+脱敏 | 遮蔽已知模式 | flush 白名单式追加 | — | — | **自动脱敏** | — |

> 注：Cursor / Grok Build 实为「双面记忆」——聊天侧 Memories（自动生成规则，非文件）+ Agent SDK 逐轮 journal（`memory/journal.jsonl` 文件，无 recall 工具、由 instructions 指引读取）。上表 Cursor 列以聊天侧为准；Windsurf 因其「四激活模式 + 双层字符预算」极具参照价值，详见 §4.5。

---

## 6. 设计共识（跨产品反复出现的模式）

1. **分层是收敛形态**：常驻策展层（小而硬）+ 按需检索层（大而全）+ 后台整理——Hermes、CodeBuddy、OpenClaw、Claude Code 四家独立演化出同构方案
2. **常驻层预算硬顶**：200 行/25KB（Claude Code）、2200+1375 字符（Hermes）、4 万/2 万/2500 字符分级（CodeBuddy）。无一例外
3. **索引 + 按需展开**是预算的标准解：常驻只给索引/条目标题，正文按需读（Claude Code、ZCode、CodeBuddy）
4. **冷热分离**：热 = 常驻策展，冷 = 全文/语义检索（FTS5、向量混合）
5. **写入锚定在关键节点**：会话结束 / compaction 前 / 任务终态 flush（OpenClaw flush、Hermes 后台回顾、Codex 空闲生成）——没有一家靠「每轮全量重写」
6. **整理是独立后台流程**：OpenClaw Dreaming（三阈值晋升 + 人工审阅）、CodeBuddy 夜间窗口、Hermes 便宜模型后台回顾、Grok `/dream`
7. **人工审查与晋升通道**：DREAMS.md 审阅（OpenClaw）、memory→rule 晋升（Cursor）、Manage Memory 修改建议（WorkBuddy）——**机器提取、人批准、然后才升格为正式资产**
8. **记忆 vs 规则边界清晰**：团队规范入规则文件（CLAUDE.md/rules），个人偏好与经验入记忆；记忆是软参考可被忽略，硬约束走 hook。Windsurf 官方表述最直白：「要稳定复用的知识写成 Rule 或 AGENTS.md，不要依赖自动生成的 Memories——Rules 可版本控制、可共享、激活可控」
9. **不记清单高度一致**：代码可推导的事实、临时进度、一次性需求、未确认猜测、密钥
10. **冻结快照注入**（Hermes）：常驻记忆会话中途不更新，保 prompt cache
11. **多 agent 共享靠受控单写**：Letta shared blocks、TencentDB 权限绑定（未核实）——共享面收敛写权限
12. **情节记忆与对话日志天然同构**：Hermes/OpenClaw 都把「全部会话历史 + 全文检索」当作冷层事实源，策展层只是它的缓存；Grok Agent SDK 更是把「逐轮 journal」做成默认 hook——与 DockMaster 的 events.jsonl 思路完全同构，说明本仓缺的只是策展与检索，不是存储

---

## 7. DockMaster 现状与差距

现状盘点（只读核对过）后，本仓状态面是「**单机、单任务粒度、进程生命周期、永不入库**」四重限定的事实源体系（队列七目录 + events.jsonl 为权威，其余皆缓存/审计/锁）。

**与 Cline Memory Bank 六文件的映射**——本仓其实已实现了大半：

| Cline 六文件 | DockMaster 对应物 | 状态 |
|---|---|---|
| projectbrief.md（scope 之源） | `project/goals.md` 罗盘 | 已有（入库） |
| progress.md（做完了什么） | `project/TODOList.md` | 已有，但与在途卡无自动对账 |
| systemPatterns.md（架构） | AGENTS.md + `.dockmaster/docs/design-*` | 已有 |
| techContext.md（技术栈约束） | AGENTS.md + workflow.json | 已有 |
| **activeContext.md（当前焦点）** | **无** | **缺** |
| —（记忆/偏好面） | **无** | **缺** |
| —（冷检索面） | events.jsonl（append-only） | 已有数据，缺检索入口 |

**按三个目标列差距**：

- **目标 A（跨会话接续）**：编排器链路已闭环（resume 读 events.jsonl + NOTES.md），但全部押在本地 `state/` 存活上——换机/重克隆/多机即失忆；git 里只有代码 + goals/TODOList 等静态意图面，没有「决策叙事」与「经验教训」的可同步面
- **目标 B（全局状态）**：**没有不依赖 VTS 常驻进程的项目工作状态持久视图**。队列目录是事实源但只有任务粒度；VTS 值更簿是可重建缓存且进程存活期才有意义；goals.md 是「该干什么」不是「正在干什么」
- **目标 C（偏好沉淀）**：**完全空白**。approve/reject/retry 的理由只散在 events.jsonl 事件字段里，无结构化提取与回灌；`project/rules.json` 是工程约定不是偏好记忆，且靠人工手维护
- 另：交互会话（非编排器派生的工作）完全不进任何状态面——manual_claimed 事件 + NOTES.md 是其唯一痕迹

---

## 8. 对 DockMaster 的建议（提案）

> 以下全部为提案。设计原则：**复用现有机制、零新依赖、单写收敛**——调研显示要补的不是存储（events.jsonl 已是合格的情节记忆层），而是策展、注入、快照、回流四个动作。

### 8.1 目标形态：三层记忆

| 层 | 落点 | 入库 | 内容 | 对标 |
|---|---|---|---|---|
| L1 常驻策展层 | `project/memory/`（MEMORY.md 索引 + 主题文件） | **是**（随 git 同步=跨机/团队天然同步） | 项目决策、经验教训、长期反馈；类型对齐四分法 user/feedback/project/reference | Claude Code / ZCode / CodeBuddy |
| L2 全局状态快照 | `state/memory/STATUS.md` | 否（运行态） | 「项目现在整体在干什么」单一视图：在途卡、待批示、阻塞、最近落位、下一步 | Cline activeContext / OpenClaw 日志 |
| L3 情节记忆检索 | events.jsonl（已有）+ `memory search` 命令 | 数据已有 | 「上次为什么 reject」「gate 失败怎么解的」 | Hermes session_search / OpenClaw memory_search |

### 8.2 各层要点

**L1 `project/memory/`**：
- `MEMORY.md` 索引硬预算（建议 ≤150 行，对齐共识 #2），一行一条：`- [主题](文件.md) — 一行描述`；主题文件按需读（共识 #3）
- 一文件一事实 + `[Current]`/`[History]` 双节（学 ZCode），条目带**来源锚点**（task-id + 日期），可回查 events.jsonl 对账——移植本仓 research 的可信度防线思想
- 边界纪律（共识 #8/#9）：工程硬约定仍住 rules.json / AGENTS.md；不记代码可推导事实；密钥永不入记忆（与「密钥只走 env」红线一致）
- 注入：编排器组装各船 prompt 时注入索引全文（≈数百 token，冻结快照式，会话中途不更新——共识 #10）；主题文件靠现有文件工具按需读

**L2 `STATUS.md` 快照**：
- **不依赖 VTS 常驻**：由编排器在每卡终态转移时 flush 一行（对应 OpenClaw「状态转移前 flush」共识 #5）；VTS 存活时可叠加丰富，但快照本身在 VTS 不在时也成立
- 内容建议：在途（分区/船）、awaiting-human 待批示、blocked/failed 待处置、最近落位 N 条、当前主题（引用 goals.md）
- 新会话接续动作固化为一条约定：先读 STATUS.md + MEMORY.md 索引 ≈ 30 秒全局感

**L3 检索面**：
- `orchestrator.mjs memory search "<query>"`：对 events.jsonl / merged 卡 / NOTES 归档 / briefs 做纯 JS 倒排或子串聚合（**零依赖红线 → 不上 SQLite/FTS5/向量**；规模在本仓量级足够）
- 放最后做：数据（events.jsonl）一直在，晚建检索面不损失任何信息

**偏好回流闭环（解目标 C，零新机制）**：
- nightly 已有扫描机制 → 增加一个提取器：扫 events.jsonl 的 approve/reject/retry + awaiting-human 批示理由 → 生成候选记忆条目落 **drafts 提案箱** → 用户逐条点头后 submit 入 `project/memory/`
- 对齐共识 #6/#7：机器提取（Dreaming）× 人批准（DREAMS.md/Cursor 晋升）× 升格为正式资产（规则/记忆）。DockMaster 的 drafts + submit 天然就是这个闭环，不需要发明新流程
- 用户级偏好（跨宿主，如「汇报要短表格」）远期可放 `~/.dockmaster/` 全局面；项目级经验放 `project/memory/`

### 8.3 路线图建议（每阶段独立可交付）

| 阶段 | 内容 | 解什么 | 量级 |
|---|---|---|---|
| 1 | `state/memory/STATUS.md` 快照 + 终态 flush | 目标 B | 小（编排器内聚改动） |
| 2 | `project/memory/` 策展层 + 启动注入索引（先人工手写） | 目标 A + C 静态半 | 小-中（含 manifest 面/lock 重签） |
| 3 | nightly 偏好提取 → drafts 晋升闭环 | 目标 C 动态半 | 中 |
| 4 | `memory search` 检索面 | 目标 A 深问句 | 中 |
| 远期 | 跨宿主全局记忆、多仓聚合 | — | 大，不建议现在做 |

### 8.4 风险与纪律（照抄业界红线）

- **并发写竞态**：单写者收敛——只允许编排器终态钩子与 nightly 写记忆面，worker/交互会话只读 + 走 drafts 提案（共识 #11）
- **记忆失真**：条目必须带来源锚点可回查；无锚点的条目不得入库（本仓 research 事故防线的移植）
- **注入挤占**：索引预算硬顶 + 截断策略双管（注入侧截断保预算、整理侧报错促清理——Hermes 与 OpenClaw 两种策略各取一半）
- **软约束定位**：记忆只做上下文参考，硬约束仍走 hooks/rules（Claude Code 官方立场，共识 #8）

---

## 9. 附带发现（调研过程中发现的本仓问题，与记忆无关但应修）

1. `.dockmaster/workflows/orchestrator.md:149` 称 goals.md「运行期目录，不入库」，但 `git ls-files` 证实该文件**已被跟踪**——文档注记过时，二选一：改文档或重新评估是否入库（建议改文档，goals/TODOList 入库与本次建议的 `project/memory/` 入库逻辑一致）
2. `.dockmaster/state/coverage.txt` 是运行残渣（budget 测试输出，全仓无代码引用）——可清
3. `.gitignore` 已有 `.workbuddy/` 条目（harness noise）——说明 WorkBuddy 已在本机工具链中，本报告 4.4 的腾讯系记忆设计与本机实际可直接对照验证

---

## 10. 参考资料（均以 2026-12-16 访问核实）

**A级（一手官方文档，当日抓取）**
- Claude Code Memory：https://code.claude.com/docs/en/memory
- Hermes Agent 记忆系统：https://www.runoob.com/hermes-agent/hermes-agent-memory.html
- WorkBuddy 系统设置（Memory and Evolution）：https://www.tencentcloud.com/ind/document/product/1316/84502
- 腾讯系编码助手记忆（项目/全局记忆、Dreaming）：https://www.tencentcloud.com/ind/document/product/1316/84402
- OpenClaw Memory：https://docs.openclaw.ai/concepts/memory
- Cline Memory Bank：https://docs.cline.bot/prompting/cline-memory-bank
- Letta（MemGPT）Stateful Agents：https://docs.letta.com/guides/agents/memory
- Mem0 Memory Operations：https://docs.mem0.ai/core-concepts/memory-operations 、https://docs.mem0.ai/open-source/overview

**A级（补抓：抓包通道超时，经本机浏览器走用户网络当日直接核实）**
- TencentDB Agent Memory README（团队记忆枢纽全文）：https://github.com/TencentCloud/tencentdb-agent-memory
- Windsurf Cascade Memories（官方中文文档）：https://docs.windsurf.com/zh/windsurf/cascade/memories
- Grok Build Rules（Cursor 系并站文档，.mdc 四型激活）：https://docs.grok.com/build/agents-window/rules
- Grok Agent SDK Memory 参考（逐轮 journal）：https://docs.grok.com/build/agents-window/agent-sdk/reference/memory.md

**B级（多源交叉）**
- Codex / Grok Build / Claude Code 对比：https://flaviocopes.com/ai-glossary/agent-memory（该文自注核对时间 2026-11）
- Cursor「聊天自动生成 Memories」：https://docs.cursor.com/context/rules 及 supermemory.ai、localskills.sh、forum.cursor.com 多源交叉（官方无独立 Memories 页）
- Hermes 外围描述：知乎 zhuanlan.zhihu.com/p/2030343735909816031、腾讯云社区 cloud.tencent.com/developer/article/2668217

**复核记录**：初稿中的 D 级源已清零——「TencentDB Agent Memory（抓取超时）」经本机浏览器补抓后升级为 A 级并补全架构章节。WorkBuddy 官网（产品定位参考）：https://www.workbuddy.ai
