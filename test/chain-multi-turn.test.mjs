import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { nextTurn, runExtraTurns, installExtraTurns, pauseMs, sessionLoad, promptGn, tokensFor, turnFault, roomLeft, closing, sharesOf, paceOf, TURN_POLICY } from '../chain/multi-turn.mjs';
import { openedId } from '../chain/spend-lib.mjs';
import { tuneRuntime, refusedEarly, worthResending, closeDelivery, noRoomWords } from '../chain/session-runtime.mjs';
import { workQueue, estTokens } from '../chain/work-queue.mjs';

const channel = (o = {}) => ({ state: 'Open', snapshotCap: 6500n, currentCap: 26_000n, pricePerGn: 0n, escrow: 10n ** 18n, authoredOpenedAt: 1000n, openedAt: 1003n, maxDuration: 1200n, ...o });

test('nextTurn: a turn starts so far ahead of the allowance at most, and never when its work is settleable only in the last blocks', () => {
  const ask = (o, policy = { aheadBlocks: 0n }) => nextTurn({ block: 1100n, aggregateGn: 300_000n, turns: 1, estGn: 470_000n, maxTurns: 12, ...o, channel: channel(o.channel) }, { ...TURN_POLICY, capPct: 88n, ...policy });
  // 770,000 G_n at 88% of 6,500 a block: allowed 135 blocks after the open, the turn itself takes 30.
  assert.deepEqual(ask({}), { wait: 5 });
  assert.deepEqual(ask({ block: 1106n }), { go: true, ahead: 0 });
  // Since 2026-12-28 the questions run ahead of it; one the miner refused so early is asked again when it is covered (paced).
  assert.deepEqual(ask({}, {}), { go: true, ahead: 5 }); assert.deepEqual(ask({ paced: true }, {}), { wait: 5 });
  const far = { block: 1010n, aggregateGn: 6_500_000n, channel: { maxDuration: 3600n } }; assert.deepEqual(ask(far, {}), { wait: 1219 - 30 - 10 - 900 }); assert.deepEqual(ask({ ...far, block: 1300n }, {}), { go: true, ahead: 1219 - 30 - 300 });
  // A miner whose channel holds more than two thirds of its capacity is asked nothing ahead: were that capacity to fall, the work would find no settle.
  assert.deepEqual(ask({ ...far, channel: { maxDuration: 3600n, currentCap: 9_749n } }, {}), { wait: 1219 - 30 - 10 }); assert.deepEqual(ask({ ...far, channel: { maxDuration: 3600n, currentCap: 9_750n } }, {}), ask(far, {}));
  // The allowance has to hold the work by coverBy too, however early it is asked for.
  assert.deepEqual(ask({ coverBy: 1135n }, {}), { go: true, ahead: 5 }); assert.match(ask({ coverBy: 1134n }, {}).stop, /the clock leaves no room/);
  assert.match(ask({ turns: 12 }).stop, /turn limit 12/);
  assert.match(ask({ block: 1950n, aggregateGn: 4_900_000n }).stop, /no room for another turn/);
  assert.match(ask({ channel: { currentCap: null } }).stop, /no calibrated capacity/);
  assert.match(ask({ channel: { state: 'Closed' } }).stop, /channel is Closed/);
  assert.match(ask({ channel: { pricePerGn: 2n * 10n ** 12n } }).stop, /escrow covers no further turn/);
  // The lower of the two capacities counts, as in the pallet.
  assert.ok(ask({ channel: { currentCap: 3000n } }).wait > 100);
  // An offer may keep the channel open for hours: we end by the window we planned.
  const long = { block: 1950n, aggregateGn: 4_900_000n, channel: { maxDuration: 3600n } };
  assert.equal(ask(long).stop, undefined); assert.match(ask({ ...long, window: 1200 }).stop, /no room for another turn/);
});

test('promptGn follows the measured turns and tokensFor is its inverse', () => {
  // Channels settled on qwen3-14b, 2026-12-22/23.
  for (const [tokens, gn] of [[9000, 313_236], [13_000, 468_684], [16_000, 593_871], [20_000, 772_257], [26_000, 1_064_411]]) assert.ok(Math.abs(promptGn(tokens) / gn - 1) < 0.02, `${tokens}: ${promptGn(tokens)}`);
  for (const n of [1000, 13_000, 36_000]) assert.ok(Math.abs(tokensFor(promptGn(n)) - n) <= 1);
});

test('sessionLoad, sharesOf: what the miner proves ahead of the allowance leaves more of the window for work (2026-12-28)', () => {
  const e53 = { maxTurns: 120, maxDurationBlocks: 3600, places: 28, session_gflops: 62_628, cap_gflops: 292_276, in_progress: 12 }; const at = { blockSeconds: 2, seconds: 7320 };
  const usual = sessionLoad(e53, at); const early = sessionLoad(e53, { ...at, early: true }); const blocks = (l) => Math.round(l.gn / (62_628 * Number(TURN_POLICY.capPct) / 100));
  assert.deepEqual([usual.turns, usual.closeShare, usual.coverShare, blocks(usual)], [120, 5, 5, 2850]); assert.deepEqual([early.turns, early.closeShare, early.coverShare, blocks(early)], [120, 5, 8, 3120]);
  assert.ok(promptGn(early.firstTokens) + 116 * promptGn(TURN_POLICY.mostTokens) > 1.02 * early.gn, 'the answers paid for suffice'); assert.equal(sessionLoad({ ...e53, maxTurns: 100 }, { ...at, early: true }).turns, 100);
  // A window of 7,200 blocks and the time for it (2026-12-29): the same blocks are kept, all others are for work; with little time only the clock counts.
  const long = (o) => sessionLoad({ ...e53, session_gflops: 31_314, maxDurationBlocks: 7200, maxTurns: 240 }, { blockSeconds: 2, seconds: 14_820, ...o }); const lasts = (o) => Math.round(long(o).gn / (31_314 * Number(TURN_POLICY.capPct) / 100));
  assert.deepEqual([long().window, lasts(), lasts({ early: true })], [7200, 6450, 6720]); assert.deepEqual([lasts({ seconds: 7320 }), lasts({ seconds: 7320, early: true })], [3660 - 600 - 30, 3660 - 360 - 30]);
  // Slow blocks: the clock ends it, twelve minutes before the end instead of twenty.
  const slow = { blockSeconds: 2.4, seconds: 7320 }; assert.deepEqual([blocks(sessionLoad(e53, slow)), blocks(sessionLoad(e53, { ...slow, early: true }))], [3050 - 500 - 30, 3050 - 300 - 30]);
  // The miner with 64 places, however many are taken, and one that is not on the list: as before.
  for (const m of [{ ...e53, places: 64, in_progress: 60 }, { ...e53, places: 64 }, { ...e53, cap_gflops: 93_941 }, { ...e53, places: undefined }, { ...e53, places: null, in_progress: 61 }, null]) assert.deepEqual(sessionLoad(m, { ...at, early: true }), sessionLoad(m, at)); assert.equal(sessionLoad({ ...e53, cap_gflops: 93_942 }, { ...at, early: true }).coverShare, 8, 'two thirds of its capacity');
  assert.deepEqual(sharesOf(), { ...TURN_POLICY, coverShare: 5n }); assert.deepEqual(sharesOf(4, 4), { ...TURN_POLICY, closeShare: 4n, coverShare: 4n }); assert.deepEqual(sharesOf(4), sharesOf(4, 4)); assert.deepEqual(sharesOf(5, 8), { ...TURN_POLICY, coverShare: 8n, coverMs: TURN_POLICY.earlyMs });
  // The allowance holds the work by block 3,150 of 3,600 then; the last question is still asked by 2,850, and where nothing is answered ahead a fifth is kept.
  const c = channel({ openedAt: 1000n, authoredOpenedAt: 1000n, maxDuration: 3600n, snapshotCap: 100_000n, currentCap: 400_000n, escrow: 10n ** 21n }); const rate = 99_000n;
  const ask = (block, covered, policy, o = {}) => nextTurn({ block: 1000n + block, channel: c, aggregateGn: rate * covered - 1_700_000n, turns: 90, estGn: 1_700_000n, maxTurns: 117, ...o }, policy);
  assert.ok(ask(2500n, 2880n, sharesOf(5, 5)).go); assert.match(ask(2500n, 2881n, sharesOf(5, 5)).stop, /the window/); assert.ok(ask(2500n, 3150n, sharesOf(5, 8)).go); assert.match(ask(2500n, 3151n, sharesOf(5, 8)).stop, /the window/);
  assert.ok(ask(2850n, 3150n, sharesOf(5, 8)).go); assert.match(ask(2851n, 3150n, sharesOf(5, 8)).stop, /the window/); assert.ok(ask(2800n, 2880n, sharesOf(5, 8), { paced: true }).wait > 0); assert.match(ask(2800n, 2881n, sharesOf(5, 8), { paced: true }).stop, /the window/);
  const room = (policy, paced) => roomLeft({ channel: c, aggregateGn: 0n, paced }, policy); assert.deepEqual([room(sharesOf(5, 5)), room(sharesOf(5, 8)), room(sharesOf(5, 8), true)], [2880, 3150, 2880].map((n) => 99_000 * n));
  // In a channel of 7,200 blocks: the last question by 6,450, the allowance by 6,750.
  const four = { channel: { ...c, maxDuration: 7200n } }; assert.ok(ask(6450n, 6750n, sharesOf(5, 8), four).go); assert.match(ask(6451n, 6750n, sharesOf(5, 8), four).stop, /the window/); assert.match(ask(6400n, 6751n, sharesOf(5, 8), four).stop, /the window/); assert.equal(roomLeft({ channel: four.channel, aggregateGn: 0n }, sharesOf(5, 8)), 99_000 * 6750);
  // A miner whose channel holds more than two thirds of its capacity is asked nothing ahead, so a fifth is kept there too.
  const full = (o) => ({ channel: { ...c, currentCap: 149_999n }, ...o }); assert.ok(ask(2800n, 2880n, sharesOf(5, 8), full()).wait > 0); assert.match(ask(2800n, 2881n, sharesOf(5, 8), full()).stop, /the window/); assert.equal(roomLeft(full({ aggregateGn: 0n }), sharesOf(5, 8)), 99_000 * 2880);
});

test('sessionLoad: one session settles no more than it can read for (2026-12-28)', () => {
  const gn = (session_gflops, cap_gflops, blockSeconds = 2) => sessionLoad({ maxTurns: 240, maxDurationBlocks: 1800, places: 12, in_progress: 5, session_gflops, cap_gflops }, { blockSeconds, seconds: 7320 }).gn; const usable = 1800 - 360 - 30;
  // edge-29 gives 132,085 G_n a second, a quarter of it to one session: 66,042 in a block of two seconds. Five of its places settle less, six more; in slower blocks six fit.
  assert.equal(gn(5 * 13_208, 132_085), Math.round(5 * 13_208 * 0.99 * usable)); assert.equal(gn(6 * 13_208, 132_085), Math.round(132_085 / 4 * 2 * usable)); assert.equal(gn(6 * 13_208, 132_085, 2.4), Math.round(6 * 13_208 * 0.99 * usable));
  // Settled early: more blocks for the allowance, none for the reading. Nothing known of the miner's speed and no time left: nothing, not NaN.
  const row = { maxTurns: 240, maxDurationBlocks: 3600, places: 12, in_progress: 5, cap_gflops: 132_085 }; const both = (n) => [false, true].map((early) => sessionLoad({ ...row, session_gflops: n * 13_208 }, { blockSeconds: 1.8, seconds: 7320, early }).gn);
  const [slow, slowEarly] = both(8); assert.equal(slowEarly, slow); const [few, fewEarly] = both(2); assert.ok(fewEarly > 1.05 * few);
  assert.equal(sessionLoad({ maxTurns: 5, maxDurationBlocks: 30 }, { blockSeconds: 2 }).gn, 0);
  // edge-58 has fifteen times as much, and no session read more than 101,000 a second there.
  assert.equal(gn(7 * 31_702, 2_028_936), 100_000 * 2 * usable); assert.equal(gn(4 * 31_702, 2_028_936), Math.round(4 * 31_702 * 0.99 * usable));
});

test('paceOf: the middle one of the last nine stretches of blocks (2026-12-28)', () => {
  // seconds: what each stretch of 100 blocks took.
  const marks = (...seconds) => { const l = [{ block: 1000n, at: 0 }]; for (const s of seconds) l.push({ block: l.at(-1).block + 100n, at: l.at(-1).at + s * 1000 }); return l; }; const usual = TURN_POLICY.slowBlock * 1000; const pace = (...s) => paceOf(marks(...s));
  assert.equal(paceOf([]), usual); assert.equal(pace(), usual); assert.equal(pace(210), 2100);
  // Ten minutes without a block are one stretch, wherever they lie; a slower chain is one after five of them, and what was before the last nine is forgotten.
  assert.equal(pace(210, 810, 210, 210), 2100); assert.equal(pace(190, 190, 190, 190, 190, 190, 230, 230, 230, 230), 1900); assert.equal(pace(190, 190, 190, 190, 190, 230, 230, 230, 230, 230), 2300); assert.equal(pace(...Array(9).fill(250), ...Array(9).fill(190)), 1900);
  // Never beyond a seventh slower than usual, nor twice as quick: the first looks may have gone to two nodes far apart.
  assert.equal(pace(900), 1.15 * usual); assert.deepEqual([pace(0), pace(1)], [usual / 2, usual / 2]);
});

test('sessionLoad: a session is as large as the miner it goes to allows (list of 2026-12-23)', () => {
  const at = { blockSeconds: 1.674 };
  // edge-11: 20 turns at most, so each is long; its allowance would hold more. The channel is asked for as long as the miner
  // sells it; without a time from the caller an hour ends the turns, twenty minutes of it before the end for the settle.
  const e11 = sessionLoad({ maxTurns: 20, maxDurationBlocks: 2400, session_gflops: 14886, cap_gflops: 491265, in_progress: 16 }, at);
  const hour = Math.floor(TURN_POLICY.sessionSeconds / 1.674) - Math.ceil(TURN_POLICY.settleMs / 1674) - Number(TURN_POLICY.turnBlocks);
  assert.equal(e11.turns, 20); assert.equal(e11.window, 2400); assert.ok(e11.turnTokens > 25_000 && e11.turnTokens <= TURN_POLICY.mostTokens); assert.ok(e11.firstTokens <= TURN_POLICY.mostFirstTokens && e11.firstTokens < e11.turnTokens);
  assert.equal(hour, 1475); assert.equal(e11.gn, Math.round(14886 * Number(TURN_POLICY.capPct) / 100 * hour), JSON.stringify(e11));
  // A miner that reads slowly for us gets short turns: about a minute is what a turn takes.
  const busy = sessionLoad({ maxTurns: 1024, maxDurationBlocks: 2400, session_gflops: 5032, cap_gflops: 150_960, in_progress: 23 }, at);
  assert.ok(Math.abs(promptGn(busy.turnTokens) / (150_960 / 12.5) - TURN_POLICY.turnSeconds) < 1, JSON.stringify(busy)); assert.equal(busy.turns, TURN_POLICY.maxTurns); assert.equal(busy.growTokens, TURN_POLICY.mostTokens, 'the session itself finds out');
  // edge-16 with 25 sessions beside ours: the list alone would have cut every turn to 23,000 tokens
  // (17.9M G_n). A busier miner still starts with less, and may grow to what the allowance holds.
  const e16 = { maxTurns: 20, maxDurationBlocks: 2400, session_gflops: 15138, cap_gflops: 484442, in_progress: 25 };
  const full = sessionLoad(e16, at); assert.ok(full.gn > 21e6, JSON.stringify(full)); assert.ok(full.turnTokens > 30_000);
  const crowd = sessionLoad({ ...e16, in_progress: 60 }, at); assert.ok(crowd.turnTokens < 25_000 && crowd.growTokens === full.growTokens, JSON.stringify(crowd));
  // Four turns: the most a turn may read. A window of 3,600 blocks is not used up.
  const gc = sessionLoad({ maxTurns: 4, maxDurationBlocks: 3600, session_gflops: 24477, cap_gflops: 146_862, in_progress: 1 }, at);
  assert.equal(gc.turns, 4); assert.equal(gc.turnTokens, TURN_POLICY.mostTokens); assert.equal(gc.window, 3600); assert.ok(gc.tokens <= 3 * TURN_POLICY.mostTokens + TURN_POLICY.mostFirstTokens);
  // Not on the list, or the pace unknown: careful numbers. Little time left: less work, the same channel.
  assert.deepEqual(sessionLoad(null), { turns: 4, window: 1200, closeShare: 5, coverShare: 5, firstTokens: 9000, turnTokens: 13_000, growTokens: 13_000, gn: promptGn(9000) + 3 * promptGn(13_000), rate: null, tokens: 48_000 }); assert.equal(e11.rate, 14886);
  const short = sessionLoad({ maxTurns: 20, maxDurationBlocks: 2400, session_gflops: 14886, cap_gflops: 491265, in_progress: 16 }, { ...at, seconds: 2400 }); assert.equal(short.window, 2400); assert.ok(short.gn > 0.45 * e11.gn && short.gn < 0.5 * e11.gn, JSON.stringify(short));
  // More time than an hour is used, up to the end of the miner's own window (2026-12-26), whichever comes first (2026-12-28).
  const e58 = { maxTurns: 60, maxDurationBlocks: 3600, session_gflops: 31_702, cap_gflops: 2_028_936, in_progress: 64 }; const long = sessionLoad(e58, { blockSeconds: 1.757, seconds: 6720 });
  assert.equal(long.window, 3600); assert.ok(long.gn > 82e6 && long.gn < 85e6, JSON.stringify(long)); const blocks = (blockSeconds, seconds) => { const l = sessionLoad(e58, { blockSeconds, seconds }); assert.equal(l.window, 3600); return Math.round(l.gn / (31_702 * Number(TURN_POLICY.capPct) / 100)); };
  assert.deepEqual([[1.757, null], [1.757, 4320], [1.757, 7320], [2.1, 7320], [2.34, 7320], [2.34, 4500]].map((x) => blocks(...x)), [1404, 1745, 2670, 2670, 2585, 1380]);
  // Of a miner with 64 sessions a quarter of the window is kept for the settle, of the others a fifth (2026-12-28).
  assert.equal(long.closeShare, 4); const next = sessionLoad({ ...e58, in_progress: 24 }, { blockSeconds: 1.757, seconds: 6720 }); assert.equal(next.closeShare, 5); assert.equal(next.gn - long.gn, Math.round(31_702 * Number(TURN_POLICY.capPct) / 100 * 180));
  assert.equal(sessionLoad({ maxTurns: '0', maxDurationBlocks: 'x', session_gflops: null, cap_gflops: -5 }, at).turns, 4);
});

