---
name: ask-codex
description: >-
  通过本机 ask-codex 脚本调用 Codex CLI，将写代码 (GPT-6.2 Sol)、续聊 (--resume)、
  终审 git 改动 (--review, GPT-6.2 Astra)、联网查资料 (--research)
  及连通性自检 (--check) 派发给 GPT。当用户要求调用 ask-codex、把任务派给 GPT/Codex/Astra/Sol、
  或用 Sol 做开发/终审/调研时使用此技能（不含出图，生图只用反重力自带能力）。
---

# ask-codex — 派活给 GPT (Codex CLI)

本插件自带可执行脚本 [ask-codex](./scripts/ask-codex)（并已链接到 Antigravity 的 `bin` 目录，可直接运行 `ask-codex`）。

## 命令用法

| 用途 | 命令 | 说明 |
| :--- | :--- | :--- |
| 自检连通性 | `ask-codex --check` | 检查 Codex 安装、登录状态并测试 GPT 回复（默认 `gpt-6.2-sol`） |
| 写代码 | `ask-codex <目录> "任务"` | 默认使用 **`gpt-6.2-sol`**（`workspace-write`）执行开发任务，自动附带约束规则 |
| 接着上次干 | `ask-codex --resume <会话ID> <目录> "追加"` | 复用上次返回的会话 ID 继续执行（默认 `gpt-6.2-sol`） |
| 终审改动 | `ask-codex --review <目录> ["补充要求"]` | 默认使用 **`gpt-6.2-astra`**（`read-only`）审查 `<目录>` 的 git 改动（目录须是 git 仓库） |
| 上网查资料 | `ask-codex --research <目录> "问题"` | 多来源核对、附网址，用中文先写结论 |

## 可选环境变量与日志

- **默认模型分工**：写代码与续聊默认 **`gpt-6.2-sol`**，只读终审（`--review`）默认 **`gpt-6.2-astra`**（支持用 `CODEX_WORK_MODEL` / `CODEX_REVIEW_MODEL` 临时覆盖）。
- `SOL_EFFORT`：推理强度，默认 `high`（例如 `SOL_EFFORT=medium ask-codex ...`）。
- 每次运行的输出与过程日志保存在 `~/.ask-codex/<时间戳>-<模式>.md` 和 `.log`（实时事件流存放在 `~/.ask-codex/runs/`），标准输出会打印 `会话ID`、`过程日志` 路径及 GPT 汇报内容。

## 右侧栏实时监控看板 (`Ask 监控`)

- 本插件提供统一的三合一 MCP App 实时看板工具 `open_ask_monitor`（对应侧栏/全局入口 **`Ask 监控`**），集中展示 `ask-codex` / `ask-dsh` / `ask-workbuddy` 的运行状态、实时思考/命令流、Git 代码改动对比、额度/积分统计，并支持在界面内「⚙ 设置」统一调整三套引擎默认模型与中止运行。
- **不自动弹窗**：日常运行 `ask-codex` 时**不要**自动调用 `open_ask_monitor`；仅当用户明确点名要求打开监控看板时才调用它（调用时传入当前主窗口 `conversationId` 以精准锁死本窗口），用户也可随时从侧栏 `+` 菜单或左侧栏手动打开。

## 执行注意事项

1. 优先直接运行 `ask-codex ...`；若当前环境 `PATH` 未包含该命令，可直接执行 `node ~/.gemini/config/plugins/ask-suite/skills/ask-codex/scripts/ask-codex.mjs ...`（macOS 也可直接执行 `scripts/ask-codex`，Windows 可执行 `scripts/ask-codex.cmd`）。
2. `ask-codex` 会调用本机 ChatGPT 桌面版内置或系统安装的 `codex`（支持通过 `CODEX_BIN` 指定路径）并访问外部网络；如果在沙箱中遇到无法访问 `~/.ask-codex`、Codex 应用或网络受限，需要按终端沙箱规则在沙箱外重新运行该命令。
3. 执行 `--review` 前确保目标目录是已至少提交过一次的 git 仓库。
4. 如需追问或返工，从上次输出中提取 `会话ID:` 后的值，改用 `ask-codex --resume <会话ID> <目录> "追加"`。
5. 本技能不含出图功能；生图需求仅使用反重力自带的生图能力（如 `image-generator`），不要派给 `ask-codex` 或 `ask-dsh`。
