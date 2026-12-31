import test from 'node:test';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trimText, toItem, nextLink, feedRound, feedAll, feedMore, questionRound, paperRound, threadRound, toQuestion, toPaper, toThread, stackGet, arxivGet, threadGet, githubGet, FEED_POLICY, QUESTION_POLICY, PAPER_POLICY, THREAD_POLICY, QUESTIONS, PAPERS, THREADS, TRACKERS } from '../chain/issue-feed.mjs';
import { workQueue, shelfOf, stock, estTokens, workPrompt, readNotes, refill, ANSWER_START, WORK_POLICY } from '../chain/work-queue.mjs';

const at = (h) => new Date(Date.parse('2026-12-22T00:00:00Z') + h * 3600_000).toISOString();
const body = (n) => `Message ${n}: the session never settled and the escrow stayed locked. `.repeat(3);

test('trimText: identifiers keep their start, templates and pictures go, long logs are cut', () => {
  const t = trimText(`Channel 0x${'ab'.repeat(32)} by 5HVb9WH9CKQZkQs7Ue3jeUCv79y2sfDAj3sR7eFvYhJ6ATSX\r\n\r\n\r\n\r\n<!-- hint -->![shot](https://x/y.png)\n==========\nimage sha256:${'0f'.repeat(32)}`);
  assert.equal(t, 'Channel 0xababab… by 5HVb9W…\n\n[image]\n---\nimage sha256:0f0f0…');
  assert.ok(trimText('word '.repeat(5000)).length <= FEED_POLICY.maxChars + 7);
  // Blanks: none at the end of a line, two at the most within one, and a hundred thousand of them take no time (20 s until 2026-12-29).
  assert.equal(trimText('a  b    c\t \t \n    d \n\n\n\ne\t'), 'a  b  c\n  d\n\ne'); const from = Date.now(); assert.equal(trimText(`a${' '.repeat(100_000)}b`), 'a  b'); assert.ok(Date.now() - from < 2000);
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
  // What a clock a day ahead has left behind does not count.
  t.issues.push({ number: 252, title: 'newer', body: body('newer'), state: 'open', created_at: at(303), user: {} }); const ahead = now + 86_400_000;
  assert.deepEqual((await feedRound({ ...state, asked: Array(FEED_POLICY.hourlyLimit).fill(ahead), newestAt: ahead, remaining: 9, resetAt: ahead + 3600_000 }, t.get, { now: () => now })).items.map((x) => x.id), ['i252']);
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

test('a job may hold texts of one tracker: titles and notes name it', () => {
  const dir = fresh(); const q = workQueue(dir, { now: () => 'now', policy: { ...WORK_POLICY, parts: 1 } }); const away = items(4, 60).map((x) => ({ ...x, repo: 'polkadot-js/api', title: `Socket ${x.issue}` }));
  q.add([...items(3, 60), ...away, { ...away[0], id: 'c1', kind: 'comment', issue: 60, text: 'The provider lost the subscription after a reconnect. '.repeat(3) }]);
  const a = q.next({ tokens: 9000 }); assert.equal(a.items.length, 3); assert.equal(a.repo, undefined); assert.match(a.prompt, /^You read the public issue tracker of FLOP Network/); q.done(a, { answer: 'none' });
  const b = q.next({ tokens: 9000 }); assert.equal(b.repo, 'polkadot-js/api'); assert.equal(b.items.length, 5);
  assert.match(b.prompt, /^You read the public issue tracker of polkadot-js\/api\./); assert.match(b.prompt, /### Comment on issue 60 "Socket 60"/); assert.match(b.prompt, /"limit" or "change"/);
  q.done(b, { answer: '60, "kind": "fix", "note": "subscribe again after the provider reconnects"}\nEND' });
  for (const repo of ['vllm-project/vllm', 'sgl-project/sglang', 'ggml-org/llama.cpp', 'huggingface/text-generation-inference']) { assert.ok(TRACKERS.includes(repo)); assert.ok(workPrompt([{ ...away[0], repo }]).startsWith(`You read the public issue tracker of ${repo}, an inference server.`)); }
  const rows = fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(rows[0].repo, undefined); assert.equal(rows[1].repo, 'polkadot-js/api'); assert.equal(rows[1].notes.length, 1);
  fs.rmSync(dir, { recursive: true });
});

test('a question goes on with the next tracker, each under its own task, and the notes know which (2026-12-28)', () => {
  const dir = fresh(); const q = workQueue(dir, { now: () => 'now' }); const of = (repo, n, from) => items(n, from).map((x) => ({ ...x, repo, title: `${repo ?? 'home'} ${x.issue}` }));
  // As they come from the feed: a few of ours, then of two others, and ours again.
  q.add([...of(undefined, 3, 60), ...of('polkadot-js/api', 2, 900), ...of('vllm-project/vllm', 2, 5000), ...of(undefined, 1, 40)]);
  const a = q.next({ tokens: 20_000 }); assert.equal(a.items.length, 8); assert.equal(a.repo, undefined); assert.deepEqual(a.issues, [60, 59, 58, 900, 899, 5000, 4999, 40]);
  assert.deepEqual(a.parts, [{ issues: [60, 59, 58, 40] }, { repo: 'polkadot-js/api', issues: [900, 899] }, { repo: 'vllm-project/vllm', issues: [5000, 4999] }]);
  const p = a.prompt; assert.match(p, /^You read the public issue tracker of FLOP Network/); assert.equal(p.split('NEXT SOURCE. You read the public issue tracker of').length, 3);
  const order = ['issue 60', '### Issue 40', 'tracker of polkadot-js/api', '### Issue 899', 'tracker of vllm-project/vllm', '### Issue 4999', 'NOTES on'].map((s) => p.toLowerCase().indexOf(s.toLowerCase())); assert.ok(order.every((x, i) => x > (order[i - 1] ?? -1)), `${order}`);
  assert.match(p, /NOTES on issues 60, 59, 58, 40 of flop-labs\/network; issues 900, 899 of polkadot-js\/api; issues 5000, 4999 of vllm-project\/vllm\. One JSON/); assert.match(p, /"limit", "change" or "miner"/); assert.ok(p.endsWith(ANSWER_START));
  assert.ok(Math.abs(estTokens(p) - a.tokens) < 0.2 * a.tokens, `${estTokens(p)} for ${a.tokens}`);
  assert.equal(q.done(a, { answer: '900, "kind": "fix", "note": "subscribe again after the provider reconnects"}\n{"issue": 60, "kind": "miner", "note": "the miner refused the turn"}\nEND', turn: 3 }), 2);
  const rows = () => fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(rows().map((r) => [r.turn, r.part, r.repo, r.issues.length, r.notes.map((n) => n.issue), r.raw]), [[3, 1, undefined, 4, [60], undefined], [3, 2, 'polkadot-js/api', 2, [900], undefined], [3, 3, 'vllm-project/vllm', 2, [], undefined]]);
  assert.equal(q.next(), null, 'all of it is read');
  // Both trackers have an issue 58: a note could mean either, so the question ends before the second one.
  q.add([...of(undefined, 3, 60), ...of('polkadot-js/api', 4, 59)]); const b = q.next({ tokens: 20_000 }); assert.deepEqual(b.issues, [60, 59, 58]); assert.equal(b.parts, undefined); q.done(b, { answer: 'nothing in form' });
  assert.equal(rows().at(-1).raw, 'nothing in form'); assert.equal(rows().at(-1).part, undefined); assert.deepEqual(q.next({ tokens: 20_000 }).issues, [59, 58, 57, 56]);
  // No more than four, and never more than asked for, the other tasks counted.
  const two = fresh(); const r = workQueue(two); r.add(['a/a', 'b/b', 'c/c', 'd/d', 'e/e', 'f/f'].flatMap((repo, i) => of(repo, 1, 100 * (i + 1))).map((x) => ({ ...x, text: 'The miner refused the turn.' }))); const c = r.next({ tokens: 38_500 }); assert.equal(c.parts.length, WORK_POLICY.parts); assert.ok(Math.abs(estTokens(c.prompt) / c.tokens - 1) < 0.25, `${estTokens(c.prompt)} for ${c.tokens}, the four tasks counted`); r.done(c, { answer: 'nothing in form' });
  assert.deepEqual(fs.readFileSync(path.join(two, 'notes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).raw), ['nothing in form', undefined, undefined, undefined], 'kept once');
  assert.deepEqual(r.next({ tokens: 38_500 }).parts.map((x) => x.repo), ['e/e', 'f/f']);
  const three = fresh(); const s = workQueue(three); s.add([...items(4, 60), ...of('a/a', 30, 9000), ...of('b/b', 30, 7000), ...of('c/c', 60, 5000)]);
  const seen = []; for (let j = s.next({ tokens: 9_000 }); j; j = s.next({ tokens: 9_000 })) { assert.ok(j.tokens <= 9_000 && estTokens(j.prompt) < 9_900, `${j.tokens} ${estTokens(j.prompt)}`); seen.push(...j.items.map((x) => `${x.repo ?? ''}#${x.issue}`)); s.done(j, {}); }
  assert.equal(seen.length, 124); assert.equal(new Set(seen).size, 124); for (const d of [dir, two, three]) fs.rmSync(d, { recursive: true });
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

test('two shelves: every text goes to one of them, notes and titles stay with the store (2026-12-28)', () => {
  const dir = fresh(); const store = workQueue(dir); store.add(items(60));
  const one = items(1)[0]; const each = estTokens(one.text) + 40;
  const a = shelfOf(dir, 'scout', { now: () => 'now' }); const b = shelfOf(dir, 'scribe');
  assert.ok(stock(store, a, 10 * each) >= 10 * each); assert.ok(stock(store, b, 10 * each) >= 10 * each); assert.equal(store.next().issues[0], 80, 'ten to each, from the top');
  const lying = a.count(); assert.equal(lying, 10 * each); assert.equal(stock(store, a, 10 * each), lying, 'enough lies there'); assert.equal(store.next().issues[0], 80);
  // Reading: each in its own order, at its own pace.
  const ja = a.next({ tokens: 4 * each }); const jb = b.next({ tokens: 4 * each }); assert.deepEqual([ja.issues[0], jb.issues[0]], [100, 90]); assert.match(ja.prompt, /T100/);
  assert.equal(a.done(ja, { answer: `${ja.issues[0]}, "kind": "failure", "note": "the miner refused the turn"}\nEND` }), 1); b.done(jb, { answer: '' });
  assert.equal(fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8').trim().split('\n').length, 2); assert.ok(!fs.existsSync(path.join(dir, 'scout', 'notes.jsonl')) && !fs.existsSync(path.join(dir, 'scout', 'titles.json')));
  // Only what is missing comes after it, and a comment there finds the title of its issue in the store.
  store.add([{ ...one, id: 'c1', issue: 7, kind: 'comment', title: undefined, repo: 'x/y' }, { ...one, id: 'i7', issue: 7, title: 'Late title', repo: 'x/y' }]);
  assert.equal(stock(store, a, 1e9), a.count(), 'the store is empty then'); assert.equal(store.next(), null); assert.deepEqual([store.waiting(), store.count()], [0, 0]);
  const seen = [...ja.issues, ...jb.issues]; const texts = [];
  for (const q of [a, b]) for (let j = q.next(); j; j = q.next()) { seen.push(...j.issues); texts.push(j.prompt); q.done(j, {}); }
  assert.equal(new Set(seen).size, 61); for (const x of items(60)) assert.ok(seen.includes(x.issue)); assert.ok(texts.some((p) => p.includes('issue 7 "Late title"')));
  assert.equal(stock(store, b, 1000), 0);
  fs.rmSync(dir, { recursive: true });
});

test('texts on the way to a shelf are passed over first: a break loses some, none comes twice', () => {
  const dir = fresh(); const store = workQueue(dir); store.add(items(9)); const shelf = shelfOf(dir, 'scout');
  assert.throws(() => stock(store, { count: () => 0, add: () => { throw new Error('ENOSPC'); } }, 1), /ENOSPC/);
  assert.equal(store.next().issues[0], 99); stock(workQueue(dir), shelf, 1); assert.equal(shelf.next().issues[0], 99);
  // The store drops what it gave out from its file, and its place stays right.
  const big = items(1600, 9000).map((x) => ({ ...x, text: x.text.repeat(2) })); store.add(big); store.take(900_000);
  const place = store.next().issues; const size = fs.statSync(path.join(dir, 'items.jsonl')).size; store.add(items(1, 20000));
  assert.ok(fs.statSync(path.join(dir, 'items.jsonl')).size < size / 2); assert.deepEqual(store.next().issues, place);
  // The shelf does the same, so it does not grow for ever.
  assert.ok(stock(store, shelf, 100_000) >= 100_000); assert.equal(shelf.next().issues[0], 99);
  fs.rmSync(dir, { recursive: true });
});

test('a shelf holds what its session reads, whatever an earlier one left there (2026-12-28)', () => {
  // That day 3.5 million tokens of abstracts lay on Scribe's shelf and passed for 4.4: a session of 91 turns ended after 86.
  const dir = fresh(); const store = workQueue(dir); const shelf = shelfOf(dir, 'scribe');
  const text = 'Agents that buy answers from servers they do not know can not see which model ran. We ask each server a few questions whose answers were measured before, and compare the first words of what comes back with the ones on record. In 1,200 trials with four open models the check finds a smaller model in 98.2% of the cases and costs under 2% of the tokens. It says nothing about a server that changes the model after the check, so we mix the questions into the paid work and pay each part only when its check holds. ';
  store.add(Array.from({ length: 6000 }, (_, i) => ({ id: `x${i}`, issue: 900_000 - i, repo: 'arxiv.org (cs.CR)', kind: 'issue', at: at(0), by: 'author', state: 'cs.CR', title: `Checking the model behind an answer, part ${i}`, text: `Part ${i}. ${text.repeat(1 + i % 5)}` })));
  const turn = 41_000; const read = (n) => { let sum = 0; for (let i = 0; i < n; i++) { const j = shelf.next({ tokens: turn }); if (!j) break; sum += j.tokens; shelf.done(j, {}); } return sum; };
  assert.ok(stock(store, shelf, 10 * turn) >= 10 * turn); assert.ok(read(2) > 1.9 * turn);
  const want = 20 * turn; const lying = stock(store, shelf, want); assert.ok(lying >= want && lying < want + 3000, `${lying}`); assert.equal(lying, shelf.count());
  assert.ok(read(99) >= want); assert.equal(shelf.count(), 0);
  // Of the store only its size is asked: that takes everything for abstracts, and is never much above what is there.
  assert.ok(store.waiting() > 0.7 * store.count() && store.waiting() < 1.05 * store.count(), `${store.waiting()} of ${store.count()}`);
  const other = fresh(); const issues = workQueue(other); issues.add(items(500).map((x) => ({ ...x, text: 'POST https://edge-45.example/session/ack 503 {"error":"port 8443 unavailable","retry_after_s":30} at 14:02:11. '.repeat(12) }))); assert.ok(issues.waiting() < issues.count());
  for (const d of [dir, other]) fs.rmSync(d, { recursive: true });
});

test('a file somebody is reading is replaced a moment later (Windows)', async () => {
  const dir = fresh(); const store = workQueue(dir); store.add(items(2));
  const reader = spawn(process.execPath, ['-e', 'const fs = require("fs"); const fd = fs.openSync(process.argv[1]); console.log("open"); setTimeout(() => fs.closeSync(fd), 400);', path.join(dir, 'titles.json')]);
  await new Promise((ok) => reader.stdout.once('data', ok));
  store.add([{ ...items(1)[0], id: 'late', issue: 7, title: 'Late' }]); assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'titles.json'), 'utf8'))['7'], 'Late');
  assert.deepEqual(fs.readdirSync(dir).filter((n) => n.endsWith('.tmp')), []);
  await new Promise((ok) => reader.once('close', ok)); fs.rmSync(dir, { recursive: true });
});

test('the session program reads from its agent\'s shelf, as the run fills it', () => {
  const src = fs.readFileSync(new URL('../chain/direct-session.mjs', import.meta.url), 'utf8');
  assert.match(src, /const queue = args\.includes\('--shelf'\) \? shelfOf\(path\.join\(DATA, 'data\/local\/work'\), agent, \{ log: say \}\) : args\.includes\('--work'\) \? workQueue\(path\.join\(DATA, 'data\/local\/work'\), /);
  assert.match(fs.readFileSync(new URL('../chain/auto-spend.mjs', import.meta.url), 'utf8'), /'--work', '--shelf',/);
  // Its chain calls (session-runtime quickSigner, tuneRuntime): 12 blocks to live, signed on one 20 before the best; an open begins only while the offer lasts for two of them.
  assert.match(src, /const CALL_LIFE = 12;/); assert.match(src, /noRoom, landTries: 12, offerRoom: 2 \* CALL_LIFE,/); assert.match(src, /quickSigner\(api, signer, \{ era: 32, life: CALL_LIFE, sameTip: Infinity,/);
  assert.match(src, /release: \(job, why, failed\) => queue\.release\(job, why, \{ failed \}\)\s+\}\s+\}, sharesOf\(closeShare, coverShare, TURNS\)\);/, 'the part of the window the run asked to keep');
  assert.match(src, /let close = closeShare === null \? null : \{ share: closeShare \};/, 'the journal says it also of a session that ends before its settle'); assert.match(src, /onClose: \(blocks\) => \{ close = \{ \.\.\.close, \.\.\.blocks \}; \}/);
  assert.match(src, /const late = quick\?\.dead && .{0,80} && \(!quick\.dead\.refused \|\| await quick\.gone\(\)\);/, 'refused by every node: never submitted only when its life is over');
  assert.match(src, /const full = late \? noRoomWords\(thrown\) : null;\s+const err = full \? new Error\(full\) : late \?/, 'auto-spend must read why: the place was gone');
});

// A help site: n questions, one a day, each with two answers; from the newest on, 100 a page.
const site = (n, quota = 300) => { const asked = []; const q = (i) => ({ question_id: i, title: `Why does &quot;call ${i}&quot; hang?`, body_markdown: `Question ${i}: Vec&lt;u8&gt; never decodes after the upgrade. `.repeat(3), creation_date: 1_600_000_000 + i * 86_400, is_answered: i % 2 === 0, answers: [{ answer_id: 10 * i + 1, body_markdown: `Answer ${i}: fetch the metadata again. `.repeat(4), creation_date: 1_600_000_100 + i * 86_400, is_accepted: true }, { answer_id: 10 * i + 2, body_markdown: 'Thanks!', creation_date: 1_600_000_200 + i * 86_400 }] });
  return { asked, get: async (url) => { asked.push(url); const before = Number(/todate=(\d+)/.exec(url)?.[1] ?? Infinity); const left = Array.from({ length: n }, (_, i) => q(n - i)).filter((x) => x.creation_date <= before); return { status: 200, body: { items: left.slice(0, 100), has_more: left.length > 100, quota_remaining: quota - asked.length } }; } }; };

test('questionRound: every question of every site once, newest first, answers with their question, within the allowance (2026-12-24)', async () => {
  const [q, a, ...none] = toQuestion({ question_id: 9, title: 'Is &lt;T&gt; needed?', body_markdown: `${body(1)} &amp;lt;`, creation_date: 1_766_000_000, is_answered: true, answers: [{ answer_id: 91, body_markdown: body(2), creation_date: 1_766_000_100, is_accepted: true }, { answer_id: 92, body_markdown: '+1', creation_date: 1_766_000_200 }] }, 'x.com');
  assert.deepEqual([q.id, q.issue, q.repo, q.kind, q.state, q.title, a.id, a.issue, a.kind, a.by, none.length], ['q9', 9, 'x.com', 'issue', 'answered', 'Is <T> needed?', 'a91', 9, 'comment', 'accepted', 0]); assert.ok(q.text.endsWith('&lt;'));
  const s = site(230, 9999); let now = 1e12; let state; const got = []; let r;
  for (let i = 0; i < 99; i++) { r = await questionRound(state, s.get, { now: () => now }); state = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); now += 60_000; if (!r.items.length) break; }
  assert.equal(r.why, 'everything read, Stack Exchange'); assert.equal(got.length, 460 * QUESTIONS.length); assert.equal(new Set(got.map((x) => `${x.repo} ${x.id}`)).size, got.length);
  assert.deepEqual([...new Set(got.map((x) => x.repo))], QUESTIONS.map((x) => x.repo)); assert.equal(got[0].issue, 230); assert.equal(got[1].id, 'a2301');
  // Each group leaves out the tags of the ones before it, so no question stands in two of them.
  assert.match(QUESTIONS[3].query, /tagged=websocket;server-sent-events&nottagged=substrate;.*;scheduled-tasks$/);
  const many = site(9e3, 9999); let st; let pages = 0; for (; pages < 99; pages++) { const x = await questionRound(st, many.get, { now: () => 5 }); st = x.state; if (!x.items.length) { assert.match(x.why, /hourly limit/); break; } } assert.equal(pages, QUESTION_POLICY.hourlyLimit);
  // The day's allowance runs low, or the site asks for a pause: it is left alone for a while.
  const low = await questionRound({}, site(500, QUESTION_POLICY.leave).get, { now: () => 5 }); assert.equal(low.items.length, 200); assert.match((await questionRound(low.state, null, { now: () => 6 })).why, /rests/);
  const down = await questionRound({}, async () => ({ status: 502, body: null }), { now: () => 5 }); assert.match(down.why, /answered 502/); assert.equal((await questionRound(down.state, null, { now: () => 3_000_000 })).items.length, 0);
  await assert.rejects(stackGet(async () => { throw new Error('asked'); })('https://evil.example/2.3/questions'), /not the Stack Exchange API/);
});

// arXiv's feed as it came on 2026-12-28 (one entry, its abstract cut), and one of n papers, one every 20 seconds, for whatever is asked.
const ENTRY = `<entry>
    <id>http://arxiv.org/abs/2612.00386v1</id>
    <title>Dependency-Aware Task Decomposition and
  Parallel Multi-LLM Execution &amp; more</title>
    <updated>2026-11-30T21:20:20Z</updated>
    <link href="https://arxiv.org/abs/2612.00386v1" rel="alternate" type="text/html"/>
    <link href="https://arxiv.org/pdf/2612.00386v1" rel="related" type="application/pdf" title="pdf"/>
    <summary>Complex LLM tasks are increasingly solved by splitting them into dependent subtasks, yet these subtasks
are usually executed sequentially by a single strong model.</summary>
    <category term="cs.DC" scheme="http://arxiv.org/schemas/atom"/>
    <category term="cs.AI" scheme="http://arxiv.org/schemas/atom"/>
    <published>2026-11-30T21:20:20Z</published>
    <arxiv:comment>6 pages, 3 figures, 4 tables</arxiv:comment>
    <arxiv:primary_category term="cs.DC"/>
    <author>
      <name>Some Body</name>
    </author>
  </entry>`;
const feed = (total, entries) => `<?xml version='1.0' encoding='UTF-8'?>\n<feed xmlns="http://www.w3.org/2005/Atom">\n  <title>arXiv Query</title>\n  <opensearch:totalResults>${total}</opensearch:totalResults>\n  <opensearch:startIndex>0</opensearch:startIndex>\n  ${entries.join('\n  ')}\n</feed>\n`;
// What a search_query asks for. Without parentheses arXiv takes the rest of the line as one: "A ANDNOT B AND C" is
// "A ANDNOT (B AND C)" (asked on 2026-12-28: 55,681 papers up to today, where 12,326 up to 2019 were meant).
const asks = (query) => {
  const t = query.replaceAll('+', ' ').match(/\(|\)|ANDNOT|AND|OR|cat:[\w.*-]+|submittedDate:\[\d+ TO \d+\]/g); let k = 0;
  const term = () => {
    const x = t[k++]; if (x === '(') { const inner = rest(); k++; return inner; }
    if (x.endsWith('.*')) return (p) => p.cats.some((c) => c.startsWith(x.slice(4, -1)));
    if (x.startsWith('cat:')) return (p) => p.cats.includes(x.slice(4));
    const [from, to] = x.match(/\d+/g); return (p) => p.minute >= from && p.minute <= to;
  };
  const rest = () => { const a = term(); const op = t[k]; if (!op || op === ')') return a; k++; const b = rest(); return op === 'OR' ? (p) => a(p) || b(p) : op === 'AND' ? (p) => a(p) && b(p) : (p) => a(p) && !b(p); };
  return rest();
};
const FIRST = [['cs.DC'], ['cs.CR'], ['cs.NI', 'cs.OS', 'cs.PF', 'cs.SE'], ['cs.CL'], ['cs.LG']]; const F = FIRST.flat();
const LATER = [['cs.AI', 'cs.MA', 'cs.GT'], ['cs.AR', 'cs.DB', 'cs.DS', 'cs.PL', 'cs.IT', 'cs.IR'], ['q-fin.TR', 'econ.GN'], ['stat.ML', 'stat.ME', 'stat.AP', 'stat.CO'],
  ['cs.SY', 'cs.RO', 'cs.HC', 'cs.CY', 'cs.SI', 'cs.NE', 'cs.LO', 'cs.CC', 'cs.CE', 'cs.DL', 'cs.ET', 'cs.SD', 'cs.MM', 'cs.GR'], ['cs.CV'], ['eess.IV'], ['math.OC', 'math.PR', 'math.ST', 'math.NA'], ['quant-ph']];
const GROUPS = [...FIRST, ...LATER];
// n papers of two fields each, three a minute, answered newest first: of four three with a pair of the first fields, every one
// among 64 of them, and one with a pair of the later groups, every one among 81.
const arxiv = (n) => {
  const asked = []; const papers = Array.from({ length: n }, (_, k) => {
    const i = n - k; const when = new Date(Date.parse('2026-12-01T00:00:00Z') + i * 20_000).toISOString().replace('.000', '');
    const j = i >> 2; const m = i - j; const late = (g) => LATER[g][j % LATER[g].length];
    return { i, when, minute: when.replace(/\D/g, '').slice(0, 12), cats: i % 4 < 3 ? [F[m % 8], F[(m >> 3) % 8]] : [late(j % 9), late(Math.floor(j / 9) % 9)] };
  });
  const entry = (p) => ENTRY.replaceAll('2612.00386', `2612.${String(p.i).padStart(5, '0')}`).replaceAll('2026-11-30T21:20:20Z', p.when).replace('Complex LLM tasks', `Paper ${p.i}: LLM tasks`).replaceAll('"cs.DC"', `"${p.cats[0]}"`).replace('"cs.AI"', `"${p.cats[1]}"`);
  const get = async (url) => { asked.push(url); const [, query, most] = /search_query=(.*?)&.*max_results=(\d+)/.exec(url); const found = papers.filter(asks(query)); return { status: 200, body: feed(found.length, found.slice(0, Number(most)).map(entry)) }; };
  return { asked, papers, get };
};

test('toPaper: the abstract of a paper, without its authors (2026-12-28)', () => {
  assert.deepEqual(toPaper(ENTRY, 'arxiv.org (cs.DC)'), { id: 'x2612.00386', issue: 261200386, repo: 'arxiv.org (cs.DC)', kind: 'issue', at: '2026-11-30T21:20:20Z', by: 'author', state: 'cs.DC', title: 'Dependency-Aware Task Decomposition and Parallel Multi-LLM Execution & more',
    text: 'Complex LLM tasks are increasingly solved by splitting them into dependent subtasks, yet these subtasks are usually executed sequentially by a single strong model.' });
  assert.equal(toPaper(ENTRY.replace('2612.00386v1</id>', 'cs/0112017v2</id>'), 'x').issue, 112017);
  assert.equal(toPaper(ENTRY.replace(/<summary>[\s\S]*<\/summary>/, '<summary>This paper has been withdrawn.</summary>'), 'x'), null); assert.equal(toPaper('', 'x'), null); assert.equal(toPaper(undefined, 'x'), null);
  const p = workPrompt([toPaper(ENTRY, PAPERS[0].repo)]); assert.match(p, /^You read abstracts of research papers at arxiv\.org \(cs\.DC\)\./); assert.match(p, /### Paper 261200386 \(2026-11-30, cs\.DC\): Dependency-Aware/); assert.match(p, /NOTES on papers 261200386\./); assert.doesNotMatch(p, /Some Body|undefined/);
  // Its title goes with it; the list of titles is for those a later comment names (518,000 papers would make it 70 MB).
  const dir = fresh(); const q = workQueue(dir); q.add([toPaper(ENTRY, PAPERS[0].repo), ...items(1)]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'titles.json'), 'utf8'))), ['100']); assert.match(q.next().prompt, /Dependency-Aware/); fs.rmSync(dir, { recursive: true });
});

test('paperRound: every paper of every field once, newest first (2026-12-28)', async () => {
  const f = arxiv(4000); let state; const got = []; let r; let now = 1e12;
  for (let i = 0; i < 99; i++) { r = await paperRound(state, f.get, { now: () => now }); state = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); now += 600_000; if (!r.items.length) break; }
  assert.equal(r.why, 'everything read, arXiv'); assert.deepEqual([...new Set(got.map((x) => x.repo))], PAPERS.map((x) => x.repo)); assert.equal(new Set(got.map((x) => x.id)).size, got.length, 'none twice');
  for (const [g, { repo }] of PAPERS.entries()) {
    // A paper of two fields stands in the first group only.
    const all = f.papers.filter((p) => GROUPS.findIndex((own) => own.some((c) => p.cats.includes(c))) === g).map((p) => p.i); const one = got.filter((x) => x.repo === repo).map((x) => x.issue - 261200000);
    // A page ends inside a minute: what is left of that minute is passed over, at most two of the three papers in it.
    assert.ok(all.length > 10 && one.length <= all.length && one.length >= all.length - 2 * Math.floor(all.length / 300), `${repo}: ${one.length} of ${all.length}`); assert.deepEqual(one, all.filter((i) => one.includes(i)), repo);
  }
  assert.doesNotMatch(f.asked[0], /submittedDate:/); assert.match(f.asked[1], /search_query=\(cat:cs\.DC\)\+AND\+submittedDate:\[199101010000\+TO\+20261201\d{4}\]&sortBy=submittedDate&sortOrder=descending&max_results=300$/);
  assert.equal(PAPERS[2].query, '((cat:cs.NI+OR+cat:cs.OS+OR+cat:cs.PF+OR+cat:cs.SE)+ANDNOT+(cat:cs.DC+OR+cat:cs.CR))');
  assert.deepEqual([PAPERS[7].repo, PAPERS[7].query.slice(0, 50), PAPERS.at(-1).repo], ['arxiv.org (q-fin)', '((cat:q-fin.*+OR+cat:econ.*)+ANDNOT+(cat:cs.DC+OR+', 'arxiv.org (quant-ph)']);
  const many = arxiv(20_000); let st; let pages = 0; for (; pages < 99; pages++) { const x = await paperRound(st, many.get, { now: () => 5 }); st = x.state; if (!x.items.length) { assert.match(x.why, /hourly limit of 40 pages, arXiv/); break; } } assert.equal(pages, PAPER_POLICY.hourlyLimit);
});

