/**
 * Pure helpers for faucet-claim.mjs (tested in test/chain-faucet.test.mjs).
 *
 * Testnet (faucet image 0.1.47x, 2026-11-25) closed POST /fund and takes signed
 * agent claims at the /limits `agent.claimPath` (/v1/testnet/agent-claims):
 * { address, nonce: "<string>", signature: "0x.." } where the recipient key signs
 * `flop-faucet-agent/v1|<genesis>|<ss58>|<nonce>` (network#1252, #1255, #1265).
 * A bad signature is refused (401 claim_signature_invalid) before any cooldown,
 * so trying the <Bytes>-wrapped form after a raw-bytes 401 spends nothing.
 */
export function claimPlan(limits) {
  const faucet = limits?.faucet ?? {};
  const agentPath = faucet.agent?.claimPath ?? null;
  const ready = !faucet.status || faucet.status === 'open';
  return {
    mode: agentPath ? 'agent-claim' : 'fund',
    path: agentPath || '/fund',
    ready,
    status: faucet.status ?? null,
    grant: agentPath ? (faucet.agent?.grantFlop ?? null) : (faucet.anonymous?.grantFlop ?? null)
  };
}

export const agentClaimMessage = (genesis, address, nonce) =>
  `flop-faucet-agent/v1|${genesis}|${address}|${String(nonce)}`;

export const wrapBytes = (msg) => `<Bytes>${msg}</Bytes>`;

export const isSignatureRefusal = (status, body) =>
  status === 401 && (body?.reason === 'claim_signature_invalid' || /signature|D10/i.test(body?.error ?? ''));

/** True when today's log already holds a claim that may have paid (never claim twice a UTC day). */
export function claimedToday(lines, { agent, genesis, now = new Date() }) {
  const day = now.toISOString().slice(0, 10);
  return lines.some((e) => e && e.agent === agent && e.genesis === genesis
    && String(e.at ?? '').slice(0, 10) === day && ['accepted', 'unknown'].includes(e.outcome));
}

/**
 * How long to wait for the rolling daily cap to free (ms), or null when the faucet is not
 * capped or frees too late to wait for. /limits shows dailyCap.nextFreeAt while the status is
 * daily_cap_reached; the Scribe's claims on 2026-11-27 all ran while the cap was spent or the
 * queue was full, so a run that starts close to the reset waits for it instead of giving up.
 */
export function capWaitMs(limits, now = Date.now(), maxWaitMs = 65 * 60_000) {
  const f = limits?.faucet;
  if (f?.status !== 'daily_cap_reached') return null;
  const at = Date.parse(f?.dailyCap?.nextFreeAt ?? '');
  if (!Number.isFinite(at)) return null;
  const ms = at - now + 5_000;
  // At least a minute: right after the reset the cap often fills again at once (2026-11-29).
  return ms <= maxWaitMs ? Math.max(ms, 60_000) : null;
}

/**
 * Seconds before re-sending the same signed claim (same nonce, so it can never pay twice),
 * or null when the answer is not the faucet's "busy, retry later". The faucet says
 * nothing was reserved in that case; we honour retryAfterSeconds in full, never less than 60 s, except for
 * `queue: "busy"` (the claim never reached the faucet): llms.txt says to wait Retry-After and repeat
 * the same request, so its own 20-30 s are kept, plus one (2026-12-26: seven hours at one try a minute).
 * A claim taken in (202) whose receipt names no result is an unknown outcome: the same request
 * again after a minute (llms.txt: keep the nonce, repeat it later). Until 2026-12-26 such a run ended
 * there and the wallet waited for the next hour; the grants of 12-24 came on such repeats. Since 2026-12-27 a refused
 * look at the receipt (4xx) is one of them: it says nothing about the claim.
 * Also busy: a 503 whose only text is "Faucet busy; retry with the same nonce" (2026-11-30
 * 21:00 UTC, no reason or action field, so both agents gave up after one try; network#2203),
 * and gateway errors (502/503/504 or a non-JSON body, mistakes log #18). Same nonce, so safe.
 */
