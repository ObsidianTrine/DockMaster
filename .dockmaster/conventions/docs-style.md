# 文档编写规范索引（docs-style）

> 2026-12-17 立项（V2：采业界标准为基底 + 内容义务 + 轻量验证侧）。本页是**导览索引**，
> 不承载规范本体——规范本体在各模板文件的「义务」注释里，校验口径在代码里。

## 1. 模板导览（templates/docs/）

| 模板 | 什么时候用 | 采标基底 | 校验权威 |
|---|---|---|---|
| `README.md.tmpl` | 项目根 / 分发面 README | Standard Readme 裁剪 | docs-sync 清单 |
| `CHANGELOG.md.tmpl` | 项目根 CHANGELOG | Keep a Changelog 全盘 | release-propose.mjs（按「未发布」段解析，段名是跨组件契约） |
| `design-outline.tmpl` | 方案级提案（概要设计） | Google design docs × Rust RFC 裁剪 | 进 spec 后以 spec-review.md 为权威 |
| `design-detail.tmpl` | 实现级详细设计（spec design.md） | spec 三件套结构显形 | conventions/spec-review.md |
| `research-report.tmpl` | 调研报告（research brief） | 本仓五段契约显形 | research.mjs 的 validateBriefBody |

用法两句话：**人派卡生成** → 卡面写「式样按 `templates/docs/<name>`」，worker 按引用自读；
**引擎自动生成** → research / spec 的 prompt 在模板文件存在时自动附加式样参考（缺失时与
历史逐字节一致，零回归），release-propose **不接注入**——它是确定性代码，Keep a Changelog
格式已由代码强制，模板注入没有意义（这也是权威源分离原则的一个体现）。

**对外写作纪律（必读）**：README / CHANGELOG 是**对外文档**，受众是用户不是开发者——
内容纪律（用户视角五原则、条目从提交翻译、反例对照、README 首屏三问、文档体系归位、
报错文案、自检清单）见 **conventions/docs-writing.md**；改对外文档前命中其触发条件即必读，
lint 的 `internal-jargon` / `commit-ref` 两条 W 规则即出自它的条目纪律。

## 2. 三条内容义务（所有模板通则）

1. **每节带内容义务**：模板不只给章节名，还给「这一节必须有什么」（图/流程/反例/数值）——
   「概要设计需要核心流程」这类要求落在这里（design-outline.tmpl 的「核心流程」节要求
   至少一条主链路走通到函数名）。
2. **可裁剪声明**：条件性节在条件不成立时省略但须说明理由；必备节缺省即 lint 报错——
   显式未知优于隐性遗漏。
3. **中性示例**：一切示例用 demo-project / app/ / 8080 占位（AGENTS.md 约定 7，引擎面红线）。

## 3. 验证侧：docs-lint.mjs（零依赖，review 口径起步）

```bash
node .dockmaster/scripts/docs-lint.mjs <file.md>            # 按文件名自动识别 kind
node .dockmaster/scripts/docs-lint.mjs CHANGELOG.md          # CHANGELOG：未发布段/条目式样
node .dockmaster/scripts/docs-lint.mjs xxx-design-outline.md # 概要设计：必备节/核心流程义务
node .dockmaster/scripts/docs-lint.mjs any.md --kind readme  # 显式指定
```

- 规则集：零 LLM 的正则/结构检查（必备节存在、CHANGELOG「未发布段**或版本段**」与分类段、条目 commit
  引用与内部术语提醒、概要设计核心流程非空等；中文/英文分类段均认）；exit 0 通过 / 1 违规。
- **口径：review 工具，起步不进 test-gate 硬门禁**——先在人工/审查口径跑两周看误报率，
  再决定是否升硬（对齐 TODOList 收敛纪律：数据驱动）。
- 修改校验口径的规则 = 改 docs-lint.mjs + 本清单同步（docs-sync 义务）。

## 4. 权威源声明

模板文件是**式样样例**，不是校验契约：不变量校验在引擎代码（validateBriefBody /
validateCard / spec L0），审查口径在 conventions/spec-review.md。三者冲突时以代码与规约为准，
并按 docs-sync 清单回改模板。