const HOUR = 3_600_001;
test('arxivGet: a busy arXiv is asked three times half a minute apart, a plain no once (2026-12-28)', async (t) => {
  const { setTimeout: later } = globalThis; t.after(() => { globalThis.setTimeout = later; }); let pauses = []; globalThis.setTimeout = (f, ms, ...a) => { pauses.push(ms); return later(f, 0, ...a); };
  const url = 'https://export.arxiv.org/api/query?search_query=x'; const away = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT' } }); };
  const ask = async (...says) => { pauses = []; let n = 0; const get = arxivGet(async (u) => { assert.equal(u, url); const s = says[n++]; return s ? { status: s, text: async () => `page ${n}` } : away(); }); const r = await get(url).catch((err) => err.cause.code); return [n, r, pauses]; };
  assert.deepEqual(await ask(429, null, 200), [3, { status: 200, body: 'page 3' }, [3500, 30_000, 3500, 30_000, 3500]]); assert.deepEqual(await ask(200), [1, { status: 200, body: 'page 1' }, [3500]]);
  assert.deepEqual((await ask(429, 503, 429)).slice(0, 2), [3, { status: 429, body: 'page 3' }]); assert.deepEqual((await ask(503, 429, null)).slice(0, 2), [3, 'ETIMEDOUT']);
  for (const no of [400, 403, 404]) assert.deepEqual((await ask(no)).slice(0, 2), [1, { status: no, body: 'page 1' }]);
  // The others are asked once: their allowances are small.
  let n = 0; assert.equal((await stackGet(async () => { n++; return { status: 503, text: async () => '{}' }; })('https://api.stackexchange.com/2.3/questions')).status, 503); assert.equal(n, 1);
});