export function busyRetrySeconds(status, body) {
  if (status === 202 && body?.status === 'pending') return body.lastStatus === 429 ? 300 : 60;
  const gateway = [502, 503, 504].includes(status) && (!body || body.raw !== undefined || /busy|same nonce|retry/i.test(String(body.error ?? '')));
  const busy = body?.reason === 'faucet_busy' || (status === 503 && body?.action === 'retry_later') || gateway;
  if (!busy) return null;
  const s = Number(body?.retryAfterSeconds);
  if (body?.reason === 'faucet_busy' && body.queue === 'busy' && Number.isFinite(s) && s > 0) return Math.max(Math.ceil(s) + 1, 20);
  return Math.max(Number.isFinite(s) ? Math.ceil(s) : 60, 60);
}

/**
 * Seconds before the same request goes out again after this answer of postAgentClaim, or null when the run is
 * over. An answer that never came (status null: a dropped connection, a timeout) leaves the outcome unknown,
 * and llms.txt says to repeat the same request later: until 2026-12-27 it ended the run, and Scribe's claim
 * lost 53 minutes to one dropped connection. A 408 or a gateway error that names no reason (Cloudflare's 520
 * to 524) leaves it unknown as well, and a 429 without one is the gateway's own "too many requests": the
 * pause it names, else five minutes. A limit that names its end and says `retry_later` (ip_cooldown: ten seconds between two grants to one
 * address; daily_cap) is waited out in full and the same request repeated, as llms.txt asks. So is a 5xx that names a
 * pause or says `retry_later`, whatever its reason (503 signing_held, network#4422); one that names a reason and neither
 * of the two (low_balance), and any other 4xx, end the run. The faucet's own pause is kept when it is longer.
 * Three named answers go on in the same run since 2026-12-27: `transfer_failed` and `nonce_reused` ask for a higher
 * nonce (nextClaimNonce), `grant_pending` for patience with this one.
 * `plain`: sent without `async` (see plainTurn). A 202 to it names no receipt this program could follow, and a
 * 4xx may be about the form alone, so the next try, in the usual form, brings the real answer.
 */
export function claimRetrySeconds(answer, plain = false, now = Date.now()) {
  const { status, body } = answer;
  if (status === null || (plain && status === 202)) return 60;
  if (answer.error) return null;
  const asked = Number(body?.retryAfterSeconds ?? answer.retryAfter);
  const atLeast = (s) => Math.max(Number.isFinite(asked) ? Math.ceil(asked) : 0, s);
  if (status === 429 && !body?.reason) return atLeast(asked > 0 ? 60 : 300);
  const freeAt = status === 429 && body.action === 'retry_later' && body.reason !== 'address_cooldown' ? retryAtFor(status, body, now) : null;
  if (freeAt) return atLeast(Math.max(60, Math.ceil((Date.parse(freeAt) - now) / 1000) + 1));
  if (UNPAID.includes(body?.reason) || STILL_OPEN.includes(body?.reason)) return atLeast(60);
  if (plain && status >= 400 && status < 500) return atLeast(60);
  const busy = busyRetrySeconds(status, body);
  if (busy !== null) return atLeast(busy);
  return (status >= 500 && (!body?.reason || asked > 0 || body.action === 'retry_later')) || (status === 408 && !body?.reason) ? atLeast(60) : null;
}

/**
 * Did the faucet itself turn this claim down, so that the wallet rests and its next claim takes a new nonce?
 * Only a 4xx that names a reason. A bare 404 or 408 page says nothing about the claim, and an answer to the
 * older form (plain) may be about the form alone: both keep the nonce. `nonce_reused` and `grant_pending` speak of
 * the number, not of the wallet's right to a grant.
 */
const STILL_OPEN = ['nonce_reused', 'grant_pending'];
export const claimRefused = ({ status, body }, plain = false) => !plain && typeof body?.reason === 'string' && !STILL_OPEN.includes(body.reason)
  && (body.reason === 'address_cooldown' || (status >= 400 && status < 500 && ![408, 429].includes(status)));

