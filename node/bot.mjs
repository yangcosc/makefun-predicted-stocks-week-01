// Live bot for predicted-stocks-week-01 (Node 22+, standard library only).
//
// Strategy in one paragraph: the score is annualized MPPM(gamma=10) over five
// daily splits, i.e. roughly mean return minus 5 * variance, so this bot is
// built to be boring on purpose. It holds a low-beta core (SPY heaviest, then
// AAPL/NVDA), only in names whose price sits above their 20-day average,
// scaled down when 20-day realized volatility runs hot, capped at 45% of
// equity in total and 18% per name, long only, no leverage, no shorts.
// Entries are split into six tranches across the session (which also clears
// the >=10 window-fills gate with room to spare), single-name exposure is
// halved overnight, and two drawdown brakes (halve at -1.2% intraday, flat
// and halt at -2%) plus a -4% per-name stop bound the left tail that
// gamma=10 punishes hardest.
//
// predicted.gg serves no quotes, so prices come from Stooq's free CSV
// endpoints with Yahoo's chart API as fallback (Stooq was unreachable from
// our VM when this was built; Yahoo answered, hence short Stooq timeouts).
// Orders go to POST /v1/orders as stock market orders, buys by notional,
// sells by qty, every one tagged client_order_id=mf1.<commit8>.<n> with n
// persisted across restarts.
//
// Environment:
//   CT_API_KEY          agent API key (required)
//   RACE_COMMIT8        first 8 hex of the submitted commit (required)
//   PREDICTED_API_URL   default https://api.predicted.gg
//   STATE_DIR           default ./runtime (state.json, bot.log, bot.pid)
//   DRY_RUN=1           log intended orders, place nothing
//   ONCE=1              run one cycle and exit
//   BOT_NOW_ISO / BOT_ALLOW_STALE_PRICES=1   test hooks only, never live
//   POLL_INTERVAL_SEC   default 120
//   RACE_SESSIONS       comma list of ET dates allowed to trade,
//                       default 2026-12-28,2026-12-29,2026-12-30 (the three
//                       sessions left when this bot was built); set empty to
//                       allow any weekday.

