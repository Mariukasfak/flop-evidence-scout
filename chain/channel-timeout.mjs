#!/usr/bin/env node
/**
 * Refund one of our own compute channels by computeChannel.timeout after its max-duration
 * deadline, when the miner cannot settle it. Read-only unless --send is given.
 *
 *   node channel-timeout.mjs --agent scout --channel 0x...            (prints the channel, signs nothing)
 *   node channel-timeout.mjs --agent scout --channel 0x... --send     (submits timeout, journals it)
 *   ... --auto [--send]   (auto-spend: also refuses when the fee is dear, spend-lib refundDecision,
 *                          and ends with a line REFUND_STATUS <closed|notdue|settling|dear|refunded|failed>)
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
import { refundPlan, refundDecision } from './spend-lib.mjs';
import { quickSigner } from './session-runtime.mjs';

const args = process.argv.slice(2);
const agent = opt(args, 'agent', 'scout');
const channelId = opt(args, 'channel', '');
const send = args.includes('--send');
const auto = args.includes('--auto');
// --blocked (auto-spend, grant overdue): the refund may cost up to REFUND_POLICY.blockedMaxShare
const blocked = args.includes('--blocked');
let status = 'failed';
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
  if (!ch) { status = 'closed'; throw new Error('channel not found (already closed?)'); }
  const payer = ch.agent ?? ch.payer ?? ch.buyer;
  if (payer && payer !== signer.address) throw new Error(`channel payer ${payer} is not ${agent} ${signer.address}`);
  // The pallet refuses a timeout before openedAt + sla.maxDuration (blocks) with
  // SessionNotExpired, and the fee is paid anyway (2026-12-09, 0xebf9…58cc): wait locally.
  // A closed channel needs nothing (BadState, fee paid anyway, 2026-12-10). A force open the miner
  // never acknowledged stays PendingAck until someone calls expireForceOpen (2026-12-13: three
  // channels after an RPC WebSocket drop); timeout refuses that state. spend-lib refundPlan decides.
  const plan = refundPlan(ch, head);
  console.log(`refund plan: ${plan.ok ? plan.call : 'none'} (${plan.why})`);
  if (!plan.ok) status = plan.settling ? 'settling' : plan.pending ? 'notdue' : (/pendingAck without/.test(plan.why) ? 'failed' : 'closed');
  let go = plan.ok;
  if (plan.ok && auto) {
    const mult = Number((await api.query.transactionPayment.nextFeeMultiplier()).toBigInt() / 10n ** 12n) / 1e6;
    const free = (await api.query.system.account(signer.address)).data.free.toBigInt();
    let quote = null;
    try { quote = (await api.tx.computeChannel[plan.call](channelId).paymentInfo(signer.address)).partialFee.toBigInt(); } catch { /* the model decides */ }
    const d = refundDecision({ call: plan.call, mult, escrow: BigInt(ch.escrow), free, blocked, quote });
    console.log(`refund fee check: ${d.ok ? 'ok' : 'refused'} (${d.why})`);
    if (!d.ok) { status = 'dear'; go = false; }
  }
  if (!send) { console.log('check only, nothing signed (add --send to submit it)'); if (go) status = 'notdue'; }
  else if (!go) { if (!auto) throw new Error(plan.why); console.log('nothing signed'); }
  else {
    status = 'failed';
    // With a tip and a short life (session-runtime quickSigner): without them a refund waited behind
    // 4,000 transactions for minutes (2026-12-25), and past auto-spend's 5 min limit on 12-22.
    const quick = quickSigner(api, signer, { log: (m) => console.log(m) });
    const tx = await quick(api.tx.computeChannel[plan.call](channelId));
    const res = await new Promise((resolve, reject) => {
      let unsub;
      tx.send((r) => {
        // Not included in its life: nothing paid, the next run asks again.
        if (quick.dead) { status = 'notdue'; reject(new Error(`${plan.call} was not included before block ${quick.dead.death}; nothing paid`)); return; }
        if (r.dispatchError) {
          let why = r.dispatchError.toString();
          if (r.dispatchError.isModule) { const d = api.registry.findMetaError(r.dispatchError.asModule); why = `${d.section}.${d.name}`; }
          unsub?.(); reject(new Error(`${plan.call} failed: ${why}`)); return;
        }
        if (r.status.isFinalized) {
          const events = r.events.map(({ event }) => `${event.section}.${event.method} ${JSON.stringify(event.data.toJSON())}`);
          unsub?.(); resolve({ txHash: r.txHash.toHex(), blockHash: r.status.asFinalized.toHex(), events });
        }
      }).then((u) => { unsub = u; }, (err) => { if (quick.dead) status = 'notdue'; reject(err); }); // no node knew the block it was signed on: nothing paid either
    });
    console.log(JSON.stringify(res, null, 1));
    const free = (await api.query.system.account(signer.address)).data.free.toString();
    const line = { at: new Date().toISOString(), agent, event: plan.call === 'finalize' ? 'finalized' : 'refunded', call: plan.call, channelId, txHash: res.txHash, freeAfter: free, events: res.events };
    fs.appendFileSync(path.join(DATA, 'data/local/flop-direct-sessions.jsonl'), `${JSON.stringify(line)}\n`);
    console.log(`refunded, ${agent} free now ${free}`);
    status = 'refunded';
  }
} catch (err) {
  console.log(`channel-timeout: ${err.message}`); exit = 2;
} finally {
  await api.disconnect();
}
if (auto) console.log(`REFUND_STATUS ${status}`);
process.exit(exit);
