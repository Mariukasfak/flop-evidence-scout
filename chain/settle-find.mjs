// Find a channel's terminal event on chain when the SDK lost it.
//
// Since about 2026-12-15 12:00 UTC every cooperative settle through @flop-labs/sdk 0.16.0 ended
// "cooperative settlement outcome unknown" with the cause "Cannot read properties of undefined
// (reading 'isSome')": the SDK checks the settle extrinsic's sixth argument (transcriptRef), which
// the upgraded runtime's computeChannel.settle no longer has. The settle itself was final and paid:
// Scribe's vouchers rose 12 for each of 0x70dd… (2026-12-15 15:03 UTC) and 0xbf27… (2026-12-16
// 07:31 UTC). The finalized Settled event is the truth the SDK would have returned
// (direct-session-chain.js close(): data = channelId, minerPaid, burned, aggregateGn, cooperative).
// The root cause, seen on chain 2026-12-16 (spec 1014049): miners now submit the settle inside
// utility.forceBatch [computeChannel.submitToplocEvidence, computeChannel.settle], and the SDK
// reads argument 5 of the outer forceBatch call, which has one argument.
import { u8aToHex } from '@polkadot/util';

/**
 * Run one RPC read again while the public RPC answers "rate limit exceeded" (-32999) or "Too many
 * connections", waiting a little longer each time. 2026-12-18: settle-reconcile scans of 0x4d07…,
 * 0x4065… and 0xa196… died on -32999 after a few hundred blocks, so three closed channels were
 * never checked for a late miner settle.
 */
export const isRateLimit = (err) => /rate limit|-32999|Too many connections|429/i.test(String(err?.message ?? err));
export async function rpcRetry(fn, { tries = 8, waitMs = 8000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (err) {
      if (!isRateLimit(err) || i >= tries) throw err;
      await sleep(waitMs * i);
    }
  }
}

/**
 * Run fn(api) on a node that still holds the state it reads. 2026-12-21: wss://testnet.flop.network
 * answers from several nodes; one kept every state, one 6,000 blocks back, one about 600 (14 min),
 * and the last two throw "4003 … State already discarded". A new connection may land on another
 * node, so the whole read is tried again on a fresh one. connectFn: async () => ({ api }).
 */
