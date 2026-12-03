/**
 * What the unattended spend run (auto-spend.mjs) may do, decided from the session journal
 * and the agent's free balance before any key is touched. No imports, so the repo's tests
 * reach it without the chain's node_modules.
 *
 * Scored phase (vouchers live from Testnet block 448,897, @flop_labs 2026-11-30): an agent's
 * voucher equals the escrow of a cooperatively settled session, and the faucet's next grant
 * waits for a finalized spend of the previous one (403 agent_spend_missing). So every grant
 * is spent the same day, in one session per agent, to an independent miner whose operator
 * invites outside buyers (tensormesh, flop-labs/network#1884), keeping a fee reserve.
 *
 * Lessons built in (FLOP mistakes log #24): turn timeouts made the SDK file
 * computeChannel.timeout on miners edge-03 / edge-04, so answers stay short (384 tokens),
 * a miner that failed us is skipped for 24 h, and an agent stops after two failures a day.
 */

export const MILLI = 10n ** 15n;
export const SPEND_POLICY = Object.freeze({
  reserveMilli: 300n,        // open + settle fees stay on hand (a session costs ~0.01-0.03)
  minEscrowMilli: 900n,      // tensormesh refuses opens below 0.9 FLOP (402, refunded)
  capMilli: 12000n,          // direct-session --scored cap; a refill grant is 10 FLOP
  maxFailsPerDay: 2,
  failPauseMs: 45 * 60_000,
  inflightMs: 40 * 60_000,   // a session start younger than this without an end = still running
  avoidMinerMs: 24 * 3600_000,
  // 2026-12-02 16:20 UTC: the picker allowed a 9.991 FLOP escrow, seconds later the miner's own
  // /session/open refused it (fee multiplier 4.6, min 15 FLOP); the open was already signed and
  // ~0.085 FLOP of fees were lost. The multiplier moved 3.3 -> 5.4 within two minutes that day,
  // so while fees are raised the escrow must clear the published minimum by half again, and
  // auto-spend asks the picker twice (recheckMs apart) before it signs.
  // 2026-12-03: since 12-02 ~21:00 UTC tensormesh no longer scales the minimum with the fee
  // multiplier; it publishes a flat 9-10 FLOP at any fee level (operator, network#1884,
  // 12-02 23:38 and 12-03 07:09 UTC: "our 40 miners take it from 9 FLOP"; the picker answered
  // min 9.5 at 7.97x). Half again over that can never be met by a 10 FLOP grant, and Scribe's
  // grant sat unspent for 18 h. A thin margin stays, and the two looks stay.
  // 2026-12-03 08:23 UTC: that was wrong. The picker said min 9, the miner (edge-28) refused the
  // open: "chain fees are 4.1 times normal ... cost the miner about 11.1 FLOP in fees. Open with
  // at least 13.1 FLOP" (0.18 FLOP of fees lost). The miner's own gate still scales with fees:
  // about 2.7 FLOP of cost per 1x (12.2 at 4.62x, 11.1 at 4.08x) plus 2-2.8 FLOP. So while fees
  // are raised the escrow must cover 2.75 FLOP per 1x plus 3, whatever the picker publishes.
  feeCalmMultiplier: 1.2,
  minerFeePerMultMilli: 2750,
  minerFeeMarginMilli: 3000n,
  recheckMs: 150_000
});

/** A miner's or the picker's chain-fee gate: nobody's fault, the same miner is fine once fees fall. */
export const isFeeGate = (text) => /chain fees are [\d.]+ times normal|"min_flop_now"|escrow_below_minimum/.test(String(text ?? ''));
const DAY_MS = 24 * 3600_000;

/** Journal lines (flop-direct-sessions.jsonl text) as objects, bad lines skipped. */
export function readJournal(jsonl) {
  const out = [];
  for (const line of String(jsonl ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e && Number.isFinite(Date.parse(e.at))) out.push(e); } catch { /* skip */ }
  }
  return out;
}

/** Escrow in milli-FLOP for this free balance (base units), or null when below the minimum. */
export function escrowMilli(free, policy = SPEND_POLICY) {
  const m = BigInt(free) / MILLI - policy.reserveMilli;
  if (m < policy.minEscrowMilli) return null;
  return m > policy.capMilli ? policy.capMilli : m;
}

/** May this agent start a session now? */
export function spendGate(journal, agent, now = Date.now(), policy = SPEND_POLICY) {
  const mine = journal.filter((e) => e.agent === agent);
  const last = mine[mine.length - 1];
  if (last?.event === 'start' && now - Date.parse(last.at) < policy.inflightMs) return { ok: false, why: `a session started ${last.at} has no result yet` };
  // A settled session after a failure shows the path works again, so only failures since the
  // agent's last settle count (2026-12-01: Scribe's 10 FLOP grant sat 7.5 h because of two
  // failures on 11-30 08:22 / 08:42 that a settle at 08:46 had already followed).
  const lastSettle = Math.max(-Infinity, ...mine.filter((e) => e.event === 'settled').map((e) => Date.parse(e.at)));
  const fails = mine.filter((e) => e.event === 'failed' && now - Date.parse(e.at) < DAY_MS && Date.parse(e.at) > lastSettle);
  if (fails.length >= policy.maxFailsPerDay) return { ok: false, why: `${fails.length} failed sessions in 24 h; a person looks first` };
  const lastFail = fails[fails.length - 1];
  if (lastFail && now - Date.parse(lastFail.at) < policy.failPauseMs) return { ok: false, why: `last session failed at ${lastFail.at}; pausing` };
  return { ok: true, why: 'clear' };
}

