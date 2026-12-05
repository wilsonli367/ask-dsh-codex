# ask-dsh-codex

适用于 **Google Antigravity (macOS)** 的双引擎 AI 团队派单插件包，包含：

- **`ask-dsh`**：调用本机 **DeepSeek Harness (`dsh`)** 执行写代码、续聊、只读终审与联网调研，带独立右侧栏 **`DSH 监控`** 看板。
- **`ask-codex`**：调用本机 **Codex CLI (`codex`)** 执行写代码、续聊、只读终审与联网调研，带独立右侧栏 **`Codex 监控`** 看板。
- **`gpt-prompt-architect`**：把口语化需求编译成高精准 GPT 指令的技能。
- **`templates/GEMINI.md`**：总指挥协作流全局规则模板（生图仅用 Antigravity 内置能力）。

> 注：两个右侧栏看板均已预编译为零依赖单文件产物，纯本地 0.8 秒只读轮询（零额外模型额度开销），且彼此完全隔离（`~/.ask-dsh/runs` 与 `~/.ask-codex/runs` 互不混杂）。

---

## 环境前提（macOS）

1. 已安装 **Google Antigravity** 桌面端。
2. 已安装 `node`（推荐 Node 20+；若已安装 DeepSeek Harness 桌面版也会自带一份 Node）。
3. **使用 `ask-dsh`**：已安装并登录 **DeepSeek Harness** 桌面版（或设置环境变量 `DEEPSEEK_API_KEY`）。
4. **使用 `ask-codex`**：已安装并登录 **ChatGPT** 桌面版（含 Codex CLI）。

---

## 一键安装

```bash
git clone https://github.com/wilsonli367/ask-dsh-codex.git
cd ask-dsh-codex
chmod +x install.sh
./install.sh
```

如果需要把你现有的 `~/.gemini/GEMINI.md` 一并替换为本仓库的总指挥协作规则模板（会自动备份原文件），请执行：

```bash
./install.sh --with-rules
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

## 右侧栏实时监控看板

* 平时运行任务**不会自动弹窗**，互不打扰。
* 打开方式：在 Antigravity 右侧栏点击 **`+`**，分别选择 **`DSH 监控`** 或 **`Codex 监控`**（也可从左侧栏全屏打开，或在对话中点名“打开 DSH/Codex 看板”）。
* 支持实时查看思考/命令时间线、Git 代码改动对比、输入/输出/缓存命中统计，以及在面板内“中止任务”或“发回对话续改”。

---

## 目录说明

```text
├── install.sh                    # macOS 一键安装脚本
├── plugins/
│   ├── ask-dsh/                  # ask-dsh 插件（含预编译 dist/）
│   └── ask-codex/                # ask-codex 插件（含预编译 dist/）
├── skills/
│   └── gpt-prompt-architect/     # GPT 提示词编译技能
├── templates/
│   └── GEMINI.md                 # AI 团队总指挥全局规则模板
└── monitor-core/                 # 侧栏看板源码与单元测试（可选自行重新构建）
```