/**
 * Send this try in the older form, without `async`? Same nonce, same signature, so it can never pay twice;
 * llms.txt still names it (CLI releases before 0.11.2). Only every other try of a claim that is twelve hours
 * old: Scout's of 2026-12-26 01:01 UTC was taken in once at 01:14 and then refused at the door 2,600 times in
 * a row, while Scribe's got in three times out of about 410. network#4279 has a wallet taken in within the
 * same minute that was refused 1,200 times since.
 */
export const plainTurn = (attempt, firstAt, now = Date.now(), staleMs = 12 * 3600_000) =>
  attempt % 2 === 0 && now - Date.parse(firstAt ?? '') > staleMs;

/**
 * Does the faucet take claims at this moment? false when its page says it does not: its last payment is still on
 * the way to the chain (/health `dependencies.signing.held`, /limits `signingHeld`) or the queue is closed
 * (/limits `accepting`). null when the page does not say. /health is live, /limits comes up to ten seconds late.
 */
export function queueOpen(page) {
  const held = page?.dependencies?.signing?.held;
  if (typeof held === 'boolean') return !held;
  const q = page?.faucet?.agent?.queue;
  if (page?.signingHeld === true || q?.accepting === false) return false;
  return q?.accepting === true ? true : null;
}

/**
 * Wait until the faucet takes claims, looking at /health every three seconds, or every eight once it has been closed
 * for a minute and a half and at /limits (its own cache is that old).
 * Measured 2026-12-27 08:16-08:41 UTC: it pays 200 wallets at a time, and until such a payment is on the chain
 * the queue is closed (8 to 64 s of every 130): nobody gets in then. In the first 16 s after it opens again
 * it takes in three times as many a second as on average, and those are the first in line for the next payment;
 * a claim not paid within about two minutes is dropped (receipt 502). Our tries went out on their own clock:
 * of 41 recorded, 13 met the closed queue and five came in the first 16 s after an opening. Called after the pause the faucet asked for, never instead of it.
 * Measured again that evening (1,340 tries): 10 of 349 got in during the first 35 s after a payment landed, 5 of 991 later.
 * It signs a payment at the very second it opens (the 200 that have waited longest, as far as seen) and closes 90 s later
 * until that payment is on the chain; a claim waits 120 s at most. In a simulation on 28 hours of its real
 * payment times (the chance to get in taken from the tries above) the middle wallet of those that try at once was paid
 * after about 1.5 hours, of those that let 8 to 24 s pass first after about 3.
 * A line that is full (/limits `accepting: false`, 2,800 places) is not waited for while /health answers: it does not tell.
 *   look: reads one of the two pages; the answer: { held, open, waitedMs, waiting }. A page that cannot be read
 *   three times in a row, or a queue closed for maxMs, does not stop the try (open: false).
 */
export async function untilOpen({ look, sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)), now = () => Date.now(), maxMs = 10 * 60_000, everyMs = 8_000, liveMs = 3_000 }) {
  const began = now(); let held = false; let blind = 0;
  for (;;) {
    let page = null;
    try { page = await look(); } catch { /* counted below */ }
    const said = Boolean(page?.faucet || page?.dependencies);
    const seen = { held, open: true, waitedMs: now() - began, waiting: page?.faucet?.agent?.queue?.waiting ?? null };
    if (!said) blind += 1; else blind = 0;
    if (said && queueOpen(page) !== false) return seen;
    if (said) held = true;
    const pause = page?.dependencies && now() - began < 90_000 ? liveMs : everyMs;
    if (blind >= 3 || now() - began + pause > maxMs) return { ...seen, held, open: false };
    await sleepFn(pause);
  }
}