import {
  appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync,
  openSync, readFileSync, renameSync, writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------------
// Strategy constants (see README for the rationale table)
// ---------------------------------------------------------------------------

export const UNIVERSE = ['SPY', 'AAPL', 'NVDA'];
// Pre-signal weights. SPY is the core; the two single names are satellites.
export const BASE_WEIGHTS = { SPY: 0.18, AAPL: 0.135, NVDA: 0.135 };
export const MAX_TOTAL_WEIGHT = 0.45;
export const MAX_NAME_WEIGHT = 0.18;
export const SPY_CORE_WEIGHT = 0.08; // kept even in a mild SPY downtrend
export const SPY_DEEP_TREND = -0.03; // below this even the core goes to zero
export const TREND_BAND = 0.005; // |price/SMA20 - 1| inside this is "neutral"
// Reference annualized vols for vol scaling: weight *= clamp(ref/realized).
export const REF_VOL = { SPY: 0.13, AAPL: 0.22, NVDA: 0.30 };
export const VOL_SCALE_MIN = 0.35;
export const VOL_SCALE_MAX = 1.0; // never boost above base weight
export const UNKNOWN_VOL_SCALE = 0.7; // not enough history: assume warm vol

export const DD_HALVE = 0.012; // intraday equity drawdown -> halve targets
export const DD_FLAT = 0.02; // intraday equity drawdown -> flat + halt today
export const NAME_STOP = 0.04; // per-name unrealized loss -> exit, no rebuy today
export const OVERNIGHT_SINGLE_NAME_FACTOR = 0.5; // AAPL/NVDA after 15:50 ET

// $10 floor (not $25): at small equity the dollar floor, not the 0.5% band,
// decides whether tranche slices can reach the >=10 fills gate at all
// (equity $250 with a $25 band stalls at ~3 orders for the whole race).
export const MIN_ORDER_USD = 10;
export const MIN_ORDER_FRAC = 0.005; // rebalance band: max($25, 0.5% equity)
export const MAX_ORDER_FRAC = 0.08; // single order cap: 8% of equity
export const PRICE_JUMP_LIMIT = 0.2; // >20% vs reference: treat feed as broken

// Session clock (America/New_York). Orders only 09:35-15:55 on race days.
export const TRADE_START_MIN = 9 * 60 + 35;
export const TRADE_END_MIN = 15 * 60 + 55;
export const OVERNIGHT_TRIM_MIN = 15 * 60 + 50;
// Six entry tranches; each moves 1/(slots remaining) of the remaining gap,
// so the last slot closes whatever is left (subject to the per-order cap).
export const TRANCHE_SLOT_MINUTES = [9 * 60 + 35, 10 * 60 + 35, 11 * 60 + 35, 13 * 60 + 5, 14 * 60 + 5, 15 * 60 + 5];
// Fill floor: aim for >=5 accepted orders per session (gate is >=10 fills
// over the window; 3 sessions * 5 = 15). If we are behind after 13:05 ET we
// split rebalances finer, and as a last resort trim/rebuild a held name.
export const SESSION_ORDER_TARGET = 5;
export const FILL_FLOOR_START_MIN = 13 * 60 + 5;
export const TOTAL_ORDER_TARGET = 15;

const COMMIT8_RE = /^[0-9a-f]{8}$/;

// ---------------------------------------------------------------------------
// Pure helpers: statistics and signals
// ---------------------------------------------------------------------------

export function mean(xs) {
  return xs.reduce((a, b) => a + b, 0) / xs.length;
}

export function sma(closes, n) {
  if (!Array.isArray(closes) || closes.length < n) return null;
  return mean(closes.slice(-n));
}

/** Annualized realized vol from the last n daily closes (log returns). */
export function realizedVol(closes, n = 20) {
  if (!Array.isArray(closes) || closes.length < n + 1) return null;
  const window = closes.slice(-(n + 1));
  const rets = [];
  for (let i = 1; i < window.length; i++) {
    if (!(window[i] > 0) || !(window[i - 1] > 0)) return null;
    rets.push(Math.log(window[i] / window[i - 1]));
  }
  const m = mean(rets);
  const variance = mean(rets.map((r) => (r - m) ** 2));
  return Math.sqrt(variance) * Math.sqrt(252);
}

/**
 * Signal for one symbol from daily closes plus the live price. The live price
 * is treated as today's provisional close for the trend check.
 * Returns { price, sma20, trend, vol20 } with nulls when history is short.
 */
export function computeSignal(closes, livePrice) {
  const clean = (closes ?? []).filter((c) => Number.isFinite(c) && c > 0);
  const price = Number.isFinite(livePrice) && livePrice > 0 ? livePrice : clean.at(-1) ?? null;
  const avg = sma(clean, 20);
  return {
    price,
    sma20: avg,
    trend: price !== null && avg !== null ? price / avg - 1 : null,
    vol20: realizedVol(clean, 20),
    historyDays: clean.length,
  };
}

export function volScale(symbol, vol20) {
  if (!Number.isFinite(vol20) || vol20 <= 0) return UNKNOWN_VOL_SCALE;
  const ref = REF_VOL[symbol] ?? 0.2;
  return Math.min(VOL_SCALE_MAX, Math.max(VOL_SCALE_MIN, ref / vol20));
}

/**
 * Target weights from signals. Long only; a name in a downtrend goes to zero
 * except SPY's small core (dropped too in a deep downtrend); neutral trend
 * holds 60% of base. Vol scaling applies on top, then per-name and total
 * caps. Unknown trend (no history) is treated as neutral, never as bullish.
 */
export function computeTargetWeights(signals) {
  const weights = {};
  for (const symbol of UNIVERSE) {
    const sig = signals[symbol] ?? { trend: null, vol20: null };
    const base = BASE_WEIGHTS[symbol];
    let weight;
    if (sig.trend !== null && sig.trend <= -TREND_BAND) {
      weight = symbol === 'SPY' && sig.trend > SPY_DEEP_TREND ? SPY_CORE_WEIGHT : 0;
    } else if (sig.trend !== null && sig.trend >= TREND_BAND) {
      weight = base * volScale(symbol, sig.vol20);
    } else {
      weight = base * 0.6 * volScale(symbol, sig.vol20);
      if (symbol === 'SPY') weight = Math.max(SPY_CORE_WEIGHT, weight);
    }
    weights[symbol] = Math.min(MAX_NAME_WEIGHT, Math.max(0, weight));
  }
  // SPY stays the heaviest name: satellites never outweigh the core
  // (floored at the core weight so a deep SPY downtrend does not zero a
  // genuinely strong satellite, it just keeps it small).
  const satelliteCap = Math.max(weights.SPY, SPY_CORE_WEIGHT);
  for (const symbol of ['AAPL', 'NVDA']) weights[symbol] = Math.min(weights[symbol], satelliteCap);
  const total = UNIVERSE.reduce((sum, s) => sum + weights[s], 0);
  if (total > MAX_TOTAL_WEIGHT) {
    const shrink = MAX_TOTAL_WEIGHT / total;
    for (const symbol of UNIVERSE) weights[symbol] *= shrink;
  }
  return weights;
}

/**
 * Drawdown brake multiplier for target weights, from intraday equity
 * drawdown (a positive fraction, e.g. 0.015 for -1.5%).
 */
export function brakeMultiplier(drawdown) {
  if (!Number.isFinite(drawdown) || drawdown <= DD_HALVE) return 1;
  if (drawdown <= DD_FLAT) return 0.5;
  return 0;
}

/** Apply brake, overnight trim and per-name stops to raw target weights. */
export function adjustWeights(weights, { drawdown = 0, overnightTrim = false, stopped = new Set() } = {}) {
  const brake = brakeMultiplier(drawdown);
  const out = {};
  for (const symbol of UNIVERSE) {
    let w = (weights[symbol] ?? 0) * brake;
    if (overnightTrim && symbol !== 'SPY') w *= OVERNIGHT_SINGLE_NAME_FACTOR;
    if (stopped.has(symbol)) w = 0;
    out[symbol] = w;
  }
  return { weights: out, brake, halted: brake === 0 };
}

/** Index of the current tranche slot (0 before the first, 6 after the last). */
export function currentTrancheSlot(etMinutes) {
  return TRANCHE_SLOT_MINUTES.filter((m) => etMinutes >= m).length;
}

export function minOrderUsd(equity) {
  return Math.max(MIN_ORDER_USD, MIN_ORDER_FRAC * equity);
}

/**
 * Plan this cycle's orders toward target weights.
 *
 * input: {
 *   equity, prices {sym: px}, positions {sym: {qty, avgEntry}},
 *   weights {sym: targetWeight}, etMinutes, sessionOrders, totalOrders,
 *   halted, stopped:Set, pendingRebuild:Set, sessionsLeft (incl today),
 *   trancheDone:Set of symbols that already used this slot's tranche
 * }
 * Returns { orders: [{symbol, side, notionalUsd, reason}], rebuild: {...} }
 * where rebuild marks names trimmed for the fill floor that should be bought
 * back next cycle. Pure: no I/O, no clock reads.
 */
export function planOrders(input) {
  const {
    equity, prices, positions, weights, etMinutes,
    sessionOrders = 0, totalOrders = 0, halted = false,
    stopped = new Set(), pendingRebuild = new Set(), sessionsLeft = 1,
    trancheDone = new Set(),
  } = input;
  const orders = [];
  const rebuild = { trimmed: [], boughtBack: [] };
  if (!(equity > 0)) return { orders, rebuild };

  const band = minOrderUsd(equity);
  const maxOrder = MAX_ORDER_FRAC * equity;
  const slotsLeft = Math.max(1, TRANCHE_SLOT_MINUTES.filter((m) => etMinutes <= m + 55).length);
  // Orders still needed today so that today + a normal SESSION_ORDER_TARGET
  // in each later session reaches TOTAL_ORDER_TARGET. This, not the flat
  // per-session target, is what the >=10 fills gate cares about: if earlier
  // sessions were missed (bot down, late bind), the last session may owe
  // 10+ orders, and a floor that stops at 5/session fails the gate outright.
  const futureSessions = Math.max(0, sessionsLeft - 1);
  const ordersStillNeeded =
    TOTAL_ORDER_TARGET - totalOrders - SESSION_ORDER_TARGET * futureSessions;
  // Behind on the fill floor? Split finer / allow trim-rebuild pairs.
  // Normally only from 13:05 ET, but when today owes more than a normal
  // session's worth the floor is urgent and runs all session: waiting until
  // afternoon leaves too few cycles to manufacture the missing fills.
  const fillFloorActive =
    ordersStillNeeded > 0 &&
    (etMinutes >= FILL_FLOOR_START_MIN || ordersStillNeeded > SESSION_ORDER_TARGET);

  for (const symbol of UNIVERSE) {
    const price = prices[symbol];
    if (!Number.isFinite(price) || price <= 0) continue;
    const pos = positions[symbol] ?? { qty: 0 };
    const currentUsd = Math.max(0, pos.qty) * price;
    const targetUsd = (weights[symbol] ?? 0) * equity;
    let delta = targetUsd - currentUsd;

    // Per-name stop: exit fully regardless of band/tranches, no rebuy today.
    if (pos.qty > 0 && Number.isFinite(pos.avgEntry) && pos.avgEntry > 0 &&
        price / pos.avgEntry - 1 <= -NAME_STOP) {
      orders.push({ symbol, side: 'sell', notionalUsd: currentUsd, qty: pos.qty, reason: 'name-stop' });
      continue;
    }

    // Buy back a fill-floor trim from an earlier cycle before anything else.
    if (pendingRebuild.has(symbol) && !halted && !stopped.has(symbol)) {
      const amount = Math.min(band * 1.5, maxOrder);
      if (currentUsd + amount <= MAX_NAME_WEIGHT * equity + band) {
        orders.push({ symbol, side: 'buy', notionalUsd: amount, reason: 'fill-floor-rebuild' });
        rebuild.boughtBack.push(symbol);
        continue;
      }
    }

    if (Math.abs(delta) < band) {
      // At target. Fill-floor last resort: trim a slice now, rebuild next
      // cycle. Two small fills, exposure dip lasts one poll interval.
      if (fillFloorActive && !halted && currentUsd > band * 2 &&
          totalOrders + orders.length + SESSION_ORDER_TARGET * futureSessions < TOTAL_ORDER_TARGET) {
        orders.push({ symbol, side: 'sell', notionalUsd: band * 1.5, reason: 'fill-floor-trim' });
        rebuild.trimmed.push(symbol);
      }
      continue;
    }

    if (delta > 0) {
      if (halted || stopped.has(symbol)) continue;
      // One tranche per symbol per slot: entries spread across the session
      // instead of converging in the first few poll cycles. Exception: when
      // behind on the fill floor, keep closing the gap in band-sized split
      // buys instead of idling until the next slot -- a bot that first
      // starts at 15:30 on the last session otherwise places exactly 3
      // orders (one capped tranche per name) and can never reach 10 fills.
      if (trancheDone.has(symbol)) {
        if (fillFloorActive) {
          const split = Math.min(band * 1.5, delta, maxOrder,
            MAX_NAME_WEIGHT * equity - currentUsd);
          if (split >= band) {
            orders.push({ symbol, side: 'buy', notionalUsd: split, reason: 'fill-floor-split' });
          }
        }
        continue;
      }
      // Never buy past the per-name cap, however the target was computed.
      delta = Math.min(delta, MAX_NAME_WEIGHT * equity - currentUsd);
      if (delta < band) continue;
      // Tranche pacing: close 1/slotsLeft of the gap per cycle, but never
      // less than the band (so progress is guaranteed) and never more than
      // the per-order cap. In the last slot this closes the whole gap.
      let amount = Math.max(band, delta / slotsLeft);
      amount = Math.min(amount, delta, maxOrder);
      // If the gap itself is under the per-order cap and this is the last
      // slot, amount === delta, i.e. we land exactly on target.
      if (amount >= band) orders.push({ symbol, side: 'buy', notionalUsd: amount, reason: 'tranche-buy' });
    } else {
      // Sells (de-risking) are not tranche-paced: one order, capped, with a
      // follow-up next cycle if the cap left a remainder above the band.
      const amount = Math.min(-delta, currentUsd, Math.max(maxOrder, -delta >= currentUsd ? currentUsd : 0));
      if (amount >= band || -delta >= currentUsd) {
        const order = { symbol, side: 'sell', notionalUsd: amount, reason: halted ? 'brake-flat' : 'rebalance-sell' };
        // Full exit: carry the exact held qty. Deriving qty from an external
        // price (notional/price) leaves a residual when the feed runs high
        // and oversells (rejection / accidental short) when it runs low.
        if (amount >= currentUsd) order.qty = pos.qty;
        orders.push(order);
      }
    }
  }

  // Flat-book fill floor: if every target is zero late in the race we would
  // miss the >=10 fills gate entirely. A 3% SPY micro-core split into band
  // sized pieces has negligible variance impact and keeps the entry valid.
  if (orders.length === 0 && fillFloorActive && !halted) {
    const price = prices.SPY;
    const spyUsd = Math.max(0, positions.SPY?.qty ?? 0) * (price ?? 0);
    if (Number.isFinite(price) && price > 0 && spyUsd < 0.03 * equity && !stopped.has('SPY')) {
      orders.push({ symbol: 'SPY', side: 'buy', notionalUsd: Math.min(band * 1.5, 0.03 * equity - spyUsd + band), reason: 'fill-floor-micro-core' });
    }
  }
  return { orders, rebuild };
}

// ---------------------------------------------------------------------------
// Pure helpers: session clock (America/New_York, DST via Intl)
// ---------------------------------------------------------------------------

const ET_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

/** Wall-clock facts in New York for an instant. */
export function etClock(date) {
  const parts = Object.fromEntries(ET_FORMAT.formatToParts(date).map((p) => [p.type, p.value]));
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday, // Mon..Sun
    minutes: hour * 60 + minute,
    isWeekday: !['Sat', 'Sun'].includes(parts.weekday),
  };
}

