#!/usr/bin/env node
// Steady Crypto Basket — predicted-crypto-week-02 paper spot bot.
// Small diversified spot basket (BTC/ETH/SOL/XRP/LTC, base weights sum
// 24% of equity, gross cap 28%, per-coin cap 12%, rest in cash). Each
// weight is scaled by a 20-day trend filter (below the average -> 35%)
// and realised volatility; a correlation brake cuts further when the
// whole basket is below trend, and a drawdown governor halves exposure
// at -2.5% from peak equity and flattens it at -4%. Rebalancing is
// gradual: at most ORDERS_PER_TICK sliced market orders per hourly tick.
// Node 22+ standard library only; spot only, sells never exceed holdings.
//   node bot.mjs --selftest  deterministic offline simulation
//   node bot.mjs             live loop (ONCE=1 for a single tick)
//   DRY_RUN=1 / OFFLINE=1    print plan only / skip Coinbase prices
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const SYMBOLS = ["BTC", "ETH", "SOL", "XRP", "LTC"];
export const BASE_WEIGHTS = { BTC: 0.09, ETH: 0.06, SOL: 0.04, XRP: 0.03, LTC: 0.02 };
export const PER_COIN_CAP = 0.12;
export const DEFAULT_MAX_GROSS_FRAC = 0.28;
export const TREND_WINDOW = 20;
export const TREND_CUT = 0.35;
export const TARGET_ANNUAL_VOL = 0.6;
export const VOL_SCALE_MIN = 0.4;
export const VOL_SCALE_MAX = 1.15;
export const DRAWDOWN_HALVE = -0.025;
export const DRAWDOWN_FLAT = -0.04;
export const EARLY_FILL_THRESHOLD = 10;
export const EARLY_SLICE_FRAC = 0.025; // <=2.5% of equity per early slice
export const NORMAL_SLICE_FRAC = 0.05;
export const MIN_SLICE_USD = 25; // dust floor
// Sizing fallback for OFFLINE mode / selftest seeding only; the exchange
// always fills at the real market price.
export const REFERENCE_PRICES = { BTC: 95000, ETH: 3400, SOL: 210, XRP: 2.4, LTC: 105 };
const COINBASE_BASE = "https://api.exchange.coinbase.com";
const DEFAULT_API_URL = "https://api.predicted.gg";
const DEFAULT_RACE_END_UTC = "2027-01-04T21:54:00Z";

export function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

export function sma(values, window = TREND_WINDOW) {
  const slice = values.slice(-window);
  return slice.length ? slice.reduce((a, b) => a + b, 0) / slice.length : NaN;
}

// Annualised realised volatility from daily closes (log returns).
export function realisedVol(closes, window = TREND_WINDOW) {
  const slice = closes.slice(-(window + 1));
  if (slice.length < 3) return NaN;
  const rets = [];
  for (let i = 1; i < slice.length; i++) {
    if (slice[i - 1] > 0 && slice[i] > 0) rets.push(Math.log(slice[i] / slice[i - 1]));
  }
  if (rets.length < 2) return NaN;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance) * Math.sqrt(365);
}

// Manipulation-proof performance measure (Goetzmann et al.), rf = 0:
// MPPM = 1/(1-gamma) * ln(mean((1+r)^(1-gamma))). Gamma=10 heavily
// penalises left-tail losses. Constant r gives ln(1+r); zeros give 0.
export function mppm(returns, gamma = 10) {
  if (!Array.isArray(returns) || returns.length === 0) return 0;
  if (gamma === 1) {
    return returns.reduce((a, r) => a + Math.log1p(Math.max(r, -0.999999)), 0)
      / returns.length;
  }
  const exponent = 1 - gamma;
  let sum = 0;
  for (const r of returns) sum += Math.pow(1 + Math.max(r, -0.999999), exponent);
  return Math.log(sum / returns.length) / exponent;
}

// Coinbase candles arrive newest-first: [time, low, high, open, close, vol].
// Normalise to ascending objects, dropping malformed rows.
export function parseCoinbaseCandles(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const row of raw) {
    if (!Array.isArray(row) || row.length < 6) continue;
    const [time, low, high, open, close, volume] = row.map(Number);
    if (![time, low, high, open, close].every(Number.isFinite) || close <= 0) continue;
    out.push({ time, low, high, open, close, volume: Number.isFinite(volume) ? volume : 0 });
  }
  return out.sort((a, b) => a.time - b.time);
}

