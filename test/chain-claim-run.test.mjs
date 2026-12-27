// The claim program itself (chain/testnet-agent-claim.mjs), run whole against a made-up faucet on this computer:
// no keys, nothing leaves the machine, and every pause passes at once on a clock of its own. The tests of
// faucet-lib.mjs cannot see the loop around it: which nonce goes out, what is saved before, when the run ends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CHAIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'chain');
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const RECEIPT = `0x${'ab'.repeat(16)}`;
const TX = `0x${'12'.repeat(32)}`;
const EDGE = { success: false, reason: 'faucet_busy', action: 'retry_later', retryAfterSeconds: 25, queue: 'busy', error: 'Claim capacity full. This attempt was not forwarded.' };
const FULL = { success: false, reason: 'faucet_busy', error: 'The claim queue is full. This attempt did not reach the faucet.' };
const PAID = { success: true, amount: 100, txHash: TX, status: 'finalized' };
// What the made-up faucet answers to a POST or to a look at the receipt: [status, body, Retry-After].
const ANSWERS = {
  busy: [503, EDGE, 25], full: [503, FULL], gateway: [524, 'error code: 524'], limited: [429, 'error code: 1015'], paid: [200, PAID],
  taken: [202, { success: false, status: 'pending', receipt: RECEIPT }, 3], slow: [202, { success: false, status: 'pending', receipt: RECEIPT }, 25], away: [429, 'error code: 1015', 3600], lost: [502, 'error code: 502'], page404: [404, '<html>not here</html>'],
  form: [400, { success: false, reason: 'async_required', action: 'fix_request', error: 'Use the async lane' }],
  cooldown: [429, { success: false, reason: 'ip_cooldown', action: 'retry_later', retryAfterSeconds: 10, error: 'This IP funded recently' }, 10],
  spend: [403, { success: false, reason: 'agent_spend_missing', action: 'fix_request', error: 'Spend the last grant first' }],
};

