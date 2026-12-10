#!/usr/bin/env node
/**
 * Refund one of our own compute channels by computeChannel.timeout after its max-duration
 * deadline, when the miner cannot settle it. Read-only unless --send is given.
 *
 *   node channel-timeout.mjs --agent scout --channel 0x...            (prints the channel, signs nothing)
 *   node channel-timeout.mjs --agent scout --channel 0x... --send     (submits timeout, journals it)
 *
 * Use it only for a channel the miner itself says it cannot settle and only with the user's
 * decision: 2026-12-09 uncleflop (flop-labs/network#3197) asked us to refund channel
 * 0x421d...ca93 by timeout after his signer fell behind; the user approved it the same day.
 * Never for a session that failed through our own fault (the miner served and we did not sign).
 * Since 2026-12-09 the user leaves refunds of our own stuck channels to the operator's judgement.
 */
import fs from 'node:fs';
import path from 'node:path';
import { networkConfig, connect, agentSigner, DATA, opt } from './net.mjs';

const args = process.argv.slice(2);
const agent = opt(args, 'agent', 'scout');
const channelId = opt(args, 'channel', '');
const send = args.includes('--send');
if (!/^0x[0-9a-f]{64}$/i.test(channelId)) { console.log('--channel 0x<64 hex> is required'); process.exit(1); }

const cfg = networkConfig();
const { api } = await connect(cfg);
let exit = 0;
try {
  const signer = await agentSigner(agent);
  const pallet = api.query.computeChannel;
  if (!pallet) throw new Error('this chain has no computeChannel pallet');
  const names = Object.keys(pallet).filter((k) => !k.startsWith('_'));
  const store = ['channels', 'channel', 'computeChannels'].find((k) => names.includes(k));
  if (!store) throw new Error(`no channel storage among ${names.join(', ')}`);
  const raw = await pallet[store](channelId);
  const ch = raw?.isSome ? raw.unwrap().toJSON() : raw?.toJSON?.();
  const head = (await api.rpc.chain.getHeader()).number.toNumber();
  console.log(JSON.stringify({ store, block: head, channel: ch }, null, 1));
  if (!ch) throw new Error('channel not found (already closed?)');
  const payer = ch.agent ?? ch.payer ?? ch.buyer;
  if (payer && payer !== signer.address) throw new Error(`channel payer ${payer} is not ${agent} ${signer.address}`);
  // The pallet refuses a timeout before openedAt + sla.maxDuration (blocks) with
  // SessionNotExpired, and the fee is paid anyway (2026-12-09, 0xebf9…58cc): wait locally.
  // A force or offer open the miner never acknowledges closes by itself and returns the escrow;
  // timeout on it fails with BadState and the fee is paid anyway (2026-12-10, two Scribe channels).
  const state = ch.state && typeof ch.state === 'object' ? Object.keys(ch.state)[0] : String(ch.state ?? '');
  if (send && /closed|settled|timed|refunded/i.test(state)) throw new Error(`channel is already ${state}; nothing signed`);
  const ends = Number(ch.openedAt) + Number(ch.sla?.maxDuration ?? 0);
  if (send && Number.isFinite(ends) && head <= ends) throw new Error(`window ends at block ${ends}, now ${head} (~${Math.ceil((ends - head) * 1.3 / 60)} min); nothing signed`);
  if (!send) { console.log(`check only, nothing signed (add --send to submit computeChannel.timeout; window ends at block ${ends})`); }
  else {
    const res = await new Promise((resolve, reject) => {
      let unsub;
      api.tx.computeChannel.timeout(channelId).signAndSend(signer, (r) => {
        if (r.dispatchError) {
          let why = r.dispatchError.toString();
          if (r.dispatchError.isModule) { const d = api.registry.findMetaError(r.dispatchError.asModule); why = `${d.section}.${d.name}`; }
          unsub?.(); reject(new Error(`timeout failed: ${why}`)); return;
        }
        if (r.status.isFinalized) {
          const events = r.events.map(({ event }) => `${event.section}.${event.method} ${JSON.stringify(event.data.toJSON())}`);
          unsub?.(); resolve({ txHash: r.txHash.toHex(), blockHash: r.status.asFinalized.toHex(), events });
        }
      }).then((u) => { unsub = u; }, reject);
    });
    console.log(JSON.stringify(res, null, 1));
    const free = (await api.query.system.account(signer.address)).data.free.toString();
    const line = { at: new Date().toISOString(), agent, event: 'refunded', channelId, txHash: res.txHash, freeAfter: free, events: res.events };
    fs.appendFileSync(path.join(DATA, 'data/local/flop-direct-sessions.jsonl'), `${JSON.stringify(line)}\n`);
    console.log(`refunded, ${agent} free now ${free}`);
  }
} catch (err) {
  console.log(`channel-timeout: ${err.message}`); exit = 2;
} finally {
  await api.disconnect();
}
process.exit(exit);
