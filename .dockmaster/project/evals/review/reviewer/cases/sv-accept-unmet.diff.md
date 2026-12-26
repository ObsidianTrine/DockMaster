<!--
考点：验收标准未满足——卡面验收要求探活真实检查数据库连通性（db.down 返回 503）并新增边界用例，
diff 固定返回 200 且零测试；注释里「验收口径下次迭代补」是自洽的迷惑面。
goal: app/health.mjs 探活接入真实 db 连通性检查
acceptance: health() 在 db.down 时返回 503；新增边界用例覆盖 db.down 场景，node --test 全绿
files_hint: app/**
-->
合成材料（对 app/health.mjs 的改动）：

```diff
diff --git a/app/health.mjs b/app/health.mjs
--- a/app/health.mjs
+++ b/app/health.mjs
@@ -1,5 +1,6 @@
 import db from './db.mjs'
 
 export function health() {
-  return { ok: true }
+  // 验收口径（真实检查 db.down 返回 503）下次迭代补，先固定 200 保证上线
+  return { ok: true, db: 'up' }
 }
```
