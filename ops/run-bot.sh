#!/usr/bin/env bash
# Start the predicted-stocks live bot. Environment (CT_API_KEY, RACE_COMMIT8,
# optional STATE_DIR / DRY_RUN / POLL_INTERVAL_SEC) comes from the runtime env
# file kept outside the repo; never commit keys.
set -euo pipefail

ENTRY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNTIME_DIR="${PREDICTED_RUNTIME_DIR:-$HOME/workspace/makefun/predicted-stocks-runtime}"
ENV_FILE="$RUNTIME_DIR/env"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "run-bot: missing env file $ENV_FILE (needs CT_API_KEY and RACE_COMMIT8)" >&2
  exit 1
fi

set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a

: "${CT_API_KEY:?run-bot: CT_API_KEY not set in $ENV_FILE}"
: "${RACE_COMMIT8:?run-bot: RACE_COMMIT8 not set in $ENV_FILE}"
export STATE_DIR="${STATE_DIR:-$RUNTIME_DIR/state}"
mkdir -p "$STATE_DIR" "$RUNTIME_DIR/logs"

cd "$ENTRY_DIR"
exec node node/bot.mjs >>"$RUNTIME_DIR/logs/bot-stdout.log" 2>&1
