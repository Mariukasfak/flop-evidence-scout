import test from 'node:test';
import assert from 'node:assert/strict';
import { terminalEvent, reconciledRow, settleCallFor, openedEvent, rpcRetry, isRateLimit } from '../chain/settle-find.mjs';
import { isPaidSettle } from '../chain/spend-lib.mjs';

const CH = '0xbf27ffe79e34f3e3dc4f8479e4fdae4738b754e2315bdd4f75a2b2b9b30c7656';
const ev = (section, method, data, i = 2) => ({ event: { section, method, data }, phase: { applyExtrinsic: i } });

test('terminalEvent finds the Settled event of our channel only (2026-12-16 Scribe 0xbf27…)', () => {
  const events = [
    ev('system', 'ExtrinsicSuccess', [], 1),
    ev('computeChannel', 'Settled', ['0x' + '11'.repeat(32), 5n, 0n, 9n, true]),
    ev('computeChannel', 'Settled', [CH.toUpperCase().replace('0X', '0x'), 10200000000000000000n, 0n, 312345n, { isTrue: true }], 3),
  ];
  const t = terminalEvent(events, CH);
  assert.equal(t.method, 'Settled');
  assert.equal(t.index, 3);
  assert.equal(t.minerPaid, 10200000000000000000n);
  assert.equal(t.aggregateGn, 312345n);
  assert.equal(t.cooperative, true);
  assert.equal(terminalEvent(events.slice(0, 2), CH), null);
});

test('terminalEvent reports other terminal outcomes without amounts', () => {
  assert.deepEqual(terminalEvent([ev('computeChannel', 'TimedOutRefunded', [CH, 1n])], CH), { method: 'TimedOutRefunded', index: 2 });
  assert.equal(terminalEvent([ev('computeChannel', 'Opened', [CH])], CH), null, 'not terminal');
  assert.equal(terminalEvent([ev('computeChannel', 'Settled', [CH, 1n, 0n, 1n, false])], CH).cooperative, false);
});

test('reconciledRow is a paid settle for the gates and keeps the SDK error', () => {
  const row = reconciledRow({ channelId: CH, txHash: '0xabc', minerPaid: 10200000000000000000n, burned: 0n, aggregateGn: 312345n, cooperative: true, block: 1481990 },
    { sdkError: 'cooperative settlement outcome unknown', freeBefore: 19560737247403887486n, freeAfter: 6398886299938887486n });
  assert.equal(row.event, 'settled');
  assert.equal(row.minerPaid, '10200000000000000000');
  assert.equal(row.spentTotal, '13161850947465000000');
  assert.equal(row.settledBlock, 1481990);
  assert.match(row.sdkError, /outcome unknown/);
  assert.equal(isPaidSettle(row), true);
  assert.equal(reconciledRow({ channelId: CH, block: 1 }).spentTotal, null);
});

test('a settle inside utility.forceBatch counts (miners since 2026-12-15, spec 1014049)', () => {
  const settle = { section: 'computeChannel', method: 'settle', args: [CH, '0xroot', 238045n] };
  const evidence = { section: 'computeChannel', method: 'submitToplocEvidence', args: [CH, '0xref'] };
  assert.equal(settleCallFor(settle, CH), true);
  assert.equal(settleCallFor({ section: 'utility', method: 'forceBatch', args: [[evidence, settle]] }, CH), true);
  assert.equal(settleCallFor({ section: 'utility', method: 'batchAll', args: [[settle]] }, CH.toUpperCase().replace('0X', '0x')), true);
  assert.equal(settleCallFor({ section: 'utility', method: 'forceBatch', args: [[evidence]] }, CH), false, 'evidence alone is not a settle');
  assert.equal(settleCallFor({ section: 'utility', method: 'forceBatch', args: [[{ ...settle, args: ['0x' + '22'.repeat(32)] }]] }, CH), false, 'another channel');
  assert.equal(settleCallFor({ section: 'computeChannel', method: 'forceSettle', args: [CH] }, CH), false);
  assert.equal(settleCallFor(undefined, CH), false);
});

test('openedEvent finds the ChannelOpened of our agent with that miner only (2026-12-17 Scribe 0x1e35… on edge-58)', () => {
  const AG = '0x' + 'aa'.repeat(32); const MI = '0x' + 'bb'.repeat(32); const ID = '0x1e35706b02e0463ddbaf78425ec5441bb80fbf095ed977dde1119e2c76878101';
  const h = (x) => ({ toHex: () => x });
  const named = (o) => Object.assign([o.channelId, o.agent, o.miner, o.escrow], o);
  const events = [
    ev('computeChannel', 'ChannelOpened', named({ channelId: h('0x' + '11'.repeat(32)), agent: h('0x' + 'cc'.repeat(32)), miner: h(MI), escrow: 1n })),
    ev('computeChannel', 'ChannelOpened', named({ channelId: h('0x' + '22'.repeat(32)), agent: h(AG), miner: h('0x' + 'dd'.repeat(32)), escrow: 2n })),
    ev('computeChannel', 'Settled', named({ channelId: h(ID), agent: h(AG), miner: h(MI), escrow: 3n })),
    ev('computeChannel', 'ChannelOpened', named({ channelId: h(ID.toUpperCase().replace('0X', '0x')), agent: h(AG.toUpperCase().replace('0X', '0x')), miner: h(MI), escrow: 3920000000000000000n })),
  ];
  assert.deepEqual(openedEvent(events, AG, MI), { channelId: ID, escrow: '3920000000000000000' });
  assert.equal(openedEvent(events.slice(0, 3), AG, MI), null);
  assert.deepEqual(openedEvent([ev('computeChannel', 'ChannelOpened', [h(ID), h(AG), h(MI), 5n])], AG, MI), { channelId: ID, escrow: '5' }, 'positional data');
});

test('rpcRetry: waits out the public RPC rate limit, other errors and the last try throw (2026-12-18)', async () => {
  const waits = [];
  const sleep = async (ms) => { waits.push(ms); };
  let n = 0;
  const flaky = async () => { n++; if (n < 3) throw new Error('-32999: RPC rate limit exceeded'); return 'block'; };
  assert.equal(await rpcRetry(flaky, { sleep, waitMs: 10 }), 'block');
  assert.deepEqual(waits, [10, 20]);
  await assert.rejects(rpcRetry(async () => { throw new Error('genesis mismatch'); }, { sleep }), /genesis mismatch/);
  let m = 0;
  await assert.rejects(rpcRetry(async () => { m++; throw new Error('429 Too many connections'); }, { sleep, tries: 3 }), /Too many/);
  assert.equal(m, 3);
  assert.equal(isRateLimit(new Error('disconnected: 1006')), false);
});
