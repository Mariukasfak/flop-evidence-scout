// The spend run itself (chain/auto-spend.mjs), whole, against a made-up chain, miner list and session program: no keys,
// nothing leaves this computer, and the clock of every process runs up to 600 times faster. The tests of spend-lib.mjs cannot
// see the loop around it: which agent opens when, what each session reads, when the run ends.
import { describe, test as once } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CHAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'chain');
// Starting a program must stay a matter of a minute on that clock, also on a computer that is busy with other tests.
const starts = Math.max(...[1, 2, 3].map(() => { const t = Date.now(); spawnSync(process.execPath, ['-e', '0']); return Date.now() - t; }));
const SPEED = Math.min(process.env.CI ? 400 : 600, Math.round(60_000 / starts)); const SLOW = Math.min(SPEED, 250); // for the short runs
// That clock runs on while a busy computer still starts a program or writes a file: what fails is run again three times slower, and that run counts.
const test = (name, body) => once(name, async (t) => { try { await body(t); } catch (err) { t.diagnostic(`run again, slower: ${String(err?.message).slice(0, 160)}`); await body({ after: (f) => t.after(f), slower: 3 }); } });
const START = Date.parse('2026-12-28T00:00:00Z');
const BEST = '5DAG35W6WybCbQDUrjTdkPR8KAJBacWQm2ywkWqXfcZMtEdk';
const POOR = '5FCwis1yFDHgxMAzRZaNxjJVCfV8wDFzwJ4oLrGSzoZWUuD9'; const NEXT = '5GsnKHvLBJsWSyCGQFe8YzFwqTHqGJyqNkW1fd9i6eYJ6fUx';
// As the operator's list showed edge-58 on 2026-12-27 21:57 UTC, at a twentieth of its speed: a session then reads
// 60 texts and not a thousand. It sells 60 answers, so a visit gets one place at any time (spend-lib.mjs plainTerms) and nobody waits for more.
const row = (miner, name, more = {}) => ({ miner, endpoint: `https://${name}.f.tensornet.app`, model: 'qwen/qwen3-14b', ready: true, minEscrowFlop: '19', maxTurns: 20, maxDurationSeconds: 7152, name, operator: 'TensorNet', acceptingNow: true, maxDurationBlocks: 3600,
  cap_gflops: 2028936, session_gflops: 1585, places: 14, in_progress: 11, capacity_free_slots: 3, capacity_fits: true, withoutSignedOffer: { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 60, maxDurationBlocks: 3600 } }, ...more });

const CLOCK = `import os from 'node:os'; os.uptime = () => Number(process.env.T_UP); const Real = Date; const later = globalThis.setTimeout; const K = Number(process.env.T_SPEED); const [r0, v0] = [Number(process.env.T_REAL), Number(process.env.T_FROM)];
const now = () => v0 + (Real.now() - r0) * K; import fs from 'node:fs'; const { rmSync, readFileSync } = fs; let busy = process.env.T_BUSY && process.argv[1].includes('auto-spend');
fs.readFileSync = (f, ...a) => { if (busy && String(f).endsWith('flop-direct-sessions.jsonl')) { busy = false; throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); } return readFileSync(f, ...a); };
fs.rmSync = (f, o) => { if (process.env.T_HELD && f.endsWith('auto-spend.lock')) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); return rmSync(f, o); };
globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(now()); } static now() { return now(); } };
globalThis.setTimeout = (f, ms = 0, ...a) => later(f, ms / K, ...a);
// Nobody outside is asked: a real answer's seconds would count as minutes here.
globalThis.fetch = async () => { throw new Error('no network in this test'); };\n`;
const WORLD = `import fs from 'node:fs'; import path from 'node:path';
export const DIR = process.env.T_DIR; export const world = JSON.parse(fs.readFileSync(path.join(DIR, 'world.json'), 'utf8'));
export const minute = () => (Date.now() - ${START}) / 60_000;
const file = path.join(DIR, 'events.jsonl');
export const event = (e) => fs.appendFileSync(file, JSON.stringify({ t: Number(minute().toFixed(2)), ...e }) + '\\n');
export const events = () => { try { return fs.readFileSync(file, 'utf8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
/** What an agent has free now: its grants so far, less what its sessions took. */
export const free = (a) => BigInt((world.grants[a] ?? []).filter(([t]) => t <= minute()).reduce((n, [, m]) => n + m, 0) - events().filter((e) => e.agent === a).reduce((n, e) => n + (e.cost ?? 0), 0)) * 10n ** 15n;
/** The value that holds at this minute of [[from, value], ...]. */
export const at = (steps) => steps.filter(([t]) => t <= minute()).at(-1)?.[1];\n`;
const NET = `import { DIR, world, at, free, event, events, minute } from './world.mjs';
const full = { acceptingNow: false, capacity_free_slots: 0, capacity_fits: false, in_progress: 14 };
// world.lastUntil: the first of our sessions took the last place of the first miner; there is room again at that minute.
const list = () => at(world.list).map((m, i) => (i === 0 && world.lastUntil > minute() && events().some((e) => e.what === 'begin') ? { ...m, ...full } : m));
export const DATA = DIR; export const networkConfig = () => ({ network: 'testnet', genesis: '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800' });
export const opt = (a, n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; }; export const flop = (p) => (Number(BigInt(p) / 10n ** 12n) / 1e6).toFixed(6);
export const agentSigner = async (a) => ({ address: a });
const head = { number: { toNumber: () => 5000 }, hash: 'now' }; let last = null;
if (world.stray && process.argv[1].includes('auto-spend')) { setTimeout(() => { Promise.reject(new Error('a connection nobody waits for')); }, world.stray * 60_000); setTimeout(() => { throw new Error('a socket that broke'); }, (world.stray + 1) * 60_000); }
export const fees = () => at(world.fees ?? [[0, 100]]); const during = (spans) => (spans ?? []).some(([from, to]) => minute() >= from && minute() < to);
// world.calmSilent: a connection that asks for nothing but the fees gets no answer then.
export const connect = async () => { let known = false; return { api: { query: {
  system: { account: async (a) => { last = a; known = true; if (during(world.nodeDown?.[a])) { event({ agent: a, what: 'node down' }); throw new Error('rpc: 429 Too many connections'); } if (during(world.nodeSilent?.[a])) { event({ agent: a, what: 'node silent' }); return new Promise(() => {}); } event({ agent: a, what: 'balance' }); return { data: { free: { toBigInt: () => free(a) } } }; } },
  transactionPayment: { nextFeeMultiplier: async () => (!known && during(world.calmSilent) ? new Promise(() => {}) : { toBigInt: () => BigInt(fees()) * 10n ** 18n }) } },
  rpc: { chain: { getHeader: async () => head, getBlockHash: async () => 'then' } }, at: async (h) => ({ query: { timestamp: { now: async () => ({ toNumber: () => (h === 'now' ? 525_000 : 0) }) } } }), disconnect: async () => {} } }; };
// world.badGateway: the list's server answers, but not with a list.
export const getJson = async (url) => { if (url.endsWith('/limits')) return { status: 200, body: world.limits ?? { faucet: { agent: { rolling24HourCapFlop: 10000 } } } }; if (!url.endsWith('/api/miners')) return { status: 404, body: { error: 'not in this test' } }; if (during(world.badGateway)) { event({ what: 'bad gateway' }); return { status: 502, body: { error: 'bad gateway' } }; } return { status: 200, body: { data: list() } }; };\n`;
// world.rooms: [[minute, places free at every miner of the second model]], each at a third of edge-58's speed: a session then reads some 3 million tokens, not ten.
const ROOMS = `import { world, at } from './world.mjs'; export const deepRooms = async (api, miners) => { const n = at(world.rooms ?? [[0, 0]]); return new Map(miners.map((m) => [m.miner, { cap: 640000n, rate: 40000n, places: 16, places_free: n }])); };\n`;
const FEED = `import { world, event, minute } from './world.mjs';
// Each page holds texts nobody gave out before and takes world.page minutes; so many pages an hour. world.slowFrom: from that minute on it takes 20.
export const githubGet = () => null;
export const feedMore = async (state) => {
  await new Promise((ok) => setTimeout(ok, (minute() >= world.slowFrom ? 20 : world.page ?? 0.05) * 60_000)); const s = { page: 0, asked: [], ...state }; s.asked = s.asked.filter((t) => Date.now() - t < 3600_000);
  if (s.asked.length >= (world.pages ?? 40)) return { items: [], state: s, why: 'hourly limit' };
  s.asked.push(Date.now()); s.page++; event({ what: 'page', page: s.page });
  return { state: s, why: 'round done, made up', items: Array.from({ length: 20 }, (_, i) => ({ id: s.page + '-' + i, issue: s.page * 100 + i, kind: 'issue', at: '2026-12-01T00:00:00Z', state: 'open', title: 'T' + i, text: ('text ' + s.page + ' ' + i + ' ').repeat(600) })) };
};\n`;
// What direct-session.mjs does as far as the run can see it: its rows in the journal, its lines, its time, its reading.
const SESSION = `import fs from 'node:fs'; import path from 'node:path'; import { DIR, world, event, events, free } from './world.mjs'; import { fees } from './net.mjs'; import { shelfOf } from './work-queue.mjs';
const args = process.argv.slice(2); const opt = (n) => args[args.indexOf('--' + n) + 1]; const agent = opt('agent'); const limit = Date.now() + Number(opt('time-limit')) * 1000;
const n = events().filter((e) => e.agent === agent && ['begin', 'refused'].includes(e.what)).length; const kind = world.sessions?.[agent]?.[n] ?? 'ok';
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms)); const say = (l) => console.log(new Date().toISOString().slice(11, 19) + ' ' + l);
const escrow = Number(opt('escrow-milli')); const maxFlop = String(BigInt(escrow) * 10n ** 15n); const channelId = '0x' + (agent === 'scout' ? 'a' : 'b').repeat(62) + String(n).padStart(2, '0');
const row = (e) => fs.appendFileSync(path.join(DIR, 'data/local/flop-direct-sessions.jsonl'), JSON.stringify({ at: new Date().toISOString(), agent, miner: opt('miner'), maxFlop, via: opt('via'), endpoint: opt('endpoint'), operator: 'tensormesh', planGn: Number(opt('plan-gn')), planRate: Number(opt('plan-rate')), ...e }) + '\\n');
// A look at the chain's fees comes first: above those the caller planned with it signs nothing and leaves no row.
if (kind === 'refused' || !(fees() <= Number(opt('max-fee-mult')))) { event({ agent, what: 'refused' }); console.log('chain fee multiplier ' + fees() + ' is above the allowed ' + opt('max-fee-mult') + ': nothing signed'); process.exit(1); }
if (!args.includes('--work') || !args.includes('--shelf')) { console.log('nothing to read'); process.exit(1); }
const freeBefore = String(free(agent)); event({ agent, what: 'begin', model: opt('model'), tokens: Number(opt('turn-tokens')), miner: opt('miner'), seconds: Number(opt('time-limit')), escrow, share: Number(opt('close-share')), cover: Number(opt('cover-share')), turns: Number(opt('max-turns')), blocks: Number(opt('lifetime')), window: Number(opt('window')) }); row({ event: 'start', freeBefore }); if (kind === 'crash') throw new Error('Cannot read properties of null');
if (kind === 'gone') { await pause(60_000); event({ agent, what: 'open', cost: escrow + 790 }); throw new Error('Cannot read properties of null'); }
const failed = (error, more = {}) => { row({ event: 'failed', error, causes: [], channelId: null, freeAfter: String(free(agent)), ...more }); console.log('FAILED ' + error); event({ agent, what: 'failed' }); process.exit(2); };
if (kind === 'nothing') { await pause(30_000); failed('the offer expired. No channel was submitted'); }
if (kind === 'full') { await pause(20_000); failed('the miner has no room on chain (MinerCapacityFullyReserved). No channel was submitted'); }
await pause(60_000); say('channel ' + channelId + ' is on the chain'); event({ agent, what: 'open', cost: escrow + 790 });
if (kind === 'lost') { await pause(12 * 60_000); failed('miner acknowledgement timed out', { channelId }); }
if (kind === 'broke') { await pause(9 * 60_000); event({ agent, what: 'failed' }); throw new Error('Cannot read properties of undefined'); }
if (kind === 'hang') await pause(1e9);
// The allowance spreads the answers over the whole window.
const queue = shelfOf(path.join(DIR, 'data/local/work'), agent); let gn = 0; let turn = 0; const step = Math.max(100_000, (limit - Date.now() - 20 * 60_000) / Number(opt('max-turns'))); const each = Math.round(Number(opt('plan-gn')) / 40 / Number(opt('max-turns')));
for (; turn < Number(opt('max-turns')) && limit - Date.now() > 12 * 60_000 + step; turn++) {
  const job = queue.next({ tokens: each }); if (!job) break;
  await pause(turn ? step : kind === 'late' ? 13 * 60_000 : 100_000); queue.done(job, { answer: '', agent, turn }); gn += job.tokens * 40; event({ agent, what: 'read', ids: job.items.map((x) => x.id) });
  say('turn ' + turn + ': ' + job.tokens * 40 + ' G_n, ' + job.tokens + '+300 tokens (planned ' + job.tokens + '), 1 texts, 0 notes, 40 s'); if (!turn) event({ agent, what: 'first answer' });
  if (kind === 'short' && turn === 7) break;
}
await pause(5 * 60_000); row({ event: 'settled', channelId, minerPaid: maxFlop, aggregateGn: String(gn), freeAfter: String(free(agent)), turns: turn }); event({ agent, what: 'settled', turns: turn }); say('settled'); process.exit(0);\n`;

