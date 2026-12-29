import test from 'node:test';
import assert from 'node:assert/strict';

import { claimPlan, agentClaimMessage, wrapBytes, isSignatureRefusal, claimedToday } from '../chain/faucet-lib.mjs';

const TESTNET = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

test('claimPlan: testnet limits with agent.claimPath use the signed agent claim', () => {
  const p = claimPlan({ faucet: { status: 'open', anonymous: { grantFlop: 25 }, agent: { grantFlop: 10, claimPath: '/v1/testnet/agent-claims' } } });
  assert.deepEqual(p, { mode: 'agent-claim', path: '/v1/testnet/agent-claims', ready: true, status: 'open', grant: 10 });
});

test('claimPlan: low_balance is not ready; devnet limits without claimPath fall back to /fund', () => {
  assert.equal(claimPlan({ faucet: { status: 'low_balance', agent: { claimPath: '/x' } } }).ready, false);
  const d = claimPlan({ faucet: { anonymous: { grantFlop: 25 } } });
  assert.deepEqual([d.mode, d.path, d.ready, d.grant], ['fund', '/fund', true, 25]);
  assert.equal(claimPlan(null).mode, 'fund');
});

test('agentClaimMessage: v1 format with the nonce as a string', () => {
  assert.equal(agentClaimMessage(TESTNET, '5Abc', 1795590859489), `flop-faucet-agent/v1|${TESTNET}|5Abc|1795590859489`);
  assert.equal(wrapBytes('m'), '<Bytes>m</Bytes>');
});

test('isSignatureRefusal: only a 401 bad-signature refusal allows the next signing form', () => {
  assert.equal(isSignatureRefusal(401, { reason: 'claim_signature_invalid' }), true);
  assert.equal(isSignatureRefusal(401, { error: 'Sign the D10 versioned claim with the recipient key' }), true);
  assert.equal(isSignatureRefusal(429, { reason: 'ip_cooldown' }), false);
  assert.equal(isSignatureRefusal(200, {}), false);
});

test('claimedToday: accepted or unknown today blocks a second claim; refusals and other days do not', () => {
  const now = new Date('2026-11-25T12:00:00Z');
  const base = { agent: 'scout', genesis: TESTNET };
  assert.equal(claimedToday([{ ...base, at: '2026-11-25T07:00:00Z', outcome: 'unknown' }], { ...base, now }), true);
  assert.equal(claimedToday([{ ...base, at: '2026-11-25T07:00:00Z', outcome: 'refused' }], { ...base, now }), false);
  assert.equal(claimedToday([{ ...base, at: '2026-11-24T23:00:00Z', outcome: 'accepted' }], { ...base, now }), false);
  assert.equal(claimedToday([{ ...base, agent: 'scribe', at: '2026-11-25T07:00:00Z', outcome: 'accepted' }], { ...base, now }), false);
});

test('capWaitMs: waits for a near reset of the daily cap, not for a far one or an open faucet', async () => {
  const { capWaitMs } = await import('../chain/faucet-lib.mjs');
  const now = Date.parse('2026-11-28T14:00:00Z');
  const capped = (at) => ({ faucet: { status: 'daily_cap_reached', dailyCap: { nextFreeAt: at } } });
  assert.equal(capWaitMs(capped('2026-11-28T14:35:51.852Z'), now), 35 * 60_000 + 51_852 + 5_000);
  assert.equal(capWaitMs(capped('2026-11-28T16:00:00Z'), now), null);
  assert.equal(capWaitMs(capped('2026-11-28T13:59:00Z'), now), 60_000, 'a passed reset still waits a minute');
  assert.equal(capWaitMs(capped(undefined), now), null);
  assert.equal(capWaitMs({ faucet: { status: 'open' } }, now), null);
});

test('busyRetrySeconds: only faucet_busy retries, never sooner than retryAfterSeconds', async () => {
  const { busyRetrySeconds } = await import('../chain/faucet-lib.mjs');
  assert.equal(busyRetrySeconds(503, { reason: 'faucet_busy', action: 'retry_later', retryAfterSeconds: 60 }), 60);
  assert.equal(busyRetrySeconds(503, { action: 'retry_later', retryAfterSeconds: 5 }), 60);
  assert.equal(busyRetrySeconds(503, { reason: 'faucet_busy', retryAfterSeconds: 9999 }), 9999, 'a long pause is kept in full');
  assert.equal(busyRetrySeconds(429, { reason: 'address_cooldown', retryAfterSeconds: 86289 }), null);
  assert.equal(busyRetrySeconds(200, { txHash: '0x1' }), null);
  assert.equal(busyRetrySeconds(503, null), 60);
  assert.equal(busyRetrySeconds(503, { error: 'Faucet busy; retry with the same nonce' }), 60);
  assert.equal(busyRetrySeconds(502, { raw: '<html>Bad gateway</html>' }), 60);
  assert.equal(busyRetrySeconds(504, { raw: '' }), 60);
  assert.equal(busyRetrySeconds(500, { error: 'boom' }), null);
  assert.equal(busyRetrySeconds(403, { reason: 'agent_spend_missing', error: 'retry later' }), null);
  // 2026-12-26, HTTP 503 word for word: the queue in front of the faucet was full; its own pause is kept.
  const edge = { success: false, reason: 'faucet_busy', action: 'retry_later', retryAfterSeconds: 25, queue: 'busy', error: 'Claim capacity full. This attempt was not forwarded.' };
  assert.equal(busyRetrySeconds(503, edge), 26, 'never earlier than the faucet asks');
  assert.equal(busyRetrySeconds(503, { ...edge, retryAfterSeconds: 90 }), 91);
  assert.equal(busyRetrySeconds(503, { ...edge, retryAfterSeconds: 1 }), 20);
  assert.equal(busyRetrySeconds(503, { ...edge, retryAfterSeconds: undefined }), 60);
  assert.equal(busyRetrySeconds(503, { ...edge, queue: 'full' }), 60, 'any other queue keeps the minute');
  // 2026-12-26 08:06 UTC, Scribe: taken in, then the receipt's page answered 502. Same nonce, in a minute.
  const { nextClaimNonce } = await import('../chain/faucet-lib.mjs'); const lost = { status: 'pending', lastStatus: 502 };
  assert.equal(busyRetrySeconds(202, lost), 60); assert.equal(nextClaimNonce('5', lost.reason, 10, lost.queue), '5');
  assert.equal(busyRetrySeconds(202, { status: 'pending', lastStatus: 429 }), 300, 'too many looks: five minutes');
  for (const lastStatus of [202, 401, 404, 520, null]) assert.equal(busyRetrySeconds(202, { status: 'pending', lastStatus }), 60, `the last look at the receipt: ${lastStatus}`);
  assert.equal(busyRetrySeconds(502, { reason: 'transfer_failed' }), null, 'final, not repeated');
});

