import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trimText, toItem, nextLink, feedRound, feedAll, feedMore, questionRound, forumRound, toQuestion, toPost, stackGet, forumGet, githubGet, FEED_POLICY, QUESTION_POLICY, FORUM_POLICY, QUESTIONS, FORUMS, TRACKERS } from '../chain/issue-feed.mjs';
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

// A forum: n posts in topics of ten, numbered with gaps; from the newest on, 50 a page.
const forum = (n) => { const asked = []; const p = (i) => ({ id: 3 * i, topic_id: 100 + Math.floor(i / 10), post_number: 1 + (i % 10), topic_title: `Topic ${Math.floor(i / 10)}`, raw: `[quote="somebody, post:3, topic:7"]\nas said\n[/quote]\nPost ${i}: the stream stops after sixty seconds. `.repeat(2), created_at: at(i), username: i % 25 === 24 ? 'RunLLM' : 'somebody', accepted_answer: i % 10 === 3, topic_accepted_answer: true });
  return { asked, get: async (url) => { asked.push(url); const before = Number(/before=(\d+)/.exec(url)?.[1] ?? Infinity); return { status: 200, body: { latest_posts: Array.from({ length: n }, (_, i) => p(n - i)).filter((x) => x.id <= before).slice(0, 50) } }; } }; };

test('forumRound: every post of a forum once, newest first, without names and bots (2026-12-24)', async () => {
  const f = forum(230); let state; const got = []; let r; let now = 1e12;
  for (let i = 0; i < 20; i++) { r = await forumRound('discuss.vllm.ai', state, f.get, { now: () => now }); state = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); now += 60_000; if (!r.items.length) break; }
  assert.equal(r.why, 'everything read, discuss.vllm.ai'); assert.equal(got.length, 230 - 9); assert.equal(new Set(got.map((x) => x.id)).size, got.length); assert.equal(f.asked.length, 6, 'the last page is empty');
  assert.deepEqual([got[0].id, got[0].issue, got[0].repo, got[0].title], ['p690', 123, 'discuss.vllm.ai', 'Topic 23']); assert.equal(JSON.stringify(got).includes('somebody'), false);
  const first = got.find((x) => x.kind === 'issue'); assert.equal(first.state, 'answered'); assert.equal(got.find((x) => x.id === 'p669').by, 'accepted');
  assert.equal(toPost({ id: 1, topic_id: 2, raw: 'Thanks!' }, 'x'), null); assert.equal(toPost({ id: 1, raw: body(1) }, 'x'), null); assert.equal(toPost(null, 'x'), null);
  assert.match((await forumRound('discuss.vllm.ai', { asked: Array(FORUM_POLICY.hourlyLimit).fill(5) }, f.get, { now: () => 6 })).why, /hourly limit of 60 pages, discuss.vllm.ai/);
  const busy = await forumRound('discuss.vllm.ai', {}, async () => ({ status: 429, body: null }), { now: () => 5 }); assert.match(busy.why, /answered 429/); assert.match((await forumRound('discuss.vllm.ai', busy.state, null, { now: () => 6 })).why, /rests/);
  const get = forumGet(async () => { throw new Error('asked'); });
  for (const bad of ['https://discuss.vllm.ai/session/x', 'https://evil.example/posts.json', 'https://discuss.vllm.ai.evil.example/posts.json', 'https://discussXvllm.ai/posts.json', 'https://discuss.vllm.ai/posts.json?before=1&api_key=2']) await assert.rejects(get(bad), /not a page of a forum we read/, bad);
  const p = workPrompt(got.slice(0, 4), { 'discuss.vllm.ai#122': 'Topic 22' }); assert.match(p, /^You read the public forum discuss\.vllm\.ai\./); assert.match(p, /### Post in topic 122 "Topic 22" \(/); assert.match(p, /NOTES on topics 123, 122\./);
  assert.match(workPrompt([first]), /### Topic \d+ \(\d{4}-\d\d-\d\d, answered\): Topic \d+/);
});

test('feedMore: GitHub first, questions when its hour is used up, both places kept (2026-12-24)', async () => {
  const t = tracker(); const s = site(150); const f = forum(120); const now = Date.parse(at(300)); const why = []; let state; const got = [];
  for (let i = 0; i < 40; i++) { const r = await feedMore(state, t.get, { now: () => now, getQuestions: s.get, getPosts: f.get }); if (!r.items.length) { why.push(r.why); break; } state = JSON.parse(JSON.stringify(r.state)); got.push(...r.items); why.push(r.why); }
  assert.equal(t.asked.length, FEED_POLICY.hourlyLimit); assert.ok(why.slice(0, -1).every((w) => w.startsWith('round done')), why.join(' | '));
  // Last the forums, each to its end; then the reasons of all of them.
  assert.equal(f.asked.length, 4 * FORUMS.length); assert.deepEqual([...new Set(got.map((x) => x.repo))].slice(-3), [...FORUMS]); assert.match(why.at(-1), /hourly limit.*everything read, Stack Exchange; everything read, discuss\.vllm\.ai; .*huggingface\.co$/); assert.ok(s.asked.length > 3, `${why.join(' | ')}`);
  assert.equal(new Set(got.map((x) => `${x.repo} ${x.id}`)).size, got.length); assert.ok(state.trackers && state.questions.places[QUESTIONS[0].repo].done);
  // Two sources out of reach: the third is read all the same, and the places of the others stay.
  const gone = async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); }; const g = forum(60);
  const r = await feedMore({ trackers: { a: 1 } }, gone, { now: () => now, getQuestions: gone, getPosts: g.get }); assert.equal(r.items.length, 48); assert.equal(r.why, `round done, ${FORUMS[0]}`); assert.deepEqual(r.state.trackers, { a: 1 }); assert.ok(r.state.questions.quietUntil > now);
  assert.match((await feedMore({}, gone, { now: () => now, getQuestions: gone, getPosts: gone })).why, /^GitHub: ECONNRESET; Stack Exchange answered ECONNRESET; discuss\.vllm\.ai answered ECONNRESET; /);
  const kept = await feedMore({ asked: [], trackers: {}, questions: { places: { x: 1 } }, forums: { y: 2 } }, t.get, { now: () => now, getQuestions: null }); assert.deepEqual([kept.state.questions, kept.state.forums], [{ places: { x: 1 } }, { y: 2 }]);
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
