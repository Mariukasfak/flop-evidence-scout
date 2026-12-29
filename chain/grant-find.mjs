// Did the faucet pay a claim whose receipt never told us? Read from the finalized chain, signs nothing.
//
// 2026-12-28: Scribe's claim was taken in at 04:52:51 UTC, the run ended while its receipt still said "pending", and
// 100 FLOP came four minutes later. The program went on asking with the paid number, got "queue full" about ninety
// times an hour, and would have counted the next refill from the hour the faucet at last let it in: everything
// settled until then would have been missing in it.
//
// The faucet pays 200 wallets in one transaction, one after the other, so its account's nonce says in which
// blocks to look: a few dozen reads in place of the events of several hundred blocks.
import fs from 'node:fs';
import { rpcRetry, blockBefore, withHistory } from './settle-find.mjs';

export const FAUCET_SIGNER = '5CcDr5BcVWGqdyk7EK3S43PPd4E1yTFHPMGjtjqvRLttgXtw';

/**
 * The chain that account pays on, whatever network the caller's surroundings name. 2026-12-28: the hourly claims task sets
 * no FLOP_NETWORK_FILE, and network.json beside the program still says devnet. There Scribe's payment was looked for twice,
 * "no payment on the chain" was the answer both times, and the grant got a time five hours too late.
 */
export const faucetChain = () => JSON.parse(fs.readFileSync(new URL('./network.testnet.json', import.meta.url), 'utf8'));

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
  const at = async (n) => { const hash = await api.rpc.chain.getBlockHash(n); return { hash, state: await api.at(hash) }; };
  // The public address is several nodes. One that has not come to the end of that time yet cannot say that nothing was paid.
  const nothing = async () => {
    const seen = await rpcRetry(async () => Number((await (await at(head)).state.query.timestamp.now()).toBigInt()));
    if (seen < Math.min(fromMs + spanMs, Date.now()) - 60_000) throw new Error('the node asked is behind the time of the payment');
    return null;
  };
  const signed = (n) => rpcRetry(async () => (await (await at(n)).state.query.system.account(FAUCET_SIGNER)).nonce.toNumber());
  const known = (count) => { if (!count) throw new Error('the faucet has never paid on this chain'); return count; }; // the wrong place to look says nothing about a payment
  // An account that is the same to the last digit in a block before the claim and in the newest one got nothing in between, and
  // signed nothing that could hide it: an agent waiting for its grant is answered by a few reads. 2026-12-29: finding the first
  // block and walking through the payments took 77 s and more in a slow hour; four looks in a row were given up, and each kept
  // the claim program from trying for two to four minutes.
  const early = head - Math.ceil(Math.max(0, Date.now() - fromMs) / 1000) - 600; // a block takes over a second
  if (early > 0) {
    const mine = (n) => rpcRetry(async () => {
      const { state } = await at(n); const [{ nonce, data }, now] = await Promise.all([state.query.system.account(address), state.query.timestamp.now()]);
      return { same: [nonce, data.free, data.reserved, data.frozen].join(), time: Number(now.toBigInt()) };
    });
    const [before, after, paid] = await Promise.all([mine(early), mine(head), signed(head)]);
    known(paid);
    if (before.time < fromMs && before.same === after.same) return nothing();
  }
  const lo = await blockBefore(api, fromMs);
  const hi = Math.min(head, lo + Math.ceil(spanMs / 1000));
  if (hi <= lo) return nothing();
  const upTo = known(await signed(hi));
  const blocks = await stepBlocks(signed, lo, hi, null, upTo);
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
  return nothing();
}

/**
 * findGrant on a connection of its own, at most maxMs long: its answer, null when there is no payment, { error } when the chain
 * cannot be asked. genesis: the chain the claim was signed for, which must be the one asked.
 */
export async function paidOnChain(address, fromMs, { spanMs = undefined, maxMs = 4 * 60_000, genesis = null, find = findGrant, connectTo = null } = {}) {
  let timer;
  try {
    const cfg = faucetChain();
    if (genesis && cfg.genesis !== genesis) throw new Error('network.testnet.json names another chain than the claim');
    const connect = connectTo ?? (await import('./net.mjs')).connect;
    return await Promise.race([withHistory(() => connect(cfg), (api) => find(api, address, fromMs, { spanMs }), { tries: 3 }),
      new Promise((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${maxMs / 1000} s`)), maxMs); })]);
  } catch (err) { return { error: String(err?.message ?? err).slice(0, 160) }; } finally { clearTimeout(timer); }
}
