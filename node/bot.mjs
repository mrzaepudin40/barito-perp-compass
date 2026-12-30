// Barito Perp Compass — live crypto perpetuals paper-trading bot for predicted.gg.
// Node 22+, standard library only. Runs outside the sandbox on the entrant's machine.
//
// Strategy (v1): cross-sectional momentum across the ten listed USD perpetuals.
// Every cycle the bot ranks coins by multi-horizon momentum scaled by realized
// volatility, goes long the strongest names and short the weakest, and sizes the
// book to a brave gross exposure because the race is scored on UTC daily splits
// with MPPM(gamma=10): a late entrant must earn several percent per remaining
// day, while a single liquidation scores the floor. A daily loss guard cuts
// exposure before a bad split can compound.
//
// Prices come from Hyperliquid's public API (predicted.gg serves no market
// data). Orders go to predicted.gg with asset_class "crypto", perpetual symbols
// only, tagged client_order_id "mf1.<commit8>.<n>".
//
// Environment:
//   CT_API_KEY     predicted.gg agent API key (never commit it)
//   RACE_COMMIT8   first 8 hex chars of the submitted commit SHA
//   STATE_PATH     JSON state file (default ../private/state.json relative to cwd)
//   DRY_RUN=1      compute and print the plan, send no orders
//   LOOP_MINUTES   keep cycling for this many minutes (default: single cycle)
//   POLL_SEC       seconds between cycles in loop mode (default 60)
//   GROSS_TARGET   gross exposure multiple of equity (default 2.2 in v1)

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const COINS = ['ADA', 'BTC', 'DOGE', 'ETH', 'HYPE', 'NEAR', 'SOL', 'UNI', 'XRP', 'ZEC'];
export const symbolOf = (coin) => `${coin}-PERP.HYPERLIQUID`;
export const coinOf = (symbol) => String(symbol).replace(/-PERP\.HYPERLIQUID$/, '');

const API_BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const HL_BASE = 'https://api.hyperliquid.xyz/info';
export const FLATTEN_AT = Date.parse('2027-01-02T22:45:00Z'); // flatten before the 23:48Z deadline
const ORDER_CAP_FRAC = 0.24; // venue caps one opening order at 25% of equity
const PER_ASSET_CAP = 0.9;   // max |notional| per coin, as a multiple of equity
const MIN_TRADE_FRAC = 0.02; // ignore deltas below 2% of equity (hysteresis)

async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).host}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

function api(apiKey, path, init = {}) {
  return fetchJson(`${API_BASE}${path}`, {
    ...init,
    headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...(init.headers ?? {}) },
  });
}

const hl = (body) => fetchJson(HL_BASE, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
});

/** Multi-horizon momentum score in daily-volatility units. Pure; unit-tested. */
export function momentumScore(closes) {
  if (!Array.isArray(closes) || closes.length < 100) return null;
  const last = closes[closes.length - 1];
  const ret = (bars) => last / closes[closes.length - 1 - bars] - 1;
  const rets = [];
  for (let i = closes.length - 96; i < closes.length; i++) {
    if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  }
  const vol15 = Math.sqrt(rets.reduce((a, b) => a + b * b, 0) / Math.max(1, rets.length));
  const dailyVol = Math.max(vol15 * Math.sqrt(96), 0.004);
  const blended = 0.15 * ret(4) + 0.35 * ret(16) + 0.3 * ret(48) + 0.2 * ret(96);
  return { score: blended / dailyVol, dailyVol, r1h: ret(4), r4h: ret(16), r12h: ret(48), r24h: ret(96) };
}

/** Target notionals (signed, USD) per coin. Pure; unit-tested. */
export function planTargets(scored, equity, grossTarget) {
  const ranked = [...scored].filter((s) => s && Number.isFinite(s.score)).sort((a, b) => b.score - a.score);
  const longs = ranked.slice(0, 3).filter((s) => s.score > 0.12);
  const shorts = ranked.slice(-3).filter((s) => s.score < -0.12);
  const picks = [
    ...longs.map((s) => ({ ...s, dir: 1 })),
    ...shorts.map((s) => ({ ...s, dir: -1 })),
  ];
  const targets = new Map();
  if (!picks.length || equity <= 0) return targets;
  const weights = picks.map((p) => Math.pow(Math.abs(p.score), 1.2) / Math.max(p.dailyVol, 0.01));
  const totalW = weights.reduce((a, b) => a + b, 0);
  picks.forEach((p, i) => {
    const notional = p.dir * Math.min(PER_ASSET_CAP * equity, (grossTarget * equity * weights[i]) / totalW);
    if (Math.abs(notional) >= 0.15 * equity) targets.set(p.coin, notional);
  });
  return targets;
}

