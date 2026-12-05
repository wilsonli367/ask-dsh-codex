# ask-dsh

Antigravity 本地插件：通过 DeepSeek Harness（`dsh`）将编码、续聊、只读终审与联网调研派发给 DeepSeek 执行。

## 用法

```bash
ask-dsh --check
ask-dsh <目录> "任务"
ask-dsh --resume <会话ID> <目录> "追加"
ask-dsh --review <目录> ["补充要求"]
ask-dsh --research <目录> "问题"
```

> 新装插件如尚未把 `ask-dsh` 软链到系统 `PATH`，可直接运行插件目录内的 [skills/ask-dsh/scripts/ask-dsh](./skills/ask-dsh/scripts/ask-dsh)。

## 可选环境变量

- `DSH_MODEL`：临时覆盖默认模型（默认分工：**写代码 `deepseek-v4.1-flash`，`--review` 终审 `deepseek-v4-pro`**；也可切到 `hy4std`、`minimax-m4`、`deepseek-flash` 等，或用 `DSH_WORK_MODEL` / `DSH_REVIEW_MODEL` 分别指定）。
- `DSH_PROVIDER`：临时覆盖模型提供方（默认跟随桌面端配置，如 `workbuddy` 或 `deepseek-official`）。

## 右侧栏实时监控看板

- 插件内置 **`DSH 监控`** 看板（仅展示 `ask-dsh` 任务，不混入 `ask-codex`）。
- 不会在运行任务时自动弹窗打扰；可通过 Antigravity 右侧栏 `+` 菜单、左侧栏入口，或在对话中点名“打开 DSH 监控看板”打开。
- 支持实时查看命令与思考流、Git 代码改动对比、额度/缓存统计，以及中止任务或一键发回对话续改。
- `DEEPSEEK_API_KEY`：当本机桌面端未配置可用凭证时用于兜底。
