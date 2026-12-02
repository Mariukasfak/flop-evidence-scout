import test from 'node:test';
import assert from 'node:assert/strict';

import { readJournal, escrowMilli, spendGate, avoidMiners, checkPick, buildPrompt, MILLI } from '../chain/spend-lib.mjs';

const MINER = '5DMKf8ra2HZZEEZrCqgCiJPFVcPsmAeVDdXVKQjy4bdiVhH7';
const pick = { model: 'qwen/qwen3-8b', miner: MINER, endpoint: 'https://edge-08.f.tensormesh.app', min_escrow_flop: 0.9, free_slots: 13 };

test('escrowMilli: free minus the 0.3 reserve, null below 0.9, capped at 12', () => {
  assert.equal(escrowMilli(359_154_134_725_000_000n), null);
  assert.equal(escrowMilli(1_200n * MILLI - 1n), null);
  assert.equal(escrowMilli(1_200n * MILLI), 900n);
  assert.equal(escrowMilli(1_359_154_134_725_000_000n), 1059n);
  assert.equal(escrowMilli(10_359n * MILLI), 10059n);
  assert.equal(escrowMilli(40_000n * MILLI), 12000n);
});

test('spendGate: in-flight start, two failures a day and the pause after a failure block a session', () => {
  const now = Date.parse('2026-12-01T06:00:00Z');
  const at = (min) => new Date(now - min * 60_000).toISOString();
  assert.equal(spendGate([], 'scout', now).ok, true);
  assert.equal(spendGate([{ at: at(10), agent: 'scout', event: 'start' }], 'scout', now).ok, false);
  assert.equal(spendGate([{ at: at(10), agent: 'scribe', event: 'start' }], 'scout', now).ok, true);
  assert.equal(spendGate([{ at: at(60), agent: 'scout', event: 'start' }], 'scout', now).ok, true);
  assert.equal(spendGate([{ at: at(20), agent: 'scout', event: 'failed' }], 'scout', now).ok, false);
  assert.equal(spendGate([{ at: at(50), agent: 'scout', event: 'failed' }], 'scout', now).ok, true);
  assert.equal(spendGate([{ at: at(300), agent: 'scout', event: 'failed' }, { at: at(100), agent: 'scout', event: 'failed' }], 'scout', now).ok, false);
  assert.equal(spendGate([{ at: at(1500), agent: 'scout', event: 'failed' }, { at: at(100), agent: 'scout', event: 'failed' }], 'scout', now).ok, true);
  // 2026-12-01: two failures followed by a settle no longer block the next grant's spend.
  const healed = [{ at: at(300), agent: 'scout', event: 'failed' }, { at: at(280), agent: 'scout', event: 'failed' }, { at: at(276), agent: 'scout', event: 'start' }, { at: at(273), agent: 'scout', event: 'settled' }];
  assert.equal(spendGate(healed, 'scout', now).ok, true);
  assert.equal(spendGate([...healed, { at: at(100), agent: 'scout', event: 'failed' }], 'scout', now).ok, true);
  assert.equal(spendGate([...healed, { at: at(100), agent: 'scout', event: 'failed' }, { at: at(60), agent: 'scout', event: 'failed' }], 'scout', now).ok, false);
  assert.equal(spendGate([...healed.slice(0, 2), { at: at(200), agent: 'scribe', event: 'settled' }], 'scout', now).ok, false, "another agent's settle does not count");
});

test('avoidMiners and checkPick: only tensormesh edges, allowed models, within escrow, not a miner that failed us', () => {
  const now = Date.parse('2026-12-01T06:00:00Z');
  const avoid = avoidMiners([{ at: '2026-11-30T08:22:41.717Z', event: 'failed', miner: 'A' }, { at: '2026-11-29T01:00:00Z', event: 'failed', miner: 'B' }, { at: '2026-11-30T09:00:00Z', event: 'settled', miner: 'C' }], now);
  assert.deepEqual([...avoid], ['A']);
  assert.equal(checkPick(pick, 1059n).ok, true);
  assert.equal(checkPick(pick, 899n).ok, false);
  assert.equal(checkPick({ ...pick, endpoint: 'https://evil.example' }, 1059n).ok, false);
  assert.equal(checkPick({ ...pick, endpoint: 'https://edge-08.f.tensormesh.app.evil.io' }, 1059n).ok, false);
  assert.equal(checkPick({ ...pick, model: 'meta/llama' }, 1059n).ok, false);
  assert.equal(checkPick({ ...pick, free_slots: 0 }, 1059n).ok, false);
  assert.equal(checkPick({ ...pick, miner: 'x' }, 1059n).ok, false);
  assert.equal(checkPick(pick, 1059n, new Set([MINER])).ok, false);
  assert.equal(checkPick(null, 1059n).ok, false);
  // The picker's fee gate, exact body of 2026-12-02 14:40 UTC (HTTP 503): refused, and the log says why.
  const gate = checkPick({ error: 'chain fees are 11.7 times normal right now; sessions under 37 FLOP are not served until they fall. Ask again in a few minutes.', fee_multiplier: 11.728753, min_flop_now: 37, retry_after_seconds: 120 }, 9991n);
  assert.equal(gate.ok, false);
  assert.match(gate.why, /^picker refused: chain fees are 11\.7 times normal/);
});

test('readJournal and buildPrompt: real session numbers go into the prompt', () => {
  const j = readJournal([
    '{"at":"2026-11-30T08:26:59.523Z","agent":"scout","miner":"5Fs8Yr6E34","model":"qwen/qwen3-8b","maxFlop":"5600000000000000000","event":"settled","minerPaid":"4760000000000000000","aggregateGn":"10001","completionTokens":"384","spentTotal":"5608436141525000000"}',
    'not json',
    '{"at":"2026-11-30T08:22:54.613Z","agent":"scout","miner":"5FvPLzFR","event":"failed","error":"turn 0 timed out after 60008ms"}'
  ].join('\n'));
  assert.equal(j.length, 2);
  const p = buildPrompt(j);
  assert.match(p, /escrow 5\.600000 minerPaid 4\.760000 G_n 10001 tokens 384 buyerFees 0\.008436/);
  assert.match(p, /turn 0 timed out/);
  assert.match(buildPrompt([]), /\(none yet\)/);
});
