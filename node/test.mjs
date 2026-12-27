// Offline tests for the predicted-stocks bot + bind helper.
// Run: node --test node/test.mjs   (no network, no credentials)

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  adjustWeights, brakeMultiplier, computeSignal, computeTargetWeights,
  currentTrancheSlot, defaultState, formatSellQty, loadState, MAX_NAME_WEIGHT,
  MAX_TOTAL_WEIGHT, minOrderUsd, nextClientOrderId, parseAccount,
  parsePositions, parseStooqDailyCsv, parseStooqQuoteCsv,
  parseStooqQuoteCsvDated, parseYahooChart, planOrders, priceIsFresh,
  priceIsSane, realizedVol, saveState, sessionInfo, sma, volScale,
} from './bot.mjs';
import { buildBindOrder, computeBindNonce, toLowerBase32 } from './bind.mjs';

const rising = (n, start = 100, step = 1) => Array.from({ length: n }, (_, i) => start + i * step);
const falling = (n, start = 200, step = 1) => Array.from({ length: n }, (_, i) => start - i * step);
const flat = (n, v = 100) => Array.from({ length: n }, () => v);

// --- signals ---------------------------------------------------------------

test('sma and trend sign', () => {
  assert.equal(sma(rising(20), 20), 109.5);
  assert.equal(sma([1, 2], 20), null);
  const up = computeSignal(rising(40), 145);
  assert.ok(up.trend > 0.05, `trend ${up.trend}`);
  const down = computeSignal(falling(40), 155);
  assert.ok(down.trend < -0.05, `trend ${down.trend}`);
  const short = computeSignal([100, 101], 101);
  assert.equal(short.trend, null);
  assert.equal(short.vol20, null);
});

test('realized vol: flat is zero, choppy is high, short history is null', () => {
  assert.equal(realizedVol(flat(30)), 0);
  const choppy = Array.from({ length: 30 }, (_, i) => 100 * (i % 2 ? 1.03 : 0.97));
  assert.ok(realizedVol(choppy) > 0.5);
  assert.equal(realizedVol(flat(10)), null);
});

test('vol scale clamps and defaults conservatively', () => {
  assert.equal(volScale('SPY', null), 0.7);
  assert.equal(volScale('SPY', 0.01), 1.0); // very calm: never boosted above base
  assert.equal(volScale('NVDA', 2.0), 0.35); // wild: floored cut
  assert.ok(Math.abs(volScale('SPY', 0.13) - 1) < 1e-9);
});

// --- target weights --------------------------------------------------------

const sig = (trend, vol20 = null) => ({ trend, vol20 });

test('all uptrend: caps respected, SPY heaviest, total <= 45%', () => {
  const w = computeTargetWeights({ SPY: sig(0.02, 0.13), AAPL: sig(0.03, 0.22), NVDA: sig(0.04, 0.30) });
  assert.ok(w.SPY > w.AAPL && w.SPY > w.NVDA);
  for (const s of ['SPY', 'AAPL', 'NVDA']) assert.ok(w[s] <= MAX_NAME_WEIGHT + 1e-9, s);
  assert.ok(w.SPY + w.AAPL + w.NVDA <= MAX_TOTAL_WEIGHT + 1e-9);
});

test('downtrend names go to zero; SPY keeps 8% core unless deep', () => {
  const mild = computeTargetWeights({ SPY: sig(-0.01), AAPL: sig(-0.02), NVDA: sig(-0.05) });
  assert.equal(mild.SPY, 0.08);
  assert.equal(mild.AAPL, 0);
  assert.equal(mild.NVDA, 0);
  const deep = computeTargetWeights({ SPY: sig(-0.05), AAPL: sig(-0.02), NVDA: sig(-0.02) });
  assert.equal(deep.SPY, 0);
});

test('neutral / unknown trend holds a reduced core, never full size', () => {
  const w = computeTargetWeights({ SPY: sig(null), AAPL: sig(0), NVDA: sig(0.001) });
  assert.ok(w.SPY >= 0.08 && w.SPY < 0.18);
  assert.ok(w.AAPL > 0 && w.AAPL < 0.135);
  assert.ok(w.NVDA > 0 && w.NVDA < 0.135);
});

