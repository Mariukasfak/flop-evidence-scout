import test from 'node:test';
import assert from 'node:assert/strict';

import { readJournal, escrowMilli, spendGate, avoidMiners, minerRecords, checkPick, checkFallback, listCandidates, provenMiners, provenCandidates, FALLBACK_MINERS, feePlan, grantOverdue, buildPrompt, reviewedPolicy, overdueGatePolicy, refundPlan, killedSessionRow, isPaidSettle, isPostedSettle, MILLI, SPEND_POLICY } from '../chain/spend-lib.mjs';

const MINER = '5DMKf8ra2HZZEEZrCqgCiJPFVcPsmAeVDdXVKQjy4bdiVhH7';
const pick = { model: 'qwen/qwen3-8b', miner: MINER, endpoint: 'https://edge-08.f.tensormesh.app', min_escrow_flop: 0.9, free_slots: 13 };

test('escrowMilli: free minus the 0.3 reserve, null below 0.6, capped at 12', () => {
  assert.equal(escrowMilli(359_154_134_725_000_000n), null);
  assert.equal(escrowMilli(900n * MILLI - 1n), null);
  assert.equal(escrowMilli(900n * MILLI), 600n);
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
  // A session takes up to 65 min since 2026-12-22 (many turns), so a start is in flight that long.
  assert.equal(spendGate([{ at: at(70), agent: 'scout', event: 'start' }], 'scout', now).ok, false);
  assert.equal(spendGate([{ at: at(85), agent: 'scout', event: 'start' }], 'scout', now).ok, true);
  assert.equal(spendGate([{ at: at(5), agent: 'scout', event: 'failed' }], 'scout', now).ok, false);
  assert.equal(spendGate([{ at: at(11), agent: 'scout', event: 'failed' }], 'scout', now).ok, true);
  assert.equal(spendGate([{ at: at(300), agent: 'scout', event: 'failed' }, { at: at(100), agent: 'scout', event: 'failed' }], 'scout', now).ok, false);
  assert.equal(spendGate([{ at: at(1500), agent: 'scout', event: 'failed' }, { at: at(100), agent: 'scout', event: 'failed' }], 'scout', now).ok, true);
  // auto-spend --reviewed lifts only the daily count; the pause after a failure stays.
  const reviewed = { ...SPEND_POLICY, maxFailsPerDay: Infinity };
  assert.equal(spendGate([{ at: at(300), agent: 'scout', event: 'failed' }, { at: at(100), agent: 'scout', event: 'failed' }], 'scout', now, reviewed).ok, true);
  assert.equal(spendGate([{ at: at(300), agent: 'scout', event: 'failed' }, { at: at(5), agent: 'scout', event: 'failed' }], 'scout', now, reviewed).ok, false);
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
  // 12-04: runtime 1014047 caps the miner's evidence fee at 0.012 FLOP, so that model is gone
  // and the picker's minimum decides at any multiplier. Picker body of 12-04 09:01 UTC
  // (edge-39, min 8, 36.9x); the same miner settled 24 of 25 sessions of 8-9.7 FLOP that hour.
  const raised = { ...pick, endpoint: 'https://edge-12.f.tensormesh.app', min_escrow_flop: 9, fee_multiplier: 3.05 };
  assert.equal(checkPick(raised, 9906n).ok, true);
  assert.equal(checkPick({ ...raised, fee_multiplier: 4.08 }, 9906n).ok, true);
  assert.equal(checkPick({ ...raised, min_escrow_flop: 9.5, fee_multiplier: 7.97 }, 9906n).ok, true);
  const today = { model: 'qwen/qwen3-8b', miner: '5CXjZWqHyo836Cxskk3Y7QtYfxaHx87XiMW6uMC8tvVK1vHw', endpoint: 'https://edge-39.f.tensormesh.app', max_flop: 10.05, min_escrow_flop: 8, free_slots: 12, in_progress: 4, fee_multiplier: 36.9059339 };
  assert.equal(checkPick(today, 8799n).ok, true);
  assert.match(checkPick(today, 7999n).why, /^min escrow 8 above 7999 milli/);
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

test('feePlan: our own open fee grows with the chain multiplier; reserve covers open plus refund, nothing above the ceiling', () => {
  // Measured on Testnet 2026-12-04 (runtime 1014047): forceOpen 0.176 FLOP at 20.26x, 0.213 at
  // 26.15x, 0.775 at 100.66x; computeChannel.timeout 1.470 at 100.66x. The estimate must not undershoot.
  for (const [mult, paidMilli] of [[20.26, 176], [26.15, 213], [100.66, 776], [102.87, 791]]) {
    const open = 30 + Math.ceil(mult * 9);
    assert.ok(open >= paidMilli, `open estimate ${open} covers ${paidMilli} at ${mult}x`);
  }
  const calm = feePlan(1.0);
  assert.equal(calm.ok, true);
  assert.equal(calm.planMult, 11);
  assert.equal(calm.reserveMilli, 455n, 'calm fees: close to the old 0.3 reserve, and the tip');
  assert.equal(escrowMilli(10_359n * MILLI, SPEND_POLICY, calm.reserveMilli), 9904n);
  assert.equal(escrowMilli(1_359n * MILLI, SPEND_POLICY, calm.reserveMilli), 904n, 'a 1 FLOP starter grant still fits in calm fees');
  const p20 = feePlan(20.26);
  assert.equal(p20.ok, true);
  assert.equal(p20.openMilli, 213n);
  assert.ok(Math.abs(p20.planMult - 30.26) < 0.001);
  assert.equal(p20.reserveMilli, 937n);
  // The reserve pays a forceOpen and a timeout at the measured prices even if fees rise by 30%.
  assert.ok(Number(p20.reserveMilli) >= (0.176 + 1.470 * 20.26 / 100.66) * 1.3 * 1000);
  assert.equal(escrowMilli(10_022_806_672_861_724_806n, SPEND_POLICY, p20.reserveMilli), 9085n);
  // Just under the ceiling the slack is cut at the ceiling, and both agents still clear tensormesh's 8 FLOP minimum.
  // auto-spend enters at 110x or lower (2026-12-14: the refill pays 2 x spend, so an idle grant
  // costs more than a 100x open; the chain sat at 60-100x all day): the plan a third above that
  // is not cut by the ceiling.
  const enter = feePlan(SPEND_POLICY.enterMultiplier);
  assert.equal(SPEND_POLICY.enterMultiplier, 110);
  assert.ok(SPEND_POLICY.enterMultiplier >= 100, 'a normal day (60-100x) must not leave a grant idle before its claim');
  assert.equal(enter.planMult, 143);
  assert.ok(enter.planMult <= SPEND_POLICY.maxChainMultiplier);
  assert.equal(enter.openMilli, 1020n);
  assert.equal(enter.reserveMilli, 3755n);
  // Scribe's 13.905 FLOP on 12-14 at 96x still opens a session of about 10 FLOP.
  const p96 = feePlan(96.3);
  assert.equal(p96.ok, true);
  assert.equal(escrowMilli(13_905_410_000_000_000_000n, SPEND_POLICY, p96.reserveMilli) > 10_000n, true);
  const p39 = feePlan(144.9);
  assert.equal(p39.ok, true);
  assert.equal(p39.planMult, 145);
  assert.equal(p39.reserveMilli, 3805n);
  assert.equal(escrowMilli(10_022_806_672_861_724_806n, SPEND_POLICY, p39.reserveMilli), 6217n);
  assert.equal(escrowMilli(10_359_154_134_725_000_000n, SPEND_POLICY, p39.reserveMilli), 6554n);
  // 09:20 UTC that day the chain stood at 188.24x: nothing is signed, and the log says what an open would burn.
  const high = feePlan(188.241676);
  assert.equal(high.ok, false);
  assert.match(high.why, /^chain fees 188\.2x normal, above the 145x ceiling \(our open alone would burn about 1725 milli\)/);
  assert.equal(feePlan(145.01).ok, false);
  for (const bad of [NaN, undefined, null, 0, -3, 'x']) assert.equal(feePlan(bad).ok, false, `multiplier ${bad} is unknown`);
  // A 1 FLOP starter grant cannot carry a raised-fee reserve: no escrow, so no session.
  assert.equal(escrowMilli(1_359n * MILLI, SPEND_POLICY, p20.reserveMilli), null);
});

test('grantOverdue and feePlan overdue: a grant unspent for 6 h accepts raised fees, reserving the open only', () => {
  // 2026-12-06: Scout funded 12-05 16:16:34 UTC, fees 160-900x since, nothing settled after it.
  const state = { scout: { result: 'funded', at: '2026-12-05T15:14:13.379Z', doneAt: '2026-12-05T16:16:34.778Z' }, scribe: { result: 'sent', reason: 'ip_cooldown', doneAt: null } };
  const journal = [{ at: '2026-12-04T16:12:49.405Z', agent: 'scout', event: 'settled' }];
  const now = Date.parse('2026-12-06T14:30:00Z');
  const due = grantOverdue(state, journal, 'scout', now);
  assert.equal(due.overdue, true);
  assert.match(due.why, /waiting 22\.2 h unspent/);
  assert.equal(grantOverdue(state, journal, 'scout', Date.parse('2026-12-05T20:00:00Z')).overdue, false, 'under 6 h: normal entry');
  assert.equal(grantOverdue(state, [...journal, { at: '2026-12-06T15:00:00Z', agent: 'scout', event: 'settled', minerPaid: '1700000000000000000' }], 'scout', Date.parse('2026-12-06T16:00:00Z')).overdue, false, 'spent after the grant');
  // a forced settlement (posted, or an old row with minerPaid null) is not spend: still overdue
  assert.equal(grantOverdue(state, [...journal, { at: '2026-12-06T15:00:00Z', agent: 'scout', event: 'settled', minerPaid: null }], 'scout', Date.parse('2026-12-06T16:00:00Z')).overdue, true);
  assert.equal(grantOverdue(state, [...journal, { at: '2026-12-06T15:00:00Z', agent: 'scout', event: 'posted', challengeEnd: '2018272' }], 'scout', Date.parse('2026-12-06T16:00:00Z')).overdue, true);
  assert.equal(grantOverdue(state, journal, 'scribe', now).overdue, false, 'no funded grant');
  assert.equal(grantOverdue({}, journal, 'scout', now).overdue, false);
  // 2026-12-07: the 12-06 16:27 claim was refused (agent_spend_missing); lastFundedAt keeps the grant.
  const refused = { scout: { result: 'refused', reason: 'agent_spend_missing', doneAt: '2026-12-06T16:27:44.596Z', lastFundedAt: '2026-12-05T16:16:34.778Z' } };
  const late = grantOverdue(refused, journal, 'scout', Date.parse('2026-12-07T07:20:00Z'));
  assert.equal(late.overdue, true, 'refused next claim still leaves the grant overdue');
  assert.equal(late.late, true);
  assert.equal(grantOverdue({ scout: { result: 'refused', doneAt: '2026-12-06T16:27:44.596Z' } }, journal, 'scout', now).overdue, false, 'no lastFundedAt: unknown');

  assert.equal(feePlan(200).ok, false, 'normal ceiling unchanged');
  const p200 = feePlan(200, SPEND_POLICY, { overdue: true });
  assert.equal(p200.ok, true);
  assert.equal(p200.planMult, 260);
  assert.equal(p200.openMilli, 1830n);
  assert.equal(p200.reserveMilli, 120n + 30n + 2340n);
  assert.equal(escrowMilli(10_937_535_311_097_285_563n, SPEND_POLICY, p200.reserveMilli), 8447n);
  const pEnter = feePlan(SPEND_POLICY.urgentEnterMultiplier, SPEND_POLICY, { overdue: true });
  assert.equal(pEnter.planMult, 325);
  assert.equal(escrowMilli(10_937_535_311_097_285_563n, SPEND_POLICY, pEnter.reserveMilli), 7862n, 'still above tensormesh minimums of 6-8 FLOP seen on 12-05/06');
  const pTop = feePlan(320, SPEND_POLICY, { overdue: true });
  assert.equal(pTop.planMult, SPEND_POLICY.urgentMaxMultiplier, 'slack cut at the overdue ceiling');
  assert.equal(feePlan(331, SPEND_POLICY, { overdue: true }).ok, false);
  // Low fees: the overdue plan never reserves less than the normal base reserve.
  assert.ok(feePlan(1, SPEND_POLICY, { overdue: true }).reserveMilli >= SPEND_POLICY.reserveMilli);
});

test('feePlan overdue: Scout 2026-12-15, 1.718 free, opens the 0.6 minimum up to the 100x cap', () => {
  const free = 1_717_940_688_681_892_813n;
  // 03:00 UTC dip to 67.4x: the old open + 0.3 base reserve left 598 milli, 2 under the minimum
  const dip = feePlan(67.4, SPEND_POLICY, { overdue: true });
  assert.equal(dip.reserveMilli, 120n + 30n + 789n);
  assert.equal(escrowMilli(free, SPEND_POLICY, dip.reserveMilli + 300n), null, 'old reserve: nothing to spend');
  assert.equal(escrowMilli(free, SPEND_POLICY, dip.reserveMilli), 778n);
  // the escrow plus the open at the planned multiplier never exceeds the free balance
  for (const m of [60, 77.7, 84, 92, 99.9]) {
    const p = feePlan(m, SPEND_POLICY, { overdue: true });
    const e = escrowMilli(free, SPEND_POLICY, p.reserveMilli);
    assert.ok(e !== null && e >= SPEND_POLICY.minEscrowMilli, `${m}x opens`);
    assert.ok(e + 30n + BigInt(Math.ceil(p.planMult * SPEND_POLICY.buyerOpenFeePerMult)) <= free / MILLI, `${m}x: escrow + open fit`);
  }
  assert.equal(escrowMilli(free, SPEND_POLICY, feePlan(110, SPEND_POLICY, { overdue: true }).reserveMilli), null, 'above the cap the climb is reserved');
  // the open model stays above what the buyer paid per cooperative session (journal 12-14 Scribe)
  assert.ok(feePlan(88.7).openMilli >= 752n);
  assert.ok(feePlan(92.8).openMilli >= 788n);
  // a normal (not overdue) grant still reserves the refund too
  assert.ok(feePlan(84).reserveMilli > feePlan(84, SPEND_POLICY, { overdue: true }).reserveMilli + 1000n);
});

test('grantOverdue late and feePlan late: after 30 h unspent the entry rises to 400x, ceiling 450x', () => {
  const state = { scout: { result: 'funded', at: '2026-12-05T15:14:13.379Z', doneAt: '2026-12-05T16:16:34.778Z' } };
  const journal = [{ at: '2026-12-04T16:12:49.405Z', agent: 'scout', event: 'settled' }];
  const at23 = grantOverdue(state, journal, 'scout', Date.parse('2026-12-06T15:20:00Z'));
  assert.equal(at23.overdue, true);
  assert.equal(at23.late, false, '23 h: still the 250x tier');
  const at31 = grantOverdue(state, journal, 'scout', Date.parse('2026-12-06T23:00:00Z'));
  assert.equal(at31.late, true);
  assert.match(at31.why, /\(late\)$/);
  assert.equal(grantOverdue(state, [...journal, { at: '2026-12-06T20:00:00Z', agent: 'scout', event: 'settled' }], 'scout', Date.parse('2026-12-06T23:00:00Z')).overdue, false, 'spent: neither tier');

  assert.equal(feePlan(417, SPEND_POLICY, { overdue: true }).ok, false, 'urgent tier keeps its 330x ceiling');
  const p = feePlan(SPEND_POLICY.lateEnterMultiplier, SPEND_POLICY, { overdue: true, late: true });
  assert.equal(p.ok, true);
  assert.equal(p.planMult, SPEND_POLICY.lateMaxMultiplier, 'slack cut at the late ceiling');
  assert.equal(p.reserveMilli, 120n + 30n + 4050n);
  // Scout's 10.94 FLOP leaves 6.86 FLOP of escrow, above the picker's 5.4 FLOP minimum at 417x (12-06 15:20 UTC).
  assert.equal(escrowMilli(10_937_535_311_097_285_563n, SPEND_POLICY, p.reserveMilli), 6737n);
  assert.equal(feePlan(451, SPEND_POLICY, { overdue: true, late: true }).ok, false);
  assert.equal(feePlan(SPEND_POLICY.lateEnterMultiplier, SPEND_POLICY, { late: true }).ok, false, 'late alone without overdue keeps the normal ceiling');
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

test('buildPrompt and maxTokens: 2026-12-09 voucher rule (min of escrow and G_n x price) asks for more real work per session', () => {
  // 1024 missed the SDK's hard 60 s turn deadline on 11-30 and 12-09 (mistakes #24, #39).
  assert.ok(SPEND_POLICY.maxTokens <= 384, `maxTokens ${SPEND_POLICY.maxTokens} above 384`);
  const lines = [];
  for (let i = 0; i < 250; i++) lines.push(JSON.stringify({ at: `2026-12-0${1 + (i % 8)}T10:${String(i % 60).padStart(2, '0')}:00.000Z`, agent: 'scout', miner: `m${i}`, model: 'qwen/qwen3-8b', maxFlop: '9000000000000000000', event: 'settled', minerPaid: '7650000000000000000', aggregateGn: String(20000 + i), completionTokens: '384', spentTotal: '9010000000000000000' }));
  for (let i = 0; i < 50; i++) lines.push(JSON.stringify({ at: '2026-12-09T07:42:27.698Z', agent: 'scout', miner: `f${i}`, event: 'failed', error: 'cooperative settlement deadline exceeded' }));
  const small = buildPrompt(readJournal(lines.slice(0, 100).concat(lines.slice(250, 270)).join('\n')));
  assert.equal((small.match(/ G_n 2\d{4} /g) || []).length, 100, 'a journal that fits goes in whole (more prefill G_n)');
  assert.equal((small.match(/cooperative settlement deadline exceeded/g) || []).length, 20);
  const p = buildPrompt(readJournal(lines.join('\n')));
  assert.match(p, /G_n 20249 /, 'the newest settle stays');
  assert.doesNotMatch(p, /G_n 20000 /, 'the oldest leave first');
  assert.match(p, /cooperative settlement deadline exceeded/);
  assert.match(p, /min\(escrow, G_n processed x a fixed network price\)/);
  assert.match(p, /2e-8 per G_n/);
  assert.doesNotMatch(p, /Under 200 words/);
});

test('buildPrompt: the prompt stays under maxPromptChars, newest rows kept (2026-12-17, 14,917 chars and growing)', () => {
  const lines = [];
  for (let i = 0; i < 600; i++) lines.push(JSON.stringify({ at: `2026-12-1${i % 8}T10:${String(i % 60).padStart(2, '0')}:00.000Z`, agent: 'scribe', miner: `m${i}`, model: 'qwen/qwen3-14b', maxFlop: '600000000000000000', event: 'settled', minerPaid: '510000000000000000', aggregateGn: String(100000 + i), spentTotal: '700000000000000000' }));
  for (let i = 0; i < 120; i++) lines.push(JSON.stringify({ at: '2026-12-17T04:48:00.000Z', agent: 'scout', miner: `f${i}`, event: 'failed', error: `cooperative settlement outcome unknown ${i} `.padEnd(200, 'x') }));
  const p = buildPrompt(readJournal(lines.join('\n')));
  assert.ok(p.length <= SPEND_POLICY.maxPromptChars, `${p.length} chars`);
  assert.ok(p.length > SPEND_POLICY.maxPromptChars - 400, 'filled close to the cap');
  assert.match(p, /G_n 100599 /);
  assert.match(p, /unknown 119 /);
  assert.ok(SPEND_POLICY.maxPromptChars <= 40_000, 'about 21k tokens: prefill stays well inside the 60 s turn (it goes as a file, not on the command line)');
});

test('checkFallback: uncleflop only with a ready proof and a signed mailbox offer that fit (2026-12-09 shapes)', () => {
  const op = FALLBACK_MINERS.find((o) => o.endpoint === 'https://miner.uncleflop.site');
  assert.ok(op);
  const proof = {
    genesis_hash: '918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800',
    account_id: '722a3b1aaed2e452755ec6731c0c97c58ff649e7f6eb37fc31331eb838f6f163',
    enclave_key: 'fc17f9fcc1f0e030ddb0a4f2e9899d2d012f14911ee1ceb451b916319c783c1c',
    model_identity: { requested_slug: 'qwen/qwen3-4b' },
    ready: true
  };
  const offer = { miner: op.miner, enclaveKey: '0xfc17f9fcc1f0e030ddb0a4f2e9899d2d012f14911ee1ceb451b916319c783c1c', minEscrow: '20000000001', maxDuration: '1200' };
  const offers = { data: [{ offer, onChainFacts: { blacklisted: false } }] };
  const ok = checkFallback(op, { proof, offers }, 9897n);
  assert.equal(ok.ok, true, ok.why);
  assert.equal(ok.minMilli, 1n, 'its own minimum (2e10 base units) rounds up to 1 milli');
  assert.equal(checkFallback(op, { proof: { ...proof, ready: false }, offers }, 9897n).ok, false);
  assert.equal(checkFallback(op, { proof: null, offers }, 9897n).ok, false);
  assert.match(checkFallback(op, { proof: { ...proof, genesis_hash: '00' }, offers }, 9897n).why, /another chain/);
  assert.match(checkFallback(op, { proof: { ...proof, account_id: 'ab' }, offers }, 9897n).why, /another account/);
  assert.match(checkFallback(op, { proof: { ...proof, model_identity: { requested_slug: 'x/y' } }, offers }, 9897n).why, /not qwen\/qwen3-4b/);
  assert.match(checkFallback(op, { proof, offers: { data: [] } }, 9897n).why, /no signed mailbox offer/);
  assert.match(checkFallback(op, { proof: { ...proof, enclave_key: 'ff' }, offers }, 9897n).why, /no signed mailbox offer/);
  assert.match(checkFallback(op, { proof, offers: { data: [{ offer: { ...offer, minEscrow: (30n * 10n ** 18n).toString() } }] } }, 9897n).why, /more escrow/);
  assert.match(checkFallback(op, { proof, offers: { data: [{ offer: { ...offer, maxDuration: '600' } }] } }, 9897n).why, /shorter session/);
  assert.match(checkFallback(op, { proof, offers: { data: [{ offer, onChainFacts: { blacklisted: true } }] } }, 9897n).why, /blacklisted/);
  assert.match(checkFallback(op, { proof, offers }, 9897n, new Set([op.miner])).why, /failed us/);
  assert.equal(BigInt(offer.minEscrow) <= 9897n * MILLI, true);
});

test('probeEscrow: a miner that never settled for us gets 1 FLOP first (12-09 uncleflop channel stayed Open)', async () => {
  const { probeEscrow, PROBE_ESCROW_MILLI } = await import('../chain/spend-lib.mjs');
  const m = FALLBACK_MINERS[0].miner;
  const j = [{ at: '2026-12-09T07:42:27.698Z', agent: 'scout', miner: m, event: 'failed' }, { at: '2026-12-07T17:27:06Z', agent: 'scout', miner: '5Other', event: 'settled' }];
  assert.equal(probeEscrow(j, m, 9897n), PROBE_ESCROW_MILLI);
  assert.equal(probeEscrow(j, m, 900n), 900n, 'already small');
  assert.equal(probeEscrow(j, '5Other', 9897n), 9897n, 'proven miner: full escrow');
  assert.equal(probeEscrow([...j, { at: '2026-12-10T08:00:00Z', agent: 'scribe', miner: m, event: 'settled' }], m, 9897n), 9897n, 'after one settle with it');
  // A miner whose own minimum is above 1 FLOP (flopnode202 2.49) gets its minimum as the probe.
  assert.equal(probeEscrow(j, m, 9897n, { minMilli: 2490n }), 2490n);
  // tensormesh: force picks are full (the operator settled every force session for us), its
  // offer route gets one probe until a tensormesh offer session settled.
  assert.equal(probeEscrow(j, '5Edge', 9897n, { via: 'force', operator: true }), 9897n);
  assert.equal(probeEscrow(j, '5Edge', 9897n, { via: 'offer', operator: true, minMilli: 500n }), PROBE_ESCROW_MILLI);
  assert.equal(probeEscrow(j, '5Other', 9897n, { via: 'offer', operator: true }), PROBE_ESCROW_MILLI, 'a force settle does not prove the offer route');
  const offerSettled = [...j, { at: '2026-12-09T18:00:00Z', agent: 'scout', miner: '5Edge2', event: 'settled', via: 'offer', operator: 'tensormesh' }];
  assert.equal(probeEscrow(offerSettled, '5Edge', 9897n, { via: 'offer', operator: true }), 9897n, 'route proven by another edge');
  assert.equal(probeEscrow(offerSettled, '5Shz', 9897n, { via: 'offer', operator: false }), PROBE_ESCROW_MILLI, 'other operators still probe');
});

test('sessionEscrow: a grant goes out in 0.6 FLOP sessions (G_n vouchers, 2026-12-17), never leaving an unspendable rest', async () => {
  const { sessionEscrow } = await import('../chain/spend-lib.mjs');
  assert.equal(sessionEscrow(8930n), 600n);
  assert.equal(sessionEscrow(1200n), 1200n, 'rest 0.6 is its own session only above 1.2: take all');
  assert.equal(sessionEscrow(1201n), 600n);
  assert.equal(sessionEscrow(900n), 900n);
  assert.equal(sessionEscrow(8930n, 3500n), 3500n, 'miner minimum above 0.6 FLOP');
  assert.equal(sessionEscrow(4000n, 3500n), 4000n);
  // 9.6 FLOP spendable -> fourteen 0.6 sessions and a last 1.2: every FLOP leaves in a session.
  let left = 9600n; const parts = [];
  while (left >= SPEND_POLICY.minEscrowMilli) { const p = sessionEscrow(left); parts.push(p); left -= p; }
  assert.deepEqual(parts, [...Array(14).fill(600n), 1200n]);
  assert.ok(SPEND_POLICY.sessionMilli >= SPEND_POLICY.minEscrowMilli, 'a session still pays the 0.425 refill minimum (85% of 0.6)');
  assert.ok(SPEND_POLICY.maxSessionsPerRun >= 5);
});

test('sessionEscrow: a session is at least twice its open fee, so the refill still grows (2026-12-17)', async () => {
  const { sessionEscrow, feePlan } = await import('../chain/spend-lib.mjs');
  // At 88.7x the open is 0.829: sessions of 1.658, the next refill (2 x 1.658) beats 1.658 + 0.829.
  const p = feePlan(88.7);
  assert.equal(p.openMilli, 829n);
  assert.equal(sessionEscrow(10_960n, 300n, SPEND_POLICY, p.openMilli), 1_658n);
  assert.equal(sessionEscrow(3_000n, 300n, SPEND_POLICY, p.openMilli), 3_000n, 'a 1.34 rest would be under twice the open: one session');
  // Calm fees: 0.6 sessions; no fee given keeps the same.
  assert.equal(sessionEscrow(10_960n, 300n, SPEND_POLICY, feePlan(10).openMilli), 600n);
  assert.equal(sessionEscrow(10_960n, 300n), 600n);
  for (const m of [5, 20, 50, 88.7, 110, 145]) {
    const o = feePlan(m).openMilli;
    const s = sessionEscrow(50_000n, 0n, SPEND_POLICY, o);
    assert.ok(o * 2n <= s, `at ${m}x the open ${o} is over half of ${s}`);
    assert.ok(2n * s > s + o, 'refill (2 x escrow) beats escrow + open');
  }
});

test('spendGate: fee refusals do not count, refunded failures get more room (2026-12-12)', () => {
  const now = Date.parse('2026-12-12T11:00:00Z');
  const at = (min) => new Date(now - min * 60_000).toISOString();
  const E = '4400000000000000000';
  const refunded = (min, before) => [
    { at: at(min + 25), agent: 'scout', event: 'start', maxFlop: E, freeBefore: String(before) },
    { at: at(min), agent: 'scout', event: 'failed', maxFlop: E, channelId: '0xab', error: 'miner acknowledgement timed out', freeAfter: String(before - 30000000000000000n) }
  ];
  const kept = (min, before) => [
    { at: at(min + 25), agent: 'scout', event: 'start', maxFlop: E, freeBefore: String(before) },
    { at: at(min), agent: 'scout', event: 'failed', maxFlop: E, channelId: '0xcd', error: 'turn 0 timed out', freeAfter: String(before - 4430000000000000000n) }
  ];
  const fee = { at: at(5), agent: 'scout', event: 'failed', maxFlop: E, channelId: null, error: 'direct session open refused: chain fee multiplier 51.76x exceeds ceiling 50x' };
  const B = 10000000000000000000n;
  // the SDK fee refusal right now neither pauses nor counts
  assert.equal(spendGate([fee], 'scout', now).ok, true);
  // three refunded failures (fee only) still leave room; the fourth stops
  const three = [...refunded(600, B), ...refunded(400, B), ...refunded(200, B)];
  assert.equal(spendGate(three, 'scout', now).ok, true, spendGate(three, 'scout', now).why);
  assert.equal(spendGate([...three, ...refunded(100, B)], 'scout', now).ok, false);
  // two failures that kept their escrow stop as before
  assert.equal(spendGate([...kept(600, B), ...kept(200, B)], 'scout', now).ok, false);
  // a refunded failure 5 min ago still pauses
  assert.equal(spendGate(refunded(5, B), 'scout', now).ok, false);
  // an open the pool refused (free unchanged) neither counts, pauses nor marks the miner
  const invalid = [
    { at: at(30), agent: 'scribe', event: 'start', maxFlop: E, miner: 'M6', freeBefore: '19287512224385522415' },
    { at: at(29), agent: 'scribe', event: 'failed', maxFlop: E, miner: 'M6', channelId: '0x1430', error: 'open submission outcome unknown; retain the original intent and reconcile before retrying (channel 0x1430)', freeAfter: '19287512224385522415' }
  ];
  assert.equal(spendGate(invalid, 'scribe', now).ok, true);
  assert.equal(avoidMiners(invalid, now).has('M6'), false);
  assert.equal(avoidMiners([...refunded(30, B)].map((e) => ({ ...e, miner: 'M7', error: 'turn 0 timed out' })), now).has('M7'), true);
  // no freeAfter (unknown outcome) counts as kept
  const unknown = [...kept(600, B)]; unknown[1] = { ...unknown[1], freeAfter: null };
  assert.equal(spendGate([...unknown, ...kept(200, B)], 'scout', now).ok, false);
});

test('sessionEscrow and sessionTokens: the picker minimum sizes every session (2026-12-12, 4.4 FLOP)', async () => {
  const { sessionEscrow, sessionTokens } = await import('../chain/spend-lib.mjs');
  // Scout 9.92 FLOP spendable against a 4.4 FLOP minimum: 4.4 + 5.52, never a 2 FLOP open.
  let left = 9920n; const parts = [];
  while (left >= 4400n) { const p = sessionEscrow(left, 4400n); parts.push(p); left -= p; }
  assert.deepEqual(parts, [4400n, 5520n]);
  assert.equal(left, 0n);
  // Scribe 18.95: four sessions, the last takes the rest because it could not open alone.
  left = 18950n; parts.length = 0;
  while (left >= 4400n) { const p = sessionEscrow(left, 4400n); parts.push(p); left -= p; }
  assert.deepEqual(parts, [4400n, 4400n, 4400n, 5750n]);
  assert.equal(sessionTokens(300), 300, '14b heavy lane cap');
  assert.equal(sessionTokens(1800), SPEND_POLICY.maxTokens, 'never above our own cap');
  assert.equal(sessionTokens(undefined), SPEND_POLICY.maxTokens);
  assert.equal(sessionTokens('x'), SPEND_POLICY.maxTokens);
});

test('checkOfferPick: tensormesh edge with a signed mailbox offer within escrow (2026-12-09 shapes)', async () => {
  const { checkOfferPick } = await import('../chain/spend-lib.mjs');
  const pick = { model: 'qwen/qwen3-8b', miner: '5HEv6sP4hwF2ZtnTDBhpDh9dZvu3LG1SbTENjVSyhjoyrq4H', endpoint: 'https://edge-40.f.tensormesh.app', max_flop: 30, min_escrow_flop: 30, free_slots: 57 };
  const offer = { miner: pick.miner, minEscrow: '500000000000000000', maxTurns: 1024, maxDuration: '1200', enclaveKey: '0x6c22' };
  const offers = { data: [{ offer, onChainFacts: { blacklisted: false } }] };
  const ok = checkOfferPick(pick, offers, 9897n);
  assert.equal(ok.ok, true, ok.why);
  assert.equal(ok.minMilli, 500n);
  assert.deepEqual([ok.maxTurns, ok.maxDurationBlocks], [1024, 1200], 'what the channel gets with it');
  const two = checkOfferPick(pick, { data: [{ offer }, { offer: { ...offer, minEscrow: '300000000000000001', maxTurns: 8, maxDuration: undefined } }] }, 9897n);
  assert.deepEqual([two.minMilli, two.maxTurns, two.maxDurationBlocks], [301n, 8, null], 'the terms belong to the smallest one');
  assert.match(checkOfferPick({ error: 'no miner here acknowledges a force open of 9.9 FLOP right now; the lowest is 30 FLOP', min_escrow_flop: 30 }, offers, 9897n).why, /no tensormesh edge/);
  assert.match(checkOfferPick({ ...pick, endpoint: 'https://evil.example' }, offers, 9897n).why, /not a tensormesh edge/);
  assert.match(checkOfferPick({ ...pick, free_slots: 0 }, offers, 9897n).why, /free slots/);
  assert.match(checkOfferPick(pick, offers, 9897n, new Set([pick.miner])).why, /failed us/);
  assert.match(checkOfferPick(pick, { data: [] }, 9897n).why, /no signed mailbox offer/);
  assert.match(checkOfferPick(pick, { data: [{ offer: { ...offer, miner: '5Other' } }] }, 9897n).why, /no signed mailbox offer/);
  assert.match(checkOfferPick(pick, offers, 400n).why, /no signed mailbox offer/, 'offer asks 0.5 FLOP, escrow 0.4');
  assert.match(checkOfferPick(pick, { data: [{ offer, onChainFacts: { blacklisted: true } }] }, 9897n).why, /blacklisted/);
});

test('FALLBACK_MINERS: accountHex is the decoded miner address, 8B models before uncleflop', async () => {
  // ss58 = base58(prefix 42 || 32-byte account || 2-byte checksum); decode by hand, no deps.
  const ALPHA = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  const b58 = (s) => { let n = 0n; for (const ch of s) n = n * 58n + BigInt(ALPHA.indexOf(ch)); return n.toString(16).padStart(70, '0'); };
  for (const op of FALLBACK_MINERS) assert.equal(b58(op.miner).slice(2, 66), op.accountHex, op.source);
  assert.equal(FALLBACK_MINERS[FALLBACK_MINERS.length - 1].endpoint, 'https://miner.uncleflop.site');
  assert.equal(FALLBACK_MINERS[0].model, 'qwen/qwen3-8b');
});

test('refundPlan: expireForceOpen for an unacked force open past its deadline, timeout for an Open channel past its window (2026-12-13)', () => {
  // 0x9948…0ee0 as read on chain 2026-12-13 at block 1,352,122.
  const pending = { escrow: '0x00000000000000001bc16d674ec80000', sla: { maxTurns: 1, maxDuration: 1200, reattestEvery: 1 }, openedAt: 1346578, state: { pendingAck: { ackDeadline: 1347178 } }, lockedComputeConsumed: 0 };
  assert.deepEqual([refundPlan(pending, 1352122).ok, refundPlan(pending, 1352122).call], [true, 'expireForceOpen']);
  assert.equal(refundPlan(pending, 1347178).ok, false, 'not before the ack deadline');
  const open = { ...pending, state: 'Open' };
  assert.equal(refundPlan(open, 1347778).ok, false, 'not inside the window');
  assert.deepEqual([refundPlan(open, 1347779).ok, refundPlan(open, 1347779).call], [true, 'timeout']);
  assert.equal(refundPlan({ ...pending, state: { closed: null } }, 1352122).ok, false, 'closed: nothing (mistake #40)');
  assert.equal(refundPlan(null, 1352122).ok, false);
});

test('spendGate: a failure whose channel was refunded later no longer keeps the agent stopped; --reviewed lifts both daily counts (2026-12-13)', () => {
  const now = Date.parse('2026-12-13T11:30:00Z');
  const at = (min) => new Date(now - min * 60_000).toISOString();
  const E = '2000000000000000000';
  const lost = (min, ch) => [
    { at: at(min + 15), agent: 'scout', event: 'start', maxFlop: E, freeBefore: '14374576660541768695' },
    { at: at(min), agent: 'scout', event: 'failed', maxFlop: E, channelId: ch, error: `direct session failed; on-chain recovery failed (channel ${ch})`, freeAfter: null }
  ];
  const two = [...lost(270, '0xfd'), ...lost(210, '0x99')];
  assert.match(spendGate(two, 'scout', now).why, /kept their escrow/);
  const back = [...two, { at: at(5), agent: 'scout', event: 'refunded', call: 'expireForceOpen', channelId: '0xfd' }, { at: at(4), agent: 'scout', event: 'refunded', call: 'expireForceOpen', channelId: '0x99' }];
  assert.equal(spendGate(back, 'scout', now).ok, true, spendGate(back, 'scout', now).why);
  // Another agent's refund row for the same id does not count.
  assert.equal(spendGate([...two, { at: at(5), agent: 'scribe', event: 'refunded', channelId: '0xfd' }, { at: at(4), agent: 'scribe', event: 'refunded', channelId: '0x99' }], 'scout', now).ok, false);
  const ack = (min) => [{ at: at(min + 20), agent: 'scribe', event: 'start', maxFlop: E, freeBefore: '19321235985668756936' }, { at: at(min), agent: 'scribe', event: 'failed', maxFlop: E, channelId: '0xab', error: 'miner acknowledgement timed out', freeAfter: '19224944335577851600' }];
  const four = [...ack(700), ...ack(500), ...ack(300), ...ack(200)];
  assert.match(spendGate(four, 'scribe', now).why, /4 failed sessions/);
  assert.equal(spendGate(four, 'scribe', now, reviewedPolicy()).ok, true);
  assert.equal(spendGate([...four, ...ack(5)], 'scribe', now, reviewedPolicy()).ok, false, 'the pause after a failure stays');
});

test('spendGate: an overdue grant doubles both daily failure counts, the pause stays (2026-12-18)', () => {
  // Scribe 2026-12-18: grant 04:49 UTC unspent, four fee-only failures since its last settle
  // (miners did no work), then one costly (open outcome unknown, escrow locked).
  const now = Date.parse('2026-12-18T12:20:00Z');
  const at = (min) => new Date(now - min * 60_000).toISOString();
  const E = '600000000000000000';
  const ack = (min) => [{ at: at(min + 20), agent: 'scribe', event: 'start', maxFlop: E, freeBefore: '39456745470796236267' }, { at: at(min), agent: 'scribe', event: 'failed', maxFlop: E, channelId: `0x${min}`, error: 'miner acknowledgement timed out', freeAfter: '39052003413994846525' }];
  const four = [...ack(970), ...ack(885), ...ack(800), ...ack(715)];
  const costly = [{ at: at(8), agent: 'scribe', event: 'start', maxFlop: '1860000000000000000', freeBefore: '90300654269437152116' }, { at: at(6), agent: 'scribe', event: 'failed', maxFlop: '1860000000000000000', channelId: '0x4faa', error: 'open submission outcome unknown (channel 0x4faa)', freeAfter: '87594813407723844650' }];
  const p = overdueGatePolicy();
  // The four ack failures closed by themselves (ForceOpenExpired): fee only, escrow home.
  const closed = new Set(['0x970', '0x885', '0x800', '0x715']);
  assert.deepEqual([p.maxFailsPerDay, p.maxRefundedFailsPerDay, p.failPauseMs], [SPEND_POLICY.maxFailsPerDay * 2, SPEND_POLICY.maxRefundedFailsPerDay * 2, SPEND_POLICY.failPauseMs]);
  assert.match(spendGate(four, 'scribe', now).why, /4 failed sessions/);
  assert.equal(spendGate(four, 'scribe', now, p, null, closed).ok, true);
  assert.match(spendGate([...four, ...costly], 'scribe', now, p, null, closed).why, /pausing/, 'the pause after a failure stays');
  assert.equal(spendGate([...four, ...costly], 'scribe', now + 11 * 60_000, p, null, closed).ok, true);
  const eight = [...four, ...ack(600), ...ack(500), ...ack(400), ...ack(300)];
  assert.match(spendGate(eight, 'scribe', now, p, null, new Set([...closed, '0x600', '0x500', '0x400', '0x300'])).why, /8 failed sessions/, 'still a limit');
});

test('spendGate: failures whose escrow is back in the free balance do not stop the agent for a person (2026-12-14)', () => {
  // Scout's night: 0x3bf5 journaled with 12 FLOP still locked (closed by itself later), then a
  // session killed at 35 min with no balance row; by 05:30 UTC every FLOP was free again.
  const now = Date.parse('2026-12-14T05:30:00Z');
  const E = '12000000000000000000';
  const night = [
    { at: '2026-12-14T01:34:53.123Z', agent: 'scout', event: 'start', miner: 'A', maxFlop: E, freeBefore: '24010140534273482462' },
    { at: '2026-12-14T01:59:36.501Z', agent: 'scout', event: 'failed', miner: 'A', maxFlop: E, channelId: '0x3bf5', error: 'cooperative settlement outcome unknown (channel 0x3bf5)', freeAfter: '11574717199273923895' },
    { at: '2026-12-14T04:04:52.154Z', agent: 'scout', event: 'start', miner: 'B', maxFlop: E, freeBefore: '23574717199273923895' },
    { at: '2026-12-14T04:39:47.337Z', agent: 'scout', event: 'failed', miner: 'B', maxFlop: E, channelId: null, error: 'direct-session killed after 35 min without a result', freeAfter: null }
  ];
  assert.match(spendGate(night, 'scout', now).why, /kept their escrow/, 'without a balance the journal alone decides, as before');
  assert.equal(spendGate(night, 'scout', now, undefined, 23324448989322725051n).ok, true, 'both escrows are home');
  assert.match(spendGate(night, 'scout', now, undefined, 11324448989322725051n).why, /kept their escrow/, 'one escrow still locked: a person looks');
  // Returned failures still count toward the larger daily limit.
  assert.match(spendGate([...night, ...night.map((e) => ({ ...e }))], 'scout', now, undefined, 23324448989322725051n).why, /4 failed sessions/);
});

test('killedSessionRow: a killed session after its start becomes a failure the gate and avoid list see (2026-12-13)', () => {
  const now = Date.parse('2026-12-13T13:03:04Z');
  const start = { at: '2026-12-13T12:28:09.956Z', agent: 'scribe', event: 'start', miner: 'M', maxFlop: '2000000000000000000' };
  const row = killedSessionRow([start], 'scribe', { miner: 'M', maxFlop: 2000000000000000000n, ms: 35 * 60_000 }, now);
  assert.equal(row.event, 'failed');
  assert.match(row.error, /killed after 35 min/);
  assert.equal(row.maxFlop, '2000000000000000000');
  assert.equal(killedSessionRow([start, { ...start, event: 'failed' }], 'scribe', { miner: 'M', maxFlop: 1n, ms: 1 }, now), null, 'a result already exists');
  assert.equal(killedSessionRow([start], 'scout', { miner: 'M', maxFlop: 1n, ms: 1 }, now), null, 'other agent');
  assert.equal(avoidMiners([start, row], now).has('M'), true);
  assert.equal(spendGate([start, row], 'scribe', now).ok, false, 'pause after the failure');
  // One that broke off by a fault of its own says nothing about the miner; the gate counts it all the same (2026-12-28).
  const own = killedSessionRow([start], 'scribe', { miner: 'M', maxFlop: 2000000000000000000n, ms: 35 * 60_000, status: 1 }, now);
  assert.match(own.error, /broke off without a result \(exit 1\)/); assert.equal(avoidMiners([start, own], now).has('M'), false); assert.equal(spendGate([start, own], 'scribe', now).ok, false);
  assert.equal('close' in row, false); assert.deepEqual(killedSessionRow([start], 'scribe', { miner: 'M', maxFlop: 1n, ms: 1, share: 4 }, now).close, { share: 4 });
});

test('forced settlements (2026-12-14): posted, not paid; the miner is avoided and failures still count', () => {
  const now = Date.parse('2026-12-14T19:00:00Z');
  const coop = { at: '2026-12-14T17:37:22.466Z', agent: 'scribe', event: 'settled', miner: 'M1', minerPaid: '1700000000000000000', cooperative: true };
  const oldForced = { at: '2026-12-14T18:14:16.644Z', agent: 'scout', event: 'settled', miner: 'M2', minerPaid: null, cooperative: null };
  const posted = { at: '2026-12-14T18:30:00.000Z', agent: 'scout', event: 'posted', miner: 'M3', challengeEnd: '2018272' };
  assert.deepEqual([coop, oldForced, posted].map(isPaidSettle), [true, false, false]);
  assert.deepEqual([coop, oldForced, posted].map(isPostedSettle), [false, true, true]);
  const avoid = avoidMiners([coop, oldForced, posted], now);
  assert.deepEqual([...avoid].sort(), ['M2', 'M3']);
  assert.equal(avoidMiners([oldForced], Date.parse('2026-12-15T19:00:00Z')).size, 0, '24 h only');
  // a forced settlement does not clear earlier failures the way a paid settle does
  const fail = (at) => ({ at, agent: 'scout', event: 'failed', miner: 'M9', error: 'turn 0 timed out after 60000ms', channelId: '0x1', maxFlop: '2000000000000000000' });
  const j = [fail('2026-12-14T16:00:00Z'), fail('2026-12-14T17:00:00Z'), oldForced];
  assert.equal(spendGate(j, 'scout', now).ok, false);
  assert.equal(spendGate([...j, { ...coop, agent: 'scout', at: '2026-12-14T18:50:00Z' }], 'scout', now).ok, true);
});

test('refundDecision: a refund is signed only when its fee fits the balance and is at most a quarter of the escrow', async () => {
  const { refundDecision: decide, refundFeeMilli, REFUND_POLICY } = await import('../chain/spend-lib.mjs');
  const refundDecision = (q) => decide({ now: Date.parse('2026-12-20T00:00:00Z'), ...q }); // before the last weeks of the campaign
  const F = (x) => BigInt(Math.round(x * 1000)) * MILLI;
  // measured fees stay under the model at the multiplier read (slack covers the climb)
  assert.ok(refundFeeMilli('timeout', 100.7) >= 1470n);
  assert.ok(refundFeeMilli('expireForceOpen', 20.3) >= 143n);
  assert.ok(refundFeeMilli('finalize', 99.7) >= 7343n);
  assert.equal(refundFeeMilli('settle', 50), null);
  // Scout 2026-12-15: 0.816 FLOP Open, 0.270 free, 75x: cannot pay
  const now = refundDecision({ call: 'timeout', mult: 75, escrow: '0x00000000000000000b5303ad38b80000', free: 270413036090620069n });
  assert.equal(now.ok, false);
  assert.equal(now.status, 'dear');
  assert.match(now.why, /cannot pay/);
  // the same channel in a night dip: up to 0.24 FLOP of fee a small escrow goes (under half of it)
  assert.equal(refundDecision({ call: 'timeout', mult: 9, escrow: F(0.816), free: F(0.27) }).ok, true);
  assert.equal(refundDecision({ call: 'timeout', mult: 9, escrow: F(0.4), free: F(0.27) }).ok, false, 'over half of the escrow');
  const dip = refundDecision({ call: 'timeout', mult: 8, escrow: F(0.816), free: F(0.27) });
  assert.equal(dip.ok, true, dip.why);
  // Scribe's 2 FLOP PendingAck: expireForceOpen goes up to about 44x, not at 75x
  assert.equal(refundDecision({ call: 'expireForceOpen', mult: 44, escrow: F(2), free: F(2.288) }).ok, true);
  assert.equal(refundDecision({ call: 'expireForceOpen', mult: 75, escrow: F(2), free: F(2.288) }).ok, false);
  assert.equal(refundDecision({ call: 'timeout', mult: NaN, escrow: F(2), free: F(9) }).ok, false);
  assert.equal(REFUND_POLICY.maxShare, 0.25);
  // An overdue grant (next claim refused until a paid settle): the same Scout channel goes at 11x
  // (fee about 0.259 of 0.27 free), never above what the free balance pays, and 12x stays dear.
  assert.equal(refundDecision({ call: 'timeout', mult: 11, escrow: F(0.816), free: F(0.27) }).ok, false);
  const blockedDip = refundDecision({ call: 'timeout', mult: 11, escrow: F(0.816), free: F(0.27), blocked: true });
  assert.equal(blockedDip.ok, true, blockedDip.why);
  assert.match(refundDecision({ call: 'timeout', mult: 12, escrow: F(0.816), free: F(0.27), blocked: true }).why, /cannot pay/);
  assert.match(refundDecision({ call: 'timeout', mult: 40, escrow: F(1), free: F(5), blocked: true }).why, /75% of the escrow \(grant overdue\)/);
  assert.equal(REFUND_POLICY.blockedMaxShare, 0.75);
  // 2026-12-19: the chain's own quote replaces the model (1.354 FLOP at 99.7x, the model says 2.11)
  const q = (x) => F(x);
  assert.equal(refundDecision({ call: 'timeout', mult: 99.7, escrow: F(1.86), free: F(60), quote: q(1.354) }).feeMilli, 1490n);
  assert.equal(refundDecision({ call: 'timeout', mult: 99.7, escrow: F(1.86), free: F(60), quote: q(1.354) }).ok, false, 'a dip saves more than a FLOP');
  // Scribe 0xac44 (1.152 FLOP) in the 16x dip of 12-18, and the 0.6 FLOP channels
  assert.equal(refundDecision({ call: 'timeout', mult: 16, escrow: F(1.152), free: F(60), quote: q(0.217) }).ok, true);
  assert.equal(refundDecision({ call: 'timeout', mult: 16, escrow: F(0.6), free: F(60), quote: q(0.217) }).ok, true);
  assert.equal(refundDecision({ call: 'timeout', mult: 30, escrow: F(0.6), free: F(60), quote: q(0.407) }).ok, false);
  // finalize: at most a tenth of the escrow, also for a blocked agent
  assert.equal(refundDecision({ call: 'finalize', mult: 99.7, escrow: F(12), free: F(60), quote: q(7.343), blocked: true }).ok, false);
  assert.equal(refundDecision({ call: 'finalize', mult: 14, escrow: F(12), free: F(60), quote: q(1.031) }).ok, true);
});

test('refundPlan and refundCandidates: a forced settlement is finalized after its challenge window', async () => {
  const { refundPlan, refundCandidates } = await import('../chain/spend-lib.mjs');
  const ch = { openedAt: 1413320, sla: { maxDuration: 1200 }, state: { settling: { claimedGn: 230955, challengeEnd: 2018280 } } };
  const early = refundPlan(ch, 1628283);
  assert.equal(early.ok, false);
  assert.equal(early.pending, true, 'not closed: looked at again');
  assert.match(early.why, /challenge window ends at block 2018280/);
  assert.equal(refundPlan(ch, 2018281).call, 'finalize');
  assert.equal(refundPlan({ ...ch, state: { closed: null } }, 2018281).pending, undefined);
  const now = Date.parse('2026-12-30T07:00:00Z');
  const id = (b) => '0x' + b.repeat(32);
  const j = [
    { at: '2026-12-14T18:14:16Z', agent: 'scout', event: 'settled', minerPaid: null, channelId: id('c6') },
    { at: '2026-12-19T05:48:42Z', agent: 'scout', event: 'posted', channelId: id('30') },
    { at: '2026-12-19T05:49:00Z', agent: 'scout', event: 'settled', minerPaid: '1581000000000000000', channelId: id('a7') }
  ];
  assert.deepEqual(refundCandidates(j, 'scout', {}, now), [id('c6'), id('30')]);
  const f = [{ at: '2026-12-10T00:00:00Z', agent: 'scout', event: 'failed', channelId: id('30') }];
  assert.deepEqual(refundCandidates(f, 'scout', {}, now), []);
  assert.deepEqual(refundCandidates(f, 'scout', { [id('30')]: { status: 'settling', at: '2026-12-30T05:00:00Z' } }, now), [id('30')], 'a failure seen settling outlives 14 days');
  assert.deepEqual(refundCandidates(f, 'scout', { [id('30')]: { status: 'settling', at: '2026-12-30T06:30:00Z' } }, now), [], 'one look an hour');
  assert.deepEqual(refundCandidates([...j, { at: '2026-12-29T00:00:00Z', agent: 'scout', event: 'finalized', channelId: id('c6') }], 'scout', {}, now), [id('30')]);
});

test('feePlan: no reserve for fees above the chain cap of 100x', () => {
  const p = feePlan(99.9);
  assert.equal(p.planMult, 101);
  assert.equal(p.reserveMilli, 2705n);
  assert.equal(escrowMilli(4_340_300_000_000_000_000n, SPEND_POLICY, p.reserveMilli), 1635n, 'Scout 2026-12-19');
  assert.equal(feePlan(110).planMult, 143, 'a reading above the cap: the old rule');
});

test('refundCandidates: failed channels not refunded, not seen closed, failed refunds rest 6 h', async () => {
  const { refundCandidates } = await import('../chain/spend-lib.mjs');
  const A = '0x4a589306551cd112e014db5f14469a75881817380868d7d01ea678a455751d87';
  const B = '0xa1d3df5a6311c1d66d0f365b3d153bb5c1cff50f2fc211d63548a6555d9023f3';
  const C = '0x26dd13222e7831eec9fabf90cd9f12c4819b81ff9276319cb21b9116cdec25fc';
  const now = Date.parse('2026-12-15T07:00:00Z');
  const j = [
    { at: '2026-12-13T07:58:51Z', agent: 'scribe', event: 'failed', channelId: C },
    { at: '2026-12-13T11:11:33Z', agent: 'scribe', event: 'refunded', channelId: C },
    { at: '2026-12-14T17:49:36Z', agent: 'scribe', event: 'failed', channelId: B },
    { at: '2026-12-15T06:02:21Z', agent: 'scout', event: 'failed', channelId: A },
    { at: '2026-12-14T04:39:47Z', agent: 'scout', event: 'failed', channelId: null },
    { at: '2026-11-20T00:00:00Z', agent: 'scout', event: 'failed', channelId: '0x' + 'ab'.repeat(32) },
    { at: '2026-12-15T06:00:00Z', agent: 'scout', event: 'settled', channelId: '0x' + 'cd'.repeat(32) }
  ];
  assert.deepEqual(refundCandidates(j, 'scout', {}, now), [A], 'old (>14 d), null and settled rows are not candidates');
  assert.deepEqual(refundCandidates(j, 'scribe', {}, now), [B], 'refunded channel skipped');
  assert.deepEqual(refundCandidates(j, 'scribe', { [B]: { status: 'closed', at: '2026-12-15T06:00:00Z' } }, now), []);
  assert.deepEqual(refundCandidates(j, 'scribe', { [B]: { status: 'failed', at: '2026-12-15T04:00:00Z' } }, now), [], 'failed 3 h ago: rests');
  assert.deepEqual(refundCandidates(j, 'scribe', { [B]: { status: 'failed', at: '2026-12-15T00:30:00Z' } }, now), [B], 'failed 6.5 h ago: tries again');
  assert.deepEqual(refundCandidates([...j, j[3]], 'scout', {}, now), [A], 'one look per channel');
});
test('agentOrder: the agent whose grant has no paid settle yet goes first (2026-12-22 Scout)', async () => {
  const { agentOrder } = await import('../chain/spend-lib.mjs');
  const now = Date.parse('2026-12-22T13:00:00Z');
  const cs = { scout: { result: 'funded', doneAt: '2026-12-22T10:01:59Z' }, scribe: { result: 'funded', doneAt: '2026-12-22T10:11:04Z' } };
  const paid = (agent, at) => ({ at, agent, event: 'settled', minerPaid: '2023000000000000000' });
  const both = ['scribe', 'scout'];
  assert.deepEqual(agentOrder(both, cs, [], now), both, 'both unspent: the given order');
  assert.deepEqual(agentOrder(both, cs, [paid('scribe', '2026-12-22T12:29:18Z')], now), ['scout', 'scribe']);
  assert.deepEqual(agentOrder(both, cs, [paid('scribe', '2026-12-22T12:29:18Z'), paid('scout', '2026-12-22T12:40:00Z')], now), both, 'both safe');
  assert.deepEqual(agentOrder(both, { ...cs, scout: { result: 'funded', doneAt: '2026-12-22T05:00:00Z' } }, [], now), ['scout', 'scribe'], 'overdue before unspent');
  assert.deepEqual(agentOrder(['scribe'], cs, [], now), ['scribe']);
});

test('dearLooks: a channel too dear to refund rests until fees fall, blocked changes or an hour passes', async () => {
  const { dearLooks, refundCandidates } = await import('../chain/spend-lib.mjs');
  const now = Date.parse('2026-12-22T12:00:00Z');
  const id = (b) => '0x' + b.repeat(32);
  const ids = ['a1', 'a2', 'a3', 'a4'].map(id);
  const dear = (at, more = {}) => ({ status: 'dear', at, mult: 100, blocked: false, ...more });
  const fresh = Object.fromEntries(ids.map((i) => [i, dear('2026-12-22T11:50:00Z')]));
  assert.deepEqual(dearLooks(ids, {}, { mult: 100 }, now), ids, 'never seen: looked at');
  assert.deepEqual(dearLooks(ids, fresh, { mult: 99.8 }, now), [], 'same fees: rest');
  assert.deepEqual(dearLooks(ids, fresh, { mult: 89 }, now), ids, 'fees fell more than a tenth');
  assert.deepEqual(dearLooks(ids, fresh, { mult: 100, blocked: true }, now), ids, 'an overdue grant may pay more');
  assert.deepEqual(dearLooks(ids, fresh, { mult: NaN }, now), ids, 'fees unknown: as before');
  assert.deepEqual(dearLooks(ids, { ...fresh, [id('a2')]: dear('2026-12-22T11:50:00Z', { mult: null }) }, { mult: 100 }, now), [id('a2')], 'recorded without a multiplier');
  const old = { [id('a1')]: dear('2026-12-22T10:30:00Z'), [id('a2')]: dear('2026-12-22T10:10:00Z'), [id('a3')]: dear('2026-12-22T10:20:00Z'), [id('a4')]: dear('2026-12-22T11:30:00Z') };
  assert.deepEqual(dearLooks(ids, old, { mult: 100 }, now), [id('a2'), id('a3')], 'after an hour, two a run, longest unseen first');
  assert.deepEqual(dearLooks(ids, { ...fresh, [id('a3')]: { status: 'closed', reconcile: 'retry', tries: 1 } }, { mult: 100 }, now), [id('a3')], 'other states are not held back');
  const j = [{ at: '2026-12-22T11:00:00Z', agent: 'scout', event: 'failed', channelId: id('a1') }];
  assert.deepEqual(refundCandidates(j, 'scout', fresh, now), [id('a1')], 'a dear channel stays a candidate');
});

test('refundCandidates: a channel that was too dear to refund is not forgotten after 14 days, a finished one is', async () => {
  // 2026-12-29: sixteen channels of Scribe's held 26.1 FLOP, failed 12-17 to 12-22 and refused at 100x since; fees had not fallen.
  const { refundCandidates, dearLooks, refundDecision } = await import('../chain/spend-lib.mjs');
  const id = (b) => '0x' + b.repeat(32); const at = '2026-12-17T08:10:00Z';
  const j = ['ac', '40', '41'].map((b) => ({ at, agent: 'scribe', event: 'failed', channelId: id(b).toUpperCase().replace('0X', '0x'), maxFlop: '1152000000000000000' }));
  const state = { [id('ac')]: { status: 'dear', at: '2026-12-29T11:30:00Z', mult: 100, blocked: false }, [id('40')]: { status: 'closed', at } };
  assert.deepEqual(refundCandidates(j, 'scribe', { [id('41')]: { status: 'failed', at: '2026-12-29T11:30:00Z' } }, Date.parse('2027-01-20T00:00:00Z')), [id('41')], 'a refund that failed is tried again however old');
  const soon = Date.parse('2026-12-31T08:00:00Z'); const later = Date.parse('2026-12-31T08:20:00Z'); const end = Date.parse('2027-02-28T00:00:00Z');
  assert.deepEqual(refundCandidates(j, 'scribe', state, soon), [id('ac'), id('41')]);
  assert.deepEqual(refundCandidates(j, 'scribe', state, later), [id('ac')], 'one that nobody found on the chain is left after 14 days');
  assert.deepEqual(refundCandidates(j, 'scribe', state, end), [id('ac')], 'to the end of the campaign');
  assert.deepEqual(dearLooks(refundCandidates(j, 'scribe', state, end), state, { mult: 20 }, end), [id('ac')], 'and looked at as soon as fees are lower');
  assert.deepEqual(refundCandidates([...j, { at: '2027-01-10T00:00:00Z', agent: 'scribe', event: 'refunded', channelId: id('ac') }], 'scribe', state, end), []);
  assert.deepEqual(refundCandidates(j, 'scribe', state, Date.parse('2027-05-01T00:00:00Z')), []);
  // Near the end of the campaign what leaves a tenth is taken at any fee, and not a day earlier.
  const F = (x) => BigInt(Math.round(x * 1000)) * 10n ** 15n; const ask = (call, escrow, quote, day, free = 20) => refundDecision({ call, mult: 100, escrow: F(escrow), free: F(free), quote: F(quote), now: Date.parse(`${day}T00:00:00Z`) });
  assert.equal(ask('timeout', 1.86, 1.392, '2027-02-09').ok, false);
  assert.equal(ask('timeout', 1.86, 1.392, '2027-02-10').ok, true);
  assert.match(ask('timeout', 1.86, 1.392, '2027-02-10').why, /before the campaign ends/);
  assert.equal(ask('timeout', 1.152, 1.392, '2027-02-10').ok, false, 'never for more than it brings');
  assert.equal(ask('timeout', 1.7, 1.392, '2027-02-10').ok, false, 'nor for all but a trifle');
  assert.equal(ask('finalize', 12, 7.424, '2027-02-10').ok, false, 'the miner is paid first there: it may bring less than its fee');
  assert.equal(ask('finalize', 4.393, 7.424, '2027-02-10').ok, false);
  assert.match(ask('finalize', 12, 7.424, '2027-02-10', 8).why, /free 8 cannot pay it/);
  // Of a forced settlement a fifth of what the miner had not earned is kept.
  assert.match(ask('finalize', 12, 7.424, '2026-12-29').why, /for at most 9\.6 FLOP back/);
  assert.match(ask('timeout', 1.86, 1.392, '2026-12-29').why, /for 1\.86 FLOP back/);
});

test('a failure whose channel is closed on chain kept no escrow (2026-12-15 Scribe)', () => {
  const now = Date.parse('2026-12-16T07:30:00Z');
  const B = 46099843388206179013n;
  const rows = [
    { at: '2026-12-15T12:20:42.059Z', agent: 'scribe', event: 'start', freeBefore: String(B), maxFlop: '12000000000000000000' },
    { at: '2026-12-15T12:55:37.116Z', agent: 'scribe', event: 'failed', channelId: null, error: 'direct-session killed after 35 min without a result', maxFlop: '12000000000000000000' },
    { at: '2026-12-15T13:52:48.651Z', agent: 'scribe', event: 'start', freeBefore: '33253391941676179013', maxFlop: '12000000000000000000' },
    { at: '2026-12-15T13:57:51.238Z', agent: 'scribe', event: 'failed', channelId: '0x34D0', freeAfter: '20406940495146179013', maxFlop: '12000000000000000000', error: 'cooperative settlement outcome unknown' },
    { at: '2026-12-15T15:00:59.528Z', agent: 'scribe', event: 'start', freeBefore: '32406940495146179013', maxFlop: '12000000000000000000' },
    { at: '2026-12-15T15:03:42.169Z', agent: 'scribe', event: 'failed', channelId: '0x70dd', freeAfter: '19560737247403887486', maxFlop: '12000000000000000000', error: 'cooperative settlement outcome unknown' },
  ];
  const free = 19560737247403887486n;
  assert.match(spendGate(rows, 'scribe', now, SPEND_POLICY, free).why, /kept their escrow/, 'without the chain look, as before');
  assert.equal(spendGate(rows, 'scribe', now, SPEND_POLICY, free, new Set(['0x34d0', '0x70dd'])).ok, true);
  assert.match(spendGate(rows, 'scribe', now, SPEND_POLICY, free, new Set(['0x34d0'])).why, /kept their escrow/, 'one open channel and the killed session still stop it');
  assert.equal(spendGate(rows, 'scribe', now, SPEND_POLICY, free, new Set(['0x34d0', '0x70dd', '0xother'])).ok, true);
  assert.equal(spendGate(rows, 'scribe', Date.parse('2026-12-15T15:10:00Z'), SPEND_POLICY, free, new Set(['0x34d0', '0x70dd'])).ok, false, 'the pause after a failure stays');
});

test('a closed channel whose escrow went to the miner does not put that miner on the avoid list', () => {
  const now = Date.parse('2026-12-16T07:30:00Z');
  const rows = [
    { at: '2026-12-15T13:52:48.651Z', agent: 'scribe', event: 'start', freeBefore: '33253391941676179013', maxFlop: '12000000000000000000' },
    { at: '2026-12-15T13:57:51.238Z', agent: 'scribe', event: 'failed', miner: 'M_REFUNDED', channelId: '0x34d0', freeAfter: '20406940495146179013', maxFlop: '12000000000000000000', error: 'cooperative settlement outcome unknown' },
    { at: '2026-12-15T15:00:59.528Z', agent: 'scribe', event: 'start', freeBefore: '32406940495146179013', maxFlop: '12000000000000000000' },
    { at: '2026-12-15T15:03:42.169Z', agent: 'scribe', event: 'failed', miner: 'M_PAID', channelId: '0x70DD', freeAfter: '19560737247403887486', maxFlop: '12000000000000000000', error: 'cooperative settlement outcome unknown' },
  ];
  assert.deepEqual([...avoidMiners(rows, now)].sort(), ['M_PAID', 'M_REFUNDED'], 'not reconciled yet');
  const settled = { at: '2026-12-15T15:20:00Z', agent: 'scribe', event: 'settled', miner: 'M_PAID', channelId: '0x70dd', minerPaid: '1', failedAt: '2026-12-15T15:03:42.169Z' };
  assert.deepEqual([...avoidMiners([...rows, settled], now)], ['M_REFUNDED']);
});

test('avoidMiners and minerRecords: a refunded failure at 100x benches its miner, a strong record outlives one failure (2026-12-19)', () => {
  const now = Date.parse('2026-12-19T01:00:00Z');
  const at = (h) => new Date(now - h * 3600_000).toISOString();
  const ok = (miner, h) => ({ at: at(h), agent: 'scribe', event: 'settled', miner, minerPaid: '1', channelId: `0xok${miner}${h}` });
  const bad = (miner, h) => ({ at: at(h), agent: 'scribe', event: 'failed', miner, channelId: `0xbad${miner}${h}`, error: 'turn 0 timed out after 255017ms', maxFlop: '1760000000000000000', freeAfter: '66552804037909435613' });
  const start = { at: at(3.5), agent: 'scribe', event: 'start', freeBefore: '68644273428779009511', maxFlop: '1760000000000000000' };
  // E40: one settle, one refunded failure (2.09 FLOP of fees): avoided. E16: 4 settles, 1 failure: kept.
  const j = [ok('E40', 20), ok('E16', 19), ok('E16', 18), ok('E16', 10), ok('E16', 5), start, bad('E40', 3), bad('E16', 2)];
  assert.deepEqual([...avoidMiners(j, now)], ['E40']);
  assert.deepEqual(provenMiners(j, now), ['E16', 'E40']);
  const twice = [...j, bad('E16', 1)];
  assert.equal(minerRecords(twice, now).get('E16').failingNow, true);
  assert.deepEqual([...avoidMiners(twice, now)].sort(), ['E16', 'E40'], 'two failures in a row bench it');
  assert.deepEqual(provenMiners(twice, now), ['E40']);
  // The second one had settled after all (settle-reconcile): it counts once, as a settle.
  const late = { ...ok('E16', 0.5), channelId: '0xBADE161', failedAt: at(1) };
  assert.deepEqual([...avoidMiners([...twice, late], now)], ['E40']);
  const r = minerRecords([...twice, late], now).get('E16');
  assert.deepEqual([r.settled, r.failed, r.failingNow], [5, 1, false]);
});

test('minerRecords: two sessions side by side that miss the same settle are one bad spell, a third one after them is not (edge-58, 2026-12-28)', () => {
  const now = Date.parse('2026-12-28T08:00:00Z'); const row = (agent, event, at, o = {}) => ({ agent, event, at: `2026-12-28T${at}Z`, miner: 'E58', maxFlop: '7200000000000000000', ...o });
  const lost = { error: 'cooperative settlement outcome unknown; inspect finalized history before recovery', freeAfter: '84970640946072083079' }; const paid = { minerPaid: '6120000000000000000' };
  const j = [row('scout', 'start', '02:30:43'), row('scout', 'settled', '04:09:36', { ...paid, channelId: '0xa1' }), row('scout', 'start', '04:10:45'), row('scribe', 'start', '05:01:35'), row('scribe', 'settled', '06:03:47', { ...paid, channelId: '0xa2' }),
    row('scout', 'settled', '06:11:07', { ...paid, channelId: '0xa3' }), row('scout', 'settled', '06:11:08', { ...paid, channelId: '0xa4' }),
    row('scribe', 'start', '06:11:34', { freeBefore: '93101778392642083079' }), row('scout', 'start', '06:13:22', { freeBefore: '15309875483424213732' }), row('scribe', 'failed', '07:47:14', { ...lost, channelId: '0xb1' }), row('scout', 'failed', '07:51:30', { ...lost, freeAfter: '2378738036854213732', channelId: '0xb2' })];
  const r = minerRecords(j, now).get('E58'); assert.deepEqual([r.settled, r.failed, r.failingNow], [4, 2, false]); assert.deepEqual([...avoidMiners(j, now)], []);
  // Both agents busy all the time, each opening before the other has failed: the third failure benches it all the same.
  const chainOf = [...j, row('scribe', 'start', '07:49:00', { freeBefore: '84970640946072083079' }), row('scribe', 'failed', '07:58:00', { ...lost, freeAfter: '77000000000000000000', channelId: '0xb4' })];
  assert.equal(minerRecords(chainOf.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)), now).get('E58').failingNow, true);
  // The next one there fails as well, opened after both were over: now it is failing.
  const third = [...j, row('scribe', 'start', '07:55:00', { freeBefore: '90698571000327083079' }), row('scribe', 'failed', '07:59:00', { ...lost, freeAfter: '82000000000000000000', channelId: '0xb3' })];
  assert.equal(minerRecords(third, now).get('E58').failingNow, true); assert.deepEqual([...avoidMiners(third, now)], ['E58']);
});

test('minerRecords: opens no block took cost nothing and make no miner "failing" (edge-58, 2026-12-26)', () => {
  const now = Date.parse('2026-12-27T07:47:00Z'); const t = (h) => new Date(now - h * 3600_000).toISOString();
  const row = (event, h, o = {}) => ({ at: t(h), agent: 'scribe', event, miner: 'E58', ...o });
  const paid = [20, 19, 18, 17].map((h) => row('settled', h, { minerPaid: '1', channelId: `0xok${h}` }));
  const real = row('failed', 14, { error: 'turn 0 timed out after 255000ms', channelId: '0xbad', freeAfter: '7' });
  const free = (h) => [row('start', h + 0.02, { freeBefore: '5' }), row('failed', h, { error: 'the opening was not included before block 2033645 and no longer can be. No channel was submitted', channelId: null, freeAfter: '5' })];
  const j = [...paid, row('start', 14.5, { freeBefore: '9' }), real, ...free(10.7), ...free(10.6)];
  const r = minerRecords(j, now).get('E58'); assert.deepEqual([r.settled, r.failed, r.failingNow], [4, 1, false]);
  assert.equal(avoidMiners(j, now).size, 0);
  assert.equal(avoidMiners([...j, row('start', 9.5, { freeBefore: '5' }), { ...real, at: t(9), channelId: '0xbad2' }], now).has('E58'), true, 'two that cost something bench it');
  const lag = { ...real, channelId: '0x31c5', error: 'direct session failed; on-chain recovery failed (channel 0x31c5)', causes: ['opened channel missing from finalized state'] };
  assert.equal(avoidMiners([lag], now).size, 0, 'a lagging node is not the miner');
});

test('listCandidates: ready tensormesh edges we do not avoid, cheapest floor first (2026-12-17)', () => {
  const m = (n, o = {}) => ({ miner: `5${String(n).replace(/0/g, 'z').padStart(47, 'A')}`, endpoint: `https://edge-${n}.f.tensormesh.app`, model: 'qwen/qwen3-14b', ready: true, acceptingNow: true, minEscrowFlop: '0.46', ...o });
  const body = { data: [m(11, { minEscrowFlop: '0.39' }), m(40), m(41, { ready: false }), m(42, { acceptingNow: false }), m(53, { minEscrowFlop: '0.41' }), m(54, { minEscrowFlop: '0.7' }), m(60, { endpoint: 'https://evil.example' }), m(61, { model: 'other/model' }), m(62, { minEscrowFlop: 'x' })] };
  const avoid = new Set([m(11).miner]);
  const c = listCandidates(body, 600n, avoid);
  assert.deepEqual(c.map((x) => x.endpoint), ['https://edge-53.f.tensormesh.app', 'https://edge-40.f.tensormesh.app']);
  assert.equal(c[0].miner, m(53).miner);
  assert.equal(listCandidates(body, 600n, avoid, 1).length, 1);
  assert.equal(listCandidates(body, 800n, avoid).length, 3, 'a 0.7 floor fits 0.8');
  assert.deepEqual(listCandidates({ error: 'unauthorized' }, 600n), []);
  assert.deepEqual(listCandidates(null, 600n), []);
});

test('provenMiners: edges that settled for us at least as often as they failed, best first; provenCandidates keeps the ready ones (2026-12-18)', () => {
  const now = Date.parse('2026-12-18T17:30:00Z');
  const at = (h) => new Date(now - h * 3600_000).toISOString();
  const A = '5GHnpREuLrPGpRaSUHGzW8L3HnVXHBzyzRiqWVPaT8TPyBkz';
  const B = '5GeLCDCkUFfL7K3Vvm1ruUTBEhjSkDUyJbPv3hbsUWgxZp4w';
  const C = '5GpF3ztimbYePQTQymbnjr6VKhkpYbphggmkLVPEm4dydDaK';
  const D = '5DAG35W6WybCbQDUrjTdkPR8KAJBacWQm2ywkWqXfcZMtEdk';
  const ok = (m, h, agent = 'scribe') => ({ at: at(h), agent, event: 'settled', miner: m, minerPaid: '1' });
  const bad = (m, h, error = 'direct-session killed after 35 min without a result') => ({ at: at(h), agent: 'scout', event: 'failed', miner: m, error });
  const j = [ok(A, 30), ok(A, 20), ok(A, 5, 'scout'), ok(B, 10), bad(B, 9), ok(B, 2), bad(C, 1), ok(D, 60), bad(D, 3, 'chain fees are 120 times normal'),
    { at: at(4), agent: 'scribe', event: 'settled', miner: C, minerPaid: null }];
  assert.deepEqual(provenMiners(j, now), [A, B]);
  assert.deepEqual(provenMiners([...j, bad(A, 1), bad(A, 1), bad(A, 1), bad(A, 1)], now), [B]);
  const list = { data: [
    { miner: A, endpoint: 'https://edge-07.f.tensormesh.app', model: 'qwen/qwen3-14b', ready: true, acceptingNow: true, minEscrowFlop: 0.42 },
    { miner: B, endpoint: 'https://edge-16.f.tensormesh.app', model: 'qwen/qwen3-14b', ready: true, acceptingNow: true, minEscrowFlop: 0.4 },
    { miner: C, endpoint: 'https://edge-24.f.tensormesh.app', model: 'qwen/qwen3-14b', ready: true, acceptingNow: true, minEscrowFlop: 0.38 }] };
  assert.deepEqual(provenCandidates(list, 1774n, [A, B]).map((c) => c.miner), [A, B]);
  assert.deepEqual(provenCandidates(list, 1774n, [A, B], new Set([A])).map((c) => c.miner), [B], 'avoided edges drop out');
  assert.deepEqual(provenCandidates({ data: [{ ...list.data[0], ready: false }] }, 1774n, [A]), [], 'not ready, not chosen');
  assert.deepEqual(provenCandidates(list, 400n, [A, B]).map((c) => c.miner), [B], 'floor above the escrow');
});

test('spendGate: stuck channels that lock a small part of the balance stop the agent at four, not two (2026-12-20)', () => {
  const now = Date.parse('2026-12-20T15:50:00Z');
  const free = 47783795104762702037n;
  const fail = (at, id, maxFlop = '1860000000000000000') => ({ at, agent: 'scribe', event: 'failed', miner: `5${id}`, maxFlop, channelId: id, error: `cooperative settlement outcome unknown (channel ${id})` });
  const two = [fail('2026-12-20T12:18:59.593Z', '0x05'), fail('2026-12-20T14:19:14.669Z', '0x2c')];
  assert.equal(spendGate(two, 'scribe', now, undefined, free).ok, true, spendGate(two, 'scribe', now, undefined, free).why);
  assert.match(spendGate(two, 'scribe', now).why, /2 failed sessions in 24 h kept/, 'no live balance: the old count');
  assert.match(spendGate(two, 'scribe', now, undefined, 10n * 10n ** 18n).why, /kept their escrow/, '3.72 of 10 FLOP is not small');
  assert.match(spendGate([fail('2026-12-20T12:18:59.593Z', '0x05', undefined), { ...two[1], maxFlop: null }], 'scribe', now, undefined, free).why, /kept their escrow/, 'an unknown amount is not small');
  const four = [fail('2026-12-20T10:00:00Z', '0x01'), fail('2026-12-20T11:00:00Z', '0x02'), ...two];
  assert.match(spendGate(four, 'scribe', now, undefined, free).why, /4 failed sessions in 24 h kept/, 'still a limit');
  assert.match(spendGate(two, 'scribe', Date.parse('2026-12-20T14:25:00Z'), undefined, free).why, /pausing/, 'the pause stays');
  // Sessions of today: two of 8.24 FLOP are a small part of 60 FLOP, not of 50; three of 80 are not (2026-12-29).
  const big = [fail('2026-12-20T12:18:59.593Z', '0x05', '8240000000000000000'), fail('2026-12-20T14:19:14.669Z', '0x2c', '8240000000000000000')]; const goes = (rows, flop) => spendGate(rows, 'scribe', now, undefined, flop * 10n ** 18n).ok;
  assert.deepEqual([goes(big, 60n), goes(big, 50n)], [true, false]); assert.equal(goes([fail('2026-12-20T10:00:00Z', '0x01', '8240000000000000000'), ...big], 80n), false);
});

test('a closed channel is asked about again until settle-reconcile knows how it ended (2026-12-21)', async () => {
  const { refundCandidates, reconcileVerdict } = await import('../chain/spend-lib.mjs');
  assert.equal(reconcileVerdict('journaled: scout settled 0x4d2b2da1… minerPaid 1 block 1530460'), 'done');
  assert.equal(reconcileVerdict('already journaled as settled; nothing to do'), 'done');
  assert.equal(reconcileVerdict('not a cooperative settle (TimedOutRefunded); journal unchanged'), 'done');
  assert.equal(reconcileVerdict('not a cooperative settle (no terminal event found); journal unchanged'), 'retry');
  assert.equal(reconcileVerdict(undefined), 'retry');
  const id = '0x' + '8f'.repeat(32); const now = Date.parse('2026-12-21T12:00:00Z');
  const j = [{ at: '2026-12-21T10:29:28Z', agent: 'scout', event: 'failed', channelId: id }];
  const at = '2026-12-21T10:31:00Z';
  assert.deepEqual(refundCandidates(j, 'scout', { [id]: { status: 'closed', at, reconcile: 'retry', tries: 1 } }, now), [id]);
  assert.deepEqual(refundCandidates(j, 'scout', { [id]: { status: 'closed', at, reconcile: 'retry', tries: 6 } }, now), []);
  assert.deepEqual(refundCandidates(j, 'scout', { [id]: { status: 'closed', at, reconcile: 'done', tries: 1 } }, now), []);
  assert.deepEqual(refundCandidates(j, 'scout', { [id]: { status: 'closed', at } }, now), []);
});

test('refundCandidates: the largest escrow is looked at first (2026-12-22)', async () => {
  const { refundCandidates } = await import('../chain/spend-lib.mjs');
  const now = Date.parse('2026-12-22T20:55:00Z');
  const row = (c, x) => ({ at: '2026-12-22T19:00:00Z', agent: 'scribe', event: 'failed', channelId: `0x${c.repeat(64)}`, maxFlop: String(BigInt(Math.round(x * 1000)) * MILLI), error: 'turn 0 timed out' });
  assert.deepEqual(refundCandidates([row('a', 1.86), row('b', 0.6), row('c', 12), row('d', 1.86)], 'scribe', {}, now).map((id) => id[2]), ['c', 'a', 'd', 'b']);
});

test('growthPolicy: sessions sized so the next refill reaches the 100 FLOP cap (2026-12-21)', async () => {
  const { growthPolicy, sessionEscrow } = await import('../chain/spend-lib.mjs');
  const F = (x) => BigInt(Math.round(x * 1000)) * MILLI;
  const claimState = { scout: { lastFundedAt: '2026-12-21T09:30:39Z' }, scribe: { lastFundedAt: '2026-12-21T09:45:21Z' } };
  const plan = feePlan(100);
  const settle = (agent, x) => ({ at: '2026-12-21T10:00:00Z', agent, event: 'settled', minerPaid: String(F(x * 0.85)), maxFlop: String(F(x)) });
  const size = (agent, free, journal, p = plan, now = Date.parse('2026-12-21T10:40:00Z')) => {
    const escrow = escrowMilli(F(free), SPEND_POLICY, p.reserveMilli);
    return sessionEscrow(escrow, 300n, growthPolicy({ claimState, journal, agent, free: F(free), plan: p, now }), p.openMilli);
  };
  // Scribe, 83.4 free, 1.86 settled since a 90 FLOP grant: the 48.1 that are missing in the 21 sessions the
  // hours hold (15 of 3.2 until 2026-12-26, when a session's fees were taken for twice what they are)
  const e = size('scribe', 83.4, [{ ...settle('scribe', 1.86), at: '2026-12-21T10:37:49Z' }]);
  assert.equal(e, 48_140n / 21n); assert.ok(83_400n - 21n * (e + 1_001n) > 0n, 'all 21 are paid for');
  // Scout, 12.4 free, no full refill in reach: four open fees a session, the rest after it
  assert.equal(size('scout', 12.4, []), 3720n);
  assert.equal(size('scout', 7.0, [settle('scout', 4.4)]), 4295n);
  // rows before the grant do not count
  assert.equal(size('scout', 12.4, [{ ...settle('scout', 40), at: '2026-12-21T01:00:00Z' }]), 3720n);
  // a full refill earned: the smallest sessions, whatever the fee
  assert.equal(size('scribe', 40, [settle('scribe', 50.5)]), 600n);
  // cheap fees: small sessions reach the cap by number, as many as the hours left hold
  const cheap = feePlan(1);
  assert.equal(size('scribe', 90, [settle('scribe', 40)], cheap), 600n);
  // 2026-12-23: a session holds the lane for about an hour. 20 h before the claim 18 of them fit,
  // 5 h before it only 4: 50 FLOP then need the 12 FLOP cap each.
  const hours = (h) => Date.parse('2026-12-22T09:45:21Z') - h * 3600_000;
  assert.equal(size('scribe', 90, [settle('scribe', 0.6)], cheap, hours(20)), 2744n);
  assert.equal(size('scribe', 90, [settle('scribe', 0.6)], cheap, hours(5)), 12000n);
  // a full refill out of reach: four open fees (12 FLOP until 2026-12-26); unknown grant: the old size
  assert.equal(size('scribe', 45, [settle('scribe', 1)]), 3720n);
  assert.equal(growthPolicy({ claimState: {}, journal: [], agent: 'scout', free: F(12), plan }), SPEND_POLICY);
});

test('lastResortAvoid: one old failure is forgiven to a miner that settled, nothing else is (2026-12-21)', async () => {
  const { lastResortAvoid } = await import('../chain/spend-lib.mjs');
  const now = Date.parse('2026-12-21T12:40:00Z');
  const row = (miner, event, at, x = {}) => ({ miner, event, at, agent: 'scribe', channelId: '0x' + miner + at, ...(event === 'settled' ? { minerPaid: '1' } : { error: 'turn timed out' }), ...x });
  const j = [
    row('one', 'settled', '2026-12-20T18:21:35Z'), row('one', 'failed', '2026-12-20T18:39:45Z'),
    row('fresh', 'settled', '2026-12-21T10:00:00Z'), row('fresh', 'failed', '2026-12-21T12:22:00Z'),
    row('twice', 'settled', '2026-12-20T18:00:00Z'), row('twice', 'failed', '2026-12-20T19:00:00Z'), row('twice', 'failed', '2026-12-20T20:00:00Z'),
    row('never', 'failed', '2026-12-20T18:00:00Z'),
    row('posted', 'settled', '2026-12-20T17:00:00Z'), row('posted', 'failed', '2026-12-20T17:30:00Z'), row('posted', 'posted', '2026-12-20T18:00:00Z')
  ];
  assert.deepEqual([...avoidMiners(j, now)].sort(), ['fresh', 'never', 'one', 'posted', 'twice']);
  assert.deepEqual([...lastResortAvoid(j, now)].sort(), ['fresh', 'never', 'posted', 'twice']);
});

test('lastResortPick: a miner that settled for us first, an unknown one only late (2026-12-21)', async () => {
  const { lastResortPick } = await import('../chain/spend-lib.mjs');
  const A = '5FnRLpfGNtE7KUCtHV1ZsrBQTjo51em6gVmq8HahnFqDEiaC'; const B = '5CwogsYoTNXVcj1qSVEuDqDTXeXo7K3QHTaGDpg3RjdFghPn';
  const m = (miner, n) => ({ miner, endpoint: `https://edge-${n}.f.tensormesh.app`, model: 'qwen/qwen3-14b', ready: true, acceptingNow: true, minEscrowFlop: '0.5' });
  const both = { data: [m(A, 28), m(B, 10)] }; const only = { data: [m(A, 28)] };
  const o = { proven: [B], avoid: new Set([B]), soft: new Set(), tries: 30 };
  assert.equal(lastResortPick(both, 3000n, { ...o, t: 1 }).miner, B);
  assert.equal(lastResortPick(only, 3000n, { ...o, t: 1 }), null);
  assert.equal(lastResortPick(only, 3000n, { ...o, t: 21 }).miner, A);
  assert.equal(lastResortPick(both, 3000n, { ...o, soft: new Set([A, B]), avoid: new Set([A, B]), t: 30 }), null);
});

test('spendGate: a failure count rests 2 h while little escrow is stuck, never past maxRestedFails (2026-12-22)', () => {
  const T0 = Date.parse('2026-12-22T14:00:00Z'); const flop = (n) => BigInt(Math.round(n * 1000)) * 10n ** 15n;
  const fails = (n) => Array.from({ length: n }, (_, i) => ({ agent: 'scribe', event: 'failed', error: 'turn 0 timed out', channelId: `0x${i}`, maxFlop: String(flop(2)), at: new Date(T0 + i * 60_000).toISOString() }));
  const at = (n, min) => T0 + (n - 1 + min) * 60_000;
  assert.equal(spendGate(fails(4), 'scribe', at(4, 30), SPEND_POLICY, flop(75)).ok, false, 'four failures stop');
  assert.equal(spendGate(fails(4), 'scribe', at(4, 121), SPEND_POLICY, flop(75)).ok, true, 'one more try after 2 h');
  assert.equal(spendGate(fails(4), 'scribe', at(4, 121), SPEND_POLICY, flop(20)).ok, false, 'too much of a small balance is stuck');
  assert.equal(spendGate(fails(8), 'scribe', at(8, 121), SPEND_POLICY, flop(200)).ok, false, 'hard stop');
});

test('a 100 FLOP grant goes out in sessions of the miner\'s minimum, a small one whole (2026-12-23)', async () => {
  const { growthPolicy, sessionCeiling, sizeSession } = await import('../chain/spend-lib.mjs');
  const now = Date.parse('2026-12-23T11:10:00Z'); const claimState = { scribe: { lastFundedAt: '2026-12-23T11:00:00Z' }, scout: { lastFundedAt: '2026-12-23T11:00:00Z' } };
  const plan = feePlan(100, SPEND_POLICY, { via: 'offer' });
  // As auto-spend asks: what one session may take (reach) and all that is there (up to farMilli).
  const day = (agent, balance, minMilli, fee = plan.openMilli) => {
    const journal = []; const parts = []; let free = balance;
    for (;;) {
      const f = free * MILLI; const escrow = escrowMilli(f, SPEND_POLICY, plan.reserveMilli); if (escrow === null || escrow < minMilli) return { parts, left: free };
      const grown = growthPolicy({ claimState, journal, agent, free: f, plan, now }); const ceiling = sessionCeiling(grown);
      const part = sizeSession({ escrow: escrowMilli(f, { ...SPEND_POLICY, capMilli: SPEND_POLICY.farMilli }, plan.reserveMilli), reach: escrow < ceiling ? escrow : ceiling, minMilli, grown, openMilli: plan.openMilli });
      parts.push(Number(part)); free -= part + fee;
      journal.push({ agent, event: 'settled', at: '2026-12-23T11:05:00Z', maxFlop: String(part * MILLI), minerPaid: String(part * MILLI) });
    }
  };
  const scribe = day('scribe', 102_793n, 6000n);
  assert.deepEqual(scribe.parts, Array(13).fill(6000), 'thirteen sessions (it was ten)');
  assert.ok(day('scribe', 102_793n, 8000n).parts.every((x) => x === 8000));
  // Scout's 15.1 FLOP carry one session: all of it goes, and the next refill is 24 instead of 12.
  assert.deepEqual(day('scout', 15_106n, 6000n).parts, [12000]);
  // From 17 FLOP on two sessions fit.
  const two = day('scout', 20_000n, 6000n).parts; assert.equal(two.length, 2); assert.ok(two[0] + two[1] > 14_500, `${two}`);
  // 2026-12-26: 32.6 FLOP would have gone out as 12 + 12 with 5.9 idle, 55 as four of 12. A session settles
  // the same G_n whatever its escrow, so they go in more of them, for about the same refill.
  const sum = (x) => x.reduce((n, y) => n + y, 0); const check = (parts, n, least) => { assert.equal(parts.length, n, `${parts}`); assert.ok(sum(parts) > least, `${parts}`); };
  check(day('scout', 32_572n, 6600n, 1001n).parts, 3, 25_000); check(day('scout', 32_700n, 6600n, 1001n).parts, 4, 26_000); // without an offer, whose open is cheaper
  check(day('scout', 32_572n, 4000n).parts, 5, 24_000); check(day('scout', 55_000n, 4000n).parts, 8, 43_000);
  assert.ok(day('scout', 55_000n, 4000n).parts.slice(0, -1).every((x) => x === 4920), 'four open fees, so that the refill still grows');
});

test('refillCap: the faucet says what a refill may bring, and sessions are not blown up for more than two days of work (2026-12-30)', async () => {
  const { refillCap, growthPolicy, worthOpening } = await import('../chain/spend-lib.mjs');
  const limits = (cap) => ({ faucet: { agent: { rolling24HourCapFlop: cap } } });
  assert.deepEqual([100, 150, 200, 1000, 10000].map((c) => refillCap(limits(c))), [100_000n, 150_000n, 200_000n, 200_000n, 200_000n]);
  for (const nothing of [null, undefined, {}, limits(null), limits(0), limits('x'), limits(Infinity)]) assert.equal(refillCap(nothing), SPEND_POLICY.refillCapMilli);
  const now = Date.parse('2026-12-30T12:00:00Z'); const claimState = { scribe: { lastFundedAt: '2026-12-30T10:00:00Z' } }; const plan = feePlan(100, SPEND_POLICY, { via: 'offer' });
  const paid = (flop) => [{ agent: 'scribe', event: 'settled', at: '2026-12-30T11:00:00Z', maxFlop: String(BigInt(flop) * 1000n * MILLI), minerPaid: '1' }];
  const at = (cap, settled, free) => { const policy = { ...SPEND_POLICY, refillCapMilli: refillCap(limits(cap)), sessionLaneMs: 125 * 60_000 }; return { policy, grown: growthPolicy({ claimState, journal: paid(settled), agent: 'scribe', free: BigInt(free) * 1000n * MILLI, plan, now }, policy) }; };
  // 60 FLOP settled: under the old cap the refill was full, under the new one it still grows.
  assert.equal(at(100, 60, 80).grown.needMilli, 0n); assert.equal(at(10000, 60, 80).grown.needMilli, 40_000n);
  // Under a cap that is never reached no session grows for want of hours: also not when the claim is late (45 FLOP must last then).
  const least = SPEND_POLICY.growFeeRatio * plan.openMilli; const late = Date.parse('2026-12-31T14:00:00Z');
  for (const free of [45, 75, 167, 300]) for (const settled of [0, 1, 50, 90]) {
    const { policy, grown } = at(10000, settled, free); assert.equal(grown.sessionMilli, least, `${free} free, ${settled} settled`);
    assert.equal(growthPolicy({ claimState, journal: paid(settled), agent: 'scribe', free: BigInt(free) * 1000n * MILLI, plan, now: late }, policy).sessionMilli, least);
  }
  assert.ok(at(100, 1, 160).grown.sessionMilli < 12_000n && at(100, 1, 45).grown.needMilli === 49_000n, 'the old cap: as before');
  assert.equal(at(10000, 100, 60).grown.needMilli, 0n, 'two days of work are earned: the least a miner asks');
  // Reckoned with the cap the plan was made with, not the policy's own: 8 FLOP more settled bring 16 back, however little G_n they carry.
  const { grown } = at(10000, 60, 80); assert.equal(worthOpening({ gn: 0, escrow: 8000n, grown, openMilli: 1100n, usual: 10_000_000 }), true);
});

test('growthPolicy: few hours before the claim a session carries its share of all that is left (2026-12-26)', async () => {
  const { growthPolicy } = await import('../chain/spend-lib.mjs'); const plan = feePlan(100, SPEND_POLICY, { via: 'offer' }); const funded = Date.parse('2026-12-26T12:00:00Z');
  const size = (free, hoursLeft) => growthPolicy({ claimState: { scout: { lastFundedAt: new Date(funded).toISOString() } }, journal: [], agent: 'scout', free: free * MILLI, plan, now: funded + (24 - hoursLeft) * 3600_000 }).sessionMilli;
  assert.equal(size(32_572n, 24), 4920n); assert.equal(size(32_572n, 10), 4920n);
  const late = size(32_572n, 4); assert.ok(late > 8000n && late < 8800n, `${late}: three sessions`);
  assert.equal(size(101_644n, 4), 12_000n, 'three sessions cannot settle 50: the cap'); assert.ok(size(101_644n, 24) < 2500n, 'a full refill is reached by number');
  // The sizes never jump up as the balance grows past what a full refill needs.
  let last = 0n; for (let free = 20_000n; free <= 110_000n; free += 1000n) { const s = size(free, 24); assert.ok(s <= 4920n, `${free}: ${s}`); last = s; } assert.ok(last < 2500n);
});

test('worthOpening: a small session with a left-over balance waits for the next grant (2026-12-23, Scout)', async () => {
  const { worthOpening, growthPolicy } = await import('../chain/spend-lib.mjs');
  const plan = feePlan(100, SPEND_POLICY, { via: 'offer' }); const claimState = { scout: { lastFundedAt: '2026-12-22T10:01:59Z' } }; const now = Date.parse('2026-12-23T10:11:00Z');
  const grown = (settled) => growthPolicy({ claimState, journal: settled ? [{ agent: 'scout', event: 'settled', at: '2026-12-22T13:34:00Z', maxFlop: String(settled * MILLI), minerPaid: String(settled * MILLI) }] : [], agent: 'scout', free: 5106n * MILLI, plan, now });
  const ask = (settled, escrow, gn) => worthOpening({ gn, escrow, grown: grown(settled), openMilli: plan.openMilli, usual: 3e6 });
  assert.equal(ask(2618n, 2218n, 630_912), false, 'what it did');
  assert.equal(ask(0n, 2218n, 630_912), true, 'without a paid settle the next claim is refused');
  assert.equal(ask(4840n, 5000n, 630_912), true, 'this one doubles the next refill');
  assert.equal(ask(54_380n, 5000n, 5e6), false, 'a full refill is earned: the FLOP carry a long session tomorrow');
  assert.equal(ask(54_380n, 6000n, 20e6), true, 'a long one goes at any time');
  assert.equal(worthOpening({ gn: 1, escrow: 5000n, grown: SPEND_POLICY, openMilli: 1230n, usual: 3e6 }), true, 'grant time unknown: as before');
});

test('lanePatience: a session waits for one of the best lanes while the hours leave room (2026-12-23, 2026-12-28)', async () => {
  const { usualLane, recentLane, lanePatience } = await import('../chain/spend-lib.mjs'); const M = 1e6; const h = 3600_000;
  const now = Date.parse('2026-12-23T11:10:00Z'); const at = (n) => new Date(now - n * h).toISOString().slice(0, 13);
  assert.equal(usualLane({}, now), SPEND_POLICY.laneUsual, 'nothing known yet');
  assert.equal(usualLane({ [at(1)]: 3.6 * M, [at(2)]: 3.5 * M, [at(3)]: 2 * M, [at(4)]: 3.5 * M, [at(5)]: 3.6 * M, [at(6)]: 2.1 * M, [at(7)]: 3.4 * M, [at(30)]: 99 * M }, now), 3.5 * M);
  // A better way found within the day is the usual after three hours of it, not after twelve.
  const old = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [at(i + 4), 3.5 * M])); assert.equal(usualLane({ ...old, [at(0)]: 9 * M, [at(1)]: 10 * M }, now), 3.5 * M); assert.equal(usualLane({ ...old, [at(0)]: 9 * M, [at(1)]: 10 * M, [at(2)]: 8 * M }, now), 9 * M);
  const plan = feePlan(100, SPEND_POLICY, { via: 'offer' }); const claimState = { scribe: { lastFundedAt: '2026-12-23T11:00:00Z' }, scout: { lastFundedAt: '2026-12-23T11:00:00Z' } };
  // What was to be had lately: the middle of the last three hours with a look, none older than eight.
  assert.equal(recentLane({}, now), null); assert.equal(recentLane({ [at(0)]: 9 * M, [at(2)]: 3 * M }, now), null, 'two say little'); assert.equal(recentLane({ [at(0)]: 9 * M, [at(2)]: 3 * M, [at(8)]: 5 * M }, now), null, 'too long ago');
  assert.equal(recentLane({ [at(0)]: 11.2 * M, [at(2)]: 15.8 * M, [at(4)]: 3.1 * M, [at(6)]: 99 * M }, now), 11.2 * M);
  // Sessions of four hours look every fifth hour: three such looks are lately too (2026-12-29).
  const seldom = { [at(1)]: 9 * M, [at(6)]: 3 * M, [at(11)]: 5 * M, [at(17)]: 99 * M }; assert.deepEqual([undefined, 125, 160, 250].map((min) => recentLane(seldom, now, min === undefined ? min : min * 60_000)), [null, null, null, 5 * M]);
  assert.equal(recentLane({ [at(1)]: 9 * M, [at(6)]: 3 * M, [at(17)]: 5 * M }, now, 250 * 60_000), null);
  const near = (x, y) => assert.ok(Math.abs(x - y) < 1, `${x} ${y}`);
  const ask = (o) => lanePatience({ claimState, agent: 'scribe', free: { scribe: 102_700n * MILLI, scout: 15_100n * MILLI }, plan, best: 3.5 * M, now, ...o });
  // A full grant and Scout's small one: 10 + 1 sessions of 65 min in 23.8 h leave an hour each.
  const p = ask({}); assert.equal(p.budgetMs, SPEND_POLICY.lanePatienceMs); near(p.goal, 0.9 * 3.5 * M);
  const later = (hours, o = {}) => ask({ free: { scribe: 102_700n * MILLI }, since: now, now: now + hours * h, ...o }).goal;
  near(later(1), 0.6 * 3.5 * M); assert.equal(later(3), 0, 'then whatever is best');
  near(ask({ since: now - h }).goal, 0.85 * 3.5 * M); // the grant is ten minutes old, what was waited before it does not count
  // The good ones stayed away for hours: two fifths of the best more than there was are asked, and the fall is the same.
  near(ask({ lately: M }).goal, 2.4 * M); near(later(1, { lately: M }), 1.35 * M); near(ask({ lately: 3 * M }).goal, p.goal);
  // Two full grants do not fit into a day with waits: the hours are scarce then, and a lane half as good
  // takes as many of them. A good one comes free every few minutes, so a third of the best is given up in 19 of them (2026-12-28).
  const min = 60_000; const both = { free: { scribe: 102_700n * MILLI, scout: 102_700n * MILLI } }; const long = { ...SPEND_POLICY, sessionLaneMs: 125 * min };
  near(ask(both).budgetMs, 9.75 * min); near(lanePatience({ claimState, agent: 'scribe', ...both, plan, best: 15 * M, now }, long).budgetMs, 18.75 * min);
  const after = (waited) => lanePatience({ claimState, agent: 'scout', ...both, plan, best: 15 * M, since: now, now: now + waited * min }, long).goal;
  near(after(0), 13.5 * M); near(after(18.75), 9 * M); assert.ok(11 * M < after(10) && 11 * M > after(11)); assert.equal(after(57), 0);
  // What settles before the claim comes back twice: in the last hours no wait costs one of the sessions that still fit.
  const left = (minutes, o = {}) => ask({ ...both, now: now + (24 * 60 - 10 - minutes) * min, ...o }).budgetMs;
  near(left(134), 2 * min); assert.equal(ask({ ...both, now: now + (24 * 60 - 10 - 65.5) * min }).goal, 0); near(left(2 * 65 + 40), 9.75 * min); near(left(200), 9.75 * min);
  // Not when the refill is full already, and one that ends after the claim, late as it may be, waits as always.
  near(left(134, { need: 0n }), 9.75 * min); near(left(134, { need: 5_000n }), 2 * min); near(left(60), 9.75 * min); near(left(-90), 9.75 * min); near(ask({ now: now + 22.8 * h, free: { scribe: 12_700n * MILLI, scout: 0n } }).goal, 0.9 * 3.5 * M);
  assert.equal(ask({ claimState: {} }).goal, 0, 'an unknown grant time: no wait');
  // Hours to spare: what a full grant is split into takes more than the day, four sessions of 125 min and the pauses between them nine hours.
  const spare = (milli) => lanePatience({ claimState, agent: 'scribe', free: { scribe: milli * MILLI }, plan, best: 0, now }, long).spareMs / h;
  assert.ok(spare(102_700n) < -1 && spare(102_700n) > -2, `${spare(102_700n)}`); near(spare(42_500n), 24 - 1 / 6 - (4 * 140 - 15) / 60); near(spare(0n), 24 - 1 / 6);
  // 18.1 FLOP are two sessions of 60 answers, not one and a half: with 6.2 hours left the first one opens now (2026-12-28).
  const plain = feePlan(100); const two = lanePatience({ claimState: { scout: { lastFundedAt: new Date(now - 17.8 * h).toISOString() } }, agent: 'scout', free: { scout: 18_131n * MILLI }, plan: feePlan(100, SPEND_POLICY, { via: 'offer' }), plain, best: 0, now }, long); near(two.spareMs / min, 6.2 * 60 - 265);
  // 8 FLOP hold one short session: it needs its hours too, or it would wait for the next run and settle too late for the claim. Nothing to send needs none.
  const last = (milli) => lanePatience({ claimState: { scout: { lastFundedAt: new Date(now - 20.6 * h).toISOString() } }, agent: 'scout', free: { scout: milli * MILLI }, plan, plain, best: 0, now }, long).spareMs / min; near(last(8_000n), 3.4 * 60 - 125); near(last(plain.reserveMilli + 500n), 3.4 * 60);
  assert.equal(lanePatience({ claimState: {}, agent: 'scribe', free: { scribe: 5n }, plan, best: 0, now }).spareMs, 0, 'an unknown grant time: nothing is known to spare');
  // What is left of a grant still asks for one session.
  assert.ok(ask({ free: { scribe: 11_990n * MILLI } }).budgetMs > 0);
});

