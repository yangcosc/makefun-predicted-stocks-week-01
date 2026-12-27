#!/usr/bin/env bash
# Restart the bot if its process is gone or its log has gone stale.
# Intended for cron/systemd-timer during the race sessions only
# (2026-12-28..30); disable it after the deadline so it does not resurrect
# the bot post-race. The bot logs every poll cycle (default 120s), so a
# 15-minute-old log means it is wedged or dead.
set -uo pipefail

ENTRY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${PREDICTED_RUNTIME_DIR:-$HOME/workspace/makefun/predicted-stocks-runtime}"
STATE_DIR="${STATE_DIR:-$RUNTIME_DIR/state}"
PID_FILE="$STATE_DIR/bot.pid"
LOG_FILE="$STATE_DIR/bot.log"
STALE_SEC="${WATCHDOG_STALE_SEC:-900}"

alive=0
if [[ -f "$PID_FILE" ]]; then
  pid="$(cat "$PID_FILE" 2>/dev/null || true)"
  if [[ -n "${pid:-}" ]] && kill -0 "$pid" 2>/dev/null; then
    alive=1
  fi
fi

fresh=0
if [[ -f "$LOG_FILE" ]]; then
  now="$(date +%s)"
  mtime="$(stat -c %Y "$LOG_FILE" 2>/dev/null || echo 0)"
  if (( now - mtime < STALE_SEC )); then
    fresh=1
  fi
fi

if (( alive == 1 && fresh == 1 )); then
  echo "watchdog: bot healthy (pid ${pid:-?}, log fresh)"
  exit 0
fi

echo "watchdog: bot unhealthy (alive=$alive fresh=$fresh); restarting" >&2
if (( alive == 1 )); then
  kill "$pid" 2>/dev/null || true
  sleep 2
  kill -9 "$pid" 2>/dev/null || true
fi
mkdir -p "$STATE_DIR" "$RUNTIME_DIR/logs"
nohup "$ENTRY_DIR/ops/run-bot.sh" >/dev/null 2>&1 &
echo "watchdog: restarted via run-bot.sh (launcher pid $!)"