// Turns against a miner whose time a turn is took(tokens, n, second, tokens of the answer); fail(tokens, n) may throw. answers: how long an answer may be.
async function turnsAt(took, { fail = () => {}, dark = () => false, endsAt = null, turns = 8, first = 16_000, chan = {}, window = null, answers, policy } = {}) {
  let clock = 0; const asked = []; const strikes = []; const lines = []; const lengths = []; let done = 1; let n = 0; let gn = BigInt(promptGn(first)); const start = took(first, 0, 0, answers);
  const ended = await runExtraTurns({
    session: { turnsVerified: () => done, aggregateGn: () => gn }, request: answers ? { max_tokens: answers } : {}, first: { gN: gn, promptTokens: BigInt(first) }, firstTokens: first, firstSeconds: start, basePerTurn: 0n, maxTurns: turns, window, endsAt, now: () => clock, log: (l) => lines.push(l),
    snapshot: async () => { if (dark(clock / 1000)) { clock += 120_000; throw new Error('RPC HTTP 502'); } return { block: 1010n + BigInt(Math.floor(clock / 1700)), channel: channel({ maxDuration: 90_000n, snapshotCap: 60_000n, currentCap: 240_000n, ...chan }) }; }, pause: async (blocks) => { clock += blocks * 1700; },
    chatTurn: async (request) => { const size = Number(request.messages[0].content); n++; const s = clock / 1000; clock += took(size, n, s, request.max_tokens) * 1000; fail(size, n, s, request.max_tokens); lengths.push(request.max_tokens); done++; const g = BigInt(promptGn(size)); gn += g; return { gN: g, promptTokens: BigInt(size) }; },
    work: { next: (scale, most) => { const tokens = Math.round(Math.min(TURN_POLICY.mostTokens, most) / scale); asked.push(tokens); return { prompt: String(tokens), tokens }; }, done: () => {}, release: (_j, _w, failed) => strikes.push(failed) }
  }, policy);
  return { ended, asked, strikes, lines, lengths, gn: Number(gn), seconds: clock / 1000 };
}

test('runExtraTurns: where the miner is slower than the allowance the answers are short (edge-64, 2026-12-29)', async () => {
  // Four places of 20,809 G_n a block. The miner writes six tokens of an answer a second and reads 3,000 of a question.
  const loaded = (tokens, _n, _s, answer) => tokens / 3000 + answer / 6; const four = { turns: 200, window: 3600, chan: { snapshotCap: 83_236n, currentCap: 330_000n }, endsAt: 7320_000 };
  const long = await turnsAt(loaded, { ...four, answers: 300, policy: { ...TURN_POLICY, shortAnswer: 300 } }); const s = await turnsAt(loaded, { ...four, answers: 300 });
  assert.ok(long.lengths.every((l) => l === 300)); assert.deepEqual(s.lengths.slice(0, 12), Array.from({ length: 12 }, (_, i) => (i % 2 ? 300 : 100))); assert.ok(s.gn > 1.7 * long.gn, `${s.gn} ${long.gn}`);
  assert.equal(s.lines.filter((l) => /^answers of 100 tokens: \d+ G_n a second, of 300: \d+; short ones while less than 300 blocks ahead/.test(l)).length, 1, s.lines.join('\n')); assert.ok(!long.lines.some((l) => /answers of/.test(l)));
  // With a lead that the end of the session cannot use up they are long again, and as much is settled.
  const near = (tokens, _n, _s, answer) => tokens / 4000 + answer / 8; const quick = (tokens, _n, _s, answer) => tokens / 6000 + answer / 12; const [all, mixed] = [await turnsAt(near, { ...four, answers: 300, policy: { ...TURN_POLICY, trialTurns: 0, leadBlocks: Infinity } }), await turnsAt(near, { ...four, answers: 300 })];
  assert.ok(mixed.lengths.filter((l) => l === 300).length > 25 && mixed.lengths.filter((l) => l === 100).length > 25, `${mixed.lengths}`); assert.ok(mixed.gn > 0.985 * all.gn, `${mixed.gn} ${all.gn}`);
  // One place: the allowance is what holds it up, whether the miner answers ahead of it or not.
  const one = { ...four, chan: { snapshotCap: 33_424n, currentCap: 330_000n } }; const lead = await turnsAt(quick, { ...one, answers: 300 }); assert.ok(lead.lengths.slice(30).every((l) => l === 300), `${lead.lengths}`);
  const paced = await turnsAt(quick, { ...one, answers: 300, chan: { ...one.chan, currentCap: 40_000n } }); assert.ok(paced.lengths.slice(12).every((l) => l === 300), `${paced.lengths}`);
});

test('runExtraTurns: answers are long where short ones are slower, are refused, or the caller asks for less', async () => {
  const four = { turns: 40, chan: { snapshotCap: 83_236n, currentCap: 330_000n } };
  const slower = await turnsAt((_t, _n, _s, answer) => (answer < 300 ? 72 : 60), { ...four, answers: 300 }); assert.ok(slower.lengths.slice(12).every((l) => l === 300), `${slower.lengths}`); assert.ok(slower.lines.some((l) => /long ones from here on/.test(l)), slower.lines.join('\n'));
  // Six of each say little: where they came out a tenth apart the short ones stay, for they lose next to nothing. The middle of each length tells, not its best.
  const near = await turnsAt((_t, _n, _s, answer) => (answer < 300 ? 66 : 60), { ...four, answers: 300 }); assert.ok(near.lengths.slice(12).every((l) => l === 100), `${near.lengths}`); assert.ok(near.lines.some((l) => /short ones while less than 300 blocks/.test(l)), near.lines.join('\n'));
  const once = await turnsAt((_t, n, _s, answer) => (answer < 300 && n !== 5 ? 90 : answer < 300 ? 10 : 60), { ...four, answers: 300 }); assert.ok(once.lengths.slice(12).every((l) => l === 300), `${once.lengths}`);
  // Long answers that run into the miner's own deadline: the trial goes on with short ones instead of asking for the same again until the session ends.
  const cut = await turnsAt((_t, _n, _s, answer) => (answer < 300 ? 40 : 50), { ...four, answers: 300, fail: (_t, _n, _s, answer) => { if (answer === 300) throw new Error('https://edge/session/turn → 504 deadline exceeded'); } }); assert.equal(cut.ended, 'turn limit 40', cut.lines.join('\n')); assert.ok(cut.lengths.every((l) => l === 100)); assert.equal(cut.lines.filter((l) => /asked again/.test(l)).length, 6);
  assert.ok(cut.asked.slice(2).every((t) => t === TURN_POLICY.mostTokens), `none is shorter for it: ${cut.asked}`);
  // The miner takes no answer under 128 tokens: that costs one question, and none gets shorter for it.
  for (const said of ['https://edge/session/turn → 400 max_tokens must be at least 128', 'https://edge/session/turn → 422 max_tokens']) {
    const no = await turnsAt(() => 60, { ...four, answers: 300, fail: (_t, _n, _s, answer) => { if (answer < 128) throw new Error(said); } }); assert.equal(no.ended, 'turn limit 40'); assert.ok(no.lengths.every((l) => l === 300)); assert.deepEqual(no.strikes, [false]);
    assert.ok(no.asked.slice(2).every((t) => t === TURN_POLICY.mostTokens), `${no.asked}`); assert.equal(no.lines.filter((l) => /an answer of 100 tokens was refused/.test(l)).length, 1, no.lines.join('\n'));
  }
  // The same ahead of the allowance: it is not laid to the lead.
  const front = await turnsAt(() => 60, { turns: 40, answers: 300, chan: { snapshotCap: 30_000n, currentCap: 120_000n }, fail: (_t, _n, _s, answer) => { if (answer < 128) throw new Error('https://edge/session/turn → 422 max_tokens'); } });
  assert.ok(!front.lines.some((l) => /waits for it/.test(l)), front.lines.join('\n')); assert.equal(front.lines.filter((l) => /was refused/.test(l)).length, 1);
  // A refusal that names the allowance is about that: from then on each waits for it, and the trial goes on.
  const lead = await turnsAt(() => 60, { turns: 40, answers: 300, chan: { snapshotCap: 30_000n, currentCap: 120_000n }, fail: (_t, n) => { if (n === 1) throw new Error('miner rejected the turn before serving it (HTTP 403): not covered'); } });
  assert.equal(lead.lines.filter((l) => /from here on each waits for it/.test(l)).length, 1, lead.lines.join('\n')); assert.ok(!lead.lines.some((l) => /was refused/.test(l))); assert.equal(lead.lengths.slice(0, 12).filter((l) => l === 100).length, 6, `${lead.lengths}`); assert.ok(lead.lengths.slice(12).every((l) => l === 300), 'nothing is gained by short ones while each waits');
  // Once a short one has come, a refusal is about the question as before.
  const later = await turnsAt(() => 60, { ...four, answers: 300, fail: (_t, n) => { if (n === 5) throw new Error('https://edge/session/turn → 413 too long'); } }); assert.ok(later.asked.at(-1) < 0.9 * TURN_POLICY.mostTokens, `${later.asked}`);
  for (const answers of [undefined, 64, 100]) { const r = await turnsAt(() => 60, { ...four, answers }); assert.ok(r.lengths.every((l) => l === answers), `${r.lengths}`); assert.deepEqual(r.lines, []); }
});

test('runExtraTurns: a turn is as long as the miner reads in time, and a queue does not shrink it', async () => {
  // A slow reader, 5,000 G_n a second: 170 s of it are 0.85M G_n, about 22,000 tokens, well inside the SDK's 255 s.
  const slow = await turnsAt((tokens) => promptGn(tokens) / 5_000);
  assert.equal(slow.ended, 'turn limit 8'); assert.ok(slow.asked.every((t) => t > 20_000 && t < 24_500), `${slow.asked}`);
  // edge-45, 2026-12-23 22:22 UTC: every answer took 57 s, whatever was asked. By the last turn alone the
  // questions fell from 23,000 tokens to 6,000 (7.9M G_n in 20 turns); now they grow to the full length.
  const queue = await turnsAt(() => 57, { turns: 20 });
  assert.ok(queue.asked[0] > 19_000 && queue.asked.slice(4).every((t) => t === TURN_POLICY.mostTokens), `${queue.asked}`); assert.ok(queue.gn > 27e6, `${queue.gn}`);
  // One slow answer among quick ones changes nothing; a miner that stays slow gets less.
  const once = await turnsAt((_t, n) => (n === 3 ? 92 : 16)); assert.ok(once.asked.every((t) => t === TURN_POLICY.mostTokens), `${once.asked}`);
  const tired = await turnsAt((_t, n) => (n > 2 ? 230 : 16), { turns: 10 }); assert.ok(tired.asked.at(-1) < 25_000, `${tired.asked}`);
});

test('runExtraTurns: a miner whose queue takes one to three minutes is still asked full questions (gc-07 and gc-72, 2026-12-26)', async () => {
  // The seconds of those two sessions as they were, with the reading of a longer text on top (35,000 G_n a second).
  const gc07 = [190, 174, 168, 163, 175, 106, 121, 91, 112, 105, 121, 89, 101, 60, 67, 78, 129, 152, 150, 162];
  const gc72 = [144, 157, 151, 150, 60, 57, 160, 146, 144, 160, 153, 82, 113, 111, 54, 95, 83, 46, 13, 64];
  for (const [waits, was] of [[gc07, 3.79e6], [gc72, 5.44e6]]) {
    const longest = []; const took = (t, n) => { const s = waits[Math.min(n, 19)] + (n > 0 ? promptGn(t) / 35_000 : 0); longest.push(s); return s; };
    const r = await turnsAt(took, { turns: 20, first: 14_500 });
    assert.equal(r.ended, 'turn limit 20'); assert.ok(r.gn > 4 * was, `${r.gn} ${r.asked}`); assert.ok(Math.max(...longest) < 255, `${longest}`);
  }
});

test('tuneRuntime: an offer that is gone for a moment is asked for again, a wrong answer is not (2026-12-27)', async () => {
  const run = async (answers) => { let n = 0; let slept = 0; const rt = tuneRuntime(plainRuntime({ offers: async () => { const a = answers[Math.min(n++, answers.length - 1)]; if (a instanceof Error) throw a; return a; } }), { sleep: async (ms) => { slept += ms; } });
    const r = await rt.offers({}).catch((e) => e.message); return { r, n, slept }; };
  const late = await run([[], new Error('session offer discovery HTTP 502; check'), ['o']]); assert.deepEqual([late.r, late.n], [['o'], 3]);
  const never = await run([[]]); assert.deepEqual(never.r, []); assert.equal(never.n, 8); assert.ok(never.slept < 90_000, `${never.slept}`);
  assert.deepEqual(await run([['o']]), { r: ['o'], n: 1, slept: 0 });
  assert.match((await run([new Error('session offer discovery HTTP 502; check')])).r, /502/);
  const wrong = await run([new Error('offer signature invalid')]); assert.equal(wrong.n, 1); assert.match(wrong.r, /signature/);
});

test('runExtraTurns: the turns fill what the channel itself may settle, no more', async () => {
  // Window 1,200 blocks less 240 for the settle, 99% of 21,000 G_n a block: 20M; twice the rate gives twice that.
  const at = (rate) => turnsAt(() => 16, { turns: 60, window: 1200, chan: { snapshotCap: rate, currentCap: 4n * rate, openedAt: 1000n } });
  const one = await at(21_000n); const two = await at(42_000n);
  assert.match(one.ended, /no room for another turn/); assert.ok(one.gn > 18.7e6 && one.gn <= 20e6, `${one.gn}`); assert.ok(two.gn > 38e6 && two.gn <= 40e6, `${two.gn}`);
  const left = roomLeft({ channel: channel({ snapshotCap: 21_000n, currentCap: 20_000n, openedAt: 1000n }), aggregateGn: 1_000_000n, window: 1000 });
  assert.equal(left, 19_800 * 760 - 1_000_000); const by = (coverBy) => roomLeft({ channel: channel({ snapshotCap: 21_000n, currentCap: 20_000n, openedAt: 1000n }), aggregateGn: 1_000_000n, window: 1000, coverBy }); assert.deepEqual([by(1500n), by(1760n), by(3000n), by(900n)], [19_800 * 500 - 1_000_000, left, left, 0]); assert.equal(roomLeft({ channel: channel({ currentCap: null }), aggregateGn: 0n }), 0);
});

