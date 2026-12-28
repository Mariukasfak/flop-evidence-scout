#!/usr/bin/env node
/**
 * The agent's signed Testnet faucet claim (twice what it settled since the last grant, 10 to 100
 * test FLOP per wallet in a rolling 24 h).
 *
 *   node testnet-agent-claim.mjs --agent scout [--check]
 *
 * Follows https://flop.network/llms.txt "Get Testnet FLOP" (2026-11-25):
 *   1. faucet GET /chain must report network testnet and the pinned genesis;
 *   2. GET /limits must show faucet.status open and agent.claimPath /v1/testnet/agent-claims;
 *   3. sign UTF-8 `flop-faucet-agent/v1|<genesis>|<address>|<nonce>` with the wallet's own key;
 *   4. POST {address, nonce, signature} to the claim path; keep txHash.
 * Repeating a request with the same nonce returns the same transaction and never pays
 * twice, so an unfinished claim is re-checked with its nonce; a new nonce is used only
 * after the previous claim reached a final result and either 24 h have passed since that result
 * (doneAt) or the grant is spent and the faucet's own limits leave room for a refill (earlyRefill,
 * since 2026-12-26), and a "retry later" cooldown (retryAt) is waited out without sending. Refusals
 * are logged and final. The TechnoCore room is NOT a Testnet claim path.
 *
 * Two waits (2026-11-28), both on the faucet's own instructions: when /limits says
 * daily_cap_reached and dailyCap.nextFreeAt is within 65 min, the run waits for it; when
 * the claim answers faucet_busy ("nothing was reserved, retry later"), the same signed
 * claim is re-sent after retryAfterSeconds (busyRetrySeconds), for --max-posts minutes. On 2026-11-27
 * every Scribe run hit the spent cap or the busy queue once and gave up for the hour. Since 2026-12-27
 * that pause ends when the faucet says its queue is open (untilOpen): a try that meets the closed queue is wasted.
 *
 * Since 2026-12-02 (llms.txt text of 12-01): a structured `faucet_busy` or `transfer_failed`
 * answer means that nonce is unpaid and may be recorded as failed, so the next POST signs a
 * higher nonce (nextClaimNonce); every unknown outcome still keeps its nonce. Since 2026-12-27 a bare 502 is read as that
 * `transfer_failed`: three in a row to the receipt, one to a claim that had been taken in, two to any other (claimGone
 * says why). There a new nonce goes out without a readable final result.
 *
 * Since 2026-12-28 a claim that was taken in and whose end nobody read is first looked for on the chain (paidOnChain), at the start of a run and ten minutes after every 202: a
 * payment found there is written down with its own time, and no paid number is sent again.
 *
 * User consent: official faucet requests for our two agents (2026-11-23, then once a day); since
 * 2026-12-09 the airdrop decisions are ours, inside the faucet's published limits per wallet and per IP.
 */
import fs from 'node:fs';
import path from 'node:path';
import { agentSigner, logLine, DATA, opt } from './net.mjs';
import { paidOnChain } from './grant-find.mjs';
import { GONE, capWaitMs, claimGate, claimGone, claimRefused, claimRetrySeconds, earlyRefill, gateWaitMs, plainTurn, refillRules, retryAtFor, lastSettledAt, nextClaimNonce, postAgentClaim, untilOpen } from './faucet-lib.mjs';

const FAUCET = 'https://faucet.flop.network';
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const DAY_MS = 24 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const args = process.argv.slice(2);
// faucet-claims.ps1 runs both agents side by side with --max-posts 56 (minutes), so each wallet's
// open claim is tried at the faucet's own pace through nearly every hour (2026-12-02: the queue was
// full all day and the old one-after-the-other runs covered each wallet 40 minutes of every 120).
const MAX_POSTS = Math.min(Math.max(Number(opt(args, 'max-posts', 40)) || 40, 1), 58);
const agent = opt(args, 'agent', 'scout');
const check = args.includes('--check');
if (!['scout', 'scribe'].includes(agent)) { console.log('agent must be scout or scribe'); process.exit(2); }

