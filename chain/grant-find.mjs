// Did the faucet pay a claim whose receipt never told us? Read from the finalized chain, signs nothing.
//
// 2026-12-28: Scribe's claim was taken in at 04:52:51 UTC, the run ended while its receipt still said "pending", and
// 100 FLOP came four minutes later. The program went on asking with the paid number, got "queue full" about ninety
// times an hour, and would have counted the next refill from the hour the faucet at last let it in: everything
// settled until then would have been missing in it.
//
// The faucet pays 200 wallets in one transaction, one after the other, so its account's nonce says in which
// blocks to look: a few dozen reads in place of the events of several hundred blocks.
import { rpcRetry, blockBefore, withHistory } from './settle-find.mjs';

export const FAUCET_SIGNER = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';

/** The payment of the faucet to address among one block's events: { planck, index } or null. */
export function grantEvent(events, address, from = FAUCET_SIGNER) {
  for (const { event, phase } of events) {
    if (event?.section !== 'balances' || event?.method !== 'Transfer') continue;
    if (String(event.data[0]) !== from || String(event.data[1]) !== address) continue;
    return { planck: BigInt(event.data[2].toString()), index: phase?.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : (phase?.applyExtrinsic ?? null) };
  }
  return null;
}

/** The blocks in (lo, hi] where a number that only grows has grown, oldest first. valueAt(n) reads it at block n. */
export async function stepBlocks(valueAt, lo, hi, atLo = null, atHi = null) {
  const a = atLo ?? await valueAt(lo); const b = atHi ?? await valueAt(hi);
  if (a === b) return [];
  if (hi - lo === 1) return [hi];
  const mid = (lo + hi) >> 1; const m = await valueAt(mid);
  return (await Promise.all([stepBlocks(valueAt, lo, mid, a, m), stepBlocks(valueAt, mid, hi, m, b)])).flat();
}

/**
 * The faucet's payment to address in the finalized blocks from fromMs on, spanMs long (a claim lives two minutes and
 * its payment has landed within ten): { block, at, amount in FLOP, txHash } or null.
 */
export async function findGrant(api, address, fromMs, { spanMs = 10 * 60_000 } = {}) {
  const head = await rpcRetry(async () => (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber());
  const lo = await blockBefore(api, fromMs);
  const hi = Math.min(head, lo + Math.ceil(spanMs / 1000)); // a block takes over a second
  if (hi <= lo) return null;
  const at = async (n) => { const hash = await api.rpc.chain.getBlockHash(n); return { hash, state: await api.at(hash) }; };
  const blocks = await stepBlocks((n) => rpcRetry(async () => (await (await at(n)).state.query.system.account(FAUCET_SIGNER)).nonce.toNumber()), lo, hi);
  for (const n of blocks) {
    const hit = await rpcRetry(async () => {
      const { hash, state } = await at(n);
      const paid = grantEvent(await state.query.system.events(), address);
      if (!paid) return null;
      const txHash = paid.index === null ? null : (await api.rpc.chain.getBlock(hash)).block.extrinsics[paid.index]?.hash.toHex() ?? null;
      return { block: n, at: new Date(Number((await state.query.timestamp.now()).toBigInt())).toISOString(), amount: Number(paid.planck / 10n ** 12n) / 1e6, txHash };
    });
    if (hit) return hit;
  }
  return null;
}

/** findGrant on a connection of its own, at most maxMs long: its answer, null when there is no payment, { error } when the chain cannot be asked. */
export async function paidOnChain(address, fromMs, { spanMs = undefined, maxMs = 4 * 60_000, find = findGrant } = {}) {
  let timer;
  try {
    const { connect, networkConfig } = await import('./net.mjs');
    return await Promise.race([withHistory(() => connect(networkConfig()), (api) => find(api, address, fromMs, { spanMs }), { tries: 3 }),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${maxMs / 1000} s`)), maxMs); })]);
  } catch (err) { return { error: String(err?.message ?? err).slice(0, 160) }; } finally { clearTimeout(timer); }
}
