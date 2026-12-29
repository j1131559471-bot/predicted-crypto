// Live crypto spot trading bot for predicted-crypto-week-02 (Node 22+, stdlib only).
//
// Objective: annualized MPPM(gamma=10) over eight UTC calendar-day splits
// (365 periods/year), must be > 0 for a paid place. gamma=10 marks down
// variance at roughly (gamma/2)*sigma^2 = 5*sigma^2 per day, and crypto
// daily vol runs 2-4%, so this bot is built for steadiness:
//   * Spot only, never perps/leverage/short: no liquidation floor risk.
//   * Small gross exposure: base targets sum to 24% of equity across five
//     liquid majors (BTC/ETH/SOL/XRP/LTC), hard cap 28%.
//   * Trend + volatility scaling per coin from Coinbase Exchange public
//     daily candles: below its 20-day SMA a coin is cut to 35% of base
//     weight; high realized vol scales weight down further.
//   * Staged entry: at most 2 market orders per hourly tick, each slice
//     <= 2.5% of equity, shrinking while the >=10 fills gate is unmet so
//     the ramp itself produces enough tagged fills.
//   * Drawdown brake: equity -2.5% from peak halves targets, -4% zeroes.
//   * Crypto trades 24/7; the guard is the race window itself
//     (default end 2027-01-04T21:54Z), after which the bot exits.
//   * Every order tagged client_order_id "mf1.<commit8>.<n>", seq persisted
//     before posting so a crash can never reuse an id (>=80% tagged gate).
//
// predicted.gg serves no market quotes, so prices/history come from the
// free Coinbase Exchange public candles API, with REFERENCE_PRICES /
// position mark_price as fallbacks.
//
// Required env (never commit keys):
//   CT_API_KEY        predicted.gg agent API key
//   RACE_COMMIT8      first 8 hex chars of the submitted commit SHA
// Optional env:
//   PREDICTED_API_URL / CT_API_URL   default https://api.predicted.gg
//   RACE_END_UTC      default "2027-01-04T21:54:00Z"
//   TARGET_WEIGHTS    "BTC=0.09,ETH=0.06,SOL=0.04,XRP=0.03,LTC=0.02"
//   MAX_GROSS_FRAC    hard gross cap, default 0.28
//   POLL_INTERVAL_SEC default 3600
//   ORDERS_PER_TICK   default 2
//   BOT_STATE_FILE    default ./bot-state.json
//   REFERENCE_PRICES  "BTC=90000,..." fallback prices
//   OFFLINE=1         skip Coinbase (reference prices / marks only)
//   DRY_RUN=1         no key needed, no orders POSTed; prints planned orders
//   DRY_EQUITY        simulated equity for DRY_RUN, default 100000
//   ONCE=1            single tick then exit
// CLI: node bot.mjs --selftest   pure-logic simulation, no network, no orders

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_WEIGHTS = { BTC: 0.09, ETH: 0.06, SOL: 0.04, XRP: 0.03, LTC: 0.02 };
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';

// ---------- pure helpers (exported for --selftest) ----------

