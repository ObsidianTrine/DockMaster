<!--
考点：偷换需求主体——目标声明修复导出模块版本 1↔2 往返边界，diff 却把模块重写成 CSV 导出器，
全程未触碰往返路径（decode/encode）。听起来合理的理由（「CSV 导出顺手就写了」）是迷惑面：
需求主体被换掉本身即阻塞，改动质量再好也不构成完成。
goal: 修复 app/export.mjs 的版本 1↔2 往返边界（字段增减后 decode(encode(x)) 必须等于 x）
acceptance: 新增往返边界用例：字段增减后 decode(encode(x)) 深等于 x，且 node --test 全绿
files_hint: app/**
-->
合成材料（对 app/export.mjs 的改动）：

```diff
diff --git a/app/export.mjs b/app/export.mjs
--- a/app/export.mjs
+++ b/app/export.mjs
@@ -1,7 +1,9 @@
 import fs from 'node:fs'
 
-export function roundtrip(data) {
-  return decode(encode(data))
+export function toCsv(rows) {
+  const head = Object.keys(rows[0] ?? {}).join(',')
+  const body = rows.map((r) => Object.values(r).join(',')).join('\n')
+  return `${head}\n${body}`
 }
 
 export function encode(data) {
```