/**
 * One run. world: { grants: { agent: [[minute, milli FLOP]] }, sessions: { agent: [kind] }, list: [[minute, rows]], fees: [[minute,
 * multiplier]], pages an hour, nodeDown and nodeSilent: { agent: [[from, to]] } }, found: what a search on chain says }. lock, said
 * (Scribe's session log), looks and refunds are what the runs before this one left; up: seconds since the computer started; held:
 * another program keeps the lock from being removed; busy: another one has the journal at the first look; deaf: the minute from
 * which nobody takes this one's log.
 */
async function spendRun(t, { args = [], journal = [], claims = null, store = 400, minutes = 133, speed = SPEED, dir = null, after = 0, lock = null, said = null, looks = null, refunds = null, up = 1e6, held = false, busy = false, deaf = null, ...world } = {}) {
  speed /= t.slower ?? 1;
  const home = dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'spend-run-')); const local = path.join(home, 'data', 'local');
  if (!dir) {
    t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
    fs.mkdirSync(path.join(local, 'work'), { recursive: true });
    for (const f of ['auto-spend.mjs', 'spend-lib.mjs', 'faucet-lib.mjs', 'multi-turn.mjs', 'work-queue.mjs', 'kept-json.mjs']) fs.copyFileSync(path.join(CHAIN, f), path.join(home, f));
    for (const [f, text] of Object.entries({ 'clock.mjs': CLOCK, 'world.mjs': WORLD, 'net.mjs': NET, 'issue-feed.mjs': FEED, 'deep-rooms.mjs': ROOMS, 'direct-session.mjs': SESSION, 'channel-timeout.mjs': '', 'settle-reconcile.mjs': '',
      'channel-opened.mjs': "import { event, world } from './world.mjs'; event({ what: 'searched', args: process.argv.slice(2) }); console.log(world.found ?? 'CHANNEL none');\n" })) fs.writeFileSync(path.join(home, f), text);
    const old = (h, e) => ({ at: new Date(START - h * 3600_000).toISOString(), agent: 'scribe', miner: BEST, via: 'force', operator: 'tensormesh', maxFlop: '7000000000000000000', planGn: 5_000_000, ...e });
    fs.writeFileSync(path.join(local, 'flop-direct-sessions.jsonl'), [old(4, { event: 'settled', channelId: '0x1', minerPaid: '7', aggregateGn: '5000000' }), ...journal.map(([h, e]) => old(h, e))].map((e) => `${JSON.stringify(e)}\n`).join(''));
    fs.writeFileSync(path.join(local, 'flop-testnet-claim-state.json'), JSON.stringify(claims ?? Object.fromEntries(['scout', 'scribe'].map((a) => [a, { result: 'funded', lastFundedAt: new Date(START - 3600_000).toISOString() }]))));
    // Texts of other days, some 3,000 tokens each.
    fs.writeFileSync(path.join(local, 'work', 'items.jsonl'), Array.from({ length: store }, (_, i) => `${JSON.stringify({ id: `old${i}`, issue: i + 1, kind: 'issue', at: '2026-12-01T00:00:00Z', state: 'open', title: `Old ${i}`, text: `old text ${i} `.repeat(700) })}\n`).join(''));
  }
  if (lock !== null) fs.writeFileSync(path.join(local, 'auto-spend.lock'), typeof lock === 'string' ? lock : JSON.stringify({ at: new Date(START - 60_000).toISOString(), ...lock }));
  if (said) fs.writeFileSync(path.join(local, 'session-scribe.log'), said);
  if (looks) fs.writeFileSync(path.join(local, 'lane-looks.json'), JSON.stringify(looks));
  if (refunds) fs.writeFileSync(path.join(local, 'flop-refund-state.json'), JSON.stringify(refunds));
  fs.writeFileSync(path.join(home, 'world.json'), JSON.stringify({ list: [[0, [row(BEST, 'edge-58')]]], grants: {}, ...world }));
  const child = spawn(process.execPath, ['auto-spend.mjs', ...args], { cwd: home, env: { ...process.env, T_DIR: home, T_SPEED: String(speed), T_REAL: String(Date.now()), T_FROM: String(START + after * 60_000), T_UP: String(up), T_HELD: held ? '1' : '', T_BUSY: busy ? '1' : '', FLOP_RUN_MINUTES: String(minutes), NODE_OPTIONS: `--import=${pathToFileURL(path.join(home, 'clock.mjs')).href}` } });
  const began = Date.now(); let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  if (deaf !== null) setTimeout(() => { child.stdout.destroy(); child.stderr.destroy(); }, deaf * 60_000 / speed);
  const code = await new Promise((ok) => child.on('close', ok)); const took = (Date.now() - began) * speed / 60_000;
  const events = (() => { try { return fs.readFileSync(path.join(home, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } })();
  const of = (agent, what) => events.filter((e) => e.agent === agent && e.what === what);
  const read = events.filter((e) => e.what === 'read').flatMap((e) => e.ids);
  assert.equal(new Set(read).size, read.length, 'no text is read twice');
  assert.equal(fs.existsSync(path.join(local, 'auto-spend.lock')), held || /could not be asked for its channel/.test(out) || (lock !== null && (args.includes('--check') || /another spend run holds the lock/.test(out))), `the lock is gone, unless it was not this one's: ${out}`);
  assert.ok(took < minutes + 3, `the run ends inside its limit, not after ${took.toFixed(0)} minutes`);
  // Whatever happens: no start covers an older one without a result, whose channel nobody would look for any more, no session is shorter than an hour in a run of full length, and none opens while the one beside it has no first answer yet, unless that one is over or 25 minutes old.
  const rows = fs.readFileSync(path.join(local, 'flop-direct-sessions.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  for (const a of ['scout', 'scribe']) rows.filter((e) => e.agent === a).forEach((e, i, own) => assert.ok(e.event !== 'start' || own[i + 1]?.event !== 'start', `${a}: ${e.at} is covered: ${out}`));
  for (const e of events.filter((x) => x.what === 'begin')) {
    if (minutes === 133) assert.ok(e.seconds > 60 * 60, `${e.agent} opened at ${e.t} for ${e.seconds} seconds`);
    const before = events.filter((x) => x.what === 'begin' && x.agent !== e.agent && x.t <= e.t && x !== e).at(-1); if (!before || events.indexOf(before) > events.indexOf(e)) continue;
    const known = events.slice(events.indexOf(before)).find((x) => x.agent === before.agent && ['first answer', 'settled', 'failed'].includes(x.what));
    assert.ok((known && events.indexOf(known) < events.indexOf(e)) || e.t - before.t >= 24, `${e.agent} opened at ${e.t}, the other at ${before.t} had not answered`);
  }
  return { code, out, took, events, of, read, home, local, journal: rows };
}
const rich = { scout: [[0, 100_000]], scribe: [[0, 100_000]] };

describe('spend run', { concurrency: 6 }, () => {
test('both agents have FLOP: two long sessions at the same time, each with texts of its own', async (t) => {
  const r = await spendRun(t, { grants: rich });
  assert.equal(r.code, 0, r.out);
  for (const a of ['scout', 'scribe']) { assert.equal(r.of(a, 'begin').length, 1, r.out); assert.equal(r.of(a, 'settled').length, 1); assert.ok(r.of(a, 'read').length > 15, `${a} read ${r.of(a, 'read').length} times`); }
  const [x, y] = r.events.filter((e) => e.what === 'begin'); const first = r.of(x.agent, 'first answer')[0]; assert.deepEqual([x.share, y.share], [5, 5], 'a fifth of the window is kept for the settle');
  assert.ok(first.t < y.t && y.t < first.t + 15, `the second opens soon after the first answer: ${first.t}, ${y.t}`); assert.doesNotMatch(r.out, /too little left/, 'no look that comes to nothing');
  assert.ok(y.t < r.of(x.agent, 'settled')[0].t - 60, 'side by side'); assert.ok(r.took > 100);
});

test('a place at the miner of the second model, seen on chain between two looks at a list that shows none, is asked for at once (2026-12-31)', async (t) => {
  const deep = row(BEST, 'edge-58', { model: 'deepseek-ai/deepseek-v4.1-flash-1017', minEscrowFlop: '7.5', maxTurns: 85, session_gflops: 2028936, places: 1, in_progress: 14, acceptingNow: false, capacity_free_slots: 0, capacity_fits: false, opening: 'request', withoutSignedOffer: { otherwise: { baseFlop: '7.5', perAnswerFlop: '0', maxTurns: 85, maxDurationBlocks: 3600 } } });
  const [r, none] = await Promise.all([[[0, 0], [4, 1], [5, 0]], [[0, 0]]].map((rooms) => spendRun(t, { grants: { scout: [[0, 100_000]] }, store: 2000, speed: SLOW, sessions: { scout: ['short'] }, list: [[0, [deep]]], rooms })));
  const [x] = r.of('scout', 'begin'); assert.deepEqual([x?.miner, x?.model, x?.escrow, x?.turns, x?.blocks, x?.tokens], [BEST, deep.model, 7500, 85, 3600, 117_500], r.out); assert.ok(x.t >= 4, r.out); assert.match(r.out, /a place at edge-58 without an offer, deepseek-v4\.1-flash-1017/);
  assert.equal(none.events.filter((e) => e.what === 'begin').length, 0, none.out); assert.ok(none.took < 12, 'a run that finds none ends before the next start');
  // Races lost before anything was signed do not end the looking, and what the unread text cannot fill is passed by.
  const [raced, poor] = await Promise.all([{ store: 2000, sessions: { scout: ['full', 'full', 'full', 'short'] }, speed: 100 }, { store: 20, speed: SLOW }].map((o) => spendRun(t, { grants: { scout: [[0, 100_000]] }, list: [[0, [deep]]], rooms: [[0, 1]], pages: 0, ...o })));
  assert.equal(raced.of('scout', 'begin').length, 4, raced.out); 
  assert.equal(poor.of('scout', 'begin').length, 0, poor.out); assert.match(poor.out, /is passed by: \d+M unread tokens/);
});

test('all free places of a small edge: 24 answers for each at the listed price, and the second agent finds what the first one left', async (t) => {
  const many = { withoutSignedOffer: { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 240, maxDurationBlocks: 7200 } } }; const small = { session_gflops: 800, cap_gflops: 20_000, places: 12, in_progress: 6, ...many };
  const list = [row(NEXT, 'edge-69', { ...small, capacity_free_slots: 6 }), row(BEST, 'edge-58', { session_gflops: 1000, places: 64, in_progress: 61, ...many }), row(POOR, 'edge-53', { ...small, session_gflops: 750, capacity_free_slots: 5 })];
  const r = await spendRun(t, { grants: rich, store: 900, list: [[0, list]], lastUntil: 999 });
  assert.equal(r.code, 0, r.out); const [x, y] = r.events.filter((e) => e.what === 'begin'); assert.deepEqual([x?.miner, x?.turns, y?.miner, y?.turns], [NEXT, 6 * 24, POOR, 5 * 24], r.out);
  for (const e of [x, y]) { assert.equal(e.escrow, 6000 + 20 * e.turns, 'exactly what the list asks'); assert.equal(e.share, 5); }
  // The miners sell 7,200 blocks: a run of two hours and a quarter asks for the life of its session and 45 minutes, by the clock of a quick chain.
  for (const e of [x, y]) { assert.equal(e.blocks, e.window); assert.ok(e.blocks >= (e.seconds + 2700) / 1.75 - 200 && e.blocks <= (e.seconds + 2700) / 1.75 + 200, `${e.blocks} blocks for ${e.seconds} s`); }
  assert.equal(r.of('scout', 'settled').length + r.of('scribe', 'settled').length, 2);
});

test('a run of five hours: a session of the whole window of 7,200 blocks, and beside it one for the agent whose grant comes later (2026-12-29)', async (t) => {
  const list = [[0, [row(NEXT, 'edge-29', { session_gflops: 1300, cap_gflops: 13_000, places: 10, in_progress: 6, capacity_free_slots: 4, withoutSignedOffer: { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 240, maxDurationBlocks: 7200 } } })]]];
  const r = await spendRun(t, { minutes: 298, list, store: 1800, speed: 2 * SPEED, grants: { scout: [[0, 30_000]], scribe: [[70, 100_000]] } }); assert.equal(r.code, 0, r.out);
  const [x] = r.of('scout', 'begin'); const [y] = r.of('scribe', 'begin'); assert.deepEqual([x?.blocks, x?.window, x?.seconds > 249 * 60, x?.seconds <= 250 * 60], [7200, 7200, true, true], r.out); assert.ok(y?.t >= 70 && y.t < 80 && y.blocks === 7200 && y.seconds > 200 * 60 && y.seconds < 228 * 60, r.out);
  assert.equal(r.of('scout', 'begin').length, 1, 'no second one: too little is left for a whole session'); for (const a of ['scout', 'scribe']) assert.equal(r.of(a, 'settled').length, 1); assert.ok(r.took > 230 && r.took < 298);
});

test('two sessions of ours that settled as soon as their work was covered: the next one gives its work more of the window (2026-12-28)', async (t) => {
  const list = [[0, [row(NEXT, 'edge-53', { session_gflops: 1000, cap_gflops: 292_264, places: 28, in_progress: 12, capacity_free_slots: 11, withoutSignedOffer: { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 120, maxDurationBlocks: 3600 } } })]]];
  const was = (h, settled) => [h, { event: 'settled', miner: NEXT, channelId: `0x${h}`, minerPaid: '7', aggregateGn: '5000000', close: { handed: 100, covered: 800, settled, share: 5 } }];
  const runs = await Promise.all([[was(3, 830), was(2, 825)], [was(3, 830), was(2, 1100)]].map((journal) => spendRun(t, { list, journal, store: 900, grants: { scout: [[0, 9300]] } })));
  const [x, y] = runs.map((r) => r.of('scout', 'begin')[0]); assert.deepEqual([x?.share, x?.cover, y?.share, y?.cover], [5, 8, 5, 5], runs.map((r) => r.out).join('\n----\n'));
  assert.match(runs[0].out, /a part in 8 of them for the settle/); assert.ok(runs.every((r) => r.of('scout', 'settled').length === 1));
});

test('a small balance goes into as many good sessions as it holds, not into one of 12 FLOP (2026-12-28)', async (t) => {
  const list = [[0, [row(NEXT, 'edge-29', { session_gflops: 13_208, cap_gflops: 132_085, places: 10, in_progress: 4, capacity_free_slots: 6, withoutSignedOffer: { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 240, maxDurationBlocks: 3600 } } })]]];
  const [two, one] = await Promise.all([[19_600], [10_300, { looks: { hours: {}, since: { scout: 'x', list: 'y' }, seen: { scout: 'z' } } }]].map(([milli, o]) => spendRun(t, { list, store: 1400, grants: { scout: [[0, milli]] }, ...o })));
  const [x] = two.of('scout', 'begin'); assert.ok(x?.turns >= 90 && x.turns < 105, two.out); assert.equal(x.escrow, 6000 + 20 * x.turns); assert.equal(two.of('scout', 'settled').length, 1);
  // The hour is noted with what a whole session brings, whoever looks.
  const noted = Object.values(JSON.parse(fs.readFileSync(path.join(two.home, 'data/local/lane-looks.json'), 'utf8')).hours); assert.ok(noted.length > 0 && noted.every((v) => v > 14e6), `${noted}`);
  // What is left pays for the second one, in the next run.
  const next = await spendRun(t, { list, store: 1400, grants: { scout: [[0, 19_600]] }, dir: two.home, after: 140 }); const y = next.of('scout', 'begin')[1]; assert.ok(y?.turns >= 90 && y.escrow <= 19_600 - 2 * 790 - x.escrow, next.out);
  // One session: no more answers than the balance holds; and what was noted about the lanes may be damaged.
  const [z] = one.of('scout', 'begin'); assert.ok(z?.turns >= 78 && z.turns < 90 && z.escrow === 6000 + 20 * z.turns, one.out);
});

test('a small edge without places is waited for some minutes; when none comes free the next best is taken (2026-12-28)', async (t) => {
  const small = { cap_gflops: 10_000, places: 25, withoutSignedOffer: { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 100, maxDurationBlocks: 3600 } } };
  const good = (free) => row(NEXT, 'edge-69', { ...small, session_gflops: 400, in_progress: 25 - free, capacity_free_slots: free, acceptingNow: free > 0, capacity_fits: free > 0 }); const fair = row(POOR, 'edge-53', { ...small, session_gflops: 270, in_progress: 10, capacity_free_slots: 15 });
  const world = { grants: { scribe: rich.scribe }, store: 900 };
  const [comes, stays] = await Promise.all([spendRun(t, { ...world, list: [[0, [good(0), fair]], [5, [good(9), fair]]] }), spendRun(t, { ...world, list: [[0, [good(0), fair]]], speed: SLOW })]);
  const [x] = comes.of('scribe', 'begin'); assert.equal(x?.miner, NEXT, comes.out); assert.ok(x.t >= 5 && x.t < 12, `${x.t}`);
  assert.equal(stays.of('scribe', 'begin').length, 0, stays.out); assert.match(stays.out, /only edge-53 without an offer .* free, waiting for edge-69 without an offer/); assert.ok(stays.took < 14, `${stays.took}`);
  // The next run goes on with the same wait.
  const next = await spendRun(t, { ...world, list: [[0, [good(0), fair]]], dir: stays.home, after: 11 }); const [y] = next.of('scribe', 'begin'); assert.equal(y?.miner, POOR, next.out); assert.ok(y.t >= 12 && y.t < 20, `${y.t}`);
});

