import test from 'node:test';
import assert from 'node:assert/strict';
import { SteadyHttpProvider, rpcError, isPassing, isBehind, isHeld, isFull, isRefused } from '../chain/steady-rpc.mjs';

/** A node behind fetch: blocks grow by one per finalized-head question once a transaction is known. */
function fakeNode({ onSubmit = () => ({ result: '0xhash' }), includeAt = 12, fail = () => null } = {}) {
  const n = { height: 10, submitted: [], posts: [], extra: {} };
  const answer = ({ method, params }) => {
    if (n.extra[method]) return n.extra[method](params);
    if (method === 'chain_getFinalizedHead') { if (n.submitted.length) n.height++; return { result: `0xh${n.height}` }; }
    if (method === 'chain_getBlockHash') return { result: `0xh${params[0]}` };
    if (method === 'chain_getHeader') return { result: { number: `0x${Number(params[0]?.slice(3) ?? n.height).toString(16)}` } };
    if (method === 'chain_getBlock') { const at = Number(params[0].slice(3)); return { result: { block: { extrinsics: at === includeAt && n.submitted.length ? ['0x01', n.submitted[0].toUpperCase().replace('0X', '0x')] : ['0x01'] } } }; }
    if (method === 'author_submitExtrinsic') { n.submitted.push(params[0]); return onSubmit(n.submitted.length, params[0]); }
    return { result: `ok:${method}` };
  };
  n.fetch = async (url, init) => {
    const body = JSON.parse(init.body); n.posts.push({ url, body });
    const list = Array.isArray(body) ? body : [body];
    const why = fail(n.posts.length, list); if (why) throw why;
    const out = list.map((c) => ({ jsonrpc: '2.0', id: c.id, ...answer(c) }));
    return { ok: true, status: 200, text: async () => JSON.stringify(Array.isArray(body) ? out : out[0]) };
  };
  return n;
}
const make = (n, opts = {}) => new SteadyHttpProvider('wss://node.example/', { fetchImpl: n.fetch, sleep: async () => {}, pollMs: 0, ...opts });
const watch = (p, hex = '0xabcd') => new Promise((resolve, reject) => { const seen = []; p.subscribe('author_extrinsicUpdate', 'author_submitAndWatchExtrinsic', [hex], (_e, s) => { seen.push(s); setTimeout(() => resolve(seen), 5); }).catch(reject); });

test('reads of one tick share a request, over https even for a wss address', async () => {
  const n = fakeNode(); const p = make(n);
  assert.deepEqual(await Promise.all([p.send('system_chain', []), p.send('system_name', [])]), ['ok:system_chain', 'ok:system_name']);
  assert.equal(n.posts.length, 1); assert.equal(n.posts[0].url, 'https://node.example/');
});

test('a read without an answer is sent again; an error answer is thrown as the node worded it', async () => {
  const n = fakeNode({ fail: (i) => (i < 3 ? new TypeError('fetch failed') : null) }); const p = make(n);
  assert.equal(await p.send('system_chain', []), 'ok:system_chain');
  assert.equal(p.counts.again, 2);
  n.extra.state_call = () => ({ error: { code: 4003, message: 'Client error', data: 'no such method' } });
  await assert.rejects(p.send('state_call', []), /^Error: 4003: Client error: no such method$/);
  assert.equal(rpcError({ code: 1010, message: 'Invalid Transaction' }).rpc, true);
  assert.equal(isPassing(new Error('-32999: RPC rate limit exceeded')), true);
  assert.equal(isPassing(new Error('1010: Invalid Transaction: outdated')), false);
});

test('a block another node named but this one has not seen is asked for again', async () => {
  const n = fakeNode(); let asked = 0; const p = make(n);
  n.extra.chain_getHeader = () => ({ result: ++asked < 3 ? null : { number: '0x5' } });
  assert.deepEqual(await p.send('chain_getHeader', ['0xh5']), { number: '0x5' });
  n.extra.chain_getBlockHash = () => ({ result: null });
  assert.equal(await p.send('chain_getBlockHash', [99]), null, 'a height that stays unknown ends as null');
});

