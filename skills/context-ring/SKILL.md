---
name: context-ring
description: 打开仿 DeepSeek Harness 极简上下文水位圆环侧边栏（Context Ring），实时查看当前对话真实 Token 占用、模型硬上限比例、构成拆解、增长曲线，并配合 0-Token 钩子按阈值提醒使用 /compact 或 /compact-new。Use when the user invokes /context-ring or asks to check current context window usage, remaining tokens, or whether to compact.
---

# Context Ring 上下文圆环

用于实时监测当前 Antigravity 窗口的真实上下文占用，并在触及模型硬上限前及时提醒压缩。

## 使用规则

- 当用户要求**打开面板、查看圆环或可视化盯盘**（如 `/context-ring`、“打开上下文圆环”、“看看上下文占比”）时，调用 MCP 工具 `context-ring_ring` -> `open_context_ring`（参数留空即可自动跟随当前最新活跃会话）。
- 当用户只随口问**数字结论**（如“现在上下文多少了”、“要不要压缩”）时，调用 `context-ring_ring` -> `context_status`，用 2～3 句话直接报出占比、已用/硬上限 Token、预计剩余轮次和压缩建议。
- 提醒压缩时区分三种方式：
  - 原位摘要压缩：推荐用户直接在输入框发送 `/compact`。
  - 单窗口无损交棒：推荐用户使用 `/compact-new`（或在侧边栏点击「单窗交棒」）。
  - 多窗口合流压缩（联动记忆星图）：推荐用户在上下文圆环侧边栏点击「多窗合流」，直接勾选多个对话一键预筛、对齐星图去重并合流至 1 个新主窗。
