// grant-find.mjs: a payment of the faucet found by its account's nonce. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
let lib = null; try { lib = await import('../chain/grant-find.mjs'); } catch { /* chain/node_modules is not installed */ }
const skip = !lib && 'chain/node_modules is not installed';
const ME = '5CTfeRiyivtoWQEMveB8CKqKDXdXW1JwnM5XJoMK3oKNgV6A';

/** A made-up chain: 2 s a block, the faucet pays in the blocks named, us in `ours`. */
function chain({ head = 1000, pays = [], ours = null, amount = 100n * 10n ** 18n, from = null, spent = null, start = Date.parse('2026-12-28T04:00:00Z'), ms = 2000 }) {
  let reads = 0; let looked = 0; 
  const state = (n) => ({ query: { system: {
    account: async (who) => { reads++; if (who === ME) return { nonce: spent !== null && n >= spent ? 8 : 7, data: { free: 3n + (ours !== null && n >= ours ? amount : 0n) - (spent !== null && n >= spent ? amount : 0n), reserved: 0n, frozen: 0n } }; return { nonce: { toNumber: () => pays.filter((b) => b <= n).length } }; },
    events: async () => { reads++; looked++; const row = (a, b, v) => ({ event: { section: 'balances', method: 'Transfer', data: [a, b, v] }, phase: { applyExtrinsic: 1 } }); return [row('5Other', ME, 7n), ...(pays.includes(n) ? [row(lib.FAUCET_SIGNER, '5Else', 5n)] : []), ...(n === ours ? [row(from ?? lib.FAUCET_SIGNER, ME, amount)] : [])]; } },
  timestamp: { now: async () => ({ toBigInt: () => BigInt(start + n * ms) }) } } });
  const api = { at: async (h) => state(Number(h)), rpc: { chain: { getFinalizedHead: async () => String(head), getHeader: async (h) => ({ number: { toNumber: () => Number(h) } }), getBlockHash: async (n) => String(n),
    getBlock: async (h) => ({ block: { extrinsics: [null, { hash: { toHex: () => `0xpay${h}` } }] } }) } } };
  return { api, time: (n) => start + n * ms, reads: () => reads, looked: () => looked };
}

test('findGrant: the payment after the claim, and only the one to us', { skip }, async () => {
  const c = chain({ pays: [380, 450, 512, 600], ours: 512 });
  const g = await lib.findGrant(c.api, ME, c.time(400));
  assert.deepEqual(g, { block: 512, at: new Date(c.time(512)).toISOString(), amount: 100, txHash: '0xpay512' });
  assert.ok(c.reads() < 60, `${c.reads()} reads`);
  assert.equal(await lib.findGrant(c.api, ME, c.time(520)), null, 'an older payment is not this claim\'s');
  // Two payments a block apart, the last finalized block, and none at all.
  assert.equal((await lib.findGrant(chain({ pays: [500, 501], ours: 501 }).api, ME, c.time(450))).block, 501);
  assert.equal((await lib.findGrant(chain({ pays: [1000], ours: 1000 }).api, ME, c.time(900))).block, 1000);
  assert.equal(await lib.findGrant(chain({ pays: [100] }).api, ME, c.time(450)), null);
  await assert.rejects(lib.findGrant(chain({ pays: [] }).api, ME, c.time(450)), /never paid on this chain/, 'a chain without the faucet says nothing');
  assert.equal(await lib.findGrant(chain({ pays: [500], ours: 500, from: '5Stranger' }).api, ME, c.time(450)), null, 'FLOP from somebody else is no grant');
  // A node that has not come that far says nothing about the payment: 300 blocks are ten minutes.
  for (const head of [440, 460, 710]) await assert.rejects(lib.findGrant(chain({ head, pays: [100, 455] }).api, ME, c.time(450)), /is behind/, `${head}`);
  assert.equal(await lib.findGrant(chain({ head: 725, pays: [100, 455] }).api, ME, c.time(450)), null, 'half a minute behind is every node');
  assert.equal((await lib.findGrant(chain({ head: 460, pays: [100, 455], ours: 455 }).api, ME, c.time(450))).block, 455, 'what it does show counts');
});