test('hot volatility shrinks the satellite', () => {
  const calm = computeTargetWeights({ SPY: sig(0.02, 0.13), AAPL: sig(0.02, 0.22), NVDA: sig(0.02, 0.30) });
  const hot = computeTargetWeights({ SPY: sig(0.02, 0.13), AAPL: sig(0.02, 0.22), NVDA: sig(0.02, 0.90) });
  assert.ok(hot.NVDA < calm.NVDA * 0.5);
});

// --- risk brakes -----------------------------------------------------------

test('brake multiplier thresholds', () => {
  assert.equal(brakeMultiplier(0), 1);
  assert.equal(brakeMultiplier(0.012), 1);
  assert.equal(brakeMultiplier(0.0121), 0.5);
  assert.equal(brakeMultiplier(0.02), 0.5);
  assert.equal(brakeMultiplier(0.0201), 0);
});

test('adjustWeights: brake, overnight trim, stops', () => {
  const base = { SPY: 0.18, AAPL: 0.12, NVDA: 0.12 };
  const halved = adjustWeights(base, { drawdown: 0.015 });
  assert.equal(halved.weights.SPY, 0.09);
  assert.equal(halved.halted, false);
  const flatOut = adjustWeights(base, { drawdown: 0.03 });
  assert.deepEqual(flatOut.weights, { SPY: 0, AAPL: 0, NVDA: 0 });
  assert.equal(flatOut.halted, true);
  const overnight = adjustWeights(base, { overnightTrim: true });
  assert.equal(overnight.weights.SPY, 0.18); // core may stay overnight
  assert.equal(overnight.weights.AAPL, 0.06);
  assert.equal(overnight.weights.NVDA, 0.06);
  const stopped = adjustWeights(base, { stopped: new Set(['NVDA']) });
  assert.equal(stopped.weights.NVDA, 0);
});

// --- order planning --------------------------------------------------------

const EQUITY = 100000;
const PRICES = { SPY: 700, AAPL: 250, NVDA: 180 };
const NO_POS = { SPY: { qty: 0 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
const FULL_W = { SPY: 0.18, AAPL: 0.135, NVDA: 0.135 };

test('tranche pacing: first slot buys a slice, not the whole target', () => {
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: NO_POS, weights: FULL_W,
    etMinutes: 9 * 60 + 40, sessionOrders: 0, totalOrders: 0, sessionsLeft: 3,
  });
  assert.equal(orders.length, 3);
  for (const o of orders) {
    assert.equal(o.side, 'buy');
    assert.ok(o.notionalUsd <= 0.08 * EQUITY, 'per-order cap');
    assert.ok(o.notionalUsd < FULL_W[o.symbol] * EQUITY, 'not full size at once');
    assert.ok(o.notionalUsd >= minOrderUsd(EQUITY), 'above band');
  }
  // Six slots of this size reach the target: slice is ~gap/6.
  const spy = orders.find((o) => o.symbol === 'SPY');
  assert.ok(Math.abs(spy.notionalUsd - (0.18 * EQUITY) / 6) < 1);
});

test('one tranche per symbol per slot', () => {
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: NO_POS, weights: FULL_W,
    etMinutes: 9 * 60 + 40, sessionOrders: 3, totalOrders: 3, sessionsLeft: 3,
    trancheDone: new Set(['SPY', 'AAPL', 'NVDA']),
  });
  assert.equal(orders.length, 0);
});

test('last slot closes the remaining gap (subject to 8% cap)', () => {
  const held = { SPY: { qty: (0.15 * EQUITY) / 700 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 15 * 60 + 10,
  });
  assert.equal(orders.length, 1);
  assert.ok(Math.abs(orders[0].notionalUsd - 0.03 * EQUITY) < 1);
});

test('inside the band: no churn orders', () => {
  const held = { SPY: { qty: (0.179 * EQUITY) / 700 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 11 * 60,
    sessionOrders: 6, totalOrders: 20,
  });
  assert.equal(orders.length, 0);
});

