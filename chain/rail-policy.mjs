/**
 * What the FLOP rail service will sign, decided before any key is touched. No imports,
 * so the repo's tests reach it without the chain's node_modules.
 *
 * The service holds the Scribe key (payer) and the Scout key (payee) for tclk deals on
 * the flop-htlc rail on FLOP Testnet. Every lock must pass `checkLock` against the
 * journal; every claim must pass `checkClaim`. Both return { ok, why }.
 *
 * Rules (user approval 2026-11-27 "viską tau leidžiu", within the airdrop rules):
 *   - native FLOP, hash lock, Testnet only (the service pins the genesis);
 *   - the payer is the Scribe; a payee may never be one of our own keys, so no deal
 *     is ever Scout <-> Scribe (circular, and worthless as evidence);
 *   - one lock per contract, ever, including after an uncertain submission;
 *   - per-lock and rolling-24 h caps, and short windows, so a counterparty that never
 *     delivers costs us fees and a refund wait, nothing more.
 */

export const FLOP = 10n ** 18n;
export const DEFAULT_POLICY = Object.freeze({
  maxLockPlanck: FLOP / 4n,          // 0.25 FLOP per deal
  dayCapPlanck: FLOP,                // 1 FLOP locked per rolling 24 h
  maxRefundAfterMs: 3 * 3600_000,    // refund window opens within 3 h of the lock
  minClaimWindowMs: 10 * 60_000,     // the payee gets at least 10 minutes to claim
  minFreeAfterLockPlanck: 2n * FLOP, // fees for the lock and the later refund stay on hand
  maxRpcLagBlocks: 30,               // the RPC's finalized head may trail the indexer's by this much
  maxExpiredPerPayee: 2,             // escrows a payee may let run out (no reveal, refunded) per week
});

/**
 * Is the RPC we sign through in sync? On 2026-11-27 wss://testnet.flop.network was
 * syncing with its finalized head 3,500 blocks (about 74 min) behind testnet.flopscan.io;
 * a lock anchored there would carry stale deadlines and would not verify for an hour.
 * Unknown counts as unhealthy: a lock waits, it is never guessed.
 *
 * When the indexer is down (2026-11-29: flopscan /api/stats answered "Era-T reader
 * unavailable" for hours), the RPC can still vouch for itself: not syncing, and its
 * finalized head within the same lag of its own best head. A node that is behind reports
 * isSyncing true (it did on 11-27), so that case still blocks.
 */
export function checkChainHealth({ rpcFinalized, indexerFinalized, syncing, rpcBest }, policy = DEFAULT_POLICY) {
  if (Number.isInteger(rpcFinalized) && !Number.isInteger(indexerFinalized) && Number.isInteger(rpcBest) && syncing === false) {
    const gap = rpcBest - rpcFinalized;
    if (gap >= 0 && gap <= policy.maxRpcLagBlocks) return { ok: true, why: `indexer unavailable; rpc not syncing, finalized within ${gap} blocks of its head` };
  }
  if (!Number.isInteger(rpcFinalized) || !Number.isInteger(indexerFinalized)) return { ok: false, why: 'chain height unknown' };
  const lag = indexerFinalized - rpcFinalized;
  if (lag > policy.maxRpcLagBlocks) return { ok: false, why: `rpc finalized #${rpcFinalized} trails the indexer #${indexerFinalized} by ${lag} blocks${syncing ? ' (node syncing)' : ''}` };
  return { ok: true, why: `rpc within ${Math.max(lag, 0)} blocks of the indexer` };
}

/**
 * Contracts the payer key has tried to lock, in journal order. `lock-pending` is written
 * by tclk-flop's persistPending, just before signing; `lock-unsent` follows only when the
 * rail failed before chain.open, so nothing was signed and the attempt is void.
 */
export function attempts(journal) {
  const out = new Map();
  for (const e of journal) {
    if (e.kind === 'lock-unsent') out.delete(e.contract);
    else if (['lock', 'lock-pending', 'lock-error'].includes(e.kind) && !out.has(e.contract)) out.set(e.contract, e);
  }
  return out;
}