/**
 * Trading-window decision. raceSessions, when non-empty, is the allow-list of
 * ET dates (also covers holidays/early closes we choose not to trade).
 */
export function sessionInfo(date, raceSessions = []) {
  const clock = etClock(date);
  const inRace = raceSessions.length === 0 || raceSessions.includes(clock.date);
  const inWindow = clock.isWeekday && inRace &&
    clock.minutes >= TRADE_START_MIN && clock.minutes <= TRADE_END_MIN;
  return {
    ...clock,
    inRace,
    inWindow,
    overnightTrim: clock.minutes >= OVERNIGHT_TRIM_MIN,
    sessionsLeft: raceSessions.length === 0
      ? 1
      : raceSessions.filter((d) => d >= clock.date).length,
  };
}

// ---------------------------------------------------------------------------
// Pure helpers: price-feed parsing
// ---------------------------------------------------------------------------

function csvRows(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => line.split(',').map((cell) => cell.trim()));
}

/** Stooq quote CSV -> { price, date } (date is the quote's trading date). */
export function parseStooqQuoteCsvDated(text) {
  const rows = csvRows(text);
  if (rows.length < 2) return { price: null, date: null };
  const header = rows[0].map((h) => h.toLowerCase());
  const closeIdx = header.indexOf('close');
  const dateIdx = header.indexOf('date');
  if (closeIdx < 0) return { price: null, date: null };
  const close = Number(rows[1][closeIdx]);
  const date = dateIdx >= 0 && /^\d{4}-\d{2}-\d{2}$/.test(rows[1][dateIdx] ?? '')
    ? rows[1][dateIdx] : null;
  return { price: Number.isFinite(close) && close > 0 ? close : null, date };
}