// The whole run counts, the wait for /chain too: one that is still going at the next :00 makes Windows skip that hour.
// The last try begins before `until` (or twelve seconds later, when two pages stayed silent), and the run is over within
// two and a half minutes after it.
const began = Date.now();
const until = began + MAX_POSTS * 60_000;
const minutesLeft = () => MAX_POSTS - Math.ceil((Date.now() - began) / 60_000);

// One of the faucet's public pages: its JSON, { raw } when it is none. After a 429 neither page is looked at
// again before the pause it names, five minutes when it names none.
let quietUntil = 0;
async function page(u, ms) {
  const res = await fetch(u, { signal: AbortSignal.timeout(ms) });
  if (res.status === 429) quietUntil = Date.now() + (Number(res.headers.get('retry-after')) || 300) * 1000;
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { raw: text.slice(0, 300) }; }
}

// The faucet sometimes answers an error body (RPC overload): asked every 30 s, as long as ten minutes of the
// run are left (three silent minutes at :00 used to cost the hour), later five times while there is time.
async function get(u, ok) {
  let last = null;
  for (let i = 0; (i < 5 && Date.now() < until) || (!check && minutesLeft() > 10); i++) {
    const quiet = Math.max(quietUntil - Date.now(), 0);
    if (quiet && (check || quiet > (minutesLeft() - 10) * 60_000)) return last;
    await sleep(Math.max(quiet, i ? 30_000 : 0));
    try { last = await page(u, 30_000); if (ok(last)) return last; } catch (err) { last = { error: err.message }; }
  }
  return last;
}
const chain = await get(`${FAUCET}/chain`, (b) => b?.genesisHash);
if (chain?.network !== 'testnet' || String(chain?.genesisHash).toLowerCase() !== GENESIS) {
  console.log(`faucet /chain is ${chain?.network} ${String(chain?.genesisHash).slice(0, 12)}… ${chain?.error ?? ''}, not the pinned testnet; nothing sent`); process.exit(2);
}

const signer = await agentSigner(agent, chain.ss58Format ?? 42);
const address = signer.address;