/** Miners that failed any of our sessions in the last 24 h (no ack, turn timeout, any error). */
export function avoidMiners(journal, now = Date.now(), policy = SPEND_POLICY) {
  const out = new Set();
  for (const e of journal) if (e.event === 'failed' && e.miner && !isFeeGate(e.error) && now - Date.parse(e.at) < policy.avoidMinerMs) out.add(e.miner);
  return out;
}

const SS58 = /^5[1-9A-HJ-NP-Za-km-z]{46,47}$/;
const ENDPOINT = /^https:\/\/edge-\d{1,3}\.f\.tensormesh\.app$/;
const MODEL = /^qwen\/qwen3-(8b|14b)$/;

/** Is a /api/pick answer one we may open a channel to, for this escrow? */
export function checkPick(pick, escrow, avoid = new Set(), policy = SPEND_POLICY) {
  if (!pick || typeof pick !== 'object') return { ok: false, why: 'no pick' };
  // The picker's own refusal (e.g. its chain-fee gate) is the reason to log, not the missing miner.
  if (pick.miner === undefined && typeof pick.error === 'string') return { ok: false, why: `picker refused: ${pick.error.slice(0, 200)}` };
  if (!SS58.test(String(pick.miner))) return { ok: false, why: 'miner is not an ss58 address' };
  if (!ENDPOINT.test(String(pick.endpoint))) return { ok: false, why: `endpoint ${pick.endpoint} is not a tensormesh edge` };
  if (!MODEL.test(String(pick.model))) return { ok: false, why: `model ${pick.model} not allowed` };
  const min = Number(pick.min_escrow_flop);
  if (!Number.isFinite(min) || BigInt(Math.ceil(min * 1000)) > BigInt(escrow)) return { ok: false, why: `min escrow ${pick.min_escrow_flop} above ${escrow} milli` };
  const mult = Number(pick.fee_multiplier);
  if (Number.isFinite(mult) && mult > policy.feeCalmMultiplier) {
    const need = BigInt(Math.ceil(mult * policy.minerFeePerMultMilli)) + policy.minerFeeMarginMilli;
    if (need > BigInt(escrow)) return { ok: false, why: `fees ${mult.toFixed(2)}x normal: a miner's own gate asks about ${need} milli at open, above ${escrow} milli` };
  }
  if (pick.free_slots !== undefined && !(Number(pick.free_slots) > 0)) return { ok: false, why: 'no free slots' };
  if (avoid.has(pick.miner)) return { ok: false, why: `miner ${pick.miner.slice(0, 8)}… failed us in the last 24 h` };
  return { ok: true, why: 'tensormesh edge, within escrow' };
}

const f6 = (v) => (v === null || v === undefined ? '?' : (Number(BigInt(v) / 10n ** 12n) / 1e6).toFixed(6));

/**
 * The session's work: an analysis of our own recent settled sessions (fees, G_n, tokens per
 * FLOP), which we read back to tune escrow size and miner choice. Real data each time.
 */
export function buildPrompt(journal) {
  const rows = journal.filter((e) => e.event === 'settled').slice(-6).map((e) => {
    const fee = e.spentTotal && e.maxFlop ? BigInt(e.spentTotal) - BigInt(e.maxFlop) : null;
    return `${e.at.slice(0, 16)} ${e.agent} miner ${String(e.miner).slice(0, 8)} model ${e.model} escrow ${f6(e.maxFlop)} minerPaid ${f6(e.minerPaid)} G_n ${e.aggregateGn ?? '?'} tokens ${e.completionTokens ?? '?'} buyerFees ${f6(fee)}`;
  });
  const fails = journal.filter((e) => e.event === 'failed').slice(-4).map((e) => `${e.at.slice(0, 16)} ${e.agent} miner ${String(e.miner).slice(0, 8)}: ${String(e.error).slice(0, 80)}`);
  return [
    'You analyse the paid inference sessions of two FLOP Testnet agents. Each session escrows FLOP, the miner is paid 85% on a cooperative settle, and the agent earns a voucher equal to the escrow.',
    'Recent settled sessions:', ...(rows.length ? rows : ['(none yet)']),
    'Recent failed sessions:', ...(fails.length ? fails : ['(none)']),
    'Compute for each settled session: buyer fees as a percent of escrow, FLOP of escrow per 1000 G_n, completion tokens per FLOP. Name any outlier, say whether failures cluster on a miner, and give one concrete recommendation for the next session (escrow size, token cap or miner choice). Under 200 words, plain text.'
  ].join('\n');
}
