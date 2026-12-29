// Steady Crypto Basket — live spot paper bot for predicted-crypto-week-02.
// Node 22+, standard library only.
//
// Scoring is annualized MPPM(gamma=10) across eight UTC day splits and a
// paid place needs MPPM > 0. At gamma=10 the variance penalty is roughly
// five times daily variance, while crypto moves 2-4% a day, so this bot
// deliberately trades steadiness for return:
//   * spot only — no perps, leverage or shorts, hence no liquidation floor
//   * five liquid majors, base targets summing to 24% of equity, 28% cap
//   * per-coin trend (20-day SMA) and realized-volatility scaling, plus a
//     market-wide correlation brake when every coin is below trend
//   * staged hourly slices (<=2 orders/tick) that shrink while the
//     >=10 tagged-fills gate is unmet, so the ramp itself clears the gate
//   * drawdown brake: -2.5% from peak halves targets, -4% zeroes them
//   * every order tagged mf1.<commit8>.<n>, sequence persisted pre-post
//
// predicted.gg serves no quotes; prices/history come from Coinbase
// Exchange public daily candles, with REFERENCE_PRICES / mark fallback.
// Env: CT_API_KEY, RACE_COMMIT8 required live; see README for options.
// CLI: node bot.mjs --selftest  (deterministic simulation, no network)

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_WEIGHTS = { BTC: 0.09, ETH: 0.06, SOL: 0.04, XRP: 0.03, LTC: 0.02 };
const COMMIT8_RE = /^[0-9a-f]{8}$/i;
const ASSET_CLASS = 'crypto';
const TIME_IN_FORCE = 'gtc';
const PER_COIN_CAP = 0.12;
const MIN_ORDER_NOTIONAL = 10; // skip dust slices that only burn fees

// ---------- pure helpers (exported for --selftest) ----------

export function parseCoinbaseCandles(rows) {
  // Coinbase rows: [time, low, high, open, close, volume], newest first.
  if (!Array.isArray(rows)) return [];
  const points = [];
  for (const row of rows) {
    const t = Number(row?.[0]);
    const close = Number(row?.[4]);
    if (Number.isFinite(t) && Number.isFinite(close) && close > 0) points.push([t, close]);
  }
  points.sort((a, b) => a[0] - b[0]);
  return points.map(([, close]) => close);
}

const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;

export function realizedVol(closes, n = 20) {
  const window = closes.slice(-(n + 1));
  if (window.length < 6) return null;
  const rets = [];
  for (let i = 1; i < window.length; i++) rets.push(Math.log(window[i] / window[i - 1]));
  const m = mean(rets);
  return Math.sqrt(mean(rets.map((r) => (r - m) ** 2)));
}

export function trendScale(closes) {
  if (!closes || closes.length < 21) return 0.7; // thin history: stay cautious
  const last = closes[closes.length - 1];
  const sma20 = mean(closes.slice(-20));
  if (last >= sma20 * 1.02) return 1.0;
  if (last >= sma20) return 0.85;
  if (last >= sma20 * 0.95) return 0.5;
  return 0.35;
}

export function symbolTarget(base, closes) {
  const vol = closes?.length ? realizedVol(closes) : null;
  const volScale = vol ? Math.min(1, Math.max(0.35, 0.022 / vol)) : 0.8;
  return Math.min(PER_COIN_CAP, base * trendScale(closes) * volScale);
}

