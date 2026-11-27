#!/usr/bin/env bash
set -euo pipefail

# 使用 -- 和双引号，完整兼容含空格、中文与中文括号的解压目录路径
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" && pwd)"

# 程序文件可能就在本目录（源码仓库），也可能在发布包的子文件夹里（根目录只放启动、卸载和使用说明）
APP_DIR="$SCRIPT_DIR"
if [ ! -f "$APP_DIR/bin/feishu-harness-bot.mjs" ]; then
  for d in "$SCRIPT_DIR"/*/; do
    if [ -f "${d}bin/feishu-harness-bot.mjs" ]; then
      APP_DIR="$(cd -- "$d" && pwd)"
      break
    fi
  done
fi
cd -- "$APP_DIR"

# 首次在 macOS 访达解压后自动移除浏览器下载遗留的隔离属性，防止 Gatekeeper 拦截后续脚本或本地组件
if [ "$(uname -s 2>/dev/null || true)" = "Darwin" ] && command -v xattr >/dev/null 2>&1; then
  xattr -dr com.apple.quarantine "$SCRIPT_DIR" >/dev/null 2>&1 || true
fi

NODE_DOWNLOAD_URL="https://nodejs.org/zh-cn/download"
MIN_NODE_MAJOR=22

# macOS Finder 双击打开 .command 时常缺少 Homebrew / nvm / volta / fnm 以及常见 AI CLI 的 PATH，主动补齐常见位置
prepend_path_if_dir() {
  local dir="$1"
  if [ -d "$dir" ]; then
    case ":$PATH:" in
      *":$dir:"*) ;;
      *) PATH="$dir:$PATH" ;;
    esac
  fi
}

prepend_path_if_dir "/opt/homebrew/bin"
prepend_path_if_dir "/usr/local/bin"
prepend_path_if_dir "$HOME/.volta/bin"
prepend_path_if_dir "$HOME/.fnm/current/bin"
prepend_path_if_dir "$HOME/.fnm/aliases/default/bin"
prepend_path_if_dir "$HOME/.asdf/shims"
prepend_path_if_dir "$HOME/.local/share/mise/shims"
prepend_path_if_dir "$HOME/.local/bin"
prepend_path_if_dir "$HOME/.opencode/bin"
prepend_path_if_dir "$HOME/.bun/bin"
prepend_path_if_dir "$HOME/Library/pnpm"
prepend_path_if_dir "$HOME/.npm-global/bin"
prepend_path_if_dir "/Applications/Antigravity.app/Contents/Resources/app/bin"

if [ -d "$HOME/.nvm/versions/node" ]; then
  LATEST_NVM_BIN="$(ls -d "$HOME/.nvm/versions/node"/v*/bin 2>/dev/null | sort -V | tail -n 1 || true)"
  if [ -n "$LATEST_NVM_BIN" ]; then
    prepend_path_if_dir "$LATEST_NVM_BIN"
  fi
fi

export PATH

show_missing_node_dialog() {
  local message="未检测到 Node.js ${MIN_NODE_MAJOR} 及以上版本，请先安装或升级 Node.js 后再双击打开。是否现在打开 Node.js 官网下载页？"
  if command -v osascript >/dev/null 2>&1; then
    local choice
    choice="$(osascript -e 'on run argv' \
      -e 'button returned of (display dialog (item 1 of argv) with title "飞书 AI 助手" buttons {"稍后再说", "打开下载页"} default button "打开下载页" with icon caution)' \
      -e 'end run' -- "$message" 2>/dev/null || true)"
    if [ "$choice" = "打开下载页" ]; then
      open "$NODE_DOWNLOAD_URL" >/dev/null 2>&1 || true
    fi
  else
    printf '%s\n%s\n' "$message" "$NODE_DOWNLOAD_URL"
  fi
}

show_error_dialog() {
  local detail="$1"
  local message="启动飞书助手失败，请检查网络连接或查看日志：${detail}"
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' \
      -e 'display dialog (item 1 of argv) with title "飞书 AI 助手" buttons {"知道了"} default button "知道了" with icon stop' \
      -e 'end run' -- "$message" >/dev/null 2>&1 || true
  fi
}

if [ ! -f "$APP_DIR/package.json" ] || [ ! -f "$APP_DIR/bin/feishu-harness-bot.mjs" ]; then
  show_error_dialog "请先完整解压压缩包到普通文件夹后再双击运行。"
  exit 1
fi

NODE_BIN="$(command -v node || true)"
NODE_MAJOR=0
if [ -n "$NODE_BIN" ]; then
  NODE_MAJOR="$("$NODE_BIN" -p "Number(process.versions.node.split('.')[0])" 2>/dev/null || echo 0)"
fi

if [ -z "$NODE_BIN" ] || [ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ]; then
  show_missing_node_dialog
  exit 1
fi

mkdir -p -- "$APP_DIR/logs"
LOG_FILE="$APP_DIR/logs/bootstrap.log"

if [ ! -f "$APP_DIR/node_modules/@larksuiteoapi/node-sdk/package.json" ]; then
  echo "首次启动正在准备运行环境，将立即用默认浏览器打开进度页，完成后自动切入配置页。"
fi

UNBOX_SCRIPT="$APP_DIR/src/onboarding/unbox-bootstrap.mjs"
FALLBACK_SCRIPT="$APP_DIR/bin/feishu-harness-bot.mjs"

if [ -f "$UNBOX_SCRIPT" ]; then
  if "$NODE_BIN" "$UNBOX_SCRIPT" --open-browser --log-file "$LOG_FILE" >>"$LOG_FILE" 2>&1; then
    echo "飞书 AI 助手配置页已在默认浏览器打开，你可以关闭本窗口。"
    exit 0
  else
    echo "启动失败，详情见日志：$LOG_FILE"
    cat -- "$LOG_FILE" || true
    show_error_dialog "$LOG_FILE"
    exit 1
  fi
else
  if "$NODE_BIN" "$FALLBACK_SCRIPT" >"$LOG_FILE" 2>&1; then
    echo "飞书 AI 助手配置页已在默认浏览器打开，你可以关闭本窗口。"
    exit 0
  else
    echo "启动失败，详情见日志：$LOG_FILE"
    cat -- "$LOG_FILE" || true
    show_error_dialog "$LOG_FILE"
    exit 1
  fi
fi