export const isPruned = (err) => /State already discarded|Api called for an unknown Block/i.test(String(err?.message ?? err));
export async function withHistory(connectFn, fn, { tries = 12, waitMs = 1500, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  for (let i = 1; ; i++) {
    const { api } = await connectFn();
    try { return await fn(api); } catch (err) {
      // A dropped socket (1006) after the provider's own retries: these are reads, so start over too.
      if (!(isPruned(err) || /disconnected from |WebSocket is not connected/.test(String(err?.message ?? err))) || i >= tries) throw err;
    } finally { try { await api.disconnect(); } catch { /* already gone */ } }
    await sleep(waitMs);
  }
}

export const TERMINAL = ['Settled', 'SettlementPosted', 'TimedOutRefunded', 'ForceOpenExpired', 'AuditDataForfeited'];

const hex = (v) => {
  if (typeof v === 'string') return v.toLowerCase();
  if (v instanceof Uint8Array) return u8aToHex(v).toLowerCase();
  if (v && typeof v.toHex === 'function') return v.toHex().toLowerCase();
  if (v && typeof v.toU8a === 'function') return u8aToHex(v.toU8a(true)).toLowerCase();
  return String(v).toLowerCase();
};
const big = (v) => (v == null ? null : BigInt(v.toString()));
const truthy = (v) => (v && typeof v === 'object' && 'isTrue' in v ? v.isTrue : Boolean(v?.valueOf?.() ?? v));

/**
 * The terminal computeChannel event for channelId among one block's events, or null.
 * events: [{ event: { section, method, data: [...] }, phase }]; plain objects work in tests.
 */
export function terminalEvent(events, channelId) {
  const want = String(channelId).toLowerCase();
  for (const { event, phase } of events) {
    if (event.section !== 'computeChannel' || !TERMINAL.includes(event.method)) continue;
    if (hex(event.data[0]) !== want) continue;
    const index = phase?.isApplyExtrinsic ? phase.asApplyExtrinsic.toNumber() : (phase?.applyExtrinsic ?? null);
    if (event.method === 'Settled') {
      return { method: 'Settled', index, minerPaid: big(event.data[1]), burned: big(event.data[2]), aggregateGn: big(event.data[3]), cooperative: truthy(event.data[4]) };
    }
    return { method: event.method, index };
  }
  return null;
}

/**
 * Is this extrinsic call a cooperative settle of channelId: computeChannel.settle itself, or a
 * utility batch (batch, batchAll, forceBatch) that contains one? call: a polkadot Call or a plain
 * { section, method, args } object.
 */
export function settleCallFor(call, channelId) {
  const want = String(channelId).toLowerCase();
  if (!call) return false;
  if (call.section === 'computeChannel' && call.method === 'settle') return hex(call.args[0]) === want;
  if (call.section === 'utility' && ['batch', 'batchAll', 'forceBatch'].includes(call.method)) {
    return Array.from(call.args[0] ?? []).some((inner) => settleCallFor(inner, channelId));
  }
  return false;
}

/** The journal row for a settle the SDK lost (found: a Settled terminalEvent plus block, txHash). */
export function reconciledRow(found, { sdkError, freeBefore = null, freeAfter = null } = {}) {
  return {
    event: 'settled', channelId: found.channelId, settleTx: found.txHash ?? null,
    minerPaid: found.minerPaid?.toString() ?? null, burned: found.burned?.toString() ?? null,
    aggregateGn: found.aggregateGn?.toString() ?? null, cooperative: found.cooperative ?? null,
    settledBlock: found.block, reconciled: 'chain Settled event; the SDK lost the outcome', sdkError: sdkError ?? null,
    freeAfter: freeAfter?.toString() ?? null, spentTotal: freeBefore != null && freeAfter != null ? (freeBefore - freeAfter).toString() : null,
  };
}

/** The state name of a channel record ('Open', 'PendingAck', 'Settling', 'Closed'…), or null. */
export function channelState(record) {
  const raw = record?.isSome ? record.unwrap() : (record?.isNone ? null : record);
  const ch = raw?.toJSON?.() ?? raw;
  if (!ch) return null;
  const key = ch.state && typeof ch.state === 'object' ? Object.keys(ch.state)[0] : ch.state;
  return key ? String(key).toLowerCase() : null;
}

/**
 * The first block in (lo, hi] where the channel reached the state it has at hi, by binary search:
 * a channel only moves forward (pendingAck, open, settling, closed), so about 12 reads replace a
 * scan of 3000 blocks. 2026-12-18/19: the public RPC rate limit made those scans outlast
 * auto-spend's 6 minutes ("reconcile … exit null"), so eight closed channels were never checked.
 * stateAt(n) returns channelState at block n. null when the channel is not finished at hi, or
 * already was at lo.
 */
export async function stateChangeBlock(stateAt, lo, hi) {
  const end = await stateAt(hi);
  if (!['closed', 'settling'].includes(end) || (await stateAt(lo)) === end) return null;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if ((await stateAt(mid)) === end) hi = mid; else lo = mid;
  }
  return hi;
}

/**
 * Find channelId's terminal event after fromBlock: the block by stateChangeBlock, or else a scan
 * of finalized blocks fromBlock..(finalized head, at most maxBlocks), waiting up to waitMs for finality to reach it. Returns { ...terminalEvent, block,
 * txHash, channelId } or null.
 */