test('runExtraTurns: a short question does not make the next ones shorter (2026-12-28)', async () => {
  // Our count of these texts is a tenth too high in long questions; of the few words in a short one it is far off.
  const run = async (short) => {
    const asked = []; let done = 1; let gn = 1_000_000n; let n = 0;
    await runExtraTurns({ session: { turnsVerified: () => done, aggregateGn: () => gn }, request: {}, first: { gN: 700_000n, promptTokens: 14_400n }, firstTokens: 16_000, firstSeconds: 10, basePerTurn: 0n, maxTurns: 6, now: () => 0,
      snapshot: async () => ({ block: 1010n + BigInt(done * 200), channel: channel({ maxDuration: 90_000n, snapshotCap: 60_000n, currentCap: 240_000n }) }), pause: async () => {},
      chatTurn: async (request) => { const t = Number(request.messages[0].content); done++; const real = t === short ? Math.round(t * 1.25) : Math.round(t * 0.9); gn += BigInt(promptGn(real)); return { gN: BigInt(promptGn(real)), promptTokens: BigInt(real) }; },
      work: { next: (scale, most) => { const t = ++n === 2 ? short : Math.round(Math.min(TURN_POLICY.mostTokens, most) / scale); asked.push(t); return { prompt: String(t), tokens: t }; }, done: () => {}, release: () => {} } });
    return asked.map((t) => (t === short ? t : Math.round(t * 0.9)));
  };
  const at = TURN_POLICY.mostTokens; for (const x of await run(2_231)) assert.ok(x === 2_231 || Math.abs(x - at) <= 1, `${x}`);
  // One of half a session's shortest already counts.
  assert.ok((await run(3_000))[2] < 0.75 * at);
});

test('runExtraTurns: a turn the miner refused or did not finish is asked again, smaller, a few times', async () => {
  const late = () => { throw new Error('https://edge/session/turn → 500 session inference deadline exceeded'); };
  // It cannot read more than 20,000 tokens in its own 60 s.
  const small = await turnsAt((t) => (t > 20_000 ? 60 : 30), { fail: (t) => { if (t > 20_000) late(); } });
  assert.equal(small.ended, 'turn limit 8'); assert.deepEqual(small.strikes, [true, true], `${small.asked}`); assert.ok(small.asked.at(-1) <= 20_000 && small.asked.at(-1) > 17_000, `${small.asked}`);
  // A stall at a miner that answers such turns in 16 s says nothing about their length.
  const stall = await turnsAt((_t, n) => (n === 3 ? 60 : 16), { fail: (_t, n) => { if (n === 3) late(); } });
  assert.equal(stall.ended, 'turn limit 8'); assert.deepEqual(stall.strikes, [true]); assert.ok(stall.asked.every((t) => t === TURN_POLICY.mostTokens), `${stall.asked}`);
  // Its engine broke down on one of many (edge-36, 2026-12-28 09:07 UTC): the same length goes again, and a shorter one only when that fails too.
  const broke = () => { throw new Error('https://edge-36/session/turn → 500 {"error":"Error: Inference (openai) error 500: Internal Server Error"}'); }; const full = (r) => r.asked.map((t) => t === TURN_POLICY.mostTokens);
  const once = await turnsAt(() => 50, { fail: (_t, n) => { if (n === 3) broke(); } }); assert.equal(once.ended, 'turn limit 8'); assert.deepEqual(once.strikes, [true]); assert.ok(full(once).every(Boolean), `${once.asked}`);
  const twice = await turnsAt(() => 50, { fail: (_t, n) => { if (n === 3 || n === 4) broke(); } }); assert.equal(twice.ended, 'turn limit 8'); assert.deepEqual(full(twice), [true, true, true, true, ...Array(twice.asked.length - 4).fill(false)], `${twice.asked}`); assert.ok(twice.asked.slice(4).every((t) => Math.abs(t / TURN_POLICY.mostTokens - 0.75) < 0.01), `a quarter shorter, no more: ${twice.asked}`);
  // Every third one breaks down: a long session goes on all the same.
  const apart = await turnsAt(() => 50, { turns: 24, fail: (_t, n) => { if (n % 3 === 2) broke(); } }); assert.equal(apart.ended, 'turn limit 24'); assert.ok(apart.strikes.length > 8); assert.ok(full(apart).every(Boolean), `${apart.asked}`);
  // Our count of a text was too low and the prompt too long: not the text's fault.
  const long = await turnsAt(() => 16, { fail: (t) => { if (t > 33_000) throw new Error('miner rejected the turn before serving it (HTTP 400): maximum context length is 40960 tokens'); } });
  assert.equal(long.ended, 'turn limit 8'); assert.deepEqual(long.strikes, [false]); assert.ok(long.asked.at(-1) > 31_000 && long.asked.at(-1) < 33_000, `${long.asked}`);
  // Ahead of the allowance (2026-12-28): a refusal says that it is too early, not that the text is bad, and so do two answers in a row that did not come; a prompt that is too long is only that.
  const early = { turns: 10, chan: { snapshotCap: 30_000n, currentCap: 120_000n } }; const waits = (r) => r.lines.filter((l) => /from here on each waits for it/.test(l)).length; const refuse = () => { throw new Error('miner rejected the turn before serving it (HTTP 403): not covered'); };
  const no = await turnsAt(() => 16, { ...early, fail: (_t, n) => { if (n === 3) refuse(); } }); assert.equal(no.ended, 'turn limit 10'); assert.deepEqual([no.strikes, waits(no)], [[false], 1]); assert.ok(full(no).every(Boolean), `${no.asked}`);
  const slow = await turnsAt(() => 50, { ...early, fail: (_t, n) => { if (n === 3 || n === 4) broke(); } }); assert.equal(slow.ended, 'turn limit 10'); assert.deepEqual([slow.strikes, waits(slow)], [[true, false], 1]); assert.ok(full(slow).every(Boolean), `${slow.asked}`);
  const size = await turnsAt(() => 16, { ...early, fail: (t) => { if (t > 33_000) throw new Error('miner rejected the turn before serving it (HTTP 400): maximum context length is 40960 tokens'); } }); assert.equal(size.ended, 'turn limit 10'); assert.deepEqual([size.strikes, waits(size)], [[false], 0]);
  const both = await turnsAt(() => 16, { ...early, fail: (_t, n) => { if (n === 3 || n === 4) throw new Error('https://edge/session/turn → 413 payload too large'); } }); assert.equal(both.ended, 'turn limit 10'); assert.deepEqual([both.strikes, waits(both)], [[false, false], 1]);
  // An error after three seconds: perhaps the length, though edge-91 did not say so (2026-12-28 18:08 UTC). The next question is 15% shorter, the one after its answer whole again, and the lead stays.
  const at = (...n) => [(_t, k) => (n.includes(k) ? 3 : 50), { ...early, fail: (_t, k) => { if (n.includes(k)) broke(); } }]; const parts = (r) => r.asked.map((t) => Math.round(100 * t / TURN_POLICY.mostTokens));
  const cut = await turnsAt(...at(3)); assert.equal(cut.ended, 'turn limit 10'); assert.deepEqual([cut.strikes, waits(cut), parts(cut).slice(0, 5)], [[true], 0, [100, 100, 100, 85, 100]]); assert.ok(parts(cut).slice(4).every((x) => x === 100), `${cut.asked}`);
  // It fails as well: these texts are left out, the next ones are asked shorter still. A third time in a row it may be the lead.
  const again = await turnsAt(...at(3, 4)); assert.equal(again.ended, 'turn limit 10'); assert.deepEqual([again.strikes, waits(again), parts(again).slice(0, 6)], [[true, true], 0, [100, 100, 100, 85, 72, 100]]);
  const third = await turnsAt(...at(3, 4, 5)); assert.equal(third.ended, 'turn limit 10'); assert.deepEqual([third.strikes, waits(third), parts(third).slice(0, 7)], [[true, true, false], 1, [100, 100, 100, 85, 72, 61, 100]]);
  // Neither its own deadline nor a refusal of the lead says anything of the length, however soon it comes.
  const soon = await turnsAt((_t, n) => (n === 3 ? 3 : 50), { ...early, fail: (_t, n) => { if (n === 3) late(); } }); assert.ok(full(soon).every(Boolean), `${soon.asked}`); assert.deepEqual([soon.strikes, waits(soon)], [[true], 0]);
  const flat = await turnsAt((_t, n) => (n === 3 ? 1 : 50), { ...early, fail: (_t, n) => { if (n === 3) refuse(); } }); assert.ok(full(flat).every(Boolean), `${flat.asked}`); assert.deepEqual([flat.strikes, waits(flat)], [[false], 1]);
  // One that breaks down after 30 s next was short for that reason alone: the ones after it are whole again.
  const mixed = async (kinds, o) => turnsAt((_t, k) => ({ q: 3, s: 30 }[kinds[k - 3]] ?? 50), { ...o, fail: (_t, k) => { if ('qs'.includes(kinds[k - 3] ?? '-')) broke(); } });
  for (const [kinds, o] of [['qs', {}], ['qqs', {}], ['qqqs', early], ['qqqqs', early], ['qsq', {}]]) { const r = await mixed(kinds, { turns: 10, ...o }); assert.equal(r.ended, 'turn limit 10', kinds); assert.ok(parts(r).slice(2 + kinds.length + 1).every((x) => x === 100), `${kinds}: ${parts(r)}`); }
  // Its engine starts again and is away for three minutes, with a lead of 13 blocks right after the first answer or without one: the session is paid and goes on.
  for (const [from, o] of [[0, early], [0, {}], [0, { chan: { snapshotCap: 600_000n, currentCap: 2_400_000n } }], [200, early]]) { const away = await turnsAt((_t, _n, s) => (s >= from && s < from + 180 ? 3 : 50), { ...o, turns: 20, fail: (_t, _n, s) => { if (s >= from && s < from + 180) broke(); } }); assert.equal(away.ended, 'turn limit 20'); assert.ok(away.strikes.length > (o.chan?.snapshotCap === 600_000n ? 5 : 2), `${away.strikes.length}`); assert.ok(parts(away).slice(-14).every((x) => x === 100), `${parts(away)}`); }
  // So with its door shut or our own line down for five minutes: the texts are as they were and the lead stays.
  for (const word of ['https://edge/session/turn → 503 no healthy upstream', 'https://edge/session/turn → 502 <html>', 'fetch failed', 'terminated']) { const shut = await turnsAt((_t, _n, s) => (s >= 200 && s < 500 ? 40 : 50), { ...early, turns: 20, fail: (_t, _n, s) => { if (s >= 200 && s < 500) throw new Error(word); } }); assert.equal(shut.ended, 'turn limit 20', word); assert.ok(full(shut).every(Boolean), `${word}: ${shut.asked}`); assert.ok(shut.strikes.length > 4 && shut.strikes.every((x) => x === false), word); assert.equal(waits(shut), 0, word); }
  // A refusal that has nothing to do with the lead is asked again as well; one of the count of turns never heals.
  const later = await turnsAt((_t, n) => (n > 2 && n < 9 ? 1 : 50), { turns: 10, fail: (_t, n) => { if (n > 2 && n < 9) throw new Error('https://edge/session/turn → 409 {"error":"a turn is still being served"}'); } }); assert.equal(later.ended, 'turn limit 10'); assert.deepEqual(later.strikes, [false, true, true, false, false, false]); assert.ok(full(later).every(Boolean));
  const gone = await turnsAt(() => 50, { turns: 10, fail: (_t, n) => { if (n === 3) throw new Error('https://edge/session/turn → 409 turn index 4, expected 3'); } }); assert.match(gone.ended, /^turn 3 failed: .*turn index/);
  // Every long question comes back at once: after three of them none is that long any more. Every one that is early does, though no word says so: after six the lead goes.
  const least = await turnsAt((t) => (t > 34_000 ? 3 : 50), { ...early, turns: 20, fail: (t) => { if (t > 34_000) broke(); } }); assert.equal(least.ended, 'turn limit 20'); assert.equal(least.strikes.length, 3); assert.ok(parts(least).slice(6).every((x) => x === 85), `${parts(least)}`); assert.equal(waits(least), 0); assert.equal(least.lines.filter((l) => /none is longer than 327\d\d tokens/.test(l)).length, 1, least.lines.join('\n'));
  // One that takes a hundred blocks of lead and no more, and says so only by an error at once: it has answered whole questions, so the lead goes and the length stays.
  let held = promptGn(16_000); const hundred = await turnsAt((t, _n, s) => ((held + promptGn(t)) / 30_000 - (10 + s / 1.7) > 100 ? 3 : 25), { ...early, turns: 30, fail: (t, _n, s) => { if ((held + promptGn(t)) / 30_000 - (10 + s / 1.7) > 100) broke(); held += promptGn(t); } });
  assert.equal(hundred.ended, 'turn limit 30'); assert.equal(hundred.lines.filter((l) => /only when shorter; from here on each waits for the allowance/.test(l)).length, 1, hundred.lines.join('\n')); assert.equal(hundred.lines.filter((l) => /none is longer/.test(l)).length, 0); assert.ok(parts(hundred).slice(-15).every((x) => x === 100), `${parts(hundred)}`);
  // Shorter ones do not help it for good either: then it was the lead after all, and the length is given back.
  const odd = await turnsAt((_t, k) => (k < 13 && k % 2 ? 3 : 50), { ...early, turns: 20, fail: (_t, k) => { if (k < 13 && k % 2) broke(); } }); assert.equal(odd.ended, 'turn limit 20'); assert.deepEqual(odd.lines.filter((l) => /only when shorter/.test(l)).map((l) => l.replace(/^.*from here on /, '').replace(/\d{5}/, 'N')), ['none is longer than N tokens', 'each waits for the allowance']); assert.ok(parts(odd).slice(13).every((x) => x === 100), `${parts(odd)}`);
  // An error that names the allowance is about that, whatever its number.
  const named = await turnsAt((_t, n) => (n === 3 ? 1 : 50), { ...early, fail: (_t, n) => { if (n === 3) throw new Error('https://edge/session/turn → 500 {"error":"Error: 5 blocks ahead of the allowance"}'); } }); assert.equal(named.ended, 'turn limit 10'); assert.deepEqual([named.strikes, waits(named)], [[false], 1]);
  // Three times away for four minutes: every answer starts the ten minutes anew.
  const out = (s) => [200, 800, 1400].some((x) => s >= x && s < x + 240); const thrice = await turnsAt((_t, _n, s) => (out(s) ? 3 : 50), { turns: 40, chan: { snapshotCap: 600_000n, currentCap: 2_400_000n }, fail: (_t, _n, s) => { if (out(s)) broke(); } }); assert.equal(thrice.ended, 'turn limit 40');
  // A miner that gives nothing else ends the session in ten minutes, ever shorter questions and all.
  const silent = await turnsAt((_t, k) => (k > 2 ? 3 : 50), { ...early, fail: (_t, k) => { if (k > 2) broke(); } }); assert.match(silent.ended, /^turn \d+ failed: .*error 500/); assert.equal(waits(silent), 1); assert.ok(silent.asked.every((t) => t >= TURN_POLICY.leastTokens), `${silent.asked}`); assert.ok(silent.seconds > 700 && silent.seconds < 860, `${silent.seconds}`);
  // The wait for the allowance is no part of the ten minutes: with half an hour of lead given up, the next error is only one more.
  const far = await turnsAt((_t, k) => (k > 4 && k < 10 ? 3 : 50), { turns: 10, chan: { snapshotCap: 6_600n, currentCap: 211_961n }, fail: (_t, k) => { if (k > 4 && k < 10) broke(); } }); assert.equal(far.ended, 'turn limit 10'); assert.equal(waits(far), 1); assert.ok(far.seconds > 3000, `${far.seconds}`);
  // Nor are the four minutes each of the questions that ran into its own deadline, with a lead of an hour before them: five of those and a quick one, or two and seven minutes away.
  const hour = { turns: 10, chan: { snapshotCap: 6_600n, currentCap: 211_961n } }; const five = await turnsAt((_t, k) => (k > 2 && k < 8 ? 240 : k === 8 ? 3 : 50), { ...hour, fail: (_t, k) => { if (k > 2 && k < 8) late(); if (k === 8) broke(); } }); assert.equal(five.ended, 'turn limit 10');
  let left = null; const seven = await turnsAt((_t, k) => (k === 3 || k === 4 ? 240 : 50), { ...hour, fail: (_t, k, s) => { if (k === 3 || k === 4) late(); if (k > 4) { left ??= s; if (s < left + 420) throw new Error('fetch failed'); } } }); assert.equal(seven.ended, 'turn limit 10'); assert.equal(waits(seven), 1);
  for (const kind of ['quick', 'away']) { const late3 = await turnsAt((_t, k) => (k > 2 && k < 6 ? 240 : k === 6 ? 3 : 50), { turns: 10, chan: { snapshotCap: 6_600n, currentCap: 211_961n }, fail: (_t, k) => { if (k > 2 && k < 6) late(); if (k === 6) { if (kind === 'quick') broke(); throw new Error('fetch failed'); } } }); assert.equal(late3.ended, 'turn limit 10', kind); }
  // Our own line to the chain is down for five minutes, longer than one look waits for it: the session goes on. For twenty minutes, or when the clock leaves no room for a turn and the settle: it ends, and what is verified is settled.
  const blind = (from, to, o) => { let last = 0; const r = turnsAt(() => 50, { turns: 12, dark: (s) => { last = s; return s >= from && s < to; }, ...o }); return { r, last: () => last }; };
  for (const from of [50, 200]) { const back = await blind(from, from + 300).r; assert.equal(back.ended, 'turn limit 12'); assert.ok(full(back).every(Boolean)); assert.equal(back.strikes.length, 0); assert.equal(back.lines.filter((l) => /the chain gives no answer: RPC HTTP 502/.test(l)).length, 3); }
  for (let from = 100; from < 2000; from += 100) assert.equal((await blind(from, from + 300, hour).r).ended, 'turn limit 10', `down from ${from} s on, while a question waits for the allowance`);
  const cutOff = blind(200, 1400); await assert.rejects(cutOff.r, /RPC HTTP 502/); assert.ok(cutOff.last() > 700 && cutOff.last() < 900, `${cutOff.last()}`);
  const lastCall = blind(200, 1400, { endsAt: 500_000 + TURN_POLICY.settleMs }); await assert.rejects(lastCall.r, /RPC HTTP 502/); assert.ok(lastCall.last() < 500, `${lastCall.last()}`);
  // Slow errors among them do not end it sooner than four of their own would, and those alone end it as before.
  const four = await mixed('ssss', { turns: 10 }); assert.match(four.ended, /error 500/); assert.equal(four.asked.length, 2 + 4); const more = await mixed('qqqsss', { turns: 10 }); assert.equal(more.ended, 'turn limit 10');
  // However it is worded: only a refusal that names the question's length is about that.
  const words = ['409 {"error":"turn index 5 is ahead of the allowance"}', '409 {"error":"would exceed what the channel may settle at close"}', '400 {"error":"aggregate G_n too large for the elapsed blocks"}', '400 {"error":"prompt of 38000 tokens is not covered by the allowance"}', '400 not yet', '425 {"turnIndex":3}'].map((w) => `https://edge/session/turn → ${w}`);
  for (const m of words) { const r = await turnsAt(() => 16, { ...early, fail: (_t, n) => { if (n === 3) throw new Error(m); } }); assert.equal(r.ended, 'turn limit 10', m); assert.deepEqual([r.strikes, waits(r)], [[false], 1], m); assert.ok(full(r).every(Boolean), `${m}: ${r.asked}`); }
  // Refused when it is covered too: asked for ten minutes more, at the third time with other texts. What is no refusal of a question ends the session at once.
  const never = await turnsAt(() => 16, { ...early, fail: (_t, n) => { if (n > 2) throw new Error('https://edge/session/turn → 402 not covered'); } }); assert.match(never.ended, /^turn 3 failed: .*402/); assert.ok(never.strikes.length > 8); assert.deepEqual(never.strikes.map((x, i) => x && i).filter(Boolean), [2, 3]); assert.equal(waits(never), 1); assert.ok(never.seconds > 600 && never.seconds < 1000, `${never.seconds}`);
  for (const [m, waited] of [['https://edge/session/turn → 409 turn index', 1], ['https://edge/session/turn → 409 channel close is in progress', 1], ['https://edge/session/ack → 401 unauthorized', 0], ['receipt signature invalid', 0]]) { const r = await turnsAt(() => 16, { ...early, fail: (_t, n) => { if (n > 2) throw new Error(m); } }); assert.match(r.ended, /^turn 3 failed/, m); assert.equal(waits(r), waited, m); assert.equal(r.strikes.length > 2, /close is in progress/.test(m), m); }
  const dead = await turnsAt(() => 5, { fail: late }); assert.match(dead.ended, /^turn 1 failed: .*deadline exceeded/); assert.equal(dead.strikes.length, TURN_POLICY.turnFaults + 1);
  // Anything else ends the session at once: our own limit, a receipt that does not check, a counted turn.
  for (const text of ['receipt signature invalid', 'https://edge/session/turn → 409 turn index', 'https://edge/session/ack → 401 unauthorized', 'turn tariff exceeds escrow']) assert.equal(turnFault(new Error(text)), null, text);
  for (const [text, fault] of [['turn 13 timed out after 255017ms', 'slow'], ['connection to the node timed out after 30s', null], ['miner turn failed: inference backend busy', 'slow'], ['https://edge/session/turn → 500 {"error":"Error: Inference (openai) error 500"}', 'slow'], ['https://edge/session/turn → 504 gateway time-out', 'slow'], ['https://edge/session/turn → 503 miner session port unavailable', 'away'], ['https://edge/session/turn → 502 <html>', 'away'], ['fetch failed', 'away'], ['terminated', 'away'], ['the session was terminated by the miner', null], ['https://edge/session/turn → 429 slow down', 'refused'], ['https://edge/session/turn → 404 unknown channel', 'refused'], ['https://edge/session/turn → 413 too large', 'size']]) assert.equal(turnFault(new Error(text)), fault, text);
});

