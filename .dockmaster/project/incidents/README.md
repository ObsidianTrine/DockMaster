# incidents/ — 事故账本

本目录是 Dockmaster 母仓的项目面事故记录（`.dockmaster/project/metrics.json` 的
`sources.incidents` 指向这里）。一条事故一个 Markdown 文件，文件名 `<YYYY-MM-DD>-<slug>.md`。

记录口径：

- **事实**：发生时间、影响面、发现路径（人工 / 门禁 / 审查 / 巡检）、直接原因。
- **根因**：流程哪一层漏了（prompt / 门禁 / 审查 / 预算 / 人工闸），不要只写「模型做错了」。
- **堵法**：落到哪条规则/门禁/测试；能机器判定的写成测试或 gate，不写「下次注意」。
- **回流**：可作为 `evals/` 考题的，注明 `reviewRef` / `diffRef` 是否在树上。

事故记录是项目数据，不随引擎分发；引擎侧的通用教训写进对应 workflow/doc，不在这里堆规则。