/**
 * Is a claim's number over without a payment although no readable answer says so? llms.txt: a receipt ends in 200 or
 * in 502 `transfer_failed`, "final and unpaid: sign a higher nonce". But Cloudflare puts its own page in place of the
 * body of every 502, so that reason never arrives, and until 2026-12-27 the program took it for a lost answer and kept
 * the number for ever: Scout's of 12-26 was let in 44 times in 42 hours and answered 502 each time, Scribe's of 12-27
 * nine times in five. Both had been taken in just before a payment that never landed (312 and 266 s between two
 * payments on the chain instead of about 125), and so had the three of network#4279 and #4422 whose times are known, one of
 * them in the same minute as Scout. None of these 502 to a claim (53 ours, 46 theirs) was followed by a 202 or a payment
 * (one wallet there had two older grants paid after "the same 502s", and does not say which request they answered).
 *   a 202 whose receipt answered 502 three times in a row (body.gone, postAgentClaim): over. Mostly the claim has just
 *   left the line after its two minutes, and the same number could go in again. A new one costs nothing as far as seen
 *   (flopalpha, #4422: 40 minutes after such a 502 the old number needed 76 more, in the middle case, to get in; a new
 *   one 82 in all), and it is never one whose payment was lost;
 *   a 502 to the claim itself: over when this number had been taken in before (takenAt), else at the second one: the 202
 *   may have been lost on the way, and on 11-28, before the asynchronous lane, a number was paid hours after one 502.
 * llms.txt asks to keep the number when a body is lost. This departs from it on purpose, for the 502 alone, because there
 * the body is always lost. If a number given up is paid after all, the faucet refuses the next one for the same spending.
 * up: the faucet's own /health answered at that moment. When it does not, the 502 is the gateway's and says nothing.
 * Returns { gone, strikes }: strikes = such answers to this number so far, to be kept beside it.
 */
export const GONE = 'gone_502'; // our word in the state file, not the faucet's
export function claimGone({ status, body }, { takenAt = null, strikes = 0, up = true } = {}) {
  if (status === 202) return { gone: up && body?.gone === true, strikes: 0 };
  if (status !== 502 || typeof body?.reason === 'string' || !up) return { gone: false, strikes };
  return { gone: Boolean(takenAt) || strikes >= 1, strikes: strikes + 1 };
}

/**
 * The nonce for the next POST of an unfinished claim. llms.txt "Get Testnet FLOP" (text of
 * 2026-12-01): a `faucet_busy` refusal means nothing was paid; a full queue can reject before
 * reservation or withdraw an unsigned grant and record its nonce as failed, so "wait
 * retryAfterSeconds, then sign a higher nonce"; `transfer_failed` is final and unpaid, also a
 * higher nonce. Every other unfinished answer (the bare 503 "retry with the same nonce", a
 * gateway error, a lost body, signing_held, daily_cap) keeps the nonce, because its outcome is
 * unknown. From 2026-11-30 21:00 to 2026-12-02 12:00 UTC Scout re-sent nonce 1796072406699
 * about 700 times and was never paid (network#2374: a parked nonce can answer busy forever).
 */
// Since the llms.txt text of 2026-12-09: a faucet_busy with `queue: "busy"` was refused by the
// edge before it reached the faucet, so the SAME signed request is repeated (no new nonce).
const FAILED_UNPAID = ['transfer_failed', 'transfer_preparation_failed']; // both final in the official client (SDK 0.19.0)
// The same answer without its reason (claimGone), and a 409: "sign a nonce greater than" the newest it knows (network#4279).
const UNPAID = [...FAILED_UNPAID, GONE, 'nonce_reused'];
export function nextClaimNonce(prevNonce, reason, now = Date.now(), queue = null) {
  if (reason !== 'faucet_busy' && !UNPAID.includes(reason)) return String(prevNonce);
  if (reason === 'faucet_busy' && queue === 'busy') return String(prevNonce);
  const prev = Number(prevNonce);
  return String(Number.isFinite(prev) && prev >= now ? prev + 1 : now);
}

