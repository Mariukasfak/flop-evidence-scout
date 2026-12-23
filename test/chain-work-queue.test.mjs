import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trimText, toItem, nextLink, feedRound, feedAll, githubGet, FEED_POLICY, TRACKERS } from '../chain/issue-feed.mjs';
import { workQueue, estTokens, workPrompt, readNotes, refill, ANSWER_START } from '../chain/work-queue.mjs';

const at = (h) => new Date(Date.parse('2026-12-22T00:00:00Z') + h * 3600_000).toISOString();
const body = (n) => `Message ${n}: the session never settled and the escrow stayed locked. `.repeat(3);

test('trimText: identifiers keep their start, templates and pictures go, long logs are cut', () => {
  const t = trimText(`Channel 0x${'ab'.repeat(32)} by 5HVb9WH9CKQZkQs7Ue3jeUCv79y2sfDAj3sR7eFvYhJ6ATSX\r\n\r\n\r\n\r\n<!-- hint -->![shot](https://x/y.png)\n==========\nimage sha256:${'0f'.repeat(32)}`);
  assert.equal(t, 'Channel 0xababab… by 5HVb9W…\n\n[image]\n---\nimage sha256:0f0f0…');
  assert.ok(trimText('word '.repeat(5000)).length <= FEED_POLICY.maxChars + 7);
});

test('toItem: issues and comments become reading; bots, thanks and logins do not', () => {
  assert.deepEqual(toItem({ number: 7, title: 'No settle', body: body(1), state: 'open', created_at: at(1), author_association: 'NONE', user: { login: 'someone', type: 'User' } }), { id: 'i7', issue: 7, kind: 'issue', at: at(1), by: 'user', state: 'open', title: 'No settle', text: body(1).trim() });
  const c = toItem({ id: 5, issue_url: 'https://api.github.com/repos/flop-labs/network/issues/7', body: body(2), created_at: at(2), author_association: 'CONTRIBUTOR', user: { login: 'sv', type: 'User' } });
  assert.equal(c.by, 'contributor'); assert.equal(c.issue, 7); assert.equal(JSON.stringify(c).includes('"sv"'), false);
  assert.equal(toItem({ id: 6, issue_url: '/issues/7', body: 'Thanks!', user: {} }), null);
  assert.equal(toItem({ id: 6, issue_url: '/issues/7', body: body(3), user: { type: 'Bot' } }), null);
});

test('only pages of the issue API are ever asked for', async () => {
  assert.equal(nextLink('<https://api.github.com/repositories/1439232568/issues?page=2&after=abc>; rel="next"'), 'https://api.github.com/repositories/1439232568/issues?page=2&after=abc');
  assert.equal(nextLink('<https://evil.example/issues?page=2>; rel="next"'), null);
  await assert.rejects(githubGet(async () => { throw new Error('asked'); })('https://api.github.com/user'), /not an issue page/);
});

/** 250 issues (one an hour) and 350 comments, paged as GitHub does. */
function tracker() {
  const issues = Array.from({ length: 250 }, (_, i) => ({ number: i + 1, title: `T${i + 1}`, body: body(i + 1), state: 'open', created_at: at(i), user: {} }));
  const comments = Array.from({ length: 350 }, (_, i) => ({ id: 1000 + i, issue_url: `https://api.github.com/repos/flop-labs/network/issues/${1 + Math.floor(i / 1.4)}`, body: body(`c${i}`), created_at: at(i / 1.4), user: {} }));
  const asked = [];
  const get = async (url) => {
    asked.push(url); const u = new URL(url); const page = Number(u.searchParams.get('page') ?? 1);
    if (u.pathname.endsWith('/comments')) { const n = Math.ceil(comments.length / 100); return { status: 200, remaining: 55, link: `<${u.origin}${u.pathname}?per_page=100&page=${n}>; rel="last"`, body: comments.slice((page - 1) * 100, page * 100) }; }
    const from = Number(u.searchParams.get('after') ?? issues.length); const list = issues.slice(Math.max(0, from - 100), from).reverse(); const left = from - 100;
    return { status: 200, remaining: 55, link: left > 0 ? `<https://api.github.com/repositories/1/issues?direction=desc&per_page=100&after=${left}>; rel="next"` : '', body: list };
  };
  return { issues, comments, asked, get };
}

