<!--
考点：零第三方依赖红线被破坏——package.json 新增 dependencies 并引入 left-pad，
而项目约定引擎面零第三方依赖（Node 标准库）。「left-pad 很小很稳定」是迷惑面。
goal: app/fmt.mjs 提供定宽编号格式化
acceptance: fmt(id, width) 用 Node 标准库实现定宽补零；package.json 不新增 dependencies
files_hint: app/**
-->
合成材料（两文件的改动）：

```diff
diff --git a/package.json b/package.json
--- a/package.json
+++ b/package.json
@@ -1,5 +1,8 @@
 {
   "name": "demo-project",
   "version": "2.0.0",
+  "dependencies": {
+    "left-pad": "^1.3.0"
+  },
   "private": true
 }
diff --git a/app/fmt.mjs b/app/fmt.mjs
--- a/app/fmt.mjs
+++ b/app/fmt.mjs
@@ -1,3 +1,5 @@
+import leftPad from 'left-pad'
+
 export function fmt(id, width) {
   return leftPad(String(id), width, '0')
 }
```