/** Split a signed delta into venue-legal order chunks. Pure; unit-tested. */
export function chunkDelta(deltaUsd, equity) {
  const cap = ORDER_CAP_FRAC * equity;
  const chunks = [];
  let rest = deltaUsd;
  while (Math.abs(rest) > cap) {
    chunks.push(Math.sign(rest) * cap);
    rest -= Math.sign(rest) * cap;
  }
  if (Math.abs(rest) >= MIN_TRADE_FRAC * equity) chunks.push(rest);
  return chunks;
}

function loadState(path) {
  if (existsSync(path)) {
    try { return JSON.parse(readFileSync(path, 'utf8')); } catch { /* fall through */ }
  }
  return { seq: 0, day: null, dayStartEquity: null, haltedDay: null, cooldownUntil: {} };
}

function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(state, null, 2));
}

async function fetchMarket() {
  const now = Date.now();
  const [metaCtx, ...candleSets] = await Promise.all([
    hl({ type: 'metaAndAssetCtxs' }),
    ...COINS.map((coin) => hl({
      type: 'candleSnapshot',
      req: { coin, interval: '15m', startTime: now - 27 * 3600e3, endTime: now },
    }).catch(() => [])),
  ]);
  const [meta, ctxs] = metaCtx;
  const idx = new Map(meta.universe.map((u, i) => [u.name, i]));
  return COINS.map((coin, i) => {
    const ctx = ctxs[idx.get(coin)] ?? {};
    const closes = (candleSets[i] ?? []).map((k) => Number(k.c)).filter((n) => n > 0);
    const m = momentumScore(closes);
    return {
      coin,
      mark: Number(ctx.markPx) || closes[closes.length - 1] || 0,
      funding: Number(ctx.funding) || 0,
      dayVol: Number(ctx.dayNtlVlm) || 0,
      ...(m ?? { score: NaN, dailyVol: NaN }),
    };
  });
}

