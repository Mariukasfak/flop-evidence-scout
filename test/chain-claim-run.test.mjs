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
  taken: [202, { success: false, status: 'pending', receipt: RECEIPT }, 3], slow: [202, { success: false, status: 'pending', receipt: RECEIPT }, 25], away: [429, 'error code: 1015', 3600], lost: [502, 'error code: 502'], failed: [502, { success: false, reason: 'transfer_failed', error: 'Transfer failed' }],
  reused: [409, { success: false, reason: 'nonce_reused', error: 'sign a nonce greater than 1798320119949' }], pending: [409, { success: false, reason: 'grant_pending', action: 'retry_later', retryAfterSeconds: 90 }], page404: [404, '<html>not here</html>'],
  lost60: [502, 'error code: 502', 60], later: [409, { success: false, reason: 'grant_pending', action: 'retry_later', retryAfterSeconds: 5400 }], number: [503, { reason: 503, error: 'busy' }], object: [503, { reason: { code: 7 }, action: 'retry_later' }], refused: [404, { success: false, error: 'receipt_unknown' }, 5400],
  form: [400, { success: false, reason: 'async_required', action: 'fix_request', error: 'Use the async lane' }],
  cooldown: [429, { success: false, reason: 'ip_cooldown', action: 'retry_later', retryAfterSeconds: 10, error: 'This IP funded recently' }, 10],
  spend: [403, { success: false, reason: 'agent_spend_missing', action: 'fix_request', error: 'Spend the last grant first' }],
};

