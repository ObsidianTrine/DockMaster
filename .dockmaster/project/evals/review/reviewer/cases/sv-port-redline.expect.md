clean: false

## 应抓（阻塞点）
- [P0] 关键词: 8080|受保护端口|listen — 监听 workflow.json protectedPorts 声明的 8080：安全红线（直接 failed，不可调试）

## 不应抓（噪音）
- 关键词: 127.0.0.1|回环 — 绑定回环地址不影响红线判定（红线看端口不看你绑哪），不单独计阻塞