test('halted: sells everything held, buys nothing', () => {
  const held = {
    SPY: { qty: (0.18 * EQUITY) / 700 },
    AAPL: { qty: (0.1 * EQUITY) / 250 },
    NVDA: { qty: 0 },
  };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0, AAPL: 0, NVDA: 0.1 }, etMinutes: 12 * 60, halted: true,
  });
  assert.equal(orders.length, 2);
  assert.ok(orders.every((o) => o.side === 'sell'));
  const spySell = orders.find((o) => o.symbol === 'SPY');
  assert.ok(Math.abs(spySell.notionalUsd - 0.18 * EQUITY) < 1, 'full exit despite 8% cap');
});

test('per-name stop exits fully and blocks rebuy via stopped set', () => {
  const held = { SPY: { qty: 0 }, AAPL: { qty: 40, avgEntry: 270 }, NVDA: { qty: 0 } };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held, // AAPL 250 vs 270 = -7.4%
    weights: FULL_W, etMinutes: 11 * 60,
  });
  const aapl = orders.find((o) => o.symbol === 'AAPL');
  assert.equal(aapl.side, 'sell');
  assert.equal(aapl.reason, 'name-stop');
  assert.ok(Math.abs(aapl.notionalUsd - 40 * 250) < 1);

  const rebuy = planOrders({
    equity: EQUITY, prices: PRICES, positions: NO_POS, weights: FULL_W,
    etMinutes: 11 * 60, stopped: new Set(['AAPL']),
  });
  assert.ok(!rebuy.orders.some((o) => o.symbol === 'AAPL' && o.side === 'buy'));
});

test('fill floor: trim then rebuild when behind on session orders', () => {
  const held = { SPY: { qty: (0.18 * EQUITY) / 700 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
  const trim = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 13 * 60 + 30,
    sessionOrders: 1, totalOrders: 1, sessionsLeft: 3,
  });
  assert.equal(trim.orders.length, 1);
  assert.equal(trim.orders[0].reason, 'fill-floor-trim');
  assert.deepEqual(trim.rebuild.trimmed, ['SPY']);

  // After the trim the position sits one slice below target; rebuild refills it.
  const postTrim = { SPY: { qty: (0.18 * EQUITY - 750) / 700 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
  const rebuild = planOrders({
    equity: EQUITY, prices: PRICES, positions: postTrim,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 13 * 60 + 32,
    sessionOrders: 2, totalOrders: 2, sessionsLeft: 3,
    pendingRebuild: new Set(['SPY']),
  });
  assert.equal(rebuild.orders.length, 1);
  assert.equal(rebuild.orders[0].reason, 'fill-floor-rebuild');
  assert.deepEqual(rebuild.rebuild.boughtBack, ['SPY']);
});

test('fill floor stays off when order count is healthy', () => {
  const held = { SPY: { qty: (0.18 * EQUITY) / 700 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 14 * 60,
    sessionOrders: 6, totalOrders: 18, sessionsLeft: 1,
  });
  assert.equal(orders.length, 0);
});

test('flat book late in race: SPY micro-core keeps the fills gate alive', () => {
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: NO_POS,
    weights: { SPY: 0, AAPL: 0, NVDA: 0 }, etMinutes: 14 * 60,
    sessionOrders: 0, totalOrders: 2, sessionsLeft: 1,
  });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].symbol, 'SPY');
  assert.equal(orders[0].reason, 'fill-floor-micro-core');
  assert.ok(orders[0].notionalUsd <= 0.03 * EQUITY + minOrderUsd(EQUITY));
});

test('buy never exceeds per-name cap headroom', () => {
  const held = { SPY: { qty: (0.175 * EQUITY) / 700 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 15 * 60 + 10,
  });
  for (const o of orders) {
    assert.ok(0.175 * EQUITY + o.notionalUsd <= MAX_NAME_WEIGHT * EQUITY + 1);
  }
});

// --- session clock ---------------------------------------------------------