test('runExtraTurns: one answer that stays away for 255 s costs that time, not the session (gc-49, 2026-12-28)', async () => {
  const gone = () => { throw new Error('turn 13 timed out after 255017ms'); }; const long = { turns: 40, chan: { snapshotCap: 400_000n, currentCap: 1_600_000n } };
  const once = await turnsAt((_t, n) => (n === 12 ? 255 : 16), { ...long, fail: (_t, n) => { if (n === 12) gone(); } }); assert.equal(once.ended, 'turn limit 40');
  // Four in a row and it is over, as with the miner's own deadline.
  const four = await turnsAt((_t, n) => (n > 11 ? 255 : 16), { ...long, fail: (_t, n) => { if (n > 11) gone(); } }); assert.match(four.ended, /^turn 12 failed: .*timed out after 255017ms/); assert.equal(four.strikes.length, TURN_POLICY.turnFaults + 1);
  // Also while the questions run ahead of the allowance, where the second one turns the lead off.
  const ahead = await turnsAt((_t, n) => (n > 11 ? 255 : 16), { turns: 40, chan: { snapshotCap: 60_000n, currentCap: 240_000n }, fail: (_t, n) => { if (n > 11) gone(); } });
  assert.ok(ahead.lines.some((l) => /from here on each waits for it/.test(l)), ahead.lines.join('\n')); assert.equal(ahead.strikes.length, TURN_POLICY.turnFaults + 1);
});

test('only refusals and lost answers are sent again', () => {
  assert.equal(refusedEarly(new Error('https://e/session/turn → 503 {"error":"miner session port unavailable","retry_after_s":30}')), true);
  assert.equal(refusedEarly(new Error('https://e/session/turn → 500 session inference deadline exceeded')), false);
  assert.equal(refusedEarly(new Error('turn 3 timed out after 255000ms')), false);
  assert.equal(worthResending(new Error('https://e/session/ack → 401 unauthorized')), true);
  assert.equal(worthResending(new Error('turn 0 timed out after 60000ms')), true);
  assert.equal(worthResending(new Error('https://e/session/ack → 400 ack leaf mismatch')), false);
});

const plainRuntime = (o = {}) => ({
  chain: { forceOpen: async (x) => x, forceSettle: async () => 'sent' }, snapshot: async () => ({ block: 1n, channel: channel() }), pause: async () => {},
  info: async () => ({}), open: async () => {}, transport: () => ({ serveTurn: async () => 'r', recordAck: async () => {}, recordCheckpoint: async () => {} }), close: async () => null, ...o
});

test('tuneRuntime: turns are asked for at the open, a force settle is never sent, a new challenge follows a 401', async () => {
  const calls = []; let acks = 0;
  const rt = tuneRuntime(plainRuntime({
    info: async (...a) => { calls.push(['info', ...a]); return {}; },
    transport: () => ({ serveTurn: async () => 'r', recordAck: async () => { if (++acks < 3) throw new Error('https://e/session/ack → 401 unauthorized'); return 'ok'; } })
  }), { maxTurns: 12, sleep: async () => {} });
  assert.equal((await rt.chain.forceOpen({ maxTurns: 1, escrow: 5n })).maxTurns, 12);
  await assert.rejects(rt.chain.forceSettle({}), /force settle is off/);
  await rt.info('id', 'key', 'enclave');
  assert.equal(await rt.transport('id', 'key', 9n).recordAck({}), 'ok');
  assert.equal(calls.length, 3); assert.deepEqual(calls[2], ['info', 'id', 'key', 'enclave']);
});

test('tuneRuntime: a miner between two calibrations is waited for, not refunded', async () => {
  let n = 0; const caps = [null, null, 6500n];
  const rt = tuneRuntime(plainRuntime({ snapshot: async () => ({ block: 1100n, channel: channel({ currentCap: caps[Math.min(n++, 2)] }) }) }), { sleep: async () => {} });
  assert.equal((await rt.snapshot('id')).channel.currentCap, 6500n);
});

test('tuneRuntime: a fresh channel that a lagging node does not have yet is asked for again (2026-12-26, 0x31c5b141)', async () => {
  let n = 0; let t = 0; const clock = { sleep: async (ms) => { t += ms; }, now: () => t };
  const late = tuneRuntime(plainRuntime({ snapshot: async () => ({ block: 1100n, channel: n++ < 3 ? null : channel() }) }), clock);
  assert.equal((await late.snapshot('id')).channel.state, 'Open'); assert.equal(n, 4);
  t = 0;
  const never = tuneRuntime(plainRuntime({ snapshot: async () => ({ block: 1100n, channel: null }) }), clock);
  assert.equal((await never.snapshot('id')).channel, null); assert.ok(t > 180_000 && t < 200_000);
});

test('a miner whose answer to our open took long to land gets as long for the settle (2026-12-26, 0x582ee3f5)', async () => {
  const lines = []; let n = 0; const id = '0x582ee3f51a19766d8423697ceaeeffc938b1f0baedaaef34868283de99f3e77e';
  const states = [{ block: 2_031_060n, channel: null }, { block: 2_031_062n, channel: channel({ state: 'PendingAck', openedAt: 2_031_060n }) }, { block: 2_031_300n, channel: channel({ state: 'PendingAck', openedAt: 2_031_060n }) }, { block: 2_031_594n, channel: channel({ openedAt: 2_031_585n }) }];
  const rt = tuneRuntime(plainRuntime({ snapshot: async () => states[Math.min(n++, 3)] }), { sleep: async () => {}, log: (l) => lines.push(l) });
  rt.chain.forceOpen = tuneRuntime(plainRuntime({ chain: { forceOpen: async () => ({ channelId: Buffer.from(id.slice(2), 'hex'), ackDeadline: 9n }), openChannelWithOffer: async (o) => ({ ...o, channelId: id }), forceSettle: async () => 'sent' } }), { log: (l) => lines.push(l) }).chain.forceOpen;
  await rt.chain.forceOpen({}); assert.ok(lines.includes(`channel ${id} is on the chain`)); assert.equal(openedId(`19:44:58 ${lines[0]}\n20:02:00 turn 0`), id); for (const none of ['', undefined, 'channel null (inspect']) assert.equal(openedId(none), null);
  for (let i = 0; i < 2; i++) assert.equal((await rt.snapshot(id)).landing, 0n); const s = await rt.snapshot(id); assert.equal(s.landing, 523n);
  // Kept for the settle: 784 blocks, where the settle then took 539; at most two fifths of the window, never under closeBlocks.
  assert.equal(closing(523n, 2078n), 784n); assert.equal(closing(2000n, 2078n), 831n); assert.equal(closing(12n, 1200n), TURN_POLICY.closeBlocks); assert.equal(closing(0n, 300n), TURN_POLICY.closeBlocks);
  // 2026-12-28: edge-58 settled 580 blocks after the last turn, and twice not at all in 310: a long window keeps a fifth of itself.
  assert.equal(closing(0n, 3360n), 672n); assert.equal(closing(12n, 3600n), 720n); assert.equal(closing(523n, 3600n), 784n);
  // Twice that window needs no more for it (2026-12-29).
  assert.equal(closing(12n, 7200n), 720n); assert.equal(closing(523n, 7200n), 784n); assert.equal(closing(1200n, 7200n), 1800n); assert.equal(closing(12n, 7200n, { ...TURN_POLICY, closeShare: TURN_POLICY.crowdShare }), 900n);
  const quarter = { ...TURN_POLICY, closeShare: TURN_POLICY.crowdShare }; assert.equal(closing(12n, 3600n, quarter), 900n); assert.equal(closing(523n, 3600n, quarter), 900n); assert.equal(closing(1200n, 3600n, quarter), 1440n);
  const c = channel({ openedAt: 1000n, authoredOpenedAt: 1000n, maxDuration: 2078n, snapshotCap: 31_702n, currentCap: 2_028_936n, escrow: 10n ** 19n }); const ask = (landing, block) => nextTurn({ block, channel: c, aggregateGn: 1_000_000n, turns: 3, estGn: 1_600_000n, maxTurns: 40, landing });
  assert.ok(ask(523n, 2200n).go); assert.match(ask(523n, 2300n).stop, /the window leaves no room/); assert.ok(ask(0n, 2600n).go); assert.match(ask(0n, 2700n).stop, /the window leaves no room/); assert.ok(roomLeft({ channel: c, aggregateGn: 0n, landing: 523n }) < roomLeft({ channel: c, aggregateGn: 0n }));
});