test('nextClaimNonce: a definite unpaid refusal signs a higher nonce, an unknown outcome keeps it', async () => {
  const { nextClaimNonce, busyRetrySeconds } = await import('../chain/faucet-lib.mjs');
  const now = 1796212800000;
  // The exact body both agents got on 2026-12-02 (HTTP 503), about 700 times for one nonce.
  const full = { success: false, reason: 'faucet_busy', error: 'The claim queue is full. This attempt did not reach the faucet.' };
  assert.equal(busyRetrySeconds(503, full), 60, 'still paced at the 60 s floor');
  assert.equal(nextClaimNonce('1796072406699', full.reason, now), String(now));
  assert.equal(nextClaimNonce('1796072406699', 'transfer_failed', now), String(now));
  assert.equal(nextClaimNonce(String(now + 5), 'faucet_busy', now), String(now + 6), 'always above the previous nonce');
  // Unknown outcomes keep the nonce: bare 503 text (no reason), gateway error, held signing, caps.
  assert.equal(nextClaimNonce('1796072406699', 'transfer_preparation_failed', now), String(now), 'final in the official client as well');
  for (const reason of [undefined, null, 'signing_held', 'indexer_unavailable', 'daily_cap', 'ip_cooldown']) {
    assert.equal(nextClaimNonce('1796072406699', reason, now), '1796072406699', String(reason));
  }
  assert.ok(nextClaimNonce('1796072406699', 'faucet_busy').length <= 19, 'canonical decimal, up to 19 digits');
});

test('claimGate: the 24 h rest counts from the answer, cooldowns are waited out, unfinished claims re-checked', async () => {
  const { claimGate } = await import('../chain/faucet-lib.mjs');
  const now = Date.parse('2026-11-28T20:00:00Z');
  // The 11-28 bug: first sent 11-25, paid 11-28 19:00; a new claim at 20:00 must rest.
  const paid = { at: '2026-11-25T13:36:33Z', doneAt: '2026-11-28T19:00:13Z', nonce: '1', result: 'funded' };
  assert.deepEqual(claimGate(paid, now), { action: 'rest', until: '2026-11-29T19:00:13.000Z' });
  assert.equal(claimGate(paid, Date.parse('2026-11-29T19:00:14Z')).action, 'new');
  assert.equal(claimGate({ at: '2026-11-28T10:00:00Z', result: 'refused' }, now).action, 'rest', 'old states without doneAt fall back to at');
  assert.deepEqual(claimGate({ nonce: '7', result: 'sent', retryAt: '2026-11-29T06:00:00Z' }, now), { action: 'wait', until: '2026-11-29T06:00:00Z' });
  assert.deepEqual(claimGate({ nonce: '7', result: 'sent', retryAt: '2026-11-28T19:00:00Z' }, now), { action: 'recheck', nonce: '7' });
  assert.deepEqual(claimGate({ nonce: '7', result: 'sent' }, now), { action: 'recheck', nonce: '7' });
  assert.deepEqual(claimGate(undefined, now), { action: 'new' });
});

test('retryAtFor: a cooldown or the pause of a 5xx sets the next try; other answers do not', async () => {
  const { retryAtFor } = await import('../chain/faucet-lib.mjs');
  const now = Date.parse('2026-11-29T06:01:33Z');
  assert.equal(retryAtFor(429, { reason: 'ip_cooldown', retryAfterSeconds: 43488 }, now), '2026-11-29T18:06:21.000Z');
  assert.equal(retryAtFor(503, { reason: 'faucet_busy', retryAfterSeconds: 900 }, now), '2026-11-29T06:16:33.000Z', 'a pause longer than the run goes on in the next one');
  assert.equal(retryAtFor(503, { reason: 'faucet_busy' }, now), null); assert.equal(retryAtFor(403, { reason: 'agent_spend_missing', retryAfterSeconds: 900 }, now), null); assert.equal(retryAtFor(null, {}, now), null);
  assert.equal(retryAtFor(429, {}, now), null);
  // llms.txt: the wallet's own limit names its time in details.nextEligibleAt, the shared one in nextFreeAt.
  assert.equal(retryAtFor(429, { reason: 'agent_daily_cap', details: { nextEligibleAt: '2026-11-29T20:00:00Z' } }, now), '2026-11-29T20:00:00.000Z');
  assert.equal(retryAtFor(429, { reason: 'daily_cap', retryAfterSeconds: 60, details: { nextFreeAt: '2026-11-29T07:00:00Z' } }, now), '2026-11-29T07:00:00.000Z', 'the later of the two');
  assert.equal(retryAtFor(429, { reason: 'agent_daily_cap', details: { nextEligibleAt: 'soon' } }, now), null);
  for (const body of [{ retryAfterSeconds: 1e13 }, { details: { nextFreeAt: '2099-01-01T00:00:00Z' } }]) assert.equal(retryAtFor(429, { reason: 'daily_cap', ...body }, now), new Date(now + 24 * 3600_000).toISOString(), 'a day at most');
});

// What the faucet and our own files said on 2026-12-25 and 26: amounts, times and escrow are real.
const FLOP = 1e18;
// Copied from GET /limits, 2026-12-26 15:47 UTC (the fields we read, where the faucet puts them).
const LIMITS = JSON.parse('{"network":"testnet","faucet":{"status":"open","agent":{"minimumRefillSpendFlop":"0.425","grantFlop":5,"claimPath":"/v1/testnet/agent-claims","refillFlop":10,"rolling24HourCapFlop":100,"refillSpendMultiplier":2},"perClient":{"ipGrantsPerDay":3,"ipRangeGrantsPerDay":20,"ipCooldownSeconds":10}},"signingHeld":false}');
const paidRow = (at, agent, amount) => JSON.stringify({ at, agent, result: 'funded', body: `{"success":true,"amount":${amount},"tier":"agent","txHash":"0x12","rewardGuidance":"Spend Testnet FL` });
const settledRow = (at, agent, escrow, free) => JSON.stringify({ at, agent, event: 'settled', maxFlop: String(escrow * FLOP), minerPaid: String(escrow * 0.85 * FLOP), freeAfter: String(free * FLOP) });