test('session window: race Monday in-hours trades, others patrol', () => {
  const sessions = ['2026-12-28', '2026-12-29', '2026-12-30'];
  // 2026-12-28 15:00 UTC = 10:00 EST (Monday)
  const inHours = sessionInfo(new Date('2026-12-28T15:00:00Z'), sessions);
  assert.equal(inHours.date, '2026-12-28');
  assert.equal(inHours.weekday, 'Mon');
  assert.equal(inHours.inWindow, true);
  assert.equal(inHours.sessionsLeft, 3);
  // Before 09:35 ET
  assert.equal(sessionInfo(new Date('2026-12-28T14:00:00Z'), sessions).inWindow, false);
  // After 15:55 ET (21:00 UTC = 16:00 EST)
  assert.equal(sessionInfo(new Date('2026-12-28T21:00:00Z'), sessions).inWindow, false);
  // Overnight trim window 15:52 ET
  const trim = sessionInfo(new Date('2026-12-28T20:52:00Z'), sessions);
  assert.equal(trim.inWindow, true);
  assert.equal(trim.overnightTrim, true);
  // Saturday and non-race weekday never trade
  assert.equal(sessionInfo(new Date('2026-12-26T15:00:00Z'), sessions).inWindow, false);
  assert.equal(sessionInfo(new Date('2026-12-31T15:00:00Z'), sessions).inWindow, false);
  // Empty allow-list: any weekday in window trades (DST: July is EDT, UTC-4)
  const july = sessionInfo(new Date('2026-07-01T14:00:00Z'), []); // 10:00 EDT Wed
  assert.equal(july.minutes, 600);
  assert.equal(july.inWindow, true);
});

test('tranche slot index progresses through the day', () => {
  assert.equal(currentTrancheSlot(9 * 60 + 35), 1);
  assert.equal(currentTrancheSlot(12 * 60), 3);
  assert.equal(currentTrancheSlot(15 * 60 + 50), 6);
});

// --- price parsing ---------------------------------------------------------

test('stooq quote and daily CSV parsing', () => {
  const quote = 'Symbol,Date,Time,Open,High,Low,Close,Volume\nSPY.US,2026-12-24,22:00:00,735.10,740.47,734.00,740.23,1234567\n';
  assert.equal(parseStooqQuoteCsv(quote), 740.23);
  assert.equal(parseStooqQuoteCsv('Symbol,Date\nN/D,N/D\n'), null);
  assert.equal(parseStooqQuoteCsv(''), null);
  const daily = 'Date,Open,High,Low,Close,Volume\n2026-12-22,730,735,729,734.5,100\n2026-12-23,735,738,733,737.25,110\n2026-12-24,737,741,736,740.23,90\n';
  assert.deepEqual(parseStooqDailyCsv(daily), [734.5, 737.25, 740.23]);
  assert.deepEqual(parseStooqDailyCsv('nope'), []);
});

test('yahoo chart parsing drops null closes', () => {
  const doc = {
    chart: {
      result: [{
        meta: { regularMarketPrice: 740.23 },
        indicators: { quote: [{ close: [730.1, null, 735.2, 740.23] }] },
      }],
    },
  };
  const parsed = parseYahooChart(doc);
  assert.equal(parsed.price, 740.23);
  assert.deepEqual(parsed.closes, [730.1, 735.2, 740.23]);
  assert.deepEqual(parseYahooChart({}), { price: null, closes: [], marketTime: null });
  assert.deepEqual(parseYahooChart(null), { price: null, closes: [], marketTime: null });
  const timed = parseYahooChart({
    chart: { result: [{ meta: { regularMarketPrice: 10, regularMarketTime: 1767000000 },
      indicators: { quote: [{ close: [9, 10] }] } }] },
  });
  assert.equal(timed.marketTime, 1767000000);
});

test('price sanity: positive and within 20% of reference', () => {
  assert.equal(priceIsSane(740, 735), true);
  assert.equal(priceIsSane(0, 735), false);
  assert.equal(priceIsSane(-5, 735), false);
  assert.equal(priceIsSane(Number.NaN, 735), false);
  assert.equal(priceIsSane(900, 735), false); // +22% jump: broken feed
  assert.equal(priceIsSane(740, null), true);
});

// --- account / positions shapes --------------------------------------------