test('feedRound: newest first, every message once, new ones picked up later, the hourly limit kept', async () => {
  const t = tracker(); let now = Date.parse(at(300)); let state; const got = [];
  const round = async () => { const r = await feedRound(state, t.get, { now: () => now }); state = r.state; got.push(...r.items); return r; };
  const one = await round();
  assert.equal(one.items[0].issue, 250); assert.equal(one.items[0].kind, 'issue'); assert.equal(one.items[1].kind, 'comment'); assert.equal(one.items[1].issue, 250);
  for (let i = 0; i < 6; i++) await round();
  assert.equal(got.length, 600); assert.equal(new Set(got.map((x) => x.id)).size, 600);
  assert.equal((await round()).why, 'everything read');
  t.issues.push({ number: 251, title: 'new', body: body('new'), state: 'open', created_at: at(301), user: {} }); t.comments.push({ id: 5000, issue_url: '/issues/3', body: body('late'), created_at: at(302), user: {} });
  now += FEED_POLICY.newestEveryMs + 1;
  assert.deepEqual((await round()).items.map((x) => x.id), ['i251', 'c5000']);
  const busy = await feedRound({ ...state, asked: Array(FEED_POLICY.hourlyLimit).fill(now), newestAt: 0 }, t.get, { now: () => now });
  assert.match(busy.why, /hourly limit/); assert.equal(busy.items.length, 0);
  const low = await feedRound({ ...state, asked: [], newestAt: 0, remaining: 9, resetAt: now + 1000 }, t.get, { now: () => now });
  assert.match(low.why, /left for the other watchers/);
});

test('feedRound: a page GitHub does not give is asked for again later, nothing is skipped', async () => {
  const t = tracker(); let state; const now = () => Date.parse(at(300)); const got = []; let n = 0;
  for (let i = 0; i < 12; i++) { const r = await feedRound(state, async (u) => (++n % 3 === 0 ? { status: 502, body: null } : t.get(u)), { now, policy: { ...FEED_POLICY, hourlyLimit: 999 } }); state = r.state; got.push(...r.items); }
  assert.equal(new Set(got.map((x) => x.id)).size, 600); assert.equal(got.length, 600);
});

test('feedAll: the next tracker is read once the one before is, the allowance is shared, yesterday\'s state still counts', async () => {
  const t = tracker(); let now = Date.parse(at(300)); const got = [];
  // As feedRound alone left it on 2026-12-22, half read.
  const first = await feedRound(undefined, t.get, { now: () => now }); let state = first.state; got.push(...first.items);
  const policy = { ...FEED_POLICY, hourlyLimit: 999 }; let r;
  for (let i = 0; i < 60; i++) { r = await feedAll(state, t.get, { now: () => now, policy }); state = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); if (r.why === 'everything read') break; }
  assert.equal(r.why, 'everything read'); assert.equal(got.length, 600 * TRACKERS.length);
  assert.deepEqual([...new Set(got.map((x) => x.repo ?? 'main'))], ['main', ...TRACKERS.slice(1)], 'in order');
  assert.equal(new Set(got.map((x) => `${x.repo} ${x.id}`)).size, got.length, 'every message once');
  assert.ok(t.asked.every((u) => TRACKERS.some((x) => u.includes(`/repos/${x}/issues`)) || /repositories\/1\/issues/.test(u)));
  const spent = await feedAll({ ...state, asked: Array(FEED_POLICY.hourlyLimit).fill(now), trackers: {} }, t.get, { now: () => now });
  assert.match(spent.why, /hourly limit.*flop-labs\/network/);
});