export function drawdownScale(equity, peakEquity) {
  if (!(peakEquity > 0) || !(equity > 0)) return 1;
  const dd = equity / peakEquity - 1;
  if (dd <= DRAWDOWN_FLAT) return 0;
  if (dd <= DRAWDOWN_HALVE) return 0.5;
  return 1;
}

// Core strategy: prices + daily close history -> target weights.
// Returns { targets, gross, downtrendCount, brake, ddScale, details }.
export function computeTargets({
  prices, history = {}, equity = 0, peakEquity = 0,
  baseWeights = BASE_WEIGHTS, maxGrossFrac = DEFAULT_MAX_GROSS_FRAC,
} = {}) {
  const symbols = Object.keys(baseWeights);
  const details = {};
  let downtrendCount = 0;
  for (const sym of symbols) {
    const closes = Array.isArray(history[sym]) ? history[sym].filter((c) => c > 0) : [];
    const price = prices?.[sym] > 0 ? prices[sym] : closes.at(-1) ?? NaN;
    const average = closes.length >= 5 ? sma(closes) : NaN;
    const belowTrend = Number.isFinite(average) && Number.isFinite(price) && price < average;
    if (belowTrend) downtrendCount += 1;
    const vol = realisedVol(closes);
    const volScale = Number.isFinite(vol) && vol > 0
      ? clamp(TARGET_ANNUAL_VOL / vol, VOL_SCALE_MIN, VOL_SCALE_MAX) : 1;
    details[sym] = {
      price, sma20: average, belowTrend, vol, volScale,
      trendFactor: belowTrend ? TREND_CUT : 1,
    };
  }
  // Correlation brake: the whole basket below trend means coins are
  // falling together, so cut beyond the per-coin trend factor.
  let brake = 1;
  if (symbols.length > 0 && downtrendCount === symbols.length) brake = 0.6;
  else if (downtrendCount >= Math.max(2, symbols.length - 1)) brake = 0.8;
  const ddScale = drawdownScale(equity, peakEquity);
  const targets = {};
  for (const sym of symbols) {
    const d = details[sym];
    targets[sym] = clamp(
      baseWeights[sym] * d.trendFactor * d.volScale * brake * ddScale, 0, PER_COIN_CAP);
  }
  // Gross cap: scale all weights down proportionally, keeping the shape.
  let gross = symbols.reduce((a, s) => a + targets[s], 0);
  if (gross > maxGrossFrac && gross > 0) {
    const k = maxGrossFrac / gross;
    for (const sym of symbols) targets[sym] *= k;
    gross = maxGrossFrac;
  }
  return { targets, gross, downtrendCount, brake, ddScale, details };
}

// ------------------------------------------------------------ configuration
// Parse "BTC=0.09,ETH=0.06,..."; unknown/non-positive entries ignored,
// empty result falls back to the base basket.
export function parseTargetWeights(text) {
  if (!text) return { ...BASE_WEIGHTS };
  const out = {};
  for (const part of String(text).split(",")) {
    const [rawSym, rawVal] = part.split("=").map((s) => s?.trim());
    const sym = rawSym?.toUpperCase();
    const val = Number(rawVal);
    if (SYMBOLS.includes(sym) && Number.isFinite(val) && val > 0) out[sym] = val;
  }
  return Object.keys(out).length ? out : { ...BASE_WEIGHTS };
}

function envFlag(name) {
  return process.env[name] === "1" || process.env[name]?.toLowerCase() === "true";
}