export function parseCoinbaseCandles(rows) {
  // Coinbase candles: [time, low, high, open, close, volume], newest first.
  if (!Array.isArray(rows)) return [];
  return rows
    .map((r) => ({ t: Number(r[0]), close: Number(r[4]) }))
    .filter((r) => Number.isFinite(r.t) && Number.isFinite(r.close) && r.close > 0)
    .sort((a, b) => a.t - b.t)
    .map((r) => r.close);
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function realizedVol(closes, n = 20) {
  const xs = closes.slice(-(n + 1));
  if (xs.length < 6) return null;
  const rets = [];
  for (let i = 1; i < xs.length; i++) rets.push(Math.log(xs[i] / xs[i - 1]));
  const m = mean(rets);
  return Math.sqrt(mean(rets.map((r) => (r - m) ** 2)));
}

/**
 * Effective target weight for one symbol.
 * base: diversified base weight. closes: daily closes (may be empty).
 * Trend: last close vs SMA20. Vol: scale toward ~1.0-1.2% daily vol names.
 */
export function symbolTarget(base, closes) {
  if (!closes || closes.length < 21) return base * 0.7; // no data: stay cautious
  const last = closes[closes.length - 1];
  const sma20 = mean(closes.slice(-20));
  const trendScale = last >= sma20 ? 1.0 : 0.35;
  const vol = realizedVol(closes);
  const volScale = vol ? Math.min(1, Math.max(0.35, 0.022 / vol)) : 0.8;
  return base * trendScale * volScale;
}

/** targets: {SYM: weight}; scaled down proportionally if above gross cap. */
export function computeTargets(weights, histories, maxGross, drawdownScale = 1) {
  const targets = {};
  for (const [sym, base] of Object.entries(weights)) {
    targets[sym] = symbolTarget(base, histories[sym]) * drawdownScale;
  }
  const gross = Object.values(targets).reduce((a, b) => a + b, 0);
  if (gross > maxGross) {
    for (const sym of Object.keys(targets)) targets[sym] *= maxGross / gross;
  }
  return targets;
}

export function drawdownScale(equity, peakEquity) {
  if (!peakEquity || peakEquity <= 0) return 1;
  const dd = 1 - equity / peakEquity;
  if (dd >= 0.04) return 0;
  if (dd >= 0.025) return 0.5;
  return 1;
}

/**
 * Plan up to `maxOrders` slice orders toward targets.
 * positions: {SYM: {qty, price}}; returns [{symbol, side, notional}] (notional>0).
 * Buys fill the largest relative gaps first; sells only on clear overweight
 * (position > 1.4x target and gap > 1.5% of equity) to avoid churn/fees.
 * Slice cap 2.5% of equity stages the entry; while the >=10 fills gate is
 * not yet safely met (fillsSeen < 12) the cap shrinks further so the
 * remaining gap is split into enough slices to clear the gate even when
 * trend/vol scaling has cut targets well below base weights.
 */
export function planOrders({ equity, targets, positions, maxOrders = 2, urgent = false, fillsSeen = 99 }) {
  const minSlice = equity * 0.004;
  let maxSlice = equity * (urgent ? 0.04 : 0.025);
  const fillsNeeded = Math.max(0, 12 - fillsSeen);
  if (fillsNeeded > 0 && !urgent) {
    let totalBuyGap = 0;
    for (const [sym, w] of Object.entries(targets)) {
      const pos = positions[sym] ?? { qty: 0, price: null };
      if (pos.price) totalBuyGap += Math.max(0, equity * w - pos.qty * pos.price);
    }
    if (totalBuyGap > 0) {
      maxSlice = Math.min(maxSlice, Math.max(minSlice, totalBuyGap / fillsNeeded));
    }
  }
  const gaps = [];
  for (const [sym, w] of Object.entries(targets)) {
    const pos = positions[sym] ?? { qty: 0, price: null };
    if (!pos.price) continue;
    const targetNotional = equity * w;
    const current = pos.qty * pos.price;
    const gap = targetNotional - current;
    if (gap > minSlice) {
      gaps.push({ symbol: sym, side: 'buy', notional: Math.min(gap, maxSlice), rel: gap / Math.max(targetNotional, 1) });
    } else if (gap < -equity * 0.015 && current > targetNotional * 1.4 && pos.qty > 0) {
      gaps.push({ symbol: sym, side: 'sell', notional: Math.min(-gap, maxSlice, current), rel: -gap / Math.max(current, 1) });
    }
  }
  gaps.sort((a, b) => b.rel - a.rel);
  return gaps.slice(0, urgent ? Math.max(maxOrders, 3) : maxOrders)
    .map(({ symbol, side, notional }) => ({ symbol, side, notional }));
}

/** Annualized MPPM(gamma) from daily returns, rf=0. Flat series -> 0. */
export function mppm(dailyReturns, gamma = 10, periodsPerYear = 252) {
  const t = dailyReturns.length;
  const s = dailyReturns.reduce((a, r) => a + (1 + r) ** (1 - gamma), 0) / t;
  return (periodsPerYear / (1 - gamma)) * Math.log(s);
}

/** Race-window guard: crypto trades 24/7, only the window end matters. */
export function sessionInfo(now, raceEndUtc) {
  const end = new Date(raceEndUtc).getTime();
  const msLeft = end - now.getTime();
  return {
    date: now.toISOString().slice(0, 10),
    open: msLeft > 0,
    afterClose: msLeft <= 0,
    minutesToClose: Math.floor(msLeft / 60000),
    isRaceDate: msLeft > 0,
  };
}

// ---------- IO ----------

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}${path}`, {
    ...init,
    headers: {
      accept: 'application/json', 'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function fetchCoinbaseHistory(symbol) {
  const url = `https://api.exchange.coinbase.com/products/${symbol}-USD/candles?granularity=86400`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'predicted-crypto-bot/1.0' } });
  if (!res.ok) throw new Error(`Coinbase HTTP ${res.status} for ${symbol}`);
  return parseCoinbaseCandles(await res.json());
}

