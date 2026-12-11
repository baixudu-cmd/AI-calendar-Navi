#!/bin/zsh
# 主动消息定时任务 runner：设置运行门禁，优先执行编译后的现有 CLI。

set -euo pipefail

PROJECT_ROOT="${PROACTIVE_PROJECT_ROOT:-${0:A:h:h}}"
MODE="${1:-morning}"

# 读取 Mac mini 本地配置；该文件不提交，用来放微信 target/account 等本机值。
if [ -f "$PROJECT_ROOT/.env.proactive" ]; then
  set -a
  source "$PROJECT_ROOT/.env.proactive"
  set +a
fi

# 校验模式，避免 LaunchAgent 配错后跑到未知分支。
case "$MODE" in
  morning|evening|reminder)
    ;;
  *)
    echo "未知主动消息模式：$MODE"
    exit 1
    ;;
esac

mkdir -p "$PROJECT_ROOT/state" "$PROJECT_ROOT/logs"

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export PROACTIVE_MODE="$MODE"
export LIVE_PROACTIVE_ENABLE_REAL_READ=1
export PROACTIVE_DELIVERY_MODE=wechat
export LIVE_PROACTIVE_ENABLE_WECHAT_SEND=1
export PROACTIVE_COMMIT=1
export PROACTIVE_STATE_FILE="${PROACTIVE_STATE_FILE:-$PROJECT_ROOT/state/proactive-sent.json}"
export PROACTIVE_SEED_FILE="${PROACTIVE_SEED_FILE:-$PROJECT_ROOT/state/seed-lite.json}"
export WECHAT_REMINDER_STATE_FILE="${WECHAT_REMINDER_STATE_FILE:-$PROJECT_ROOT/state/wechat-reminders.json}"
export PROACTIVE_OPENCLAW_PATH="${PROACTIVE_OPENCLAW_PATH:-$HOME/.openclaw/bin/openclaw}"

if [ "$MODE" = "reminder" ]; then
  export PROACTIVE_REMINDER_LEAD_MINUTES="${PROACTIVE_REMINDER_LEAD_MINUTES:-45}"
fi

if [ -z "${PROACTIVE_WECHAT_TARGET:-}" ] || [ -z "${PROACTIVE_WECHAT_ACCOUNT_ID:-}" ]; then
  echo "缺少 PROACTIVE_WECHAT_TARGET 或 PROACTIVE_WECHAT_ACCOUNT_ID，不能真实发送微信。"
  exit 1
fi

cd "$PROJECT_ROOT"
NODE_BIN="${PROACTIVE_NODE_PATH:-node}"

# 按入口选择编译文件或开发源码；已存在的编译入口失败时不重跑，避免重复发送。
prepare_cli() {
  local entry="$1"
  if [ -f "dist/runtime/live/$entry.js" ]; then
    CLI_ARGS=("dist/runtime/live/$entry.js")
  else
    CLI_ARGS=(--import tsx "src/live/$entry.ts")
  fi
}

if [ "${PROACTIVE_RUNTIME_SKIP_DOCTOR:-0}" != "1" ]; then
  prepare_cli proactive-runtime-doctor-cli
  PROACTIVE_RUNTIME_ENABLE_LIVE=1 "$NODE_BIN" "${CLI_ARGS[@]}"
fi

if [ "$MODE" = "reminder" ]; then
  prepare_cli wechat-reminder-dispatcher-cli
else
  prepare_cli proactive-briefing-cli
fi

# 直接交给 CLI，保留标准输出、错误输出和退出码，不强制终止发送中的任务。
exec "$NODE_BIN" "${CLI_ARGS[@]}"