test('neverOpened: an open the pool refused is not searched for a settle (2026-12-22, 0xd9d0…)', async () => {
  const { neverOpened, neverServed, fastFail } = await import('../chain/spend-lib.mjs');
  const start = { agent: 'scribe', event: 'start', freeBefore: '77919159991429735626' };
  const fail = { agent: 'scribe', event: 'failed', channelId: '0xd9', freeAfter: '77919159991429735626', error: 'open submission outcome unknown; retain the original intent and reconcile before retrying (channel 0xd9)', causes: ['Transaction outcome unconfirmed (SubmissionError, 0xed)', '1010: Invalid Transaction: Transaction is outdated'] };
  assert.equal(neverOpened([start, fail], fail), true);
  const paid = { ...fail, freeAfter: '74000000000000000000' };
  assert.equal(neverOpened([start, paid], paid), false, 'the balance moved');
  const timeout = { ...fail, causes: ['Transaction outcome unconfirmed (Timeout, 0xab)'] };
  assert.equal(neverOpened([start, timeout], timeout), false, 'a timeout may still land');
  assert.equal(neverOpened([], undefined), false);
  // 2026-12-23, 0x31f2…: whether it landed or not, no turn was asked for, so no settle can exist.
  assert.equal(neverServed(timeout), true); assert.equal(neverServed(paid), true); assert.equal(neverServed(undefined), false);
  assert.equal(neverServed({ ...timeout, turns: 3 }), false); assert.equal(neverServed({ ...timeout, error: 'cooperative settlement outcome unknown' }), false);
  assert.equal(fastFail(2680n, 73956770490183992085n), true);
  // 2026-12-23: every session, a window lasts an hour now and the refund looks bring the escrow back.
  assert.equal(fastFail(2618n, 5203849584879029135n), true);
  const before = { ...SPEND_POLICY, fastFailShare: 0.08 };
  assert.equal(fastFail(2618n, 5203849584879029135n, {}, before), false, 'the share still works');
  // 2026-12-22: at 100x that refund costs 1.53 FLOP, so waiting 37 min for it is no gain; in a fee
  // dip, or for a large escrow, it is.
  assert.equal(fastFail(2618n, 5203849584879029135n, { mult: 100 }, before), true);
  assert.equal(fastFail(2618n, 5203849584879029135n, { mult: 16 }, before), false);
  assert.equal(fastFail(12000n, 16_500_000_000_000_000_000n, { mult: 100 }, before), false);
});

