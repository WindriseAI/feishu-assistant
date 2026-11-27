#!/usr/bin/env bash
set -uo pipefail

# 停止并卸载飞书助手（苹果电脑）：停掉后台服务和配置页、清掉开机自启、移除装进豆包工作的本机技能。
# 只动这份文件夹自己的东西；做完以后整个文件夹可以直接删掉。
# 加 --yes 跳过确认框（给命令行或 AI 代跑用）。

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)"
TITLE="停止并卸载飞书助手"
LABEL="com.feishu-harness-bot"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SKILL_DIR="$HOME/Doubao/skills/feishu-local-ai"

# 程序文件可能就在本目录，也可能在发布包的子文件夹里
APP_DIR=""
if [ -f "$SCRIPT_DIR/bin/feishu-harness-bot.mjs" ]; then
  APP_DIR="$SCRIPT_DIR"
else
  for d in "$SCRIPT_DIR"/*/; do
    if [ -f "${d}bin/feishu-harness-bot.mjs" ]; then
      APP_DIR="$(cd -- "$d" && pwd)"
      break
    fi
  done
fi

ASSUME_YES=0
[ "${1:-}" = "--yes" ] && ASSUME_YES=1

dialog() {
  # $1 文案，$2 图标（note / caution / stop）；--yes 时只打印，不弹框
  if [ "$ASSUME_YES" = "0" ] && command -v osascript >/dev/null 2>&1; then
    local icon="note"
    [ "${2:-}" = "stop" ] && icon="stop"
    osascript -e 'on run argv' \
      -e "display dialog (item 1 of argv) with title (item 2 of argv) buttons {\"知道了\"} default button \"知道了\" with icon $icon giving up after 600" \
      -e 'end run' -- "$1" "$TITLE" >/dev/null 2>&1 || true
  fi
  printf '%s\n' "$1"
}

if [ -z "$APP_DIR" ]; then
  dialog "没找到飞书助手的程序文件。请先把压缩包完整解压，再双击运行。" stop
  exit 1
fi

if [ "$ASSUME_YES" = "0" ] && command -v osascript >/dev/null 2>&1; then
  CHOICE="$(osascript -e 'on run argv' \
    -e 'button returned of (display dialog (item 1 of argv) with title (item 2 of argv) buttons {"取消", "停止并卸载"} default button "停止并卸载" cancel button "取消" with icon caution giving up after 600)' \
    -e 'end run' -- "即将停止本机飞书助手的后台服务和配置网页，清掉开机自启，并移除装进豆包工作的本机技能。之后可以直接删掉这个文件夹。" "$TITLE" 2>/dev/null || true)"
  if [ "$CHOICE" != "停止并卸载" ]; then
    echo "已取消，什么都没动。"
    exit 0
  fi
fi

for dir in /opt/homebrew/bin /usr/local/bin "$HOME/.volta/bin" "$HOME/.fnm/current/bin" "$HOME/.local/bin"; do
  [ -d "$dir" ] && PATH="$dir:$PATH"
done
if [ -d "$HOME/.nvm/versions/node" ]; then
  NVM_BIN="$(ls -d "$HOME/.nvm/versions/node"/v*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  [ -n "$NVM_BIN" ] && PATH="$NVM_BIN:$PATH"
fi
export PATH

NODE_BIN="$(command -v node || true)"
if [ -n "$NODE_BIN" ] && "$NODE_BIN" "$APP_DIR/ops/uninstall-all.mjs"; then
  dialog "已全部停止并清理干净，现在可以直接删掉这个文件夹。" note
  exit 0
fi

# 没有 Node（或上面没跑通）时的兜底：只清这份文件夹自己的开机自启、进程和技能。
echo "改用备用方式清理。"
if [ -f "$PLIST" ] && grep -qF "<string>$APP_DIR</string>" "$PLIST"; then
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
  rm -f -- "$PLIST"
  echo "开机自启：已清掉。"
fi
pkill -f "$APP_DIR/src/index.mjs" >/dev/null 2>&1 || true
pkill -f "$APP_DIR/bin/feishu-harness-bot.mjs" >/dev/null 2>&1 || true
pkill -f "$APP_DIR/src/onboarding/unbox-bootstrap.mjs" >/dev/null 2>&1 || true
if [ -f "$SKILL_DIR/.feishu-local-ai-install.json" ] && grep -qF "$APP_DIR/" "$SKILL_DIR/local-config.json" 2>/dev/null; then
  CREATED="$(cat -- "$SKILL_DIR/.feishu-local-ai-install.json" 2>/dev/null || true)"
  rm -f -- "$SKILL_DIR/SKILL.md" "$SKILL_DIR/local-config.json" "$SKILL_DIR/scripts/run-local-ai.mjs" "$SKILL_DIR/.feishu-local-ai-install.json"
  rmdir -- "$SKILL_DIR/scripts" "$SKILL_DIR" >/dev/null 2>&1 || true
  case "$CREATED" in *'"Doubao/skills"'*) rmdir -- "$HOME/Doubao/skills" >/dev/null 2>&1 || true ;; esac
  case "$CREATED" in *'"Doubao"'*) rmdir -- "$HOME/Doubao" >/dev/null 2>&1 || true ;; esac
  echo "豆包本机技能：已移除。"
fi
rm -f -- "$APP_DIR/data/bot.pid" "$APP_DIR/data/onboarding-web.json" "$APP_DIR/data/runtime-ports.json"
dialog "已停止并清理。现在可以直接删掉这个文件夹。" note
exit 0