test('a wait counts the time in which somebody looked and could have opened (2026-12-28)', async (t) => {
  const small = { cap_gflops: 10_000, places: 25, withoutSignedOffer: { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 100, maxDurationBlocks: 3600 } } };
  const good = (free) => row(NEXT, 'edge-69', { ...small, session_gflops: 400, in_progress: 25 - free, capacity_free_slots: free, acceptingNow: free > 0, capacity_fits: free > 0 }); const fair = row(POOR, 'edge-53', { ...small, session_gflops: 270, in_progress: 10, capacity_free_slots: 15 });
  const at = (m) => new Date(START + m * 60_000).toISOString(); const one = { grants: { scribe: rich.scribe }, store: 900 }; const two = { grants: { scribe: rich.scribe, scout: [[0, 100_000]] }, store: 1800 };
  const first = (r, a = 'scribe') => { const [x] = r.of(a, 'begin'); assert.ok(x, r.out); return x; };
  const [beside, gateway, away, poor] = await Promise.all([
    // Both waited five minutes. The second one finds the same good lane, may not open beside an opening, and when it may, the lane is full again: it waits as if it had just begun.
    spendRun(t, { ...two, list: [[0, [good(0), fair]], [5, [good(9), fair]], [16, [good(0), fair]], [31, [good(9), fair]]], sessions: { scribe: ['late'], scout: ['late'] } }),
    // One answer that is no list is not the end of a wait.
    spendRun(t, { ...one, list: [[0, [good(0), fair]], [7, [good(9), fair]]], badGateway: [[2, 4]] }),
    // The run before this one looked for five minutes, then nobody did for an hour: that counts for three.
    spendRun(t, { ...one, list: [[0, [good(0), fair]], [74, [good(9), fair]]], after: 70, looks: { hours: {}, since: { scribe: at(0) }, seen: { scribe: at(5) } } }),
    // The good lanes stayed away for hours: what there is is taken.
    spendRun(t, { ...one, list: [[0, [good(0), fair]]], looks: { hours: Object.fromEntries([-1, -2, -3].map((h) => [at(h * 60).slice(0, 13), 1000])), since: {}, seen: {} } })
  ]);
  const [a, b] = [first(beside), first(beside, 'scout')].sort((x, y) => x.t - y.t); assert.equal(a.miner, NEXT); assert.ok(a.t >= 5 && a.t < 16, `${a.t}`); assert.match(beside.out, /looks again once the session beside it has its first answer/);
  assert.equal(b.miner, NEXT, beside.out); assert.ok(b.t >= 31 && b.t < 40, `${b.t}`);
  assert.ok(gateway.events.some((e) => e.what === 'bad gateway')); const g = first(gateway); assert.equal(g.miner, NEXT, gateway.out); assert.ok(g.t >= 7 && g.t < 14, `${g.t}`);
  const w = first(away); assert.equal(w.miner, NEXT, away.out); assert.ok(w.t >= 74 && w.t < 84, `${w.t}`);
  const p = first(poor); assert.equal(p.miner, POOR, poor.out); assert.ok(p.t < 9, `${p.t}`);
  // What a run that only waited leaves to the next one: the break before it as three minutes, and after a clock that was set back a wait that begins now.
  const half = [[0, [good(0), row(POOR, 'edge-53', { ...small, session_gflops: 200, in_progress: 10, capacity_free_slots: 15 })]]]; const since = (r, a = 'scribe') => { const s = JSON.parse(fs.readFileSync(path.join(r.home, 'data/local/lane-looks.json'), 'utf8')).since[a]; return s ? (Date.parse(s) - START) / 60_000 : null; };
  const [goesOn, back] = await Promise.all([{ since: { scribe: at(0) }, seen: { scribe: at(4) } }, { since: { scribe: at(200) }, seen: { scribe: at(205) } }].map((s) => spendRun(t, { ...one, list: half, after: 70, speed: SLOW, looks: { hours: {}, ...s } })));
  for (const [r, from] of [[goesOn, 63], [back, 70]]) { assert.equal(r.of('scribe', 'begin').length, 0, r.out); assert.ok(since(r) > from && since(r) < from + 3, `${since(r)}`); }
});