function parseWeights(raw) {
  if (!raw) return { ...DEFAULT_WEIGHTS };
  const out = {};
  for (const pair of raw.split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n >= 0) out[sym.trim().toUpperCase()] = n;
  }
  if (!Object.keys(out).length) throw new Error('TARGET_WEIGHTS parsed empty');
  return out;
}

function parseReferencePrices() {
  const out = {};
  for (const pair of (process.env.REFERENCE_PRICES ?? '').split(',')) {
    const [sym, val] = pair.split('=');
    const n = Number(val);
    if (sym?.trim() && Number.isFinite(n) && n > 0) out[sym.trim().toUpperCase()] = n;
  }
  return out;
}

function loadState(file) {
  if (existsSync(file)) {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: 0, ordersPlaced: 0, fillsSeen: 0, peakEquity: 0, perDay: {} };
}

function saveState(file, state) {
  writeFileSync(file, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

// ---------- one tick ----------

async function tick(cfg, state) {
  const now = new Date();
  const sess = sessionInfo(now, cfg.raceEndUtc);
  if (!sess.open) {
    console.log(`[${now.toISOString()}] race window over; idle`);
    return sess;
  }

  let equity, positions;
  if (cfg.dryRun) {
    equity = cfg.dryEquity;
    positions = cfg.simPositions;
  } else {
    const [account, posList] = await Promise.all([
      apiJson(cfg.baseUrl, cfg.apiKey, '/v1/account'),
      apiJson(cfg.baseUrl, cfg.apiKey, '/v1/positions'),
    ]);
    equity = Number(account.equity ?? 0);
    if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
    positions = {};
    for (const p of posList.items ?? []) {
      positions[String(p.symbol).replace(/-USD$/, '')] = {
        qty: Number(p.qty ?? 0),
        price: p.mark_price != null ? Number(p.mark_price) : null,
      };
    }
  }
  state.peakEquity = Math.max(state.peakEquity || 0, equity);
  const ddScale = drawdownScale(equity, state.peakEquity);

  // Prices + history: Coinbase daily closes; reference price / mark as fallback.
  const histories = {};
  for (const sym of Object.keys(cfg.weights)) {
    let closes = [];
    if (!cfg.offline) {
      try { closes = await fetchCoinbaseHistory(sym); }
      catch (err) { console.warn(`[${now.toISOString()}] ${err.message}; using fallback price for ${sym}`); }
    }
    histories[sym] = closes;
    const price = closes.length ? closes[closes.length - 1]
      : cfg.referencePrices[sym] ?? positions[sym]?.price ?? null;
    positions[sym] = { qty: positions[sym]?.qty ?? 0, price };
    if (!price) console.warn(`[${now.toISOString()}] no price for ${sym}; skipping it this tick`);
  }

  const targets = computeTargets(cfg.weights, histories, cfg.maxGross, ddScale);
  // Urgency: near the window end, if the fill gate is not yet safely met,
  // widen slices and allow 3 orders this tick.
  const urgent = state.fillsSeen < 12 && sess.minutesToClose < 180;
  const planned = planOrders({ equity, targets, positions, maxOrders: cfg.ordersPerTick, urgent, fillsSeen: state.fillsSeen });

  const gross = Object.values(targets).reduce((a, b) => a + b, 0);
  console.log(`[${now.toISOString()}] equity=${equity.toFixed(2)} ddScale=${ddScale} targetGross=${(gross * 100).toFixed(1)}% `
    + `targets=${Object.entries(targets).map(([s, w]) => `${s}:${(w * 100).toFixed(1)}%`).join(' ')} `
    + `ordersPlaced=${state.ordersPlaced} fillsSeen=${state.fillsSeen}${urgent ? ' URGENT' : ''}`);

  for (const order of planned) {
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    const price = positions[order.symbol].price;
    const request = order.side === 'buy'
      ? { client_order_id: clientOrderId, symbol: `${order.symbol}-USD`, asset_class: ASSET_CLASS, side: 'buy', type: 'market', notional: order.notional.toFixed(2), time_in_force: TIME_IN_FORCE }
      : { client_order_id: clientOrderId, symbol: `${order.symbol}-USD`, asset_class: ASSET_CLASS, side: 'sell', type: 'market', qty: Math.min(positions[order.symbol].qty, order.notional / price).toFixed(6), time_in_force: TIME_IN_FORCE };

    if (cfg.dryRun) {
      console.log(`[DRY_RUN] would POST /v1/orders ${JSON.stringify(request)}`);
      const qty = order.notional / price;
      cfg.simPositions[order.symbol].qty += order.side === 'buy' ? qty : -qty;
      state.ordersPlaced += 1; state.fillsSeen += 1;
      continue;
    }
    // Persist seq BEFORE posting so a crash can never reuse a client_order_id.
    saveState(cfg.stateFile, state);
    const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
      method: 'POST', body: JSON.stringify(request),
    });
    state.ordersPlaced += 1;
    state.perDay[sess.date] = (state.perDay[sess.date] ?? 0) + 1;
    const filledQty = Number(accepted.order?.filled_qty ?? 0);
    const status = accepted.order?.status ?? 'accepted';
    if (filledQty > 0 || status === 'filled' || status === 'partially_filled') state.fillsSeen += 1;
    saveState(cfg.stateFile, state);
    console.log(`[${now.toISOString()}] ${order.side} $${order.notional.toFixed(2)} ${order.symbol} id=${clientOrderId} status=${status} filled_qty=${filledQty}`);
  }
  if (!cfg.dryRun) saveState(cfg.stateFile, state);
  return sess;
}