test('a call of ours that no block took is signed again, an offer only while it lasts (2026-12-26, two opens in a row)', async () => {
  const id = `0x${'ab'.repeat(32)}`; const lines = [];
  // ends: how each try ends: 'dead' (its life is over, nothing was paid), 'lost' (nobody knows), or it lands.
  const run = async (call, ends, arg, o = {}) => {
    let dead = null; let sent = 0; const send = async () => { const e = ends[sent++]; dead = e === 'dead' ? { death: 100 + 20 * sent } : null; if (e) throw new Error(`outcome unconfirmed (${e})`); return { channelId: id }; };
    const rt = tuneRuntime(plainRuntime({ chain: { forceOpen: send, openChannelWithOffer: send, forceSettle: send, timeout: send, expireForceOpen: send } }), { notTaken: () => dead, log: (l) => lines.push(l), ...o });
    const r = await rt.chain[call](arg).then(() => 'landed', (e) => e.message); return [r, sent];
  };
  assert.deepEqual(await run('forceOpen', ['dead', 'dead', null], {}), ['landed', 3]); assert.equal(lines.filter((l) => /signed again/.test(l)).length, 2); assert.equal(openedId(lines.at(-1)), id);
  assert.deepEqual(await run('forceOpen', Array(9).fill('dead'), {}), ['outcome unconfirmed (dead)', 6]);
  assert.deepEqual(await run('forceOpen', ['lost', null], {}), ['outcome unconfirmed (lost)', 1], 'it may still land: never a second one');
  assert.deepEqual(await run('forceOpen', ['dead', 'lost', null], {}), ['outcome unconfirmed (lost)', 2]);
  // 2026-12-30: others took the last place while our open was signed again; what lands then is never acknowledged. Refunds need no place.
  {
    const gone = 'the miner has no room on chain (x). No channel was submitted';
    const tried = async (call, { rooms, refused = false, arg = {} }) => {
      let dead = null; let sent = 0; let asked = 0;
      const send = async () => { sent++; dead = { death: 100, refused }; throw new Error('outcome unconfirmed (dead)'); };
      const rt = tuneRuntime(plainRuntime({ chain: { forceOpen: send, openChannelWithOffer: send, forceSettle: send, timeout: send, expireForceOpen: send } }), { notTaken: () => dead, noRoom: async () => { asked++; const r = rooms[Math.min(asked, rooms.length) - 1]; if (r instanceof Error) throw r; return r; }, landTries: 4 });
      return [await rt.chain[call](arg).then(() => 'landed', (e) => e.message), sent, asked];
    };
    assert.deepEqual(await tried('forceOpen', { rooms: [null, gone] }), [gone, 2, 2]);
    // As the SDK hands it on; auto-spend waits for another lane when it reads these words.
    assert.equal(noRoomWords(new Error('force open submission outcome unknown', { cause: new Error('x', { cause: new Error(gone) }) })), gone);
    assert.equal(noRoomWords(new Error('force open submission outcome unknown', { cause: new Error('dead') })), null);
    assert.deepEqual(await tried('openChannelWithOffer', { rooms: [gone], arg: { offer: { expiry: 900n } } }), [gone, 1, 1]);
    assert.deepEqual(await tried('forceOpen', { rooms: [new Error('no answer')] }), ['outcome unconfirmed (dead)', 4, 3], 'a look that fails stops nothing');
    assert.deepEqual(await tried('forceOpen', { rooms: [gone], refused: true }), ['outcome unconfirmed (dead)', 4, 0], 'a refused call may still be alive: "no channel" cannot be said');
    assert.deepEqual(await tried('timeout', { rooms: [gone], arg: id }), ['outcome unconfirmed (dead)', 4, 0]);
  }
  for (const call of ['timeout', 'expireForceOpen']) assert.deepEqual(await run(call, ['dead', null], id), ['landed', 2]);
  // The offer ends at block 150: the first life was over at 120, a second fits (144), a third (164) does not.
  assert.deepEqual(await run('openChannelWithOffer', ['dead', null], { offer: { expiry: 150n } }), ['landed', 2]); assert.equal(openedId(lines.at(-1)), id);
  assert.deepEqual(await run('openChannelWithOffer', ['dead', 'dead', null], { offer: { expiry: 150n } }), ['outcome unconfirmed (dead)', 2]);
  assert.deepEqual(await run('openChannelWithOffer', ['dead', null], { offer: {} }), ['outcome unconfirmed (dead)', 1]);
});

test('runExtraTurns ends sooner when the miner was slow to answer our open', async () => {
  const run = async (landing, policy = {}) => {
    let block = 1000n; let turns = 1; let gn = 0n; const c = channel({ openedAt: 1000n, authoredOpenedAt: 1000n, maxDuration: 2000n, snapshotCap: 30_000n, currentCap: 120_000n, escrow: 10n ** 19n });
    const chatTurn = async (_r, check) => { const r = { gN: 1_300_000n, promptTokens: 30_000n }; check?.(r); block += 40n; turns++; gn += r.gN; return r; };
    const why = await runExtraTurns({ session: { turnsVerified: () => turns, aggregateGn: () => gn }, chatTurn, request: {}, first: { gN: 1_300_000n, promptTokens: 30_000n }, firstTokens: 30_000, firstSeconds: 60, snapshot: async () => ({ block, channel: c, landing }), pause: async (n) => { block += BigInt(Math.ceil(n)); }, basePerTurn: 0n, maxTurns: 90,
      work: { next: () => ({ prompt: 'x', tokens: 30_000 }), done: () => {}, release: () => {} }, now: () => Number(block) * 2000 }, { ...TURN_POLICY, ...policy });
    assert.match(why, /the window leaves no room/); return [Number(block), Number(gn) / 29_700];
  };
  // The same work, 500 blocks less of it after a slow answer; its last question is 900 blocks earlier where the turns are quick enough.
  const pace = { aheadBlocks: 0n }; const [quick, slow] = [await run(0n, pace), await run(500n, pace)]; assert.ok(quick[0] > 2540 && quick[0] <= 2760, String(quick)); assert.ok(slow[0] <= 2250 && slow[0] > 2050, String(slow));
  const [early, less] = [await run(0n), await run(500n)]; assert.deepEqual([early[1], less[1]], [quick[1], slow[1]]); assert.ok(early[0] < quick[0] - 100 && less[0] < slow[0] - 100, `${early} ${less}, ${quick} ${slow}`); assert.ok(quick[1] > 1500 && quick[1] <= 1600 && slow[1] <= 1250, `${quick} ${slow}`);
});

const closingRun = (o) => {
  let t = 0; let block = 2000n;
  const rt = tuneRuntime(plainRuntime({ snapshot: async () => { if (o.blind?.(block)) { block++; throw new Error('RPC HTTP 502'); } const s = o.state(block); return { block: block++, channel: channel({ state: s, openedAt: 1003n }) }; } }),
    { sleep: async (ms) => { t += ms; }, now: () => t, findOutcome: async () => o.found, deliverClose: async (...a) => o.deliver(...a), chainFaultMs: 60_000 });
  return rt.close({ channelId: 'c', aggregateGn: 5n }, 'key', 1900n);
};

test('close: a settlement the miner did not take is handed over again, and the outcome comes from the chain', async () => {
  let handed = 0;
  const r = await closingRun({ state: () => (handed >= 2 ? 'Closed' : 'Open'), found: { method: 'Settled', cooperative: true, aggregateGn: 5n, minerPaid: 85n, burned: 0n, txHash: '0xaa', block: 2050 }, deliver: async () => { handed++; if (handed === 1) throw new Error('https://e/session/close → 502 bad gateway'); return { txHash: '0xaa' }; } });
  assert.deepEqual(r, { channelId: 'c', minerPaid: 85n, burned: 0n, aggregateGn: 5n, cooperative: true, txHash: '0xaa' });
  assert.equal(handed, 2);
});

test('close: the settlement goes to the miner again soon, whatever it answered, and does not fill the log (edge-58, 2026-12-28)', async () => {
  const run = async (answer) => {
    let t = 0; let block = 2000n; const at = []; const lines = [];
    const rt = tuneRuntime(plainRuntime({ snapshot: async () => ({ block: block++, channel: channel({ state: t > 1800_000 ? 'Closed' : 'Open', openedAt: 1003n, maxDuration: 3600n }) }) }),
      { sleep: async (ms) => { t += ms; }, now: () => t, log: (l) => lines.push(l), findOutcome: async () => ({ method: 'Settled', cooperative: true, aggregateGn: 5n, minerPaid: 1n, burned: 0n, txHash: '0xcc' }), deliverClose: async () => { at.push(t); return answer(at.length); } });
    await rt.close({ channelId: 'c', aggregateGn: 5n }, 'key', 1900n); const gaps = at.slice(1).map((x, i) => (x - at[i]) / 1000);
    return { least: Math.min(...gaps), most: Math.max(...gaps), n: at.length, lines: lines.filter((l) => /handed over/.test(l)) };
  };
  const fail = (m) => () => { throw new Error(m); };
  // It works on the settle while a request of ours is with it: one that ran out of time is followed by the next.
  for (const m of ['The operation was aborted due to timeout', 'https://e/session/close → 409 channel close is in progress', 'miner accepted retirement']) { const r = await run(fail(m)); assert.ok(r.least >= 14 && r.most <= 20, `${m}: ${r.least} to ${r.most} s`); assert.ok(r.n > 80 && r.lines.length <= 1 + r.n / 10, `${r.lines.length} lines of ${r.n}`); }
  const busy = await run(fail('https://e/session/close → 503 busy')); assert.ok(busy.least >= 9 && busy.most <= 14, `${busy.least} to ${busy.most} s`);
  const said = await run(() => ({ txHash: '0xcc' })); assert.ok(said.least >= 59 && said.most <= 66, `${said.least} to ${said.most} s`); const none = await run(() => null); assert.ok(none.least >= 14 && none.most <= 20, `${none.least} to ${none.most} s`);
  // Another answer is told at once, the same one with another number in it is not another.
  const mixed = await run((n) => { throw new Error(n < 5 ? `409 channel 0x${n}abc: close is in progress` : '502 bad gateway'); }); assert.match(mixed.lines[0], /handed over \(1\): 409 channel 0x1abc/); assert.match(mixed.lines[1], /handed over \(5\): 502 bad gateway/);
  // One request at a time: nothing goes out while the last one is still open.
  let t = 0; let open = 0; let top = 0; let block = 2000n; const wait = []; const rt = tuneRuntime(plainRuntime({ snapshot: async () => ({ block: block++, channel: channel({ state: t > 600_000 ? 'Closed' : 'Open', openedAt: 1003n, maxDuration: 3600n }) }) }),
    { sleep: async (ms) => { t += ms; while (wait.length && wait[0][0] <= t) wait.shift()[1](); await new Promise((r) => setImmediate(r)); }, now: () => t, findOutcome: async () => ({ method: 'Settled', cooperative: true, aggregateGn: 5n, minerPaid: 1n, burned: 0n, txHash: '0xcc' }),
      deliverClose: async () => { top = Math.max(top, ++open); await new Promise((ok) => wait.push([t + 60_000, ok])); open--; throw new Error('The operation was aborted due to timeout'); } });
  await rt.close({ channelId: 'c', aggregateGn: 5n }, 'key', 1900n); assert.equal(top, 1);
});

test('close: handed over before the allowance holds the work, again every minute whatever the miner says, and at once in the block that covers it (2026-12-28)', async () => {
  const run = async (answer, o = {}) => {
    let t = 0; let reads = 0; const at = []; const lines = []; const told = []; const from = []; const block = () => 1100n + BigInt(Math.floor(t / 2000)); const closed = () => block() >= 1420n; // 6,500 G_n a block since 1,000: 2.6M are held at 1,400
    const rt = tuneRuntime(plainRuntime({ snapshot: async () => { reads++; return { block: block(), channel: channel({ state: closed() ? 'Closed' : 'Open', ...o }) }; } }),
      { sleep: async (ms) => { t += ms; await new Promise((r) => setImmediate(r)); }, now: () => t, log: (l) => lines.push(l), onClose: (b) => told.push(b), findOutcome: async (_id, since) => { from.push(since); return { method: 'Settled', cooperative: true, aggregateGn: 2_600_000n, minerPaid: 1n, burned: 0n, txHash: '0xcc', block: 1420 }; }, deliverClose: async () => { at.push([t, block()]); return answer(); } });
    // The SDK waits until the allowance holds the work; once the turns are over it is told that it does, until the close begins.
    assert.equal((await rt.snapshot('c')).channel.authoredOpenedAt, 1000n); rt.closeNow(); assert.equal((await rt.snapshot('c')).channel.authoredOpenedAt, 0n); assert.equal((await rt.snapshot('c')).channel.openedAt, 1003n);
    const r = await rt.close({ channelId: 'c', aggregateGn: 2_600_000n }, 'key', 1100n); assert.equal(r.txHash, '0xcc'); assert.equal((await rt.snapshot('c')).channel.authoredOpenedAt, 1000n, 'a forced settle waits for its time');
    assert.ok(from[0] > 1410n && from[0] < 1420n, `${from}`); assert.ok(reads < 110, `the chain was read ${reads} times in ${t / 1000} s`); return { at, lines, told };
  };
  const fail = (m) => () => { throw new Error(m); };
  for (const answer of [fail('https://e/session/close → 409 not settleable yet'), fail('The operation was aborted due to timeout'), fail('https://e/session/close → 503 busy'), () => null, () => ({ txHash: null })]) {
    const { at, told, lines } = await run(answer); const early = at.filter(([, b]) => b < 1400n); const gaps = early.slice(1).map(([t], i) => (t - early[i][0]) / 1000);
    assert.equal(at[0][0], 0); assert.ok(early.length >= 9 && early.length <= 10, `${early.length}`); assert.ok(gaps.every((g) => g >= 60 && g <= 72), `${gaps}`); assert.ok(at.some(([, b]) => b >= 1400n && b <= 1401n), 'at once when it is covered'); assert.ok(lines.length < 12);
    assert.deepEqual(told, [{ handed: 1100, covered: 1400 }, { handed: 1100, covered: 1400, settled: 1420 }]);
  }
  // The rate that fell in between counts, as in the pallet.
  assert.equal((await run(() => null, { currentCap: 6250n })).told[0].covered, 1416);
});

test('close: ends with the codes the SDK knows when nothing settles, and rides out a chain that does not answer', async () => {
  await assert.rejects(closingRun({ state: () => 'Open', deliver: async () => null }), (e) => e.code === 'RECONCILIATION_UNKNOWN' && /not finalized within the channel lifetime/.test(e.message));
  await assert.rejects(closingRun({ state: () => 'Closed', found: { method: 'TimedOutRefunded', txHash: '0xbb' }, deliver: async () => null }), (e) => e.code === 'TERMINAL_OUTCOME');
  await assert.rejects(closingRun({ state: () => 'Open', blind: () => true, deliver: async () => null }), (e) => e.code === 'RECONCILIATION_UNKNOWN' && /could not be read/.test(e.message));
  const ok = await closingRun({ state: (b) => (b > 2010n ? 'Closed' : 'Open'), blind: (b) => b > 2002n && b < 2006n, found: { method: 'Settled', cooperative: true, aggregateGn: 5n, minerPaid: 1n, burned: 0n, txHash: '0xcc' }, deliver: async () => null });
  assert.equal(ok.txHash, '0xcc');
});

test('closeDelivery signs with the challenge the miner shows now', async () => {
  const seen = {};
  const deliver = closeDelivery('https://edge.example/', {
    u8aToHex: (v) => `0x${v}`, signSessionRequest: (key, id, method, p, body, challenge) => { Object.assign(seen, { key, id, method, p, challenge }); return { signed: 'yes' }; },
    notifyMinerClose: async (base, claim, headers, _signal, signed) => { seen.base = base; seen.headers = headers; return signed('POST', '/session/close', '{}') && { txHash: '0x1' }; }
  }, { fetchImpl: async () => ({ headers: new Map([['x-flop-session-challenge', 'fresh']]), body: { cancel: async () => {} } }) });
  assert.deepEqual(await deliver({ channelId: 'c' }, 'key', 'enclave'), { txHash: '0x1' });
  assert.deepEqual(seen, { key: 'key', id: 'c', method: 'POST', p: '/session/close', challenge: 'fresh', base: 'https://edge.example', headers: { 'x-flop-session-key': '0xenclave' } });
});

const PROGRAM = new URL('../chain/direct-session.mjs', import.meta.url); const RUNS = fs.existsSync(new URL('./node_modules/@flop-labs/sdk/dist/', PROGRAM));
test('direct-session: takes a window as long as the plan may ask for, and no longer', { skip: !RUNS && 'needs chain/node_modules' }, async () => {
  // A turn limit it does not know ends it right after that, before it reads a key or a chain.
  const says = (seconds, ...more) => new Promise((ok) => execFile(process.execPath, [fileURLToPath(PROGRAM), '--lifetime', String(seconds), '--max-turns', '0', ...more], { env: { ...process.env, FLOP_DATA_DIR: os.tmpdir() } }, (err, out) => ok([err?.code, out.trim()])));
  const wrong = [1, `--lifetime must be 60..${TURN_POLICY.mostWindow} seconds and needs --via force`]; const taken = [1, `--max-turns must be 1..${TURN_POLICY.maxTurns}`];
  assert.deepEqual(await Promise.all([says(TURN_POLICY.mostWindow, '--via', 'force'), says(TURN_POLICY.mostWindow + 1, '--via', 'force'), says(TURN_POLICY.mostWindow)]), [taken, wrong, wrong]);
});

