#!/bin/zsh
# P38.8 主动消息兜底循环：在 LaunchAgent 无法从 SSH 会话加载时，继续触发早报、晚报和提醒。

set -euo pipefail

PROJECT_ROOT="${PROACTIVE_PROJECT_ROOT:-${0:A:h:h}}"

# 读取 Mac mini 本地配置；该文件不提交，用来放微信 target/account、早晚报时间等本机值。
if [ -f "$PROJECT_ROOT/.env.proactive" ]; then
  set -a
  source "$PROJECT_ROOT/.env.proactive"
  set +a
fi

export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

PROACTIVE_LOOP_MODES="${PROACTIVE_LOOP_MODES:-morning,evening,reminder}"
PROACTIVE_MORNING_TIME="${PROACTIVE_MORNING_TIME:-08:30}"
PROACTIVE_EVENING_TIME="${PROACTIVE_EVENING_TIME:-20:30}"
PROACTIVE_LOOP_INTERVAL_SECONDS="${PROACTIVE_LOOP_INTERVAL_SECONDS:-60}"
PROACTIVE_LOOP_WINDOW_MINUTES="${PROACTIVE_LOOP_WINDOW_MINUTES:-10}"
PROACTIVE_LOOP_STAMP_DIR="${PROACTIVE_LOOP_STAMP_DIR:-$PROJECT_ROOT/state/proactive-loop}"

mkdir -p "$PROJECT_ROOT/logs" "$PROACTIVE_LOOP_STAMP_DIR"
cd "$PROJECT_ROOT"

# 判断某个模式是否在本次循环配置里启用。
mode_enabled() {
  local mode="$1"
  [[ ",$PROACTIVE_LOOP_MODES," == *",$mode,"* ]]
}

# 把 HH:MM 转成当天分钟数，用来做早晚报窗口判断。
time_to_minutes() {
  local value="$1"
  local hour="${value%%:*}"
  local minute="${value##*:}"
  echo $((10#$hour * 60 + 10#$minute))
}

# 判断当前时间是否落在目标时间后的窗口内，避免循环启动晚一分钟就错过。
within_window() {
  local target_time="$1"
  local current_minutes
  local target_minutes
  local diff_minutes
  current_minutes="$(time_to_minutes "$(date +%H:%M)")"
  target_minutes="$(time_to_minutes "$target_time")"
  diff_minutes=$((current_minutes - target_minutes))
  [ "$diff_minutes" -ge 0 ] && [ "$diff_minutes" -lt "$PROACTIVE_LOOP_WINDOW_MINUTES" ]
}

# 调用单次 runner；真正的发送门禁仍由 run-proactive-launchagent.sh 控制。
run_mode() {
  local mode="$1"
  if [ "$mode" != "reminder" ]; then
    echo "$(date -Iseconds) proactive loop running $mode"
  fi
  WECHAT_REMINDER_QUIET_IDLE=1 PROACTIVE_RUNTIME_SKIP_DOCTOR=1 "$PROJECT_ROOT/scripts/run-proactive-launchagent.sh" "$mode"
}

# 早晚报每天只在时间窗口内成功触发一次；失败时保留重试机会。
run_scheduled_mode() {
  local mode="$1"
  local target_time="$2"
  local stamp_file="$PROACTIVE_LOOP_STAMP_DIR/$mode-$(date +%Y-%m-%d).ok"

  if ! mode_enabled "$mode"; then
    return 0
  fi
  if ! within_window "$target_time"; then
    return 0
  fi
  if [ -f "$stamp_file" ]; then
    return 0
  fi

  if run_mode "$mode"; then
    touch "$stamp_file"
  else
    echo "$(date -Iseconds) proactive loop failed $mode"
  fi
}

echo "$(date -Iseconds) proactive loop started: modes=$PROACTIVE_LOOP_MODES morning=$PROACTIVE_MORNING_TIME evening=$PROACTIVE_EVENING_TIME interval=${PROACTIVE_LOOP_INTERVAL_SECONDS}s"

while true; do
  if mode_enabled "reminder"; then
    run_mode "reminder" || echo "$(date -Iseconds) proactive loop failed reminder"
  fi

  run_scheduled_mode "morning" "$PROACTIVE_MORNING_TIME"
  run_scheduled_mode "evening" "$PROACTIVE_EVENING_TIME"

  sleep "$PROACTIVE_LOOP_INTERVAL_SECONDS"
done
