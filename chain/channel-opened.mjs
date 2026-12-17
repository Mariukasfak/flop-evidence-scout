#!/usr/bin/env node
// Find the channel an agent opened with a miner after a given time (read-only, signs nothing).
//
//   node channel-opened.mjs --agent scribe --miner <ss58> --since <ISO time> [--minutes 40]
//
// auto-spend runs it after killing a direct session that never printed its channel id, so the
// journal's failed row carries the id and the escrow can be refunded after its window
// (spend-lib refundCandidates). Last line: CHANNEL 0x<64 hex> or CHANNEL none.
import { u8aToHex } from '@polkadot/util';
import { decodeAddress } from '@polkadot/util-crypto';
import { connect, networkConfig, agentSigner, opt } from './net.mjs';
import { findOpened, blockBefore } from './settle-find.mjs';

const args = process.argv.slice(2);
const agent = opt(args, 'agent', '');
const miner = opt(args, 'miner', '');
const since = Date.parse(opt(args, 'since', ''));
const minutes = Number(opt(args, 'minutes', '40'));
if (!['scout', 'scribe'].includes(agent) || !miner || !Number.isFinite(since) || !(minutes > 0 && minutes <= 120)) {
  console.log('usage: --agent scout|scribe --miner <ss58> --since <ISO> [--minutes 1..120]'); process.exit(2);
}
let found = null;
// The public RPC drops connections often (1006); a dropped lookup is tried again, three times in all.
for (let attempt = 1; attempt <= 3 && !found; attempt++) {
  let api = null;
  try {
    const agentHex = u8aToHex((await agentSigner(agent)).publicKey);
    const minerHex = u8aToHex(decodeAddress(miner));
    ({ api } = await connect(networkConfig()));
    const from = await blockBefore(api, since - 60_000);
    const to = await blockBefore(api, Math.min(Date.now(), since + minutes * 60_000));
    found = await findOpened(api, agentHex, minerHex, from, to);
    if (found) console.log(JSON.stringify(found)); else break;
  } catch (err) { console.log(`lookup ${attempt} failed: ${err.message}`); }
  try { await api?.disconnect(); } catch { /* next attempt connects anew */ }
}
console.log(`CHANNEL ${found?.channelId ?? 'none'}`);
process.exit(0);
