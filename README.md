# ask-dsh-codex

适用于 **Google Antigravity (macOS / Windows)** 的 AI 团队派单与上下文监控三件套插件包，包含：

- **`ask-dsh`**：调用本机 **DeepSeek Harness (`dsh`)** 执行写代码、续聊、只读终审与联网调研，带独立右侧栏 **`DSH 监控`** 看板（支持按 Antigravity 主窗口严格隔离、查看与一键复制派单提示词）。
- **`ask-codex`**：调用本机 **Codex CLI (`codex`)** 执行写代码、续聊、只读终审与联网调研，带独立右侧栏 **`Codex 监控`** 看板（支持按 Antigravity 主窗口严格隔离、查看与一键复制派单提示词）。
- **`agy-context-monitor` (`Context Monitor`)**：纯只读、零上下文污染的 Antigravity 上下文与缓存诊断插件（单对话诊断 + 全局总览），实时查看上下文占用、缓存命中率、5h/每周额度估算，并与 `ask-codex` / `ask-dsh` 联动实现**单对话严格一一对应的派单估费与可展开逐笔明细**。
- **`gpt-prompt-architect`**：把口语化需求编译成高精准 GPT 指令的技能。
- **`templates/GEMINI.md`**：总指挥协作流全局规则模板（生图仅用 Antigravity 内置能力）。

> 注：三个插件均已预编译为零依赖单文件产物，纯本地只读数据源（对 `~/.gemini/antigravity` 零写入，零额外模型额度开销）。

---

## 环境前提（macOS / Windows）

1. 已安装 **Google Antigravity** 桌面端。
2. 已安装 `node`（推荐 Node 22+；若已安装 DeepSeek Harness 桌面版也会自带一份 Node）。
3. **使用 `ask-dsh`**：已安装并登录 **DeepSeek Harness** 桌面版（macOS `/Applications/DeepSeek Harness.app` 或 Windows `%LOCALAPPDATA%\Programs\DeepSeek Harness`，也可设置 `DSH_BIN` / `DEEPSEEK_API_KEY`）。
4. **使用 `ask-codex`**：macOS 已安装并登录 **ChatGPT** 桌面版，或 Windows / macOS 已安装 **Codex CLI**（如 `npm i -g @openai/codex` 并执行 `codex login`，也可设置 `CODEX_BIN`）。

---

## 一键安装

### macOS

```bash
git clone https://github.com/wilsonli367/ask-dsh-codex.git
cd ask-dsh-codex
chmod +x install.sh
./install.sh
```

### Windows (PowerShell)

```powershell
git clone https://github.com/wilsonli367/ask-dsh-codex.git
cd ask-dsh-codex
.\install.ps1
# 或直接用 Node 跨平台安装：
# node .\install.mjs
```

如果需要把你现有的 `~/.gemini/GEMINI.md` 一并替换为本仓库的总指挥协作规则模板（会自动备份原文件），请附加 `--with-rules`（不想初始化规则文件可附加 `--no-rules`）：

```bash
./install.sh --with-rules        # macOS
.\install.ps1 --with-rules       # Windows
```

安装后在终端执行连通性自检：

```bash
ask-dsh --check
ask-codex --check
```

---

## 默认模型分工与切换

* **`ask-dsh`**：
  * 写代码 / 续聊 / 自检：默认 **`deepseek-v4.1-flash`**（若本机桌面端未安装 WorkBuddy 反代扩展，会自动回退到桌面端默认模型或官方 `deepseek-flash`）。
  * 只读终审（`--review`）：默认 **`deepseek-v4-pro`**。
  * 临时切换模型：`DSH_MODEL=deepseek-flash ask-dsh --check`（或设置 `DSH_WORK_MODEL`、`DSH_REVIEW_MODEL`、`DSH_PROVIDER`）。
* **`ask-codex`**：
  * 写代码 / 续聊 / 自检：默认 **`gpt-6.2-sol`**。
  * 只读终审（`--review`）：默认 **`gpt-6.2-astra`**。
  * 临时切换模型：可设置 `CODEX_WORK_MODEL`、`CODEX_REVIEW_MODEL`、`SOL_EFFORT`。

---

## 右侧栏与左侧栏监控面板

* **平时运行任务不会自动弹窗**，互不打扰。
* 打开方式：在 Antigravity 右侧栏点击 **`+`**（或左侧导航栏全屏入口），分别选择 **`Context Monitor`**、**`DSH 监控`** 或 **`Codex 监控`**。
* **`DSH 监控` / `Codex 监控`**：
  * 从对话右侧栏打开时自动识别并严格锁死当前会话（顶部只读展示本会话名称，不能切去看其他会话）；左侧栏全局页支持按会话或「全部窗口」总览；
  * 控制条内置 **「⚙ 设置」** 弹窗：可手动修改并持久化默认模型（保存于 `~/.ask-codex/config.json` / `~/.ask-dsh/config.json`，下一单立即生效，显式环境变量仍优先）；其中 `DSH 监控` 自动只读同步本机 DeepSeek Harness 的全部提供商与模型目录，支持写代码与终审跨提供商独立选配；
  * 实时流顶部提供可折叠「派单提示词」卡片（带一键复制，老任务自动从对话日志补抓）、实时思考/命令流、Git 代码改动对比、额度统计，以及「中止任务」与「发回对话续改」。
* **`Context Monitor`**：
  * 纯手动刷新、零后台轮询、零上下文污染；
  * 单对话页支持上下文阈值进度条（智能防撞刻度）、逐轮上下文/缓存命中曲线、缓存断崖标红、主对话 + 子代理聚合账单、5h/每周额度估算，以及与 `ask-codex`/`ask-dsh` 严格一一对应的本对话估费与可展开逐笔明细；
  * 全局总览支持 `近 7 天 / 近 30 天 / 全部` 统计、每日图表、模型分布与三类排行榜。

---

## 目录说明

```text
├── install.mjs                   # 跨平台一键安装脚本（macOS / Windows / Linux）
├── install.ps1                   # Windows PowerShell 安装入口
├── install.sh                    # macOS / Linux 一键安装脚本（三件套 + 技能 + 命令）
├── plugins/
│   ├── ask-dsh/                  # ask-dsh 插件（含预编译 dist/）
│   ├── ask-codex/                # ask-codex 插件（含预编译 dist/）
│   └── agy-context-monitor/      # Context Monitor 插件（含预编译 dist/）
├── skills/
│   └── gpt-prompt-architect/     # GPT 提示词编译技能
├── templates/
│   └── GEMINI.md                 # AI 团队总指挥全局规则模板
├── monitor-core/                 # Codex/DSH 侧栏看板源码与单元测试（可选自行重新构建）
└── context-monitor/              # Context Monitor 源码、单测与接口契约（可选自行重新构建）
```