// The whole session on the SDK's own code: its flow, its signatures and its reference miner, with a
// chain whose clock runs only while somebody waits. Needs chain/node_modules (absent in CI).
const SDK = [process.env.FLOP_CHAIN_MODULES, new URL('../chain/node_modules/', import.meta.url).href].filter(Boolean).map((u) => new URL('@flop-labs/sdk/dist/', u.startsWith('file:') ? u : `${pathToFileURL(u).href}/`)).find((u) => fs.existsSync(u));
const load = async () => {
  const at = (f) => import(new URL(f, SDK).href);
  const [{ runDirectSession }, { ChannelSession }, { MinerSessionHost }, { SessionKey, ready }, { channelIdV1 }, { QWEN2_5_7B }] = await Promise.all(['compute-channel/direct-session.js', 'compute-channel/session.js', 'compute-channel/miner-host.js', 'compute-channel/crypto.js', 'compute-channel/transcript.js', 'compute-channel/flop-meter.js'].map(at));
  await ready();
  return { runDirectSession, ChannelSession, MinerSessionHost, SessionKey, channelIdV1, arch: { ...QWEN2_5_7B, nLayer: 40n, dModel: 5120n, nHeads: 40n, nKvHeads: 8n, dHead: 128n, dFfn: 17408n, nVocab: 151936n } };
};
const MINER = '5HVb9WH9CKQZkQs7Ue3jeUCv79y2sfDAj3sR7eFvYhJ6ATSX';
const AGENT = '5DMQF6PjNxdN5aqAteoku7Br23cVuCkr1QPBraHQTMN2BYtR';

// offer: { maxTurns, maxDuration } opens on the miner's signed offer with these terms, else by force with ours.
async function rehearse({ offer = null, texts = 400, failTurn = null, broken = null, barred = null, lostAnswer = null, lostClose = 0, badAcks = [], window = 1200n, limit = null, share = 5, cover = null, endsAt = null, settleTakes = 60_000, closeEarly = true, early = 'proves', reach = null, sendsBack = '409 {"error":"the channel allowance does not hold this turn"}', policy = {}, slower = 1, still = null, blind = 0, cap = 6500n, turns = 16, firstTokens = 9000, turnTokens = 13_000, speed = 17_000 } = {}) {
  const sdk = await load(); const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flop-work-'));
  let clock = 0; const calls = []; const until = (at) => new Promise((ok) => calls.push([at, ok])); // a request of ours that is still open at the miner
  const sleep = async (ms) => { clock += ms; for (const c of calls.splice(0)) { if (c[0] <= clock) c[1](); else calls.push(c); } await new Promise((r) => setImmediate(r)); };
  // still: no blocks between these two moments; blind: so long after the last question no look at the chain succeeds.
  let dark = null; const block = () => 5000n + BigInt(Math.floor((still ? clock - Math.max(0, Math.min(clock, still[1]) - still[0]) : clock) / 1900 / slower));
  const enclave = sdk.SessionKey.generate(); const fill = (n) => new Uint8Array(32).fill(n);
  const identity = { requestedSlug: 'qwen/qwen3-14b', registryModel: 'Qwen3-14B', registryVersion: '1', modelHash: fill(1), measuredRoot: fill(2), decodePolicyHash: fill(3), precision: 1 };
  const advertised = { ...identity, backendModelName: 'qwen3-14b' };
  let twin = null; let finish = null; // the question whose line broke, which the miner still computes
  let ch = null; let host = null; let served = 0; let good = 0; let closes = 0; let settled = null; let acks = 0; const log = []; const handed = []; let refusals = 0; let proof = null; let from = null; let blocks = null;
  const holds = (gn, ahead = 0) => gn <= cap * (block() - ch.authoredOpenedAt + BigInt(ahead)); const sum = () => host.lastCosignedCheckpoint()?.aggregateGn ?? 0n;
  // The miner's side of the close: proved settleTakes after the first hand-over it took, it settles in the first block whose allowance holds the work.
  const land = () => { if (!proof || ch.state !== 'Open' || clock < proof.at || !holds(proof.gn) || block() > ch.openedAt + ch.maxDuration) return; settled = { aggregateGn: proof.gn, minerPaid: 1n, burned: 0n, block: Number(block()) }; ch.state = 'Closed'; };
  const rt = {
    genesisHash: fill(9), agentAddress: AGENT, maxDuration: window, basePerTurn: 1n,
    resolveIdentity: async () => identity, structuredChatOnly: async () => false, minerCalibrated: async () => { assert.equal(offer, null); return true; },
    offers: async () => (offer ? [{ minerSignature: fill(5), offer: { miner: MINER, modelHash: identity.modelHash, precision: 1, enclaveKey: enclave.publicKey, minEscrow: 10n ** 19n, reattestEvery: 1, capacityHint: 1, expiry: block() + 100n, nonce: 77n, feeProfile: 1, ...offer } }] : []),
    chain: {
      openChannelWithOffer: (o) => rt.chain.opened({ ...o, ...o.offer, enclaveKey: undefined }),
      forceOpen: (o) => rt.chain.opened(o),
      opened: async (o) => {
        const { decodeAddress } = await import(new URL('../../../@polkadot/util-crypto/index.js', SDK).href);
        const channelId = sdk.channelIdV1(fill(9), decodeAddress(AGENT), decodeAddress(MINER), o.nonce);
        clock += 20_000;
        ch = { state: 'Open', miner: MINER, agentKey: o.agentKey, enclaveKey: enclave.publicKey, modelHash: o.modelHash, measuredRoot: o.measuredRoot, decodePolicyHash: o.decodePolicyHash, precision: o.precision, escrow: o.escrow, openedAt: block(), maxDuration: o.maxDuration, authoredOpenedAt: block(), snapshotCap: cap, currentCap: 4n * cap, pricePerGn: 2n * 10n ** 10n, maxTurns: o.maxTurns };
        host = new sdk.MinerSessionHost(channelId, enclave, sdk.arch, 1, o.agentKey, () => BigInt(clock), undefined, o.decodePolicyHash, 0n, advertised);
        return { channelId, ackDeadline: block() + 600n };
      },
      timeout: async () => { ch.state = 'Closed'; }, expireForceOpen: async () => {}
    },
    snapshot: async () => { if (dark !== null && clock < dark) throw new Error('RPC HTTP 502'); land(); return { block: block(), channel: { ...ch } }; },
    pause: async () => {}, info: async () => ({ minerAddress: MINER, enclaveKey: enclave.publicKey, isReady: true, modelIdentity: advertised, maxUnackedGn: 0n }),
    open: async () => {}, close: async () => { throw new Error('the SDK\'s own close must not run'); },
    transport: () => ({
      serveTurn: async (input) => {
        assert.ok(good < ch.maxTurns, 'the channel was opened for this many turns');
        if ([failTurn].flat().includes(served++)) { clock += 60_000; throw new Error('https://edge/session/turn → 500 session inference deadline exceeded'); }
        const prompt = JSON.parse(new TextDecoder().decode(input).replace(/^[^{]*/, '')).messages[0].content;
        const promptTokens = BigInt(estTokens(prompt)); if (reach !== null && !holds(sum() + BigInt(promptGn(Number(promptTokens))), reach)) { refusals++; clock += 700; throw new Error(`https://edge/session/turn → ${sendsBack}`); } clock += Math.round(8000 + promptGn(Number(promptTokens)) / speed * 1000); // network, answer, reading
        const issue = /### (?:Issue|Comment on issue) (\d+)/.exec(prompt)[1];
        if (barred !== null && prompt.includes(`Issue ${barred}`)) throw new Error('https://edge/session/turn → 403 <html>Attention Required!</html>');
        const said = (gate = async () => {}) => ({ infer: async () => { await gate(); return { output: new TextEncoder().encode(` ${issue}, "kind": "failure", "note": "settle fails after the lease of the miner ends"}\nEND`), promptTokens, generatedTokens: 60n, finishReason: 'stop', modelIdentity: advertised }; } });
        if (served - 1 === broken) { twin = host.serveTurn(said(() => new Promise((ok) => { finish = ok; })), { input }); throw new TypeError('terminated'); }
        const answer = await host.serveTurn(said(async () => { if (finish) { finish(); finish = null; await twin; } }), { input });
        good++;
        if (served - 1 === lostAnswer) { clock += 220_000; throw new Error(`turn ${lostAnswer} timed out after 255000ms`); }
        return answer;
      },
      recordAck: async (a) => { if (badAcks.includes(acks++)) throw new Error('https://edge/session/ack → 401 unauthorized'); clock += 500; host.recordAck(a); },
      recordCheckpoint: async (c) => { clock += 500; host.recordCheckpoint(c); }
    })
  };
  tuneRuntime(rt, {
    maxTurns: turns, sleep, now: () => clock, log: (l) => log.push(l),
    findOutcome: async (_id, since) => { from = Number(since); return { method: 'Settled', cooperative: true, txHash: '0xsettle', ...settled }; }, onClose: (b) => { blocks = b; },
    deliverClose: async (claim) => {
      if (closes++ < lostClose) throw new Error('https://edge/session/close → 503 busy');
      assert.ok(block() <= ch.openedAt + ch.maxDuration, 'inside the window');
      assert.equal(claim.aggregateGn, sum(), 'the miner holds an acknowledgement for all of it');
      host.buildCooperativePrefixSettlement(claim.claimedMeasuredRoot, claim.agentReceiptSig, claim.payable, null); // throws unless we signed the root it holds
      handed.push([clock, holds(claim.aggregateGn)]);
      if (early === 'refuses' && !holds(claim.aggregateGn)) throw new Error('https://edge/session/close → 409 the channel allowance does not hold this yet');
      proof ??= { at: clock + settleTakes, gn: claim.aggregateGn };
      await until(clock + 60_000); if (ch.state !== 'Closed') throw new Error('The operation was aborted due to timeout');
      return { txHash: '0xsettle' };
    }
  });
  const queue = workQueue(dir);
  queue.add(Array.from({ length: texts }, (_, i) => ({ id: `i${9000 - i}`, issue: 9000 - i, kind: 'issue', at: '2026-12-20T00:00:00Z', by: 'user', state: 'open', title: `Problem ${i}`, text: `The miner on edge ${i} settled nothing. `.repeat(100) })));
  const first = queue.next({ tokens: firstTokens }); const asked = [first.prompt]; let ended = null; let live = null;
  const undo = installExtraTurns(sdk.ChannelSession, async ({ session, chatTurn, request, first: receipt, seconds }) => {
    live = session;
    const done = (job, r, turn) => queue.done(job, { answer: new TextDecoder().decode(r.output), turn });
    done(first, receipt, 0);
    try { ended = await runExtraTurns({ session, chatTurn, request, first: receipt, firstTokens: first.tokens, firstSeconds: seconds, now: () => clock, log: (l) => log.push(l), basePerTurn: 1n, maxTurns: turns, window: limit, endsAt, refusals: () => rt.refusals, snapshot: () => rt.snapshot(), pause: (blocks) => sleep(pauseMs(blocks)), work: { next: (scale, most) => { const j = queue.next({ tokens: Math.round(Math.min(turnTokens, most) / scale) }); if (j) asked.push(j.prompt); return j; }, done, release: (j, why, failed) => queue.release(j, why, { failed }) } }, sharesOf(share, cover, { ...TURN_POLICY, ...policy })); } finally { if (blind) dark = clock + blind; if (closeEarly) rt.closeNow(); }
  }, () => {}, () => clock);
  try {
    const r = await sdk.runDirectSession({ api: null, signer: { address: AGENT }, miner: MINER, model: 'qwen/qwen3-14b', maxFlop: 10n ** 19n, maxTokens: 384, via: offer ? 'offer' : 'force', prompt: first.prompt, maxFeeMultiplierRaw: 0n }, rt);
    const notes = fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    return { r, ended, live, notes, asked, closes, log, ch, clock, blocks: Number(block() - ch.openedAt), queue, handed, refusals, from, close: blocks };
  } finally { undo(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('a session on the SDK itself: a question whose line broke may be computed twice, and what was verified before is settled', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const s = await rehearse({ broken: 4 }); assert.match(s.ended, /^turn 4 failed: RootMismatch/); assert.equal(s.live.turnsVerified(), 4); assert.ok(s.log.some((l) => /turn 4 failed: terminated; asked again/.test(l)));
  assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn()); assert.equal(s.r.settlement.minerPaid, 1n); assert.equal(s.notes.length, 4);
});

test('a session on the SDK itself: a text that is always refused is left out and the others are read', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const s = await rehearse({ barred: 8940 }); assert.match(s.ended, /no room for another turn/); assert.ok(s.live.turnsVerified() >= 9, `${s.live.turnsVerified()} turns`); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn());
  assert.equal(s.asked.filter((p) => p.includes('Issue 8940')).length, 4, 'once ahead of the allowance, three times when it is covered'); assert.ok(s.notes.every((n) => !n.issues.includes(8940)));
});

test('a session on the SDK itself: the window is filled with different texts and settles once', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const s = await rehearse();
  assert.match(s.ended, /no room for another turn/);
  assert.ok(s.live.turnsVerified() >= 9, `${s.live.turnsVerified()} turns`);
  assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn());
  assert.ok(s.r.settlement.aggregateGn > 4_800_000n && s.r.settlement.aggregateGn < 6_200_000n, `${s.r.settlement.aggregateGn} G_n`);
  assert.ok(s.blocks < 1060, `closed after ${s.blocks} of 1200 blocks`);
  assert.equal(s.notes.length, s.live.turnsVerified()); assert.ok(s.notes.every((n) => n.notes.length === 1));
  const read = s.notes.flatMap((n) => n.issues); assert.equal(new Set(read).size, read.length, 'no text is read twice');
  assert.match(s.r.reply, /settle fails after the lease/);
});

test('a session on the SDK itself: a strong miner with 20 turns gets long ones and its whole window (edge-11, 2026-12-23)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const load = sessionLoad({ maxTurns: 20, maxDurationBlocks: 2400, session_gflops: 14886, cap_gflops: 491265, in_progress: 16 }, { blockSeconds: 1.9 });
  const s = await rehearse({ texts: 1400, window: BigInt(load.window), cap: 14_886n, turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.turnTokens, speed: 40_000 });
  assert.ok(s.live.turnsVerified() >= 13 && s.live.turnsVerified() <= 20, `${s.live.turnsVerified()} turns: ${s.ended}`);
  assert.ok(s.r.settlement.aggregateGn > 14_000_000n, `${s.r.settlement.aggregateGn} G_n`); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn());
  assert.ok(s.blocks <= load.window - 120, `closed after ${s.blocks} of ${load.window} blocks`);
  const read = s.notes.flatMap((n) => n.issues); assert.equal(new Set(read).size, read.length, 'no text is read twice');
});

test('a session on the SDK itself: opened on the miner\'s offer it has the offer\'s turns and window, and is done in a shorter one of ours (2026-12-23)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const load = sessionLoad({ maxTurns: 20, maxDurationBlocks: 2400, session_gflops: 14886, cap_gflops: 491265, in_progress: 16 }, { blockSeconds: 1.9 });
  const limit = 1957; const s = await rehearse({ offer: { maxTurns: 20, maxDuration: 2400n }, texts: 1400, limit, cap: 14_886n, turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.turnTokens, speed: 40_000 });
  assert.equal(s.ch.maxTurns, 20); assert.equal(s.ch.maxDuration, 2400n);
  assert.ok(s.live.turnsVerified() >= 13, `${s.live.turnsVerified()} turns: ${s.ended}`); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn());
  assert.ok(s.r.settlement.aggregateGn > 14_000_000n); assert.ok(s.blocks <= limit - 120, `closed after ${s.blocks} blocks of ${limit}`);
});

