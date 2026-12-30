import { test } from 'node:test';
import assert from 'node:assert/strict';
import { momentumScore, planTargets, chunkDelta, COINS, symbolOf, coinOf } from '../node/bot.mjs';

const ramp = (n, step, start = 100) => Array.from({ length: n }, (_, i) => start * Math.pow(1 + step, i));

test('momentumScore rewards a steady uptrend and punishes a downtrend', () => {
  const up = momentumScore(ramp(140, 0.001));
  const down = momentumScore(ramp(140, -0.001));
  assert.ok(up.score > 0.5, `up score ${up.score}`);
  assert.ok(down.score < -0.5, `down score ${down.score}`);
  assert.ok(up.r24h > 0.09);
});

test('momentumScore needs enough history', () => {
  assert.equal(momentumScore(ramp(50, 0.001)), null);
  assert.equal(momentumScore(null), null);
});

test('planTargets longs the strongest, shorts the weakest, respects caps', () => {
  const scored = COINS.map((coin, i) => ({
    coin, score: (i - 4.5) / 2, dailyVol: 0.03,
  }));
  const targets = planTargets(scored, 100000, 2.2);
  const gross = [...targets.values()].reduce((a, b) => a + Math.abs(b), 0);
  assert.ok(gross <= 2.2 * 100000 + 1, `gross ${gross}`);
  for (const v of targets.values()) assert.ok(Math.abs(v) <= 0.9 * 100000 + 1);
  assert.ok(targets.get('ZEC') > 0);
  assert.ok(targets.get('ADA') < 0);
  assert.equal(targets.size, 6);
});

test('planTargets stays flat when nothing clears the signal bar', () => {
  const scored = COINS.map((coin) => ({ coin, score: 0.05, dailyVol: 0.03 }));
  assert.equal(planTargets(scored, 100000, 2.2).size, 0);
});

test('chunkDelta respects the 25% venue order cap', () => {
  const chunks = chunkDelta(90000, 100000);
  assert.ok(chunks.every((c) => Math.abs(c) <= 24000));
  assert.ok(Math.abs(chunks.reduce((a, b) => a + b, 0) - 90000) < 1);
  assert.deepEqual(chunkDelta(1000, 100000), []);
  const neg = chunkDelta(-50000, 100000);
  assert.ok(neg.every((c) => c < 0 && c >= -24000));
});

test('symbol helpers round-trip perpetual symbols only', () => {
  assert.equal(symbolOf('BTC'), 'BTC-PERP.HYPERLIQUID');
  assert.equal(coinOf('ZEC-PERP.HYPERLIQUID'), 'ZEC');
});

import { convictionFactor } from '../node/bot.mjs';

test('convictionFactor scales gross with signal strength, bounded', () => {
  const quiet = COINS.map((coin) => ({ coin, score: 0.1, dailyVol: 0.03 }));
  const loud = COINS.map((coin) => ({ coin, score: 1.2, dailyVol: 0.03 }));
  assert.ok(convictionFactor(quiet) < 0.8);
  assert.equal(convictionFactor(loud), 1.15);
});

test('planTargets caps thin coins by liquidity and drops expensive funding', () => {
  const scored = COINS.map((coin, i) => ({
    coin, score: (i - 4.5) / 2, dailyVol: 0.03, dayVol: 6e6, funding: 0,
  }));
  const targets = planTargets(scored, 100000, 3.3);
  for (const v of targets.values()) assert.ok(Math.abs(v) <= 0.008 * 6e6 + 1 || Math.abs(v) <= 20000 + 1);
  const funded = scored.map((s) => ({ ...s, dayVol: 500e6, funding: s.score > 0 ? 0.001 : -0.001 }));
  assert.equal(planTargets(funded, 100000, 3.3).size, 0);
});