test('sessionWatch: a refused or endless session is lost at once, a verified one never', async () => {
  const { sessionWatch, watchedFetch } = await import('../chain/session-watch.mjs');
  const id = `0x${'ab'.repeat(32)}`; const E = 'https://edge-23.f.tensormesh.app';
  const call = (w, path, t, ok, dur = 1000, init) => w.end(w.start(`${E}/session/${path}`, init, t), { ok, why: 'HTTP 401' }, t + dur);
  let w = sessionWatch();
  assert.equal(w.start('https://flop.tensormesh.app/api/miners', undefined, 0), null);
  assert.equal(w.dead(1e9), null, 'no session call yet: the open or the acknowledgement is the SDK\'s to judge');
  call(w, 'info', 0, false); call(w, 'info', 1500, true); // the first one only fetches the challenge
  call(w, 'open', 3000, true, 1000, { body: JSON.stringify({ channelId: id }) });
  assert.equal(w.channelId, id);
  w.start(`${E}/session/turn`, {}, 5000);
  assert.equal(w.dead(5000 + 255_000), null, 'the SDK allows 255 s');
  assert.match(w.dead(5000 + 331_000), /no verified answer/);
  w.start(`${E}/session/ack`, {}, 200_000);
  assert.equal(w.dead(1e9), null, 'verified: the SDK settles');
  w = sessionWatch(); call(w, 'turn', 0, false);
  assert.equal(w.dead(60_000), null, 'time for a retry');
  assert.match(w.dead(92_000), /turn failed: HTTP 401/);
  w = sessionWatch();
  await assert.rejects(watchedFetch(w, async () => { throw new Error('aborted'); })(`${E}/session/open`, {}), /aborted/);
  assert.match(w.dead(Date.now() + 91_000), /open failed: aborted/);
  const res = { ok: true, status: 200 };
  assert.equal(await watchedFetch(w, async () => res)(`${E}/session/ack`, {}), res);
});