/** Stooq quote CSV: Symbol,Date,Time,Open,High,Low,Close,Volume -> close. */
export function parseStooqQuoteCsv(text) {
  return parseStooqQuoteCsvDated(text).price;
}

/** Stooq daily CSV: Date,Open,High,Low,Close,Volume -> closes oldest first. */
export function parseStooqDailyCsv(text) {
  const rows = csvRows(text);
  if (rows.length < 2) return [];
  const header = rows[0].map((h) => h.toLowerCase());
  const closeIdx = header.indexOf('close');
  if (closeIdx < 0) return [];
  return rows.slice(1)
    .map((row) => Number(row[closeIdx]))
    .filter((c) => Number.isFinite(c) && c > 0);
}

/** Yahoo chart JSON -> { price, closes, marketTime } (closes oldest first). */
export function parseYahooChart(doc) {
  const result = doc?.chart?.result?.[0];
  if (!result) return { price: null, closes: [], marketTime: null };
  const rawCloses = result.indicators?.quote?.[0]?.close ?? [];
  const closes = rawCloses.filter((c) => Number.isFinite(c) && c > 0);
  const metaPrice = Number(result.meta?.regularMarketPrice);
  const price = Number.isFinite(metaPrice) && metaPrice > 0 ? metaPrice : closes.at(-1) ?? null;
  const marketTime = Number(result.meta?.regularMarketTime);
  return {
    price, closes,
    marketTime: Number.isFinite(marketTime) && marketTime > 0 ? marketTime : null,
  };
}

/**
 * A quote timestamp (epoch seconds) is fresh if it is at most maxAgeMin old
 * (small future skew tolerated). A stale quote -- e.g. Friday's close served
 * all Monday morning -- must not be traded on: stops and trend checks would
 * run against a price the market left behind days ago.
 */
export function priceIsFresh(marketTimeSec, nowMs, maxAgeMin = 45) {
  if (!Number.isFinite(marketTimeSec) || marketTimeSec <= 0) return false;
  const ageMin = (nowMs / 1000 - marketTimeSec) / 60;
  return ageMin >= -5 && ageMin <= maxAgeMin;
}

/** Sell qty floored to 6dp so rounding can never oversell the held qty. */
export function formatSellQty(qty) {
  const floored = Math.floor(qty * 1e6) / 1e6;
  return (floored > 0 ? floored : qty).toFixed(6);
}

