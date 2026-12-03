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

test('checkPick and avoidMiners under raised fees: a thin margin over the flat minimum, and a fee refusal is not a miner fault', () => {
  // 2026-12-03: tensormesh publishes a flat 9-10 FLOP minimum at any fee level; picker bodies of
  // 07:20 UTC (min 9, 3.05x), 04:20 UTC (min 9.5, 7.97x) and the 409 "lowest minimum is 10 FLOP".
  // 12-03 08:23 UTC: the picker allowed 9.906 at min 9, edge-28 then refused the open at 4.08x
  // ("Open with at least 13.1 FLOP"), so the miner's gate is modelled: 2.75 FLOP per 1x plus 3.
  const raised = { ...pick, endpoint: 'https://edge-12.f.tensormesh.app', min_escrow_flop: 9, fee_multiplier: 3.05 };
  const tight = checkPick(raised, 9906n);
  assert.equal(tight.ok, false);
  assert.match(tight.why, /^fees 3\.05x normal: a miner's own gate asks about 11388 milli at open, above 9906 milli/);
  assert.equal(checkPick({ ...raised, fee_multiplier: 4.08 }, 9906n).ok, false);
  assert.equal(checkPick({ ...raised, fee_multiplier: 4.08 }, 14300n).ok, true);
  assert.equal(checkPick({ ...raised, min_escrow_flop: 9.5, fee_multiplier: 7.97 }, 9906n).ok, false);
  assert.equal(checkPick({ ...raised, fee_multiplier: 2.4 }, 9722n).ok, true);
  assert.equal(checkPick({ ...raised, fee_multiplier: 2.5 }, 9722n).ok, false);
  assert.match(checkPick({ ...raised, min_escrow_flop: 10 }, 9906n).why, /^min escrow 10 above 9906 milli/);
  assert.match(checkPick({ error: 'no miner here takes a session of 9.906 FLOP right now; the lowest minimum is 10 FLOP' }, 9906n).why, /^picker refused: no miner here takes/);
  // Calm fees, or a picker that names no multiplier: the plain minimum decides, as before.
  assert.equal(checkPick({ ...pick, min_escrow_flop: 0.75, fee_multiplier: 1.0 }, 1059n).ok, true);
  assert.equal(checkPick({ ...pick, min_escrow_flop: 3.5, fee_multiplier: 1.1 }, 3600n).ok, true);
  // The miner's own refusal, exact journal text of that failure: edge-16 is not skipped for 24 h, a no-ack miner is.
  const now = Date.parse('2026-12-02T19:40:00Z');
  const feeFail = { at: '2026-12-02T16:41:40.109Z', agent: 'scribe', event: 'failed', miner: MINER, error: 'https://edge-16.f.tensormesh.app/session/open → 503 {"error":"chain fees are 4.6 times normal right now, so serving this session would cost the miner about 12.2 FLOP in fees. Retry in a few minutes, or open with at least 15 FLOP of escrow. This channel is not served and its escrow is refunded when it expires.","fee_multiplier":4.617286,"min_flop_now":15,"channel_escrow_flop":"9.991","retry_after_seconds":120} (channel 0x2e22)' };
  assert.deepEqual([...avoidMiners([feeFail, { at: '2026-12-02T17:00:00Z', event: 'failed', miner: 'B', error: 'turn 0 timed out after 60000ms' }], now)], ['B']);
  // It still counts toward the two-failures stop, so fee losses stay bounded.
  assert.equal(spendGate([feeFail, { ...feeFail, at: '2026-12-02T18:41:40.109Z' }], 'scribe', now).ok, false);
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