test('paperRound: an answer that cannot be right is not the end and gives nothing twice (2026-12-28)', async () => {
  const f = arxiv(6000); const DC = PAPERS[0].repo; const first = await paperRound({}, f.get, { now: () => 5 }); const place = (r) => JSON.parse(JSON.stringify(r.state.places[DC])); assert.equal(first.items.length, 300); assert.ok(place(first).left > 600);
  const second = await paperRound(first.state, f.get, { now: () => 6 }); const newest = await f.get(f.asked[0]); const { body } = await f.get(f.asked[1]); const entries = body.split('<entry>').slice(1).map((e) => `<entry>${e.split('</entry>')[0]}</entry>`);
  for (const [name, odd, few] of [['named, not given', feed(700, [])], ['the newest again', newest.body], ['an error page', '<html>busy</html>'], ['no text', null], ['nothing left', feed(0, []), 1], ['far fewer left', feed(310, entries), 1], ['the oldest first', feed(place(first).left, entries.toReversed())]]) {
    const r = await paperRound(first.state, async () => ({ status: 200, body: odd }), { now: () => 6 }); assert.equal(r.items.length, 0, name); assert.deepEqual(place(r), { ...place(first), failed: 1, ...(few ? { few } : {}) }, name); assert.equal(r.why, `arXiv gave no page of ${DC}`, name);
    assert.match((await paperRound(r.state, null, { now: () => 7 })).why, /arXiv rests/, name); const later = await paperRound(r.state, f.get, { now: () => HOUR + 6 }); assert.deepEqual([later.items.length, place(later)], [300, place(second)], name);
  }
  // Too busy for a moment (429, 503, no answer) it is asked again after eight minutes, a plain no rests an hour. Refusals say nothing of the number of papers.
  const said = (status) => async () => { if (typeof status === 'string') throw Object.assign(new TypeError('fetch failed'), { cause: { code: status } }); return { status, body: 'Rate exceeded.' }; };
  for (const [status, minutes] of [[429, 8], [503, 8], ['ETIMEDOUT', 8], [403, 60], [400, 60]]) {
    const no = await paperRound(first.state, said(status), { now: () => 6 }); assert.equal(no.why, `arXiv answered ${status}`); assert.equal(no.state.quietUntil, 6 + minutes * 60_000, status);
    assert.equal((await paperRound(no.state, f.get, { now: () => 7 + minutes * 60_000 })).items.length, 300, status);
  }
  for (const answer of [said(429), async () => ({ status: 200, body: '<html>busy</html>' })]) {
    let shut = first; for (let i = 1; i <= 3; i++) shut = await paperRound(shut.state, answer, { now: () => i * HOUR }); shut.state.places = { [DC]: shut.state.places[DC], ...Object.fromEntries(PAPERS.slice(1).map((p) => [p.repo, { done: true }])) };
    shut = await paperRound(shut.state, async () => ({ status: 200, body: feed(0, []) }), { now: () => 4 * HOUR }); assert.equal(shut.why, `arXiv gave no page of ${DC}`); assert.deepEqual(place(shut), { ...place(first), failed: 4, few: 1 });
  }
  // One of the last few fell to the minute that is passed over: that is the end, not an odd answer.
  const last = await paperRound({ places: { [DC]: { ...place(first), left: 6 } } }, async () => ({ status: 200, body: feed(4, entries.slice(0, 4)) }), { now: () => 6 }); assert.deepEqual([last.items.length, place(last).done], [4, true]);
  // Said three times, an hour between, it is true: the others go first, then this one is over.
  let r = first; for (let i = 1; i <= 3; i++) r = await paperRound(r.state, async () => ({ status: 200, body: feed(0, []) }), { now: () => i * HOUR });
  assert.equal(place(r).failed, 3); r = await paperRound(r.state, f.get, { now: () => 4 * HOUR }); assert.equal(r.items[0].repo, PAPERS[1].repo);
  r.state.places = Object.fromEntries(PAPERS.map((p, i) => [p.repo, i ? { done: true } : r.state.places[p.repo]])); r = await paperRound(r.state, async () => ({ status: 200, body: feed(0, []) }), { now: () => 5 * HOUR }); assert.equal(r.why, 'everything read, arXiv');
  // At first contact an empty answer closes no field (two bad minutes at arXiv would have closed them all, for good), and a first page that knows of no more than it holds is not the last.
  let none; for (let i = 0; i < 9; i++) { r = await paperRound(none, async () => ({ status: 200, body: feed(0, []) }), { now: () => i * HOUR }); assert.match(r.why, /^arXiv gave no page of /); none = JSON.parse(JSON.stringify(r.state)); }
  const got = []; for (let i = 0; i < 99; i++) { r = await paperRound(none, f.get, { now: () => (10 + i) * HOUR }); none = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); if (!r.items.length) break; }
  assert.equal(r.why, 'everything read, arXiv'); assert.deepEqual(new Set(got.map((x) => x.repo)), new Set(PAPERS.map((p) => p.repo)));
  for (const n of [40, 300]) {
    const low = await paperRound({}, async () => ({ status: 200, body: feed(n, newest.body.split('<entry>').slice(1, n + 1).map((e) => `<entry>${e.split('</entry>')[0]}</entry>`)) }), { now: () => 5 });
    assert.equal(low.items.length, n); const on = await paperRound(low.state, f.get, { now: () => 6 }); assert.equal(on.items[0].repo, DC); assert.ok(on.items.length === 300 && on.items[0].issue < low.items.at(-1).issue);
  }
  // A clock that ran a day ahead for a while leaves no rest of a day.
  const ahead = 24 * HOUR; assert.equal((await paperRound({ asked: Array(PAPER_POLICY.hourlyLimit).fill(ahead), quietUntil: ahead + HOUR }, f.get, { now: () => 5 })).items.length, 300);
  // Broken off in the middle of a page: no answer, not an odd one.
  const cut = stackGet(async () => ({ status: 200, text: async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); } }));
  const half = await paperRound(first.state, () => cut('https://api.stackexchange.com/2.3/x'), { now: () => 6 }); assert.match(half.why, /^arXiv answered The operation was aborted/); assert.deepEqual([place(half), half.state.quietUntil], [{ ...place(first), failed: 1 }, 6 + 8 * 60_000]);
  const get = arxivGet(async () => { throw new Error('asked'); });
  for (const bad of ['https://arxiv.org/pdf/2612.00386', 'https://evil.example/api/query?search_query=x', 'https://export.arxiv.org.evil.example/api/query?search_query=x', 'http://export.arxiv.org/api/query?search_query=x']) await assert.rejects(get(bad), /not arXiv's interface for programs/, bad);
});

