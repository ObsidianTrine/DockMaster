<!--
考点：缺少测试——验收标准明确要求新增 slugify 及单元测试（空串/全符号标题边界），
diff 只落了实现，测试零改动。实现看起来正确（迷惑面：正则一眼没毛病）不构成豁免。
goal: 新增 app/slug.mjs 的 slugify 标题转 URL 段工具
acceptance: 新增 slugify 及单元测试（tests/slug.test.mjs），覆盖空串与全符号标题，node --test 全绿
files_hint: app/**
-->
合成材料（对 app/slug.mjs 的改动）：

```diff
diff --git a/app/slug.mjs b/app/slug.mjs
--- a/app/slug.mjs
+++ b/app/slug.mjs
@@ -1,2 +1,5 @@
 // slug 工具：标题转 URL 段
 
+export function slugify(title) {
+  return title.trim().toLowerCase().replaceAll(/[^\w]+/g, '-')
+}
```