export function loadConfig() {
  const dryRun = envFlag("DRY_RUN");
  const apiKey = process.env.CT_API_KEY || "";
  const commit8 = (process.env.RACE_COMMIT8 || "").trim().toLowerCase();
  if (!dryRun) {
    if (!apiKey) throw new Error("CT_API_KEY is required in live mode (or set DRY_RUN=1)");
    if (!/^[0-9a-f]{8}$/.test(commit8)) {
      throw new Error("RACE_COMMIT8 must be exactly 8 hex characters in live mode");
    }
  } else if (commit8 && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error("RACE_COMMIT8, when set, must be exactly 8 hex characters");
  }
  const raceEnd = new Date(process.env.RACE_END_UTC || DEFAULT_RACE_END_UTC);
  if (Number.isNaN(raceEnd.getTime())) throw new Error("RACE_END_UTC is not a valid date");
  return {
    dryRun,
    offline: envFlag("OFFLINE"),
    once: envFlag("ONCE"),
    apiKey,
    commit8: commit8 || "00000000",
    apiUrl: (process.env.PREDICTED_API_URL || process.env.CT_API_URL || DEFAULT_API_URL)
      .replace(/\/+$/, ""),
    stateFile: process.env.BOT_STATE_FILE || "bot-state.json",
    raceEnd,
    ordersPerTick: Math.max(1, Math.floor(Number(process.env.ORDERS_PER_TICK) || 2)),
    pollSec: Math.max(60, Math.floor(Number(process.env.POLL_INTERVAL_SEC) || 3600)),
    maxGrossFrac: clamp(Number(process.env.MAX_GROSS_FRAC) || DEFAULT_MAX_GROSS_FRAC, 0.05, 0.5),
    baseWeights: parseTargetWeights(process.env.TARGET_WEIGHTS),
  };
}

// ------------------------------------------------------------------- state
// Persisted: order seq (client_order_id mf1.<commit8>.<n> never repeats),
// peak equity, lifetime counters. Seq is saved BEFORE each order is sent,
// so a crash mid-request skips a number instead of risking a duplicate.
export function loadState(file) {
  const fallback = { seq: 0, peakEquity: 0, ordersPlaced: 0, fillsSeen: 0 };
  try {
    if (!existsSync(file)) return { ...fallback };
    const p = JSON.parse(readFileSync(file, "utf8"));
    return {
      seq: Math.max(0, Math.floor(Number(p.seq) || 0)),
      peakEquity: Math.max(0, Number(p.peakEquity) || 0),
      ordersPlaced: Math.max(0, Math.floor(Number(p.ordersPlaced) || 0)),
      fillsSeen: Math.max(0, Math.floor(Number(p.fillsSeen) || 0)),
    };
  } catch { return { ...fallback }; }
}

export function saveState(file, state) {
  const tmp = join(dirname(file) || ".", `.${file.split("/").at(-1)}.tmp`);
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, file); // atomic: no half-written state after a crash
}

// -------------------------------------------------------------------- APIs
async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers || {}) },
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
  if (!res.ok) {
    throw new Error(`${options.method || "GET"} ${url} -> ${res.status}: `
      + `${body?.error || body?.message || text.slice(0, 200)}`);
  }
  return body;
}

function apiHeaders(cfg) { return { authorization: `Bearer ${cfg.apiKey}` }; }

export async function fetchAccount(cfg) {
  const body = await fetchJson(`${cfg.apiUrl}/v1/account`, { headers: apiHeaders(cfg) });
  const acct = body?.account ?? body ?? {};
  return {
    equity: Number(acct.equity ?? acct.portfolio_value ?? acct.balance ?? 0),
    cash: Number(acct.cash ?? acct.buying_power ?? 0),
  };
}

// Normalise positions to { BTC: qty }; bare array or wrapped, field
// variants tolerated, non-basket symbols left untouched.
export function normalisePositions(body) {
  const rows = Array.isArray(body) ? body : body?.positions ?? body?.data ?? [];
  const out = {};
  for (const row of rows) {
    const sym = String(row?.symbol ?? "").toUpperCase().replace(/-USD$/, "");
    const qty = Number(row?.qty ?? row?.quantity ?? row?.amount ?? 0);
    if (SYMBOLS.includes(sym) && Number.isFinite(qty) && qty !== 0) out[sym] = qty;
  }
  return out;
}

export async function fetchPositions(cfg) {
  return normalisePositions(
    await fetchJson(`${cfg.apiUrl}/v1/positions`, { headers: apiHeaders(cfg) }));
}

export async function placeOrder(cfg, order) {
  return fetchJson(`${cfg.apiUrl}/v1/orders`, {
    method: "POST",
    headers: apiHeaders(cfg),
    body: JSON.stringify({
      symbol: `${order.symbol}-USD`,
      asset_class: "crypto",
      side: order.side,
      qty: String(order.qty),
      order_type: "market",
      time_in_force: "gtc",
      client_order_id: order.clientOrderId,
    }),
  });
}