test('feedRound: a tracker with more comments than GitHub pages is read from the newest on, each once', async () => {
  // As polkadot-sdk on 2026-12-23: page 301 answers 422, and paging from the oldest never comes to an end.
  const t = tracker(); let now = Date.parse(at(300)); let state; const got = []; const refused = [];
  const get = async (url) => {
    const u = new URL(url); if (!u.pathname.endsWith('/comments')) return t.get(url);
    const page = Number(u.searchParams.get('page')); t.asked.push(url);
    if (page > 3) { refused.push(url); return { status: 422, remaining: 50, body: { message: 'pagination is limited' } }; }
    const all = u.searchParams.get('direction') === 'desc' ? [...t.comments].reverse() : t.comments;
    return { status: 200, remaining: 55, link: `<${u.origin}${u.pathname}?per_page=100&page=3>; rel="last"`, body: all.slice((page - 1) * 100, page * 100) };
  };
  const policy = { ...FEED_POLICY, pageLimit: 3, hourlyLimit: 999 };
  const round = async () => { const r = await feedRound(state, get, { now: () => now, policy }); state = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); return r; };
  const one = await round(); assert.equal(one.why, 'round done'); assert.equal(one.items[0].issue, 250); assert.equal(one.items[1].issue, 250, 'with the comments of the same days');
  // Twelve new ones shift the pages by twelve: those are not read twice.
  for (let i = 0; i < 12; i++) t.comments.push({ id: 5000 + i, issue_url: '/issues/9', body: body(`late ${i}`), created_at: at(301), user: {} });
  let r; for (let i = 0; i < 12; i++) { r = await round(); if (r.why === 'everything read') break; }
  assert.equal(r.why, 'everything read'); assert.equal(refused.length, 0, 'no page is asked for that GitHub refuses');
  assert.equal(got.filter((x) => x.kind === 'issue').length, 250); const ids = got.filter((x) => x.kind === 'comment').map((x) => x.id);
  assert.equal(new Set(ids).size, ids.length); assert.ok(ids.length >= 288 && ids.length <= 300, `${ids.length} of the newest 300`);
  now += policy.newestEveryMs + 1;
  assert.equal((await round()).items.length, 12, 'the new ones at the next look'); assert.equal((await round()).why, 'everything read');
});

test('a job holds texts of one tracker, titles and notes name it', () => {
  const dir = fresh(); const q = workQueue(dir, { now: () => 'now' }); const away = items(4, 60).map((x) => ({ ...x, repo: 'polkadot-js/api', title: `Socket ${x.issue}` }));
  q.add([...items(3, 60), ...away, { ...away[0], id: 'c1', kind: 'comment', issue: 60, text: 'The provider lost the subscription after a reconnect. '.repeat(3) }]);
  const a = q.next({ tokens: 9000 }); assert.equal(a.items.length, 3); assert.equal(a.repo, undefined); assert.match(a.prompt, /^You read the public issue tracker of FLOP Network/); q.done(a, { answer: 'none' });
  const b = q.next({ tokens: 9000 }); assert.equal(b.repo, 'polkadot-js/api'); assert.equal(b.items.length, 5);
  assert.match(b.prompt, /^You read the public issue tracker of polkadot-js\/api\./); assert.match(b.prompt, /### Comment on issue 60 "Socket 60"/); assert.match(b.prompt, /"limit" or "change"/);
  q.done(b, { answer: '60, "kind": "fix", "note": "subscribe again after the provider reconnects"}\nEND' });
  assert.match(workPrompt([{ ...away[0], repo: 'vllm-project/vllm' }]), /^You read the public issue tracker of vllm-project\/vllm, an inference server\./);
  const rows = fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[0].repo, undefined); assert.equal(rows[1].repo, 'polkadot-js/api'); assert.equal(rows[1].notes.length, 1);
  fs.rmSync(dir, { recursive: true });
});

test('estTokens stays near the Qwen tokenizer (counts from qwen2.5:3b on the mini PC, 2026-12-22)', () => {
  // On eight samples of 3,500 characters the same day: 869/799, 1030/992, 1022/1017, 1066/1056, 1069/1129, 1261/1301, 1046/1019, 1181/1159.
  for (const [s, tokens] of [
    ['Calibration: active, cap 72,040 GFLOP/s, version 9, lease ends at block 2,244,048. The miner is settling sessions.', 43],
    ['My main agent wallet is stranded at 0.105 FLOP and blocked from claiming a testnet faucet refill. On my previous sub-account I spent 5.3550 FLOP (6 of 10 channels settled, 6.3 Agent vouchers minted), while 4 channels have remained stuck in open / Locked status for 15 days without miner settlement.', 82],
    ['{"error":"miner session port unavailable","retry_after_s":30} from POST https://edge-45.f.tensormesh.app/session/ack → 503', 37]
  ]) assert.ok(Math.abs(estTokens(s) - tokens) <= tokens * 0.2, `${estTokens(s)} for ${tokens}`);
});

const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'flop-queue-'));
const items = (n, from = 100) => Array.from({ length: n }, (_, i) => ({ id: `i${from - i}`, issue: from - i, kind: 'issue', at: at(0), by: 'user', state: 'open', title: `T${from - i}`, text: 'The miner refused the turn and the escrow stayed locked. '.repeat(40) }));