test('nothingSubmitted: an expired offer lets the run try another miner (2026-12-22)', async () => {
  const { nothingSubmitted } = await import('../chain/spend-lib.mjs');
  const t = Date.parse('2026-12-22T16:14:30Z');
  const start = { at: '2026-12-22T16:14:38Z', agent: 'scribe', event: 'start', freeBefore: '72' };
  const fail = { at: '2026-12-22T16:14:42Z', agent: 'scribe', event: 'failed', channelId: null, freeAfter: '72', error: 'no live signed offer matches the miner, model, escrow and duration; verify the offer source or wait for fresh terms. No channel was submitted' };
  assert.equal(nothingSubmitted([start, fail], 'scribe', t), true);
  assert.equal(nothingSubmitted([start, fail], 'scribe', t + 60_000), false, 'an older failure');
  assert.equal(nothingSubmitted([start, { ...fail, freeAfter: '70' }], 'scribe', t), false, 'a fee was paid');
  assert.equal(nothingSubmitted([start, { ...fail, channelId: '0x1' }], 'scribe', t), false);
  assert.equal(nothingSubmitted([], 'scribe', t), false);
});

test('a miner with a high minimum gets that minimum, not the whole grant (2026-12-22, 12-23)', async () => {
  const { sessionCeiling, growthPolicy, checkOfferPick, sessionEscrow } = await import('../chain/spend-lib.mjs');
  const F = (x) => BigInt(Math.round(x * 1000)) * MILLI;
  const plan = feePlan(100);
  const claimState = { scribe: { lastFundedAt: '2026-12-22T10:11:04Z' }, scout: { lastFundedAt: '2026-12-22T10:01:59Z' } };
  const paid = [{ agent: 'scribe', event: 'settled', at: '2026-12-22T18:40:31Z', maxFlop: String(F(46.38)), minerPaid: String(F(39.43)) }];
  // Scribe at 20:04 UTC: 16.54 free, 3.62 to go; edge-45's offer asked for 8 FLOP and got all 12.
  const now = Date.parse('2026-12-22T20:04:00Z');
  const grown = growthPolicy({ claimState, journal: paid, agent: 'scribe', free: F(16.537), plan, now });
  assert.equal(grown.needMilli, 3620n);
  const top = sessionCeiling(grown);
  assert.equal(sessionEscrow(12000n, 8000n, grown, plan.openMilli), 8000n, 'the refill needs 3.62 more, so 8 is plenty');
  assert.equal(sessionEscrow(12000n, 10000n, { ...grown, needMilli: 0n }, plan.openMilli), 10000n, 'a full refill: the minimum');
  assert.equal(sessionEscrow(9000n, 10000n, grown, plan.openMilli), 9000n, 'never more than there is');
  // Every miner asks for 8 FLOP or more since 12-23: the ceiling no longer shuts them all out.
  assert.equal(top, SPEND_POLICY.capMilli);
  const miner = '5EjWy4fHSfN8Xs2JB8EHp7CBaWcoZP92Xoot7gbExXtbCopu';
  const pick = { miner, endpoint: 'https://edge-45.f.tensormesh.app', model: 'qwen/qwen3-14b' };
  const offers = { data: [{ offer: { miner, minEscrow: String(F(8)) } }] };
  assert.equal(checkOfferPick(pick, offers, top).ok, true);
  assert.equal(checkOfferPick(pick, offers, sessionCeiling(grown, {}, { ...SPEND_POLICY, ceilingMilli: 5000n })).ok, false, 'the ceiling itself still works');
  // A small grant that must grow in few large sessions keeps its size: all of it goes while the refill needs it.
  const scout = growthPolicy({ claimState, journal: [], agent: 'scout', free: F(15.1), plan, now });
  assert.equal(sessionCeiling(scout) >= 2n * scout.sessionMilli, true);
  assert.equal(sessionEscrow(12000n, 10000n, scout, plan.openMilli), 12000n);
  // A full refill earned: small sessions, but a 4.4 FLOP minimum still works.
  assert.equal(sessionCeiling({ ...SPEND_POLICY }) >= 4400n, true);
  assert.equal(sessionCeiling({ ...SPEND_POLICY }, { overdue: true }), SPEND_POLICY.capMilli);
});