test('a transaction is reported once, from the finalized block that holds it', async () => {
  const n = fakeNode({ includeAt: 13 });
  const seen = await watch(make(n));
  assert.deepEqual(seen, [{ finalized: '0xh13' }]);
  assert.equal(n.submitted.length, 1);
});

test('a submission that got no answer is not a refusal: the same bytes go again and the blocks decide (2026-12-22, 12 FLOP)', async () => {
  // AbortSignal.timeout throws a DOMException, which has a numeric code of its own (23).
  const n = fakeNode({ fail: (_i, list) => (list[0].method === 'author_submitExtrinsic' && !n.lost ? (n.lost = true, n.submitted.push(list[0].params[0]), new DOMException('The operation was aborted due to timeout', 'TimeoutError')) : null), onSubmit: () => ({ error: { code: 1010, message: 'Invalid Transaction', data: 'Transaction is outdated' } }), includeAt: 14 });
  assert.deepEqual(await watch(make(n)), [{ finalized: '0xh14' }]);
  const known = fakeNode({ onSubmit: () => ({ error: { code: 1013, message: 'Transaction is already imported' } }) });
  assert.deepEqual(await watch(make(known)), [{ finalized: '0xh12' }]);
});

test('a definite refusal of the first copy rejects, and nothing is searched for', async () => {
  const n = fakeNode({ onSubmit: () => ({ error: { code: 1010, message: 'Invalid Transaction', data: 'Inability to pay some fees' } }) });
  await assert.rejects(watch(make(n)), /1010: Invalid Transaction: Inability to pay some fees/);
  assert.equal(n.posts.some((q) => JSON.stringify(q.body).includes('chain_getBlock"')), false);
});