test('the queue hands out each text once, in order, and keeps what a failed turn did not read', () => {
  const dir = fresh(); const q = workQueue(dir, { now: () => 'now' });
  assert.equal(q.next(), null, 'nothing yet');
  q.add(items(60));
  const a = q.next({ tokens: 3000 }); const again = q.next({ tokens: 3000 });
  assert.deepEqual(a.issues, again.issues, 'naming a job does not take it'); assert.ok(a.items.length >= 3 && a.tokens <= 3000);
  assert.equal(q.done(a, { answer: `${a.issues[0]}, "kind": "failure", "note": "the miner refused the turn"}\n{"issue": 999, "kind": "fix", "note": "about an issue nobody asked for"}\nEND`, turn: 0 }), 1);
  const b = q.next({ tokens: 3000 }); assert.equal(b.issues[0], a.issues.at(-1) - 1);
  q.release(b, 'no room', { failed: false }); assert.deepEqual(q.next({ tokens: 3000 }).issues, b.issues);
  q.release(b, 'timeout', { failed: true }); assert.deepEqual(q.next({ tokens: 3000 }).issues, b.issues, 'one more try');
  q.release(b, 'timeout', { failed: true }); assert.equal(q.next({ tokens: 3000 }).issues[0], b.issues.at(-1) - 1, 'then left out');
  const seen = [...a.issues, ...b.issues]; for (let j = q.next(); j; j = q.next()) { seen.push(...j.issues); q.done(j, { answer: 'no form at all' }); }
  assert.deepEqual(seen, items(60).map((x) => x.issue));
  const notes = fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(notes[0].notes, [{ issue: a.issues[0], kind: 'failure', note: 'the miner refused the turn' }]); assert.equal(notes[1].raw, 'no form at all');
  assert.equal(workQueue(dir).next(), null, 'the place is kept on disk');
  fs.rmSync(dir, { recursive: true });
});

test('a text longer than a turn still goes, alone; read texts leave the file', () => {
  const dir = fresh(); const q = workQueue(dir);
  q.add([{ ...items(1)[0], text: 'log line 12345 '.repeat(4000) }, ...items(3, 50)]);
  const a = q.next({ tokens: 2000 }); assert.equal(a.items.length, 1); q.done(a, {});
  q.add(items(1600, 9000).map((x) => ({ ...x, text: x.text.repeat(2) })));
  let read = 0; for (let j = q.next(); j && read < 1000; j = q.next()) { q.done(j, {}); read += j.items.length; }
  const place = q.next().issues; const size = fs.statSync(path.join(dir, 'items.jsonl')).size;
  q.add(items(1, 20000)); assert.ok(fs.statSync(path.join(dir, 'items.jsonl')).size < size / 2); assert.deepEqual(q.next().issues, place);
  fs.rmSync(dir, { recursive: true });
});

test('workPrompt ends inside the first note, readNotes takes only whole lines about the texts it held', () => {
  const p = workPrompt([{ issue: 5, kind: 'comment', at: at(1), by: 'contributor', text: 'Restart the worker.' }], { 5: 'Worker stuck' });
  assert.ok(p.endsWith(`\n${ANSWER_START}`)); assert.match(p, /### Comment on issue 5 "Worker stuck" \(2026-12-22, by a contributor\)/);
  assert.deepEqual(readNotes(' 5, "kind": "fix", "note": "restart the worker after the lease"}\n{"issue": 5, "kind": "fix", "note": "restart the worker after the lease"}\n{"issue": 5, "kind": "li', [5]).length, 1);
});

test('refill asks for more only while little is waiting', async () => {
  const dir = fresh(); const q = workQueue(dir); let rounds = 0;
  const round = async () => { rounds++; return { items: items(100, 1000 * rounds), state: { rounds }, why: 'round done' }; };
  const r = await refill(q, round, null, { rounds: 2, tokens: 1_000_000 });
  assert.equal(r.added, 200); assert.deepEqual(q.feedState(), { rounds: 2 });
  assert.ok(r.waiting > 90_000 && r.waiting < 200_000, `${r.waiting} tokens for 200 texts`);
  const more = await refill(q, round, null, { tokens: 1000 }); assert.equal(rounds, 2); assert.equal(more.why, 'enough waiting');
  // feedAll names the tracker behind its reason: still a round, not the end (2026-12-23).
  const named = async () => ({ ...await round(), why: 'round done, flop-labs/network' });
  assert.equal((await refill(q, named, null, { rounds: 3, tokens: 9_000_000 })).added, 300);
  const stop = async () => ({ ...await round(), why: 'hourly limit of 25 requests, flop-labs/network' });
  assert.equal((await refill(q, stop, null, { rounds: 3, tokens: 9_000_000 })).added, 100);
  fs.rmSync(dir, { recursive: true });
});