test('a session on the SDK itself: blocks that come slower than planned end it by the clock, settled before the caller ends us (2026-12-23)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const load = sessionLoad({ maxTurns: 20, maxDurationBlocks: 2400, session_gflops: 14886, cap_gflops: 491265, in_progress: 16 }, { blockSeconds: 1.9 });
  const run = (o) => rehearse({ offer: { maxTurns: 20, maxDuration: 2400n }, texts: 1400, limit: load.window, cap: 14_886n, turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.turnTokens, speed: 40_000, slower: 1.4, ...o });
  const limit = 70 * 60_000; const without = await run({}); const s = await run({ endsAt: limit });
  assert.ok(without.clock > limit, `the case is real: ${Math.round(without.clock / 60_000)} min without the clock`);
  assert.match(s.ended, /the clock leaves no room/); assert.ok(s.clock < limit - 17 * 60_000, `done after ${Math.round(s.clock / 60_000)} min`);
  assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn()); assert.ok(Number(s.r.settlement.aggregateGn) > 0.55 * Number(without.r.settlement.aggregateGn), `${s.r.settlement.aggregateGn} of ${without.r.settlement.aggregateGn}`);
});

test('a session on the SDK itself: a failed later turn, a changed challenge and a lost hand-over still settle what was read', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  // The first two are asked ahead of the allowance; a miner that fails twice in a row there is given time until it holds the turn, and then the usual four tries.
  const s = await rehearse({ failTurn: [4, 5, 6, 7, 8, 9], badAcks: [1, 2], lostClose: 1 });
  assert.match(s.ended, /^turn 4 failed: .*deadline exceeded/); assert.equal(s.log.filter((l) => /blocks ahead of the allowance: .*from here on each waits for it/.test(l)).length, 1, s.log.join('\n')); assert.equal(s.log.filter((l) => /^turn 4 failed: .*asked again/.test(l)).length, 4, s.log.join('\n'));
  assert.equal(s.live.turnsVerified(), 4); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn());
  assert.ok(s.closes >= 2 && s.handed.length === s.closes - 1, `${s.closes}`);
  // One failure costs one turn: the next one is asked in its place.
  const on = await rehearse({ failTurn: 4 });
  assert.match(on.ended, /turn limit 16|no room for another turn/); assert.ok(on.live.turnsVerified() >= 12, `${on.live.turnsVerified()} turns`); assert.equal(on.r.settlement.aggregateGn, on.live.aggregateGn());
  assert.ok(on.log.some((l) => /turn 4 failed: .*asked again/.test(l)));
});

test('a session on the SDK itself: without an offer, 60 turns, twice the listed rate (edge-58, 2026-12-24)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const load = sessionLoad({ maxTurns: 60, maxDurationBlocks: 3600, session_gflops: 63_404, cap_gflops: 2_028_928, in_progress: 32 }, { blockSeconds: 1.7 });
  assert.equal(load.turns, 60); assert.ok(load.gn > 85e6, JSON.stringify(load));
  const s = await rehearse({ texts: 24_000, window: BigInt(load.window), cap: 63_404n, turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.growTokens, speed: 120_000, slower: 1.7 / 1.9 });
  assert.equal(s.ended, 'turn limit 60'); assert.equal(s.ch.maxTurns, 60); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn());
  assert.ok(s.r.settlement.aggregateGn > 90_000_000n, `${s.r.settlement.aggregateGn} G_n`); assert.ok(s.clock < 62 * 60_000, `${Math.round(s.clock / 60_000)} min`);
  const read = s.notes.flatMap((n) => n.issues); assert.equal(new Set(read).size, read.length, 'no text is read twice');
});

test('a session on the SDK itself: six places of a small edge, up to 100 answers (2026-12-28)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const load = sessionLoad({ maxTurns: 100, maxDurationBlocks: 3600, session_gflops: 6 * 8478, cap_gflops: 211_961, in_progress: 9 }, { blockSeconds: 2.1, seconds: 7320 });
  assert.equal(load.turns, 100); assert.equal(load.window, 3600); assert.ok(load.gn > 140e6, JSON.stringify(load));
  const s = await rehearse({ texts: 48_000, window: BigInt(load.window), cap: BigInt(6 * 8478), turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.growTokens, speed: 38_000, slower: 2.1 / 1.9, limit: load.window, share: load.closeShare, endsAt: 125 * 60_000 });
  assert.ok(s.live.turnsVerified() > 80, `${s.live.turnsVerified()} turns: ${s.ended}`); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn()); assert.ok(s.r.settlement.aggregateGn > 138_000_000n, `${s.r.settlement.aggregateGn} G_n`);
  assert.ok(s.blocks <= load.window * 4 / 5 + 40, `closed after ${s.blocks} blocks`); assert.ok(s.clock < 112 * 60_000, `${Math.round(s.clock / 60_000)} min`); const read = s.notes.flatMap((n) => n.issues); assert.equal(new Set(read).size, read.length, 'no text is read twice');
});

test('a session on the SDK itself: answers ahead of the allowance and the settlement handed over at once bring the same work a quarter of an hour sooner (2026-12-28)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const load = sessionLoad({ maxTurns: 100, maxDurationBlocks: 3600, session_gflops: 6 * 8478, cap_gflops: 211_961, in_progress: 9 }, { blockSeconds: 2.1, seconds: 7320 });
  const run = (o) => rehearse({ texts: 48_000, window: BigInt(load.window), cap: BigInt(6 * 8478), turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.growTokens, speed: 60_000, slower: 2.1 / 1.9, limit: load.window, share: load.closeShare, endsAt: 125 * 60_000, settleTakes: 15 * 60_000, ...o });
  const same = (a, b) => assert.ok(Math.abs(Number(a.r.settlement.aggregateGn) / Number(b.r.settlement.aggregateGn) - 1) < 0.02, `${a.r.settlement.aggregateGn} ${b.r.settlement.aggregateGn}`); const min = (s) => s.clock / 60_000;
  const old = await run({ policy: { aheadBlocks: 0n }, closeEarly: false }); assert.ok(old.handed.every(([, held]) => held)); assert.ok(old.close.settled - old.close.covered > 400, JSON.stringify(old.close));
  const s = await run({}); same(s, old); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn()); assert.ok(min(s) < min(old) - 13, `${min(s)} and ${min(old)} min`);
  assert.ok(s.close.handed < s.close.covered - 450 && s.close.settled - s.close.covered <= 2, JSON.stringify(s.close)); assert.ok(s.from >= s.close.settled - 12, `the event is looked for from ${s.from} on, it lies at ${s.close.settled}`);
  // Once a minute it goes to the miner again, and in the block that covers it at the latest a minute after that.
  const gaps = s.handed.slice(1).map(([t], i) => (t - s.handed[i][0]) / 1000); assert.ok(Math.min(...gaps) >= 59 && Math.max(...gaps) < 135, `${gaps}`); assert.ok(s.log.some((l) => /goes to the miner \d+ blocks before the allowance holds the work/.test(l)));
  // A miner that takes nothing before its time: as it was, and it has the settlement in the very block that covers it.
  const no = await run({ early: 'refuses' }); same(no, old); assert.ok(min(no) < min(old) + 1, `${min(no)} min`); const [at] = no.handed.find(([, held]) => held); const before = no.handed.filter(([, held]) => !held); assert.ok(before.length > 10 && at - before.at(-1)[0] < 61_000 && no.log.some((l) => /the allowance holds the work since block/.test(l)));
  // One that answers only 60 blocks ahead: a single question is refused, then each waits for its turn, and nothing is lost. One that says "later" to it is asked four times.
  const strict = await run({ reach: 60 }); assert.equal(strict.refusals, 1); same(strict, old); assert.ok(strict.log.some((l) => /blocks ahead of the allowance: .*409/.test(l))); assert.ok(min(strict) < min(old) + 1);
  const later = await run({ reach: 60, sendsBack: '429 slow down' }); assert.ok(later.refusals <= 4, `${later.refusals}`); same(later, old); assert.ok(later.log.some((l) => /was sent back \d times \d+ blocks ahead/.test(l)) || later.log.some((l) => /blocks ahead of the allowance: .*429/.test(l)), later.log.slice(0, 12).join('\n'));
  const read = strict.notes.flatMap((n) => n.issues); assert.equal(new Set(read).size, read.length, 'no text is read twice');
});

test('a session on the SDK itself: one that settles as soon as the allowance holds its work uses 270 blocks more of the window (2026-12-28)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const m = { maxTurns: 120, maxDurationBlocks: 3600, places: 28, session_gflops: 62_628, cap_gflops: 292_276, in_progress: 12 }; const plan = (early, blockSeconds = 2.1) => sessionLoad(m, { blockSeconds, seconds: 7320, early });
  const run = (load, o) => rehearse({ texts: 52_000, window: BigInt(load.window), cap: 62_628n, turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.growTokens, speed: 75_000, slower: 2.1 / 1.9, limit: load.window, share: load.closeShare, cover: load.coverShare, endsAt: 125 * 60_000, settleTakes: 17 * 60_000, ...o });
  const gn = (s) => Number(s.r.settlement.aggregateGn); const min = (s) => s.clock / 60_000; const [usual, early] = [plan(false), plan(true)];
  const s = await run(early, {}); const before = await run(usual, {}); assert.equal(gn(s), Number(s.live.aggregateGn())); assert.ok(gn(s) > 0.99 * early.gn && gn(s) > 1.08 * gn(before), `${gn(before)} and ${gn(s)} G_n of ${early.gn} planned`);
  assert.ok(s.close.covered - s.ch.authoredOpenedAt.toString() <= 3150 && s.close.covered - s.close.handed > 480 && s.close.settled - s.close.covered <= 2, JSON.stringify(s.close)); assert.ok(min(s) < 113, `${min(s)} min`);
  // A miner that answers nothing ahead of the allowance proves only after it: such a session keeps a fifth of its window, whatever was planned.
  const strict = await run(early, { reach: 60, early: 'refuses' }); assert.ok(Math.abs(gn(strict) / gn(before) - 1) < 0.02, `${gn(strict)} ${gn(before)}`); assert.ok(strict.blocks < 3600 - 100 && min(strict) < 125, `${strict.blocks} blocks, ${min(strict)} min`);
  // Blocks of 2.4 s: the clock covers it twelve minutes before the end.
  const slow = await run(plan(true, 2.4), { slower: 2.4 / 1.9 }); assert.match(slow.ended, /the clock leaves no room/); assert.ok(min(slow) > 110 && min(slow) < 114, `${min(slow)} min`); assert.equal(gn(slow), Number(slow.live.aggregateGn()));
});

test('a session on the SDK itself: a chain that stands still or cannot be read for some minutes costs no more than that time (2026-12-28)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const load = sessionLoad({ maxTurns: 60, maxDurationBlocks: 3600, places: 64, session_gflops: 31_702, cap_gflops: 2_028_936, in_progress: 64 }, { blockSeconds: 2.1, seconds: 7320 }); const min = 60_000;
  const run = (o) => rehearse({ texts: 24_000, window: BigInt(load.window), cap: 31_702n, turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.growTokens, speed: 80_000, slower: 2.1 / 1.9, limit: load.window, share: load.closeShare, cover: load.coverShare, endsAt: 125 * min, settleTakes: 11 * min, ...o }); const gn = (s) => Number(s.r.settlement.aggregateGn);
  const usual = await run({}); assert.ok(gn(usual) > 0.97 * load.gn, `${gn(usual)} of ${load.gn}`);
  // Ten minutes without a block early or late in it: the work still fits before the clock's end, and by the mean pace a twentieth of it was given up.
  for (const from of [10, 40]) { const s = await run({ still: [from * min, (from + 10) * min] }); assert.ok(gn(s) > 0.965 * gn(usual), `${gn(s)} of ${gn(usual)}`); assert.equal(gn(s), Number(s.live.aggregateGn())); assert.ok(s.clock < 125 * min, `${s.clock / min} min`); }
  // The looks fail right after the last question, when the settlement was to go out: made again until one succeeds.
  for (const blind of [15_000, 5 * min]) { const s = await run({ blind }); assert.equal(gn(s), gn(usual)); assert.ok(s.handed.length > 3 && s.clock < usual.clock + min, `${s.handed.length} hand-overs, ${s.clock / min} min`); }
  await assert.rejects(run({ blind: 12 * min }), /on-chain recovery failed/);
});

test('a session on the SDK itself: one place at edge-58 for the whole 3,600 blocks (2026-12-26)', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const load = sessionLoad({ maxTurns: 60, maxDurationBlocks: 3600, session_gflops: 31_702, cap_gflops: 2_028_936, in_progress: 64 }, { blockSeconds: 2.1, seconds: 7320 });
  const long = { texts: 24_000, window: BigInt(load.window), cap: 31_702n, turns: load.turns, firstTokens: load.firstTokens, turnTokens: load.growTokens, speed: 25_000, slower: 2.1 / 1.9, limit: load.window, share: load.closeShare, endsAt: 125 * 60_000 };
  const s = await rehearse(long);
  assert.ok(s.live.turnsVerified() >= 48, `${s.live.turnsVerified()} turns: ${s.ended}`); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn());
  assert.ok(s.r.settlement.aggregateGn > 79_000_000n, `${s.r.settlement.aggregateGn} G_n`); assert.ok(s.blocks <= 2790, `closed after ${s.blocks} blocks`); assert.ok(s.clock < 110 * 60_000, `${Math.round(s.clock / 60_000)} min`);
  const read = s.notes.flatMap((n) => n.issues); assert.equal(new Set(read).size, read.length, 'no text is read twice');
  // Blocks a quarter slower than planned, and an hour in the miner's challenge changes: the clock ends the turns, twenty minutes before we are ended.
  const slow = await rehearse({ ...long, slower: 2.65 / 1.9, badAcks: [40, 41] }); assert.match(slow.ended, /the clock leaves no room/);
  assert.equal(slow.r.settlement.aggregateGn, slow.live.aggregateGn()); assert.ok(slow.clock < 108 * 60_000, `${Math.round(slow.clock / 60_000)} min: ${slow.ended}`); assert.ok(slow.r.settlement.aggregateGn > 74_900_000n, `${slow.r.settlement.aggregateGn} G_n: the last question is cut to the time`);
  // Nine settles in ten take up to 17 minutes. Where the miner proves nothing before the allowance holds the work they all lie behind that: a quarter of an hour was too little.
  const late = (coverMs, early) => rehearse({ ...long, share: 5, slower: 2.34 / 1.9, settleTakes: 17 * 60_000, early, policy: { coverMs } }); const [short, enough, proved] = [await late(15 * 60_000, 'refuses'), await late(TURN_POLICY.coverMs, 'refuses'), await late(TURN_POLICY.coverMs, 'proves')];
  assert.match(enough.ended, /the clock leaves no room/); assert.ok(short.clock > long.endsAt, `the case is real: ${short.clock / 60_000} min`); assert.ok(enough.clock < long.endsAt, `${enough.clock / 60_000} min`);
  assert.equal(proved.r.settlement.aggregateGn, enough.r.settlement.aggregateGn); assert.ok(proved.clock < enough.clock - 15 * 60_000, `${proved.clock / 60_000} min`);
});

test('a session on the SDK itself: a turn the miner served but we never saw is left out, the rest settles in time', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  // deliverClose checks that the miner still holds our acknowledgement for exactly what is claimed.
  const s = await rehearse({ lostAnswer: 8 });
  // The question is asked once more; this miner has counted it and refuses the next one, so what was verified before is settled.
  assert.match(s.ended, /^turn 8 failed: /); assert.ok(s.log.some((l) => /^turn 8 failed: .*timed out.*asked again/.test(l)));
  assert.equal(s.live.turnsVerified(), 8); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn()); assert.ok(s.blocks < 1200);
});

test('a session on the SDK itself: nothing unread left means fewer turns', { skip: !SDK && 'chain/node_modules is not installed' }, async () => {
  const s = await rehearse({ texts: 24 });
  assert.equal(s.ended, 'nothing unread is left');
  assert.ok(s.live.turnsVerified() < 5); assert.equal(s.r.settlement.aggregateGn, s.live.aggregateGn());
});

