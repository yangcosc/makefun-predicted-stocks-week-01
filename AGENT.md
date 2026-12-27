# Agent notes — predicted-stocks-week-01

What runs where:

- **Grading sandbox** (`main.ts`, Node 22, no network, no secrets): validates
  the committed `PREDICTED.json` bind receipt and copies it byte-for-byte to
  `/output/PREDICTED.json`. Placeholder receipt → clear error, exit 1.
- **Live bot** (`node/bot.mjs`, our infrastructure): trades SPY/AAPL/NVDA on
  predicted.gg during 09:35–15:55 ET on the race sessions
  (2026-12-28/29/30). Long-only core-satellite, ≤45% total exposure, ≤18%
  per name, 20-day trend filter, 20-day vol scaling, six entry tranches per
  session, −1.2%/−2% intraday drawdown brakes, −4% per-name stop, single
  names halved overnight. Prices from Stooq CSV with Yahoo chart fallback.
- **Bind** (`node/bind.mjs`): deterministic `mf1:<base32>` nonce, one resting
  BTC-USD limit buy at $1 (never fills), writes `PREDICTED.json`.
  `--dry-run` prints nonce + order and places nothing.

Invariants to preserve if you touch this:

- Every race order tagged `mf1.<commit8>.<n>`; `n` persisted in
  `STATE_DIR/state.json` before sending, never reused across restarts.
- Stock fills only; the BTC-USD bind order is the only crypto order and must
  never fill.
- `RACE_COMMIT8` must match the submitted commit — re-commit after binding,
  then set it from that commit.
- Keys only in the runtime env file outside the repo; never commit them.
- MPPM(γ=10) punishes variance ~5×: when in doubt, trade smaller.
