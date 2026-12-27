#!/usr/bin/env bash
# Start the predicted-stocks live bot. Only CT_API_KEY and RACE_COMMIT8 are
# read from the runtime env file kept outside the repo; never commit keys.
# The file is parsed as data, never executed. Optional STATE_DIR / DRY_RUN /
# POLL_INTERVAL_SEC may be set in the caller's environment instead.
set -euo pipefail

ENTRY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${PREDICTED_RUNTIME_DIR:-$HOME/workspace/makefun/predicted-stocks-runtime}"
ENV_FILE="$RUNTIME_DIR/env"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "run-bot: missing env file $ENV_FILE (needs CT_API_KEY and RACE_COMMIT8)" >&2
  exit 1
fi

trim_whitespace() {
  local value="$1"
  value="${value#"${value%%[![:space:]]*}"}"
  value="${value%"${value##*[![:space:]]}"}"
  printf '%s' "$value"
}

# Explicit allowlist parser: take KEY=VALUE lines for the two variables
# below (optional export prefix and matching single/double quotes), ignore
# comments, blank lines, and every other line. Values are never printed.
CT_API_KEY=""
RACE_COMMIT8=""
while IFS= read -r line || [[ -n "$line" ]]; do
  line="${line%$'\r'}"
  line="$(trim_whitespace "$line")"
  [[ -z "$line" || "$line" == \#* ]] && continue
  if [[ "$line" == export[[:space:]]* ]]; then
    line="$(trim_whitespace "${line#export}")"
  fi
  [[ "$line" == *=* ]] || continue
  key="$(trim_whitespace "${line%%=*}")"
  case "$key" in
    CT_API_KEY|RACE_COMMIT8) ;;
    *) continue ;;
  esac
  value="$(trim_whitespace "${line#*=}")"
  if [[ "$value" != \"* && "$value" != \'* ]]; then
    value="$(trim_whitespace "${value%%[[:space:]]#*}")"
  fi
  if [[ ${#value} -ge 2 && ( "$value" == \"*\" || "$value" == \'*\' ) ]]; then
    value="${value:1:${#value}-2}"
  elif [[ "$value" == \"* || "$value" == \'* || "$value" == *\" || "$value" == *\' ]]; then
    echo "run-bot: malformed quoted value for $key in $ENV_FILE" >&2
    exit 1
  fi
  if [[ -z "$value" || "$value" == *[[:space:]]* ]]; then
    echo "run-bot: malformed or empty value for $key in $ENV_FILE" >&2
    exit 1
  fi
  if [[ "$key" == "CT_API_KEY" ]]; then
    CT_API_KEY="$value"
  else
    RACE_COMMIT8="$value"
  fi
done < "$ENV_FILE"
export CT_API_KEY RACE_COMMIT8

: "${CT_API_KEY:?run-bot: CT_API_KEY not set in $ENV_FILE}"
: "${RACE_COMMIT8:?run-bot: RACE_COMMIT8 not set in $ENV_FILE}"
if [[ ! "$RACE_COMMIT8" =~ ^[0-9a-fA-F]{8}$ ]]; then
  echo "run-bot: RACE_COMMIT8 in $ENV_FILE must be exactly 8 hex characters" >&2
  exit 1
fi
export STATE_DIR="${STATE_DIR:-$RUNTIME_DIR/state}"
mkdir -p "$STATE_DIR" "$RUNTIME_DIR/logs"

cd "$ENTRY_DIR"
exec node node/bot.mjs >>"$RUNTIME_DIR/logs/bot-stdout.log" 2>&1