test('bestLanes: the miner where a FLOP settles the most G_n, among those with room (2026-12-23 list)', async () => {
  const { bestLanes, checkPick, ENDPOINT } = await import('../chain/spend-lib.mjs');
  const m = (name, miner, o) => ({ name, miner, endpoint: name.startsWith('gc') ? `https://${name}.tensormesh.app` : `https://${name}.f.tensormesh.app`, model: 'qwen/qwen3-14b', ready: true, acceptingNow: true, capacity_fits: true, maxDurationBlocks: 2400, ...o });
  const E11 = '5HVb9WH9CKQZkQs7Ue3jeUCv79y2sfDAj3sR7eFvYhJ6ATSX'; const E14 = '5DMQF6PjNxdN5aqAteoku7Br23cVuCkr1QPBraHQTMN2BYtR'; const E54 = '5DG8WsMWN2Hgd631rzM2T8PVqVWe64GdU3QR1H8MfeGE4354';
  const G29 = '5FYm874T5A52pLB6kU33yEgr9UyFoyFrq7jbGz3UD5Pchifp'; const E10 = '5GeLCDCkEJFpsSprKtaeh8JLmoWPkSTRXRjPGG3Xj8eRRim4';
  const body = { data: [
    m('edge-54', E54, { minEscrowFlop: '8', maxTurns: 12, session_gflops: 4595, cap_gflops: 294080, places: 64, in_progress: 9, capacity_free_slots: 55 }),
    m('gc-29', G29, { minEscrowFlop: '10', maxTurns: 4, maxDurationBlocks: 3600, session_gflops: 24477, cap_gflops: 146862, places: 6, in_progress: 3, capacity_free_slots: 3 }),
    m('edge-14', E14, { minEscrowFlop: '10', maxTurns: 1024, session_gflops: 10817, cap_gflops: 129807, places: 12, in_progress: 5, capacity_free_slots: 7 }),
    m('edge-11', E11, { minEscrowFlop: '10', maxTurns: 20, session_gflops: 14886, cap_gflops: 491265, places: 33, in_progress: 16, capacity_free_slots: 17 }),
    m('edge-10', E10, { minEscrowFlop: '90', maxTurns: 6, session_gflops: 39397, cap_gflops: 472769, places: 12, in_progress: 6, capacity_free_slots: 6 })] };
  const names = (l) => l.map((c) => /\/\/([a-z]+-\d+)/.exec(c.endpoint)[1]);
  const best = bestLanes(body, 12000n, new Set(), { blockSeconds: 1.67 });
  assert.deepEqual(names(best), ['edge-11', 'edge-14', 'gc-29', 'edge-54'], 'edge-10 asks for 90 FLOP; with its 64 places edge-54 may not settle in time (crowdSettles)');
  assert.ok(best[0].load.gn > 20e6 && best[0].load.turns === 20, JSON.stringify(best[0].load));
  // A miner that settled for us before counts in full, a new one a little less.
  const met = bestLanes(body, 12000n, new Set(), { blockSeconds: 1.67, known: new Set([E11]) });
  assert.ok(Math.abs(met[0].value * SPEND_POLICY.unknownShare - best[0].value) < 1);
  // Less time left in the run: a shorter window and less work, never more.
  assert.ok(bestLanes(body, 12000n, new Set(), { blockSeconds: 1.67, seconds: 2400 })[0].load.gn < best[0].load.gn);
  assert.deepEqual(names(bestLanes(body, 9000n)), ['edge-54']);
  assert.deepEqual(names(bestLanes(body, 12000n, new Set([E11]))), ['edge-14', 'gc-29', 'edge-54'], 'a miner we avoid is left out');
  body.data[3].capacity_free_slots = 1; body.data[2].capacity_fits = false; assert.deepEqual(names(bestLanes(body, 12000n)), ['gc-29', 'edge-54'], 'no room, no session');
  assert.deepEqual(names(bestLanes(body, 12000n, new Set(), { busy: true })).slice(0, 2), ['edge-11', 'edge-14'], 'what could be waited for');
  assert.deepEqual(bestLanes({ error: 'busy' }, 12000n), []);
  // The picker names gc miners now, on tensormesh's own domain only.
  assert.equal(checkPick({ model: 'qwen/qwen3-14b', miner: G29, endpoint: 'https://gc-29.tensormesh.app', min_escrow_flop: 10, free_slots: 3 }, 12000n).ok, true);
  assert.equal(checkPick({ model: 'qwen/qwen3-14b', miner: G29, endpoint: 'https://gc-109.g.tensormesh.app', min_escrow_flop: 6.4, free_slots: 3 }, 12000n).ok, true, 'gc-NN.g hosts, 2026-12-24');
  for (const now of ['https://edge-58.f.tensornet.app', 'https://gc-29.tensornet.app', 'https://gc-109.g.tensornet.app']) assert.ok(ENDPOINT.test(now), 'the operator renamed itself, 2026-12-26');
  for (const bad of ['https://gc-29.tensornet.app.evil.example', 'https://edge-58.f.tensorset.app', 'https://edge-58.f.tensor.app', 'https://edge-58.f.tensormeshnet.app', 'https://gc-29.f.tensornet.app', 'http://edge-58.f.tensornet.app']) assert.ok(!ENDPOINT.test(bad), bad);
  for (const bad of ['https://gc-29.tensormesh.app.evil.example', 'https://gc-109.g.tensormesh.app.evil.example', 'https://edge-11.g.tensormesh.app', 'https://gc-109.gg.tensormesh.app', 'https://gc-29.f.tensormesh.app', 'https://x.tensormesh.app', 'http://gc-29.tensormesh.app']) assert.equal(ENDPOINT.test(bad), false, bad);
});

// tensormesh's list of 2026-12-24 14:25 UTC: four of its rows, with the terms for an open without an offer.
const PLAIN = { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 60, maxDurationBlocks: 3600 }, note: 'Opened on the chain without a signed offer: 6 FLOP plus 0.02 FLOP per answer, at most 60 answers, up to 3600 blocks.' };
const edge = (n, miner, o) => ({ name: `edge-${n}`, miner, endpoint: `https://edge-${n}.f.tensormesh.app`, model: 'qwen/qwen3-14b', ready: true, acceptingNow: true, capacity_fits: true, capacity_free_slots: 5, maxTurns: 20, maxDurationBlocks: 3600, minEscrowFlop: '6.4', withoutSignedOffer: PLAIN, ...o });
const [M58, M91, M16, M14] = ['5HVb9WH9CKQZkQs7Ue3jeUCv79y2sfDAj3sR7eFvYhJ6ATSX', '5DnwezUrY4T5QTborfSrDYEfMLJB5LX1XSnEMFsqf8zJEY3J', '5DMQF6PjNxdN5aqAteoku7Br23cVuCkr1QPBraHQTMN2BYtR', '5DG8WsMWN2Hgd631rzM2T8PVqVWe64GdU3QR1H8MfeGE4354'];
const LIST = { data: [
  edge(16, M16, { session_gflops: 22209, cap_gflops: 133254, places: 6, in_progress: 4 }),
  edge(58, M58, { session_gflops: 31702, cap_gflops: 2028936, places: 64, in_progress: 32, capacity_free_slots: 32, minEscrowFlop: '60' }),
  edge(91, M91, { session_gflops: 21540, cap_gflops: 215409, places: 10, in_progress: 5 }),
  edge(14, M14, { session_gflops: 22000, cap_gflops: 264000, places: 12, in_progress: 6, withoutSignedOffer: undefined })] };