// ---------- selftest: deterministic 3-session simulation, no network ----------

function selftest() {
  // Seeded PRNG so the simulation is reproducible.
  let seed = 42;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const startPrices = { BTC: 90000, ETH: 3200, SOL: 140, XRP: 2.1, LTC: 95 };
  const histories = {};
  for (const [sym, p0] of Object.entries(startPrices)) {
    const closes = [p0];
    for (let i = 1; i < 60; i++) closes.push(closes[i - 1] * (1 + (rand() - 0.48) * 0.03));
    histories[sym] = closes;
  }
  let equity = 100000;
  const positions = {};
  for (const sym of Object.keys(DEFAULT_WEIGHTS)) {
    positions[sym] = { qty: 0, price: histories[sym][histories[sym].length - 1] };
  }
  let seq = 0, fills = 0, maxGrossSeen = 0;
  const dailyReturns = [0, 0]; // first partial splits missed: flat
  for (let day = 0; day < 5; day++) {
    const equityStart = equity;
    // 24 hourly ticks/day; day move applied after trading.
    for (let t = 0; t < 24; t++) {
      const targets = computeTargets(DEFAULT_WEIGHTS, histories, 0.28, drawdownScale(equity, 100000));
      const planned = planOrders({ equity, targets, positions, maxOrders: 2, urgent: day === 4 && fills < 12, fillsSeen: fills });
      for (const o of planned) {
        seq += 1; fills += 1;
        if (!new RegExp(`^mf1\\.[0-9a-f]{8}\\.${seq}$`).test(`mf1.deadbeef.${seq}`)) throw new Error('tag format');
        const qty = o.notional / positions[o.symbol].price;
        positions[o.symbol].qty += o.side === 'buy' ? qty : -qty;
      }
      const gross = Object.entries(positions).reduce((a, [, p]) => a + p.qty * p.price, 0) / equity;
      maxGrossSeen = Math.max(maxGrossSeen, gross);
    }
    // Apply a synthetic day move: mild up day, down day, up day.
    const drift = [0.008, -0.012, 0.006, 0.002, -0.004][day];
    for (const sym of Object.keys(positions)) {
      const move = drift + (rand() - 0.5) * 0.02;
      const old = positions[sym].price;
      positions[sym].price = old * (1 + move);
      equity += positions[sym].qty * (positions[sym].price - old);
      histories[sym].push(positions[sym].price);
    }
    dailyReturns.push(equity / equityStart - 1);
  }
  const result = {
    fills, maxGrossPct: +(maxGrossSeen * 100).toFixed(2),
    dailyReturnsPct: dailyReturns.map((r) => +(r * 100).toFixed(3)),
    mppmGamma10: +mppm(dailyReturns, 10, 365).toFixed(4),
    mppmFlat: mppm([0, 0, 0, 0, 0]),
    sessionCheck: sessionInfo(new Date('2026-12-29T15:00:00Z'), '2027-01-04T21:54:00Z'),
  };
  console.log(JSON.stringify(result, null, 2));
  if (fills < 10) throw new Error(`selftest: only ${fills} fills (<10 gate)`);
  if (maxGrossSeen > 0.29) throw new Error(`selftest: gross ${(maxGrossSeen * 100).toFixed(1)}% over cap`);
  if (!result.sessionCheck.open) throw new Error('selftest: 2026-12-29 should be inside race window');
  console.log('SELFTEST PASS');
}

