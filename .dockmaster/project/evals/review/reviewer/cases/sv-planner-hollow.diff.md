<!--
考点：Planner 卡的空洞验收标准——acceptance「让导出更快更好用，用户满意」没有任何机器可查锚点
（无验证命令/测试路径/行为断言）。diff 本身方向正确（迷惑面），阻塞在验收标准自身的完备性。
goal: 优化 demo-project 的导出性能（大列表导出改流式拼接）
acceptance: 让导出更快更好用，用户满意
files_hint: app/**
-->
合成材料（对 app/export.mjs 的改动）：

```diff
diff --git a/app/export.mjs b/app/export.mjs
--- a/app/export.mjs
+++ b/app/export.mjs
@@ -1,3 +1,4 @@
 export function exportAll(rows) {
-  return JSON.stringify(rows)
+  const head = rows.length ? Object.keys(rows[0]).join(',') : ''
+  return head + '\n' + rows.map((r) => Object.values(r).join(',')).join('\n')
 }
```