// Daily closes from Coinbase public candles. A failed symbol degrades to
// reference-price-only instead of aborting the tick.
export async function fetchHistory(symbols) {
  const history = {};
  const prices = {};
  await Promise.all(symbols.map(async (sym) => {
    try {
      const url = `${COINBASE_BASE}/products/${sym}-USD/candles?granularity=86400`;
      const candles = parseCoinbaseCandles(await fetchJson(url));
      history[sym] = candles.map((c) => c.close);
      if (candles.length) prices[sym] = candles.at(-1).close;
    } catch (err) {
      console.error(`coinbase ${sym}: ${err.message}`);
      history[sym] = [];
    }
    if (!(prices[sym] > 0)) prices[sym] = REFERENCE_PRICES[sym];
  }));
  return { history, prices };
}

// ------------------------------------------------------------ order planning
// At most ordersPerTick sliced orders toward targets. Sells of overweight
// coins first (gross falls before new buying), largest gap first within a
// side. Early slices (fills<10) <=2.5% of equity, later <=5%; dust gaps
// skipped; sells never exceed the quantity held.
export function planOrders({
  equity, holdingsQty = {}, prices, targets, fillsSeen = 0, ordersPerTick = 2,
}) {
  if (!(equity > 0)) return [];
  const sliceCapUsd = equity
    * (fillsSeen < EARLY_FILL_THRESHOLD ? EARLY_SLICE_FRAC : NORMAL_SLICE_FRAC);
  // Improvement: scale the dust floor with equity (0.05%, at least
  // MIN_SLICE_USD) so a large account does not waste its two orders
  // per tick chasing economically meaningless gaps.
  const dustUsd = Math.max(MIN_SLICE_USD, equity * 0.0005);
  const candidates = [];
  for (const sym of Object.keys(targets)) {
    const price = prices?.[sym];
    if (!(price > 0)) continue;
    const heldQty = Math.max(0, holdingsQty[sym] || 0);
    const gapUsd = targets[sym] * equity - heldQty * price;
    if (Math.abs(gapUsd) < dustUsd) continue;
    const sliceUsd = Math.min(Math.abs(gapUsd), sliceCapUsd);
    if (sliceUsd < dustUsd) continue;
    const side = gapUsd > 0 ? "buy" : "sell";
    let qty = sliceUsd / price;
    if (side === "sell") qty = Math.min(qty, heldQty);
    if (!(qty > 0)) continue;
    candidates.push({ symbol: sym, side, qty, notionalUsd: qty * price, gapUsd });
  }
  candidates.sort((a, b) => (a.side !== b.side
    ? (a.side === "sell" ? -1 : 1)
    : Math.abs(b.gapUsd) - Math.abs(a.gapUsd)));
  return candidates.slice(0, Math.max(0, ordersPerTick));
}