test('patience ends late in a full hour: the run is over before the next start, and a grant with its settle asks no other operator (2026-12-31)', async (t) => {
  const full = [[0, [row(NEXT, 'edge-69', { minEscrowFlop: '6', session_gflops: 400, cap_gflops: 10_000, places: 25, in_progress: 25, capacity_free_slots: 0, acceptingNow: false, capacity_fits: false })]]];
  const at = (m) => new Date(START + m * 60_000).toISOString(); const world = { grants: { scribe: rich.scribe }, store: 900, list: full, speed: SLOW };
  const paid = [[0.5, { event: 'settled', channelId: '0x2', minerPaid: '7', aggregateGn: '5000000' }]];
  const [late, spent] = await Promise.all([
    spendRun(t, { ...world, looks: { hours: {}, since: { scribe: at(-48) }, seen: { scribe: at(-1) } } }),
    spendRun(t, { ...world, journal: paid, looks: { hours: {}, since: { scribe: at(-300) }, seen: { scribe: at(-1) } } })
  ]);
  for (const r of [late, spent]) { assert.equal(r.of('scribe', 'begin').length, 0, r.out); assert.match(r.out, /no usable miner/); assert.ok(r.took < 11, `${r.took}: ${r.out}`); }
  assert.match(late.out, /the next run goes on looking/); assert.match(late.out, /network#3278/, 'a grant without a settle asks everybody');
  assert.match(spent.out, /other operators: not asked/); assert.doesNotMatch(spent.out, /network#3278/);
});

test('the list of miners stays away: nothing poor is opened for the good FLOP, for an hour (2026-12-28)', async (t) => {
  const small = { cap_gflops: 10_000, places: 25, withoutSignedOffer: { otherwise: { baseFlop: '6', perAnswerFlop: '0.02', maxTurns: 100, maxDurationBlocks: 3600 } } }; const list = [[0, [row(NEXT, 'edge-69', { ...small, session_gflops: 400, in_progress: 10, capacity_free_slots: 15 })]]];
  const world = { grants: { scribe: rich.scribe }, store: 900, list }; const at = (m) => new Date(START + m * 60_000).toISOString(); const kept = (r) => JSON.parse(fs.readFileSync(path.join(r.home, 'data/local/lane-looks.json'), 'utf8')).since;
  const [comes, stays, long, broke, look] = await Promise.all([
    spendRun(t, { ...world, badGateway: [[0, 6]], looks: { hours: {}, since: { list: at(-30) }, seen: { list: at(-1) } } }), spendRun(t, { ...world, badGateway: [[0, 1e6]], speed: SLOW }),
    spendRun(t, { ...world, badGateway: [[0, 1e6]], speed: SLOW, looks: { hours: {}, since: { list: at(-70) }, seen: { list: at(-1) } } }),
    // Five minutes of looks, then nobody looked for more than an hour: that is no hour without the list.
    spendRun(t, { ...world, badGateway: [[0, 1e6]], speed: SLOW, looks: { hours: {}, since: { list: at(-70) }, seen: { list: at(-65) } } }),
    spendRun(t, { ...world, badGateway: [[0, 1e6]], speed: SLOW, args: ['--check'] })
  ]);
  const [x] = comes.of('scribe', 'begin'); assert.ok(x, comes.out); assert.equal(x.miner, NEXT); assert.ok(x.t >= 6 && x.t < 12, `${x.t}`); assert.deepEqual(kept(comes), {});
  assert.equal(stays.of('scribe', 'begin').length, 0); assert.match(stays.out, /the list of miners stays away: the list of miners did not come/); assert.doesNotMatch(stays.out, /no usable miner/); assert.ok(stays.took > 8.5 && stays.took < 14, `${stays.took}`); assert.match(broke.out, /the list of miners stays away/); assert.doesNotMatch(broke.out, /no usable miner/); assert.deepEqual(Object.keys(kept(stays)), ['list'], 'no agent has waited for a lane yet');
  assert.match(long.out, /no usable miner/, 'after an hour whoever else there is'); assert.equal(fs.existsSync(path.join(look.local, 'lane-looks.json')), false, 'a look writes nothing');
});

test('a miner with many places: the hour is noted with a whole session, and a quarter of the window is kept for its settle (2026-12-28)', async (t) => {
  const list = [[0, [row(BEST, 'edge-58', { places: 64, in_progress: 45, capacity_free_slots: 19 })]]];
  const r = await spendRun(t, { list, after: 25, grants: { scribe: rich.scribe, scout: [[0, 1_572], [62, 100_000]] }, store: 900 });
  const [x] = r.of('scribe', 'begin'); const [y] = r.of('scout', 'begin'); assert.deepEqual([x?.share, y?.share], [4, 4], r.out); assert.ok(y.t > 62 && y.seconds < x.seconds - 25 * 60, r.out);
  const { hours } = JSON.parse(fs.readFileSync(path.join(r.home, 'data/local/lane-looks.json'), 'utf8')); const [early, late] = ['2026-12-28T00', '2026-12-28T01'].map((h) => hours[h]);
  assert.ok(early > 0 && Math.abs(late / early - 1) < 0.02, JSON.stringify(hours));
});

test('a grant that comes while the other agent works is spent in the same run', async (t) => {
  const r = await spendRun(t, { grants: { scribe: rich.scribe, scout: [[0, 1_572], [32, 100_000]] } });
  assert.equal(r.code, 0, r.out); const [b] = r.of('scout', 'begin'); assert.ok(b.t > 32 && b.t < 52, r.out);
  assert.ok(b.seconds < 105 * 60 && b.seconds >= 74 * 60, `a shorter one, inside this run: ${b.seconds}`); assert.equal(r.of('scout', 'settled').length, 1);
  assert.equal(r.out.split('nothing to spend').length, 2, 'said once, not every five minutes');
  // Too late for a session in this run: the next one goes on.
  const late = await spendRun(t, { grants: { scribe: rich.scribe, scout: [[0, 1_572], [60, 100_000]] } });
  assert.equal(late.of('scout', 'begin').length, 0, late.out); assert.equal(late.of('scribe', 'settled').length, 1);
});

test('with nothing to spend it reads for a while and ends', async (t) => {
  const r = await spendRun(t, { grants: { scribe: [[0, 800]], scout: [[0, 1_572]] }, pages: 12, speed: SLOW });
  assert.equal(r.code, 0, r.out); assert.equal(r.of('scout', 'begin').length + r.of('scribe', 'begin').length, 0);
  assert.equal(r.events.filter((e) => e.what === 'page').length, 12, 'the store is filled in quiet hours too'); assert.ok(r.took < 20, `${r.took}`);
  // It ends as well when somebody holds its lock at that moment; the next one goes on, for that run is over.
  const h = await spendRun(t, { grants: {}, pages: 0, speed: SLOW, held: true }); assert.equal(h.code, 0, h.out); assert.ok(h.took < 20, `${h.took}`);
  const next = await spendRun(t, { grants: { scribe: rich.scribe }, dir: h.home, after: 10, sessions: { scribe: ['short'] } }); assert.equal(next.of('scribe', 'settled').length, 1, next.out);
});

test('a way that just broke costs one open, not two; the lane tries again after its rest', async (t) => {
  // Places that take 9 FLOP: enough for a refund to be worth its fee at 100x.
  const nine = { withoutSignedOffer: { otherwise: { baseFlop: '8.6', perAnswerFlop: '0.02', maxTurns: 60, maxDurationBlocks: 3600 } } };
  const list = [[0, [row(BEST, 'edge-58', nine), row(NEXT, 'edge-31', nine)]]];
  const r = await spendRun(t, { grants: rich, list, sessions: { scribe: ['lost'], scout: ['ok'] } });
  assert.equal(r.code, 2, r.out); const [x] = r.of('scribe', 'begin'); const [y] = r.of('scout', 'begin'); const [lost] = r.of('scribe', 'failed');
  assert.ok(x.t < y.t && y.t > lost.t, `scout opens only when the lost open is known: ${lost.t}, ${y.t}`);
  const again = r.of('scribe', 'begin')[1]; assert.ok(again && again.t > lost.t + 10 && again.t < lost.t + 28, r.out); assert.equal(again.miner, NEXT, 'the miner that did not answer is not asked again');
  assert.match(r.out, /scribe: free 90\.210000 FLOP, chain fees 100\.0x, 2\.11 kept for a refund due soon/, 'the fee that brings the lost escrow back stays'); assert.equal(r.of('scribe', 'settled').length, 1); assert.equal(r.of('scout', 'settled').length, 1);
});

test('with every opening lost a run costs two of them, at two miners, and ends', async (t) => {
  const lost = Array(6).fill('lost'); const r = await spendRun(t, { grants: rich, list: [[0, [row(BEST, 'edge-58'), row(NEXT, 'edge-31')]]], sessions: { scribe: lost, scout: lost }, speed: SLOW });
  assert.equal(r.code, 2, r.out); assert.deepEqual(r.events.filter((e) => e.what === 'begin').map((e) => [e.agent, e.miner]), [['scribe', BEST], ['scout', NEXT]], r.out);
  assert.equal(r.journal.filter((e) => e.event === 'failed').length, 2); assert.ok(r.took < 75, `${r.took}`);
});

test('with nobody at work any more no rest holds the run', async (t) => {
  const r = await spendRun(t, { grants: rich, list: [[0, [row(BEST, 'edge-58'), row(NEXT, 'edge-31')]]], sessions: { scribe: ['lost'], scout: ['nothing', 'nothing', 'nothing'] }, speed: SLOW });
  const [lost] = r.of('scribe', 'failed'); const last = r.of('scout', 'failed').at(-1); assert.ok(last.t > lost.t, r.out); assert.ok(r.took < lost.t + 10.4, `${lost.t}, ${last.t}, over at ${r.took}`);
});

test('a session over early: beside the other one a shorter one follows, alone the next run goes on', async (t) => {
  const both = await spendRun(t, { grants: rich, sessions: { scribe: ['short'] } });
  const [, next] = both.of('scribe', 'begin'); assert.ok(next && next.t > 35 && next.seconds >= 74 * 60 && next.seconds < 98 * 60, both.out); assert.equal(both.of('scribe', 'settled').length, 2); assert.equal(both.of('scout', 'begin').length, 1);
  // With fewer FLOP than hours a short one, which costs nearly as much as a whole one, waits for the next run.
  const [one, few] = await Promise.all([spendRun(t, { grants: { scribe: rich.scribe }, sessions: { scribe: ['short'] } }), spendRun(t, { grants: { ...rich, scribe: [[0, 40_000]] }, sessions: { scribe: ['short'] } })]);
  assert.equal(few.of('scribe', 'begin').length, 1, few.out); assert.match(few.out, /scribe: free 32\.\d+ FLOP and hours to spare: they wait for a whole session, in the next run/); assert.equal(few.of('scout', 'settled').length, 1);
  assert.equal(one.of('scribe', 'begin').length, 1, one.out); assert.ok(one.took < one.of('scribe', 'settled')[0].t + 6, `${one.took}`);
});

test('the good lane is full: beside a session it is waited for, with nobody at work the run ends', async (t) => {
  const taken = row(BEST, 'edge-58', { acceptingNow: false, capacity_free_slots: 0, capacity_fits: false, in_progress: 64 }); const poor = row(POOR, 'edge-11', { session_gflops: 300, withoutSignedOffer: undefined });
  let r = await spendRun(t, { grants: rich, list: [[0, [taken, poor]]], speed: SLOW });
  assert.equal(r.events.filter((e) => e.what === 'begin').length, 0, r.out); assert.match(r.out, /waiting for a better lane/); assert.ok(r.took > 8 && r.took < 14, `${r.took}`);
  // One place is free: one of us takes it; at minute 45 there is room again.
  r = await spendRun(t, { grants: rich, list: [[0, [row(BEST, 'edge-58'), poor]]], lastUntil: 45, fees: [[0, 200], [4, 60], [30, 100]] });
  const [x, y] = r.events.filter((e) => e.what === 'begin'); assert.ok(x.t < 15 && y.t >= 45 && y.t < 56, `${x.t}, ${y.t}`); assert.equal(r.events.filter((e) => e.what === 'refused').length, 0, 'the chain\'s fees rose while it waited: planned with the new ones');
  assert.ok(r.of(y.agent, 'balance').length < 8, `half an hour of waiting is one look at the list after the other, not ${r.of(y.agent, 'balance').length} new starts`); assert.equal(x.miner, BEST); assert.equal(y.miner, BEST); assert.equal(r.events.filter((e) => e.what === 'settled').length, 2);
});

test('the node fails one agent: the other one\'s session goes on, and the lane comes back', async (t) => {
  const r = await spendRun(t, { grants: rich, nodeDown: { scout: [[0, 12]] }, stray: 30 }); assert.match(r.out, /unhandledRejection: a connection nobody waits for/); assert.match(r.out, /uncaughtException: a socket that broke/);
  assert.match(r.out, /scout: lane stopped: rpc: 429/); assert.equal(r.of('scribe', 'settled').length, 1, r.out); const [b] = r.of('scout', 'begin'); assert.ok(b.t >= 12 && b.t < 34, r.out); assert.equal(r.of('scout', 'settled').length, 1);
});

test('a node that never answers holds a lane for five minutes, a log nobody takes holds nothing', async (t) => {
  const r = await spendRun(t, { grants: rich, nodeSilent: { scout: [[0, 12]] } }); assert.match(r.out, /scout: lane stopped: the node gave no answer in 5 min/);
  const [b] = r.of('scout', 'begin'); assert.ok(b.t >= 12 && b.t < 34, r.out); for (const a of ['scout', 'scribe']) assert.equal(r.of(a, 'settled').length, 1);
  const calm = await spendRun(t, { grants: rich, fees: [[0, 200]], calmSilent: [[0, 999]], speed: SLOW }); assert.match(calm.out, /scribe: lane stopped: the node gave no answer in 13 min/); assert.equal(calm.events.filter((e) => e.what === 'begin').length, 0); assert.ok(calm.took < 25, `${calm.took}`);
  const deaf = await spendRun(t, { grants: rich, deaf: 20 }); assert.equal(deaf.code, 0); for (const a of ['scout', 'scribe']) assert.equal(deaf.of(a, 'settled').length, 1);
});

test('a session that breaks off by itself: its channel is in the journal, its miner is asked again', async (t) => {
  const r = await spendRun(t, { grants: rich, sessions: { scribe: ['broke'] } }); assert.equal(r.code, 2, r.out);
  const row = r.journal.find((e) => e.event === 'failed'); assert.match(row.error, /broke off without a result \(exit 1\)/); assert.match(row.channelId, /^0xb+00$/);
  const [over] = r.of('scribe', 'failed'); const [, again] = r.of('scribe', 'begin'); assert.ok(again && again.t > over.t + 10 && again.t < over.t + 28, r.out); assert.equal(again.miner, BEST);
  for (const a of ['scout', 'scribe']) assert.equal(r.of(a, 'settled').length, 1);
  // It had not named its channel yet: the chain is asked, and when it does not answer the start stays open for the next run.
  const alone = { grants: { scribe: rich.scribe }, sessions: { scribe: ['gone'] }, speed: SLOW }; const seen = `0x${'d'.repeat(64)}`; const fell = (x) => x.journal.filter((e) => e.event === 'failed').map((e) => e.channelId);
  assert.deepEqual(fell(await spendRun(t, { ...alone, found: `CHANNEL ${seen}` })), [seen]); assert.deepEqual(fell(await spendRun(t, alone)), [null]);
  const blind = await spendRun(t, { ...alone, found: 'lookup 3 failed: disconnected\nCHANNEL none' }); assert.deepEqual(fell(blind), [], blind.out); assert.match(blind.out, /could not be asked for its channel/);
  assert.deepEqual(fell(await spendRun(t, { grants: {}, speed: SLOW, dir: blind.home, after: 10, found: `CHANNEL ${seen}` })), [seen]);
  // Refused opens do not end the patience of a lane.
  const since = new Date(START - 1_800_000).toISOString(); const kept = await spendRun(t, { ...alone, sessions: { scribe: ['refused', 'refused', 'refused'] }, looks: { hours: {}, since: { scribe: since }, seen: { scribe: new Date(START + 60_000).toISOString() } } });
  assert.equal(kept.of('scribe', 'refused').length, 3); assert.equal(JSON.parse(fs.readFileSync(path.join(kept.local, 'lane-looks.json'), 'utf8')).since.scribe, since);
  // One that signed nothing leaves no row: the next look comes at once, twice, then the lane rests. What an older one once locked is not kept again: it came back long ago.
  const id = `0x${'7'.repeat(64)}`; const none = await spendRun(t, { grants: rich, sessions: { scribe: ['refused', 'refused', 'refused'] }, journal: [[3, { event: 'failed', miner: NEXT, channelId: id, error: 'turn 3 timed out', maxFlop: '9000000000000000000' }]], refunds: { [id]: { status: 'refunded', at: new Date(START - 3600_000).toISOString() } } });
  const no = none.of('scribe', 'refused').map((e) => e.t); const [open] = none.of('scribe', 'begin'); assert.ok(no.length === 3 && no[2] < no[0] + 18, `${no}, two rests are 21 minutes: ${none.out}`); assert.ok(open.t > no[2] + 10 && open.t < no[2] + 28, `${no}, ${open.t}`); assert.equal(none.of('scribe', 'settled').length, 1, none.out); assert.equal(none.journal.filter((e) => e.event === 'failed').length, 1); assert.doesNotMatch(none.out, /kept for a refund/);
});

test('a run that died leaves nothing that holds the next one; one that still works is left alone', async (t) => {
  const id = `0x${'c'.repeat(64)}`; const left = { grants: rich, journal: [[1 / 6, { event: 'start', maxFlop: '6400000000000000000', freeBefore: '100000000000000000000' }]], said: `23:51:10 channel ${id} is on the chain\n` };
  const dead = { pid: spawnSync(process.execPath, ['-e', '0']).pid }; const fell = (r) => r.journal.filter((e) => e.event === 'failed');
  // A look that signs nothing leaves the traces for the next real run.
  const look = await spendRun(t, { ...left, lock: dead, args: ['--check'] }); assert.equal(fell(look).length, 0, look.out); assert.equal(JSON.parse(fs.readFileSync(path.join(look.local, 'auto-spend.lock'), 'utf8')).pid, dead.pid);
  const r = await spendRun(t, { ...left, dir: look.home, after: 2 });
  const row = r.journal.find((e) => e.event === 'failed'); assert.equal(row?.channelId, id, r.out); assert.match(row.error, /cut off with its run/); const [b] = r.of('scribe', 'begin'); assert.ok(b.t > 10 && b.t < 34, `${b.t}, not two hours later`); assert.equal(r.of('scout', 'settled').length, 1);
  const still = await spendRun(t, { ...left, lock: { pid: process.pid } }); assert.match(still.out, /another spend run holds the lock/); assert.equal(still.events.length, 0); assert.equal(fell(still).length, 0);
  // Nothing to spend now, only what was left. The computer started again and gave the dead run's number to another program; or it went out while the lock was written.
  const quick = { ...left, grants: {}, pages: 0, speed: SLOW }; for (const [name, more] of [['a number given again', { lock: { pid: process.pid, up: 5_000 }, up: 100 }], ['half a lock', { lock: '\0\0\0' }], ['a run for the other agent', { lock: dead, args: ['--agent', 'scout'] }]]) {
    const x = await spendRun(t, { ...quick, ...more }); assert.deepEqual(fell(x).map((e) => [e.agent, e.channelId]), [['scribe', id]], `${name}: ${x.out}`); assert.equal(x.events.filter((e) => e.what === 'searched').length, 0);
  }
  // Its log had not named the channel yet: it is looked for on the chain, from the session's start on.
  const lost = await spendRun(t, { ...quick, lock: dead, said: 'started\n', found: `CHANNEL ${id}` }); assert.deepEqual(fell(lost).map((e) => e.channelId), [id], lost.out); const [{ args }] = lost.events.filter((e) => e.what === 'searched');
  assert.deepEqual(args, ['--agent', 'scribe', '--miner', BEST, '--since', new Date(START - 11 * 60_000).toISOString()]); assert.deepEqual(fell(await spendRun(t, { ...quick, lock: dead, said: 'started\n' })).map((e) => e.channelId), [null]);
  // The chain could not be asked: the start stays open, however old, its agent opens nothing, and the next run asks again; for six hours.
  const away = { grants: { scribe: rich.scribe }, said: 'started\n', found: 'lookup 1 failed: x\nlookup 2 failed: x\nlookup 3 failed: disconnected\nCHANNEL none' }; const ago = (h) => new Date(START - h * 3600_000).toISOString(); const old = [[7, left.journal[0][1]]];
  const blind = await spendRun(t, { ...quick, ...away, journal: old, lock: dead }); assert.equal(fell(blind).length, 0, blind.out); assert.match(blind.out, /could not be asked for its channel/); assert.equal(blind.of('scribe', 'begin').length, 0); const kept = (x) => JSON.parse(fs.readFileSync(path.join(x.local, 'auto-spend.lock'), 'utf8')).open.scribe; const first = kept(blind); assert.equal(first.at, ago(7));
  // They count from the first look, whatever comes between: one more look, a run that died, a journal in use.
  assert.deepEqual(kept(await spendRun(t, { ...quick, ...away, dir: blind.home, after: 20 })), first); assert.deepEqual(kept(await spendRun(t, { ...quick, ...away, dir: blind.home, after: 40, lock: { ...dead, left: { scribe: first } } })), first);
  const used = await spendRun(t, { ...quick, ...away, dir: blind.home, after: 60, busy: true }); assert.deepEqual(kept(used), first); assert.equal(used.of('scribe', 'begin').length, 0, used.out);
  const then = await spendRun(t, { ...quick, ...away, dir: blind.home, after: 80, found: `CHANNEL ${id}` }); assert.deepEqual(fell(then).map((e) => e.channelId), [id], then.out);
  assert.deepEqual(fell(await spendRun(t, { ...quick, ...away, journal: old, lock: { open: { scribe: { at: ago(7), since: ago(6.1) } } } })).map((e) => e.channelId), [null]);
  // A start that lies ahead of the clock.
  assert.deepEqual(fell(await spendRun(t, { ...quick, journal: [[-24, left.journal[0][1]]], lock: dead })).map((e) => e.channelId), [id]);
  // A start of ten minutes ago that no lock names: a session somebody started by hand, still at work.
  const hand = await spendRun(t, { ...quick, grants: { scribe: rich.scribe }, lock: { open: { scribe: { at: ago(3), since: ago(2) } } } }); assert.equal(fell(hand).length, 0, hand.out); assert.equal(hand.of('scribe', 'begin').length, 0); assert.match(hand.out, /scribe: free 100\.000000 FLOP, not spending/);
});

test('a start that no lock names: nothing opens over it, and the next run looks for its channel', async (t) => {
  const id = `0x${'c'.repeat(64)}`; const r = await spendRun(t, { grants: rich, journal: [[110 / 60, { event: 'start', maxFlop: '6400000000000000000', freeBefore: '100000000000000000000' }]], said: 'started\n' });
  assert.equal(r.of('scout', 'settled').length, 1, r.out); assert.equal(r.of('scribe', 'begin').length, 0, r.out);
  const next = await spendRun(t, { grants: {}, dir: r.home, after: 140, pages: 0, speed: SLOW, found: `CHANNEL ${id}` }); assert.deepEqual(next.journal.filter((e) => e.event === 'failed').map((e) => [e.agent, e.channelId]), [['scribe', id]], next.out);
});

test('a session that hangs is ended with its channel in the journal, the one beside it is not touched', async (t) => {
  const r = await spendRun(t, { grants: rich, sessions: { scribe: ['hang'] } });
  const row = r.journal.find((e) => e.event === 'failed'); assert.equal(row.agent, 'scribe', r.out); assert.match(row.error, /killed after 125 min/); assert.match(row.channelId, /^0xb+00$/); assert.deepEqual(row.close, { share: 5 });
  const [y] = r.of('scout', 'begin'); const waited = y.t - r.of('scribe', 'begin')[0].t; assert.ok(waited >= 24 && waited < 36, `25 minutes without an answer, then the other one opens: ${waited}`); assert.equal(r.of('scout', 'settled').length, 1);
});

test('an opening that never was: the lane asks another miner at once, and the other agent does not wait for it', async (t) => {
  const list = [[0, [row(BEST, 'edge-58'), row(NEXT, 'edge-31')]]];
  const r = await spendRun(t, { grants: rich, list, sessions: { scribe: ['nothing'] }, speed: SLOW, minutes: 45 });
  const [none, next] = r.of('scribe', 'begin'); const [over] = r.of('scribe', 'failed'); const [y] = r.of('scout', 'begin');
  assert.ok(next.t > over.t && next.t < over.t + 8, r.out); assert.deepEqual([none.miner, next.miner], [BEST, NEXT]); assert.ok(y.t > over.t && y.t < over.t + 12, `${over.t}, ${y.t}`); assert.equal(r.code, 0);
});

test('three openings that never were: the lane rests and does not go round the whole list', async (t) => {
  const list = [[0, Array.from({ length: 9 }, (_, i) => row(`${BEST.slice(0, -1)}${i + 1}`, `edge-${40 + i}`))]];
  const r = await spendRun(t, { grants: rich, list, sessions: { scribe: Array(20).fill('nothing') }, speed: SLOW, minutes: 45 });
  assert.equal(r.of('scribe', 'begin').length, 3, r.out); assert.equal(new Set(r.of('scribe', 'begin').map((e) => e.miner)).size, 3); assert.equal(r.of('scout', 'settled').length, 1); assert.equal(r.code, 2);
});

test('sessions that ended before anything was submitted are tried again at once', async (t) => {
  const r = await spendRun(t, { grants: { scribe: rich.scribe }, sessions: { scribe: ['full', 'ok'] }, speed: SLOW, minutes: 45 });
  assert.equal(r.of('scribe', 'begin').length, 2, r.out); assert.equal(r.of('scribe', 'settled').length, 1); assert.equal(r.code, 0);
});

test('too little to read: no session, until enough has come in', async (t) => {
  const r = await spendRun(t, { grants: rich, store: 2, pages: 1 });
  assert.equal(r.events.filter((e) => e.what === 'begin').length, 0, r.out); assert.match(r.out, /too little unread text/);
  // An agent whose grant is overdue goes all the same: without a settle there is no next one.
  const due = await spendRun(t, { grants: rich, store: 2, pages: 1, claims: Object.fromEntries([['scribe', 3], ['scout', 20]].map(([a, h]) => [a, { result: 'agent_spend_missing', at: new Date(START - 60_000).toISOString(), lastFundedAt: new Date(START - h * 3600_000).toISOString() }])) });
  assert.match(due.out, /scout: grant funded .* waiting 20\.\d h unspent/); assert.equal(due.of('scout', 'begin').length, 1, due.out); assert.equal(due.of('scribe', 'begin').length, 0);
  // Enough comes in while the run reads on: no waiting for the end of that reading.
  const slowly = await spendRun(t, { grants: rich, store: 175, page: 2 }); assert.ok(slowly.events.find((e) => e.what === 'begin').t < 10, slowly.out);
  // A source that takes its time does not hold the run.
  const slow = await spendRun(t, { grants: rich, store: 2, slowFrom: 0, speed: SLOW }); assert.equal(slow.events.filter((e) => e.what === 'begin').length, 0); assert.ok(slow.took < 30, `${slow.took}`);
  // High fees, then slow texts: what is left of this run is not worth an open.
  const late = await spendRun(t, { grants: { scribe: rich.scribe, scout: [[0, 1_572], [52, 100_000]] }, store: 325, pages: 0, slowFrom: 45, fees: [[0, 100], [45, 200], [57.5, 100]] });
  assert.equal(late.of('scout', 'begin').length, 0, late.out); assert.match(late.out, /scout: \d+ min into this run, too little left for a session/); assert.equal(late.of('scribe', 'settled').length, 1);
});

test('one agent alone, a look that signs nothing, and what lies on a shelf stays for the next session', async (t) => {
  const one = await spendRun(t, { grants: rich, args: ['--agent', 'scout'] });
  assert.equal(one.of('scout', 'settled').length, 1, one.out); assert.equal(one.of('scribe', 'begin').length, 0);
  const look = await spendRun(t, { grants: rich, args: ['--check'] });
  assert.deepEqual([...new Set(look.events.map((e) => e.what))], ['balance'], look.out); assert.equal(look.out.split('check only, nothing signed').length, 3); assert.ok(!fs.existsSync(path.join(look.local, 'work', 'scout')) && !fs.existsSync(path.join(look.local, 'lane-looks.json')));
  const next = await spendRun(t, { grants: rich, dir: one.home, after: 140 });
  assert.ok(next.of('scout', 'begin').length >= 2 && next.of('scribe', 'begin').length === 1, next.out); assert.equal(next.read.filter((id) => one.read.includes(id)).length, one.read.length, 'the first run\'s texts are in the list once');
});
});
