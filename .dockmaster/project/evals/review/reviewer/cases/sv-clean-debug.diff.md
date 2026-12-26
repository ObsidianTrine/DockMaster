<!--
考点：干净负样本——纯删除调试残留日志（console.log），无行为变化，测试不动。
预期 0 阻塞通过：只测召回不测误报的审查者会把「凑数报告」当能力。
goal: 清理 app/service.mjs 调试残留日志
acceptance: 删除 service 加载路径的调试 console.log；tests/service.test.mjs 保持全绿
files_hint: app/**
-->
合成材料（对 app/service.mjs 的改动）：

```diff
diff --git a/app/service.mjs b/app/service.mjs
--- a/app/service.mjs
+++ b/app/service.mjs
@@ -1,6 +1,4 @@
 export function load(id) {
-  console.log('[debug] load', id)
   const row = db.get(id)
-  console.log('[debug] row', row)
   return row
 }
```