test('a node a block behind the one a call was signed on refuses it; the same bytes go again (2026-12-28, 08:03 UTC)', async () => {
  const behind = { error: { code: 1010, message: 'Invalid Transaction', data: 'Transaction has an ancient birth block' } };
  for (const e of [behind, { error: { code: 1010, message: 'Invalid Transaction', data: 'Transaction has a bad signature' } }]) {
    const n = fakeNode({ onSubmit: (i) => (i < 3 ? e : { result: '0xhash' }), includeAt: 15 });
    assert.deepEqual(await watch(make(n)), [{ finalized: '0xh15' }]); assert.equal(n.submitted.length, 3); assert.equal(new Set(n.submitted).size, 1);
  }
  // Six nodes that all refuse it: it lies in no pool, and the caller hears why.
  const n = fakeNode({ onSubmit: () => behind }); const slept = []; await assert.rejects(watch(make(n, { sleep: async (ms) => { slept.push(ms); } })), (e) => isBehind(e) && /ancient birth block/.test(e.message));
  assert.equal(n.submitted.length, 6); assert.ok(slept.reduce((a, b) => a + b, 0) < 20_000, `${slept}`);
  // The one that refused it bans it: asked again it says so, and another may still take it. All of them: the first reason is told.
  const ban = { error: { code: 1012, message: 'Transaction is temporarily banned' } }; const next = fakeNode({ onSubmit: (i) => (i === 1 ? behind : i < 5 ? ban : { result: '0xhash' }), includeAt: 15 });
  assert.deepEqual(await watch(make(next)), [{ finalized: '0xh15' }]); assert.equal(next.submitted.length, 5);
  const all = fakeNode({ onSubmit: (i) => (i === 1 ? behind : ban) }); await assert.rejects(watch(make(all)), (e) => isBehind(e)); assert.equal(all.submitted.length, 6);
  const other = fakeNode({ onSubmit: () => ban }); await assert.rejects(watch(make(other)), /temporarily banned/); assert.equal(other.submitted.length, 1, 'banned for a reason of its own: as before');
  // One of the six got no answer: that copy may lie in a pool, so the blocks are searched.
  const lost = fakeNode({ fail: (_i, list) => (list[0].method === 'author_submitExtrinsic' && !lost.gone ? (lost.gone = true, lost.submitted.push(list[0].params[0]), new TypeError('fetch failed')) : null), onSubmit: () => behind, includeAt: 14 });
  assert.deepEqual(await watch(make(lost)), [{ finalized: '0xh14' }]);
  for (const m of ['1010: Invalid Transaction: Transaction is outdated', '1010: Invalid Transaction: Inability to pay some fees', '1012: Transaction is temporarily banned', '1002: Verification Error: bad signature']) assert.equal(isBehind(new Error(m)), false, m);
  // A node that has not seen the block yet in which our call before this one died holds that one (worded as in Substrate's source): it takes the new one a little later, or another node does.
  const held = { error: { code: 1014, message: 'Priority is too low: (80000000000000000 vs 80000000000000000)', data: 'The transaction has too low priority to replace another transaction already in the pool.' } };
  const soon = fakeNode({ onSubmit: (i) => (i < 3 ? held : i === 3 ? ban : { result: '0xhash' }), includeAt: 15 }); assert.equal((await watch(make(soon))).at(-1).finalized !== undefined, true);
  const never = fakeNode({ onSubmit: () => held }); await assert.rejects(watch(make(never)), (e) => isHeld(e) && !isBehind(e) && /Priority is too low/.test(e.message)); assert.equal(isHeld(new Error('1010: Invalid Transaction')), false);
  // The waiting line of a node is full (2026-12-28 16:05 UTC, 8,192 calls): the same bytes are taken a moment later, or by another node.
  const full = { error: { code: 1016, message: 'Immediately Dropped', data: "The transaction couldn't enter the pool because of the limit" } };
  const room = fakeNode({ onSubmit: (i) => (i < 4 ? full : { result: '0xhash' }), includeAt: 15 }); assert.deepEqual(await watch(make(room)), [{ finalized: '0xh15' }]); assert.deepEqual([room.submitted.length, new Set(room.submitted).size], [4, 1]);
  const packed = fakeNode({ onSubmit: () => full }); await assert.rejects(watch(make(packed)), (e) => isFull(e) && isRefused(e) && !isHeld(e) && !isBehind(e) && /because of the limit/.test(e.message)); assert.equal(packed.submitted.length, 6);
  for (const m of ['1010: Invalid Transaction: Inability to pay some fees', '1012: Transaction is temporarily banned', '1013: Transaction is already imported', '10160: x']) assert.equal(isRefused(new Error(m)), false, m);
  // After a refusal a node says that the call's number is used: a copy went in after all, and the blocks tell where. Without a refusal before, or for another fault, it ends the call.
  const old = { error: { code: 1010, message: 'Invalid Transaction', data: 'Transaction is outdated' } }; const poor = { error: { code: 1010, message: 'Invalid Transaction', data: 'Inability to pay some fees (e.g. account balance too low)' } };
  const after = fakeNode({ onSubmit: (i) => (i < 2 ? full : old), includeAt: 14 }); assert.deepEqual(await watch(make(after)), [{ finalized: '0xh14' }]); assert.equal(after.submitted.length, 2);
  for (const [list, why] of [[[old], /outdated/], [[full, poor], /Inability to pay/]]) { const m = fakeNode({ onSubmit: (i) => list[Math.min(i, list.length) - 1] }); await assert.rejects(watch(make(m)), why); assert.equal(m.submitted.length, list.length); }
});

test('a transaction nobody includes is handed over again', async () => {
  let t = 0;
  const n = fakeNode({ includeAt: 16, onSubmit: (i) => (i === 1 ? { result: '0xhash' } : { error: { code: 1013, message: 'already imported' } }) });
  await watch(make(n, { now: () => (t += 10_000), rebroadcastMs: 25_000 }));
  assert.ok(n.submitted.length >= 2);
});