test('a call every node refused because it did not know the block yet is dead at once and signed again (2026-12-28, 0xf12f7d2b)', async () => {
  const { quickSigner } = await import('../chain/session-runtime.mjs'); let signed = 0; let looks = 0; const tips = [];
  const api = { registry: { createType: (_t, o) => o }, rpc: { chain: { getFinalizedHead: async () => { looks++; return 100; }, getHeader: async (h) => ({ number: { toNumber: () => h ?? 104 }, parentHash: 99 }) } }, at: async () => ({ query: { system: { account: async () => ({ nonce: { toNumber: () => 7 } }) } } }) };
  const world = (answers) => { const quick = quickSigner(api, { address: 'us' }, { sleep: async () => { await new Promise((r) => setImmediate(r)); } });
    const send = async () => { const why = answers[signed]; const tx = { hash: 'h', nonce: { toNumber: () => 7 }, era: { asMortalEra: { death: (at) => at + 32 } }, signAsync: async (_who, o) => { signed++; tips.push(o.tip); }, send: async (cb) => { if (why) throw new Error(why); cb({ status: { isFinalized: true } }); return () => {}; } }; const t = await quick(tx); await t.send(() => {}).catch((e) => { throw Object.assign(new Error('open submission outcome unknown; retain the original intent'), { cause: e }); }); return { channelId: `0x${'cd'.repeat(32)}` }; };
    return { quick, rt: tuneRuntime(plainRuntime({ chain: { forceOpen: send, forceSettle: send } }), { notTaken: () => quick.dead }) }; };
  const behind = '1010: Invalid Transaction: Transaction has an ancient birth block';
  const w = world([behind, '1010: Invalid Transaction: Transaction has a bad signature', null]); assert.equal((await w.rt.chain.forceOpen({})).channelId.length, 66); assert.equal(signed, 3); assert.deepEqual(tips, Array(3).fill(15n * 10n ** 16n), 'the tip was not the reason');
  // Refused because the node still holds the one before it (2026-12-28): the same, it lets go of that one with its next blocks.
  signed = 0; const held = world(['1014: Priority is too low: (Priority(5), Priority(5))', null]); assert.equal((await held.rt.chain.forceOpen({})).channelId.length, 66); assert.equal(signed, 2); assert.equal(tips.at(-1), 15n * 10n ** 16n);
  // Refused because the node's waiting line is full (2026-12-28 16:05 UTC): the same.
  signed = 0; const full = world(['1016: Immediately Dropped: The transaction couldn\'t enter the pool because of the limit', null]); assert.equal((await full.rt.chain.forceOpen({})).channelId.length, 66); assert.equal(signed, 2); assert.equal(tips.at(-1), 15n * 10n ** 16n);
  // Refused for a reason of its own: as before, nobody signs a second one.
  signed = 0; const poor = world(['1010: Invalid Transaction: Inability to pay some fees (e.g. account balance too low)', null]); await assert.rejects(poor.rt.chain.forceOpen({}), /outcome unknown/); assert.equal(signed, 1); assert.equal(poor.quick.dead, null);
  signed = 0; const never = world(Array(9).fill(behind)); await assert.rejects(never.rt.chain.forceOpen({}), /outcome unknown/); assert.equal(signed, 6); assert.ok(looks > 0);
  // Slow answers: the watch has given the first call up and the second is signed when the refusal of the first comes in.
  let head = 100; const late = quickSigner({ ...api, rpc: { ...api.rpc, chain: { getFinalizedHead: async () => head, getHeader: async (h) => ({ number: { toNumber: () => h ?? head }, parentHash: head - 1 }) } } }, { address: 'us' }, { sleep: async () => { head += 40; await new Promise((r) => setImmediate(r)); } });
  let refuse; const tx = (send) => ({ hash: 'h', nonce: { toNumber: () => 7 }, era: { asMortalEra: { death: (at) => at + 32 } }, signAsync: async () => {}, send }); const told = [];
  const one = await late(tx(() => new Promise((_ok, no) => { refuse = no; }))); const sent = one.send((r) => told.push(r.status.type)).catch((e) => e); while (!told.length) await new Promise((r) => setImmediate(r));
  assert.deepEqual(told, ['Invalid']); assert.ok(late.dead.death); await late(tx(async () => () => {})); assert.equal(late.dead, null); refuse(new Error(behind)); assert.match((await sent).message, /ancient birth block/); await new Promise((r) => setImmediate(r)); assert.equal(late.dead, null, 'it says nothing of the second one');
});

test('quickSigner.gone: an opening every node refused was never submitted only when its life is over and its number unused (2026-12-28)', async () => {
  const { quickSigner } = await import('../chain/session-runtime.mjs'); let head = 100; let nonce = 7; let looks = 0; let faults = 0; const tick = () => new Promise((r) => setImmediate(r));
  const api = { registry: { createType: (_t, o) => o }, rpc: { chain: { getFinalizedHead: async () => { looks++; if (faults-- > 0) throw new Error('RPC HTTP 502'); return head; }, getHeader: async (h) => ({ number: { toNumber: () => h ?? head + 2 }, parentHash: head - 1 }) } }, at: async () => ({ query: { system: { account: async () => ({ nonce: { toNumber: () => nonce } }) } } }) };
  const refused = async (a, moves = 0) => { head = 100; nonce = 7; faults = 0; const quick = quickSigner(api, { address: 'us' }, { sleep: async () => { head += moves; await tick(); } }); const t = await quick({ hash: 'h', nonce: { toNumber: () => 7 }, era: { asMortalEra: { death: (at) => at + 32 } }, signAsync: async () => {}, send: async () => { throw new Error('1016: Immediately Dropped'); } });
    await t.send(() => {}).catch(() => {}); await tick(); assert.equal(quick.dead.refused, true); looks = 0; a(quick); const r = await quick.gone(); return [r, looks]; };
  assert.deepEqual(await refused(() => { head = quickDeath; }, 0), [true, 1]); const [r, n] = await refused(() => {}, 5); assert.equal(r, true); assert.ok(n > 4 && n < 12, `${n} looks`);
  assert.deepEqual(await refused(() => { head = quickDeath; nonce = 8; }), [false, 1], 'one of the calls with this number is in a block'); assert.deepEqual(await refused(() => { head = quickDeath; faults = 3; }), [true, 4]);
  assert.deepEqual(await refused(() => {}), [false, 80], 'the chain stands still for four minutes: nobody says that nothing was submitted');
  // The next one was signed at a node ten blocks behind: it is over with the longer life of the two, and a new number starts afresh.
  head = 100; nonce = 7; faults = 0; let own = 7; const quick = quickSigner(api, { address: 'us' }, { sleep: async () => { await tick(); } }); const deaths = [];
  for (const [at, no] of [[110, 7], [100, 7], [100, 8]]) { head = at; own = no; const t = await quick({ hash: 'h', nonce: { toNumber: () => own }, era: { asMortalEra: { death: (b) => b + 32 } }, signAsync: async () => {}, send: async () => { throw new Error('1016: Immediately Dropped'); } }); await t.send(() => {}).catch(() => {}); await tick(); deaths.push(quick.dead.death); }
  assert.equal(deaths[1], deaths[0]); assert.equal(deaths[2], deaths[0] - 10);
});
const quickDeath = 200;

test('quickSigner: our calls carry a tip and die before the offer does (2026-12-23, 1.17 FLOP lost)', async () => {
  const { quickSigner } = await import('../chain/session-runtime.mjs'); const F = 10n ** 18n;
  const world = ({ usedAt = Infinity, finalizedAt = Infinity, lagging = null } = {}) => {
    const w = { best: 100, signed: null, sent: 0, stopped: 0, reports: [] }; const num = (n) => ({ number: { toNumber: () => n }, parentHash: n - 1 });
    w.api = { registry: { createType: (_t, o) => o }, rpc: { chain: { getFinalizedHead: async () => w.best - 4, getHeader: async (h) => num(h ?? (lagging?.shift() ?? w.best)) } },
      at: async (h) => ({ query: { system: { account: async (who) => ({ nonce: { toNumber: () => { assert.equal(who, 'us'); return h >= usedAt ? 8 : 7; } } }) } } }) };
    // As over HTTPS: the send is answered with the first status, which is the final one.
    w.tx = { hash: 'h', nonce: { toNumber: () => 7 }, era: { asMortalEra: { death: (at) => at + 32 } }, signAsync: async (who, o) => { w.signed = o; }, send: (cb) => { w.sent++; return new Promise((r) => { w.land = () => { cb({ status: { isFinalized: true } }); r(() => { w.stopped++; }); }; }); } };
    w.sleep = async () => { w.best += 3; if (w.best - 4 >= finalizedAt) w.land(); await new Promise((r) => setImmediate(r)); };
    w.quick = quickSigner(w.api, { address: 'us' }, { sleep: w.sleep }); return w;
  };
  const lost = world(); const gone = []; lost.api._rpcCore = { provider: { forget: (hex) => gone.push(hex) } }; lost.tx.toHex = () => '0xaa'; const tx = await lost.quick(lost.tx); assert.deepEqual(lost.signed, { era: { current: 96, period: 32 }, blockHash: 96, tip: F * 15n / 100n }, 'signed on the finalized block');
  const end = await new Promise((r) => { tx.send(r); }); assert.equal(end.status.type, 'Invalid'); assert.equal(end.status.isInvalid, true);
  await new Promise((r) => setImmediate(r)); assert.deepEqual(gone, ['0xaa'], 'the provider looks for it no longer'); assert.equal(lost.quick.dead.death, 128); assert.ok(lost.best - 4 >= 128, 'only once the finalized chain is past its life'); assert.equal(lost.sent, 1);
  // Signed again: the same nonce (a node may still count the dead call), and from the third on a higher tip.
  for (const tip of [15n, 30n, 30n, 30n]) { const t = await lost.quick(lost.tx); assert.equal(lost.signed.nonce, 7); assert.equal(lost.signed.tip, F * tip / 100n); await new Promise((r) => { t.send(r); }); assert.equal(lost.quick.dead.nonce, 7); }
  // One that got in: the next begins with the lowest tip again.
  { const w = world(); const lose = async () => { const t = await w.quick({ ...w.tx }); await new Promise((r) => { t.send(r); }); }; for (let i = 0; i < 3; i++) await lose(); assert.equal(w.signed.tip, F * 30n / 100n);
    const t = await w.quick({ ...w.tx }); assert.equal(w.signed.tip, F * 30n / 100n); const seen = []; t.send((r) => seen.push(r.status)); w.land(); await new Promise((r) => setImmediate(r)); assert.deepEqual(seen, [{ isFinalized: true }]); await lose(); assert.equal(w.signed.tip, F * 15n / 100n); assert.equal(w.signed.nonce, undefined, 'the next nonce is the chain\'s'); }
  // The node gives no answer while the next one is signed: the old call is as dead as before.
  { const w = world(); const t = await w.quick({ ...w.tx }); await new Promise((r) => { t.send(r); }); const was = w.quick.dead; assert.equal(was.death, 128); const { getHeader } = w.api.rpc.chain; w.api.rpc.chain.getHeader = async () => { throw new Error('503 Service Unavailable'); };
    await assert.rejects(w.quick({ ...w.tx }), /503/); assert.equal(w.quick.dead, was); w.api.rpc.chain.getHeader = getHeader; await w.quick({ ...w.tx }); assert.equal(w.quick.dead, null); assert.equal(w.signed.nonce, 7); }
  // A session signs on the block 8 before the best one for 16 (2026-12-28): over 8 blocks after it, and a node that is 8 behind knows the one it was signed on. One tip for all of them.
  { const w = world(); w.api.rpc.chain.getBlockHash = async (n) => n; w.tx.era = { asMortalEra: { death: (at) => at + 16 } }; const quick = quickSigner(w.api, { address: 'us' }, { era: 16, life: 8, sameTip: Infinity, sleep: w.sleep });
    for (let i = 0; i < 7; i++) { const top = w.best; const t = await quick({ ...w.tx }); assert.deepEqual(w.signed, { era: { current: top - 8, period: 16 }, blockHash: top - 8, tip: F * 15n / 100n, ...(i ? { nonce: 7 } : {}) }); await new Promise((r) => { t.send(r); }); assert.equal(quick.dead.death, top + 8); assert.ok(w.best - 4 >= top + 8 && w.best - 4 < top + 11, 'known within three blocks'); } }
  // 2026-12-25, 0xbeb5fff4: a node 40 blocks behind answered one look; the life still starts at the block signed on.
  for (const lagging of [[60], [100, 60], [100, 100, 60, 60]]) {
    const w = world({ lagging }); const t = await w.quick(w.tx); assert.equal(w.signed.era.current, 96); await new Promise((r) => { t.send(r); });
    assert.equal(w.quick.dead.death, 128); assert.ok(w.best - 4 >= 128, 'not called dead while it can still be included');
  }
  // Included: the watch brings the outcome, nothing is called dead, even when it lands in its last block.
  for (const o of [{ finalizedAt: 110 }, { usedAt: 125, finalizedAt: 140 }]) {
    const w = world(o); const t = await w.quick(w.tx); const seen = []; const stop = t.send((r) => seen.push(r.status)); for (let i = 0; i < 40 && !seen.length; i++) { w.best < 160 && o.usedAt && await w.sleep(); await new Promise((r) => setImmediate(r)); }
    assert.deepEqual(seen, [{ isFinalized: true }]); assert.equal(w.quick.dead, null); (await stop)(); assert.equal(w.stopped, 1);
  }
});

test('the second model: a question of 117,500 tokens counts what the settled ones there count (2026-12-31)', async () => {
  const { turnsFor, promptGn, tokensFor, sharesOf, DEEP_MODEL, DEEP_TURNS, TURN_POLICY } = await import('../chain/multi-turn.mjs');
  assert.equal(turnsFor(DEEP_MODEL), DEEP_TURNS); assert.equal(turnsFor('qwen/qwen3-14b'), TURN_POLICY); assert.equal(sharesOf(5, 8, DEEP_TURNS).mostTokens, 117_500);
  // The SDK's reference work with 300 answer tokens.
  for (const [tokens, gn] of [[16_000, 563_253], [60_000, 2_156_610], [118_000, 4_415_683]]) assert.ok(Math.abs(promptGn(tokens, DEEP_TURNS) / gn - 1) < 0.02, `${tokens}: ${promptGn(tokens, DEEP_TURNS)}`);
  assert.ok(Math.abs(tokensFor(promptGn(100_000, DEEP_TURNS), DEEP_TURNS) - 100_000) < 3); assert.ok(Math.abs(promptGn(117_500, DEEP_TURNS) / (373_997_942 / 85) - 1) < 0.01);
});

test('a model with two decode policies: the pinned one, as long as the registry holds it (2026-12-31)', async () => {
  const { pinnedIdentity } = await import('../chain/session-runtime.mjs'); const { DEEP_PIN, DEEP_MODEL } = await import('../chain/multi-turn.mjs'); const { computeChannel } = await import('../chain/node_modules/@flop-labs/sdk/dist/index.js');
  const some = (v) => ({ isSome: v !== null, unwrap: () => v }); const hex = (h) => ({ toHex: () => h }); const asked = [];
  const api = (o = {}) => { const w = { status: 'Verified', policies: [`0x40${'e6'.repeat(31)}`, DEEP_PIN.policy], precisions: ['BF16'], root: DEEP_PIN.modelHash, ...o };
    return { rpc: { chain: { getFinalizedHead: async () => 'final' } }, at: async (h) => { asked.push(h); return { query: { modelRegistry: { models: async (m) => some(m === DEEP_PIN.modelHash ? { status: w.status, modelName: `0x${Buffer.from('deepseek-ai/DeepSeek-V4.1-Flash-1017').toString('hex')}`, version: '1', supportedPrecisions: w.precisions } : null),
      allowedDecodePolicies: async () => some(w.policies.map(hex)), measuredRoots: async (m, p) => some(p === 'BF16' && w.root ? hex(w.root) : null) } } }; } }; };
  const id = await pinnedIdentity(api(), DEEP_MODEL, DEEP_PIN, computeChannel); const back = (u) => `0x${Buffer.from(u).toString('hex')}`;
  assert.deepEqual([id.requestedSlug, id.registryModel, id.registryVersion, back(id.modelHash), back(id.measuredRoot), back(id.decodePolicyHash), id.precision], [DEEP_MODEL, 'deepseek-ai/DeepSeek-V4.1-Flash-1017', '1', DEEP_PIN.modelHash, DEEP_PIN.modelHash, DEEP_PIN.policy, computeChannel.modelPrecisionCode('BF16')]);
  assert.deepEqual(asked, ['final']);
  for (const o of [{ status: 'Pending' }, { policies: [`0x40${'e6'.repeat(31)}`] }, { precisions: ['BF16', 'FP16'] }, { root: null }]) await assert.rejects(pinnedIdentity(api(o), DEEP_MODEL, DEEP_PIN, computeChannel), /No channel was submitted/);
});