test('earlyRefill: a spent grant is asked for again the same day, inside the limits /limits publishes', async () => {
  const { earlyRefill, refillRules, fundedGrants, claimGate } = await import('../chain/faucet-lib.mjs');
  const rules = refillRules(LIMITS);
  assert.deepEqual(rules, { cap: 100, times: 2, least: 10, minPaid: 0.425, ipDay: 3 });
  assert.equal(refillRules({ faucet: { ...LIMITS.faucet, perClient: {} } }), null, 'a rule that is not published any more');
  const log = [paidRow('2026-12-25T01:01:04.723Z', 'scout', 18), paidRow('2026-12-25T07:49:43.114Z', 'scribe', 100), 'junk', '{"at":"2026-12-25T09:00:00Z","agent":"scout","result":"sent"}', ''].join('\r\n');
  assert.deepEqual(fundedGrants(log).map((g) => [g.agent, g.amount]), [['scout', 18], ['scribe', 100]], 'the amount is read out of an answer cut short');
  const sessions = [settledRow('2026-12-25T00:30:00Z', 'scout', 9, 1), settledRow('2026-12-25T04:00:00Z', 'scout', 7.75, 9.5), settledRow('2026-12-25T06:00:00Z', 'scout', 7.75, 1.57), settledRow('2026-12-25T07:00:00Z', 'scribe', 6, 0.5)].join('\n');
  const at = (t, over = {}) => earlyRefill({ log, sessions, agent: 'scout', rules, now: Date.parse(t), ...over });
  const yes = at('2026-12-25T08:00:00Z');
  assert.equal(yes.ok, true); assert.equal(yes.pays, 31, 'twice 15.5, what was settled before the grant is not in it');
  const paid = { result: 'funded', doneAt: '2026-12-25T01:01:04.720Z', nonce: '1' };
  assert.equal(claimGate(paid, Date.parse('2026-12-25T08:00:00Z'), undefined, null, yes).action, 'new');
  assert.equal(claimGate(paid, Date.parse('2026-12-25T08:00:00Z'), undefined, null, { ok: false }).action, 'rest');
  assert.equal(claimGate({ ...paid, result: 'refused', reason: 'x' }, Date.parse('2026-12-25T08:00:00Z'), undefined, null, yes).action, 'rest', 'a refusal keeps its rest');
  // With 9.5 FLOP still there a refill of 15 is not worth a place; 40 is.
  const half = sessions.split('\n').slice(0, 2).join('\n');
  assert.equal(at('2026-12-25T05:00:00Z', { sessions: half }).ok, false);
  const big = [settledRow('2026-12-25T04:00:00Z', 'scout', 20, 30)].join('\n');
  assert.equal(at('2026-12-25T05:00:00Z', { sessions: big }).ok, true);
  assert.equal(at('2026-12-25T08:00:00Z', { sessions: '' }).ok, false, 'nothing settled since the grant');
  assert.equal(at('2026-12-25T08:00:00Z', { sessions: JSON.stringify({ at: '2026-12-25T06:00:00Z', agent: 'scout', event: 'settled', maxFlop: String(9 * FLOP), minerPaid: null, freeAfter: '0' }) }).ok, false, 'a forced settlement is no spend yet');
  assert.equal(at('2026-12-25T08:00:00Z', { rules: null }).ok, false);
  assert.equal(at('2026-12-25T08:00:00Z', { log: '' }).ok, false);
  assert.equal(at('2026-12-25T08:00:00Z', { log: log.replace('"amount\\":18,', '') }).ok, false, 'an unknown amount could be the whole 100');
});

test('spentSince: a channel opened before the grant does not count for the next one (Scout, 44 FLOP on 2026-12-29)', async () => {
  const { spentSince, earlyRefill, refillRules } = await import('../chain/faucet-lib.mjs'); const FL = (x) => String(Math.round(x * 1000)) + '0'.repeat(15);
  const start = (at, x) => ({ at, agent: 'scout', event: 'start', maxFlop: FL(x) }); const end = (at, x, channelId, o = {}) => ({ at, agent: 'scout', event: 'settled', maxFlop: FL(x), minerPaid: FL(x * 0.85), channelId, freeAfter: FL(1.6), ...o });
  const rows = [start('2026-12-28T08:15:00Z', 10.018), { ...start('2026-12-28T08:20:00Z', 7), agent: 'scribe' }, end('2026-12-28T10:00:00Z', 10.018, '0xa'),
    start('2026-12-28T10:05:00Z', 8), end('2026-12-28T12:20:00Z', 8, '0xb', { event: 'failed' }), start('2026-12-28T12:30:00Z', 7.96), end('2026-12-28T14:00:00Z', 7.96, '0xc'), start('2026-12-28T14:05:00Z', 12), end('2026-12-28T15:58:00Z', 12, '0xd'),
    // Killed, and settled after all while the next one was already running.
    start('2026-12-28T17:54:00Z', 2.284), end('2026-12-28T19:59:00Z', 2.284, '0xe', { event: 'failed' }), start('2026-12-28T20:05:00Z', 6), end('2026-12-28T20:11:00Z', 2.284, '0xe')];
  const since = Date.parse('2026-12-28T09:13:48Z'); const sum = (t) => spentSince(rows, 'scout', t).reduce((n, e) => n + Number(e.maxFlop) / 1e18, 0);
  assert.equal(Math.floor(2 * sum(since)), 44); assert.equal(Math.floor(2 * sum(Date.parse('2026-12-28T08:00:00Z'))), 64);
  assert.deepEqual(spentSince(rows, 'scout', Date.parse('2026-12-28T18:00:00Z')), [], '0xe was opened before that'); assert.deepEqual(spentSince([], 'scout', since), []);
  assert.equal(spentSince([end('2026-12-28T10:00:00Z', 5, '0xf')], 'scout', since).length, 1, 'no start on record: its own time'); assert.equal(spentSince([end('2026-12-28T10:00:00Z', 5, '0xf', { minerPaid: null })], 'scout', since).length, 0);
  const ask = earlyRefill({ log: paidRow('2026-12-28T09:13:48Z', 'scout', 28), sessions: rows.map((r) => JSON.stringify(r)).join('\n'), agent: 'scout', rules: refillRules(LIMITS), now: Date.parse('2026-12-28T21:00:00Z') });
  assert.deepEqual([ask.ok, ask.pays], [true, 44]); const only = earlyRefill({ log: paidRow('2026-12-28T09:13:48Z', 'scout', 28), sessions: rows.slice(0, 3).map((r) => JSON.stringify(r)).join('\n'), agent: 'scout', rules: refillRules(LIMITS), now: Date.parse('2026-12-28T21:00:00Z') });
  assert.equal(only.ok, false, 'asked then, the faucet says agent_spend_missing'); assert.match(only.why, /nothing settled/);
  const { grantOverdue, grantSoon } = await import('../chain/spend-lib.mjs'); const state = { scout: { result: 'funded', doneAt: '2026-12-28T09:13:48Z' } };
  assert.equal(grantOverdue(state, rows.slice(0, 3), 'scout', Date.parse('2026-12-28T11:00:00Z')).unspent, true); assert.equal(grantSoon(state, rows.slice(0, 3), 'scout', Date.parse('2026-12-29T08:00:00Z')), false); assert.equal(grantSoon(state, rows, 'scout', Date.parse('2026-12-29T08:00:00Z')), true);
});

