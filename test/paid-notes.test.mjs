import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findNotes, noteTotals } from '../tools/paid-notes.mjs';

const now = Date.parse('2026-12-23T12:00:00Z');
const rows = [
  { at: '2026-12-21T09:00:00Z', issues: [10, 11], notes: [{ issue: 10, kind: 'failure', note: 'A settle after the lease ends is refused.' }] },
  { at: '2026-12-23T09:00:00Z', issues: [20, 21], notes: [{ issue: 20, kind: 'limit', note: 'Reservations are dropped after 80 blocks without a turn.' }, { issue: 21, kind: 'failure', note: 'The faucet answers 429 to a second claim.' }] },
  { at: '2026-12-23T10:00:00Z', repo: 'polkadot-js/api', issues: [20], notes: [{ issue: 20, kind: 'fix', note: 'Reconnect before asking for a pruned block.' }] },
  { at: '2026-12-23T11:00:00Z', issues: [30], notes: [], raw: 'no json here' },
  { at: '2026-12-23T11:30:00Z', issues: [21], notes: [{ issue: 21, kind: 'failure', note: 'The faucet answers 429 to a second claim.' }] }
];
const titles = { 10: 'Settle refused', 20: 'CapacityReservationDropped too early', 'polkadot-js/api#20': 'State pruned' };

test('findNotes: every word has to be there, in the note, its kind or the title; newest first, each once', () => {
  assert.deepEqual(findNotes(rows, titles, { words: ['capacityreservationdropped'], now }).map((n) => n.url), ['https://github.com/flop-labs/network/issues/20']);
  assert.deepEqual(findNotes(rows, titles, { words: ['faucet', '429'], now }).map((n) => n.at), ['2026-12-23T11:30:00Z'], 'the same note again is shown once');
  assert.equal(findNotes(rows, titles, { words: ['faucet', 'settle'], now }).length, 0);
  assert.deepEqual(findNotes(rows, titles, { words: ['pruned'], now }).map((n) => [n.url, n.title]), [['https://github.com/polkadot-js/api/issues/20', 'State pruned']], 'the issue numbers are the tracker\'s own');
});

test('findNotes: by hours and by kind', () => {
  assert.equal(findNotes(rows, titles, { hours: 24, now }).length, 3);
  assert.deepEqual(findNotes(rows, titles, { kind: 'failure', now }).map((n) => n.url.split('/').at(-1)), ['21', '10']);
  assert.equal(findNotes([{ at: 'not a date', notes: [{ issue: 1, kind: 'fix', note: 'long enough' }] }], {}, { hours: 24, now }).length, 0);
});

test('noteTotals: turns, issues, notes and the turns that gave none', () => {
  assert.deepEqual(noteTotals(rows, { hours: 24, now }), { turns: 4, issues: 4, notes: 4, empty: 1, kinds: { limit: 1, failure: 2, fix: 1 } });
  assert.equal(noteTotals([], {}).turns, 0);
  // A turn that read three trackers is one turn, and empty only when its answer held no note at all.
  const at = '2026-12-23T11:40:00Z'; const three = (first, more = {}) => [{ at, part: 1, issues: [1, 2], notes: first, ...more }, { at, part: 2, repo: 'a/b', issues: [1], notes: [] }, { at, part: 3, repo: 'c/d', issues: [9], notes: first.length ? [{ issue: 9, kind: 'fix', note: 'long enough' }] : [] }];
  assert.deepEqual(noteTotals([...three([{ issue: 1, kind: 'fix', note: 'long enough' }]), ...three([], { raw: 'no json' })], { hours: 24, now }), { turns: 2, issues: 4, notes: 2, empty: 1, kinds: { fix: 2 } });
  assert.equal(noteTotals([{ at, part: 1, issues: [1], notes: [] }, { at, part: 2, repo: 'a/b', issues: [1], notes: [{ issue: 1, kind: 'fix', note: 'long enough' }] }], { now }).empty, 0);
});