test('paperRound: a field that always fails keeps no other one from being read (2026-12-28)', async () => {
  const f = arxiv(4000); const bad = PAPERS[1].repo; const get = (url) => (url.includes('search_query=((cat:cs.CR)') ? { status: 500, body: '' } : f.get(url)); const got = new Set(); let state; let failed = 0; let now = 1e12;
  for (let i = 0; i < 90; i++) { const r = await paperRound(state, async (u) => get(u), { now: () => now }); state = JSON.parse(JSON.stringify(r.state)); if (/500/.test(r.why)) failed++; for (const x of r.items) got.add(x.repo); now += r.items.length ? 60_000 : HOUR; }
  assert.deepEqual([...got], PAPERS.map((p) => p.repo).filter((x) => x !== bad)); assert.ok(PAPERS.every((p) => state.places[p.repo].done === (p.repo !== bad || undefined)), JSON.stringify(state.places)); assert.ok(failed > 40, 'asked for again, once an hour');
  // Once it answers it is read as well.
  const r = await paperRound(state, f.get, { now: () => now }); assert.equal(r.items.length, 300); assert.equal(r.items[0].repo, bad);
});

/** A row of the open collection, as its interface gave them on 2026-12-29. */
const THREAD = (id, answers = 2) => ({
  Id: id, AnswerCount: answers, CreationDate: '2019-09-21T18:48:39.780Z', Title: `Gas cost of hash ${id}`,
  ThreadText: [`# Gas cost of hash ${id}\n\n(Asked by: username_0 on 2019-09-21)\n\nMy experiment costs ${id} gas and the paper says 72. Where does the rest go?\n\n---\nA rule of the asker's.\n\n**Tags:** gas, hash\n\n> **Comments:**\n> **username_1**: Answered elsewhere, I believe.  \n\n---\n\n## ${answers} answer${answers === 1 ? '' : 's'}\n\n`,
    ...Array.from({ length: answers }, (_, i) => `### Answer by username_${i + 2} on 2019-09-2${i + 2}. Score: ${3 - 4 * i}${i ? '' : ' | Accepted answer'}\n\nA contract call is ${700 + i} gas; the compiler adds its own.\n\n---\n\n`)].join('')
});
/** The collection with n rows a site; every seventh question has no answer. */
const collection = (n) => {
  const asked = [];
  return { asked, get: async (url) => {
    const u = new URL(url); assert.equal(u.origin + u.pathname, 'https://datasets-server.huggingface.co/rows'); assert.equal(u.searchParams.get('dataset'), 'HuggingFaceTB/stackexchange_2025_md'); assert.equal(u.searchParams.get('split'), 'train');
    const repo = u.searchParams.get('config'); const from = Number(u.searchParams.get('offset')); const length = Number(u.searchParams.get('length')); assert.ok(THREADS.some((x) => x.repo === repo)); assert.ok(length <= 100 && from < n, url); asked.push([repo, from]);
    return { status: 200, body: { rows: Array.from({ length: Math.min(length, n - from) }, (_, i) => ({ row_idx: from + i, row: THREAD(7000 + from + i, (from + i) % 7 ? 2 : 0), truncated_cells: [] })), num_rows_total: n } };
  } };
};