/** One run: a copy of the program with the faucet's address, the clock, the keys and the pauses replaced. */
async function claimRun(t, { agent = 'scribe', before = null, chain = [], limits = 'o', posts = [], reads = [], rest = 'busy', capFree = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'data', 'local', 'flop-testnet-claim-state.json');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  if (before) fs.writeFileSync(stateFile, JSON.stringify({ [agent]: before }));
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))[agent];
  const sent = []; let chainLooks = 0; let limitLooks = 0; let looks = 0;
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => { data += d; }).on('end', () => {
      const send = ([status, body, wait]) => { res.writeHead(status, { 'content-type': 'application/json', ...(wait ? { 'retry-after': String(wait) } : {}) }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
      if (req.url === '/chain') return send({ x: [502, 'error code: 502'], l: [429, 'error code: 1015', 3600], m: [429, 'error code: 1015'] }[chain[chainLooks++]] ?? [200, { network: 'testnet', genesisHash: GENESIS, asyncClaims: true, ss58Format: 42 }]);
      if (req.url === '/limits') {
        // One letter a look: o open, c closed, x a page that cannot be read, l "too many looks" (h: for an hour), f the daily cap is
        // full until `capFree`; the last letter stays.
        const c = limits[Math.min(limitLooks++, limits.length - 1)]; if (c === 'x') return send([502, '<html>bad</html>']); if (c === 'l') return send([429, 'error code: 1015']); if (c === 'h') return send([429, 'error code: 1015', 3600]);
        if (c === 'f') return send([200, { faucet: { status: 'daily_cap_reached', dailyCap: { nextFreeAt: capFree } } }]);
        return send([200, { faucet: { status: 'open', balanceFlop: '1', pendingGrants: 5, agent: { claimPath: '/v1/testnet/agent-claims', queue: { waiting: c === 'o' ? 604 : 916, capacity: 2800, accepting: c === 'o' } } }, signingHeld: c !== 'o' }]);
      }
      if (req.url.endsWith('/status')) { const a = reads[looks++] ?? 'lost'; return send(ANSWERS[a]); }
      const b = JSON.parse(data); const name = posts[sent.length] ?? rest;
      sent.push({ name, nonce: b.nonce, plain: b.async !== true, saved: state().nonce });
      return name === 'drop' ? req.socket.destroy() : send(ANSWERS[name]);
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  t.after(() => { server.closeAllConnections(); server.close(); });

  let s = fs.readFileSync(path.join(CHAIN, 'testnet-agent-claim.mjs'), 'utf8').replace(/\r\n/g, '\n');
  const swap = (a, b) => { assert.equal(s.split(a).length, 2, `the program no longer says this once: ${a}`); s = s.replace(a, () => b); };
  swap("const FAUCET = 'https://faucet.flop.network';", `const FAUCET = 'http://127.0.0.1:${server.address().port}';`);
  swap('const sleep = (ms) => new Promise((r) => setTimeout(r, ms));', 'const sleep = (ms) => { globalThis.skew += ms; return new Promise((r) => setImmediate(r)); };');
  swap("const { u8aToHex, stringToU8a } = await import('@polkadot/util');", "const u8aToHex = (x) => `0x${Buffer.from(x).toString('hex')}`; const stringToU8a = (x) => new TextEncoder().encode(x);");
  swap('postAgentClaim({ url:', 'postAgentClaim({ sleepFn: sleep, url:');
  fs.writeFileSync(path.join(dir, 'program.mjs'), s.replace(/^#!.*\n/, "import './clock.mjs';\n"));
  fs.copyFileSync(path.join(CHAIN, 'faucet-lib.mjs'), path.join(dir, 'faucet-lib.mjs'));
  fs.writeFileSync(path.join(dir, 'clock.mjs'), `const Real = Date; globalThis.skew = 0; const start = Real.now();
globalThis.Date = class extends Real { constructor(...a) { if (a.length) super(...a); else super(Real.now() + globalThis.skew); } static now() { return Real.now() + globalThis.skew; } };
process.on('exit', () => console.log('minutes ' + ((Date.now() - start) / 60000).toFixed(1)));\n`);
  fs.writeFileSync(path.join(dir, 'net.mjs'), `import fs from 'node:fs'; import path from 'node:path';
export const DATA = ${JSON.stringify(dir)}; export const opt = (a, n, d) => { const i = a.indexOf('--' + n); return i >= 0 ? a[i + 1] : d; };
export async function getJson(url) { const r = await fetch(url); const text = await r.text(); let body; try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; } return { status: r.status, body }; }
export const agentSigner = async (a) => ({ address: '5Made-up-' + a, sign: (m) => Uint8Array.from(m.slice(0, 64)) });
export const logLine = (f, o) => fs.appendFileSync(path.join(DATA, 'data', 'local', f), JSON.stringify({ at: new Date().toISOString(), ...o }) + '\\n');\n`);
  const child = spawn(process.execPath, [path.join(dir, 'program.mjs'), '--agent', agent, '--max-posts', '56'], { cwd: dir });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((ok) => child.on('close', ok));
  const all = [out, ...fs.readdirSync(path.dirname(stateFile)).map((f) => fs.readFileSync(path.join(path.dirname(stateFile), f), 'utf8'))].join('\n');
  assert.ok(!all.includes(RECEIPT), 'the receipt is written nowhere');
  for (const p of sent) assert.equal(p.saved, p.nonce, 'the nonce is saved before it is sent');
  return { code, out, sent, chainLooks, limitLooks, looks, state: fs.existsSync(stateFile) ? state() : null, minutes: Number(/^minutes ([\d.]+)$/m.exec(out)?.[1]), nonces: [...new Set(sent.map((p) => p.nonce))] };
}
const waitingSince = (hours, extra = {}) => ({ at: new Date(Date.now() - hours * 3600_000).toISOString(), nonce: '1798246869773', address: '5Made-up-scribe', result: 'sent', status: 503, txHash: null, reason: 'faucet_busy', queue: 'busy', doneAt: null, retryAt: null, ...extra });
const endsInTime = (r) => assert.ok(r.minutes < 58.2, `the run ends before the next one starts, not after ${r.minutes} minutes`);

test('claim run: busy, a gateway error, a dropped connection, a lost receipt, then paid: one nonce all the way', async (t) => {
  const r = await claimRun(t, { limits: 'occoxo', posts: ['busy', 'gateway', 'drop', 'taken', 'busy', 'taken'], reads: ['taken', 'lost', 'lost', 'lost', 'taken', 'paid'] });
  assert.equal(r.code, 0, r.out); assert.equal(r.state.result, 'funded'); assert.equal(r.state.amount, 100); assert.equal(r.state.txHash, TX);
  assert.deepEqual(r.sent.map((p) => p.name), ['busy', 'gateway', 'drop', 'taken', 'busy', 'taken']); assert.equal(r.nonces.length, 1);
  assert.ok(r.sent.every((p) => !p.plain), 'a new claim always goes in the usual form'); assert.match(r.out, /attempt 1: .*just opened after 16 s/);
});

test('claim run: a 4xx to the older form neither ends the hour nor turns an old claim down', async (t) => {
  const before = waitingSince(31);
  let r = await claimRun(t, { before, posts: ['busy', 'form', 'busy', 'form', 'paid'] });
  assert.deepEqual(r.sent.map((p) => p.plain), [false, true, false, true, false]); assert.deepEqual(r.nonces, [before.nonce]); assert.equal(r.state.result, 'funded');
  // The hour may end on such an answer as well: the claim stays open under its nonce.
  for (const rest of ['form', 'page404']) {
    r = await claimRun(t, { before, posts: Array.from({ length: 400 }, (_, i) => (i % 2 ? rest : 'busy')) });
    assert.equal(r.state.result, 'sent'); assert.equal(r.state.nonce, before.nonce); assert.equal(r.state.doneAt, null); assert.equal(r.state.at, before.at); assert.ok(r.sent.length > 50); endsInTime(r);
  }
  // Younger than twelve hours: the usual form only.
  r = await claimRun(t, { before: waitingSince(11) }); assert.ok(r.sent.every((p) => !p.plain)); assert.deepEqual(r.nonces, [before.nonce]); endsInTime(r);
});

test('claim run: a refusal that names no waiting place signs a higher nonce, saved before it goes out', async (t) => {
  const r = await claimRun(t, { before: waitingSince(2), posts: ['full', 'busy', 'full', 'paid'] });
  assert.equal(r.state.result, 'funded'); const n = r.sent.map((p) => Number(p.nonce));
  assert.ok(n[0] < n[1] && n[1] === n[2] && n[2] < n[3], n.join(' ')); assert.equal(r.state.nonce, String(n[3]));
});

test('claim run: a refusal with a name ends the run and rests; a bare 404 page keeps the claim for the next hour', async (t) => {
  let r = await claimRun(t, { posts: ['busy', 'spend'], rest: 'paid' });
  assert.equal(r.sent.length, 2); assert.equal(r.state.result, 'refused'); assert.equal(r.state.reason, 'agent_spend_missing'); assert.ok(r.state.doneAt);
  r = await claimRun(t, { before: waitingSince(2), posts: ['page404'], rest: 'paid' });
  assert.equal(r.sent.length, 1); assert.equal(r.state.result, 'sent'); assert.equal(r.state.nonce, '1798246869773'); assert.equal(r.state.doneAt, null); assert.match(r.out, /ATTENTION/);
});

test('claim run: the hour ends in time whatever the faucet does, and one bad page does not cost it', async (t) => {
  let r = await claimRun(t, { limits: 'oc' }); // the queue never opens
  endsInTime(r); assert.ok(r.sent.length >= 4 && r.sent.length < 8, `one try in ten minutes: ${r.sent.length}`); assert.match(r.out, /still closed after \d+ s/); assert.equal(r.state.result, 'sent');
  r = await claimRun(t, { limits: 'ox' }); // the page cannot be read: the tries go on without it
  endsInTime(r); assert.ok(r.sent.length > 30, String(r.sent.length));
  r = await claimRun(t, { rest: 'taken', reads: Array(9999).fill('taken') }); // taken in every time, and "pending" for ever
  endsInTime(r); assert.ok(r.minutes > 50); assert.equal(r.state.result, 'sent'); assert.equal(r.nonces.length, 1);
  r = await claimRun(t, { chain: Array(9).fill('x'), limits: `${'x'.repeat(9)}o`, posts: ['paid'] }); // nine silent minutes at the start
  assert.equal(r.state?.result, 'funded', r.out); assert.ok(r.minutes > 7);
  r = await claimRun(t, { chain: Array(9).fill('x') }); // those minutes come off the hour, not on top of it
  assert.ok(r.sent.length > 50); endsInTime(r);
  r = await claimRun(t, { chain: Array(999).fill('x') }); // silent all hour: nothing sent
  assert.equal(r.code, 2); assert.equal(r.sent.length, 0); endsInTime(r);
});

test("claim run: the gateway's own limit costs five minutes and ten seconds between two grants a minute, not the hour", async (t) => {
  let r = await claimRun(t, { posts: ['limited', 'paid'] });
  assert.equal(r.state.result, 'funded'); assert.ok(r.minutes >= 5 && r.minutes < 7, String(r.minutes)); assert.equal(r.nonces.length, 1);
  r = await claimRun(t, { posts: ['cooldown', 'paid'] });
  assert.equal(r.state.result, 'funded'); assert.ok(r.minutes >= 1 && r.minutes < 2, String(r.minutes)); assert.equal(r.nonces.length, 1);
});

test('claim run: a page or a receipt that asks for an hour of peace gets it, now and in the next run', async (t) => {
  let r = await claimRun(t, { chain: ['l'], posts: ['paid'] }); // /chain: 429, Retry-After an hour
  assert.equal(r.code, 2); assert.equal(r.chainLooks, 1); assert.equal(r.sent.length, 0);
  r = await claimRun(t, { limits: 'h', posts: ['paid'] }); assert.equal(r.code, 2); assert.equal(r.limitLooks, 1); assert.equal(r.sent.length, 0);
  r = await claimRun(t, { chain: ['m', 'm'], posts: ['paid'] }); // without a time: five minutes each
  assert.equal(r.state.result, 'funded'); assert.ok(r.minutes >= 10 && r.minutes < 11, String(r.minutes));
  r = await claimRun(t, { limits: 'ol' }); // /limits: the tries go on at their own pace, the page is asked every five minutes
  assert.ok(r.sent.length > 100 && r.limitLooks < 15, `${r.sent.length} tries, ${r.limitLooks} looks`); endsInTime(r);
  r = await claimRun(t, { posts: ['taken'], reads: ['away'] });
  assert.equal(r.sent.length, 1); assert.equal(r.looks, 1); assert.equal(r.state.result, 'sent'); const left = (Date.parse(r.state.retryAt) - Date.now()) / 60_000; assert.ok(left > 58 && left < 61, String(left));
});

test('claim run: late in the hour a freed daily cap is still used, and a claim taken in is watched to the end', async (t) => {
  for (const minute of [50, 54.95, 55.7]) {
    const r = await claimRun(t, { limits: 'fo', capFree: new Date(Date.now() + minute * 60_000).toISOString(), posts: ['paid'] });
    assert.equal(r.state?.result, 'funded', r.out); assert.ok(r.minutes > minute); endsInTime(r);
  }
  // Freed late and the page unreadable after it, or a cap that never frees: the hour is over, nothing is sent.
  for (const limits of ['fxxxxo', 'fxxxxxxxxxo', 'f']) {
    const late = await claimRun(t, { limits, capFree: new Date(Date.now() + 54.5 * 60_000).toISOString(), posts: ['paid'] });
    assert.equal(late.code, 2, limits); assert.equal(late.sent.length, 0); endsInTime(late);
  }
  // Taken in at the end and paid two and a half minutes later, past the 56th minute: a last look still sees it.
  const r = await claimRun(t, { limits: 'fo', capFree: new Date(Date.now() + 54.5 * 60_000).toISOString(), posts: ['taken'], reads: [...Array(6).fill('slow'), 'paid'] });
  assert.equal(r.state?.result, 'funded', r.out); assert.ok(r.minutes > 57, String(r.minutes)); endsInTime(r);
});