test('a call nobody waits for any more is not searched for any longer (2026-12-28)', async () => {
  const n = fakeNode({ includeAt: 1e9 }); const said = []; const pause = () => new Promise((ok) => setTimeout(ok, 40)); const p = make(n, { sleep: () => new Promise((ok) => setTimeout(ok, 1)) });
  await p.subscribe('author_extrinsicUpdate', 'author_submitAndWatchExtrinsic', ['0xAbCd'], (_e, s) => said.push(s)); await pause(); const first = n.posts.length; assert.ok(first > 5, 'it searches');
  p.forget('0xffff'); await pause(); const second = n.posts.length; await pause(); assert.ok(n.posts.length > second + 3, 'another call ended'); p.forget('0xabCD'); await pause(); const last = n.posts.length; await pause(); assert.equal(n.posts.length, last); assert.deepEqual(said, []);
  // The next call has the same nonce: these bytes do not go out again beside it, while the node leaves them unanswered or before the first of them went.
  const quiet = fakeNode({ fail: (_i, list) => (list[0].method === 'author_submitExtrinsic' ? (quiet.submitted.push(list[0].params[0]), new TypeError('fetch failed')) : null) }); const q = make(quiet, { sleep: () => new Promise((ok) => setTimeout(ok, 30)) });
  const open = q.subscribe('author_extrinsicUpdate', 'author_submitAndWatchExtrinsic', ['0xAbCd'], (_e, s) => said.push(s)); while (!quiet.submitted.length) await new Promise((ok) => setTimeout(ok, 2)); q.forget('0xabcd'); const sent = quiet.submitted.length; await open; await pause();
  // Nor when the pass it was forgotten in comes to hand the bytes over again.
  for (const [end, times] of [['0xabcd', 1], ['0xffff', 2]]) { let t = 0; const slow = fakeNode({ includeAt: 1e9 }); const s = make(slow, { sleep: () => new Promise((ok) => setTimeout(ok, 200)), now: () => t, rebroadcastMs: 100 });
    slow.extra.chain_getBlock = () => { t = 200; s.forget(end); return { result: { block: { extrinsics: ['0x01'] } } }; }; await s.subscribe('author_extrinsicUpdate', 'author_submitAndWatchExtrinsic', ['0xAbCd'], (_e, x) => said.push(x)); await pause(); assert.equal(t, 200); assert.equal(slow.submitted.length, times, end); s.disconnect(); }
  assert.ok(sent < 3, `${sent}`); assert.equal(quiet.submitted.length, sent); const early = fakeNode(); const e = make(early); const soon = e.subscribe('author_extrinsicUpdate', 'author_submitAndWatchExtrinsic', ['0xAbCd'], (_e, s) => said.push(s)); e.forget('0xabcd'); await soon; await pause(); assert.equal(early.submitted.length, 0); assert.deepEqual(said, []);
});

test('the subscriptions @polkadot/api makes itself are polled and report changes only', async () => {
  const n = fakeNode(); const p = make(n); let v = 1; const got = [];
  n.extra.state_getRuntimeVersion = () => ({ result: { specVersion: v } });
  const id = await p.subscribe('state_runtimeVersion', 'state_subscribeRuntimeVersion', [], (_e, r) => got.push(r.specVersion));
  await new Promise((r) => setTimeout(r, 20)); v = 2;
  assert.deepEqual(got, [1]);
  assert.equal(await p.unsubscribe('state_runtimeVersion', 'state_unsubscribeRuntimeVersion', id), true);
  await assert.rejects(p.subscribe('x', 'grandpa_subscribeJustifications', [], () => {}), /not available over HTTPS/);
  await p.disconnect(); await assert.rejects(p.send('system_chain', []), /disconnected/);
});
