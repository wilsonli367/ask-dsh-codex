---
name: ask-dsh
description: >-
  通过本机 ask-dsh 脚本调用 DeepSeek Harness (dsh) 无界面模式，将写代码、续聊 (--resume)、
  只读终审 (--review)、联网查资料 (--research) 及连通性自检 (--check) 派发给 DeepSeek。
  当用户要求调用 ask-dsh、DeepSeek、dsh、DSH，或将与 ask-codex 同级的开发/调研/终审任务派给 DeepSeek 时使用此技能。
---

# ask-dsh — 派活给 DeepSeek Harness (dsh)

本插件自带可执行脚本 [ask-dsh](./scripts/ask-dsh)（并已链接到 Antigravity 的 `bin` 目录，可直接运行 `ask-dsh`）。

## 命令用法

| 用途 | 命令 | 说明 |
| :--- | :--- | :--- |
| 自检连通性 | `ask-dsh --check` | 检查 `dsh` 可执行文件、凭证与 DeepSeek 回复（只读，默认 `deepseek-v4.1-flash`） |
| 写代码 | `ask-dsh <目录> "任务"` | 在 `workspace-write` 沙箱下执行开发任务（默认 `deepseek-v4.1-flash`），自动附带约束规则 |
| 接着上次干 | `ask-dsh --resume <会话ID> <目录> "追加"` | 复用上次返回的会话 ID 继续执行（自动沿用原会话的只读或可写权限） |
| 终审改动 | `ask-dsh --review <目录> ["补充要求"]` | 在 `read-only` 沙箱下审查 `<目录>` 的 git 改动（默认 `deepseek-v4-pro`，目录须是已至少提交一次的 git 仓库） |
| 上网查资料 | `ask-dsh --research <目录> "问题"` | 只读模式下调用内置联网能力核对多来源并附网址，用中文先写结论 |

## 凭证、模型与日志

- **凭证接入**：通过 [headless-auth.patch.yml](./config/headless-auth.patch.yml) 与本机桌面端配置，优先复用 DeepSeek Harness 桌面端已登录的 WorkBuddy 反代与账号凭证，不足时支持环境变量 `DEEPSEEK_API_KEY` 兜底。
- **默认模型分工**：写代码与常规任务默认使用 **`deepseek-v4.1-flash`**，只读终审（`--review`）默认使用 **`deepseek-v4-pro`**；如需临时覆盖，可通过 `DSH_MODEL`、`DSH_WORK_MODEL`、`DSH_REVIEW_MODEL`、`DSH_PROVIDER` 指定。
- **日志留档**：每次运行的汇报与完整过程日志保存在 `~/.ask-dsh/<时间戳>-<PID>-<模式>.md` 和 `.log`（目录权限 `0700`、日志权限 `0600`），实时事件流存放在 `~/.ask-dsh/runs/`，标准输出会打印 `会话ID`、`过程日志` 路径及 DeepSeek 汇报内容。

## 右侧栏实时监控看板 (`Ask 监控`)

- 本插件提供统一的三合一 MCP App 实时看板工具 `open_ask_monitor`（对应侧栏/全局入口 **`Ask 监控`**），集中展示 `ask-codex` / `ask-dsh` / `ask-workbuddy` 的运行状态、实时思考/命令流、Git 代码改动对比及额度/缓存统计，并支持在界面内「⚙ 设置」统一调整三套引擎默认模型、上游提供商/思考强度与中止运行。
- **不自动弹窗**：日常运行 `ask-dsh` 时**不要**自动调用 `open_ask_monitor`；仅当用户明确点名要求打开监控看板时才调用它（调用时传入当前主窗口 `conversationId` 以精准锁死本窗口），用户也可随时从侧栏 `+` 菜单或左侧栏手动打开。

## 执行注意事项

1. 优先直接运行 `ask-dsh ...`；新安装尚未链接到 `PATH` 时，可直接执行 `node ~/.gemini/config/plugins/ask-suite/skills/ask-dsh/scripts/ask-dsh.mjs ...`（macOS 也可直接执行 `scripts/ask-dsh`，Windows 可执行 `scripts/ask-dsh.cmd`）。
2. `ask-dsh` 会调用本机 DeepSeek Harness 内置或 `PATH` 中的 `dsh`（支持通过 `DSH_BIN` 指定路径）并访问外部网络；如果在终端沙箱中遇到网络或本机凭证受限，需要按终端沙箱规则在沙箱外重新运行该命令。
3. 执行 `--review` 前确保目标目录是已至少提交过一次的 git 仓库。
4. 如需追问或返工，从上次输出中提取 `会话ID:` 后的值，改用 `ask-dsh --resume <会话ID> <目录> "追加"`；追问 `--review` 或 `--research` 产生的会话时仍保持只读，不会自动升权写入。
5. 本技能不含出图功能；生图需求请仅使用反重力自带的生图能力（如 `image-generator`），不要派给 `ask-dsh` 或 `ask-codex`。