// The same field since 2026-12-28 20:10 UTC, and four rows of the list five minutes later: half as many places at the small edges, each twice as fast.
const MANY = { otherwise: { ...PLAIN.otherwise, maxTurns: 240 } }; const sells = (maxTurns) => ({ withoutSignedOffer: { otherwise: { ...PLAIN.otherwise, maxTurns } } });
const EVENING = { 29: [M16, 13_208, 132_085, 10, 5], 69: [M91, 17_663, 211_961, 12, 6], 57: [M14, 22_306, 289_986, 13, 7], 58: [M58, 31_702, 2_028_936, 64, 37] };
const evening = (n, free, o = {}) => { const [miner, one, cap, places, running] = EVENING[n]; return edge(n, miner, { session_gflops: one, cap_gflops: cap, places, in_progress: running, capacity_free_slots: free, capacity_fits: free > 0, minEscrowFlop: '6', withoutSignedOffer: MANY, ...o }); };

test('plainTerms: a session without a signed offer costs what the list says for the answers we want (2026-12-24)', async () => {
  const { plainTerms } = await import('../chain/spend-lib.mjs'); const at = { blockSeconds: 1.7 }; const [e16, e58, e91, e14] = LIST.data;
  // Whoever sells 60 answers gives one place, however many are free, and only what that settles is paid for: some 35M G_n in our hour.
  for (const m of [e16, e58, e91]) { const t = plainTerms(m, at); assert.equal(t.session_gflops, m.session_gflops); assert.equal(t.maxDurationBlocks, 3600); assert.ok(t.maxTurns >= 20 && t.maxTurns <= 32, `${t.maxTurns}`); assert.equal(Number(t.minEscrowFlop), Number((6 + 0.02 * t.maxTurns).toFixed(3))); }
  assert.equal(plainTerms({ ...e58, ...sells(40) }, { ...at, seconds: 6720 }).maxTurns, 40, 'no more than the list sells');
  assert.equal(plainTerms(e14, at), null); assert.equal(plainTerms(null), null);
  for (const o of [{ baseFlop: 'x' }, { perAnswerFlop: null }, { maxTurns: 0 }, { maxDurationBlocks: undefined }]) assert.equal(plainTerms({ ...e58, withoutSignedOffer: { otherwise: { ...PLAIN.otherwise, ...o } } }, at), null);
});

test('plainTerms: the gc miners give one place, whatever is bought; so does a row that does not say how many it has (2026-12-29)', async () => {
  const { plainTerms, bestLanes } = await import('../chain/spend-lib.mjs'); const { sessionLoad } = await import('../chain/multi-turn.mjs'); const at = { blockSeconds: 1.85, seconds: 7320 };
  const gc = { ...evening(69, 6), miner: M91, endpoint: 'https://gc-183.g.tensornet.app', places: 8, session_gflops: 33_424, cap_gflops: 267_392, withoutSignedOffer: { otherwise: { baseFlop: '5.8', perAnswerFlop: '0.008', maxTurns: 200, maxDurationBlocks: 7200 } } };
  const t = plainTerms(gc, at); assert.equal(t.session_gflops, 33_424); assert.ok(t.maxTurns > 50 && t.maxTurns < 80, String(t.maxTurns));
  // The window: 45 minutes longer than the session lives, by the chain's pace, and as long as the miner sells it when nobody knows that. The plan is the same.
  const window = (o) => plainTerms(gc, { ...at, ...o }).maxDurationBlocks; assert.deepEqual([window({}), window({ blockSeconds: 2.07 }), window({ blockSeconds: 2.07, seconds: 5400 }), window({ blockSeconds: null }), window({ seconds: undefined })], [5726, 5726, 4629, 7200, 7200]);
  // By the clock of a quick chain (quickBlock) or the pace of now when that is quicker still; never less than 3,600, which cost the same.
  assert.deepEqual([window({ blockSeconds: 3 }), window({ blockSeconds: 1.6 }), window({ blockSeconds: 1.2 }), window({ seconds: 1800 })], [5726, 6263, 7200, 3600]);
  for (const blockSeconds of [1.7, 1.85, 2.07, 2.35]) { const time = { blockSeconds, seconds: 7320 }; const sold = plainTerms(gc, time); assert.equal(sessionLoad(sold, time).gn, sessionLoad({ ...sold, maxDurationBlocks: 7200 }, time).gn); }
  // As many answers as the time and the window hold, which is asked for as long as the miner sells it, up to 7,200 blocks.
  const four = { blockSeconds: 2.07, seconds: 14_820 }; const whole = plainTerms(gc, four); assert.ok(whole.maxTurns > 130 && whole.maxTurns < 140, String(whole.maxTurns)); assert.equal(Number(whole.minEscrowFlop), Number((5.8 + 0.008 * whole.maxTurns).toFixed(3)));
  assert.deepEqual([2400, 3600, 7200, 14_400].map((maxDurationBlocks) => plainTerms({ ...gc, withoutSignedOffer: { otherwise: { ...gc.withoutSignedOffer.otherwise, maxDurationBlocks } } }, four).maxDurationBlocks), [2400, 3600, 7200, 7200]);
  // Four places of a fast edge need every answer it sells, and are never sold more than a session may ask.
  assert.deepEqual([240, 1000].map((maxTurns) => plainTerms(evening(57, 5, { withoutSignedOffer: { otherwise: { ...PLAIN.otherwise, maxTurns, maxDurationBlocks: 7200 } } }), four).maxTurns), [240, 240]);
  assert.equal(plainTerms({ ...evening(69, 6), places: undefined }, at).session_gflops, evening(69, 6).session_gflops);
  assert.ok(plainTerms(evening(69, 6), at).session_gflops > 3 * evening(69, 6).session_gflops); assert.ok(bestLanes);
});

test('plainTerms: places are bought with answers, as many as are free and as the session can read for (list of 2026-12-28 20:15 UTC)', async () => {
  const { plainTerms } = await import('../chain/spend-lib.mjs'); const at = { blockSeconds: 2.1, seconds: 7320 };
  // [answers bought, places planned with]
  const got = (n, free, o = {}) => { const t = plainTerms(evening(n, free, o), at); assert.equal(Number(t.minEscrowFlop), Number((6 + 0.02 * t.maxTurns).toFixed(3))); assert.ok(Number.isInteger(t.session_gflops)); return [t.maxTurns, Math.round(t.session_gflops / evening(n, free, o).session_gflops * 10) / 10]; };
  // 24 answers for each free place, and half a place less than that in the plan; the busiest buyer goes first where more than six are free.
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 10].map((f) => got(29, f)), [[24, 1], [48, 1.5], [72, 2.5], [96, 3.5], [120, 4.5], [144, 5.5], [168, 4], [168, 4]]); for (const none of [undefined, null, 'x', -3, 0]) assert.deepEqual(got(29, none), [24, 1]);
  // Answers are bought for a third of the capacity a second (buyPart): of 99,064 that is what five such places settle; the sixth counts when half of it can be read for.
  assert.deepEqual([5, 6, 7, 10].map((f) => got(29, f, { cap_gflops: 99_064 })), [[120, 4.5], [120, 5], [120, 4], [120, 4]]); assert.deepEqual([100_800, 104_700, 264_170].map((cap_gflops) => got(29, 6, { cap_gflops })), [[120, 5], [144, 5.5], [144, 5.5]]); assert.deepEqual([[69, 6], [57, 6], [57, 5]].map((x) => got(...x)), [[191, 5.5], [240, 5.5], [201, 4.5]]);
  // The one with 64 places wants 60 answers for each. Eight places are the most, however slow they are.
  assert.deepEqual([2, 3, 4, 5, 30].map((f) => got(58, f)), [[120, 1.5], [180, 2.5], [240, 3.5], [240, 4], [240, 4]]); assert.deepEqual(got(29, 9, { places: 20, session_gflops: 6604 }), [192, 4]);
  // Who sells few answers gives one place, and nobody more than its answers buy.
  assert.deepEqual([40, 60, 99, 100, 125, 1000].map((n) => got(29, 6, sells(n))), [[24, 1], [24, 1], [24, 1], [96, 4], [120, 5], [144, 5.5]]);
});

test('settlesEarly: that a miner settles as soon as the work is covered is taken from our own last sessions only (2026-12-28)', async () => {
  const { settlesEarly, plainTerms, bestLanes } = await import('../chain/spend-lib.mjs'); const { sessionLoad } = await import('../chain/multi-turn.mjs');
  const now = Date.parse('2026-12-28T18:00:00Z'); const ago = (h) => new Date(now - h * 3600_000).toISOString(); const early = (j) => settlesEarly(j, now);
  const row = (close = {}, o = {}) => ({ at: ago(2), event: 'settled', operator: 'tensormesh', channelId: '0x1', minerPaid: '8', close: { handed: 1000, covered: 1700, settled: 1730, share: 5, ...close }, ...o }); const good = row();
  assert.deepEqual([[], [good], [good, good], [good, good, good, good, good]].map(early), [false, false, true, true]);
  // One that came late, never, or by force takes it back until four newer ones are good; so does one that ended before anything was handed over.
  const late = row({ settled: 1926 }); const lost = row({ settled: undefined }, { event: 'failed', minerPaid: undefined }); const killed = { at: ago(1), event: 'failed', channelId: '0x2', error: 'direct-session killed after 125 min without a result', close: { share: 5 } }; const forced = row({}, { minerPaid: null });
  const own = { ...killed, error: 'direct-session broke off without a result (exit 1)' }; const before = { ...killed, operator: 'tensormesh', error: 'direct session failed; on-chain recovery failed' };
  for (const bad of [late, lost, killed, forced, own, before]) { assert.equal(early([good, good, good, bad]), false, JSON.stringify(bad)); assert.equal(early([bad, good, good, good]), false); assert.equal(early([bad, good, good, good, good]), true); }
  assert.equal(early([good, row({ settled: 1925 })]), true, 'half of the 450 blocks kept for it'); assert.equal(early([good, row({ settled: 1700 })]), true);
  // What says nothing about it: handed over hardly before the allowance held the work, or settled for less before that; the miner with 64 places; another operator; no channel; a row that does not say what its session kept; two days ago.
  for (const none of [row({ handed: 1461 }), row({ settled: 1690 }), row({ share: 4, settled: 2087 }), row({ settled: 2600 }, { operator: 'other' }), row({}, { operator: undefined }), row({ settled: 2600 }, { operator: undefined }), { ...killed, operator: 'other' }, { ...killed, channelId: null }, { ...killed, close: { share: 4 } }, { ...killed, close: undefined }, row({}, { close: undefined }), row({ covered: undefined }), row({ share: undefined }), row({ share: undefined, settled: 2600 }), row({}, { at: ago(49) }), { ...killed, at: ago(49) }, row({}, { event: 'posted' })]) { assert.equal(early([good, none]), false, JSON.stringify(none)); assert.equal(early([good, none, good, none]), true, JSON.stringify(none)); }
  // What follows from it: 270 blocks more of the same window, and the answers for them, at a miner with few places, while the session can read for them (at a capacity of 99,064 it reads for less than five of these places: then nothing is gained).
  const fast = evening(29, 5); const at = { blockSeconds: 2.0, seconds: 7320 };
  const [usual, more] = [false, true].map((early) => bestLanes({ data: [fast] }, 12_000n, new Set(), { ...at, early, known: new Set([M16]) })[0]); assert.deepEqual([usual, more].map((l) => [l.via, l.load.turns, l.floor, l.load.closeShare, l.load.coverShare]), [['force', 120, 8.4, 5, 5], ['force', 131, 8.62, 5, 8]]);
  const tired = [false, true].map((early) => bestLanes({ data: [{ ...fast, cap_gflops: 99_064 }] }, 12_000n, new Set(), { ...at, early, known: new Set([M16]) })[0].load); assert.deepEqual(tired.map((l) => l.turns), [120, 121]); assert.equal(tired[0].gn, tired[1].gn); assert.ok(tired[0].gn < 0.85 * usual.load.gn, 'planned with a quarter of it (readPart)');
  assert.ok(Math.abs(more.load.gn - usual.load.gn - 270 * 4.5 * 13_208 * 0.99) < 2, `${more.load.gn} ${usual.load.gn}`); assert.ok(more.value > 1.05 * usual.value, `${usual.value} ${more.value}`);
  // The miner with 64 places keeps a quarter as before, and a miner that sells only 125 answers gets no more of them.
  const big = evening(58, 4, { in_progress: 61 }); assert.deepEqual(plainTerms(big, { ...at, early: true }), plainTerms(big, at)); assert.deepEqual(sessionLoad(big, { ...at, early: true }), sessionLoad(big, at));
  assert.equal(plainTerms({ ...fast, ...sells(100) }, { ...at, early: true }).maxTurns, 100);
});

test('answersToBuy: what the balance holds is bought in as many sessions as settle the most (2026-12-28)', async () => {
  const { answersToBuy, plainTerms, bestLanes, sizeSession, growthPolicy } = await import('../chain/spend-lib.mjs'); const { promptGn } = await import('../chain/multi-turn.mjs');
  const upTo = (gn) => (n) => Math.min(gn, n * promptGn(38_500)); const six = { base: 6, each: 0.02, turns: 106, least: 60, settle: upTo(176.7e6) }; const buy = (flop, o = {}, fit = 10) => answersToBuy({ ...six, ...o }, { milli: BigInt(Math.round(flop * 1000)), openMilli: 930n, fit });
  assert.equal(answersToBuy(six), 106, 'no purse, nothing to bound');
  // One session: no more answers than the balance holds, and none at all below 60.
  assert.deepEqual([7.1, 7.2, 7.71, 8.1, 8.12, 12].map((f) => buy(f)), [null, 60, 85, 105, 106, 106]);
  // Two of 60 hold more than one of 106; just under it there is one. Three of 69 hold more than two whole ones, three of 67 less.
  assert.deepEqual([15.4, 15.5, 16.2, 17.28].map((f) => buy(f)), [106, 61, 79, 106]); assert.deepEqual([23.6, 24.1, 24.2, 24.7].map((f) => buy(f)), [106, 106, 69, 77]);
  // Not when the hours hold no second one, and not when fewer answers would settle no more together.
  assert.equal(buy(15.5, {}, 1), 106); assert.equal(buy(15.5, { settle: upTo(60e6), turns: 60 }), 60); assert.equal(buy(15.5, { turns: 40 }), 40);
  // Every balance: what is bought can be paid, also when each open takes a tenth more, and never settles less than before.
  for (let f = 6.5; f < 60; f += 0.037) { const n = buy(f); if (n === null) { assert.ok(f < 7.21); continue; }
    const cost = 6 + 0.02 * n; assert.ok(n >= 60 && n <= 106 && cost <= f + 1e-9, `${f}: ${n}`); const times = Math.floor((f + 1.03) / (cost + 1.03) + 1e-9); const whole = Math.floor((f + 1.03) / 9.15 + 1e-9);
    assert.ok(times * Math.min(176.7e6, n * promptGn(38_500)) >= whole * 176.7e6 - 1, `${f}: ${times} of ${n}`); }
  // On the list: as many answers as the balance holds, and the places they buy; below 20 nothing. Two sessions of three places settle more than one of five.
  const at = { blockSeconds: 2.1, seconds: 7320 }; const terms = (flop) => { const t = plainTerms(evening(29, 6), { ...at, purse: { milli: BigInt(Math.round(flop * 1000)), openMilli: 930n, fit: 10 } }); return t && [t.session_gflops / 13_208, t.maxTurns, t.minEscrowFlop]; };
  assert.deepEqual([6.3, 6.4, 6.95, 6.96, 8.4, 8.88, 15.6, 16, 17, 40].map(terms), [null, [1, 20, '6.400'], [1, 47, '6.940'], [2, 48, '6.960'], [5, 120, '8.400'], [5.5, 144, '8.880'], [5.5, 144, '8.880'], [3, 74, '7.480'], [4, 99, '7.980'], [5.5, 144, '8.880']]);
  const fast = evening(69, 6); assert.deepEqual(plainTerms(fast, at), plainTerms(fast, { ...at, purse: { milli: 108_365n, openMilli: 930n, fit: 10 } }), 'a full grant holds as many as the day');
  // When the refill asks for a larger session, what is sent beyond the price buys answers; a price that is the whole balance, 8.06 FLOP, is no more than it.
  const purse = { milli: 17_000n, openMilli: 930n, fit: 10 }; const grow = (milli) => bestLanes({ data: [fast] }, 12_000n, new Set(), { ...at, forceEscrow: 17_000n, known: new Set([M91]), purse, sizeOf: (min) => (min > milli ? min : milli) })[0];
  assert.deepEqual([0n, 8_400n, 12_000n].map((e) => [grow(e).load.turns, grow(e).floor]), [[99, 7.98], [120, 8.4], [191, 9.82]]); const all = bestLanes({ data: [fast] }, 8_060n, new Set(), { ...at, known: new Set([M91]), purse: { ...purse, milli: 8_060n } })[0]; assert.deepEqual([all?.load.turns, all?.floor], [103, 8.06]);
  // With nine sessions beside ours the questions are planned shorter, and they count the same in a session of 85 answers as in one of 120.
  const slow = (milli, in_progress) => plainTerms(evening(29, 6, { cap_gflops: 99_064, in_progress }), { ...at, purse: { milli, openMilli: 930n, fit: 10 } }).maxTurns; assert.deepEqual([slow(25_200n, 5), slow(25_200n, 9), slow(41_350n, 9)], [120, 85, 120]);
  // 19.6 FLOP of Scout's that day, as the run counts: each session is sent what its answers cost, and the second finds what the first one left.
  const plan = feePlan(100, SPEND_POLICY, { via: 'offer' }); const plain = feePlan(100); const now = Date.parse('2026-12-28T12:00:00Z'); const claimState = { scout: { result: 'funded', lastFundedAt: '2026-12-28T09:13:48Z' } }; let free = 19_600n; const sent = [];
  while (sent.length < 5) {
    const f = free * MILLI; const all = escrowMilli(f, { ...SPEND_POLICY, capMilli: SPEND_POLICY.farMilli }, plan.reserveMilli); const there = escrowMilli(f, { ...SPEND_POLICY, capMilli: SPEND_POLICY.farMilli }, plain.reserveMilli); if (all === null || there === null) break;
    const grown = growthPolicy({ claimState, journal: [], agent: 'scout', free: f, plan, now }); const sizeOf = (minMilli, via) => sizeSession({ escrow: via === 'force' ? there : all, reach: all < 12_000n ? all : 12_000n, minMilli, grown, openMilli: (via === 'force' ? plain : plan).openMilli });
    const [m] = bestLanes({ data: [evening(29, 6)] }, all, new Set(), { ...at, openMilli: plan.openMilli, forceMilli: plain.openMilli, forceEscrow: there, known: new Set([M16]), sizeOf, purse: { milli: free - plain.reserveMilli, openMilli: plain.openMilli, fit: 9 } }); if (!m) break;
    assert.equal(m.via, 'force'); assert.ok(m.load.turns >= 60 && m.load.gn > 100e6, `${m.load.turns} ${m.load.gn}`); const e = sizeOf(BigInt(Math.ceil(m.floor * 1000 - 1e-6)), 'force'); sent.push(e); free -= e + 1_031n;
  }
  assert.equal(sent.length, 2); assert.ok(sent.every((e) => e >= 7_900n && e <= 8_100n), `${sent}`);
});

test('bestLanes: an open without an offer is weighed beside the offers, by what it really costs (2026-12-24)', async () => {
  const { bestLanes, laneByOffer, laneName, plainRefusals, probeEscrow, sizeSession } = await import('../chain/spend-lib.mjs');
  const list = { data: LIST.data.map((m) => (m.miner === M58 ? { ...m, withoutSignedOffer: MANY } : m)) }; const about = { blockSeconds: 1.7, openMilli: 1230n, forceMilli: 930n }; const lanes = bestLanes(list, 12000n, new Set(), about);
  assert.deepEqual(lanes.slice(0, 2).map(laneName), ['edge-58 without an offer', 'edge-16 without an offer']); assert.equal(lanes.length, 6, 'edge-58 sells nothing on an offer for 12 FLOP, edge-14 lists no other way');
  assert.ok(lanes[0].load.gn > 85e6 && lanes[0].value > lanes[1].value, JSON.stringify(lanes[0].load)); assert.ok(lanes[1].value > lanes.find((l) => l.miner === M16 && l.via === 'offer').value);
  // Nobody is asked for an offer, and the session gets exactly the listed price.
  const { best, why } = await laneByOffer(lanes, async () => { throw new Error('asked'); }, about);
  assert.equal(best.via, 'force'); assert.equal(best.minMilli, 10_800n); assert.equal(best.load.turns, 240); assert.equal(why, ''); assert.deepEqual(best.load, lanes[0].load);
  const part = sizeSession({ escrow: 100_000n, reach: 12_000n, minMilli: best.minMilli, grown: { ...SPEND_POLICY, needMilli: 40_000n }, openMilli: 1230n });
  assert.equal(part, 10_800n); assert.equal(probeEscrow([], best.miner, part, { via: 'force', operator: true, minMilli: best.minMilli }), 10_800n);
  // Our own open that nobody acknowledged: that miner's offers stay, its other way is shut for a day; two of them shut it at every such miner.
  const now = Date.parse('2026-12-24T20:00:00Z'); const lost = (miner, at, o = {}) => ({ event: 'failed', miner, via: 'force', operator: 'tensormesh', planGn: 9e7, at, error: 'miner acknowledgement timed out', ...o });
  const one = plainRefusals([lost(M58, '2026-12-24T18:30:00Z')], now); assert.deepEqual([...one.miners], [M58]); assert.equal(one.kinds.size, 0);
  assert.equal(bestLanes(LIST, 12000n, new Set(), { ...about, refused: one })[0].miner, M16);
  const two = [lost(M58, '2026-12-24T17:30:00Z'), lost(M91, '2026-12-24T18:30:00Z')]; assert.deepEqual([...plainRefusals(two, now).kinds], ['several']);
  assert.ok(bestLanes(LIST, 12000n, new Set(), { ...about, refused: plainRefusals(two, now) }).every((l) => l.via === 'offer'));
  assert.equal(plainRefusals([...two, { event: 'settled', minerPaid: '1', miner: M16, via: 'force', operator: 'tensormesh', planGn: 4e7, at: '2026-12-24T19:40:00Z' }], now).kinds.size, 0, 'one that settled since: they do take us');
  assert.equal(plainRefusals(two, now + 6 * 3600_000).kinds.size, 0, 'asked again after some hours');
  assert.deepEqual(plainRefusals([lost('X', '2026-12-24T19:00:00Z', { operator: undefined }), lost(M58, '2026-12-24T19:00:00Z', { planGn: undefined }), lost(M58, '2026-12-24T19:00:00Z', { error: 'turn 0 timed out' })], now), { miners: new Set(), kinds: new Set() }, 'other miners, the 4 FLOP opens of 12-23, other failures');
});

test('plainRefusals: two lost opens at the edges leave the gc miners open, and the other way round (edge-12, 2026-12-29 09:26 UTC)', async () => {
  const { bestLanes, laneName, plainRefusals } = await import('../chain/spend-lib.mjs'); const now = Date.parse('2026-12-29T10:15:00Z');
  const gc = { ...evening(69, 6), miner: M14, name: 'gc-183', endpoint: 'https://gc-183.g.tensornet.app', places: 8, session_gflops: 33_424, cap_gflops: 267_392, withoutSignedOffer: { otherwise: { baseFlop: '5.8', perAnswerFlop: '0.008', maxTurns: 200, maxDurationBlocks: 7200 } } };
  const body = { data: [evening(69, 6), evening(29, 5), gc] }; const lanes = (journal, at = now) => bestLanes(body, 12_000n, new Set(), { blockSeconds: 2.07, seconds: 7320, openMilli: 1230n, forceMilli: 930n, refused: plainRefusals(journal, at) }).filter((l) => l.via === 'force').map(laneName).sort();
  const row = (event, host, at, o = {}) => ({ event, miner: host, endpoint: `https://${host}.${/^gc/.test(host) ? 'g' : 'f'}.tensornet.app`, via: 'force', operator: 'tensormesh', planGn: 9e7, at: `2026-12-29T${at}:00Z`, ...(event === 'settled' ? { minerPaid: '1' } : { error: 'miner acknowledgement timed out (channel 0xafea)' }), ...o });
  const all = ['edge-29 without an offer', 'edge-69 without an offer', 'gc-183 without an offer']; const edges = all.slice(0, 2); assert.deepEqual(lanes([]), all);
  const before = row('settled', 'gc-07', '08:00'); const one = row('failed', 'edge-12', '09:45'); assert.deepEqual(lanes([before, one]), all);
  const two = [before, one, row('failed', 'edge-57', '10:12')]; assert.deepEqual(lanes(two), all.slice(2), 'only the gc miner'); assert.deepEqual(lanes([...two, row('settled', 'gc-02', '10:14')]), all.slice(2), 'a session settled there says nothing about the edges');
  assert.deepEqual(lanes([...two, row('settled', 'edge-01', '10:14')]), all); assert.deepEqual(lanes(two, now + 6 * 3600_000), all, 'asked again after some hours');
  assert.deepEqual(lanes([one, row('failed', 'gc-111', '10:12')]), all, 'one of each kind'); assert.deepEqual(lanes([row('failed', 'gc-34', '09:45'), row('settled', 'edge-01', '10:00'), row('failed', 'gc-111', '10:12')]), edges);
  assert.deepEqual(lanes([...two, row('failed', 'gc-34', '10:12'), row('failed', 'gc-111', '10:13')]), [], 'both: offers only');
});