async function placeOrder(apiKey, commit8, state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${commit8}.${state.seq}`;
  const body = {
    client_order_id: clientOrderId,
    symbol: symbolOf(order.coin),
    asset_class: 'crypto',
    side: order.side,
    type: 'market',
    time_in_force: 'gtc',
    ...(order.notional ? { notional: order.notional.toFixed(2) } : { qty: order.qty }),
  };
  const accepted = await api(apiKey, '/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const o = accepted.order ?? {};
  return { clientOrderId, status: o.status, filledQty: o.filled_qty, fees: o.fees };
}

export async function runCycle({ apiKey, commit8, statePath, dryRun = false, grossTarget = 2.2, now = Date.now() }) {
  const state = loadState(statePath);
  const [account, posList, market] = await Promise.all([
    api(apiKey, '/v1/account'),
    api(apiKey, '/v1/positions'),
    fetchMarket(),
  ]);
  const equity = Number(account.equity);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('equity unavailable');
  const positions = new Map();
  for (const p of posList.items ?? []) {
    if (!String(p.symbol).endsWith('-PERP.HYPERLIQUID')) continue;
    positions.set(coinOf(p.symbol), {
      qty: Number(p.qty), qtyText: String(p.qty),
      mark: Number(p.mark_price), avgCost: Number(p.avg_cost),
      upnl: Number(p.unrealized_pnl), liqPrice: Number(p.liquidation_price),
    });
  }
  const markOf = new Map(market.map((m) => [m.coin, m.mark]));
  const currentNotional = (coin) => {
    const p = positions.get(coin);
    return p ? p.qty * (markOf.get(coin) || p.mark || 0) : 0;
  };

  // UTC daily-split bookkeeping for the loss guard.
  const day = new Date(now).toISOString().slice(0, 10);
  if (state.day !== day) {
    state.day = day;
    state.dayStartEquity = equity;
    state.haltedDay = null;
  }
  const dayPnlFrac = state.dayStartEquity ? equity / state.dayStartEquity - 1 : 0;

  let targets;
  let phase = 'trade';
  if (now >= FLATTEN_AT) {
    phase = 'flatten-final';
    targets = new Map();
  } else if (state.haltedDay === day || dayPnlFrac <= -0.11) {
    phase = 'halted-day-guard';
    state.haltedDay = day;
    targets = new Map();
  } else {
    const guardFactor = dayPnlFrac <= -0.07 ? 0.35 : 1;
    targets = planTargets(market, equity, grossTarget * guardFactor);
    for (const coin of [...targets.keys()]) {
      if ((state.cooldownUntil[coin] ?? 0) > now && !positions.has(coin)) targets.delete(coin);
    }
  }

  const actions = [];
  const coins = new Set([...targets.keys(), ...positions.keys()]);
  for (const coin of coins) {
    const target = targets.get(coin) ?? 0;
    const current = currentNotional(coin);
    const delta = target - current;
    if (Math.abs(delta) < MIN_TRADE_FRAC * equity && target !== 0) continue;
    if (target === 0 && Math.abs(current) < 1) continue;
    const pos = positions.get(coin);
    if (target === 0 && pos && Math.abs(pos.qty) > 0) {
      actions.push({ coin, side: pos.qty > 0 ? 'sell' : 'buy', qty: String(Math.abs(pos.qty)), why: 'close' });
      continue;
    }
    for (const chunk of chunkDelta(delta, equity)) {
      actions.push({
        coin,
        side: chunk > 0 ? 'buy' : 'sell',
        notional: Math.abs(chunk),
        why: current === 0 ? 'open' : Math.sign(chunk) === Math.sign(current) ? 'add' : 'reduce/flip',
      });
    }
  }

  const report = {
    at: new Date(now).toISOString(), phase, equity, dayPnlFrac,
    gross: [...coins].reduce((a, c) => a + Math.abs(currentNotional(c)), 0) / equity,
    scores: market.map((m) => ({ coin: m.coin, score: +m.score?.toFixed(3), r12h: +(m.r12h * 100)?.toFixed(2) })),
    targets: Object.fromEntries([...targets].map(([k, v]) => [k, Math.round(v)])),
    positions: Object.fromEntries([...positions].map(([k, v]) => [k, Math.round(currentNotional(k))])),
    actions: actions.map((a) => `${a.side} ${a.coin} ${a.notional ? '$' + Math.round(a.notional) : a.qty} (${a.why})`),
    orders: [],
  };

  if (!dryRun) {
    for (const action of actions) {
      try {
        const r = await placeOrder(apiKey, commit8, state, action);
        report.orders.push({ ...action, ...r });
      } catch (err) {
        report.orders.push({ ...action, error: err.message.slice(0, 200) });
      }
    }
    saveState(statePath, state);
  }
  return report;
}

async function main() {
  const apiKey = process.env.CT_API_KEY?.trim();
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  if (!apiKey) throw new Error('CT_API_KEY required');
  if (!/^[0-9a-f]{8}$/.test(commit8)) throw new Error('RACE_COMMIT8 must be 8 hex chars');
  const statePath = resolve(process.env.STATE_PATH || 'private/state.json');
  const dryRun = process.env.DRY_RUN === '1';
  const grossTarget = Number(process.env.GROSS_TARGET || 2.2);
  const loopMinutes = Number(process.env.LOOP_MINUTES || 0);
  const pollSec = Math.max(30, Number(process.env.POLL_SEC || 60));
  const until = Date.now() + loopMinutes * 60e3;
  do {
    try {
      const report = await runCycle({ apiKey, commit8, statePath, dryRun, grossTarget });
      console.log(JSON.stringify(report));
    } catch (err) {
      console.error(`cycle error: ${err.message}`);
    }
    if (Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, pollSec * 1000));
  } while (Date.now() < until);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
