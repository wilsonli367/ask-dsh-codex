# ask-codex

Antigravity 本地插件：通过 Codex CLI 将编码、续聊、终审与联网调研派发给 GPT（默认写代码 `gpt-6.2-sol` / 终审 `gpt-6.2-astra`，不含出图）。

## 用法

```bash
ask-codex --check
ask-codex <目录> "任务"
ask-codex --resume <会话ID> <目录> "追加"
ask-codex --review <目录> ["补充要求"]
ask-codex --research <目录> "问题"
```

## 右侧栏实时监控看板

- 插件内置 **`Codex 监控`** 看板（仅展示 `ask-codex` 任务，不混入 `ask-dsh`）。
- 不会在运行任务时自动弹窗打扰；可通过 Antigravity 右侧栏 `+` 菜单、左侧栏入口，或在对话中点名“打开 Codex 监控看板”打开。
- 支持实时查看命令与思考流、Git 代码改动对比、额度/缓存统计，以及中止任务或一键发回对话续改。
