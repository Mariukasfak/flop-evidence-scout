// grant-find.mjs: a payment of the faucet found by its account's nonce. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
let lib = null; try { lib = await import('../chain/grant-find.mjs'); } catch { /* chain/node_modules is not installed */ }
const skip = !lib && 'chain/node_modules is not installed';
const ME = '5CTfeRiyivtoWQEMveB8CKqKDXdXW1JwnM5XJoMK3oKNgV6A';

/** A made-up chain: 2 s a block, the faucet pays in the blocks named, us in `ours`. */
function chain({ head = 1000, pays = [], ours = null, amount = 100n * 10n ** 18n, from = null }) {
  let reads = 0; const start = Date.parse('2026-12-28T04:00:00Z');
  const state = (n) => ({ query: { system: {
    account: async () => { reads++; return { nonce: { toNumber: () => pays.filter((b) => b <= n).length } }; },
    events: async () => { reads++; const row = (a, b, v) => ({ event: { section: 'balances', method: 'Transfer', data: [a, b, v] }, phase: { applyExtrinsic: 1 } }); return [row('5Other', ME, 7n), ...(pays.includes(n) ? [row(lib.FAUCET_SIGNER, '5Else', 5n)] : []), ...(n === ours ? [row(from ?? lib.FAUCET_SIGNER, ME, amount)] : [])]; } },
  timestamp: { now: async () => ({ toBigInt: () => BigInt(start + n * 2000) }) } } });
  const api = { at: async (h) => state(Number(h)), rpc: { chain: { getFinalizedHead: async () => String(head), getHeader: async (h) => ({ number: { toNumber: () => Number(h) } }), getBlockHash: async (n) => String(n),
    getBlock: async (h) => ({ block: { extrinsics: [null, { hash: { toHex: () => `0xpay${h}` } }] } }) } } };
  return { api, time: (n) => start + n * 2000, reads: () => reads };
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
  assert.equal(await lib.findGrant(chain({ pays: [] }).api, ME, c.time(450)), null);
  assert.equal(await lib.findGrant(chain({ pays: [500], ours: 500, from: '5Stranger' }).api, ME, c.time(450)), null, 'FLOP from somebody else is no grant');
});
