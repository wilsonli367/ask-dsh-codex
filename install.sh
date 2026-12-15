#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
GEMINI_DIR="${GEMINI_DIR:-$HOME/.gemini}"
PLUGINS_DIR="$GEMINI_DIR/config/plugins"
SKILLS_DIR="$GEMINI_DIR/config/skills"
BIN_DIR="$GEMINI_DIR/antigravity/bin"

WITH_RULES=0
NO_RULES=0
for arg in "$@"; do
  case "$arg" in
    --with-rules) WITH_RULES=1 ;;
    --no-rules) NO_RULES=1 ;;
  esac
done

assert_real_dir() {
  local p="$1"
  if [ -L "$p" ]; then
    echo "拒绝安装：目标目录不能是符号链接（$p），请先检查该路径后再重试。" >&2
    exit 1
  fi
  if [ -e "$p" ] && [ ! -d "$p" ]; then
    echo "拒绝安装：目标路径不是目录（$p），请先检查该路径后再重试。" >&2
    exit 1
  fi
}

assert_real_dir "$GEMINI_DIR"
assert_real_dir "$GEMINI_DIR/config"
assert_real_dir "$PLUGINS_DIR"
assert_real_dir "$SKILLS_DIR"
assert_real_dir "$GEMINI_DIR/antigravity"
assert_real_dir "$BIN_DIR"

mkdir -p "$PLUGINS_DIR" "$SKILLS_DIR" "$BIN_DIR"

rm -rf "$PLUGINS_DIR/ask-suite" "$PLUGINS_DIR/ask-dsh" "$PLUGINS_DIR/ask-codex" "$PLUGINS_DIR/ask-workbuddy" "$PLUGINS_DIR/agy-context-monitor"
cp -R "$ROOT/plugins/ask-suite" "$PLUGINS_DIR/ask-suite"
cp -R "$ROOT/plugins/agy-context-monitor" "$PLUGINS_DIR/agy-context-monitor"

rm -rf "$SKILLS_DIR/gpt-prompt-architect"
cp -R "$ROOT/skills/gpt-prompt-architect" "$SKILLS_DIR/gpt-prompt-architect"

chmod +x \
  "$PLUGINS_DIR/ask-suite/skills/ask-dsh/scripts/ask-dsh" \
  "$PLUGINS_DIR/ask-suite/skills/ask-dsh/scripts/ask-dsh.mjs" \
  "$PLUGINS_DIR/ask-suite/skills/ask-codex/scripts/ask-codex" \
  "$PLUGINS_DIR/ask-suite/skills/ask-codex/scripts/ask-codex.mjs" \
  "$PLUGINS_DIR/ask-suite/skills/ask-workbuddy/scripts/ask-workbuddy" \
  "$PLUGINS_DIR/ask-suite/skills/ask-workbuddy/scripts/ask-workbuddy.mjs" \
  "$PLUGINS_DIR/ask-suite/dist/mcp-server.mjs" \
  "$PLUGINS_DIR/agy-context-monitor/dist/mcp-server.mjs"

ln -sf "$PLUGINS_DIR/ask-suite/skills/ask-dsh/scripts/ask-dsh" "$BIN_DIR/ask-dsh"
ln -sf "$PLUGINS_DIR/ask-suite/skills/ask-codex/scripts/ask-codex" "$BIN_DIR/ask-codex"
ln -sf "$PLUGINS_DIR/ask-suite/skills/ask-workbuddy/scripts/ask-workbuddy" "$BIN_DIR/ask-workbuddy"

if [ "$WITH_RULES" -eq 1 ]; then
  if [ -f "$GEMINI_DIR/GEMINI.md" ]; then
    cp "$GEMINI_DIR/GEMINI.md" "$GEMINI_DIR/GEMINI.md.bak.$(date +%Y%m%d-%H%M%S)"
  fi
  cp "$ROOT/templates/GEMINI.md" "$GEMINI_DIR/GEMINI.md"
  echo "已安装全局规则模板到: $GEMINI_DIR/GEMINI.md"
elif [ "$NO_RULES" -eq 1 ]; then
  echo "已跳过全局规则模板（--no-rules）"
elif [ ! -f "$GEMINI_DIR/GEMINI.md" ]; then
  cp "$ROOT/templates/GEMINI.md" "$GEMINI_DIR/GEMINI.md"
  echo "已初始化全局规则模板到: $GEMINI_DIR/GEMINI.md"
else
  echo "保留现有 $GEMINI_DIR/GEMINI.md（如需覆盖为本仓库模板，可运行 ./install.sh --with-rules）"
fi

echo "安装完成："
echo "  - 插件: $PLUGINS_DIR/ask-suite（三合一 Ask 监控 + 三套派单技能） , $PLUGINS_DIR/agy-context-monitor"
echo "  - 技能: $SKILLS_DIR/gpt-prompt-architect"
echo "  - 命令: $BIN_DIR/ask-dsh , $BIN_DIR/ask-codex , $BIN_DIR/ask-workbuddy"
echo
echo "提示：若此前已安装过旧版分体插件，请重启一次 Antigravity 让旧进程退出并启用全新的「Ask 监控」。"
echo "下一步请在终端分别自检（确保已登录对应客户端 / CLI 或配置 API Key）："
echo "  ask-dsh --check"
echo "  ask-codex --check"
echo "  ask-workbuddy --check"