test('findGrant: an account that did not change was not paid, without a walk through the blocks (2026-12-29)', { skip }, async () => {
  // The newest block is now, the claim was taken in 1,500 blocks (50 minutes) ago, others are paid every five blocks.
  const live = (o = {}) => chain({ head: 5000, start: Date.now() - 5000 * 2000, pays: Array.from({ length: 80 }, (_, i) => 3505 + 5 * i), ...o });
  const idle = live(); assert.equal(await lib.findGrant(idle.api, ME, idle.time(3500)), null);
  assert.equal(idle.looked(), 0, 'no block was opened'); assert.ok(idle.reads() <= 4, `${idle.reads()} reads`);
  const paid = live({ ours: 3600 }); assert.equal((await lib.findGrant(paid.api, ME, paid.time(3500))).block, 3600);
  // Paid and the whole of it spent again: the balance is the old one, the number of our calls is not.
  const spent = live({ ours: 3600, spent: 3700 }); assert.equal((await lib.findGrant(spent.api, ME, spent.time(3500))).block, 3600);
  // Blocks of a third of a second: the block thought to be early comes after the payment, so its sameness says nothing.
  const quick = live({ ms: 333, start: Date.now() - 5000 * 333, pays: [2400, 2600], ours: 2600 }); assert.equal((await lib.findGrant(quick.api, ME, quick.time(2500)))?.block, 2600);
  // Unchanged as far as a node that lags can see, or on a chain without the faucet: still no answer.
  const late = live({ start: Date.now() - 5000 * 2000 - 3600_000 }); await assert.rejects(lib.findGrant(late.api, ME, Date.now() - 50 * 60_000), /is behind/);
  const wrong = live({ pays: [] }); await assert.rejects(lib.findGrant(wrong.api, ME, wrong.time(3500)), /never paid on this chain/);
});

test('paidOnChain: the chain the claim was signed for is asked, whatever network the surroundings name (2026-12-28)', { skip }, async () => {
  // The hourly claims task names no network, and network.json beside the program says devnet: the payment of 04:57:35 was not found there.
  const genesis = /const GENESIS = '(0x[0-9a-f]{64})'/.exec(fs.readFileSync(new URL('../chain/testnet-agent-claim.mjs', import.meta.url), 'utf8'))[1];
  const devnet = fileURLToPath(new URL('../chain/network.devnet.json', import.meta.url)); const before = process.env.FLOP_NETWORK_FILE; process.env.FLOP_NETWORK_FILE = devnet;
  try {
    const c = chain({ pays: [380, 512], ours: 512 }); const asked = []; const connectTo = async (cfg) => { asked.push(cfg); return { api: c.api }; };
    assert.equal((await lib.paidOnChain(ME, c.time(450), { genesis, connectTo })).block, 512);
    assert.equal(asked.length, 1); assert.equal(asked[0].network, 'testnet'); assert.equal(asked[0].genesis, genesis); assert.match(asked[0].rpc, /testnet/);
    // The faucet's file and the claim disagree, or the faucet is not known where we look: no answer, and never "no payment".
    assert.match((await lib.paidOnChain(ME, c.time(450), { genesis: JSON.parse(fs.readFileSync(devnet, 'utf8')).genesis, connectTo })).error, /another chain/); assert.equal(asked.length, 1);
    assert.match((await lib.paidOnChain(ME, c.time(450), { genesis, connectTo: async () => ({ api: chain({ pays: [] }).api }) })).error, /never paid on this chain/);
  } finally { if (before === undefined) delete process.env.FLOP_NETWORK_FILE; else process.env.FLOP_NETWORK_FILE = before; }
});
