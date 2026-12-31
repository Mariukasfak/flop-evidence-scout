/**
 * What the miners of DEEP_MODEL have room for at the best block, by miner (spend-lib roomOf). A file of its own, so that a test of
 * auto-spend.mjs can put a made-up chain in its place. A miner the chain says nothing about is left out. Reads only.
 */
import { computeChannel } from '@flop-labs/sdk';
import { roomOf } from './spend-lib.mjs';

export async function deepRooms(api, miners) {
  // The best block, not the finalized one: a place is taken within a minute, and finality is a quarter of that behind.
  const hash = await api.rpc.chain.getBlockHash();
  const rooms = await Promise.all(miners.map(async (m) => {
    try { const s = await computeChannel.readMinerCapacityState(api, m.miner, hash); return s ? [m.miner, roomOf(s, computeChannel.minerCapacity(s), Number(m.session_gflops))] : null; } catch { return null; }
  }));
  return new Map(rooms.filter(Boolean));
}
