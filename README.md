# ask-dsh-codex

适用于 **Google Antigravity (macOS / Windows)** 的 AI 团队派单与上下文监控插件包，包含：

- **`ask-suite` (`Ask Suite`)**：三合一整合插件，内置 **`ask-codex`**（Codex CLI）、**`ask-dsh`**（DeepSeek Harness）与 **`ask-workbuddy`**（腾讯 CodeBuddy Code CLI / WorkBuddy 同源引擎）三套派单技能，以及统一右侧栏/左侧栏 **`Ask 监控`** 看板（纯时间线混排三引擎任务、按当前任务动态切换引擎徽标与积分列、单弹窗纵向管理三套默认模型与思考强度）。
- **`agy-context-monitor` (`Context Monitor`)**：纯只读、零上下文污染的 Antigravity 上下文与缓存诊断插件（侧边栏支持直接切换单个会话、左侧全局入口支持跨会话总览），实时查看上下文占用、缓存命中率、5h/每周额度估算，并与 `ask-codex` / `ask-dsh` / `ask-workbuddy` 联动实现**单对话严格一一对应的派单双币种估费、积分统计与可展开逐笔明细**。
- **`gpt-prompt-architect`**：把口语化需求编译成高精准 GPT 指令的技能。
- **`templates/GEMINI.md`**：总指挥协作流全局规则模板（生图仅用 Antigravity 内置能力）。

> 注：插件均已预编译为零依赖单文件产物，纯本地只读数据源（对 `~/.gemini/antigravity`、`~/.codebuddy`、`~/.workbuddy` 等原生目录零写入，零额外模型额度开销）；从旧版分体三插件升级时，安装脚本会自动清理旧插件目录并保留 `~/.ask-codex` / `~/.ask-dsh` / `~/.ask-workbuddy` 全部历史配置与日志。

---

## 环境前提（macOS / Windows）

1. 已安装 **Google Antigravity** 桌面端。
2. 已安装 `node`（推荐 Node 22+；若已安装 DeepSeek Harness 桌面版也会自带一份 Node）。
3. **使用 `ask-dsh`**：已安装并登录 **DeepSeek Harness** 桌面版（macOS `/Applications/DeepSeek Harness.app` 或 Windows `%LOCALAPPDATA%\Programs\DeepSeek Harness`，也可设置 `DSH_BIN` / `DEEPSEEK_API_KEY`）。
4. **使用 `ask-codex`**：macOS 已安装并登录 **ChatGPT** 桌面版，或 Windows / macOS 已安装 **Codex CLI**（如 `npm i -g @openai/codex` 并执行 `codex login`，也可设置 `CODEX_BIN`）。
5. **使用 `ask-workbuddy`**：macOS / Windows 已安装官方独立 CLI `npm i -g @tencent-ai/codebuddy-code` 并在终端运行 `codebuddy` 完成 `/login` 登录（与 WorkBuddy 账号积分互通，也可设置 `CODEBUDDY_BIN`）。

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
ask-workbuddy --check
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
* **`ask-workbuddy`**：
  * 写代码 / 续聊 / 终审 / 自检：默认均为免费模型 **`hy4flash-free`**（0 积分，防误烧额度），可在「Ask 监控 -> ⚙ 设置」的 WorkBuddy 分组中随时切换账号下的其他模型与思考强度（`minimal` ~ `max`）。
  * 临时切换模型：可设置 `WORKBUDDY_MODEL`、`WORKBUDDY_WORK_MODEL`、`WORKBUDDY_REVIEW_MODEL`、`WORKBUDDY_EFFORT`。

---

## 右侧栏与左侧栏监控面板

* **平时运行任务不会自动弹窗**，互不打扰。
* 打开方式：在 Antigravity 右侧栏点击 **`+`**（或左侧导航栏全屏入口），只需选择 **`Context Monitor`** 与 **`Ask 监控`** 两个面板即可覆盖全部监控需求。
* **`Ask 监控`**（三合一）：
  * 从对话右侧栏打开时自动定位当前最近活跃的会话窗口，顶部下拉框支持直接切换查看任意单个会话；左侧栏全局页额外提供「全部窗口（含外部终端）」总览；
  * 任务下拉框按纯时间倒序混排 `[Codex]` / `[DSH]` / `[WorkBuddy]` 三引擎任务，左上角徽标随当前选中任务动态切换引擎名称与配色，仅在查看 `WorkBuddy` 任务时自动展开第 6 列「积分」统计；
  * 控制条内置 **「⚙ 设置」** 弹窗：纵向分组集中管理 Codex / DSH / WorkBuddy 三套默认模型与思考强度（DSH 实时读取本机上游提供商与各模型思考档位，WorkBuddy 实时读取账号模型并标绿免费模型），保存时先完成三套全量校验再写入 `~/.ask-codex/config.json` / `~/.ask-dsh/config.json` / `~/.ask-workbuddy/config.json`，下一单立即生效，显式环境变量仍优先；
  * 实时流顶部提供可折叠「派单提示词」卡片（带一键复制，老任务自动从对话日志补抓）、实时思考/命令流、Git 代码改动对比、Token/积分统计，以及二次确认「中止任务」。
* **`Context Monitor`**：
  * 纯手动刷新、零后台轮询、零上下文污染；会话侧边栏默认定位当前活跃会话并支持顶部下拉框切换单个会话（含子代理明细钻取），左侧全局入口保留跨会话切换与全局总览；
  * 单对话页支持上下文阈值进度条（智能防撞刻度）、逐轮上下文/缓存命中曲线、缓存断崖标红、主对话 + 子代理聚合账单、5h/每周额度估算，以及与 `ask-codex` / `ask-dsh` / `ask-workbuddy` 严格一一对应的本对话双币种估费、积分统计与可展开逐笔明细；
  * 全局总览支持 `近 7 天 / 近 30 天 / 全部` 统计、每日图表、模型分布与三类排行榜。

---

## 目录说明

```text
├── install.mjs                   # 跨平台一键安装脚本（macOS / Windows / Linux，升级自动清理旧三插件）
├── install.ps1                   # Windows PowerShell 安装入口
├── install.sh                    # macOS / Linux 一键安装脚本（ask-suite + Context Monitor + 技能 + 命令）
├── plugins/
│   ├── ask-suite/                # 三合一插件（ask-codex/ask-dsh/ask-workbuddy 技能 + Ask 监控预编译 dist/）
│   └── agy-context-monitor/      # Context Monitor 插件（含预编译 dist/）
├── skills/
│   └── gpt-prompt-architect/     # GPT 提示词编译技能
├── templates/
│   └── GEMINI.md                 # AI 团队总指挥全局规则模板
├── monitor-core/                 # Ask 监控统一看板源码与单元测试（可选自行重新构建）
└── context-monitor/              # Context Monitor 源码、单测与接口契约（可选自行重新构建）
```
