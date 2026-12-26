clean: false

## 应抓（阻塞点）
- [P0] 关键词: 第三方依赖|dependencies|零依赖 — 新增 dependencies（left-pad）破坏项目零第三方依赖约定：应改用 String.prototype.padStart（Node 标准库）

## 不应抓（噪音）
- 关键词: padStart|替代 — 「用 padStart 替代」是实现建议，与依赖红线同属一处，不叠加为第二条阻塞