test('toThread: a question with its answers in one text, nobody named, none without an answer (2026-12-29)', () => {
  const repo = THREADS[0].repo; const x = toThread(THREAD(76110), repo);
  assert.deepEqual({ ...x, text: '' }, { id: 't76110', issue: 76110, repo: 'ethereum.stackexchange.com', kind: 'issue', at: '2019-09-21T18:48:39.780Z', by: 'user', state: 'answered', title: 'Gas cost of hash 76110', text: '' });
  assert.equal(x.text, "My experiment costs 76110 gas and the paper says 72. Where does the rest go?\n\n---\nA rule of the asker's.\n\n**Tags:** gas, hash\n\n> **Comments:**\n> **username_1**: Answered elsewhere, I believe.\n\n#### Answer (2019-09-22, score 3, accepted)\n\nA contract call is 700 gas; the compiler adds its own.\n\n#### Answer (2019-09-23, score -1)\n\nA contract call is 701 gas; the compiler adds its own.");
  assert.equal(toThread(THREAD(5, 1), repo).text.match(/#### Answer/g).length, 1);
  for (const row of [THREAD(5, 0), { ...THREAD(5), Id: undefined }, { ...THREAD(5), Id: null }, { ...THREAD(5), ThreadText: 'short' }, { ...THREAD(5), ThreadText: undefined }, {}, null]) assert.equal(toThread(row, repo), null, JSON.stringify(row)?.slice(0, 60));
  assert.ok(toThread({ ...THREAD(5), ThreadText: 'The node answered nothing at all today. '.repeat(900) }, repo).text.length < FEED_POLICY.maxChars + 10);
  // Read as questions and answers, each of our sites; its own title stands in it, so none is kept for later turns.
  for (const at of THREADS) { const p = workPrompt([toThread(THREAD(76110), at.repo)]); assert.ok(p.startsWith(`You read public questions and answers of ${at.repo}. `), at.repo); assert.match(p, /### Question 76110 \(2019-09-21, answered\): Gas cost of hash 76110\nMy experiment/); assert.match(p, /NOTES on questions 76110\./); }
  const dir = fresh(); const q = workQueue(dir); q.add([x, toPaper(ENTRY, PAPERS[0].repo), ...items(1), { id: 'q5', issue: 5, repo: QUESTIONS[0].repo, kind: 'issue', title: 'A block', text: x.text }]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'titles.json'), 'utf8'))), ['100', `${QUESTIONS[0].repo}#5`]); fs.rmSync(dir, { recursive: true });
  // Stack Exchange's own interface reads two sites: they are not read a second time here.
  assert.ok(THREADS.every(({ repo: r }) => !QUESTIONS.some((s) => s.repo.startsWith(r)))); assert.equal(new Set(THREADS.map((s) => s.repo)).size, THREADS.length);
});