export async function findTerminal(api, channelId, fromBlock, { maxBlocks = 2400, waitMs = 180_000, batch = 4 } = {}) {
  const until = Date.now() + waitMs;
  let next = fromBlock;
  const last = fromBlock + maxBlocks;
  const eventIn = async (n) => {
    const { hash, events } = await rpcRetry(async () => {
      const h = await api.rpc.chain.getBlockHash(n);
      return { hash: h, events: await (await api.at(h)).query.system.events() };
    });
    const t = terminalEvent(events, channelId);
    if (!t) return null;
    let txHash = null;
    if (t.index != null) {
      const blk = await rpcRetry(() => api.rpc.chain.getBlock(hash));
      const x = blk.block.extrinsics[t.index];
      txHash = x?.hash.toHex() ?? null;
      // Only a computeChannel.settle of this channel (alone or in a utility batch) counts.
      if (t.method === 'Settled' && !settleCallFor(x?.method, channelId)) return { ...t, method: 'SettledByOther', block: n, txHash, channelId };
    }
    return { ...t, block: n, txHash, channelId };
  };
  let stateAt = api.query?.computeChannel?.channels
    ? (n) => rpcRetry(async () => channelState(await (await api.at(await api.rpc.chain.getBlockHash(n))).query.computeChannel.channels(channelId)))
    : null;
  for (;;) {
    const head = await rpcRetry(async () => (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber());
    if (stateAt && head > next) {
      // The channel record says which block closed it; only that block's events are read.
      const n = await stateChangeBlock(stateAt, next, head);
      if (n !== null) { const hit = await eventIn(n); if (hit) return hit; }
      else if (['open', 'pendingack'].includes(await stateAt(head))) {
        if (Date.now() > until) return null;
        await new Promise((r) => setTimeout(r, 6000));
        continue;
      }
      // No record, or an event elsewhere: scan the blocks one by one.
      stateAt = null;
    }
    while (next <= Math.min(head, last)) {
      const heights = [];
      while (heights.length < batch && next <= Math.min(head, last)) heights.push(next++);
      const hits = await Promise.all(heights.map(eventIn));
      const hit = hits.find(Boolean);
      if (hit) return hit;
    }
    if (next > last || Date.now() > until) return null;
    await new Promise((r) => setTimeout(r, 6000));
  }
}

/**
 * The ChannelOpened event of agent (public key hex) with miner (public key hex) in one block's
 * events, or null. Field names as the runtime emits them: channelId, agent, miner, escrow.
 */
export function openedEvent(events, agentHex, minerHex) {
  for (const { event } of events) {
    if (event?.section !== 'computeChannel' || event?.method !== 'ChannelOpened') continue;
    const d = event.data; const f = (k, i) => d?.[k] ?? d?.[i];
    const hex = (v) => (v?.toHex ? v.toHex() : (v instanceof Uint8Array ? u8aToHex(v) : String(v))).toLowerCase();
    if (hex(f('agent', 1)) === agentHex.toLowerCase() && hex(f('miner', 2)) === minerHex.toLowerCase()) return { channelId: hex(f('channelId', 0)), escrow: String(f('escrow', 3)) };
  }
  return null;
}

/**
 * The first channel agent opened with miner between two finalized blocks (auto-spend: a session
 * it had to kill never printed its channel id, so its escrow could not be refunded; 2026-12-17
 * Scribe 0x1e35706b… 3.92 FLOP on edge-58, opened at block 1,525,767 and never attested).
 */
export async function findOpened(api, agentHex, minerHex, fromBlock, toBlock, batch = 4) {
  for (let n = fromBlock; n <= toBlock; n += batch) {
    const heights = []; for (let k = n; k < Math.min(n + batch, toBlock + 1); k++) heights.push(k);
    const pages = await Promise.all(heights.map((k) => rpcRetry(async () => ({ k, events: await (await api.at(await api.rpc.chain.getBlockHash(k))).query.system.events() }))));
    for (const p of pages) { const o = openedEvent(p.events, agentHex, minerHex); if (o) return { ...o, block: p.k }; }
  }
  return null;
}

/** The finalized block whose timestamp is just before atMs (binary search within the last span blocks). */
export async function blockBefore(api, atMs, span = 200_000) {
  const head = await rpcRetry(async () => (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber());
  const ts = (n) => rpcRetry(async () => Number((await (await api.at(await api.rpc.chain.getBlockHash(n))).query.timestamp.now()).toBigInt()));
  // Blocks take over a second, so the elapsed seconds bound the distance: a node that keeps only
  // recent states can answer for a recent time (200,000 blocks back needs an archive node).
  const near = Math.max(1, head - Math.ceil(Math.max(0, Date.now() - atMs) / 1000) - 600);
  let lo = Math.max(1, head - span); let hi = head;
  if (near > lo && (await ts(near)) < atMs) lo = near;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if ((await ts(mid)) < atMs) lo = mid; else hi = mid; }
  return lo;
}