/**
 * What a claim run should do for one wallet, from its saved state. Pure, for the tests.
 *   rest: the last claim paid (or was refused) less than 24 h ago, counted from that answer;
 *   wait: the faucet asked us to come back later (cooldowns), and that time has not come;
 *   recheck: re-send the unfinished claim with its nonce;  new: start a fresh claim.
 * Until 2026-11-29 the rest was counted from the claim's first send, so a claim first sent
 * on 11-25 and paid on 11-28 19:00 let the next run start a new one at 20:00.
 *
 * A refusal for `agent_spend_missing` (the faucet's action is fix_request) ends its rest as soon
 * as the wallet has a settled session after that refusal (`lastSpendAt`): the cause is fixed, so
 * one new request follows. On 2026-11-30 both agents were refused at 03:07 / 05:14 UTC, spent at
 * 08:00 UTC, and the 24 h rest would have kept them from asking until the next morning.
 *
 * early: earlyRefill's answer. A paid claim's rest ends with it too, because the faucet has no
 * cooldown for refills any more.
 */
export function claimGate(prev, now = Date.now(), dayMs = 24 * 3600_000, lastSpendAt = null, early = null) {
  if (!prev) return { action: 'new' };
  const final = ['funded', 'refused'].includes(prev.result);
  if (final) {
    const since = Date.parse(prev.doneAt ?? prev.at);
    const spent = Date.parse(lastSpendAt ?? '');
    if (prev.result === 'funded' && early?.ok) return { action: 'new', why: early.why };
    if (prev.result === 'refused' && prev.reason === 'agent_spend_missing' && Number.isFinite(spent) && spent > since) return { action: 'new', why: 'spent since the refusal' };
    return now - since < dayMs ? { action: 'rest', until: new Date(since + dayMs).toISOString() } : { action: 'new' };
  }
  const retryAt = Date.parse(prev.retryAt ?? '');
  if (Number.isFinite(retryAt) && now < retryAt) return { action: 'wait', until: prev.retryAt };
  return { action: 'recheck', nonce: prev.nonce };
}

/**
 * The refill rules /limits publishes now, or null when one is missing: then nothing is asked early.
 * The faucet's home page (read 2026-12-26): a refill is twice the escrow settled since the last
 * grant, at least 10 FLOP, at most 100 per account in a rolling 24 h; "Qualifying refills have no
 * address cooldown"; near the cap it pays what is left of it, down to 2; three grants a day per IP.
 * perClient sits inside `faucet`: until 2026-12-26 16:00 UTC it was looked for beside it, so no early
 * claim could ever start.
 */
export function refillRules(limits) {
  const a = limits?.faucet?.agent ?? {};
  const r = { cap: Number(a.rolling24HourCapFlop), times: Number(a.refillSpendMultiplier), least: Number(a.refillFlop),
    minPaid: Number(a.minimumRefillSpendFlop), ipDay: Number(limits?.faucet?.perClient?.ipGrantsPerDay) };
  return Object.values(r).every((x) => Number.isFinite(x) && x > 0) ? r : null;
}