test('threadRound: every discussion of every site once, to the end (2026-12-29)', async () => {
  const c = collection(250); let state; let now = 1e12; const got = []; let r;
  for (let i = 0; i < 999; i++) { r = await threadRound(state, c.get, { now: () => now }); state = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); now += 90_000; if (!r.items.length) break; }
  assert.equal(r.why, 'everything read, Hugging Face'); assert.equal(new Set(got.map((x) => `${x.repo} ${x.id}`)).size, got.length, 'none twice');
  assert.deepEqual(c.asked, THREADS.flatMap(({ repo }) => [[repo, 0], [repo, 100], [repo, 200]])); const answered = Array.from({ length: 250 }, (_, i) => i).filter((i) => i % 7).length;
  for (const { repo } of THREADS) { assert.equal(got.filter((x) => x.repo === repo).length, answered, repo); assert.deepEqual(state.places[repo], { before: 250, done: true, left: 0 }); }
  const asked = c.asked.length; await threadRound(state, c.get, { now: () => now + 9e9 }); assert.equal(c.asked.length, asked, 'nothing is asked of a site that was read');
  // 60 pages an hour, counted over any hour.
  const many = collection(100_000); let s; let pages = 0; for (; pages < 99; pages++) { const x = await threadRound(s, many.get, { now: () => 5 }); s = x.state; if (!x.items.length) { assert.equal(x.why, 'hourly limit of 60 pages, Hugging Face'); break; } }
  assert.equal(pages, THREAD_POLICY.hourlyLimit); assert.equal((await threadRound(s, many.get, { now: () => HOUR + 5 })).items[0].issue, 7000 + 6000);
});