test('bestLanes: five places of a small edge go before those of edge-58 and before the offers (list of 2026-12-28 20:15 UTC)', async () => {
  const { bestLanes, laneByOffer, laneName, promiseKept } = await import('../chain/spend-lib.mjs'); const body = { data: [evening(58, 3), evening(69, 6), evening(29, 5), evening(57, 1, { withoutSignedOffer: undefined })] };
  const about = { blockSeconds: 2.1, seconds: 7320, openMilli: 1230n, forceMilli: 930n, known: new Set([M58]) }; const of = (o = {}) => bestLanes(body, 12_000n, new Set(), { ...about, ...o });
  const [first, second] = of(); assert.equal(laneName(first), 'edge-69 without an offer'); assert.ok(first.load.gn > 270e6 && first.load.turns === 191 && first.floor === 9.82, JSON.stringify(first.load));
  // Of the 60 sessions edge-58 has at a time too few settle before their window ends, or its places are gone when we come (crowdSettles): 0.4 of its promise counts.
  assert.equal(laneName(second), 'edge-29 without an offer'); const trust = { ...SPEND_POLICY, crowdSettles: 1 }; const at58 = (b, policy) => bestLanes(b, 12_000n, new Set(), about, policy).find((l) => l.miner === M58 && l.via === 'force');
  const near = (x, y) => assert.ok(Math.abs(x / y - 1) < 1e-9, `${x} ${y}`); near(at58(body).value, 0.4 * at58(body, trust).value); assert.ok(at58(body, trust).value > second.value && first.value > 1.15 * at58(body, trust).value);
  const asked = async (policy) => (await laneByOffer([at58(body)], null, about, policy)).best.value; near(await asked(SPEND_POLICY), 0.4 * await asked(trust)); near(await asked(SPEND_POLICY), at58(body).value);
  const calm = { data: [evening(58, 34, { in_progress: 28 })] }; near(at58(calm).value, 0.4 * at58(calm, trust).value); assert.ok(at58(calm).value < first.value, 'also when most of them have left');
  // What nobody has room for now is weighed with the four places that may come free, and then no more sessions are beside ours than leave them.
  const later = (o) => bestLanes({ data: [evening(69, 6, o)] }, 12_000n, new Set(), { ...about, busy: true }).find((l) => l.via === 'force'); assert.equal(later({}).value, first.value); const full = later({ capacity_free_slots: 0, capacity_fits: false, acceptingNow: false }); assert.deepEqual([full.load.turns, full.load.rate], [128, 4 * 17_663]); assert.equal(later({ capacity_free_slots: 2, in_progress: 11 }).load.gn, full.load.gn);
  // Sessions planned with two places that got four (2026-12-28, edge-36) do not make a miner worth twice its plan, and those that
  // got two of three do not count against it; a third of what was planned does.
  const now = Date.parse('2026-12-28T12:00:00Z'); const after = (gn) => { const kept = promiseKept([{ event: 'settled', minerPaid: '1', miner: M91, via: 'force', at: '2026-12-28T10:00:00Z', aggregateGn: String(gn), planGn: 34.7e6 }], now); return of({ kept }).find((l) => l.miner === M91 && l.via === 'force').value * SPEND_POLICY.unknownShare / first.value; };
  assert.deepEqual([70e6, 34.7e6, 22e6, 17.35e6, 1e6].map((gn) => Math.round(after(gn) * 100) / 100), [1, 1, 1, 0.5, 0.1]);
});

test('bestLanes, laneByOffer: of lanes as good as the best the one whose work is done first (long sessions, 2026-12-29)', async () => {
  const { bestLanes, laneByOffer, laneName } = await import('../chain/spend-lib.mjs'); const about = { blockSeconds: 2.07, seconds: 14_820, openMilli: 1230n, forceMilli: 930n, known: new Set([M91, M16, M14, M58]) };
  const sold = (baseFlop = '6') => ({ withoutSignedOffer: { otherwise: { ...MANY.otherwise, baseFlop, maxDurationBlocks: 7200 } } }); const names = (body, policy) => bestLanes(body, 12_000n, new Set(), about, policy).filter((l) => l.via === 'force').map((l) => laneName(l).split(' ')[0]);
  // 240 answers are all both can settle, whoever stands first on the list; edge-29 cannot settle them all with the places a visit is given.
  const list = (o) => ({ data: [evening(69, 6, sold(o)), evening(29, 3, sold()), evening(57, 6, sold())] }); const [x, y] = bestLanes(list(), 12_000n, new Set(), about); assert.equal(x.value, y.value); assert.equal(x.load.turns, 240); assert.equal(x.row.visit_gflops, 5.5 * 22_306); assert.ok(x.row.session_gflops < x.row.visit_gflops, 'planned with fewer');
  assert.deepEqual(names(list()), ['edge-57', 'edge-69', 'edge-29']); assert.deepEqual(names(list(), { ...SPEND_POLICY, laneTie: 9 }), ['edge-69', 'edge-57', 'edge-29'], 'the order of the list');
  // A little cheaper is as good, two in a hundred are better. Whoever is asked first is taken.
  const taken = async (o) => laneName((await laneByOffer(bestLanes(list(o), 12_000n, new Set(), about), null, about)).best).split(' ')[0]; assert.deepEqual([names(list('5.97'))[0], await taken('5.97'), names(list('5.7'))[0], await taken('5.7')], ['edge-57', 'edge-57', 'edge-69', 'edge-69']);
  assert.deepEqual(bestLanes({ data: [] }, 12_000n, new Set(), about), []);
});

test('bestLanes, lanePatience: a fast edge without places now is waited for, a middling lane is left (list of 2026-12-28 20:21 UTC)', async () => {
  const { bestLanes, lanePatience, recentLane, laneName } = await import('../chain/spend-lib.mjs'); const min = 60_000; const now = Date.parse('2026-12-28T20:21:00Z');
  const list = (free = 0, beside = 11) => ({ data: [evening(29, 4), evening(69, 0), evening(57, free, { in_progress: beside, acceptingNow: free > 0 }), evening(58, 5)] });
  const about = { blockSeconds: 2.1, seconds: 7320, openMilli: 1170n, forceMilli: 790n, known: new Set([M91, M16, M14, M58]) }; const open = (...o) => bestLanes(list(...o), 12_000n, new Set(), about)[0]; const every = bestLanes(list(), 12_000n, new Set(), { ...about, busy: true });
  assert.equal(laneName(open()), 'edge-29 without an offer'); assert.equal(laneName(every[0]), 'edge-57 without an offer'); assert.ok(every[0].value > 1.5 * open().value, `${every[0].value} ${open().value}`);
  // The best of the hours that were looked at that day, and two full grants for it.
  const hours = { '2026-12-28T12': 11.2e6, '2026-12-28T14': 13.8e6, '2026-12-28T15': 12.9e6, '2026-12-28T17': 14.4e6, '2026-12-28T20': 13.1e6 }; assert.equal(recentLane(hours, now), 13.1e6);
  const goal = (waited) => lanePatience({ claimState: { scribe: { lastFundedAt: '2026-12-28T04:57:35Z' } }, agent: 'scribe', free: { scribe: 80_600n * MILLI }, plan: feePlan(100, SPEND_POLICY, { via: 'offer' }), best: every[0].value, lately: recentLane(hours, now), since: waited ? now - waited * min : null, now }, { ...SPEND_POLICY, sessionLaneMs: 125 * min }).goal;
  assert.ok(goal(0) > open().value && goal(15) > open().value, 'left for a quarter of an hour'); assert.equal(laneName(open(5, 8)), 'edge-57 without an offer'); assert.ok(open(5, 8).value >= goal(0), 'five places at the fast one');
  assert.ok(goal(20) < open().value, 'better than a longer wait'); assert.equal(goal(60), 0);
});

test('plainRefusals: one lost open does not shut out for a day a miner that keeps paying out that way (edge-58, 2026-12-27 08:22 UTC)', async () => {
  const { plainRefusals } = await import('../chain/spend-lib.mjs'); const H = 3600_000; const t = Date.parse('2026-12-27T08:22:12Z');
  const row = (event, ms, o = {}) => ({ event, miner: M58, via: 'force', operator: 'tensormesh', planGn: 5e7, at: new Date(ms).toISOString(), ...(event === 'settled' ? { minerPaid: '5780000000000000000' } : { error: 'miner acknowledgement timed out (channel 0x8cd7)' }), ...o });
  const paid = (n, from = t - 20 * H) => Array.from({ length: n }, (_, i) => row('settled', from - i * H)); const shut = (j, ms) => plainRefusals(j, ms).miners.has(M58);
  const j = [...paid(12), row('failed', t)];
  assert.equal(shut(j, t + 5.9 * H), true, 'it rests first'); assert.equal(shut(j, t + 6 * H), false, 'then it is asked again');
  assert.equal(shut([...paid(3), row('failed', t)], t + 6 * H), true, 'three paid ones are too few'); assert.equal(shut([...paid(4), row('failed', t)], t + 6 * H), false);
  assert.equal(shut([...paid(4), row('failed', t - H), row('failed', t)], t + 6 * H), true, 'two lost ones need eight'); assert.equal(shut([...paid(12, t - 72 * H), row('failed', t)], t + 6 * H), true, 'paid too long ago');
  assert.equal(shut([...paid(12).map((e) => ({ ...e, via: 'offer' })), row('failed', t)], t + 6 * H), true, 'sessions on an offer prove nothing here');
  assert.equal(shut([...paid(12).map((e) => ({ ...e, miner: M16 })), row('failed', t)], t + 6 * H), true, 'nor do those of another miner');
});

test('bestLanes: a lane costs what is sent, not the minimum it asks for (Scout, 2026-12-25 01:01 UTC)', async () => {
  const { bestLanes, laneByOffer, lanePatience, sizeSession, growthPolicy } = await import('../chain/spend-lib.mjs');
  const body = { data: [...LIST.data.map((m) => (m.miner === M58 ? { ...m, withoutSignedOffer: MANY, capacity_free_slots: 0 } : m)), edge(77, 'M77', { session_gflops: 31702, places: 12, minEscrowFlop: '4', withoutSignedOffer: undefined })] };
  body.data[4].miner = '5FYm874T5A52pLB6kU33yEgr9UyFoyFrq7jbGz3UD5Pchifp'; const M77 = body.data[4].miner;
  const now = Date.parse('2026-12-25T01:01:20Z'); const free = 19_692_224_000_000_000_000n; const plan = feePlan(100, SPEND_POLICY, { via: 'offer' });
  const claimState = { scout: { result: 'funded', lastFundedAt: '2026-12-25T01:01:04Z' } }; const grown = growthPolicy({ claimState, journal: [], agent: 'scout', free, plan, now });
  const sizeOf = (minMilli) => sizeSession({ escrow: escrowMilli(free, { ...SPEND_POLICY, capMilli: SPEND_POLICY.farMilli }, plan.reserveMilli), reach: 12_000n, minMilli, grown, openMilli: plan.openMilli });
  assert.equal(sizeOf(4000n), 4920n, '7787 on that day, four open fees since 12-26');
  const about = { blockSeconds: 1.7, openMilli: 1230n, forceMilli: 930n, known: new Set([M58]) }; const of = (l) => l.find((x) => x.miner === M77 && x.via === 'offer');
  const cheap = of(bestLanes(body, 16_800n, new Set(), about)); const real = of(bestLanes(body, 16_800n, new Set(), { ...about, sizeOf }));
  assert.ok(Math.abs(cheap.value * (4 + 2.706) - real.value * (4.92 + 2.706)) < 1, 'the same G_n over what really goes out');
  // A minimum above what we plan is paid as it is.
  const at = (o) => bestLanes(LIST, 30_000n, new Set(), { ...about, ...o }).find((x) => x.miner === M58 && x.via === 'force').value;
  assert.equal(at({ sizeOf: () => 2000n }), at({}));
  // The offer's own minimum is weighed the same way.
  const signed = await laneByOffer([real], async () => ({ ok: true, minMilli: 4000n, maxTurns: 20, maxDurationBlocks: 3600 }), { ...about, sizeOf }); assert.ok(Math.abs(signed.best.value - real.value) < 1);
  // edge-58 has no place now: worth waiting for from the first hour.
  const [top] = bestLanes(body, 16_800n, new Set(), { ...about, sizeOf, busy: true }); assert.equal(top.miner, M58); assert.equal(top.via, 'force');
  const goal = (since, at = now) => lanePatience({ claimState, agent: 'scout', free: { scout: free }, plan, best: top.value, since, now: at }).goal;
  assert.ok(real.value < goal(null) && top.value > goal(null)); assert.ok(goal(now, now + 3 * 3600_000) < 1, 'and not for ever');
});

test('cutOffRow: a session cut off with its run comes back by its own log (2026-12-26)', async () => {
  const { cutOffRow, notTheMiner, refundCandidates } = await import('../chain/spend-lib.mjs'); const now = Date.parse('2026-12-27T06:00:00Z'); const id = `0x${'c3'.repeat(32)}`; const olderMs = 90 * 60_000;
  const start = { at: '2026-12-27T04:00:00Z', agent: 'scribe', event: 'start', miner: 'M', maxFlop: '6780000000000000000', freeBefore: '9' }; const said = `2026-12-27T04:00:00Z scribe at https://x\n04:01:10 channel ${id} is on the chain\n04:03:00 turn 0\n`;
  const row = cutOffRow([start], 'scribe', { olderMs, said }, now); assert.equal(row.event, 'failed'); assert.equal(row.channelId, id); assert.equal(row.miner, 'M'); assert.equal(row.maxFlop, start.maxFlop); assert.ok(notTheMiner(row)); assert.deepEqual(refundCandidates([start, row], 'scribe', {}), [id]);
  assert.equal(cutOffRow([start], 'scribe', { olderMs, said: '' }, now).channelId, null);
  assert.equal(cutOffRow([start], 'scribe', { olderMs, said }, Date.parse('2026-12-27T05:20:00Z')), null, 'it may still run'); assert.equal(cutOffRow([start, row], 'scribe', { olderMs, said }, now), null); assert.equal(cutOffRow([start], 'scout', { olderMs, said }, now), null); assert.equal(cutOffRow([], 'scout', { olderMs, said }, now), null);
});

test('runMinutes, runTimes: a session is as long as the Windows task and the miner allow (2026-12-26)', async () => {
  const { runMinutes, runTimes, plainTerms, bestLanes, growthPolicy } = await import('../chain/spend-lib.mjs'); const { sessionLoad, promptGn } = await import('../chain/multi-turn.mjs');
  const xml = (limit) => `<?xml version="1.0" encoding="UTF-16"?>\r\n<Task>\r\n  <Settings>\r\n    <ExecutionTimeLimit>${limit}</ExecutionTimeLimit>\r\n    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\r\n  </Settings>\r\n</Task>`;
  assert.deepEqual(['PT1H20M', 'PT80M', 'PT2H15M', 'PT2H45M', 'PT4H35M', 'PT5H', 'PT72H', 'P3D', 'PT0S', 'PT45M', 'PT4800S'].map((l) => runMinutes(xml(l))), [78, 78, 133, 163, 273, 298, 298, 298, 298, 43, 78]);
  assert.equal(runMinutes([...xml('PT2H15M')].join('\0')), 133, 'as UTF-16 looks when it is read as bytes'); for (const none of [null, undefined, '', 'ERROR: The system cannot find the file specified.']) assert.equal(runMinutes(none), 78);
  // What the task allowed on that day, and what the miners' whole window needs.
  const min = 60_000; assert.deepEqual(runTimes(78), { runMs: 78 * min, killMs: 75 * min, startMs: 10 * min, lockMs: 90 * min }); assert.deepEqual(runTimes(133), { runMs: 133 * min, killMs: 125 * min, startMs: 10 * min, lockMs: 140 * min }); assert.deepEqual(runTimes(163), { runMs: 163 * min, killMs: 140 * min, startMs: 10 * min, lockMs: 155 * min });
  assert.deepEqual([118, 130, 148, 150, 170, 273, 298].map((m) => runTimes(m).killMs / min), [115, 125, 125, 127, 147, 250, 250], 'a longer session never takes the time in which a good place may come free');
  for (const m of [43, 78, 100, 133, 163, 298]) { const t = runTimes(m); assert.ok(t.killMs <= t.runMs - 3 * min && t.killMs - t.startMs > 0); }
  // Six places of a fast edge: 140 minutes hold the whole window also when a block takes 2.35 s, 125 only up to 2.1; the answers paid for suffice.
  const fast = evening(69, 6);
  const six = (kill, blockSeconds) => sessionLoad(plainTerms(fast, { blockSeconds, seconds: kill * 60 - 180 }), { blockSeconds, seconds: kill * 60 - 180 }); const whole = six(400, 2.2);
  assert.ok(whole.gn > 274e6 && whole.gn < 275e6 && whole.turns === 191 && promptGn(38_500) * 190 > whole.gn, JSON.stringify(whole)); assert.deepEqual([six(125, 2.1).gn, six(140, 2.35).gn], [whole.gn, whole.gn]); assert.ok(six(125, 2.2).gn < whole.gn && six(125, 2.35).gn < 0.91 * whole.gn);
  // Four places of a small edge that sells 7,200 blocks: twice as much for 30% more FLOP, and 250 minutes hold all of the window's work.
  const small = evening(29, 4, { withoutSignedOffer: { otherwise: { ...MANY.otherwise, maxDurationBlocks: 7200 } } }); const long = (kill, o = {}) => { const at = { blockSeconds: 2.07, seconds: kill * 60 - 180, early: true, ...o }; const m = plainTerms(small, at); return { gn: sessionLoad(m, at).gn, flop: Number(m.minEscrowFlop) }; };
  assert.ok(long(250).gn > 2 * long(125).gn && long(250).flop < 1.3 * long(125).flop, JSON.stringify([long(125), long(250)])); assert.equal(long(250).gn, long(400).gn); assert.equal(long(250, { early: false }).gn, long(400, { early: false }).gn);
  // edge-58 at its listed price: more answers for the same open fee.
  const row = LIST.data.find((m) => m.miner === M58); const crowded = { ...row, capacity_free_slots: 3, in_progress: 61 }; const at = (kill) => ({ blockSeconds: 1.757, seconds: kill * 60 - 180 });
  assert.deepEqual([65, 75, 125].map((k) => plainTerms(crowded, at(k)).minEscrowFlop), ['6.580', '6.700', '7.080']);
  const value = (kill) => bestLanes({ data: [crowded] }, 12_000n, new Set(), { ...at(kill), openMilli: 1230n, forceMilli: 930n, known: new Set([M58]) }).find((l) => l.via === 'force').value; assert.ok(value(115) > 1.6 * value(65), `${value(65)} ${value(115)}`); assert.ok(value(75) > 1.1 * value(65));
  // Fewer of them fit into the hours left, so what still has to settle for a full refill is shared among fewer.
  const now = Date.parse('2026-12-26T14:12:00Z'); const plan = feePlan(100, SPEND_POLICY, { via: 'offer' }); const claimState = { scribe: { result: 'funded', lastFundedAt: '2026-12-26T14:11:26Z' } };
  const size = (lane) => growthPolicy({ claimState, journal: [], agent: 'scribe', free: 101_644n * MILLI, plan, now }, { ...SPEND_POLICY, sessionLaneMs: lane * min }).sessionMilli; assert.equal(size(65), 50_000n / 22n); assert.equal(size(115), 50_000n / 12n);
});

test('grantSoon: the last FLOP before the next grant is used, the fee of a refund waits for that grant (2026-12-24)', async () => {
  const { grantSoon, bestLanes, sizeSession } = await import('../chain/spend-lib.mjs'); const now = Date.parse('2026-12-24T14:50:00Z');
  const claims = { scribe: { result: 'funded', at: '2026-12-23T19:00:20Z' }, scout: { result: 'refused', at: '2026-12-24T12:00:00Z', lastFundedAt: '2026-12-23T18:00:20Z' } };
  const paid = (agent, at) => ({ agent, event: 'settled', minerPaid: '8500000000000000000', at }); const j = [paid('scribe', '2026-12-23T20:30:00Z'), paid('scout', '2026-12-23T17:00:00Z')];
  assert.equal(grantSoon(claims, j, 'scribe', now), true); assert.equal(grantSoon(claims, j, 'scout', now), false, 'no paid settle since its grant: the next one is refused');
  assert.equal(grantSoon(claims, j, 'scribe', now - 2 * 3600_000), false, 'over six hours away'); assert.equal(grantSoon(claims, j, 'scribe', now + 5 * 3600_000), false, 'should have come and did not'); assert.equal(grantSoon({}, j, 'scribe', now), false);
  // Scribe had 8.437 FLOP free at 14:00 UTC, five hours before its grant: with the refund fee held back no session of 7.2 fitted.
  const free = 8_436_561_000_000_000_000n; const far = { ...SPEND_POLICY, capMilli: SPEND_POLICY.farMilli };
  const held = feePlan(100); assert.ok(escrowMilli(free, far, held.reserveMilli) < 7200n);
  const [plain, offer] = ['force', 'offer'].map((via) => feePlan(100, SPEND_POLICY, { via, refundLater: true })); assert.equal(plain.reserveMilli, 120n + 60n + 909n); assert.equal(offer.reserveMilli, 120n + 60n + 1212n); assert.match(plain.why, /next grant soon: open fee reserved, refund not/);
  const [mine, theirs] = [plain, offer].map((p) => escrowMilli(free, far, p.reserveMilli)); assert.ok(mine >= 7200n && theirs < 7200n);
  const about = { blockSeconds: 2.1, seconds: 7320, openMilli: offer.openMilli, forceMilli: plain.openMilli, purse: { milli: mine, openMilli: plain.openMilli, fit: 1 } }; const last = { data: [evening(69, 6)] }; const lane = bestLanes(last, theirs, new Set(), { ...about, forceEscrow: mine })[0];
  assert.equal(lane.via, 'force'); assert.equal(lane.floor, 7.34); assert.ok(bestLanes(last, theirs, new Set(), about).every((l) => l.via === 'offer'));
  const sent = sizeSession({ escrow: theirs, reach: theirs, minMilli: 7200n, grown: { ...SPEND_POLICY }, openMilli: offer.openMilli }); assert.equal(sent, 7200n); assert.ok(BigInt(free) / MILLI - sent - 791n > 300n, 'what the open cost on 12-23');
});