test('earlyRefill: the 100 FLOP a day and the three places of one address are kept', async () => {
  const { earlyRefill, refillRules } = await import('../chain/faucet-lib.mjs');
  const rules = refillRules(LIMITS);
  const ask = (grants, sessions, agent, t) => earlyRefill({ log: grants.map((g) => paidRow(...g)).join('\n'), sessions: sessions.map((s) => settledRow(...s)).join('\n'), agent, rules, now: Date.parse(t) });
  // Scribe drew 100: nothing is left before the day is over, however much was settled.
  assert.equal(ask([['2026-12-25T07:49:43Z', 'scribe', 100]], [['2026-12-25T20:00:00Z', 'scribe', 60, 1]], 'scribe', '2026-12-26T07:00:00Z').ok, false);
  // Scout's next days: 31, then 52 once 26 are settled, then 48 when the 31 are a day old.
  const scout = [['2026-12-26T13:00:00Z', 'scout', 31], ['2026-12-26T14:00:00Z', 'scribe', 100]];
  assert.equal(ask(scout, [['2026-12-26T18:00:00Z', 'scout', 26.4, 2]], 'scout', '2026-12-26T18:05:00Z').pays, 52);
  const then = [...scout, ['2026-12-26T23:00:00Z', 'scout', 52]];
  const spent = [['2026-12-26T18:00:00Z', 'scout', 26.4, 2], ['2026-12-27T06:00:00Z', 'scout', 45, 2]];
  assert.equal(ask(then, spent, 'scout', '2026-12-27T06:05:00Z').ok, false, 'three grants in 24 h, and 17 FLOP left of the cap');
  assert.equal(ask(then, spent, 'scout', '2026-12-27T13:01:00Z').ok, true);
  assert.equal(ask(then, spent, 'scout', '2026-12-27T13:01:00Z').pays, 48);
  // A small rest of the cap is not asked for: what does not fit under it would be lost.
  assert.equal(ask([['2026-12-26T13:00:00Z', 'scout', 83]], [['2026-12-26T18:00:00Z', 'scout', 45, 2]], 'scout', '2026-12-26T19:00:00Z').ok, false);
  // Two of three places are Scout's own: the last one stays with the wallet that has had none.
  const two = [['2026-12-26T01:00:00Z', 'scout', 10], ['2026-12-26T06:00:00Z', 'scout', 18]];
  assert.equal(ask(two, [['2026-12-26T09:00:00Z', 'scout', 15, 2]], 'scout', '2026-12-26T10:00:00Z').ok, false);
  assert.equal(ask([two[0], ['2026-12-26T02:00:00Z', 'scribe', 100]], [['2026-12-26T09:00:00Z', 'scout', 15, 2]], 'scout', '2026-12-26T10:00:00Z').ok, true);
});

test('gateWaitMs: a rest or cooldown ending before the next hourly run is waited out, longer ones are not', async () => {
  const { gateWaitMs } = await import('../chain/faucet-lib.mjs');
  const now = Date.parse('2026-12-03T13:00:02Z');
  assert.equal(gateWaitMs({ action: 'wait', until: '2026-12-03T13:10:32.556Z' }, now), 630_556);
  assert.equal(gateWaitMs({ action: 'rest', until: '2026-12-03T13:10:37.404Z' }, now), 635_404);
  assert.equal(gateWaitMs({ action: 'rest', until: '2026-12-03T14:30:00Z' }, now), null, 'the next run handles it');
  assert.equal(gateWaitMs({ action: 'wait', until: '2026-12-03T12:59:00Z' }, now), 0);
  assert.equal(gateWaitMs({ action: 'recheck', nonce: '7' }, now), null);
  assert.equal(gateWaitMs({ action: 'new' }, now), null);
  assert.equal(gateWaitMs({ action: 'wait' }, now), null);
});

test('claimGate: an agent_spend_missing refusal ends its rest once the wallet settled a session after it', async () => {
  const { claimGate, lastSettledAt } = await import('../chain/faucet-lib.mjs');
  const refused = { result: 'refused', reason: 'agent_spend_missing', at: '2026-11-28T18:07:15.369Z', doneAt: '2026-11-30T05:14:38.663Z', nonce: '1' };
  const now = Date.parse('2026-11-30T21:00:00Z');
  assert.equal(claimGate(refused, now).action, 'rest');
  assert.equal(claimGate(refused, now, undefined, '2026-11-30T04:00:00Z').action, 'rest');
  assert.deepEqual(claimGate(refused, now, undefined, '2026-11-30T08:26:59.523Z'), { action: 'new', why: 'spent since the refusal' });
  assert.equal(claimGate({ ...refused, reason: 'ip_cooldown' }, now, undefined, '2026-11-30T08:26:59Z').action, 'rest');
  assert.equal(claimGate({ ...refused, result: 'funded', reason: undefined }, now, undefined, '2026-11-30T08:26:59Z').action, 'rest');
  const jsonl = [
    '{"at":"2026-11-30T07:51:57.597Z","agent":"scout","event":"settled"}',
    'garbage',
    '{"at":"2026-11-30T08:22:54.613Z","agent":"scout","event":"failed"}',
    '{"at":"2026-11-30T08:46:17.808Z","agent":"scribe","event":"settled"}',
    '{"at":"2026-11-30T08:26:59.523Z","agent":"scout","event":"settled"}', ''
  ].join('\r\n');
  assert.equal(lastSettledAt(jsonl, 'scout'), '2026-11-30T08:26:59.523Z');
  assert.equal(lastSettledAt(jsonl, 'scribe'), '2026-11-30T08:46:17.808Z');
  assert.equal(lastSettledAt('', 'scout'), null);
  // a forced settlement (minerPaid null) is not spend the faucet counts
  assert.equal(lastSettledAt(`${jsonl}\n{"at":"2026-12-14T18:14:16.644Z","agent":"scout","event":"settled","minerPaid":null}`, 'scout'), '2026-11-30T08:26:59.523Z');
});