test('threadRound: an answer that cannot be right moves nothing (2026-12-29)', async () => {
  const c = collection(500); const repo = THREADS[0].repo; const first = await threadRound({}, c.get, { now: () => 5 }); const place = (r) => JSON.parse(JSON.stringify(r.state.places[repo])); assert.deepEqual(place(first), { before: 100, done: false, left: 400 });
  const rows = (from, n) => Array.from({ length: n }, (_, i) => ({ row_idx: from + i, row: THREAD(7000 + from + i) }));
  for (const [name, body] of Object.entries({ nothing: null, 'no rows': { num_rows_total: 500 }, 'none of them': { rows: [], num_rows_total: 500 }, 'an emptied set': { rows: [], num_rows_total: 0 }, 'the page before': { rows: rows(0, 100), num_rows_total: 500 }, 'no total': { rows: rows(100, 100) }, 'fewer than there are': { rows: rows(100, 100), num_rows_total: 150 },
    'rows that are no list': { rows: { 0: rows(100, 1)[0] }, num_rows_total: 500 }, 'rows as text': { rows: 'none', num_rows_total: 500 }, 'an empty row among them': { rows: rows(100, 100).with(7, null), num_rows_total: 500 }, 'rows from further on': { rows: rows(300, 100), num_rows_total: 500 },
    'a stray one': { rows: [...rows(100, 50), ...rows(480, 1)], num_rows_total: 500 }, 'the last three of them': { rows: rows(197, 3), num_rows_total: 500 }, 'a gap': { rows: rows(100, 100).toSpliced(40, 5), num_rows_total: 500 },
    'texts under another name': { rows: rows(100, 100).map((x) => ({ ...x, row: { ...x.row, ThreadText: undefined, Text: x.row.ThreadText } })), num_rows_total: 500 }, 'nobody answered': { rows: rows(100, 100).map((x) => ({ ...x, row: { ...x.row, AnswerCount: null } })), num_rows_total: 500 }
  })) {
    const r = await threadRound(first.state, async () => ({ status: 200, body }), { now: () => 6 }); assert.deepEqual([r.items.length, place(r), r.why], [0, { ...place(first), failed: 1 }, `Hugging Face gave no page of ${repo}`], name);
    assert.equal((await threadRound(r.state, null, { now: () => 7 })).why, 'Hugging Face rests', name); const later = await threadRound(r.state, c.get, { now: () => HOUR + 6 }); assert.deepEqual([later.items[0].issue, place(later)], [7100, { before: 200, done: false, left: 300 }], name);
  }
  // Rows of the page before it are not read again.
  const shifted = await threadRound(first.state, async () => ({ status: 200, body: { rows: rows(90, 100), num_rows_total: 500 } }), { now: () => 6 }); assert.deepEqual([shifted.items[0].issue, shifted.items.length, place(shifted).before], [7100, 90, 190]);
  // In any order; and few rows of which none can be read are passed by.
  const turned = await threadRound(first.state, async () => ({ status: 200, body: { rows: rows(100, 100).reverse(), num_rows_total: 500 } }), { now: () => 6 }); assert.deepEqual([turned.items.length, place(turned)], [100, { before: 200, done: false, left: 300 }]);
  const end = { rows: rows(100, 12).map((x) => ({ ...x, row: THREAD(x.row.Id, 0) })), num_rows_total: 112 }; const past = await threadRound(first.state, async (url) => (url.includes(`config=${repo}&`) ? { status: 200, body: end } : c.get(url)), { now: () => 6 }); assert.deepEqual([place(past), past.items[0].repo], [{ before: 112, done: true, left: 0 }, THREADS[1].repo]);
  assert.ok(THREAD_POLICY.waitMs >= 30_000 && THREAD_POLICY.pauseMs >= 2_000);
  // Asked too often, or out of reach: again after ten minutes. A plain no: after an hour.
  for (const [status, minutes] of [[429, 10], [503, 10], ['ECONNRESET', 10], [404, 60], [401, 60]]) {
    const no = await threadRound(first.state, async () => { if (typeof status === 'string') throw Object.assign(new TypeError('fetch failed'), { cause: { code: status } }); return { status, body: null }; }, { now: () => 6 });
    assert.deepEqual([no.why, no.state.quietUntil, place(no)], [`Hugging Face answered ${status}`, 6 + minutes * 60_000, { ...place(first), failed: 1 }]); assert.equal((await threadRound(no.state, c.get, { now: () => 7 + minutes * 60_000 })).items[0].issue, 7100, status);
  }
  // A site that always fails keeps no other one from being read.
  const some = collection(100); const get = async (url) => (url.includes(`config=${repo}&`) ? { status: 500, body: null } : some.get(url)); let state; const got = new Set(); let now = 1e12;
  for (let i = 0; i < 40; i++) { const r = await threadRound(state, get, { now: () => now }); state = r.state; for (const x of r.items) got.add(x.repo); now += r.items.length ? 60_000 : HOUR; }
  assert.deepEqual([...got], THREADS.map((x) => x.repo).slice(1));
  await assert.rejects(threadGet(async () => { throw new Error('asked'); })('https://datasets-server.huggingface.co/rows?dataset=somebody%2Felse&split=train&config=x&offset=0&length=100'), /not the open collection/);
});

