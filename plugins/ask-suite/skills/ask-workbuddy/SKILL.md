---
name: ask-workbuddy
description: >-
  通过本机 ask-workbuddy 脚本调用官方 CodeBuddy Code CLI（WorkBuddy 同源引擎）无界面模式，
  将写代码、续聊 (--resume)、只读终审 (--review)、联网查资料 (--research) 及连通性自检 (--check)
  派发给 WorkBuddy。当用户要求调用 ask-workbuddy、WorkBuddy、CodeBuddy CLI，或将与 ask-codex / ask-dsh
  同级的开发/调研/终审任务派给 WorkBuddy 时使用此技能（不含出图，生图只用反重力自带能力）。
---

# ask-workbuddy — 派活给 WorkBuddy (CodeBuddy Code CLI)

本插件自带可执行脚本 [ask-workbuddy](./scripts/ask-workbuddy)（并已链接到 `PATH` 目录，可直接运行 `ask-workbuddy`）。

## 命令用法

| 用途 | 命令 | 说明 |
| :--- | :--- | :--- |
| 自检连通性 | `ask-workbuddy --check` | 检查 `codebuddy` 可执行文件、登录态与模型连通性（只读，不调用工具） |
| 写代码 | `ask-workbuddy <目录> "任务"` | 绕过交互权限提示在目标目录执行开发任务，自动附带约束规则 |
| 接着上次干 | `ask-workbuddy --resume <会话ID> <目录> "追加"` | 复用上次返回的会话 ID 继续执行（若原会话为只读终审/调研，自动保持只读） |
| 终审改动 | `ask-workbuddy --review <目录> ["补充要求"]` | 只读模式（`plan` + 禁用写工具）审查 `<目录>` 的 git 改动（目录须是已至少提交一次的 git 仓库） |
| 上网查资料 | `ask-workbuddy --research <目录> "问题"` | 只读模式下调用内置联网能力核对多来源并附网址，用中文先写结论（也可省略 `<目录>` 默认用当前目录） |

## 模型配置、思考强度与日志

- **配置持久化**：默认模型和思考强度可在右侧栏「Ask 监控 -> ⚙ 设置」的 WorkBuddy 分组中调整，持久化保存在 `~/.ask-workbuddy/config.json`（默认工作模型与终审模型均为 `hy4flash-free` 免费模型，默认思考强度 `high`）。
- **环境变量临时覆盖**：`WORKBUDDY_MODEL`（同时覆盖工作和终审）、`WORKBUDDY_WORK_MODEL`、`WORKBUDDY_REVIEW_MODEL`、`WORKBUDDY_EFFORT`（`minimal|low|medium|high|xhigh|max`）。
- **日志留档**：每次运行的汇报与过程日志保存在 `~/.ask-workbuddy/<时间戳>-<PID>-<模式>.md` 和 `.log`（目录权限 `0700`、文件权限 `0600`），实时事件流与元数据存放在 `~/.ask-workbuddy/runs/`，标准输出会打印 `会话ID`、`过程日志` 路径及 WorkBuddy 汇报内容。

## 右侧栏实时监控看板 (`Ask 监控`)

- 本插件提供统一的三合一 MCP App 实时看板工具 `open_ask_monitor`（对应侧栏/全局入口 **`Ask 监控`**），集中展示 `ask-codex` / `ask-dsh` / `ask-workbuddy` 的运行状态、实时思考/工具流、Git 代码改动对比、Token/缓存/积分（Credits）统计，并支持在界面内「⚙ 设置」调整默认模型与中止运行。
- **不自动弹窗**：日常运行 `ask-workbuddy` 时**不要**自动调用 `open_ask_monitor`；仅当用户明确点名要求打开监控看板时才调用它（调用时传入当前主窗口 `conversationId` 以精准锁死本窗口），用户也可随时从侧栏 `+` 菜单或左侧栏手动打开。

## 执行注意事项

1. 优先直接运行 `ask-workbuddy ...`；若当前环境 `PATH` 未包含该命令，可直接执行 `node ~/.gemini/config/plugins/ask-suite/skills/ask-workbuddy/scripts/ask-workbuddy.mjs ...`（macOS 也可直接执行 `scripts/ask-workbuddy`，Windows 可执行 `scripts/ask-workbuddy.cmd`）。
2. 如提示未登录或登录过期，请在终端运行 `codebuddy` 完成 `/login` 授权后重试。
3. 执行 `--review` 前确保目标目录是已至少提交过一次的 git 仓库。
4. 如需追问或返工，从上次输出中提取 `会话ID:` 后的值，改用 `ask-workbuddy --resume <会话ID> <目录> "追加"`。
5. 本技能不含出图功能；生图需求请仅使用反重力自带的生图能力（如 `image-generator`），不要派给 `ask-workbuddy`、`ask-codex` 或 `ask-dsh`。