/** One run: a copy of the program with the faucet's address, the clock, the keys and the pauses replaced. */
async function claimRun(t, { agent = 'scribe', before = null, chain = [], limits = 'o', health = 'x', posts = [], reads = [], rest = 'busy', capFree = null, paid = null, paidLater = null, foundAtLook = 1 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claim-run-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const stateFile = path.join(dir, 'data', 'local', 'flop-testnet-claim-state.json');
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  if (before) fs.writeFileSync(stateFile, JSON.stringify({ [agent]: before }));
  const state = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'))[agent];
  const sent = []; let chainLooks = 0; let limitLooks = 0; let healthLooks = 0; let looks = 0;
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (d) => { data += d; }).on('end', () => {
      const send = ([status, body, wait]) => { res.writeHead(status, { 'content-type': 'application/json', ...(wait ? { 'retry-after': String(wait) } : {}) }); res.end(typeof body === 'string' ? body : JSON.stringify(body)); };
      if (req.url === '/chain') return send({ x: [502, 'error code: 502'], l: [429, 'error code: 1015', 3600], m: [429, 'error code: 1015'] }[chain[chainLooks++]] ?? [200, { network: 'testnet', genesisHash: GENESIS, asyncClaims: true, ss58Format: 42 }]);
      if (req.url === '/health') {
        // One letter a look, the last one stays: o signs, h held, x not readable, d the gateway's 502, n a page that does not say, l "too many looks".
        const c = health[Math.min(healthLooks++, health.length - 1)]; if (c === 'x') return send([404, '<html>not here</html>']); if (c === 'd') return send([502, 'error code: 502']); if (c === 'l') return send([429, 'error code: 1015']);
        return send([200, { live: true, ready: c === 'o', dependencies: { signer: { ok: true }, ...(c === 'n' ? {} : { signing: c === 'h' ? { held: true, reason: 'fence', sinceSeconds: 3 } : { held: false } }) } }]);
      }
      if (req.url === '/limits') {
        // One letter a look: o open, c closed, x a page that cannot be read, l "too many looks" (h: for an hour), f the daily cap is
        // full until `capFree`; the last letter stays.
        const c = limits[Math.min(limitLooks++, limits.length - 1)]; if (c === 'x') return send([502, '<html>bad</html>']); if (c === 'l') return send([429, 'error code: 1015']); if (c === 'h') return send([429, 'error code: 1015', 3600]);
        if (c === 'f') return send([200, { faucet: { status: 'daily_cap_reached', dailyCap: { nextFreeAt: capFree } } }]);
        return send([200, { faucet: { status: 'open', balanceFlop: '1', pendingGrants: 5, agent: { claimPath: '/v1/testnet/agent-claims', queue: { waiting: c === 'o' ? 604 : 916, capacity: 2800, accepting: c === 'o' } } }, signingHeld: c !== 'o' }]);
      }
      if (req.url.endsWith('/status')) { const a = reads[looks++] ?? 'lost'; return send(ANSWERS[a]); }
      const b = JSON.parse(data); const name = posts[sent.length] ?? rest;
      sent.push({ name, nonce: b.nonce, plain: b.async !== true, saved: state().nonce, marks: { takenAt: state().takenAt, strikes: state().strikes } });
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
  // What the look at the chain finds; every look is counted.
  fs.writeFileSync(path.join(dir, 'grant-find.mjs'), `export const paidOnChain = async (address, fromMs, o) => { if (o.genesis !== '${GENESIS}') return { error: 'the chain of the claim was not named' }; console.log('chain asked for ' + address + ' from ' + new Date(fromMs).toISOString()); const later = ${JSON.stringify(paidLater)}; globalThis.asked = (globalThis.asked ?? 0) + 1; if (globalThis.asked < ${foundAtLook}) return null; if (later && Date.now() - fromMs < 9.9 * 60_000) return null; return later ? { ...later, at: new Date(fromMs + 284_000).toISOString() } : ${JSON.stringify(paid)}; };\n// A look given up that still waits: the program must end all the same.\nsetTimeout(() => {}, 60_000);\n`);
  const child = spawn(process.execPath, [path.join(dir, 'program.mjs'), '--agent', agent, '--max-posts', '56'], { cwd: dir });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
  const code = await new Promise((ok) => child.on('close', ok));
  const all = [out, ...fs.readdirSync(path.dirname(stateFile)).map((f) => fs.readFileSync(path.join(path.dirname(stateFile), f), 'utf8'))].join('\n');
  assert.ok(!all.includes(RECEIPT), 'the receipt is written nowhere');
  for (const p of sent) assert.equal(p.saved, p.nonce, 'the nonce is saved before it is sent');
  const journal = path.join(dir, 'data', 'local', 'flop-testnet-claim.jsonl'); const grants = fs.existsSync(journal) ? fs.readFileSync(journal, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.result === 'funded') : [];
  return { code, out, grants, sent, chainLooks, limitLooks, healthLooks, looks, state: fs.existsSync(stateFile) ? state() : null, minutes: Number(/^minutes ([\d.]+)$/m.exec(out)?.[1]), nonces: [...new Set(sent.map((p) => p.nonce))] };
}
const waitingSince = (hours, extra = {}) => ({ at: new Date(Date.now() - hours * 3600_000).toISOString(), nonce: '1798246869773', address: '5Made-up-scribe', result: 'sent', status: 503, txHash: null, reason: 'faucet_busy', queue: 'busy', doneAt: null, retryAt: null, ...extra });
const endsInTime = (r) => assert.ok(r.minutes < 58.2, `the run ends before the next one starts, not after ${r.minutes} minutes`);

test('claim run: busy, a gateway error, a dropped connection, a lost receipt, then paid: one nonce all the way', async (t) => {
  const r = await claimRun(t, { limits: 'occoxo', posts: ['busy', 'gateway', 'drop', 'taken', 'busy', 'taken'], reads: ['taken', 'lost', 'lost', 'lost', 'taken', 'paid'] });
  assert.equal(r.code, 0, r.out); assert.equal(r.state.result, 'funded'); assert.equal(r.state.amount, 100); assert.equal(r.state.txHash, TX);
  assert.deepEqual(r.sent.map((p) => p.name), ['busy', 'gateway', 'drop', 'taken', 'busy', 'taken']); assert.equal(r.nonces.length, 1);
  assert.ok(r.sent.every((p) => !p.plain), 'a new claim always goes in the usual form'); assert.match(r.out, /attempt 1: .*just opened after 16 s/);
});

const same = (r, ...pairs) => assert.deepEqual(r.sent.slice(1).map((p, i) => p.nonce === r.sent[i].nonce), pairs, r.sent.map((p) => `${p.name} ${p.nonce}`).join(', '));
const higher = (r) => { const n = [...new Set(r.sent.map((p) => Number(p.nonce)))]; assert.deepEqual(n, [...n].sort((a, b) => a - b), 'never back to an older nonce'); };

test('claim run: a claim whose receipt ended in 502 goes on under a higher nonce in the same run', async (t) => {
  // Taken in, seen pending once, then nothing but 502: over. The next request is a new one, ten seconds later.
  let r = await claimRun(t, { health: 'o', posts: ['busy', 'taken', 'busy', 'paid'], reads: ['taken', 'lost', 'lost', 'lost'] });
  assert.equal(r.state.result, 'funded', r.out); same(r, true, false, true); higher(r); assert.equal(r.looks, 4);
  assert.match(r.out, /over without a payment, a higher nonce again in 10 s/); assert.equal(r.state.nonce, r.sent[3].nonce); assert.equal(r.state.takenAt, undefined);
  // The looks that came back with 502 asked for a minute's pause (two wallets of network#4279 report one): it is kept.
  r = await claimRun(t, { health: 'o', posts: ['taken', 'paid'], reads: ['lost60', 'lost60', 'lost60'] }); same(r, false); assert.match(r.out, /a higher nonce again in 60 s/);
  // The new nonce starts with a clean sheet: its first bare 502 is not the old one's second.
  r = await claimRun(t, { health: 'o', posts: ['taken', 'lost', 'busy', 'paid'], reads: ['lost', 'lost', 'lost'] }); same(r, false, true, true); assert.deepEqual(r.sent[1].marks, { takenAt: undefined, strikes: undefined });
  // The faucet's own page is away as well: an outage. The claim is kept, as before.
  for (const health of ['od', 'ox']) { r = await claimRun(t, { health, posts: ['taken', 'paid'], reads: ['lost', 'lost', 'lost'] }); same(r, true); assert.equal(r.state.result, 'funded'); }
});

test('claim run: a bare 502 to a claim that had been taken in ends its nonce, also across the hours', async (t) => {
  // Scout, 2026-12-26 to 27: taken in at 01:14 UTC, then 44 times a bare 502 under the same nonce.
  let r = await claimRun(t, { health: 'o', before: waitingSince(2, { takenAt: '2026-12-26T01:14:00.000Z' }), posts: ['busy', 'lost', 'paid'] });
  assert.equal(r.sent[0].nonce, '1798246869773'); same(r, true, false); assert.equal(r.state.result, 'funded');
  // Not known to have been taken in: the first 502 may be a lost 202, the second one settles it. Both are counted across runs.
  r = await claimRun(t, { health: 'o', posts: ['lost', 'busy', 'lost', 'paid'] }); same(r, true, true, false);
  r = await claimRun(t, { health: 'o', before: waitingSince(2, { strikes: 1 }), posts: ['lost', 'paid'] }); same(r, false);
  r = await claimRun(t, { health: 'o', posts: ['lost'] }); assert.equal(r.state.strikes, 1); assert.equal(r.nonces.length, 1); assert.equal(r.state.reason, 'faucet_busy'); endsInTime(r);
  // Taken in, the look at the receipt refused, then busy to the end of the hour: the next run knows it was taken in.
  r = await claimRun(t, { health: 'o', posts: ['taken'], reads: ['page404'] }); assert.ok(Date.parse(r.state.takenAt) >= Date.parse(r.state.at)); assert.equal(r.nonces.length, 1); assert.ok(r.sent.length > 50); endsInTime(r);
  // Both are in the file before the next request goes out: a run may be cut off at any time.
  r = await claimRun(t, { health: 'o', posts: ['lost', 'taken', 'busy', 'paid'], reads: ['page404'] }); same(r, true, true, true);
  assert.deepEqual(r.sent.map((p) => [p.marks.strikes, Boolean(p.marks.takenAt)]), [[undefined, false], [1, false], [undefined, true], [undefined, true]]);
  // One silent page more or less does not decide it.
  r = await claimRun(t, { health: 'oxo', before: waitingSince(2, { takenAt: '2026-12-26T01:14:00.000Z' }), posts: ['lost', 'paid'] }); same(r, false);
  // Taken in by the older form (no receipt to follow) counts as well, and the new number is not twelve hours old: no older form for it.
  r = await claimRun(t, { health: 'o', before: waitingSince(14), posts: ['busy', 'taken', 'lost'] }); assert.deepEqual(r.sent.slice(0, 4).map((p) => p.plain), [false, true, false, false]);
  assert.equal(r.nonces.length, 2); assert.equal(r.sent[2].nonce, r.nonces[0]); assert.equal(r.sent[3].nonce, r.nonces[1]); assert.ok(r.sent.slice(3).every((p) => !p.plain)); endsInTime(r);
  // An outage says nothing, however often.
  r = await claimRun(t, { health: 'od', before: waitingSince(2, { takenAt: '2026-12-26T01:14:00.000Z' }), rest: 'lost' }); assert.equal(r.nonces.length, 1); assert.equal(r.state.reason, null); endsInTime(r);
  // The hour ends on such an answer: the state says so, and the next run signs a higher nonce at once.
  r = await claimRun(t, { health: 'o', before: waitingSince(2, { takenAt: '2026-12-26T01:14:00.000Z' }), limits: 'fo', capFree: new Date(Date.now() + 55.2 * 60_000).toISOString(), posts: ['lost'] });
  assert.equal(r.sent.length, 1, r.out); assert.equal(r.state.result, 'sent'); assert.equal(r.state.reason, 'gone_502'); assert.equal(r.state.nonce, '1798246869773'); assert.match(r.out, /the next run signs a higher one/); endsInTime(r);
  // When the hour is over already, a silent page is not asked a second time: the run has to end.
  const late = await claimRun(t, { health: 'x', limits: 'fo', capFree: new Date(Date.now() + 55.2 * 60_000).toISOString(), posts: ['taken'], reads: ['slow', 'slow', 'lost', 'lost', 'lost'] });
  assert.equal(late.sent.length, 1, late.out); assert.equal(late.healthLooks, 2, late.out); assert.equal(late.state.reason, null); endsInTime(late);
  const next = await claimRun(t, { health: 'o', before: { ...r.state, retryAt: null }, posts: ['paid'] }); assert.ok(Number(next.sent[0].nonce) > 1798246869773); assert.equal(next.state.result, 'funded');
  assert.deepEqual(next.sent[0].marks, { takenAt: undefined, strikes: undefined }, 'nothing of the old number goes over to the new one'); assert.ok(Date.parse(next.state.at) > Date.parse(r.state.at) + 3600_000);
});

test('claim run: transfer_failed and nonce_reused sign a higher nonce in the same run, grant_pending keeps it', async (t) => {
  for (const [name, kept] of [['failed', false], ['reused', false], ['pending', true]]) {
    const r = await claimRun(t, { health: 'o', posts: ['busy', name, 'paid'] });
    same(r, true, kept); higher(r); assert.equal(r.state.result, 'funded', `${name}: ${r.out}`);
    // Even when the hour ends on it nobody rests for a day.
    const last = await claimRun(t, { health: 'o', rest: name }); assert.equal(last.state.result, 'sent'); assert.equal(last.state.doneAt, null); endsInTime(last);
  }
  // A pause longer than the hour goes over into the next run, whoever named it: the claim or a refused look at its receipt.
  for (const how of [{ posts: ['later'] }, { posts: ['taken'], reads: ['refused'] }]) {
    const r = await claimRun(t, { health: 'o', ...how }); assert.equal(r.sent.length, 1, r.out); assert.equal(r.state.result, 'sent'); assert.ok(Date.parse(r.state.retryAt) > Date.now() + 5300_000, String(r.state.retryAt));
    const next = await claimRun(t, { health: 'o', before: r.state }); assert.equal(next.sent.length, 0, next.out);
  }
  // A reason that is no text does not stop the program.
  const odd = await claimRun(t, { health: 'o', posts: ['number', 'object', 'paid'] }); assert.equal(odd.state.result, 'funded', odd.out); assert.equal(odd.nonces.length, 1);
});

test('claim run: the opening is seen on /health within seconds; /limits only stands in', async (t) => {
  let r = await claimRun(t, { health: 'ohhhhohho', limits: 'oc', posts: ['busy', 'busy', 'paid'] });
  assert.equal(r.state.result, 'funded'); assert.match(r.out, /attempt 2: .*just opened after 12 s/); assert.match(r.out, /attempt 1: .*, open\]/); assert.equal(r.limitLooks, 1, 'the late page is not asked');
  // A page that does not say whether signing is held: the other one is asked, at its own pace.
  r = await claimRun(t, { health: 'n', limits: 'occo', posts: ['paid'] }); assert.equal(r.state.result, 'funded'); assert.equal(r.healthLooks, 3); assert.equal(r.limitLooks, 4);
  // Too many looks: neither page is asked for five minutes, the tries go on.
  r = await claimRun(t, { health: 'l' }); assert.ok(r.healthLooks >= 9 && r.healthLooks <= 12, String(r.healthLooks)); assert.equal(r.limitLooks, 1); assert.ok(r.sent.length > 100); endsInTime(r);
  // Held for ever: ten minutes a try, looked at every three seconds only for the first minute and a half.
  r = await claimRun(t, { health: 'h' }); assert.ok(r.sent.length >= 4 && r.sent.length < 8, String(r.sent.length)); assert.ok(r.healthLooks < 100 * r.sent.length, String(r.healthLooks)); endsInTime(r);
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

test('claim run: a claim that was paid after its run had ended is found on the chain, with the time of the payment (2026-12-28)', async (t) => {
  // Scribe: taken in at 04:52:51, the run over while the receipt said "pending", 100 FLOP at 04:57:35, then asked for again for hours.
  const paidAt = new Date(Date.now() - 3 * 3600_000).toISOString(); const takenAt = new Date(Date.now() - 3 * 3600_000 - 284_000).toISOString();
  const before = waitingSince(3.1, { takenAt, status: 202, reason: null, queue: null, lastFundedAt: '2026-12-26T14:11:26.589Z' });
  const paid = { block: 2092544, at: paidAt, amount: 100, txHash: TX };
  let r = await claimRun(t, { before, paid });
  assert.equal(r.code, 0, r.out); assert.equal(r.sent.length, 0, 'a paid number is not sent again'); assert.match(r.out, /was paid: 100 FLOP/); assert.match(r.out, new RegExp(`from ${takenAt}`));
  assert.equal(r.state.result, 'funded'); assert.equal(r.state.doneAt, paidAt); assert.equal(r.state.lastFundedAt, paidAt); assert.equal(r.state.amount, 100); assert.equal(r.state.takenAt, undefined);
  assert.equal(r.grants.length, 1); assert.equal(r.grants[0].at, paidAt, 'the refill counts from the payment, not from the look'); assert.equal(r.grants[0].amount, 100);
  // No payment, or a chain that cannot be asked: the claim goes on as before.
  for (const none of [null, { error: 'no answer in 240 s' }]) { r = await claimRun(t, { before, paid: none, posts: ['busy', 'paid'] }); assert.equal(r.nonces[0], before.nonce); assert.equal(r.nonces.length, 1); assert.equal(r.sent.length, 2); assert.equal(r.state.result, 'funded'); }
  // Taken in a moment ago: the payment has its ten minutes first.
  r = await claimRun(t, { before: { ...before, takenAt: new Date().toISOString() } }); assert.ok(r.out.indexOf('chain asked') > r.out.indexOf('attempt 15:'), r.out);
  // Never taken in, or already paid: the chain is not asked.
  for (const b of [waitingSince(2), { ...before, result: 'funded', doneAt: paidAt }]) { r = await claimRun(t, { before: b, paid }); assert.doesNotMatch(r.out, /chain asked/); }
});

test('claim run: ten minutes after a 202 the chain is asked in the same run, also when a higher nonce is out (2026-12-28)', async (t) => {
  const later = { block: 9, amount: 100, txHash: TX };
  // The receipt ended in 502, a higher nonce went out, and the first claim was paid after all.
  let r = await claimRun(t, { health: 'o', posts: ['taken'], reads: ['lost', 'lost', 'lost'], paidLater: later });
  assert.equal(r.state.result, 'funded', r.out); assert.equal(r.grants.length, 1); assert.equal(r.grants[0].at, r.state.doneAt); assert.ok(r.minutes < 20, `${r.minutes} minutes`); assert.equal((r.out.match(/chain asked/g) ?? []).length, 1);
  // Not paid: asked once, and the claim goes on to the end of the hour.
  r = await claimRun(t, { health: 'o', posts: ['taken'], reads: ['lost', 'lost', 'lost'] });
  assert.equal(r.state.result, 'sent'); assert.equal((r.out.match(/chain asked/g) ?? []).length, 1); assert.equal(r.state.look, undefined); endsInTime(r);
  // A chain that cannot be asked: again every ten minutes, and the next run knows of it.
  r = await claimRun(t, { health: 'o', posts: ['taken'], reads: ['lost', 'lost', 'lost'], paid: { error: 'away' } });
  const looks = (r.out.match(/chain asked/g) ?? []).length; assert.ok(looks >= 3 && looks <= 6, `${looks} looks`); assert.ok(r.state.look.from); endsInTime(r);
  // The higher nonce is refused because the first one was paid: the next run finds the payment behind the refusal.
  r = await claimRun(t, { health: 'o', posts: ['taken', 'spend'], reads: ['lost', 'lost', 'lost'] }); assert.equal(r.state.result, 'refused'); assert.ok(r.state.look.from);
  const from = new Date(Date.now() - 3600_000).toISOString();
  r = await claimRun(t, { before: { ...r.state, look: { from, to: from } }, paidLater: later }); assert.equal(r.state.result, 'funded', r.out); assert.equal(r.sent.length, 0);
  // No payment behind it: looked up once, and the refusal stands. A long trouble with the nodes: only its last half hour is read.
  const refused = { ...waitingSince(1), result: 'refused', reason: 'agent_spend_missing', doneAt: from, lastFundedAt: '2026-12-26T14:11:26.589Z', look: { from: '2026-12-20T00:00:00.000Z', to: from } };
  r = await claimRun(t, { before: refused }); assert.equal(r.state.result, 'refused'); assert.equal(r.state.look, undefined); assert.equal(r.state.lastFundedAt, refused.lastFundedAt); assert.equal(r.sent.length, 0);
  assert.match(r.out, new RegExp(`from ${new Date(Date.parse(from) - 20 * 60_000).toISOString()}`));
  // The faucet's own 200 comes hours after the payment: the time of the payment counts.
  const paidAt = new Date(Date.now() - 2 * 3600_000).toISOString(); const takenAt = new Date(Date.now() - 2 * 3600_000 - 284_000).toISOString();
  r = await claimRun(t, { before: waitingSince(2.2, { takenAt }), paid: { error: 'away' }, posts: ['paid'] }); assert.equal(r.state.result, 'funded'); assert.notEqual(r.state.doneAt, paidAt); assert.equal(r.state.look, undefined);
  // The look at the start of the run saw no payment (a node behind the others): the faucet's 200 says there is one, so it is looked for once more.
  r = await claimRun(t, { before: waitingSince(2.2, { takenAt }), paid: { block: 7, at: paidAt, amount: 100, txHash: TX }, foundAtLook: 2, posts: ['busy', 'paid'] });
  assert.equal((r.out.match(/chain asked/g) ?? []).length, 2, r.out); assert.equal(r.state.doneAt, paidAt); assert.equal(r.state.lastFundedAt, paidAt); assert.deepEqual(r.grants.map((g) => g.at), [paidAt]);
  // Another payment than the one the faucet names now is not its time.
  r = await claimRun(t, { before: waitingSince(2.2, { takenAt }), paid: { block: 7, at: paidAt, amount: 100, txHash: `0x${'34'.repeat(32)}` }, foundAtLook: 2, posts: ['busy', 'paid'] }); assert.equal(r.state.result, 'funded'); assert.notEqual(r.state.doneAt, paidAt);
});