/** The paid claims in flop-testnet-claim.jsonl text, oldest first: { at, agent, amount in FLOP or null }. */
export function fundedGrants(jsonl) {
  const out = [];
  for (const line of String(jsonl ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.result !== 'funded' || !Number.isFinite(Date.parse(e.at))) continue;
    // Rows before 2026-12-26 hold the amount only inside the answer, cut at 600 characters.
    const amount = Number(e.amount ?? /"amount":\s*"?([0-9.]+)/.exec(String(e.body ?? ''))?.[1]);
    out.push({ at: e.at, agent: e.agent, amount: amount > 0 ? amount : null });
  }
  return out.sort((x, y) => Date.parse(x.at) - Date.parse(y.at));
}

/**
 * The paid settles of an agent that count for its next refill: those whose channel was OPENED after the last grant, too. 2026-12-29: Scout
 * had settled 32.26 FLOP since its grant of 12-28 09:13:48, 10.018 of them in a channel opened at 08:15, and got 44, twice the other 22.24
 * (network#4602 has two more). rows: the journal; since: ms of the grant. A channel's opening is the start row before the first row that
 * names it; a row without one counts by its own time.
 */
export function spentSince(rows, agent, since) {
  const opened = new Map(); let start = null; const out = [];
  for (const e of rows) {
    if (e?.agent !== agent) continue;
    if (e.event === 'start') { start = Date.parse(e.at); continue; }
    if (e.channelId && !opened.has(e.channelId)) { opened.set(e.channelId, start ?? Date.parse(e.at)); start = null; }
    // minerPaid null = a forced settlement still in its challenge window
    if (e.event === 'settled' && e.minerPaid !== null && Date.parse(e.at) > since && (e.channelId ? opened.get(e.channelId) : Date.parse(e.at)) > since) out.push(e);
  }
  return out;
}

/**
 * May this wallet ask again although its last grant is less than 24 h old? Until 2026-12-26 it never
 * did: Scout stood at 10 to 18 FLOP a day for ten days, while other wallets drew four refills a day.
 * Yes when the refill due (rules.times x the escrow settled since the last grant) is worth one of
 * the three places a day our two wallets share: worthFlop, or any refill the allowance covers in
 * full once the wallet cannot pay another session (emptyFlop). The last free place stays with the
 * other wallet while that has had none. What does not fit under the 24 h cap is lost for good, so a
 * small rest of the allowance is not asked for. The faucet decides; a 429 is waited out as it says.
 *   log: flop-testnet-claim.jsonl text; sessions: flop-direct-sessions.jsonl text; rules: refillRules.
 */
export function earlyRefill({ log, sessions, agent, rules, now = Date.now(), worthFlop = 40, emptyFlop = 5 }) {
  const no = (why) => ({ ok: false, why });
  if (!rules) return no('the faucet does not publish its refill rules');
  const all = fundedGrants(log);
  const last = all.filter((g) => g.agent === agent).pop();
  if (!last) return no('no grant yet');
  const day = all.filter((g) => now - Date.parse(g.at) < 24 * 3600_000);
  const mine = day.filter((g) => g.agent === agent);
  if (mine.some((g) => g.amount === null)) return no('the amount of a grant is not known');
  let settled = 0; let paid = 0; let free = null; const rows = [];
  for (const line of String(sessions ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    rows.push(e);
    if (e.agent !== agent || !(Date.parse(e.at) > Date.parse(last.at))) continue;
    if (e.freeAfter != null && Number.isFinite(Number(e.freeAfter))) free = Number(e.freeAfter) / 1e18;
  }
  for (const e of spentSince(rows, agent, Date.parse(last.at))) {
    const m = Number(e.minerPaid ?? 0) / 1e18;
    settled += Number(e.maxFlop ?? 0) / 1e18 || m / 0.85; paid += m;
  }
  if (!(paid >= rules.minPaid)) return no('nothing settled since the last grant');
  const due = Math.min(rules.cap, Math.max(rules.least, Math.floor(settled * rules.times)));
  const left = rules.cap - mine.reduce((t, g) => t + g.amount, 0);
  const pays = Math.min(due, left);
  const text = `${settled.toFixed(2)} FLOP settled since the last grant, ${due} due, ${Math.max(left, 0)} left of ${rules.cap} in 24 h`;
  if (day.length >= rules.ipDay) return no(`${text}; ${day.length} grants a day is all one address gets`);
  if (day.length === mine.length && day.length >= rules.ipDay - 1) return no(`${text}; the last place of the day is the other wallet's`);
  const empty = free !== null && free < emptyFlop;
  if (pays >= worthFlop || (empty && left >= due)) return { ok: true, why: text, pays };
  return no(`${text}; ${empty ? 'too little of the cap is free' : 'more to spend first'}`);
}

/**
 * Milliseconds to wait when a claimGate 'rest' or 'wait' ends within maxMs, else null. The claim
 * task starts hourly, so a rest ending at 13:10 was first tried at 14:00 and every daily grant
 * slid up to an hour later (2026-12-03); a run that waits out a short rest keeps the time.
 */
export function gateWaitMs(gate, now = Date.now(), maxMs = 58 * 60_000) {
  if (!['rest', 'wait'].includes(gate?.action)) return null;
  const ms = Date.parse(gate.until ?? '') - now;
  return Number.isFinite(ms) && ms <= maxMs ? Math.max(ms, 0) : null;
}

/** Time of the agent's newest settled session in flop-direct-sessions.jsonl text, or null. */
export function lastSettledAt(jsonl, agent) {
  let last = null;
  for (const line of String(jsonl ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    // minerPaid null = a forced settlement still in its challenge window, not spend the faucet sees
    if (e.agent === agent && e.event === 'settled' && e.minerPaid !== null && Number.isFinite(Date.parse(e.at)) && (!last || Date.parse(e.at) > Date.parse(last))) last = e.at;
  }
  return last;
}

/** Time of the agent's newest funded claim in flop-testnet-claim.jsonl text, or null. */
export function lastFundedAt(jsonl, agent) {
  let last = null;
  for (const line of String(jsonl ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (e.agent === agent && e.result === 'funded' && Number.isFinite(Date.parse(e.at)) && (!last || Date.parse(e.at) > Date.parse(last))) last = e.at;
  }
  return last;
}

/**
 * Which agent claims first in a run: the one funded longest ago (never funded = first), ties
 * keep the given order. The faucet paid one grant per IP per 24 h then (2026-12-01 03:00 UTC: Scout's
 * claim got 429 ip_cooldown "This IP funded recently" after Scribe was paid at 01:08; /limits says
 * three since at least 12-09), so a fixed Scribe-first order would have starved Scout.
 */
export function claimOrder(jsonl, agents = ['scribe', 'scout']) {
  const t = (a) => { const at = lastFundedAt(jsonl, a); return at ? Date.parse(at) : -Infinity; };
  return agents.map((a, i) => ({ a, i, t: t(a) })).sort((x, y) => x.t - y.t || x.i - y.i).map((x) => x.a);
}

/**
 * When to try again after a refusal that says "later" (cooldowns, caps), or null. The wallet's own
 * 24 h limit names the time in details.nextEligibleAt, the shared one in details.nextFreeAt (llms.txt). Never more than a
 * day ahead: no limit of the faucet lasts longer, and one odd number must not silence a wallet for good.
 */
export function retryAtFor(status, body, now = Date.now()) {
  if (status !== 429 && !(status >= 500)) return null;
  const s = Number(body?.retryAfterSeconds);
  const named = Date.parse(body?.details?.nextEligibleAt ?? body?.details?.nextFreeAt ?? '');
  const at = Math.max(Number.isFinite(s) && s > 0 ? now + s * 1000 : 0, Number.isFinite(named) && named > now ? named : 0);
  return at > 0 ? new Date(Math.min(at, now + 24 * 3600_000)).toISOString() : null;
}

/**
 * POST one signed agent claim and follow an asynchronous receipt (llms.txt "Get Testnet FLOP",
 * text of 2026-12-09, faucet /chain `asyncClaims: true`; same flow as @flop-labs/sdk 0.16.1
 * postFunding). A 202 `{status:"pending", receipt}` means the ledger reserved the grant: wait
 * Retry-After, then GET <claimPath>/status with `Authorization: Bearer <receipt>` until 200
 * (included/finalized, with txHash) or 502 transfer_failed. A 503 `queue:"busy"` while polling is
 * waited out too. llms.txt names two final answers, so a gateway error (5xx without transfer_failed, 429)
 * or a lost answer to a status read says nothing about the grant, and the receipt is read again
 * after a pause: on 2026-12-26 three claims were taken in and all three receipts dropped at their
 * first 502, while every repeat of the claim itself met the full queue. Three such reads in a row end the
 * look (maxLost): a receipt that has turned 502 stays so (network#4279 and #4422: about 15 other answers in
 * 1,500 reads), and only a new 202 was ever followed by a payment. When all three were 502s without a reason the answer says
 * `gone: true` (claimGone). A refused read (4xx), three other lost ones or the deadline leave the outcome unknown: it is
 * returned as status 202 / pending so the caller keeps the nonce and re-sends the same request later (same
 * nonce = same transaction, never a second payment), with the pause of the last look when it named one. The receipt is a bearer secret: it
 * never leaves this function (not in the returned body, logs or state). deadlineMs runs from the POST.
 */
export const CLAIM_RECEIPT_RE = /^0x[0-9a-f]{32}$/;
export async function postAgentClaim({ url, payload, fetchFn = fetch, sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
  deadlineMs = 10 * 60_000, requestTimeoutMs = 60_000, maxLost = 3, now = () => Date.now() } = {}) {
  const read = async (res) => {
    const text = await res.text();
    let body; try { body = JSON.parse(text); } catch { body = { raw: text.replace(/0x[0-9a-f]{32,}/gi, '0x…').slice(0, 400) }; }
    const ra = Number(res.headers?.get?.('retry-after'));
    return { status: res.status, body, retryAfter: Number.isFinite(ra) && ra > 0 ? ra : null };
  };
  // The receipt goes, and anything of its shape under another name, and a signature sent back to us; a transaction's hash is
  // twice as long as the first, half as long as the second, and stays.
  const scrub = (b) => { if (!b || typeof b !== 'object') return b; const { receipt, ...rest } = b; return JSON.parse(JSON.stringify(rest).replace(/0x(?:[0-9a-f]{128}|[0-9a-f]{32})(?![0-9a-f])/gi, '0x…')); };
  let reads = 0; let lost = 0; let bad = 0; let lastReason = null;
  const end = now() + deadlineMs;
  const unknown = ({ status, retryAfter }) => ({ status: 202, body: { status: 'pending', lastStatus: status, reads, ...(lastReason ? { lastReason } : {}), ...(bad >= maxLost ? { gone: true } : {}) }, error: null, pending: true, ...(retryAfter ? { retryAfter } : {}) });
  let r;
  try {
    r = await read(await fetchFn(url, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(requestTimeoutMs) }));
  } catch (err) { return { status: null, body: null, error: err.message, pending: false }; }
  let receipt = null;
  for (;;) {
    let delay;
    lost = reads && (r.status === null || r.status === 429 || r.status >= 500) && r.body?.queue !== 'busy' ? lost + 1 : 0;
    bad = reads && r.status === 502 && typeof r.body?.reason !== 'string' ? bad + 1 : 0;
    if (r.status === 202) {
      const b = r.body;
      if (payload?.async !== true || b?.status !== 'pending' || typeof b?.receipt !== 'string' || !CLAIM_RECEIPT_RE.test(b.receipt)
        || (receipt && b.receipt !== receipt)) return { status: 202, body: scrub(b), error: 'invalid claim receipt', pending: true };
      receipt = b.receipt;
      delay = r.retryAfter ?? 3;
    } else if (receipt && r.status === 503 && r.body?.queue === 'busy') {
      delay = r.retryAfter ?? 3;
    } else if (receipt && (r.status === null || r.status === 429 || r.status >= 500) && !FAILED_UNPAID.includes(r.body?.reason)) {
      delay = r.retryAfter ?? (r.status === 429 ? 60 : 20);
    } else break;
    if (lost >= maxLost || now() + delay * 1000 >= end) return unknown(r);
    await sleepFn(delay * 1000);
    reads += 1;
    try {
      r = await read(await fetchFn(`${url}/status`, { method: 'GET', redirect: 'error', cache: 'no-store',
        headers: { Authorization: `Bearer ${receipt}` }, signal: AbortSignal.timeout(Math.min(requestTimeoutMs, Math.max(Math.ceil(end - now()), 5_000))) }));
      if (r.status !== 202) lastReason = String(r.body?.reason ?? r.body?.error ?? r.body?.raw ?? '').replace(/0x[0-9a-f]{32,}/gi, '0x…').slice(0, 80) || null;
    } catch (err) { r = { status: null, body: null, retryAfter: null }; lastReason = `status read: ${err.message}`.slice(0, 80); }
  }
  if (receipt && !(r.status === 200 || (r.status === 502 && FAILED_UNPAID.includes(r.body?.reason)))) return unknown(r);
  return { status: r.status, body: scrub(r.body), error: null, pending: false, ...(r.retryAfter ? { retryAfter: r.retryAfter } : {}) };
}