test('claimOrder: the agent funded longest ago claims first (one grant per IP per 24 h)', async () => {
  const { claimOrder, lastFundedAt } = await import('../chain/faucet-lib.mjs');
  const jsonl = [
    '{"at":"2026-11-29T07:00:16.633Z","agent":"scout","result":"funded"}',
    '{"at":"2026-12-01T01:08:14.410Z","agent":"scribe","result":"funded"}',
    '{"at":"2026-12-01T03:08:08.691Z","agent":"scout","result":"sent","body":"This IP funded recently"}', 'junk', ''
  ].join('\n');
  assert.equal(lastFundedAt(jsonl, 'scout'), '2026-11-29T07:00:16.633Z');
  assert.deepEqual(claimOrder(jsonl), ['scout', 'scribe']);
  assert.deepEqual(claimOrder(jsonl.replace('2026-11-29', '2026-12-02')), ['scribe', 'scout']);
  assert.deepEqual(claimOrder(''), ['scribe', 'scout'], 'no history keeps the given order');
  assert.deepEqual(claimOrder('{"at":"2026-11-25T13:36:33Z","agent":"scribe","result":"funded"}'), ['scout', 'scribe'], 'never funded goes first');
});

// llms.txt "Get Testnet FLOP" of 2026-12-09 and faucet /chain asyncClaims: true.
function fakeFaucet(steps) {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    const s = steps.shift();
    if (!s) throw new Error('no more answers');
    if (s.throw) throw new Error(s.throw);
    return { status: s.status, headers: { get: (h) => (h.toLowerCase() === 'retry-after' && s.retryAfter != null ? String(s.retryAfter) : null) },
      text: async () => (typeof s.body === 'string' ? s.body : JSON.stringify(s.body)) };
  };
  return { calls, fetchFn };
}
const RECEIPT = '0x' + 'ab'.repeat(16);
const TX = '0x' + '12'.repeat(32);
const URL_ = 'https://faucet.flop.network/v1/testnet/agent-claims';

test('postAgentClaim: 202 receipt is polled with a Bearer header until 200 included; receipt never returned', async () => {
  const { postAgentClaim } = await import('../chain/faucet-lib.mjs');
  const { calls, fetchFn } = fakeFaucet([
    { status: 202, retryAfter: 2, body: { success: false, status: 'pending', receipt: RECEIPT } },
    { status: 202, retryAfter: 2, body: { success: false, status: 'pending', receipt: RECEIPT } },
    { status: 503, retryAfter: 1, body: { error: 'busy', reason: 'faucet_busy', queue: 'busy' } },
    { status: 200, body: { success: true, status: 'included', amount: 10, txHash: TX } },
  ]);
  const slept = [];
  const r = await postAgentClaim({ url: URL_, payload: { address: 'a', nonce: '1', signature: '0x', async: true }, fetchFn, sleepFn: async (ms) => slept.push(ms) });
  assert.equal(r.status, 200); assert.equal(r.body.txHash, TX); assert.equal(r.pending, false);
  assert.equal(JSON.parse(calls[0].init.body).async, true);
  assert.equal(calls[1].url, URL_ + '/status');
  assert.equal(calls[1].init.headers.Authorization, 'Bearer ' + RECEIPT);
  assert.ok(!calls[1].url.includes(RECEIPT), 'receipt kept out of the URL');
  assert.deepEqual(slept, [2000, 2000, 1000]);
  assert.ok(!JSON.stringify(r).includes(RECEIPT), 'receipt kept out of the result');
});