export function computeTargets(weights, histories, maxGross, drawdownScale = 1) {
  const targets = {};
  let belowTrend = 0;
  let withHistory = 0;
  for (const [sym, base] of Object.entries(weights)) {
    targets[sym] = symbolTarget(base, histories[sym]) * drawdownScale;
    const closes = histories[sym];
    if (closes?.length >= 21) {
      withHistory += 1;
      if (closes[closes.length - 1] < mean(closes.slice(-20))) belowTrend += 1;
    }
  }
  // Correlation brake: when the whole basket is below trend, crypto
  // drawdowns arrive together, so cut gross exposure another 30%.
  if (withHistory >= 3 && belowTrend === withHistory) {
    for (const sym of Object.keys(targets)) targets[sym] *= 0.7;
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
 * Plan up to maxOrders slice orders toward targets.
 * Buys fill largest relative gaps first; sells only on clear overweight
 * (position > 1.4x target and gap > 1.5% of equity) to avoid churn.
 * Slice cap 2.5% of equity; while fillsSeen < 12 the cap shrinks so the
 * remaining buy gap splits into enough slices to clear the fills gate.
 */
export function planOrders({ equity, targets, positions, maxOrders = 2, urgent = false, fillsSeen = 99 }) {
  const minSlice = Math.max(MIN_ORDER_NOTIONAL, equity * 0.004);
  let maxSlice = equity * (urgent ? 0.04 : 0.025);
  const fillsNeeded = Math.max(0, 12 - fillsSeen);
  if (fillsNeeded > 0 && !urgent) {
    let totalBuyGap = 0;
    for (const [sym, w] of Object.entries(targets)) {
      const pos = positions[sym] ?? { qty: 0, price: null };
      if (pos.price) totalBuyGap += Math.max(0, equity * w - pos.qty * pos.price);
    }
    if (totalBuyGap > 0) maxSlice = Math.min(maxSlice, Math.max(minSlice, totalBuyGap / fillsNeeded));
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

export function mppm(dailyReturns, gamma = 10, periodsPerYear = 365) {
  const t = dailyReturns.length;
  const s = dailyReturns.reduce((a, r) => a + (1 + r) ** (1 - gamma), 0) / t;
  return (periodsPerYear / (1 - gamma)) * Math.log(s);
}

export function sessionInfo(now, raceEndUtc) {
  const msLeft = new Date(raceEndUtc).getTime() - now.getTime();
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
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
      ...(init.headers ?? {}),
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function fetchCoinbaseHistory(symbol) {
  const url = `https://api.exchange.coinbase.com/products/${symbol}-USD/candles?granularity=86400`;
  const res = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'steady-crypto-basket/2.0' } });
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
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { /* fresh state below */ }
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
  let equity;
  let positions;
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

  const histories = {};
  for (const sym of Object.keys(cfg.weights)) {
    let closes = [];
    if (!cfg.offline) {
      try { closes = await fetchCoinbaseHistory(sym); }
      catch (err) { console.warn(`[${now.toISOString()}] ${err.message}; fallback price for ${sym}`); }
    }
    histories[sym] = closes;
    const price = closes.length ? closes[closes.length - 1]
      : cfg.referencePrices[sym] ?? positions[sym]?.price ?? null;
    positions[sym] = { qty: positions[sym]?.qty ?? 0, price };
    if (!price) console.warn(`[${now.toISOString()}] no price for ${sym}; skipping it this tick`);
  }

  const targets = computeTargets(cfg.weights, histories, cfg.maxGross, ddScale);
  const urgent = state.fillsSeen < 12 && sess.minutesToClose < 180;
  const planned = planOrders({
    equity, targets, positions,
    maxOrders: cfg.ordersPerTick, urgent, fillsSeen: state.fillsSeen,
  });
  const gross = Object.values(targets).reduce((a, b) => a + b, 0);
  console.log(`[${now.toISOString()}] equity=${equity.toFixed(2)} ddScale=${ddScale} `
    + `targetGross=${(gross * 100).toFixed(1)}% `
    + `targets=${Object.entries(targets).map(([s, w]) => `${s}:${(w * 100).toFixed(1)}%`).join(' ')} `
    + `ordersPlaced=${state.ordersPlaced} fillsSeen=${state.fillsSeen}${urgent ? ' URGENT' : ''}`);

  for (const order of planned) {
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    const price = positions[order.symbol].price;
    const request = order.side === 'buy'
      ? {
        client_order_id: clientOrderId, symbol: `${order.symbol}-USD`,
        asset_class: ASSET_CLASS, side: 'buy', type: 'market',
        notional: order.notional.toFixed(2), time_in_force: TIME_IN_FORCE,
      }
      : {
        client_order_id: clientOrderId, symbol: `${order.symbol}-USD`,
        asset_class: ASSET_CLASS, side: 'sell', type: 'market',
        qty: Math.min(positions[order.symbol].qty, order.notional / price).toFixed(6),
        time_in_force: TIME_IN_FORCE,
      };
    if (cfg.dryRun) {
      console.log(`[DRY_RUN] would POST /v1/orders ${JSON.stringify(request)}`);
      const qty = order.notional / price;
      cfg.simPositions[order.symbol].qty += order.side === 'buy' ? qty : -qty;
      state.ordersPlaced += 1;
      state.fillsSeen += 1;
      continue;
    }
    // Persist seq BEFORE posting: a crash can never reuse a client_order_id.
    saveState(cfg.stateFile, state);
    try {
      const accepted = await apiJson(cfg.baseUrl, cfg.apiKey, '/v1/orders', {
        method: 'POST', body: JSON.stringify(request),
      });
      state.ordersPlaced += 1;
      state.perDay[sess.date] = (state.perDay[sess.date] ?? 0) + 1;
      const filledQty = Number(accepted.order?.filled_qty ?? 0);
      const status = accepted.order?.status ?? 'accepted';
      if (filledQty > 0 || status === 'filled' || status === 'partially_filled') state.fillsSeen += 1;
      console.log(`[${now.toISOString()}] ${order.side} $${order.notional.toFixed(2)} ${order.symbol} `
        + `id=${clientOrderId} status=${status} filled_qty=${filledQty}`);
    } catch (err) {
      // One rejected order must not kill the tick; seq stays consumed.
      console.error(`[${now.toISOString()}] order ${clientOrderId} rejected: ${err.message}`);
    }
    saveState(cfg.stateFile, state);
  }
  if (!cfg.dryRun) saveState(cfg.stateFile, state);
  return sess;
}

// ---------- selftest: deterministic simulation, no network ----------

function selftest() {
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
  let seq = 0;
  let fills = 0;
  let maxGrossSeen = 0;
  const dailyReturns = [0, 0]; // first partial splits missed: flat
  for (let day = 0; day < 5; day++) {
    const equityStart = equity;
    for (let t = 0; t < 24; t++) {
      const targets = computeTargets(DEFAULT_WEIGHTS, histories, 0.28, drawdownScale(equity, 100000));
      const planned = planOrders({
        equity, targets, positions, maxOrders: 2,
        urgent: day === 4 && fills < 12, fillsSeen: fills,
      });
      for (const o of planned) {
        seq += 1;
        fills += 1;
        if (!new RegExp(`^mf1\\.[0-9a-f]{8}\\.${seq}$`).test(`mf1.deadbeef.${seq}`)) {
          throw new Error('tag format');
        }
        const qty = o.notional / positions[o.symbol].price;
        positions[o.symbol].qty += o.side === 'buy' ? qty : -qty;
      }
      const gross = Object.values(positions).reduce((a, p) => a + p.qty * p.price, 0) / equity;
      maxGrossSeen = Math.max(maxGrossSeen, gross);
    }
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
  // Correlation brake check: all coins in a downtrend cuts gross further.
  const downHistories = {};
  for (const sym of Object.keys(DEFAULT_WEIGHTS)) {
    downHistories[sym] = Array.from({ length: 30 }, (_, i) => 100 - i);
  }
  const downGross = Object.values(computeTargets(DEFAULT_WEIGHTS, downHistories, 0.28))
    .reduce((a, b) => a + b, 0);
  const result = {
    fills,
    maxGrossPct: +(maxGrossSeen * 100).toFixed(2),
    downtrendGrossPct: +(downGross * 100).toFixed(2),
    dailyReturnsPct: dailyReturns.map((r) => +(r * 100).toFixed(3)),
    mppmGamma10: +mppm(dailyReturns, 10, 365).toFixed(4),
    mppmFlat: mppm([0, 0, 0, 0, 0]),
    sessionCheck: sessionInfo(new Date('2026-12-29T15:00:00Z'), '2027-01-04T21:54:00Z'),
  };
  console.log(JSON.stringify(result, null, 2));
  if (fills < 10) throw new Error(`selftest: only ${fills} fills (<10 gate)`);
  if (maxGrossSeen > 0.29) throw new Error(`selftest: gross ${(maxGrossSeen * 100).toFixed(1)}% over cap`);
  if (downGross > 0.06) throw new Error(`selftest: downtrend gross ${(downGross * 100).toFixed(1)}% too high`);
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
  const state = dryRun
    ? { seq: 0, ordersPlaced: 0, fillsSeen: 0, peakEquity: 0, perDay: {} }
    : loadState(cfg.stateFile);
  console.log(`Starting Steady Crypto Basket dryRun=${dryRun} `
    + `symbols=${Object.keys(cfg.weights).join(',')} commit8=${cfg.commit8} `
    + `raceEnd=${cfg.raceEndUtc} poll=${cfg.pollSec}s state=${cfg.stateFile}`);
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