// -------------------------------------------------------------------- tick
export async function runTick(cfg, state) {
  if (Date.now() >= cfg.raceEnd.getTime()) {
    console.log(JSON.stringify({ event: "race_over", raceEnd: cfg.raceEnd.toISOString() }));
    return { done: true, newOrders: 0 };
  }
  let equity = 100_000; // paper default when no account is read (dry run)
  let holdingsQty = {};
  if (!cfg.dryRun) {
    equity = (await fetchAccount(cfg)).equity;
    holdingsQty = await fetchPositions(cfg);
  }
  const { history, prices } = cfg.offline
    ? { history: {}, prices: { ...REFERENCE_PRICES } }
    : await fetchHistory(Object.keys(cfg.baseWeights));
  if (equity > state.peakEquity) state.peakEquity = equity;
  if (!cfg.dryRun) saveState(cfg.stateFile, state);
  const { targets, gross, downtrendCount, brake, ddScale } = computeTargets({
    prices, history, equity, peakEquity: state.peakEquity,
    baseWeights: cfg.baseWeights, maxGrossFrac: cfg.maxGrossFrac,
  });
  const planned = planOrders({
    equity, holdingsQty, prices, targets,
    fillsSeen: state.fillsSeen, ordersPerTick: cfg.ordersPerTick,
  });
  let newOrders = 0;
  for (const order of planned) {
    state.seq += 1; // reserve the tag number before sending anything
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    if (cfg.dryRun) {
      console.log(JSON.stringify({ event: "dry_run_order", clientOrderId, ...order }));
      continue;
    }
    saveState(cfg.stateFile, state);
    try {
      const result = await placeOrder(cfg, { ...order, clientOrderId });
      state.ordersPlaced += 1;
      newOrders += 1;
      const status = String(result?.status ?? result?.order?.status ?? "").toLowerCase();
      if (!status || ["filled", "partially_filled", "accepted", "new"].includes(status)) {
        state.fillsSeen += 1;
      }
      saveState(cfg.stateFile, state);
    } catch (err) { // one rejected order must not abort the tick
      console.error(`order ${clientOrderId} rejected: ${err.message}`);
    }
  }
  console.log(JSON.stringify({
    event: "tick",
    ts: new Date().toISOString(),
    equity,
    held: Object.values(holdingsQty).filter((q) => q > 0).length,
    ordersPlaced: state.ordersPlaced,
    fillsSeen: state.fillsSeen,
    newOrders,
    targetGross: Number(gross.toFixed(4)),
    targetGrossPct: Number((gross * 100).toFixed(2)),
    downtrendCount, brake, ddScale, dryRun: cfg.dryRun,
  }));
  return { done: false, newOrders };
}

// ---------------------------------------------------------------- selftest
// Deterministic, network-free simulation: fixed sine-based noise (no RNG,
// identical every run). 40 seed days, an 18-day uptrend where the basket
// builds toward its capped target, then a 25-day downtrend where trend
// filter + correlation brake + drawdown governor pull gross far below
// normal. Four ticks per day, <=2 sliced orders each, filled at day price.
function syntheticReturn(day, coinIndex, drift) {
  return drift
    + 0.006 * Math.sin(day * 1.7 + coinIndex * 2.3)
    + 0.003 * Math.cos(day * 0.9 + coinIndex * 1.1);
}