test('postAgentClaim: 502 transfer_failed is final; a refused read and the deadline stay pending', async () => {
  const { postAgentClaim, nextClaimNonce } = await import('../chain/faucet-lib.mjs');
  const pend = { status: 202, retryAfter: 5, body: { success: false, status: 'pending', receipt: RECEIPT } };
  let f = fakeFaucet([pend, { status: 502, body: { reason: 'transfer_failed' } }]);
  let r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.equal(r.status, 502); assert.equal(r.body.reason, 'transfer_failed');
  assert.notEqual(nextClaimNonce('5', r.body.reason, 10), '5', 'transfer_failed signs a higher nonce');

  f = fakeFaucet([pend, { status: 401, body: { error: 'receipt unknown' } }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.equal(r.status, 202); assert.equal(r.pending, true); assert.equal(r.body.lastStatus, 401);
  assert.equal(nextClaimNonce('5', r.body.reason, 10), '5', 'unknown outcome keeps the nonce');

  // 2026-12-26: three claims were taken in and each receipt was dropped at its first 502.
  f = fakeFaucet([pend, { status: 502, body: '<html>Bad gateway</html>' }, { throw: 'socket hang up' }, { status: 503, retryAfter: 7, body: { reason: 'faucet_busy', queue: 'busy' } }, { status: 502, body: '' }, { status: 200, body: { success: true, amount: 31, txHash: TX } }]);
  const slept = [];
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async (ms) => slept.push(ms) });
  assert.equal(r.status, 200); assert.equal(r.body.amount, 31); assert.deepEqual(slept, [5000, 20000, 20000, 7000, 20000]);
  assert.equal(f.calls.filter((c) => c.init.method === 'POST').length, 1, 'the claim itself is sent once');

  let t = 0;
  f = fakeFaucet([pend, ...Array(9).fill({ status: 502, body: { error: `no row for ${RECEIPT}` } })]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async (ms) => { t += ms; }, now: () => t, deadlineMs: 60_000 });
  assert.equal(r.pending, true); assert.equal(r.body.lastStatus, 502); assert.equal(r.body.reads, 3); assert.equal(r.body.gone, true);
  assert.equal(r.body.lastReason, 'no row for 0x…'); assert.ok(!JSON.stringify(r).includes(RECEIPT), 'receipt kept out of the reason');

  // A receipt that has turned 502 stays so: three such reads in a row, then back to the queue with the same nonce.
  t = 0;
  f = fakeFaucet([pend, pend, ...Array(9).fill({ status: 502, body: 'error code: 502' })]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async (ms) => { t += ms; }, now: () => t });
  assert.equal(r.pending, true); assert.equal(r.body.reads, 4); assert.equal(t, 50_000, 'under a minute, not the ten of the deadline');
  assert.equal(r.body.gone, true, 'three 502s in a row: over');
  // Two of them, or three lost reads of other kinds, are not that.
  for (const reads of [[{ status: 502, body: '' }, { status: 502, body: '' }, { throw: 'socket hang up' }], [{ status: 502, body: '' }, { status: 524, body: '' }, { status: 502, body: '' }], Array(3).fill({ status: 503, body: 'no' })]) {
    f = fakeFaucet([pend, ...reads]); r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
    assert.equal(r.pending, true); assert.equal(r.body.reads, 3); assert.equal(r.body.gone, undefined, JSON.stringify(reads));
  }
  // A failure named at the third such read is still read, and is final.
  f = fakeFaucet([pend, { status: 502, body: '' }, { status: 502, body: '' }, { status: 502, body: { reason: 'transfer_failed', error: 'Transfer failed' } }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async (ms) => { t += ms; }, now: () => t });
  assert.equal(r.status, 502); assert.equal(r.body.reason, 'transfer_failed'); assert.equal(r.pending, false);
  // Too many looks at the receipt: the grant stands, so it is read again after a pause.
  f = fakeFaucet([pend, { status: 429, body: 'error code: 1015' }, { status: 200, body: { success: true, txHash: '0x34', status: 'finalized' } }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} }); assert.equal(r.body.txHash, '0x34');
  // A body that is no JSON may hold the receipt too; the gateway's pause comes in the header alone.
  f = fakeFaucet([{ status: 202, body: `{"status":"pending","receipt":"${RECEIPT}"` }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.equal(r.error, 'invalid claim receipt'); assert.ok(!JSON.stringify(r).includes(RECEIPT), 'receipt kept out of a broken body');
  f = fakeFaucet([{ status: 202, body: `${'x'.repeat(380)}${RECEIPT}` }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.ok(!JSON.stringify(r).includes(RECEIPT.slice(0, 12)), 'nor a part of it where a long body is cut');
  f = fakeFaucet([{ status: 202, body: { status: 'pending', claim: { id: RECEIPT }, txHash: `0x${'12'.repeat(32)}` } }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.ok(!JSON.stringify(r).includes(RECEIPT), 'nor under another name'); assert.equal(r.body.txHash, `0x${'12'.repeat(32)}`);
  // A request sent back to us holds the signature: that goes as well.
  f = fakeFaucet([{ status: 400, body: { error: `bad request {"signature":"0x${'cd'.repeat(64)}"}`, txHash: `0x${'12'.repeat(32)}` } }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.ok(!JSON.stringify(r).includes('cdcd'), 'the signature kept out of the result'); assert.equal(r.body.txHash, `0x${'12'.repeat(32)}`);
  // Three lost looks are the end of the receipt only when all three are 502, one after the other, and none names a reason of its own.
  const inLine = { status: 202, retryAfter: 5, body: { success: false, status: 'pending', receipt: RECEIPT } }; const bare = { status: 502, body: 'error code: 502' };
  for (const [looks, gone] of [[[bare, bare, bare], true], [[bare, inLine, bare, bare, { status: 524, body: 'error code: 524' }], undefined], [[bare, bare, { status: 429, body: 'error code: 1015' }], undefined], [Array(3).fill({ status: 502, body: { reason: 'ledger_unavailable', action: 'retry_later' } }), undefined], [[bare, inLine, bare, bare, bare], true]]) {
    f = fakeFaucet([inLine, ...looks]); r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
    assert.equal(r.status, 202); assert.equal(r.body.reads, looks.length); assert.equal(r.body.gone, gone, looks.map((x) => x.status).join(' '));
  }
  // A look told to stay away for an hour ends the looks, and the pause goes along: no new try before it either.
  const { claimRetrySeconds } = await import('../chain/faucet-lib.mjs');
  f = fakeFaucet([pend, { status: 429, retryAfter: 3600, body: 'error code: 1015' }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.equal(r.body.reads, 1); assert.equal(r.body.lastStatus, 429); assert.equal(claimRetrySeconds(r), 3600);
  // The time for the POST and its looks is one: a slow POST leaves less for the looks.
  t = 0; f = fakeFaucet(Array(99).fill(pend));
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: async (u, i) => { if (i.method === 'POST') t += 50_000; return f.fetchFn(u, i); }, sleepFn: async (ms) => { t += ms; }, now: () => t, deadlineMs: 120_000 });
  assert.equal(r.pending, true); assert.ok(t <= 120_000, String(t));
  f = fakeFaucet([{ status: 429, retryAfter: 700, body: 'error code: 1015' }]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.equal(r.retryAfter, 700);
  assert.equal(nextClaimNonce('5', r.body.reason, 10, r.body.queue), '5');

  t = 0;
  f = fakeFaucet([pend, pend, pend, pend]);
  r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async (ms) => { t += ms; }, now: () => t, deadlineMs: 12_000 });
  assert.equal(r.status, 202); assert.equal(r.pending, true); assert.equal(f.calls.length, 3, 'stops polling at the deadline');
});

test('postAgentClaim: a 202 without async or with a malformed receipt is not followed; sync 200 passes through', async () => {
  const { postAgentClaim } = await import('../chain/faucet-lib.mjs');
  let f = fakeFaucet([{ status: 202, body: { success: false, status: 'pending', receipt: 'nope' } }]);
  let r = await postAgentClaim({ url: URL_, payload: { async: true }, fetchFn: f.fetchFn, sleepFn: async () => {} });
  assert.equal(r.error, 'invalid claim receipt'); assert.equal(f.calls.length, 1);
  f = fakeFaucet([{ status: 200, body: { success: true, amount: 10, txHash: TX } }]);
  r = await postAgentClaim({ url: URL_, payload: {}, fetchFn: f.fetchFn });
  assert.equal(r.status, 200); assert.equal(r.body.txHash, TX);
  f = fakeFaucet([{ throw: 'timeout' }]);
  r = await postAgentClaim({ url: URL_, payload: {}, fetchFn: f.fetchFn });
  assert.equal(r.status, null); assert.equal(r.error, 'timeout');
});

// GET /limits word for word, 2026-12-27 08:24:28 UTC, only the fields the claim run reads; two minutes later the same page
// said accepting false and signingHeld true for 40 s.
const OPEN = { network: 'testnet', faucet: { status: 'open', pendingGrants: 927, agent: { claimPath: '/v1/testnet/agent-claims', queue: { waiting: 759, capacity: 2800, accepting: true } } }, signingHeld: false };
const HELD = { ...OPEN, faucet: { ...OPEN.faucet, agent: { ...OPEN.faucet.agent, queue: { waiting: 916, capacity: 2800, accepting: false } } }, signingHeld: true };

test('untilOpen: a try waits for the queue to open, but never for long and never for a page that says nothing', async () => {
  const { queueOpen, untilOpen } = await import('../chain/faucet-lib.mjs');
  assert.equal(queueOpen(OPEN), true); assert.equal(queueOpen(HELD), false);
  assert.equal(queueOpen({ ...OPEN, signingHeld: true }), false, 'one of the two signs is enough'); assert.equal(queueOpen({ ...HELD, signingHeld: false }), false);
  assert.equal(queueOpen({ faucet: { status: 'open' } }), null); assert.equal(queueOpen(null), null);
  // GET /health, 2026-12-27 20:23:27 and 20:15:28 UTC, only the fields the claim run reads: live, so looked at every three seconds.
  const FENCE = { live: true, ready: false, dependencies: { signer: { ok: true }, signing: { held: true, reason: 'fence', sinceSeconds: 39.433 } } };
  const FREE = { live: true, ready: true, dependencies: { signer: { ok: true }, signing: { held: false } } };
  assert.equal(queueOpen(FENCE), false); assert.equal(queueOpen(FREE), true); assert.equal(queueOpen({ dependencies: { signer: { ok: true } } }), null);
  const run = async (pages, maxMs) => {
    let t = 0; let looks = 0;
    const r = await untilOpen({ look: async () => { const p = pages[Math.min(looks, pages.length - 1)]; looks += 1; if (p instanceof Error) throw p; return p; }, sleepFn: async (ms) => { t += ms; }, now: () => t, ...(maxMs ? { maxMs } : {}) });
    return { ...r, looks };
  };
  assert.deepEqual(await run([OPEN]), { held: false, open: true, waitedMs: 0, waiting: 759, looks: 1 }, 'open: the try goes out at once');
  assert.deepEqual(await run([HELD, HELD, HELD, OPEN]), { held: true, open: true, waitedMs: 24_000, waiting: 759, looks: 4 }, 'right after it opens');
  assert.deepEqual(await run([HELD, new Error('timeout'), OPEN]), { held: true, open: true, waitedMs: 16_000, waiting: 759, looks: 3 });
  const bad = new Error('timeout'); assert.equal((await run([HELD, bad, bad, HELD, bad, bad, HELD, OPEN])).looks, 8, 'only three unreadable pages in a row end the wait');
  assert.deepEqual(await run([HELD], 60_000), { held: true, open: false, waitedMs: 56_000, waiting: 916, looks: 8 }, 'closed for too long: the try goes out anyway');
  assert.deepEqual(await run([bad]), { held: false, open: false, waitedMs: 16_000, waiting: null, looks: 3 }, 'a page that cannot be read does not stop the run');
  assert.equal((await run([{ raw: '<html>1015</html>' }])).looks, 3);
  assert.equal((await run([{ faucet: { status: 'open' } }])).looks, 1, 'a page without the queue fields: as before');
  assert.deepEqual(await run([FENCE, FENCE, FENCE, FREE]), { held: true, open: true, waitedMs: 9_000, waiting: null, looks: 4 }, 'nine seconds instead of twenty-four');
  assert.deepEqual(await run([FENCE, new Error('timeout'), OPEN]), { held: true, open: true, waitedMs: 11_000, waiting: 759, looks: 3 }, 'the other page takes over');
  assert.equal((await run([...Array(60).fill(FENCE), FREE])).waitedMs, 90_000 + 30 * 8_000, 'closed for longer than usual: looked at less often');
  assert.equal((await run([FENCE], 60_000)).open, false);
});

test('claimRetrySeconds: a dropped connection repeats the same claim in a minute instead of ending the run', async () => {
  const { claimRetrySeconds, plainTurn } = await import('../chain/faucet-lib.mjs');
  // Scribe, 2026-12-26 13:07:18 UTC: "no answer (fetch failed)", then nothing until 14:00.
  assert.equal(claimRetrySeconds({ status: null, body: null, error: 'fetch failed', pending: false }), 60);
  assert.equal(claimRetrySeconds({ status: 202, body: {}, error: 'invalid claim receipt', pending: true }), null, 'an answer of another shape needs a look');
  assert.equal(claimRetrySeconds({ status: 202, body: {}, error: 'invalid claim receipt', pending: true }, true), 60, 'a claim sent without async: taken in, asked again');
  const edge = { success: false, reason: 'faucet_busy', action: 'retry_later', retryAfterSeconds: 25, queue: 'busy', error: 'Claim capacity full. This attempt was not forwarded.' };
  assert.equal(claimRetrySeconds({ status: 503, body: edge, error: null }), 26);
  assert.equal(claimRetrySeconds({ status: 200, body: { txHash: TX }, error: null }), null);
  assert.equal(claimRetrySeconds({ status: 524, body: { raw: 'error code: 524' }, error: null }), 60, 'the gateway gave up waiting: unknown, asked again');
  assert.equal(claimRetrySeconds({ status: 503, body: { reason: 'low_balance', error: 'Faucet is empty' }, error: null }), null, 'a named reason ends the run as before');
  // Unless it names a pause: then it is asked again after it, whatever the reason is called (network#4422 met this one).
  assert.equal(claimRetrySeconds({ status: 503, body: { reason: 'signing_held', retryAfterSeconds: 14 }, error: null }), 60);
  assert.equal(claimRetrySeconds({ status: 503, body: { reason: 'signing_held' }, retryAfter: 95, error: null }), 95);
  assert.equal(claimRetrySeconds({ status: 502, body: { reason: 'ledger_unavailable', action: 'retry_later' }, error: null }), 60, 'or when it asks to come back later');
  assert.equal(claimRetrySeconds({ status: 400, body: { reason: 'bad_signature', action: 'retry_later' }, error: null }), null);
  assert.equal(claimRetrySeconds({ status: 403, body: { reason: 'agent_spend_missing', retryAfterSeconds: 14 }, error: null }), null, 'a refusal stays one');
  assert.equal(claimRetrySeconds({ status: 429, body: { reason: 'address_cooldown' }, error: null }), null);
  assert.equal(claimRetrySeconds({ status: 429, body: { raw: 'error code: 1015' }, error: null }), 300, "the gateway's own limit: five minutes, then on");
  assert.equal(claimRetrySeconds({ status: 429, body: { raw: 'error code: 1015' }, error: null, retryAfter: 900 }), 900); assert.equal(claimRetrySeconds({ status: 429, body: { raw: 'error code: 1015' }, error: null, retryAfter: 30 }), 60);
  assert.equal(claimRetrySeconds({ status: 500, body: { error: 'boom', retryAfterSeconds: 300 }, error: null }), 300, 'its own pause is kept');
  assert.equal(claimRetrySeconds({ status: 524, body: { raw: '' }, error: null, retryAfter: 120 }), 120); assert.equal(claimRetrySeconds({ status: 408, body: { raw: '' }, error: null }), 60);
  assert.equal(claimRetrySeconds({ status: 404, body: { raw: '<html>not here</html>' }, error: null }), null, 'a bare 4xx is not repeated every minute');
  // Named failures go on in the same run: a higher nonce, or patience with this one (until 2026-12-27 the hour ended there).
  assert.equal(claimRetrySeconds({ status: 502, body: { reason: 'transfer_failed', error: 'Transfer failed' }, error: null }), 60);
  assert.equal(claimRetrySeconds({ status: 409, body: { reason: 'nonce_reused', error: 'sign a nonce greater than 1798320119949' }, error: null }), 60);
  assert.equal(claimRetrySeconds({ status: 409, body: { reason: 'grant_pending', retryAfterSeconds: 90 }, error: null }), 90); assert.equal(claimRetrySeconds({ status: 503, body: { reason: 'grant_pending', action: 'retry_later' }, error: null }), 60);
  // A limit that names its end is waited out in full, the later of its two times; the wallet's own is final.
  const ten = Date.parse('2026-12-27T10:00:00Z'); const limited = (reason, retryAfterSeconds, details, action = 'retry_later') => claimRetrySeconds({ status: 429, body: { success: false, reason, action, retryAfterSeconds, details }, error: null }, false, ten);
  assert.equal(limited('ip_cooldown', 10), 60); assert.equal(limited('ip_cooldown', 200), 201); assert.equal(limited('daily_cap', 60, { nextFreeAt: '2026-12-27T13:00:00Z' }), 10_801, 'not every minute for three hours');
  assert.equal(limited('address_cooldown', 60), null); assert.equal(limited('ip_cooldown', undefined), null, 'no end named'); assert.equal(limited('ip_cooldown', 10, undefined, 'report_to_operator'), null);
  // A 4xx to the older form may be about the form: the next try, in the usual form, brings the real answer.
  for (const status of [400, 403, 404, 426]) assert.equal(claimRetrySeconds({ status, body: { reason: 'async_required' }, error: null }, true), 60);
  assert.equal(claimRetrySeconds({ status: 429, body: { reason: 'daily_cap', retryAfterSeconds: 600 }, error: null }, true), 600);
  assert.equal(claimRetrySeconds({ status: 429, body: { raw: 'error code: 1015' }, error: null }, true), 300, "the gateway's limit is no matter of form");
  assert.equal(claimRetrySeconds({ status: 429, body: { reason: 'daily_cap', action: 'retry_later', details: { nextFreeAt: '2026-12-27T13:00:00Z' } }, error: null }, true, ten), 10_801);
  const { claimRefused } = await import('../chain/faucet-lib.mjs');
  assert.equal(claimRefused({ status: 403, body: { reason: 'agent_spend_missing' } }), true); assert.equal(claimRefused({ status: 429, body: { reason: 'address_cooldown' } }), true);
  assert.equal(claimRefused({ status: 403, body: { reason: 'agent_spend_missing' } }, true), false, 'an answer to the older form decides nothing');
  for (const a of [{ status: 409, body: { reason: 'nonce_reused' } }, { status: 409, body: { reason: 'grant_pending' } }, { status: 404, body: { raw: '<html>' } }, { status: 408, body: { reason: 'timeout' } }, { status: 429, body: { reason: 'daily_cap' } }, { status: 503, body: { reason: 'faucet_busy' } }, { status: 403, body: null }]) assert.equal(claimRefused(a), false, JSON.stringify(a));
  // The older form, without async: every other try, and only for a claim that has been open for half a day.
  const first = '2026-12-26T01:01:09.773Z'; const at = (h) => Date.parse(first) + h * 3600_000;
  assert.deepEqual([1, 2, 3, 4].map((n) => plainTurn(n, first, at(31))), [false, true, false, true]);
  assert.equal(plainTurn(2, first, at(11)), false); assert.equal(plainTurn(2, first, at(13)), true); assert.equal(plainTurn(2, undefined, at(31)), false);
});

test('claimGone: a bare 502 ends a number that had been taken in, once the faucet itself answers', async () => {
  const { claimGone, nextClaimNonce, GONE } = await import('../chain/faucet-lib.mjs');
  // The body of every such answer since 2026-12-26 04:00 UTC: Cloudflare's own page.
  const bare = { status: 502, body: { raw: '<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->' } };
  const takenAt = '2026-12-26T01:14:00.000Z';
  assert.deepEqual(claimGone(bare, { takenAt }), { gone: true, strikes: 1 }, 'taken in once: over at the first');
  assert.deepEqual(claimGone(bare), { gone: false, strikes: 1 }, 'never seen taken in: the 202 may be lost, or the gateway failed');
  assert.deepEqual(claimGone(bare, { strikes: 1 }), { gone: true, strikes: 2 }, 'the second one settles it');
  assert.deepEqual(claimGone(bare, { takenAt, up: false }), { gone: false, strikes: 0 }, 'the faucet itself is away: nothing is known');
  assert.deepEqual(claimGone(bare, { strikes: 1, up: false }), { gone: false, strikes: 1 });
  const receipt = (more) => ({ status: 202, body: { status: 'pending', lastStatus: 502, reads: 9, ...more } });
  assert.deepEqual(claimGone(receipt({ gone: true })), { gone: true, strikes: 0 }); assert.deepEqual(claimGone(receipt({ gone: true }), { up: false }), { gone: false, strikes: 0 });
  assert.deepEqual(claimGone(receipt({}), { takenAt, strikes: 1 }), { gone: false, strikes: 0 }, 'taken in again: it lives');
  for (const a of [{ status: 503, body: { reason: 'faucet_busy', queue: 'busy' } }, { status: 524, body: { raw: '' } }, { status: null, body: null, error: 'fetch failed' }, { status: 502, body: { reason: 'transfer_failed' } }, { status: 200, body: { txHash: TX } }])
    assert.deepEqual(claimGone(a, { takenAt, strikes: 1 }), { gone: false, strikes: 1 }, JSON.stringify(a));
  assert.equal(nextClaimNonce('1798246869773', GONE, 1798403000000), '1798403000000'); assert.equal(nextClaimNonce('1798246869773', 'nonce_reused', 1798403000000), '1798403000000');
  assert.equal(nextClaimNonce('1798403000009', GONE, 1798403000000), '1798403000010', 'always higher'); assert.equal(nextClaimNonce('5', 'grant_pending', 10), '5');
});

test('nextClaimNonce: faucet_busy with queue "busy" (edge refusal) repeats the same signed nonce', async () => {
  const { nextClaimNonce } = await import('../chain/faucet-lib.mjs');
  const now = 1796800000000;
  assert.equal(nextClaimNonce('1796767385196', 'faucet_busy', now, 'busy'), '1796767385196');
  assert.equal(nextClaimNonce('1796767385196', 'faucet_busy', now, null), String(now));
  assert.equal(nextClaimNonce('1796767385196', 'transfer_failed', now, 'busy'), String(now));
});