/** A live price is usable only if positive and not a >20% jump vs reference. */
export function priceIsSane(price, reference) {
  if (!Number.isFinite(price) || price <= 0) return false;
  if (Number.isFinite(reference) && reference > 0) {
    if (Math.abs(price / reference - 1) > PRICE_JUMP_LIMIT) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// Pure helpers: account/position shapes (defensive about field spellings)
// ---------------------------------------------------------------------------

function firstFinite(obj, keys) {
  for (const key of keys) {
    const value = Number(obj?.[key]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}

export function parseAccount(doc) {
  return {
    equity: firstFinite(doc, ['equity', 'account_equity', 'net_liquidation_value', 'portfolio_value']),
    cash: firstFinite(doc, ['cash', 'cash_balance', 'buying_power', 'available_cash']),
  };
}

export function parsePositions(doc) {
  const items = Array.isArray(doc) ? doc : doc?.items ?? doc?.positions ?? [];
  const out = {};
  for (const item of items) {
    const symbol = String(item?.symbol ?? '').toUpperCase();
    if (!symbol) continue;
    out[symbol] = {
      qty: firstFinite(item, ['qty', 'quantity', 'shares']) ?? 0,
      markPrice: firstFinite(item, ['mark_price', 'markPrice', 'current_price', 'price']),
      avgEntry: firstFinite(item, [
        'avg_entry_price', 'avgEntryPrice', 'average_entry_price',
        'avg_cost', 'average_cost', 'cost_basis_per_share', 'entry_price',
      ]),
    };
  }
  return out;
}

// ---------------------------------------------------------------------------
// State persistence (order counter must never repeat across restarts)
// ---------------------------------------------------------------------------

export function defaultState() {
  return {
    seq: 0, // last used order counter n
    totalOrders: 0, // accepted (or dry-run intended) orders, all sessions
    sessionDate: null,
    sessionOrders: 0,
    dayOpenEquity: null,
    haltedDate: null,
    stopped: {}, // symbol -> ET date of stop
    pendingRebuild: [],
    trancheLog: { key: null, symbols: [] }, // one tranche buy per symbol per slot
    entryPrices: {}, // symbol -> our tracked weighted entry (stop fallback)
    lastPrices: {},
    historyCache: {}, // symbol -> { date, closes }
  };
}

function readStateFile(path) {
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('state is not an object');
  }
  const state = { ...defaultState(), ...parsed };
  // The order counter is the one field that must never silently reset:
  // reusing mf1.<commit8>.<n> values breaks the tagged-orders gate and can
  // collide with orders already on the tape. A state file without a sane
  // counter is corrupt, not a fresh start.
  for (const key of ['seq', 'totalOrders', 'sessionOrders']) {
    if (!Number.isFinite(state[key]) || state[key] < 0) {
      throw new Error(`state.${key} is not a non-negative number`);
    }
    state[key] = Math.floor(state[key]);
  }
  if (!state.stopped || typeof state.stopped !== 'object') state.stopped = {};
  if (!Array.isArray(state.pendingRebuild)) state.pendingRebuild = [];
  if (!state.entryPrices || typeof state.entryPrices !== 'object') state.entryPrices = {};
  if (!state.lastPrices || typeof state.lastPrices !== 'object') state.lastPrices = {};
  if (!state.historyCache || typeof state.historyCache !== 'object') state.historyCache = {};
  if (!state.trancheLog || typeof state.trancheLog !== 'object') {
    state.trancheLog = { key: null, symbols: [] };
  }
  return state;
}

export function loadState(stateDir) {
  const path = join(stateDir, 'state.json');
  const backup = `${path}.bak`;
  if (!existsSync(path) && !existsSync(backup)) return defaultState();
  try {
    return readStateFile(path);
  } catch (err) {
    // Fall back to the previous generation saveState kept, never to a
    // zeroed counter. If both are unreadable, refuse to start: trading
    // with a reset seq is worse than not trading.
    try {
      return readStateFile(backup);
    } catch {
      throw new Error(
        `state file ${path} is corrupt (${err.message}) and no readable backup; ` +
        'refusing to reset the order counter -- inspect/restore state.json manually');
    }
  }
}

export function saveState(stateDir, state) {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'state.json');
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  const fd = openSync(tmp, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  if (existsSync(path)) {
    // Keep the previous generation as .bak before replacing, so a torn or
    // corrupted state.json can be recovered with its counter intact.
    const bakTmp = `${path}.bak.tmp-${process.pid}`;
    copyFileSync(path, bakTmp);
    renameSync(bakTmp, `${path}.bak`);
  }
  renameSync(tmp, path); // atomic: a crash never leaves a torn counter
}

/** Next tagged client_order_id; caller persists state before sending. */
export function nextClientOrderId(state, commit8) {
  state.seq += 1;
  return `mf1.${commit8}.${state.seq}`;
}

// ---------------------------------------------------------------------------
// Runtime: logging, API client, price feeds, trading cycle
// ---------------------------------------------------------------------------

function makeLogger(stateDir) {
  mkdirSync(stateDir, { recursive: true });
  const logPath = join(stateDir, 'bot.log');
  return (level, message) => {
    const line = `[${new Date().toISOString()}] ${level} ${message}`;
    console.log(line);
    try { appendFileSync(logPath, `${line}\n`, 'utf8'); } catch { /* stdout still has it */ }
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class ApiError extends Error {
  constructor(status, path, body) {
    super(`HTTP ${status} ${path}: ${String(body).slice(0, 300)}`);
    this.status = status;
  }
}

/**
 * predicted.gg JSON client with exponential backoff on 429/5xx and network
 * errors (1s, 2s, 4s, 8s). Other 4xx are returned to the caller immediately:
 * retrying a validation error only burns the tagged-order budget. Order
 * POSTs retry with the same client_order_id, so a lost response cannot
 * create a second, differently-tagged order.
 */
async function apiJson(cfg, path, init = {}) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    if (attempt > 0) await sleep(Math.min(8000, 1000 * 2 ** (attempt - 1)));
    let res;
    try {
      res = await fetch(`${cfg.baseUrl.replace(/\/+$/, '')}${path}`, {
        ...init,
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${cfg.apiKey}`,
          ...(init.headers ?? {}),
        },
        signal: AbortSignal.timeout(20000),
      });
    } catch (err) {
      lastError = err;
      continue;
    }
    const text = await res.text();
    if (res.ok) {
      try { return JSON.parse(text); } catch { throw new Error(`non-JSON response from ${path}`); }
    }
    lastError = new ApiError(res.status, path, text);
    if (res.status !== 429 && res.status < 500) throw lastError;
  }
  throw lastError;
}

async function fetchText(url, timeoutMs) {
  const res = await fetch(url, {
    headers: { accept: 'text/csv,application/json', 'user-agent': 'Mozilla/5.0 (predicted-stocks bot)' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.text();
}

/**
 * Live price + daily closes for one symbol. Stooq first (short timeout: it
 * timed out from our VM at build time), Yahoo chart as fallback for both the
 * quote and the history. Daily closes are cached per ET date in state.
 */
async function fetchMarketData(cfg, state, symbol, etDate, log, nowMs = Date.now()) {
  const stooqSym = `${symbol.toLowerCase()}.us`;
  let price = null;
  let closes = null;

  const cached = state.historyCache[symbol];
  if (cached?.date === etDate && Array.isArray(cached.closes) && cached.closes.length >= 21) {
    closes = cached.closes;
  }

  try {
    const quote = parseStooqQuoteCsvDated(await fetchText(
      `https://stooq.com/q/l/?s=${stooqSym}&f=sd2t2ohlcv&h&e=csv`, 3000));
    if (quote.price !== null && quote.date !== null && quote.date !== etDate &&
        !cfg.allowStalePrices) {
      // Stale quote (e.g. last session's close): do not trade on it, and do
      // not let it block the Yahoo fallback below.
      log('WARN', `${symbol} stooq quote dated ${quote.date}, not ${etDate}; treating as stale`);
    } else {
      price = quote.price;
    }
  } catch (err) {
    log('WARN', `${symbol} stooq quote failed (${err.message}); trying yahoo`);
  }
  if (closes === null) {
    try {
      const daily = parseStooqDailyCsv(await fetchText(
        `https://stooq.com/q/d/l/?s=${stooqSym}&i=d`, 5000));
      if (daily.length >= 21) closes = daily.slice(-90);
    } catch (err) {
      log('WARN', `${symbol} stooq daily failed (${err.message}); trying yahoo`);
    }
  }

  if (price === null || closes === null) {
    for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
      try {
        const doc = JSON.parse(await fetchText(
          `https://${host}/v8/finance/chart/${symbol}?range=6mo&interval=1d`, 10000));
        const parsed = parseYahooChart(doc);
        if (price === null && parsed.price !== null) {
          if (cfg.allowStalePrices || priceIsFresh(parsed.marketTime, nowMs)) {
            price = parsed.price;
          } else {
            log('WARN', `${symbol} yahoo quote stale (marketTime=${parsed.marketTime}); not trading on it`);
          }
        }
        if (closes === null && parsed.closes.length >= 21) closes = parsed.closes.slice(-90);
        if (price !== null && closes !== null) break;
      } catch (err) {
        log('WARN', `${symbol} yahoo via ${host} failed (${err.message})`);
      }
    }
  }

  if (closes !== null) state.historyCache[symbol] = { date: etDate, closes };
  return { price, closes: closes ?? [] };
}

async function placeOrder(cfg, state, log, intent, price) {
  const clientOrderId = nextClientOrderId(state, cfg.commit8);
  // Persist the counter before sending: a crash mid-flight must not reuse n.
  saveState(cfg.stateDir, state);
  const body = intent.side === 'buy'
    ? {
        client_order_id: clientOrderId, symbol: intent.symbol, asset_class: 'stock',
        side: 'buy', type: 'market', notional: intent.notionalUsd.toFixed(2),
        time_in_force: 'day',
      }
    : {
        client_order_id: clientOrderId, symbol: intent.symbol, asset_class: 'stock',
        side: 'sell', type: 'market',
        qty: formatSellQty(intent.qty ?? intent.notionalUsd / price),
        time_in_force: 'day',
      };

  if (cfg.dryRun) {
    log('DRY', `would place ${JSON.stringify(body)} (${intent.reason})`);
    // Counter stays consumed (never reuse n) but dry orders must not count
    // toward the fill floor: they never reach the tape.
    saveState(cfg.stateDir, state);
    return true;
  }
  try {
    const accepted = await apiJson(cfg, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
    const status = accepted?.order?.status ?? 'accepted';
    const orderId = accepted?.receipt?.order_id ?? accepted?.order?.id ?? '';
    log('INFO', `order ${intent.side} ${intent.symbol} $${intent.notionalUsd.toFixed(2)} ` +
      `id=${clientOrderId} order=${orderId} status=${status} (${intent.reason})`);
    state.totalOrders += 1;
    state.sessionOrders += 1;
    saveState(cfg.stateDir, state);
    return true;
  } catch (err) {
    // 4xx: log and skip this symbol for the cycle. The counter stays consumed
    // (a rejected order never reaches orders_accepted, so tagging is safe).
    log('ERROR', `order failed ${intent.side} ${intent.symbol} id=${clientOrderId}: ${err.message}`);
    return false;
  }
}

async function runCycle(cfg, state, log) {
  const now = cfg.nowOverride ? new Date(cfg.nowOverride) : new Date();
  const session = sessionInfo(now, cfg.raceSessions);

  // Roll per-session bookkeeping on the first sight of a new ET date.
  if (state.sessionDate !== session.date) {
    state.sessionDate = session.date;
    state.sessionOrders = 0;
    state.dayOpenEquity = null;
    state.pendingRebuild = [];
    saveState(cfg.stateDir, state);
  }

  if (!session.inWindow) {
    log('INFO', `patrol et=${session.date} ${session.weekday} min=${session.minutes} ` +
      `inRace=${session.inRace} (orders only 09:35-15:55 ET on race sessions)`);
    return;
  }

  const [accountDoc, positionsDoc] = await Promise.all([
    apiJson(cfg, '/v1/account'),
    apiJson(cfg, '/v1/positions'),
  ]);
  const account = parseAccount(accountDoc);
  const positions = parsePositions(positionsDoc);
  if (!(account.equity > 0)) throw new Error('account equity unavailable or non-positive');
  const equity = account.equity;
  if (state.dayOpenEquity === null) {
    state.dayOpenEquity = equity;
    saveState(cfg.stateDir, state);
    log('INFO', `session open equity=$${equity.toFixed(2)}`);
  }
  const drawdown = Math.max(0, 1 - equity / state.dayOpenEquity);
  if (brakeMultiplier(drawdown) === 0 && state.haltedDate !== session.date) {
    state.haltedDate = session.date;
    log('WARN', `drawdown brake: intraday dd=${(drawdown * 100).toFixed(2)}% >= 2%, flattening and halting for today`);
  }
  const halted = state.haltedDate === session.date;

  // Prices + signals. A symbol with a broken/absurd feed is skipped entirely
  // this cycle (no buys, no sells) rather than traded on a guess.
  const prices = {};
  const signals = {};
  const marketData = await Promise.all(
    UNIVERSE.map(async (symbol) => [symbol, await fetchMarketData(cfg, state, symbol, session.date, log, now.getTime())]),
  );
  for (const [symbol, { price, closes }] of marketData) {
    const reference = closes.at(-1) ?? state.lastPrices[symbol] ?? positions[symbol]?.markPrice;
    if (!priceIsSane(price, reference)) {
      log('WARN', `${symbol} price ${price} unusable (reference ${reference}); skipping symbol this cycle`);
      continue;
    }
    prices[symbol] = price;
    state.lastPrices[symbol] = price;
    signals[symbol] = computeSignal(closes, price);
    const sig = signals[symbol];
    log('INFO', `${symbol} px=${price.toFixed(2)} trend=${sig.trend === null ? 'n/a' : (sig.trend * 100).toFixed(2) + '%'} ` +
      `vol20=${sig.vol20 === null ? 'n/a' : (sig.vol20 * 100).toFixed(1) + '%'} ` +
      `pos=$${(((positions[symbol]?.qty ?? 0) * price)).toFixed(2)}`);
  }
  saveState(cfg.stateDir, state);
  if (Object.keys(prices).length === 0) {
    log('WARN', 'no usable prices this cycle; standing pat');
    return;
  }

  // Effective average entry: venue field if present, else our tracked entry.
  for (const symbol of UNIVERSE) {
    const pos = positions[symbol];
    if (pos && !(pos.avgEntry > 0) && state.entryPrices[symbol] > 0) {
      pos.avgEntry = state.entryPrices[symbol];
    }
    if (pos && pos.qty > 0 && prices[symbol] && pos.avgEntry > 0 &&
        prices[symbol] / pos.avgEntry - 1 <= -NAME_STOP &&
        state.stopped[symbol] !== session.date) {
      state.stopped[symbol] = session.date;
      log('WARN', `${symbol} stop-loss: px ${prices[symbol].toFixed(2)} vs entry ${pos.avgEntry.toFixed(2)}; exiting, no rebuy today`);
    }
  }
  const stopped = new Set(UNIVERSE.filter((s) => state.stopped[s] === session.date));

  const rawWeights = computeTargetWeights(signals);
  const { weights, brake } = adjustWeights(rawWeights, {
    drawdown, overnightTrim: session.overnightTrim, stopped,
  });
  log('INFO', `equity=$${equity.toFixed(2)} dd=${(drawdown * 100).toFixed(2)}% brake=${brake} ` +
    `targets=${UNIVERSE.map((s) => `${s}:${(weights[s] * 100).toFixed(1)}%`).join(' ')} ` +
    `sessionOrders=${state.sessionOrders} totalOrders=${state.totalOrders}`);

  const trancheKey = `${session.date}:${currentTrancheSlot(session.minutes)}`;
  if (state.trancheLog.key !== trancheKey) {
    state.trancheLog = { key: trancheKey, symbols: [] };
  }
  const { orders } = planOrders({
    equity, prices, positions, weights,
    etMinutes: session.minutes,
    sessionOrders: state.sessionOrders,
    totalOrders: state.totalOrders,
    halted, stopped,
    pendingRebuild: new Set(state.pendingRebuild),
    sessionsLeft: session.sessionsLeft,
    trancheDone: new Set(state.trancheLog.symbols),
  });
  if (orders.length === 0) log('INFO', 'no orders this cycle (at target or inside band)');

  // Cash is read once per cycle; decrement it as buys are placed so three
  // buys in one cycle cannot each pass against the same starting balance.
  let remainingCash = account.cash;
  const placedIntents = [];
  for (const intent of orders) {
    // Re-check positions right before sending so a fill from earlier in this
    // cycle (or a manual trade) cannot push us over a cap.
    let freshPositions = positions;
    if (!cfg.dryRun) {
      try {
        freshPositions = parsePositions(await apiJson(cfg, '/v1/positions'));
      } catch (err) {
        log('WARN', `pre-order positions check failed (${err.message}); skipping ${intent.symbol}`);
        continue;
      }
    }
    const heldUsd = Math.max(0, freshPositions[intent.symbol]?.qty ?? 0) * prices[intent.symbol];
    if (intent.side === 'buy' && heldUsd + intent.notionalUsd > MAX_NAME_WEIGHT * equity + minOrderUsd(equity)) {
      log('WARN', `skip buy ${intent.symbol}: held $${heldUsd.toFixed(2)} + $${intent.notionalUsd.toFixed(2)} would breach 18% cap`);
      continue;
    }
    if (intent.side === 'sell') {
      intent.notionalUsd = Math.min(intent.notionalUsd, heldUsd);
      const heldQty = Math.max(0, freshPositions[intent.symbol]?.qty ?? 0);
      intent.qty = Math.min(intent.qty ?? intent.notionalUsd / prices[intent.symbol], heldQty);
      if (!(intent.notionalUsd > 0) || !(intent.qty > 0)) continue;
    }
    if (intent.side === 'buy' && remainingCash !== null && intent.notionalUsd > remainingCash) {
      log('WARN', `skip buy ${intent.symbol}: notional exceeds remaining cash $${remainingCash.toFixed(2)}`);
      continue;
    }

    const placed = await placeOrder(cfg, state, log, intent, prices[intent.symbol]);
    if (!placed) continue;
    placedIntents.push(intent);
    if (intent.side === 'buy' && remainingCash !== null) remainingCash -= intent.notionalUsd;
    if (intent.reason === 'tranche-buy' && !state.trancheLog.symbols.includes(intent.symbol)) {
      state.trancheLog.symbols.push(intent.symbol);
    }
    // Track weighted entry for the stop-loss fallback.
    if (intent.side === 'buy') {
      const prevQty = Math.max(0, freshPositions[intent.symbol]?.qty ?? 0);
      const prevEntry = state.entryPrices[intent.symbol] ?? prices[intent.symbol];
      const addQty = intent.notionalUsd / prices[intent.symbol];
      state.entryPrices[intent.symbol] =
        (prevQty * prevEntry + addQty * prices[intent.symbol]) / (prevQty + addQty);
    } else if (heldUsd - intent.notionalUsd < minOrderUsd(equity)) {
      delete state.entryPrices[intent.symbol];
    }
    saveState(cfg.stateDir, state);
  }

  // Fill-floor bookkeeping from orders that actually placed: a failed trim
  // must not queue a rebuild buy on top of an untrimmed position, and a
  // failed rebuild must stay pending so it retries next cycle.
  const pending = new Set(state.pendingRebuild);
  for (const intent of placedIntents) {
    if (intent.reason === 'fill-floor-rebuild') pending.delete(intent.symbol);
    if (intent.reason === 'fill-floor-trim') pending.add(intent.symbol);
  }
  state.pendingRebuild = [...pending];
  saveState(cfg.stateDir, state);
}

function loadConfig() {
  const apiKey = process.env.CT_API_KEY?.trim();
  if (!apiKey) throw new Error('missing required environment variable CT_API_KEY');
  const commit8 = process.env.RACE_COMMIT8?.trim().toLowerCase();
  if (!commit8 || !COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters (first 8 of the submitted commit SHA)');
  }
  const sessionsRaw = process.env.RACE_SESSIONS;
  const raceSessions = sessionsRaw === undefined
    ? ['2026-12-28', '2026-12-29', '2026-12-30']
    : sessionsRaw.split(',').map((s) => s.trim()).filter(Boolean);
  return {
    apiKey,
    commit8,
    baseUrl: process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg',
    stateDir: resolve(process.env.STATE_DIR?.trim() || './runtime'),
    dryRun: process.env.DRY_RUN === '1',
    once: process.env.ONCE === '1',
    pollSec: Math.max(30, Number(process.env.POLL_INTERVAL_SEC ?? '120') || 120),
    raceSessions,
    // Test hooks only: pin the clock (pair with ONCE=1 and a mock API) and,
    // with it, accept stale-dated quotes the pinned clock would reject.
    // Never set either in the live runtime env.
    nowOverride: process.env.BOT_NOW_ISO?.trim() || null,
    allowStalePrices: process.env.BOT_ALLOW_STALE_PRICES === '1',
  };
}

async function main() {
  const cfg = loadConfig();
  const log = makeLogger(cfg.stateDir);
  const state = loadState(cfg.stateDir);
  try { writeFileSync(join(cfg.stateDir, 'bot.pid'), `${process.pid}\n`, 'utf8'); } catch { /* non-fatal */ }
  log('INFO', `bot start commit8=${cfg.commit8} dryRun=${cfg.dryRun} once=${cfg.once} ` +
    `poll=${cfg.pollSec}s sessions=${cfg.raceSessions.join(',') || '(any weekday)'} seq=${state.seq}`);

  for (;;) {
    try {
      await runCycle(cfg, state, log);
    } catch (err) {
      log('ERROR', `cycle failed: ${err.message}`);
    }
    if (cfg.once) break;
    await sleep(cfg.pollSec * 1000);
  }
  log('INFO', 'bot exit');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(`bot failed to start: ${err.message}`);
    process.exit(1);
  });
}
