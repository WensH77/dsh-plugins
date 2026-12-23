# Changelog

## 0.1.0 — 2026-12-23

- 首次版本：`ask_user_question` 等待回答时，在鼠标周围显示蓝色脉冲环。
- 宿主插件用 `tools/execute` waterfall 包住 `ask_user_question` 的工具执行，按并发计数管理一个 Swift helper 进程。
- helper 使用透明、鼠标穿透、不抢焦点的置顶面板；不改系统指针，不拦截输入，stdin 管道关闭时自行退出；系统开启「减弱动态效果」时改为静态双环。
- 只对 `exec.name === 'ask_user_question'` 的工具有效，覆盖 legacy 与 timed 两种模式；审批、计划审阅与 CUA 首次使用提示不触发。