test('promiseKept: a miner counts for what it gave of what we planned with (edge-45, 2026-12-23)', async () => {
  const { promiseKept, bestLanes } = await import('../chain/spend-lib.mjs'); const now = Date.parse('2026-12-24T20:00:00Z');
  const row = (miner, got, plan, o = {}) => ({ event: 'settled', minerPaid: '1', miner, via: 'offer', at: '2026-12-24T10:00:00Z', aggregateGn: String(got * 1e6), planGn: plan * 1e6, ...o });
  const kept = promiseKept([row('A', 7.85, 29.6), row('A', 0.6, 29.6), row('B', 104, 36, { via: 'force' }), row('B', 29, 29), row('C', 5, 30, { turnsEnded: 'nothing unread is left' }),
    row('D', 20, 40, { at: '2026-12-20T10:00:00Z' }), row('E', 30, undefined), { ...row('F', 9, 30), event: 'failed' }, row('G', 1, 90), row('H', 5, 30), row('H', 30, 30), row('H', 30, 30), row('H', 30, 30)], now);
  assert.ok(Math.abs(kept.get('A offer') - 8.45 / 59.2) < 1e-9); assert.equal(kept.get('B force'), 1, 'three places where one was planned: luck, no promise'); assert.equal(kept.get('B offer'), 1); assert.equal(kept.get('G offer'), 0.1); assert.equal(kept.get('H offer'), 1, 'the last three');
  assert.deepEqual([...kept.keys()].sort(), ['A offer', 'B force', 'B offer', 'G offer', 'H offer']);
  // Two of six places were free when it landed: chance the first time. A miner that reads slowly is one from the first time on, and so is one that gave a third of the places twice.
  const one = (...rows) => Math.round(promiseKept(rows.map(([got, rate, o]) => row('Z', got, 150, { rate, planRate: 60_000, ...o })), now).get('Z offer') * 100) / 100;
  assert.deepEqual([one([50, 20_000]), one([20, 60_000]), one([20, 20_000]), one([50, 20_000], [50, 20_000]), one([50, 20_000], [50, 20_000], [150, 60_000]), one([50, 20_000], [150, 60_000], [50, 20_000], [150, 60_000])], [1, 0.13, 0.4, 0.33, 0.56, 1]);
  assert.equal(one([50, 20_000, { planRate: undefined }]), 0.33, 'an old row: the places planned are unknown');
  // Two that brought four fifths may be chance, three are what the miner brings.
  assert.deepEqual([one([120, 60_000], [120, 60_000]), one([120, 60_000], [120, 60_000], [120, 60_000]), one([170, 60_000], [160, 60_000], [150, 60_000])], [1, 0.8, 1]);
  const about = { blockSeconds: 1.7, openMilli: 1230n, forceMilli: 930n, known: new Set([M58]) };
  const poor = bestLanes(LIST, 12000n, new Set(), { ...about, kept: new Map([[`${M58} force`, 0.2]]) }); assert.notEqual(poor[0].miner, M58);
  const rich = bestLanes(LIST, 12000n, new Set(), { ...about, kept: new Map([[`${M91} force`, 2.9]]) }); assert.equal(rich[0].miner, M91, 'three places where one was planned');
});

test('severalKept: what the edges gave of what was planned with weighs the next choice (2026-12-30)', async () => {
  const { severalKept, bestLanes, plainRefusals } = await import('../chain/spend-lib.mjs'); const now = Date.parse('2026-12-30T10:00:00Z'); let n = 0;
  const visit = (at, plan, got, o = {}) => ({ at: `2026-12-${at}:00Z`, event: got === null ? 'failed' : 'settled', minerPaid: '1', aggregateGn: String((got ?? 0) * 1e6), planGn: plan * 1e6, via: 'force', operator: 'tensormesh', miner: `m${++n}`, endpoint: 'https://edge-69.f.tensornet.app', channelId: `0x${n}`, ...o });
  const day = [visit('29T13:28', 189, 43.7), visit('29T15:26', 206, 104.8), visit('30T08:26', 265, null), visit('30T09:06', 272, null)];
  assert.ok(Math.abs(severalKept(day, now) - 148.5 / 932) < 1e-6); assert.equal(severalKept(day.slice(0, 2), now), 1, 'two say nothing');
  assert.ok(severalKept(day, now + 86_400_000) < 0.2, 'a day later nothing is forgotten (2026-12-31)'); assert.equal(severalKept(day, now + 3 * 86_400_000), 1, 'three days later they are tried again');
  const two = now + 2.3 * 86_400_000; assert.equal(severalKept(day, two), 1, 'two remembered say nothing');
  assert.ok(severalKept([...day, visit('31T22:00', 300, 30)], two) < 0.2, 'one more bad visit is enough then');
  const others = [visit('30T09:10', 100, null, { endpoint: 'https://gc-49.tensornet.app' }), visit('30T09:10', 100, null, { via: 'offer' }), visit('30T09:10', 100, null, { channelId: null }), visit('30T09:10', 100, 1, { turnsEnded: 'nothing unread is left' }), visit('30T09:10', 100, 1, { minerPaid: null })];
  assert.equal(severalKept([...day, ...others], now), severalKept(day, now), 'a gc miner, an offer, an open nobody took, our own lack of texts, a forced settle');
  assert.ok(severalKept([...day, { ...day[3], event: 'settled', aggregateGn: '272000000' }], now) > 0.4, 'a channel found settled later counts as the settle alone');
  assert.equal(severalKept([1, 2, 3].map(() => visit('30T09:00', 100, 300)), now), 1); assert.equal(severalKept([1, 2, 3].map(() => visit('30T09:00', 100, null)), now), 0.1);
  assert.equal(severalKept([...day, ...[1, 2, 3, 4, 5, 6].map(() => visit('30T09:30', 200, 200))], now), 1, 'the last six');
  // As the program writes them: a killed session names no route and no plan, a settle found later no plan, and a refused open leaves the balance as it was.
  const start = (at, plan, o = {}) => ({ ...visit(at, plan, null, o), event: 'start', agent: 'scout', channelId: undefined, minerPaid: undefined, aggregateGn: undefined });
  const killed = (at, id) => ({ at: `2026-12-${at}:00Z`, agent: 'scout', event: 'failed', miner: 'k', maxFlop: '1', error: 'direct-session killed after 125 min without a result', channelId: id, freeAfter: null });
  const three = [start('30T01:00', 200), killed('30T03:00', '0xa'), start('30T03:10', 200), killed('30T05:00', '0xb'), start('30T05:10', 200), killed('30T07:00', '0xc')];
  assert.equal(severalKept(three, now), 0.1, 'three killed ones');
  const found = { at: '2026-12-30T08:00:00Z', failedAt: '2026-12-30T07:00:00Z', agent: 'scout', event: 'settled', miner: 'k', minerPaid: '1', aggregateGn: '150000000', channelId: '0xC' };
  assert.equal(severalKept([...three, found], now), 0.25, 'one of them had settled');
  const free = [1, 2, 3].flatMap((i) => [start('30T09:00', 200, { freeBefore: '7' }), visit('30T09:01', 200, null, { agent: 'scout', freeAfter: '7', channelId: `0xf${i}` })]);
  assert.equal(severalKept(free, now), 1, 'opens that cost nothing'); assert.equal(severalKept(free.map((e) => (e.freeAfter ? { ...e, freeAfter: '5' } : e)), now), 0.1);
  // Weighed so, the edges stand behind; offers and gc miners keep their worth.
  const about = { blockSeconds: 2.1, seconds: 7320, openMilli: 1230n, forceMilli: 930n, known: new Set() }; const lanes = (several) => new Map(bestLanes(LIST, 12_000n, new Set(), { ...about, several }).map((l) => [`${l.endpoint} ${l.via}`, l.value]));
  const [all, less] = [lanes(1), lanes(0.16)]; assert.ok([...all.keys()].some((k) => /edge.*force/.test(k))); let lower = 0;
  for (const [k, v] of all) if (/edge.*force/.test(k)) { assert.ok(less.get(k) < v); lower++; } else assert.equal(less.get(k), v);
  assert.ok(lower > 0);
  // The library's own words may hide the reason: it stands among the causes.
  const hidden = visit('30T09:06', 272, null, { miner: 'x', error: 'direct session failed; on-chain recovery failed', causes: ['miner acknowledgement timed out | Transaction outcome unconfirmed'] });
  const told = visit('30T08:26', 265, null, { miner: 'y', error: 'miner acknowledgement timed out' });
  assert.deepEqual([...plainRefusals([told, hidden], now).kinds], ['several']);
});

test('feePlan via offer: an open on a signed offer costs a third more than a force open (12-20..22: 1.160-1.167 beside the escrow at 100x)', () => {
  const force = feePlan(100); const offer = feePlan(100, SPEND_POLICY, { via: 'offer' });
  assert.equal(force.openMilli, 930n); assert.equal(offer.openMilli, 1230n);
  assert.ok(Number(offer.openMilli) >= 1167 * 1.03, 'what the dearest one cost, and some room');
  assert.equal(offer.reserveMilli, 120n + 60n + 101n * 28n);
  assert.equal(offer.planMult, force.planMult);
  // Scribe, 2026-12-23 06:43 UTC: 13.156 free still pays a 10 FLOP session on an offer.
  assert.equal(escrowMilli(13_156n * MILLI, SPEND_POLICY, offer.reserveMilli), 10_148n);
  assert.equal(feePlan(100, SPEND_POLICY, { overdue: true, via: 'offer' }).reserveMilli, 120n + 30n + 1212n);
  // With the tip of 0.15 (2026-12-31): whatever is kept back holds the open at the highest multiplier it may be signed at,
  // 0.851 FLOP at 100x (force) or 1.167 (offer) and the tip, also when the fees fall.
  for (const m of [5, 20, 40, 60, 80, 100]) for (const [via, at100] of [['force', 851], ['offer', 1167]]) for (const how of [{ overdue: true }, { refundLater: true }, {}]) {
    const p = feePlan(m, SPEND_POLICY, { via, ...how }); const cost = 150 + at100 * p.planMult / 100 + (how.overdue || how.refundLater ? 0 : (m >= 60 ? 150 : 0) + 1452 * p.planMult / 100); // the tip of a refund from 60x on
    assert.ok(Number(p.reserveMilli) >= cost, `${via} at ${m}x ${JSON.stringify(how)}: ${p.reserveMilli} < ${cost}`);
  }
});

test('laneByOffer: the offer decides, one miner is asked at a time, and no more than needed (2026-12-23)', async () => {
  const { laneByOffer, laneName, bestLanes, sizeSession, sessionEscrow } = await import('../chain/spend-lib.mjs');
  const row = (n, miner, o) => ({ name: `edge-${n}`, miner, endpoint: `https://edge-${n}.f.tensormesh.app`, model: 'qwen/qwen3-14b', ready: true, acceptingNow: true, capacity_fits: true, capacity_free_slots: 9, maxDurationBlocks: 2400, minEscrowFlop: '10', maxTurns: 20, cap_gflops: 484442, in_progress: 14, ...o });
  const E58 = '5HVb9WH9CKQZkQs7Ue3jeUCv79y2sfDAj3sR7eFvYhJ6ATSX'; const E16 = '5DMQF6PjNxdN5aqAteoku7Br23cVuCkr1QPBraHQTMN2BYtR'; const E14 = '5DG8WsMWN2Hgd631rzM2T8PVqVWe64GdU3QR1H8MfeGE4354';
  const body = { data: [row(16, E16, { session_gflops: 15138 }), row(58, E58, { session_gflops: 31702, cap_gflops: 2028936 }), row(14, E14, { session_gflops: 14000 })] };
  const about = { blockSeconds: 1.72, openMilli: 1230n }; const lanes = bestLanes(body, 12000n, new Set(), about);
  // 2026-12-23: 104 of 137 miners ask 10 FLOP, six 25. When all ask more than our ceiling the best of
  // them is still found, and gets its minimum; otherwise the size is what it was.
  const dear = { data: body.data.map((m) => ({ ...m, minEscrowFlop: '25' })) };
  assert.equal(bestLanes(dear, 12000n, new Set(), about).length, 0); assert.ok(bestLanes(dear, SPEND_POLICY.farMilli, new Set(), about).length > 0);
  const grown = { ...SPEND_POLICY, needMilli: 40_000n }; const size = (o) => sizeSession({ escrow: 12_000n, reach: 12_000n, grown, openMilli: 1230n, ...o });
  assert.equal(size({ minMilli: 25_000n }), 25_000n); assert.equal(size({ minMilli: 10_000n }), sessionEscrow(12_000n, 10_000n, grown, 1230n)); assert.equal(size({ escrow: 100_000n, minMilli: 10_000n }), 10_000n);
  assert.deepEqual(lanes.map(laneName), ['edge-58', 'edge-16', 'edge-14']);
  const asked = []; const terms = { [E16]: { ok: true, minMilli: 10000n, maxTurns: 20, maxDurationBlocks: 2400 }, [E14]: { ok: true, minMilli: 10000n, maxTurns: 20, maxDurationBlocks: 2400 }, [E58]: { ok: false, why: 'no signed offer' } };
  const offer = async (m) => { asked.push(laneName(m)); return terms[m.miner]; };
  // The first lists 51 free places and signs nothing; the second signs what it lists, so the third is not asked.
  const a = await laneByOffer(lanes, offer, about);
  assert.equal(laneName(a.best), 'edge-16'); assert.deepEqual(asked, ['edge-58', 'edge-16']); assert.match(a.why, /edge-58: no signed offer/);
  assert.equal(a.best.minMilli, 10000n); assert.deepEqual(a.best.load, lanes[1].load);
  // The second signs eight turns for 8 FLOP where it lists twenty for 10: the third is better.
  terms[E16] = { ok: true, minMilli: 8000n, maxTurns: 4, maxDurationBlocks: 2400 }; asked.length = 0;
  const b = await laneByOffer(lanes, offer, about);
  assert.equal(laneName(b.best), 'edge-14'); assert.equal(asked.length, 3);
  // Nobody better: the poor offer itself, at its own size.
  terms[E14] = { ok: false, why: 'no signed offer' };
  const c = await laneByOffer(lanes, offer, about);
  assert.equal(laneName(c.best), 'edge-16'); assert.equal(c.best.floor, 8); assert.equal(c.best.load.turns, 4); assert.ok(c.best.load.gn < lanes[1].load.gn / 2);
  // An offer with a short window carries less; one that does not say keeps the list's figures.
  terms[E58] = { ok: true, minMilli: 10000n, maxTurns: null, maxDurationBlocks: 1200 };
  const d = await laneByOffer(lanes.slice(0, 1), offer, about); assert.equal(d.best.load.window, 1200); assert.equal(d.best.load.turns, 20);
  asked.length = 0; terms[E58] = terms[E16] = { ok: false, why: 'x' };
  assert.equal((await laneByOffer(lanes, offer, { ...about, most: 2 })).best, null); assert.equal(asked.length, 2);
  assert.deepEqual(await laneByOffer([], offer, about), { best: null, why: '' });
});

test('a failure of our own keeps no miner out: a lost open, a dropped socket, a force open nobody acknowledged (2026-12-21..23)', async () => {
  const { notTheMiner } = await import('../chain/spend-lib.mjs');
  const now = Date.parse('2026-12-23T07:00:00Z');
  const fail = (miner, error, causes = []) => ({ at: '2026-12-22T12:00:00Z', agent: 'scribe', event: 'failed', miner, maxFlop: '2270000000000000000', channelId: `0x${miner}`, error, causes, freeAfter: '1' });
  const ours = [
    fail('E11', 'open submission outcome unknown; retain the original intent and reconcile before retrying', ['Transaction outcome unconfirmed (Timeout, 0x626b)']),
    fail('E45', 'offer open outcome unknown; reconcile this channel at finality before retrying'),
    fail('E56', 'miner acknowledgement timed out', ['miner acknowledgement timed out']),
    fail('E03', 'WebSocket is not connected\nFailed WS Request: {}', ['WebSocket is not connected']),
    fail('E15', 'direct session failed; on-chain recovery failed', ['disconnected from wss://testnet.flop.network/: 1006:: Abnormal Closure', 'computeChannel.RequiredToplocEvidenceMissing'])];
  const theirs = [
    fail('E01', 'direct session failed; on-chain recovery failed', ['turn 0 timed out after 255012ms', 'disconnected from wss://testnet.flop.network/: 1006:: Abnormal Closure']),
    fail('E58', 'cooperative settlement outcome unknown; inspect finalized history before recovery', ['cooperative settlement was not finalized within the channel lifetime and finality grace']),
    fail('E16', 'direct session failed; on-chain recovery failed', ['https://edge-16.f.tensormesh.app/session/ack → 503 {"error":"miner session port unavailable"}'])];
  assert.deepEqual(ours.map(notTheMiner), ours.map(() => true)); assert.deepEqual(theirs.map(notTheMiner), theirs.map(() => false));
  assert.deepEqual([...avoidMiners([...ours, ...theirs], now)], ['E01', 'E58', 'E16']);
  assert.deepEqual([...minerRecords([...ours, ...theirs], now).keys()], ['E01', 'E58', 'E16'], 'nor does it spoil a record');
  assert.equal(spendGate([...ours], 'scribe', now).ok, false, 'the money is gone all the same: the daily stop still counts them');
});

test('refundHold: the fee that brings a large escrow back is not spent on another session (2026-12-22)', async () => {
  const { refundHold, refundFeeMilli } = await import('../chain/spend-lib.mjs');
  const F = (x) => BigInt(Math.round(x * 1000)) * MILLI;
  const fee = refundFeeMilli('timeout', 100);
  assert.equal(refundHold([String(F(12))], 100), fee);
  assert.equal(refundHold([String(F(12)), String(F(12))], 100), fee);
  assert.equal(refundHold([String(F(1.86))], 100), 0n); // too dear to refund anyway
  assert.equal(refundHold([], 100), 0n);
  assert.equal(refundHold([undefined, 0], 100), 0n);
  assert.equal(refundHold([String(F(12))], NaN), 0n);
  assert.equal(escrowMilli(F(3.37), SPEND_POLICY, feePlan(100).reserveMilli + fee), null);
});

test('operatorHome: the present home, the old one only while the new does not answer', async () => {
  const { operatorHome, OPERATOR_HOMES: [now, old] } = await import('../chain/spend-lib.mjs');
  const list = { status: 200, body: { data: [] } };
  assert.equal(await operatorHome(async () => list), now);
  assert.equal(await operatorHome(async (u) => { if (u.startsWith(now)) throw new Error('timeout'); return list; }), old);
  assert.equal(await operatorHome(async (u) => (u.startsWith(now) ? { status: 502, body: { raw: '<html>' } } : list)), old);
  assert.equal(await operatorHome(async () => { throw new Error('down'); }), now, 'each later call then says why itself');
});

test('the second model: a miner whose own reservation is above its capacity still has room for one more session of the usual size (2026-12-31)', async () => {
  const { roomOf, deepLanes, deepRests, promiseKept, severalKept, plainRefusals, killedSessionRow, cutOffRow, SPEND_POLICY } = await import('../chain/spend-lib.mjs'); const { DEEP_MODEL } = await import('../chain/multi-turn.mjs');
  // edge-58 at block 2,247,904: 13 of 16 places taken, the rate of a direct open four times the capacity.
  const state = { block: 100n, maxReservations: 64, reservations: [...Array.from({ length: 13 }, () => ({ rateGnPerSec: 126_808n, lapsesAt: 200n })), { rateGnPerSec: 5n, lapsesAt: 99n }, { rateGnPerSec: 5n, lapsesAt: 200n }] };
  const seen = { cap: 2_028_936n, rate: 8_115_744n, reserved: 1_648_504n, free: 380_432n, fits: false, reason: 'fully_reserved' }; const room = roomOf(state, seen, 2_028_936);
  assert.deepEqual([room.rate, room.places, room.places_free, room.fits], [126_808n, 16, 3, true]);
  assert.equal(roomOf(state, seen), seen, 'an open on an offer reserves its place by itself: the word of the chain stands');
  assert.equal(roomOf(state, { ...seen, free: 126_807n }, 126_808).fits, false); assert.equal(roomOf({ ...state, maxReservations: 14 }, seen, 126_808).fits, false); assert.equal(roomOf(state, { ...seen, cap: 0n }, 126_808).fits, false);
  const usual = { cap: 100n, rate: 10n, free: 9n, fits: false, reason: 'fully_reserved' }; assert.deepEqual([roomOf(state, usual, 5).fits, roomOf(state, usual, 5).rate], [false, 10n], 'a miner that names its usual rate is judged by that one');

  const id = (c) => `5${c.repeat(47)}`; const m = (c, name, o = {}) => ({ miner: id(c), endpoint: `https://${name}.f.tensornet.app`, model: DEEP_MODEL, ready: true, acceptingNow: false, capacity_free_slots: 0, capacity_fits: false, session_gflops: 2_028_936, cap_gflops: 2_028_936, places: 1, in_progress: 14,
    withoutSignedOffer: { otherwise: { baseFlop: '7.5', perAnswerFlop: '0', maxTurns: 85, maxDurationBlocks: 3600 } }, ...o });
  const body = { data: [m('A', 'edge-58'), m('B', 'edge-124'), m('C', 'edge-02', { model: 'qwen/qwen3-14b' }), m('D', 'edge-99', { endpoint: 'https://evil.example' })] };
  const rooms = new Map([[id('A'), room], [id('B'), { ...room, places: 2, places_free: 1 }], [id('C'), room], [id('D'), room]]); const time = { blockSeconds: 1.9, seconds: 7320 };
  const [lane, ...more] = deepLanes(body, 60_000n, rooms, new Set(), time); assert.equal(more.length, 0);
  assert.deepEqual([lane.miner, lane.via, lane.minMilli, lane.load.turns, lane.load.window, lane.load.growTokens, lane.load.rate], [id('A'), 'force', 7500n, 85, 3600, 117_500, 126_808]);
  assert.ok(lane.load.gn > 300e6 && lane.load.gn < 375e6, `${lane.load.gn}`); assert.ok(lane.load.tokens > 8e6 && lane.load.tokens + 2 * lane.load.growTokens < SPEND_POLICY.shelfTokens, `${lane.load.tokens}`);
  assert.equal(deepLanes(body, 7499n, rooms, new Set(), time).length, 0); assert.equal(deepLanes(body, 60_000n, rooms, new Set([id('A')]), time).length, 0); assert.equal(deepLanes(body, 60_000n, new Map(), new Set(), time).length, 0); assert.equal(deepLanes({ error: 'busy' }, 60_000n, rooms).length, 0);

  const now = Date.parse('2026-12-31T22:00:00Z'); const at = (min) => new Date(now - min * 60_000).toISOString();
  const row = (min, o) => ({ at: at(min), agent: 'scout', miner: id('A'), endpoint: body.data[0].endpoint, model: DEEP_MODEL, via: 'force', operator: 'tensormesh', planGn: 340e6, channelId: `0x${min}`, ...o });
  const lost = (min, o) => row(min, { event: 'failed', error: 'miner acknowledgement timed out (channel 0x1)', ...o }); const paid = (min) => row(min, { event: 'settled', minerPaid: '7', aggregateGn: '300000000' });
  assert.deepEqual([deepRests([lost(29)], now).miners.has(id('A')), deepRests([lost(31)], now).miners.size, deepRests([lost(80), lost(50)], now).all], [true, 0, false]);
  assert.equal(deepRests([lost(120), lost(80), lost(50)], now).all, true); assert.equal(deepRests([lost(150), lost(120), lost(91)], now).all, false); assert.equal(deepRests([lost(120), paid(80), lost(50)], now).all, false);
  assert.equal(deepLanes(body, 60_000n, rooms, new Set(), time, { miners: new Set(), all: true }).length, 0); assert.equal(deepLanes(body, 60_000n, rooms, new Set(), time, deepRests([lost(10)], now)).length, 0);
  const broke = row(300, { event: 'failed', error: 'miner /session/info model identity mismatch or not ready' });
  assert.deepEqual([deepRests([broke], now).all, deepRests([{ ...broke, turns: 3 }], now).all, deepRests([{ ...broke, channelId: null }], now).all, deepRests([broke, paid(5)], now).all, deepRests([{ ...broke, at: at(721) }], now).all], [true, false, false, false, false]);
  assert.equal(deepRests([paid(900), broke], now).all, false, 'a session has settled there: one that broke off is no sign that ours do not fit');
  const begun = [row(140, { event: 'start', channelId: undefined })]; for (const e of [killedSessionRow(begun, 'scout', { miner: id('A'), maxFlop: 1n, ms: 1 }, now), cutOffRow(begun, 'scout', { olderMs: 0, said: '' }, now)]) assert.equal(deepRests([{ ...e, channelId: '0x9' }], now).all, true);
  // What happens there says nothing about the lanes of qwen3-14b.
  const three = [lost(120), lost(80), lost(50)]; assert.deepEqual([plainRefusals(three, now).miners.size, plainRefusals(three, now).kinds.size, severalKept(three, now), promiseKept([paid(5)], now).size], [0, 0, 1, 0]);
  const was = three.map((e) => ({ ...e, model: 'qwen/qwen3-14b' })); assert.equal(plainRefusals(was, now).miners.size, 1); assert.ok(severalKept(was, now) < 1);
});