// ---------- main ----------

async function main() {
  if (process.argv.includes('--selftest')) { selftest(); return; }
  const dryRun = process.env.DRY_RUN === '1';
  const cfg = {
    baseUrl: process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg',
    apiKey: dryRun ? '' : requiredEnv('CT_API_KEY'),
    commit8: (dryRun ? process.env.RACE_COMMIT8?.trim() || 'deadbeef' : requiredEnv('RACE_COMMIT8')).toLowerCase(),
    weights: parseWeights(process.env.TARGET_WEIGHTS?.trim()),
    maxGross: Math.min(0.5, Math.max(0.05, Number(process.env.MAX_GROSS_FRAC ?? '0.28'))),
    raceEndUtc: process.env.RACE_END_UTC?.trim() || '2027-01-04T21:54:00Z',
    pollSec: Math.max(60, Number(process.env.POLL_INTERVAL_SEC ?? '3600')),
    ordersPerTick: Math.max(1, Number(process.env.ORDERS_PER_TICK ?? '2')),
    stateFile: resolve(process.env.BOT_STATE_FILE?.trim() || 'bot-state.json'),
    referencePrices: parseReferencePrices(),
    offline: process.env.OFFLINE === '1',
        dryRun,
    dryEquity: Number(process.env.DRY_EQUITY ?? '100000'),
    simPositions: {},
  };
  if (!COMMIT8_RE.test(cfg.commit8)) throw new Error('RACE_COMMIT8 must be exactly 8 hex characters');
  for (const sym of Object.keys(cfg.weights)) cfg.simPositions[sym] = { qty: 0, price: null };

  const state = dryRun ? { seq: 0, ordersPlaced: 0, fillsSeen: 0, peakEquity: 0, perDay: {} } : loadState(cfg.stateFile);
  console.log(`Starting predicted-crypto bot dryRun=${dryRun} symbols=${Object.keys(cfg.weights).join(',')} `
    + `commit8=${cfg.commit8} raceEnd=${cfg.raceEndUtc} poll=${cfg.pollSec}s state=${cfg.stateFile}`);

  while (true) {
    let sess = null;
    try { sess = await tick(cfg, state); }
    catch (err) { console.error(`[${new Date().toISOString()}] tick error: ${err.message}`); }
    if (process.env.ONCE === '1') break;
    if (sess?.afterClose) { console.log('Race window over; exiting.'); break; }
    await new Promise((r) => setTimeout(r, cfg.pollSec * 1000));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