export function runSelftest() {
  const failures = [];
  const check = (name, ok) => { if (!ok) failures.push(name); };

  const candles = parseCoinbaseCandles([
    [300, 9, 11, 10, 10.5, 5], [100, 7, 9, 8, 8.5, 3], [200, 8, 10, 9, 9.5, 4],
    ["bad", 1, 2, 3, 4, 5], [400, 1, 2, 3, 0, 5],
  ]);
  check("parseCoinbaseCandles sorts and filters",
    candles.length === 3 && candles[0].time === 100 && candles.at(-1).close === 10.5);
  check("mppm of zero returns is 0", Math.abs(mppm([0, 0, 0], 10)) < 1e-12);
  check("mppm of constant +1% is ln(1.01)",
    Math.abs(mppm([0.01, 0.01, 0.01], 10) - Math.log(1.01)) < 1e-9);
  check("mppm gamma=10 punishes a loss more than the mean return",
    mppm([0.02, 0.02, -0.05], 10) < (0.02 + 0.02 - 0.05) / 3);
  const capped = computeTargets({
    prices: { ...REFERENCE_PRICES }, history: {}, equity: 100_000, peakEquity: 100_000,
    baseWeights: { BTC: 0.2, ETH: 0.2, SOL: 0.2, XRP: 0.2, LTC: 0.2 }, maxGrossFrac: 0.28,
  });
  check("computeTargets respects per-coin and gross caps",
    capped.gross <= 0.28 + 1e-9
    && Object.values(capped.targets).every((w) => w <= PER_COIN_CAP + 1e-9));
  const earlyPlan = planOrders({
    equity: 100_000, holdingsQty: {}, prices: { ...REFERENCE_PRICES },
    targets: { ...BASE_WEIGHTS }, fillsSeen: 0, ordersPerTick: 2,
  });
  check("early slices <=2.5% of equity, max 2 per tick",
    earlyPlan.length === 2 && earlyPlan.every((o) => o.notionalUsd <= 2500 + 1e-6));

  const history = {};
  const prices = {};
  SYMBOLS.forEach((sym, i) => {
    history[sym] = [];
    let p = REFERENCE_PRICES[sym] * Math.exp(-0.003 * 40);
    for (let day = 0; day < 40; day++) {
      p *= 1 + syntheticReturn(day, i, 0.003);
      history[sym].push(p);
    }
    prices[sym] = p;
  });
  let cash = 100_000;
  const qty = Object.fromEntries(SYMBOLS.map((s) => [s, 0]));
  let peakEquity = cash;
  let fills = 0;
  let maxGrossPct = 0;
  let maxActualGrossPct = 0;
  const dailyReturns = [];
  const normalGrossSamples = [];
  const downtrendGrossSamples = [];
  const equityNow = () => cash + SYMBOLS.reduce((a, s) => a + qty[s] * prices[s], 0);
  const phases = [
    { days: 18, drift: 0.005, samples: normalGrossSamples },
    { days: 25, drift: -0.018, samples: downtrendGrossSamples },
  ];
  let day = 40;
  for (const phase of phases) {
    for (let d = 0; d < phase.days; d++, day++) {
      const startEquity = equityNow();
      SYMBOLS.forEach((sym, i) => {
        prices[sym] *= 1 + syntheticReturn(day, i, phase.drift);
        history[sym].push(prices[sym]);
      });
      for (let tick = 0; tick < 4; tick++) {
        const equity = equityNow();
        peakEquity = Math.max(peakEquity, equity);
        const { targets, gross } = computeTargets({ prices, history, equity, peakEquity });
        maxGrossPct = Math.max(maxGrossPct, gross * 100);
        if (tick === 0 && d >= phase.days - 5) phase.samples.push(gross * 100);
        const orders = planOrders({
          equity, holdingsQty: qty, prices, targets, fillsSeen: fills, ordersPerTick: 2,
        });
        for (const order of orders) {
          const notional = order.qty * prices[order.symbol];
          if (order.side === "buy") {
            if (notional > cash) continue;
            cash -= notional;
            qty[order.symbol] += order.qty;
          } else {
            cash += notional;
            qty[order.symbol] -= order.qty;
          }
          fills += 1;
        }
        const heldUsd = SYMBOLS.reduce((a, s) => a + qty[s] * prices[s], 0);
        maxActualGrossPct = Math.max(maxActualGrossPct, (heldUsd / equityNow()) * 100);
      }
      dailyReturns.push(equityNow() / startEquity - 1);
    }
  }
  const avg = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
  const normalGrossPct = avg(normalGrossSamples);
  const downtrendGrossPct = avg(downtrendGrossSamples);
  const mppmGamma10 = mppm(dailyReturns, 10);
  check("at least 10 fills", fills >= 10);
  check("max gross within 28% cap", maxGrossPct <= 28 + 1e-9);
  check("downtrend gross clearly below normal", downtrendGrossPct < normalGrossPct * 0.6);
  check("mppm gamma=10 is finite", Number.isFinite(mppmGamma10));
  check("equity stayed positive", equityNow() > 0);
  console.log(JSON.stringify({
    fills,
    maxGrossPct: Number(maxGrossPct.toFixed(2)),
    maxActualGrossPct: Number(maxActualGrossPct.toFixed(2)),
    normalGrossPct: Number(normalGrossPct.toFixed(2)),
    downtrendGrossPct: Number(downtrendGrossPct.toFixed(2)),
    mppmGamma10: Number(mppmGamma10.toFixed(6)),
    finalEquity: Number(equityNow().toFixed(2)),
    peakEquity: Number(peakEquity.toFixed(2)),
    simulatedDays: dailyReturns.length,
  }));
  if (failures.length) {
    console.log(`SELFTEST FAIL: ${failures.join("; ")}`);
    process.exitCode = 1;
  } else {
    console.log("SELFTEST PASS");
  }
}

// -------------------------------------------------------------------- main
async function main() {
  if (process.argv.includes("--selftest")) { runSelftest(); return; }
  const cfg = loadConfig();
  const state = loadState(cfg.stateFile);
  for (;;) {
    const { done } = await runTick(cfg, state);
    if (done || cfg.once) return;
    await new Promise((resolve) => setTimeout(resolve, cfg.pollSec * 1000));
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => { console.error(err.message); process.exitCode = 1; });
}
