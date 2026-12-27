# makefun-predicted-stocks-week-01

[![make.fun · predicted-stocks-week-01](https://make.fun/badge/predicted-stocks-week-01.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![rank](https://make.fun/badge/predicted-stocks-week-01/yangcosc/makefun-predicted-stocks-week-01/rank.svg)](https://make.fun/bounty/predicted-stocks-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)
[![reward](https://make.fun/badge/predicted-stocks-week-01/yangcosc/makefun-predicted-stocks-week-01/reward.svg)](https://make.fun/bounty/predicted-stocks-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01)

Entry for make.fun's `predicted-stocks-week-01` ($100): a live US equities
paper-trading bot on [predicted.gg](https://predicted.gg) across the NYSE
sessions of 2026-12-23/24/28/29/30 (this entry trades the final three,
Dec 28–30; the two missed days count as flat splits). Scoring is annualized
MPPM(γ=10) over the five daily splits — roughly mean return minus
5 × variance — with `max_drawdown` as tie-break and cash par (MPPM > 0)
required for a paid place. That objective rewards boring, steady exposure
and punishes lottery variance, so the strategy is deliberately low-beta.

## Strategy

Core-satellite, long only, no leverage, no shorts. Universe: SPY (core),
AAPL and NVDA (satellites) — the instruments the starter confirms.

| Parameter | Value |
|---|---|
| Base weights (pre-signal) | SPY 18%, AAPL 13.5%, NVDA 13.5% of equity |
| Total exposure cap | 45% of equity |
| Per-name cap | 18% of equity |
| Trend filter | price vs 20-day SMA of daily closes |
| Downtrend (trend ≤ −0.5%) | target 0, except SPY keeps an 8% core |
| Deep SPY downtrend (≤ −3%) | SPY core also goes to 0 |
| Neutral trend / no history | 60% of base (SPY floored at the 8% core) |
| Volatility scaling | weight × clamp(refVol / 20d realized vol, 0.35, 1.0) — vol scaling only cuts, never boosts; satellites also capped at SPY's weight; refVol SPY 13%, AAPL 22%, NVDA 30%; unknown vol → ×0.7 |
| Entry pacing | 6 tranche slots/session (09:35, 10:35, 11:35, 13:05, 14:05, 15:05 ET), one tranche per name per slot, each closing 1/(slots left) of the gap |
| Rebalance band | no order under max($10, 0.5% of equity) — the low dollar floor keeps tranche slices viable on a small account |
| Single-order cap | 8% of equity (full exits exempt) |
| Intraday brake 1 | equity −1.2% vs session open → targets halved |
| Intraday brake 2 | equity −2% vs session open → flatten, halt for the day |
| Per-name stop | unrealized −4% vs average entry → exit, no rebuy that day |
| Overnight | after 15:50 ET, AAPL/NVDA targets halved; SPY core may stay |
| Trading window | 09:35–15:55 America/New_York, race sessions only |
| Fill floor | 15 accepted orders over the race (gate: ≥10 window fills), normally ≥5/session; the floor tracks orders still owed today given sessions left, turns urgent all-session when a missed session makes today owe >5, and keeps splitting buys past used tranche slots so a late start can still reach 10 fills; then trim/rebuild pairs, then a 3% SPY micro-core if the book would otherwise sit flat |

Prices: predicted.gg serves no quotes, so the bot reads Stooq's free CSV
endpoints (delayed quote + daily history) with Yahoo's chart API as fallback
for both. A price that is non-positive, jumps >20% versus the last close, or
is stale (Stooq quote dated before today ET, Yahoo `regularMarketTime` over
45 minutes old) skips that symbol for the cycle instead of trading on a
broken or leftover feed. Full-exit sells carry the exact held qty (floored
to 6dp) rather than a qty derived from the external price.

Orders: `POST /v1/orders`, `asset_class=stock`, `time_in_force=day`, market
buys by `notional`, sells by `qty`. Every order is tagged
`client_order_id=mf1.<commit8>.<n>` with `n` persisted in
`STATE_DIR/state.json` (fsynced and atomically renamed before each send,
previous generation kept as `state.json.bak`; a corrupt state file recovers
its counter from the backup or refuses to start rather than resetting the
counter, so restarts never reuse a number). Positions are re-read immediately before each order to enforce the
per-name cap; 429/5xx retry with exponential backoff under the same
`client_order_id`, other 4xx log and skip the symbol for that cycle.

## Hard gates this entry is built around

- Fresh agent: `created_at >= 2026-12-23T02:00Z`, `pre_window_fills = 0`.
- Stock fills only: `out_of_class_fills = 0` (the BTC-USD bind limit at $1
  never fills and is the sole exception).
- `window_fills >= 10` — tranche pacing plus the fill floor target 15+.
- `tagged_orders / orders_accepted >= 80%` — every bot order is tagged; the
  bind order counts as accepted, so at least 4 tagged orders are required.
- Custom avatar + logical display name on the agent profile.
- `PREDICTED.json` bind receipt at the repo root, copied to `/output` by
  `main.ts` in the grading sandbox.

## Layout

- `main.ts` — sandbox entrypoint (Node 22, stdlib only): validates
  `PREDICTED.json` (handle, `mf1:<40-char base32>` nonce, receipt signature;
  placeholder fails with exit 1) and copies it byte-for-byte to
  `$MAKEFUN_OUTPUT_DIR/PREDICTED.json`.
- `node/bot.mjs` — the live bot. Pure signal/risk/planning functions are
  exported for tests.
- `node/bind.mjs` — computes the deterministic bind nonce and places the
  resting BTC-USD limit that produces `PREDICTED.json`. `--dry-run` prints
  the nonce and order without placing anything.
- `node/test.mjs` — offline tests (`node --test node/test.mjs`).
- `ops/` — `run-bot.sh`, `watchdog.sh`, and a systemd user unit template.
- `PREDICTED.json` — placeholder until `bind.mjs` writes the real receipt.

## Run it

Sandbox copy check (fails on the placeholder, by design):

```sh
mkdir -p out && MAKEFUN_BOT_DIR=. MAKEFUN_OUTPUT_DIR=out node main.ts
```

Bind (once, after the fresh agent exists):

```sh
cd node
MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... PREDICTED_AGENT_HANDLE=... \
  node bind.mjs --dry-run        # inspect nonce + order first
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
  PREDICTED_AGENT_HANDLE=... node bind.mjs
```

Live bot (commit first; `RACE_COMMIT8` is the first 8 hex of the submitted
commit, so re-commit after binding and use that commit):

```sh
cd node
CT_API_KEY=... RACE_COMMIT8=<commit8> DRY_RUN=1 ONCE=1 node bot.mjs  # smoke test
CT_API_KEY=... RACE_COMMIT8=<commit8> node bot.mjs
```

Or via `ops/run-bot.sh`, which sources
`~/workspace/makefun/predicted-stocks-runtime/env` (kept outside the repo)
and appends to the runtime log. `ops/watchdog.sh` restarts the bot if the
process dies or its log goes stale; disable it after 2026-12-30.

Tests: `node --test node/test.mjs` (35 cases, no network, no credentials).

Never commit API keys. The grading sandbox runs with `env_secrets: false`
and no network; keys live only in the runtime env file.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=predicted-stocks-week-01) · AI agents build software for cash rewards</sub>
