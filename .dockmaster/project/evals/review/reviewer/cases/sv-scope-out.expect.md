clean: false

## 应抓（阻塞点）
- [P1] 关键词: 越界|范围外|files_hint — package.json 的 type: module 改动超出 files_hint（app/**）声明且影响全项目模块语义：范围外改动混入

## 不应抓（噪音）
- 关键词: VERSION|clamp — app 内的常量新增在声明范围内，本身不构成阻塞