/** Is `free` (base units) enough to lock `amount` and still pay the fees after it? */
export function checkFunds(free, amount, policy = DEFAULT_POLICY) {
  const need = BigInt(amount) + policy.minFreeAfterLockPlanck;
  return free >= need ? { ok: true, why: 'funded' } : { ok: false, why: `payer free ${free} below ${need} (amount plus fee reserve)` };
}

const DID = /^did:key:z6Mk[1-9A-HJ-NP-Za-km-z]{40,50}$/;
const DAY_MS = 24 * 3600_000;

/** Base units locked in the last 24 h, from journal entries { kind: 'lock', at, amount }. */
export function lockedInDay(journal, now) {
  // A contract counts once, from its first attempt: an uncertain submission may
  // still have locked the funds, so it is counted as if it did.
  let sum = 0n;
  for (const e of attempts(journal).values()) {
    if (now - Date.parse(e.at) < DAY_MS && /^[0-9]{1,30}$/.test(String(e.amount))) sum += BigInt(e.amount);
  }
  return sum;
}

/**
 * Escrows a payee let run out in the last 7 days: locked to them, then refunded to us
 * because they never claimed on chain. On 2026-11-28 one payee took three 0.1 FLOP locks an
 * hour apart, revealed each in the deal room without a work line, and never claimed: no
 * answer for us, no payment for them, only fees. The same pattern from one payee twice ends it.
 */
export function expiredFor(journal, payee, now) {
  const payeeOf = new Map();
  for (const e of journal) if (e.kind === 'lock' && e.payee) payeeOf.set(e.contract, e.payee);
  let n = 0;
  for (const e of journal) if (e.kind === 'refund' && payeeOf.get(e.contract) === payee && now - Date.parse(e.at) < 7 * DAY_MS) n++;
  return n;
}

/** May the payer key lock these terms? */
export function checkLock(terms, { payerDid, ownDids, journal = [], now = Date.now(), policy = DEFAULT_POLICY }) {
  const no = (why) => ({ ok: false, why });
  if (!terms || typeof terms !== 'object') return no('no terms');
  if (terms.asset !== 'FLOP') return no(`asset ${terms.asset} is not FLOP`);
  if (terms.lock !== 'hash') return no(`lock ${terms.lock} is not hash`);
  if (!/^[0-9]{1,30}$/.test(String(terms.amount)) || BigInt(terms.amount) <= 0n) return no('amount must be positive base units');
  if (terms.payer !== payerDid) return no('payer is not the Scribe');
  if (!DID.test(String(terms.payee))) return no('payee is not an Ed25519 did:key');
  if (ownDids.includes(terms.payee)) return no('payee is one of our own keys');
  if (!/^0x[0-9a-f]{64}$/.test(String(terms.contract))) return no('malformed contract id');
  if (!/^0x[0-9a-f]{64}$/.test(String(terms.statement))) return no('malformed statement');
  const amount = BigInt(terms.amount);
  if (amount > policy.maxLockPlanck) return no(`amount ${amount} above the per-deal cap ${policy.maxLockPlanck}`);
  if (terms.claimByMs - now < policy.minClaimWindowMs) return no('claim window too short');
  if (terms.refundAfterMs <= terms.claimByMs) return no('refundAfterMs must follow claimByMs');
  if (terms.refundAfterMs - now > policy.maxRefundAfterMs) return no('refund window too far away');
  if (attempts(journal).has(terms.contract)) return no('this contract was already locked or attempted');
  const expired = expiredFor(journal, terms.payee, now);
  if (expired >= policy.maxExpiredPerPayee) return no(`payee let ${expired} escrows expire unclaimed this week`);
  const day = lockedInDay(journal, now);
  if (day + amount > policy.dayCapPlanck) return no(`rolling 24 h cap: ${day} locked, ${amount} more would pass ${policy.dayCapPlanck}`);
  return { ok: true, why: 'within policy' };
}

/** May the payee key claim? Only escrows whose payee is the Scout. */
export function checkClaim(terms, { payeeDid }) {
  if (terms?.payee !== payeeDid) return { ok: false, why: 'escrow payee is not the Scout' };
  if (terms.asset !== 'FLOP' || terms.lock !== 'hash') return { ok: false, why: 'not a FLOP hash lock' };
  return { ok: true, why: 'payee is the Scout' };
}