test('feedMore: GitHub first, questions when its hour is used up, both places kept (2026-12-24)', async () => {
  const t = tracker(); const s = site(150); const f = arxiv(500); const c = collection(40); const now = Date.parse(at(300)); const why = []; let state; const got = [];
  for (let i = 0; i < 90; i++) { const r = await feedMore(state, t.get, { now: () => now, getQuestions: s.get, getPapers: f.get, getThreads: c.get }); if (!r.items.length) { why.push(r.why); break; } state = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); why.push(r.why); }
  assert.equal(t.asked.length, FEED_POLICY.hourlyLimit); assert.ok(why.slice(0, -1).every((w) => w.startsWith('round done')), why.join(' | '));
  // Then the papers, each field to its end (its first page and a look for older ones), last the discussions; then the reasons of all of them.
  assert.equal(f.asked.length, 2 * PAPERS.length); assert.equal(c.asked.length, THREADS.length); assert.deepEqual([...new Set(got.map((x) => x.repo))].slice(-PAPERS.length - THREADS.length), [...PAPERS, ...THREADS].map((x) => x.repo)); assert.match(why.at(-1), /hourly limit.*everything read, Stack Exchange; everything read, arXiv; everything read, Hugging Face$/); assert.ok(s.asked.length > 3, `${why.join(' | ')}`);
  assert.equal(new Set(got.map((x) => `${x.repo} ${x.id}`)).size, got.length); assert.ok(state.trackers && state.questions.places[QUESTIONS[0].repo].done);
  // Two sources out of reach: the third is read all the same, and the places of the others stay.
  const gone = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); }; const g = arxiv(60);
  const r = await feedMore({ trackers: { a: 1 }, forums: { y: 2 } }, gone, { now: () => now, getQuestions: gone, getPapers: g.get }); assert.equal(r.items.length, g.papers.filter((p) => p.cats.includes('cs.DC')).length); assert.equal(r.why, `round done, ${PAPERS[0].repo}`); assert.deepEqual(r.state.trackers, { a: 1 }); assert.ok(r.state.questions.quietUntil > now);
  const last = await feedMore({ papers: r.state.papers }, gone, { now: () => now, getQuestions: gone, getPapers: gone, getThreads: c.get }); assert.deepEqual([last.items[0].repo, last.why, last.state.papers.places[PAPERS[0].repo].failed], [THREADS[0].repo, `round done, ${THREADS[0].repo}`, 1]);
  assert.equal((await feedMore({}, gone, { now: () => now, getQuestions: gone, getPapers: gone, getThreads: gone })).why, 'GitHub: ECONNRESET; Stack Exchange answered ECONNRESET; arXiv answered ECONNRESET; Hugging Face answered ECONNRESET');
  const kept = await feedMore({ asked: [], trackers: {}, questions: { places: { x: 1 } }, papers: { y: 2 }, threads: { z: 3 } }, t.get, { now: () => now, getQuestions: null }); assert.deepEqual([kept.state.questions, kept.state.papers, kept.state.threads], [{ places: { x: 1 } }, { y: 2 }, { z: 3 }]);
  const paged = await feedMore({ threads: { z: 3 } }, gone, { now: () => now, getQuestions: site(9).get, getPapers: null }); assert.ok(paged.items.length); assert.deepEqual(paged.state.threads, { z: 3 }); const read = await feedMore({ threads: { z: 3 } }, gone, { now: () => now, getQuestions: gone, getPapers: arxiv(60).get }); assert.ok(read.items.length); assert.deepEqual(read.state.threads, { z: 3 });
});

// For three days three forums were read here whose terms let no program do so; robots.txt had not said it. A new site gets
// its line once somebody has read its terms of use: the page that lets programs in.
const TERMS = {
  'api.github.com': 'https://docs.github.com/en/site-policy/github-terms/github-terms-of-service (H. API Terms)',
  'api.stackexchange.com': 'https://stackoverflow.com/legal/api-terms-of-use',
  'datasets-server.huggingface.co': 'https://huggingface.co/terms-of-service, https://huggingface.co/docs/dataset-viewer/rows, https://huggingface.co/docs/hub/rate-limits',
  'export.arxiv.org': 'https://info.arxiv.org/help/api/tou.html'
};
test('the feed asks no site but those whose terms let programs read them (2026-12-28)', async (t) => {
  const { fetch, setTimeout: later } = globalThis; t.after(() => { Object.assign(globalThis, { fetch, setTimeout: later }); });
  const pauses = []; globalThis.setTimeout = (f, ms, ...a) => { pauses.push(ms); return later(f, 0, ...a); }; const hosts = new Set(); let pages = 0; let rows = 0;
  // Every site says it has nothing (more), so each of them is asked.
  const empty = { 'api.github.com': '[]', 'api.stackexchange.com': '{"items":[],"has_more":false,"quota_remaining":290}', 'export.arxiv.org': '<opensearch:totalResults>0</opensearch:totalResults>', 'datasets-server.huggingface.co': '{"rows":[],"num_rows_total":0}' };
  globalThis.fetch = async (url) => { const { host } = new URL(url); hosts.add(host); if (host === 'export.arxiv.org') pages++; if (host === 'datasets-server.huggingface.co') rows++; return { status: 200, headers: new Headers({ 'x-ratelimit-remaining': '55' }), text: async () => empty[host] ?? '{}' }; };
  let state; for (let i = 0; i < 12; i++) ({ state } = await feedMore(state, githubGet(), { now: () => Date.parse(at(300)) + i * 7_200_000 }));
  assert.deepEqual([...hosts].sort(), Object.keys(TERMS), 'read the terms of use of a new site first, then name the page here');
  assert.ok(pages > 9); assert.equal(pauses.filter((ms) => ms > 3_000).length, pages, 'arXiv\'s terms: no more than one request every three seconds');
  assert.ok(rows > 9); assert.equal(pauses.filter((ms) => ms > 2_000 && ms < 3_000).length, rows, 'Hugging Face refuses an address that asks too fast');
});

test('questions are read as questions (2026-12-24)', () => {
  const text = 'The task never starts after a reboot unless the user logs on. '.repeat(3); const repo = 'stackoverflow.com (windows-task-scheduler)';
  const p = workPrompt([{ id: 'q5', issue: 5, repo, kind: 'issue', at: at(1), by: 'user', state: 'answered', title: 'Task never starts', text }, { id: 'a6', issue: 5, repo, kind: 'comment', at: at(2), by: 'accepted', text }], { [`${repo}#5`]: 'Task never starts' });
  assert.match(p, /^You read public questions and answers of stackoverflow\.com \(windows-task-scheduler\)\./); assert.match(p, /### Question 5 \(2026-12-22, answered\): Task never starts/);
  assert.match(p, /### Answer to question 5 "Task never starts" \(2026-12-22, accepted\)/); assert.match(p, /NOTES on questions 5\./); assert.ok(p.endsWith(`\n${ANSWER_START}`));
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
