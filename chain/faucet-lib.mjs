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
 * nothing was reserved in that case; we honour retryAfterSeconds, never less than 60 s.
 * Also busy: a 503 whose only text is "Faucet busy; retry with the same nonce" (2026-11-30
 * 21:00 UTC, no reason or action field, so both agents gave up after one try; network#2203),
 * and gateway errors (502/503/504 or a non-JSON body, mistakes log #18). Same nonce, so safe.
 */
export function busyRetrySeconds(status, body) {
  const gateway = [502, 503, 504].includes(status) && (!body || body.raw !== undefined || /busy|same nonce|retry/i.test(String(body.error ?? '')));
  const busy = body?.reason === 'faucet_busy' || (status === 503 && body?.action === 'retry_later') || gateway;
  if (!busy) return null;
  const s = Number(body?.retryAfterSeconds);
  return Math.min(Math.max(Number.isFinite(s) ? s : 60, 60), 300);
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
export function nextClaimNonce(prevNonce, reason, now = Date.now()) {
  if (!['faucet_busy', 'transfer_failed'].includes(reason)) return String(prevNonce);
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
 */
export function claimGate(prev, now = Date.now(), dayMs = 24 * 3600_000, lastSpendAt = null) {
  if (!prev) return { action: 'new' };
  const final = ['funded', 'refused'].includes(prev.result);
  if (final) {
    const since = Date.parse(prev.doneAt ?? prev.at);
    const spent = Date.parse(lastSpendAt ?? '');
    if (prev.result === 'refused' && prev.reason === 'agent_spend_missing' && Number.isFinite(spent) && spent > since) return { action: 'new', why: 'spent since the refusal' };
    return now - since < dayMs ? { action: 'rest', until: new Date(since + dayMs).toISOString() } : { action: 'new' };
  }
  const retryAt = Date.parse(prev.retryAt ?? '');
  if (Number.isFinite(retryAt) && now < retryAt) return { action: 'wait', until: prev.retryAt };
  return { action: 'recheck', nonce: prev.nonce };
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
    if (e.agent === agent && e.event === 'settled' && Number.isFinite(Date.parse(e.at)) && (!last || Date.parse(e.at) > Date.parse(last))) last = e.at;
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
 * keep the given order. The faucet pays one grant per IP per 24 h (2026-12-01 03:00 UTC: Scout's
 * claim got 429 ip_cooldown "This IP funded recently" after Scribe was paid at 01:08), and both
 * wallets come free at about the same hour, so a fixed Scribe-first order would starve Scout.
 */
export function claimOrder(jsonl, agents = ['scribe', 'scout']) {
  const t = (a) => { const at = lastFundedAt(jsonl, a); return at ? Date.parse(at) : -Infinity; };
  return agents.map((a, i) => ({ a, i, t: t(a) })).sort((x, y) => x.t - y.t || x.i - y.i).map((x) => x.a);
}

/** When to try again after a refusal that says "later" (cooldowns), or null. */
export function retryAtFor(status, body, now = Date.now()) {
  if (status !== 429) return null;
  const s = Number(body?.retryAfterSeconds);
  return Number.isFinite(s) && s > 0 ? new Date(now + s * 1000).toISOString() : null;
}