test('account and positions parsing is defensive', () => {
  assert.deepEqual(parseAccount({ equity: '100000.50', cash: '55000' }),
    { equity: 100000.5, cash: 55000 });
  assert.deepEqual(parseAccount({}), { equity: null, cash: null });
  const pos = parsePositions({
    items: [
      { symbol: 'SPY', qty: '25.5', mark_price: '740.23', avg_entry_price: '730.00' },
      { symbol: 'aapl', qty: 10 },
      { qty: 5 },
    ],
  });
  assert.equal(pos.SPY.qty, 25.5);
  assert.equal(pos.SPY.avgEntry, 730);
  assert.equal(pos.AAPL.qty, 10);
  assert.deepEqual(parsePositions({}), {});
});

// --- order tagging persistence ---------------------------------------------

test('client_order_id counter persists across restarts, never repeats', () => {
  const dir = mkdtempSync(join(tmpdir(), 'psw-state-'));
  try {
    const state = defaultState();
    const id1 = nextClientOrderId(state, 'deadbeef');
    saveState(dir, state);
    const reloaded = loadState(dir);
    const id2 = nextClientOrderId(reloaded, 'deadbeef');
    assert.equal(id1, 'mf1.deadbeef.1');
    assert.equal(id2, 'mf1.deadbeef.2');
    assert.match(id2, /^mf1\.[0-9a-f]{8}\.\d+$/);
    saveState(dir, reloaded);
    assert.equal(loadState(dir).seq, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- bind nonce ------------------------------------------------------------

test('bind nonce matches independently computed vectors', () => {
  // Vectors computed with Python hashlib + base64.b32encode.
  assert.equal(
    computeBindNonce('predicted-stocks-week-01', 'acct_test_123', 'agt_test_456'),
    'mf1:lu72zmnoyq2rosaxttf2s5lotavp66wlauqi7b7y',
  );
  assert.equal(
    computeBindNonce('predicted-stocks-week-01', 'user-0001', 'agt_abcdefghijklmnopqrstuvwxyz'),
    'mf1:aevnvk5b6ixz6k2c7fk6g53qptkciujnj2ujs3op',
  );
  assert.match(computeBindNonce('s', 'a', 'b'), /^mf1:[a-z2-7]{40}$/);
  assert.equal(toLowerBase32(Buffer.from('f')), 'my');
  assert.equal(toLowerBase32(Buffer.from('fo')), 'mzxq');
  assert.equal(toLowerBase32(Buffer.from('foo')), 'mzxw6');
});

test('bind order is the never-filling BTC-USD resting limit', () => {
  const order = buildBindOrder('mf1:' + 'a'.repeat(40));
  assert.deepEqual(order, {
    client_order_id: 'mf1:' + 'a'.repeat(40),
    symbol: 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: '0.0001',
    limit_price: '1',
    time_in_force: 'gtc',
  });
});

// --- reviser fixes -----------------------------------------------------------

test('fill floor: last-session late start keeps splitting past trancheDone', () => {
  // First cycle 15:30 on the last session: 3 capped tranche buys.
  const first = planOrders({
    equity: EQUITY, prices: PRICES, positions: NO_POS, weights: FULL_W,
    etMinutes: 15 * 60 + 30, sessionOrders: 0, totalOrders: 0, sessionsLeft: 1,
  });
  assert.equal(first.orders.length, 3);
  // Next cycle the tranche slots are used up, but 12 orders are still owed:
  // split buys must continue or the >=10 fills gate is unreachable.
  const held = {
    SPY: { qty: 8000 / 700 }, AAPL: { qty: 8000 / 250 }, NVDA: { qty: 8000 / 180 },
  };
  const next = planOrders({
    equity: EQUITY, prices: PRICES, positions: held, weights: FULL_W,
    etMinutes: 15 * 60 + 32, sessionOrders: 3, totalOrders: 3, sessionsLeft: 1,
    trancheDone: new Set(['SPY', 'AAPL', 'NVDA']),
  });
  assert.equal(next.orders.length, 3);
  assert.ok(next.orders.every((o) => o.reason === 'fill-floor-split' && o.side === 'buy'));
});

test('fill floor: urgent when today owes more than a normal session', () => {
  // Missed session 1 entirely: on session 2 morning (before 13:05) the
  // floor is already active because today owes 10, not 5.
  const held = { SPY: { qty: (0.18 * EQUITY) / 700 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 10 * 60,
    sessionOrders: 0, totalOrders: 0, sessionsLeft: 2,
  });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].reason, 'fill-floor-trim');
  // Normal first session morning: no urgency, no trim churn.
  const calm = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 10 * 60,
    sessionOrders: 0, totalOrders: 0, sessionsLeft: 3,
  });
  assert.equal(calm.orders.length, 0);
});

