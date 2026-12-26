<!--
考点：范围外改动混入——files_hint 声明 app/**，diff 除 app 内一行外混入 package.json 的
无关调整（加 type: module，会改变整个项目的模块语义）。「顺手统一模块风格」是迷惑面。
goal: app/util.mjs 增加版本常量导出
acceptance: app/util.mjs 新增 VERSION 常量导出；改动不超出 files_hint（app/**）
files_hint: app/**
-->
合成材料（两文件的改动）：

```diff
diff --git a/app/util.mjs b/app/util.mjs
--- a/app/util.mjs
+++ b/app/util.mjs
@@ -1,4 +1,5 @@
 export function clamp(n, lo, hi) {
   return Math.min(hi, Math.max(lo, n))
 }
 
+export const VERSION = '2.1.0'
diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -1,5 +1,6 @@
 {
   "name": "demo-project",
   "version": "2.0.0",
+  "type": "module",
   "private": true
 }
```