// Decide on the nonce first: nothing to wait for when this wallet is in its 24 h rest.
const stateFile = path.join(DATA, 'data/local', 'flop-testnet-claim-state.json');
let state = {};
try { state = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first claim */ }
let prev = state[agent];
// Every 202 is looked up on the chain once its payment must have landed: whatever its receipt said, and also when a higher
// nonce is out by now. look: from the first 202 not looked up yet to the last one, kept in the state file.
const LANDED_MS = 10 * 60_000;
let look = ['sent', 'refused'].includes(prev?.result) ? prev.look ?? (prev.takenAt ? { from: prev.takenAt, to: prev.takenAt } : null) : null;
let lookAgain = 0;
/** The payment found, or null. A chain that cannot be asked changes nothing; it is asked again ten minutes later. */
async function payment(endMs, mostMs = 2 * 60_000) {
  const now = Date.now(); const maxMs = Math.min(mostMs, endMs - now);
  if (!look || maxMs < 60_000) return null;
  // At most half an hour of blocks: after a long trouble with the nodes a look at all of it would never end in time.
  const last = Date.parse(look.to) + LANDED_MS; const from = Math.max(Date.parse(look.from), last - 3 * LANDED_MS);
  const paid = await paidOnChain(address, from, { spanMs: Math.min(now, last) - from, maxMs, genesis: GENESIS });
  if (paid?.at) return paid;
  lookAgain = Date.now() + LANDED_MS;
  console.log(`${agent} ${address}: taken in at ${look.from}; ${paid?.error ? `the chain could not be asked (${paid.error})` : 'no payment on the chain'}`);
  if (!paid?.error && now >= last) look = null;
  return null;
}
/** Writes a payment down with its own time: the next refill counts what settled since then. */
function savePaid(paid, of) {
  console.log(`${agent} ${address}: the claim taken in at ${look.from} was paid: ${paid.amount} FLOP at ${paid.at}, block ${paid.block} (read from the chain, no receipt said so)`);
  const entry = { at: of.at, nonce: of.nonce, address, result: 'funded', status: null, txHash: paid.txHash, amount: paid.amount, reason: null, queue: null, retryAfterSeconds: null, doneAt: paid.at, retryAt: null };
  look = null;
  if (!check) { saveMine(entry); logLine('flop-testnet-claim.jsonl', { at: paid.at, agent, address, nonce: of.nonce, status: null, result: 'funded', txHash: paid.txHash, amount: paid.amount, from: 'chain' }); }
  return entry;
}
if (look && Date.now() - Date.parse(look.from) > 3 * 60_000) {
  const paid = await payment(until, 4 * 60_000);
  if (paid) prev = savePaid(paid, prev);
  else if (!look && !check && prev.result === 'refused') { prev = { ...prev, look: undefined }; saveMine(prev); } // looked up for good
}
const localText = (name) => { try { return fs.readFileSync(path.join(DATA, 'data/local', name), 'utf8'); } catch { return ''; } };
// Any real status is an answer (daily_cap_reached included); only error bodies are re-asked.
const readLimits = () => get(`${FAUCET}/limits`, (b) => b?.faucet?.status);
let rules; // the refill rules /limits publishes now, asked only while a paid claim is resting
let early = null;
async function decide() {
  const sessions = localText('flop-direct-sessions.jsonl');
  const usual = claimGate(prev, Date.now(), DAY_MS, lastSettledAt(sessions, agent));
  if (usual.action !== 'rest' || prev.result !== 'funded') return usual;
  if (rules === undefined) rules = refillRules(await readLimits());
  early = earlyRefill({ log: localText('flop-testnet-claim.jsonl'), sessions, agent, rules });
  return claimGate(prev, Date.now(), DAY_MS, lastSettledAt(sessions, agent), early);
}
let gate = await decide();
// A rest or cooldown that ends before the next hourly run is waited out here (2026-12-03: the
// grant otherwise slid up to an hour later every day); the time to POST shrinks by the wait, so the
// run still ends before the next one starts. While a paid claim rests, a session may settle
// that makes the next refill due: the run looks again every five minutes.
for (let looks = 0; !check; looks++) {
  const ms = gateWaitMs(gate, Date.now(), (minutesLeft() - 5) * 60_000);
  if (ms !== null) {
    console.log(`${agent} ${address}: ${gate.action === 'rest' ? 'the 24 h rest' : `the faucet's ${prev.reason ?? 'retry later'}`} ends ${gate.until}; waiting ${Math.round(ms / 1000)} s in this run`);
    await sleep(ms + 5000);
    gate = await decide();
    break;
  }
  if (gate.action !== 'rest' || prev.result !== 'funded' || minutesLeft() < 12) break;
  if (!looks) console.log(`${agent} ${address}: paid at ${prev.doneAt ?? prev.at}, the next request not before ${gate.until}, or when more is due (now ${early?.why}); looking again every 5 min`);
  await sleep(5 * 60_000);
  gate = await decide();
}
if (gate.why) console.log(`${agent} ${address}: last claim ${prev.result === 'refused' ? `was refused (${prev.reason})` : 'was paid'} at ${prev.doneAt}; ${gate.why}, so one new request`);
if (gate.action === 'rest') {
  console.log(`${agent} ${address}: last claim ended ${prev.result} at ${prev.doneAt ?? prev.at}; next one after ${gate.until}${early ? ` (${early.why})` : ''}; nothing sent`); process.exit(0);
}
if (gate.action === 'wait') {
  console.log(`${agent} ${address}: the faucet said ${prev.reason ?? 'retry later'}; nonce ${prev.nonce} waits until ${gate.until}; nothing sent`); process.exit(0);
}
const prevFinal = gate.action === 'new';
// Never a second claim beside an unfinished one: a re-check keeps its nonce unless the faucet's
// last answer for it was a definite unpaid refusal (faucet_busy, transfer_failed) or a 502 read as one (gone_502).
let nonce = gate.action === 'recheck' ? nextClaimNonce(gate.nonce, prev.reason, undefined, prev.queue) : String(Date.now());
const rechecked = gate.action === 'recheck' && nonce === gate.nonce;

// /chain `asyncClaims: true` (2026-12-09): claims go to the async receipt lane.
const asyncClaims = chain?.asyncClaims === true;
let limits = await readLimits();
for (let i = 0; i < 6 && !check && minutesLeft() > 0; i++) {
  const wait = capWaitMs(limits, Date.now(), until - Date.now());
  if (wait === null) break;
  console.log(`daily cap reached; waiting ${Math.round(wait / 1000)} s for nextFreeAt ${limits.faucet.dailyCap.nextFreeAt}`);
  await sleep(wait);
  limits = await readLimits();
}
const claimPath = limits?.faucet?.agent?.claimPath;
if (limits?.faucet?.status !== 'open' || claimPath !== '/v1/testnet/agent-claims') {
  const next = limits?.faucet?.dailyCap?.nextFreeAt;
  console.log(`faucet status ${limits?.faucet?.status}${next ? ` (frees ${next})` : ''}, claimPath ${claimPath}; nothing sent`); process.exit(2);
}

console.log(`testnet ${GENESIS.slice(0, 10)}… faucet open${asyncClaims ? ' async' : ''} (balance ${limits.faucet.balanceFlop} FLOP, pending ${limits.faucet.pendingGrants}) | ${agent} ${address} | nonce ${nonce}${rechecked ? ' (re-check)' : gate.action === 'recheck' ? ` (higher nonce: ${gate.nonce} was refused ${prev.reason})` : ''}`);
if (check) { console.log('check only: nothing sent'); process.exit(0); }
if (Date.now() >= until) { console.log('the hour is over before the first try; nothing sent, the next run goes on'); process.exit(2); }

const { u8aToHex, stringToU8a } = await import('@polkadot/util');
const sign = (n) => u8aToHex(signer.sign(stringToU8a(`flop-faucet-agent/v1|${GENESIS}|${address}|${n}`)));
let signature = sign(nonce);

// Record the nonce BEFORE sending: a lost answer is re-checked with the same nonce.
// Both agents' runs share the state file and may run at once: re-read it and replace only this
// agent's entry (written to a temp file, then renamed), so neither run writes back a stale copy
// of the other's entry.
function saveMine(entry) {
  let fresh = {};
  try { fresh = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { /* first claim */ }
  // Keep when this agent was last funded: a later sent/refused entry must not hide an unspent
  // grant from auto-spend (spend-lib grantOverdue).
  const before = fresh[agent];
  const lastFundedAt = entry.result === 'funded' ? (entry.doneAt ?? entry.at)
    : before?.result === 'funded' ? (before.doneAt ?? before.at) : before?.lastFundedAt;
  fresh[agent] = lastFundedAt ? { ...entry, lastFundedAt } : entry;
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${agent}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(fresh, null, 2));
  try { fs.renameSync(tmp, stateFile); } catch { fs.writeFileSync(stateFile, JSON.stringify(fresh, null, 2)); fs.rmSync(tmp, { force: true }); }
}
const same = prev && !prevFinal && nonce === String(prev.nonce);
let firstAt = same ? prev.at : new Date().toISOString(); // of this nonce
// When the faucet last took this nonce in (a 202), and its bare 502s to it since: they outlive the hour (claimGone).
let takenAt = same ? prev.takenAt ?? null : null; let strikes = same ? Number(prev.strikes) || 0 : 0;
const marks = () => ({ ...(takenAt ? { takenAt } : {}), ...(strikes ? { strikes } : {}), ...(look ? { look } : {}) });
const saveSent = () => saveMine({ at: firstAt, nonce, address, result: 'sent', ...marks() });
saveSent();

// llms.txt 2026-12-09: send `async: true` when /chain advertises asyncClaims, then follow the
// 202 receipt (postAgentClaim keeps the receipt out of logs and state).
// The budget is minutes, not tries: the faucet's own pause for a busy queue is under a minute.
// A receipt is followed for up to ten minutes, but never into the next hourly run.
const post = (plain) => postAgentClaim({ url: `${FAUCET}${claimPath}`,
  payload: { address, nonce, signature, ...(asyncClaims && !plain ? { async: true } : {}) },
  requestTimeoutMs: plain ? 120_000 : 60_000, // without a receipt the faucet answers on the same connection
  deadlineMs: Math.min(10 * 60_000, Math.max(until + 120_000 - Date.now(), 120_000)) });
// /health is live and small; /limits, up to ten seconds late, only when /health does not say whether signing is held.
const health = async () => { try { return Date.now() < quietUntil ? null : await page(`${FAUCET}/health`, 6_000); } catch { return null; } };
// Does the faucet itself live? Asked again when nothing came: without it the number is kept, and a dead one costs hours.
const alive = async () => Boolean((await health())?.dependencies) || (Date.now() < until && (await sleep(3_000), Boolean((await health())?.dependencies)));
const lookAtQueue = async () => {
  const h = await health();
  if (typeof h?.dependencies?.signing?.held === 'boolean') return h;
  return Date.now() < quietUntil ? null : page(`${FAUCET}/limits`, 6_000);
};
const opening = () => (Date.now() < quietUntil ? { held: false, open: false, waitedMs: 0, waiting: null }
  : untilOpen({ look: lookAtQueue, sleepFn: sleep, maxMs: Math.min(10 * 60_000, until - Date.now()) }));

// A look at the chain that was given up may still be waiting for its node: it must not keep this run alive into the next hour.
const flushed = () => new Promise((ok) => process.stdout.write('', ok));
let answer; let answeredAt; let plain = false; let gone = false; let openedAt = null;
const next = () => nextClaimNonce(nonce, answer.body?.reason ?? (gone ? GONE : undefined), undefined, answer.body?.queue);
let door = await opening();
for (let attempt = 1; ; attempt++) {
  plain = asyncClaims && plainTurn(attempt, firstAt);
  const sentAt = Date.now();
  if (door.held && door.open) openedAt = sentAt;
  const since = door.held ? `${door.open ? 'just opened' : 'still closed'} after ${Math.round(door.waitedMs / 1000)} s` : openedAt ? `${Math.round((sentAt - openedAt) / 1000)} s after an opening` : 'open';
  const at = `${new Date(sentAt).toISOString().slice(11, 19)}${plain ? ', plain' : ''}, ${since}`;
  answer = await post(plain); answeredAt = Date.now();
  if (answer.status === 202) { takenAt = new Date(sentAt).toISOString(); look = { from: look?.from ?? takenAt, to: takenAt }; }
  // A bare 502 is the faucet's own answer only while its /health answers; looked at then, not after every busy one.
  const up = (answer.status === 502 || answer.body?.gone === true) && await alive();
  ({ gone, strikes } = claimGone(answer, { takenAt, strikes, up }));
  if (answer.status === 202 || answer.status === 502) saveSent();
  // After a receipt that is over there is nothing to wait for but the pause its last look named: this request was answered minutes ago.
  const wait = gone && answer.status === 202 ? Math.max(10, Math.ceil(answer.retryAfter ?? 0)) : claimRetrySeconds(answer, plain);
  if (wait === null || Date.now() + wait * 1000 >= until) break;
  const taken = answer.status === 202 ? `taken in, ${answer.body?.reads ?? 0} looks at the receipt, the last ${answer.body?.lastStatus ?? 'lost'} ${answer.body?.lastReason ?? ''}` : '';
  const said = String(answer.body?.reason ?? (taken || answer.error || String(answer.body?.error ?? answer.body?.raw ?? '').slice(0, 80)));
  console.log(`attempt ${attempt}: HTTP ${answer.status} ${said.replace(/\s+/g, ' ')}; ${gone ? 'over without a payment, ' : ''}${next() !== nonce ? 'a higher nonce' : 'same signed claim'} again in ${wait} s [${at}]`);
  await sleep(wait * 1000);
  if (look && Date.now() >= Math.max(Date.parse(look.to) + LANDED_MS, lookAgain)) {
    const paid = await payment(until); if (paid) { savePaid(paid, { at: firstAt, nonce }); await flushed(); process.exit(0); }
    saveSent();
  }
  door = await opening();
  if (Date.now() >= until) break;
  if (next() !== nonce) { nonce = next(); signature = sign(nonce); firstAt = new Date().toISOString(); takenAt = null; strikes = 0; gone = false; saveSent(); }
}
const { status, body, error } = answer;
const reason = body?.reason ?? (gone ? GONE : null);

const txHash = body?.txHash ?? body?.tx ?? null;
const amount = Number(body?.amount) > 0 ? Number(body.amount) : null;
// Turned down only when the faucet itself names a reason (claimRefused); address_cooldown among them: this wallet
// was already paid in the last 24 h (an earlier claim).
const result = error ? 'sent' : status >= 200 && status < 300 && txHash ? 'funded' : claimRefused(answer, plain) ? 'refused' : 'sent';
// A 200 may come hours after the payment (the same nonce let in once more): the refill counts from the payment. It is looked
// for again also when an earlier look saw none: the faucet has just said that there is one.
if (result === 'funded' && takenAt) look ??= { from: takenAt, to: takenAt };
const late = result === 'funded' && look && Date.now() - Date.parse(look.from) > 3 * 60_000 ? await payment(until + 120_000) : null;
if (result === 'funded') look = null;
const now = late?.txHash === txHash ? late.at : new Date(answeredAt).toISOString(); // the look itself takes up to two minutes
// 503 for retryAtFor: a claim that stays open keeps whatever pause was named to it, a 409's and a refused look's too.
saveMine({ at: firstAt, nonce, address, result, status, txHash, ...(result === 'funded' ? { amount } : {}), reason, queue: body?.queue ?? null, retryAfterSeconds: body?.retryAfterSeconds ?? null, ...(result === 'sent' ? marks() : look ? { look } : {}),
  doneAt: ['funded', 'refused'].includes(result) ? now : null, retryAt: result === 'sent' ? retryAtFor(503, { ...body, retryAfterSeconds: body?.retryAfterSeconds ?? answer.retryAfter }, answeredAt) : null });
logLine('flop-testnet-claim.jsonl', { ...(late ? { at: now } : {}), agent, address, nonce, status, result, txHash, ...(result === 'funded' ? { amount } : {}), body: body && JSON.stringify(body).slice(0, 600), error });
console.log(error ? `no answer (${error}); re-run later re-checks nonce ${nonce}` : `HTTP ${status}: ${JSON.stringify(body).slice(0, 500)}`);
if (result === 'sent' && !plain && !body?.reason && status >= 400 && status < 500 && ![408, 429].includes(status)) console.log('ATTENTION: a 4xx without a reason. The claim is kept; if this line comes back every hour, look at the request itself.');
console.log(`result: ${result === 'sent' ? `pending, not paid (${next() === nonce ? `the next run re-sends nonce ${nonce}` : `nonce ${nonce} was refused unpaid${gone ? ' (a bare 502)' : ''}, the next run signs a higher one`})` : result}${txHash ? `, tx ${txHash} (spendable once finalized)` : ''}`);
await flushed();
process.exit(0);