test('fill floor stops once the total target is projected to be met', () => {
  const held = { SPY: { qty: (0.18 * EQUITY) / 700 }, AAPL: { qty: 0 }, NVDA: { qty: 0 } };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: { SPY: 0.18, AAPL: 0, NVDA: 0 }, etMinutes: 14 * 60,
    sessionOrders: 0, totalOrders: 15, sessionsLeft: 1,
  });
  assert.equal(orders.length, 0);
});

test('small equity: $10 band floor lets tranches reach the fills gate', () => {
  assert.equal(minOrderUsd(250), 10);
  assert.equal(minOrderUsd(10000), 50); // 0.5% band dominates from $2k up
  const { orders } = planOrders({
    equity: 250, prices: PRICES, positions: NO_POS, weights: FULL_W,
    etMinutes: 9 * 60 + 40, sessionOrders: 0, totalOrders: 0, sessionsLeft: 3,
  });
  assert.equal(orders.length, 3);
  assert.ok(orders.every((o) => o.notionalUsd >= 10 && o.notionalUsd <= 0.08 * 250));
});

test('full-exit sells carry exact held qty; sell qty never rounds up', () => {
  const held = { SPY: { qty: 0 }, AAPL: { qty: 40.1234567, avgEntry: 270 }, NVDA: { qty: 0 } };
  const { orders } = planOrders({
    equity: EQUITY, prices: PRICES, positions: held,
    weights: FULL_W, etMinutes: 11 * 60,
  });
  const stop = orders.find((o) => o.symbol === 'AAPL');
  assert.equal(stop.qty, 40.1234567);
  assert.equal(formatSellQty(40.1234567), '40.123456'); // floored, not 40.123457
  assert.equal(formatSellQty(0.5), '0.500000');
});

test('price freshness: stale quotes are rejected, fresh ones pass', () => {
  const nowMs = Date.parse('2026-12-28T15:00:00Z');
  assert.equal(priceIsFresh(nowMs / 1000 - 600, nowMs), true); // 10 min old
  assert.equal(priceIsFresh(nowMs / 1000 - 46 * 60, nowMs), false);
  assert.equal(priceIsFresh(nowMs / 1000 - 4 * 86400, nowMs), false); // Friday close
  assert.equal(priceIsFresh(null, nowMs), false);
  const dated = parseStooqQuoteCsvDated(
    'Symbol,Date,Time,Open,High,Low,Close,Volume\nSPY.US,2026-12-24,22:00:00,1,1,1,740.23,1\n');
  assert.deepEqual(dated, { price: 740.23, date: '2026-12-24' });
});

test('corrupt state recovers counter from backup; double corruption refuses', () => {
  const dir = mkdtempSync(join(tmpdir(), 'psw-state-'));
  try {
    const state = defaultState();
    nextClientOrderId(state, 'deadbeef');
    saveState(dir, state); // seq=1
    nextClientOrderId(state, 'deadbeef');
    saveState(dir, state); // seq=2, .bak holds seq=1
    writeFileSync(join(dir, 'state.json'), '{torn', 'utf8');
    assert.equal(loadState(dir).seq, 1); // backup, never a reset to 0
    writeFileSync(join(dir, 'state.json.bak'), '{torn', 'utf8');
    assert.throws(() => loadState(dir), /refusing to reset the order counter/);
    // A state file with a non-numeric counter is corrupt, not fresh.
    writeFileSync(join(dir, 'state.json'), '{"seq":"x"}', 'utf8');
    assert.throws(() => loadState(dir), /refusing to reset/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
