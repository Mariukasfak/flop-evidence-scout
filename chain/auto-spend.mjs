#!/usr/bin/env node
/**
 * Hourly unattended spend of the agents' faucet grants on FLOP Testnet (mini PC task
 * FLOP-auto-spend, C:/FlopChain/auto-spend.ps1, log C:/FlopChain/auto-spend.log).
 *
 *   node auto-spend.mjs [--agent scout|scribe] [--check] [--reviewed]
 *
 * --reviewed (only with --agent): a person found and fixed the cause of the day's failures, so
 * both daily failure counts (spend-lib reviewedPolicy) are lifted for this one run; the in-flight
 * and post-failure pause checks stay.
 *
 * For each agent (Scribe, then Scout): when its free balance leaves at least 0.6 FLOP above
 * the 0.3 FLOP fee reserve and spend-lib's gate is clear (no session in flight, under two
 * failures a day, a pause after a failure), take the miner on tensormesh's list
 * (flop.tensornet.app/api/miners, operator invites outside buyers in flop-labs/network#1884)
 * where a FLOP settles the most work (spend-lib bestLanes; not one that failed us in 24 h) and run one
 * direct-session.mjs --scored session there with its smallest escrow: on the offer it signs when asked
 * (laneByOffer), or without one at the price it lists for that (plainTerms, since 2026-12-24).
 * The reserve follows the chain fee multiplier (spend-lib feePlan: our own
 * open and refund fees scale with it since runtime 1014047), and above its ceiling nothing is
 * signed. direct-session.mjs logs the result to data/local/flop-direct-sessions.jsonl, which is
 * also the gate's memory.
 *
 * Since 2026-12-22 a session carries as many turns as its miner allows (multi-turn.mjs) that
 * read public issue trackers, each text once (work-queue.mjs, fetched here by issue-feed.mjs), and
 * since 2026-12-26 lasts as long as its miner and the Windows task allow (spend-lib runTimes): the
 * run asks the task for its own time limit, and no session starts that could not end inside it.
 *
 * Since 2026-12-28 both agents work side by side in a run, a lane for each: one session after the other
 * uses about 90 FLOP a day, two full grants bring 200. The sessions are processes of their own (runBeside),
 * their texts come from two shelves (work-queue.mjs), and the run goes on fetching texts meanwhile. The
 * second session opens once the first has its first answer: a way that just broke still costs one open, and
 * the two never reach for the same last place.
 *
 * Offers or not: on 2026-12-23 tensormesh's miners acknowledged none of our 17 force opens of 4 FLOP, and
 * an unanswered one costs 1.57 FLOP and 17 minutes, so offers were the only way. On 12-24 their list
 * named a price for an open without an offer, 7.2 FLOP for 60 answers where an offer sells 20 for 6.4 to
 * 13.5, and the 458 channels others had opened at it were all acknowledged. Two of ours that are not
 * stop that way for some hours (plainRefusals). An open on an offer costs 1.11 FLOP at 100x, this one 0.79.
 *
 * Testnet only: refuses unless the network file is testnet with the pinned genesis.
 * Never prints keys. --check reads balances and the picker and signs nothing.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { networkConfig, connect, agentSigner, getJson, DATA, flop, opt } from './net.mjs';
import { randomBytes } from 'node:crypto';
import { workQueue, shelfOf, stock, refill } from './work-queue.mjs';
import { feedMore, githubGet } from './issue-feed.mjs';
import { sessionLoad } from './multi-turn.mjs';
import { readKept, writeKept } from './kept-json.mjs';
import { spentSince } from './faucet-lib.mjs';
import { deepRooms } from './deep-rooms.mjs';
import { deepMiners, deepLanes, deepRests, operatorHome, refillCap, readJournal, escrowMilli, spendGate, avoidMiners, lastResortAvoid, lastResortPick, checkOfferPick, listCandidates, bestLanes, laneByOffer, laneName, promiseKept, severalKept, plainRefusals, settlesEarly, grantSoon, provenMiners, minerRecords, checkFallback, FALLBACK_MINERS, usualLane, recentLane, lanePatience, worthOpening, probeEscrow, sizeSession, sessionTokens, feePlan, grantOverdue, agentOrder, buildPrompt, reviewedPolicy, overdueGatePolicy, killedSessionRow, refundCandidates, dearLooks, reconcileVerdict, growthPolicy, neverOpened, neverServed, nothingSubmitted, fastFail, sessionCeiling, refundHold, openedId, cutOffRow, runMinutes, runTimes, SPEND_POLICY } from './spend-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
// 14b first: about twice the G_n of 8b per session (2026-12-10: 111,021 for 3.947 FLOP vs
// 55-61k for 2 FLOP on 8b), and under min(escrow, G_n x price) more G_n can only help.
const MODELS = ['qwen/qwen3-14b', 'qwen/qwen3-8b'];
const MAILBOX = 'https://mailbox.testnet.flop.network/api/session-offers';
// tensormesh's own offer index (its homepage: "Connect a buyer client: FLOP_INDEXER_URL=https://flop.tensornet.app",
// "Request a fresh offer only when ready to open one"). 2026-12-17 08:08 UTC edge-06 opened on a
// mailbox copy of its offer answered /session/ack 401 unauthorized; tensormesh edges open on its own.
const TM_HOME = await operatorHome((u) => getJson(u, 20_000));
const PICK = `${TM_HOME}/api/pick`;
const TM_OFFERS = `${TM_HOME}/api/session-offers`;
const MINERS = `${TM_HOME}/api/miners`;
const args = process.argv.slice(2);
const check = args.includes('--check');
const only = opt(args, 'agent', null);
const reviewed = args.includes('--reviewed');
if (reviewed && !only) { console.log('--reviewed needs --agent'); process.exit(2); }
const agents = only ? [only] : ['scribe', 'scout'];
if (agents.some((a) => !['scout', 'scribe'].includes(a))) { console.log('agent must be scout or scribe'); process.exit(2); }

const cfg = networkConfig();
if (cfg.network !== 'testnet' || cfg.genesis !== GENESIS) { console.log(`network file is ${cfg.network} ${cfg.genesis?.slice(0, 10)}…, not the pinned testnet: set FLOP_NETWORK_FILE; nothing signed`); process.exit(2); }

const RUN_STARTED = Date.now();
// What a run and a session may take. FLOP_RUN_MINUTES overrides what the task itself says.
const taskXml = () => spawnSync('schtasks', ['/query', '/tn', 'FLOP-auto-spend', '/xml'], { encoding: 'utf8', timeout: 20_000, windowsHide: true }).stdout;
const { runMs: RUN_MS, killMs: SESSION_KILL_MS, startMs: START_MS, lockMs: LOCK_MS } = runTimes(Number(process.env.FLOP_RUN_MINUTES) || runMinutes(taskXml()));
const lockFile = path.join(DATA, 'data/local', 'auto-spend.lock');
// After a restart of the computer nobody holds the lock any more, whatever its age, also when another program has its number now.
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
let orphans = false; // the run before this one died, and Windows ends its sessions with it
let open = {}; // sessions without a result whose channel the chain could not be asked for: { agent: { at: its start, since: the first look that failed } }
for (let look = 1; look <= 2; look++) {
  let text; try { text = fs.readFileSync(lockFile, 'utf8'); } catch { break; /* no lock */ }
  let held; try { held = JSON.parse(text); } catch { held = null; }
  // Being written at this moment, or cut off in the middle of it.
  if (!held && look === 1) { await new Promise((ok) => setTimeout(ok, 2_000)); continue; }
  if (held?.open) { open = held.open; break; } // left by a run that ended, nobody holds it
  orphans = !held || !alive(held.pid) || os.uptime() < held.up;
  if (orphans) open = held?.left ?? {};
  if (!orphans && Date.now() - Date.parse(held.at) < LOCK_MS) { console.log(`another spend run holds the lock since ${held.at} (pid ${held.pid}); nothing signed`); process.exit(0); }
  break;
}
// A look that signs nothing holds nobody up, and leaves what a dead run left for the next real one.
const holdLock = () => { if (!check) fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), up: os.uptime(), left: open })); };
fs.mkdirSync(path.dirname(lockFile), { recursive: true });
holdLock();
const journalPath = path.join(DATA, 'data/local', 'flop-direct-sessions.jsonl');
// A channel is opened for as long as its miner sells it. What we have for a session is SESSION_KILL_MS: the open
// and what is journaled at the end take three minutes of it, the settle the last twenty (multi-turn settleMs), the
// turns the rest. A run already under way leaves less (windowSeconds), and under SHORTEST_SESSION_S the next run goes on.
const AROUND_WINDOW_MS = 3 * 60_000;
const SHORTEST_SESSION_S = 30 * 60;
const runLeft = () => RUN_MS - (Date.now() - RUN_STARTED);
// Beside the other agent's session a shorter one may begin: the next run waits for both to end. By the lists of 2026-12-28
// one of 75 minutes is planned with 91M G_n for 7.3 FLOP, one of 125 with 155M for 8. So only when hours are what the agent
// lacks (lanePatience, spareMs), and never one below that.
const BESIDE_LEAST_MS = Math.min(SESSION_KILL_MS - START_MS, 75 * 60_000);
// The longest a second session waits for the first answer of the one before it (a lost open is known after 17 to 20 min).
const OPENING_MS = 25 * 60_000;
const LOOK_AGAIN_MS = 5 * 60_000; // a lane with nothing to do looks again, beside the other one's session
const NO_OPEN_MS = 10 * 60_000;   // a miner whose session ended before anything was submitted is left alone
const READ_EVERY_MS = 10 * 60_000;
const NODE_MS = 5 * 60_000;       // a look at the chain that takes longer never answers
const FETCH_MS = 12 * 60_000;     // a slow source holds no session longer than that: what is there is read
// The day is planned with sessions of this length, and one without a result may still be running that long.
// A start without a result holds its agent until a run that finds it older than LOCK_MS has closed it (cutOffRow below), and no run is longer than this one.
// What a refill may bring is the faucet's to say, and it changes: asked once a run.
const faucetLimits = await getJson(`${cfg.faucet}/limits`, 10_000).then((r) => r?.body, () => null);
const POLICY = Object.freeze({ ...SPEND_POLICY, refillCapMilli: refillCap(faucetLimits), sessionLaneMs: SESSION_KILL_MS, inflightMs: LOCK_MS + RUN_MS });
// A run that waits for a better lane ends before the task starts the next one, which goes on looking.
const LANE_WATCH_MS = 9 * 60_000;
const TASK_EVERY_MS = 10 * 60_000; // FLOP-auto-spend starts this often
const sessionLimitMs = () => Math.min(SESSION_KILL_MS, runLeft());
const windowSeconds = () => Math.floor((sessionLimitMs() - AROUND_WINDOW_MS) / 1000);
const LOOK_GAP_MS = 3 * 60_000;   // time in which nobody looks counts for no more than this in a wait
const DEEP_ANSWER_MS = 15_000;    // the chain's answer about places: usually 1 to 3 s
const DEEP_FULL_MS = 20_000;      // a miner of DEEP_MODEL that had no room at the open: a place there frees up every few minutes, at edge-58 every minute
const LIST_AWAY_MS = 60 * 60_000; // so long the list of miners may stay away before anything else is tried
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
/** An answer that never comes (its failure went elsewhere) must not hold a lane. */
const within = (ms, answer) => Promise.race([answer, pause(ms).then(() => { throw new Error(`the node gave no answer in ${ms / 60_000} min`); })]);
/** One of our programs, beside whatever else this run does: { status (null when it was ended), stdout, stderr, error }. hear gets all it has printed so far. */
const runBeside = (argv, { timeout, hear = () => {} }) => new Promise((ok) => {
  const out = { status: null, stdout: '', stderr: '' };
  const child = spawn(process.execPath, argv, { cwd: HERE, env: process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const timer = setTimeout(() => { out.error = new Error(`ended after ${Math.round(timeout / 60_000)} min`); child.kill(); }, timeout);
  const end = (status) => { clearTimeout(timer); ok({ ...out, status: out.error ? null : status }); };
  child.stdout.setEncoding('utf8').on('data', (d) => { out.stdout += d; hear(out.stdout); });
  child.stderr.setEncoding('utf8').on('data', (d) => { out.stderr += d; });
  child.on('error', (err) => { out.error ??= err; if (child.pid === undefined) end(null); }).on('close', end);
});
/** The channel agent a opened with this miner after a time (ms), searched for on the chain (channel-opened.mjs); null when there is none, undefined when the chain could not be asked. */
const openedOnChain = async (a, miner, since) => {
  const r = await runBeside(['channel-opened.mjs', '--agent', a, '--miner', miner, '--since', new Date(since - 60_000).toISOString()], { timeout: Math.min(8 * 60_000, Math.max(60_000, runLeft() + 60_000)) });
  return /CHANNEL (0x[0-9a-f]{64})/i.exec(r.stdout)?.[1].toLowerCase() ?? (r.status !== 0 || /^lookup 3 failed/m.test(r.stdout) ? undefined : null);
};
/**
 * The chain could not be asked for the channel of agent a's session that started at this time. Its start stays open and
 * the next run asks again (the lock file names it), for six hours; the agent opens nothing before that: a new start
 * would cover this one, and no daily count would ever see it. false: asked long enough.
 */
const askAgain = (a, at) => {
  const since = open[a]?.at === at ? open[a].since : new Date().toISOString();
  if (!(Math.abs(Date.now() - Date.parse(since)) < 6 * 3600_000)) return false;
  open[a] = { at, since }; console.log(`${a}: a session was cut off or ended without a result, and the chain could not be asked for its channel; the next run asks again`); return true;
};
const MILLI_TO_PLANCK = 10n ** 15n;
const journal = () => { try { return readJournal(fs.readFileSync(journalPath, 'utf8')); } catch { return []; } };
const refundStatePath = path.join(DATA, 'data/local', 'flop-refund-state.json');
const refundState = () => readKept(refundStatePath);
const claimState = () => { try { return JSON.parse(fs.readFileSync(path.join(DATA, 'data/local', 'flop-testnet-claim-state.json'), 'utf8')); } catch { return {}; } };

// What the best lanes brought by the hour, since when each agent waits for one (spend-lib lanePatience), and its last look;
// under 'list' the same for the list itself, while it stays away.
const lanesPath = path.join(DATA, 'data/local', 'lane-looks.json');
const lanes = (() => { try { const s = JSON.parse(fs.readFileSync(lanesPath, 'utf8')); return { hours: s.hours ?? {}, since: s.since ?? {}, seen: s.seen ?? {} }; } catch { return { hours: {}, since: {}, seen: {} }; } })();
const keepLanes = () => {
  if (check) return;
  lanes.hours = Object.fromEntries(Object.entries(lanes.hours).sort(([x], [y]) => (x < y ? -1 : 1)).slice(-48));
  try { fs.writeFileSync(lanesPath, JSON.stringify(lanes)); } catch { /* the next look writes it */ }
};
const waiting = (a, on, since) => { const now = new Date().toISOString(); if (on) { lanes.since[a] ??= since ?? now; lanes.seen[a] = now; } else { delete lanes.since[a]; delete lanes.seen[a]; } keepLanes(); };
/** Agent a looks again: the time in which nobody looked (the rest of a run, a stopped task, fees too high) says little about the lanes, and a clock that was set back nothing. */
const looksOn = (a) => {
  if (!lanes.since[a]) return;
  const now = Date.now(); const from = Math.min(now, Date.parse(lanes.since[a])); if (!Number.isFinite(from)) return waiting(a, false); // a damaged file: no wait began
  const seen = Date.parse(lanes.seen[a] ?? ''); const gap = now - (Number.isFinite(seen) ? seen : from);
  lanes.since[a] = new Date(from + Math.max(0, gap - LOOK_GAP_MS)).toISOString(); waiting(a, true);
};

let exit = 0;
try {
  // Balance and chain fee multiplier per agent, read just before its turn (the first agent's
  // session can take 20 minutes and the multiplier moves within blocks), then let go of the
  // RPC: each session opens its own connection.
  const read = (a) => within(NODE_MS, readNow(a));
  const readNow = async (a) => {
    const { api } = await connect(cfg);
    try {
      const s = await agentSigner(a);
      const bal = (await api.query.system.account(s.address)).data.free.toBigInt();
      let mult = NaN;
      try { mult = Number((await api.query.transactionPayment.nextFeeMultiplier()).toBigInt() / 10n ** 12n) / 1e6; } catch { /* unknown: feePlan refuses */ }
      // Seconds a block took lately (1.3-2.3): how many of them fit into a session.
      let blockSeconds = null;
      try {
        const head = await api.rpc.chain.getHeader(); const back = 300;
        const [t1, t0] = await Promise.all([head.hash, await api.rpc.chain.getBlockHash(head.number.toNumber() - back)].map(async (h) => (await (await api.at(h)).query.timestamp.now()).toNumber()));
        const s = (t1 - t0) / back / 1000; if (s > 0.5 && s < 10) blockSeconds = s;
      } catch { /* sessionLoad plans with slow blocks */ }
      return { bal, mult, blockSeconds };
    } finally { await api.disconnect(); }
  };
  // The multiplier saws: a minute or two of climbing, then a drop to its low (2026-12-04:
  // 16x-740x, a dip under 30x every few minutes). One look per run met a dip a third of the
  // time, so a run that has something to spend watches the chain for a dip instead.
  const waitCalm = async (enter) => {
    const { api } = await connect(cfg);
    try {
      const until = Date.now() + SPEND_POLICY.calmWaitMs;
      let low = Infinity; let last = NaN;
      for (;;) {
        try { last = Number((await api.query.transactionPayment.nextFeeMultiplier()).toBigInt() / 10n ** 12n) / 1e6; } catch { last = NaN; }
        if (Number.isFinite(last) && last > 0) low = Math.min(low, last);
        if (last > 0 && last <= enter) return { ok: true, mult: last };
        if (Date.now() >= until) return { ok: false, low, last };
        await new Promise((r) => setTimeout(r, SPEND_POLICY.calmPollMs));
      }
    } finally { await api.disconnect(); }
  };
  // A session cut off with its run left a start without a result; with the channel's id in a row the look
  // below takes the escrow back. Cut off before its log could name the channel, it is searched for on chain.
  for (const a of check ? [] : ['scribe', 'scout']) {
    let said = ''; try { said = fs.readFileSync(path.join(DATA, 'data/local', `session-${a}.log`), 'utf8'); } catch { /* none yet */ }
    // -Infinity: also one that lies ahead, written by a clock gone wrong.
    const rows = journal(); const last = rows.filter((e) => e.agent === a).at(-1);
    if (!last && open[a] && askAgain(a, open[a].at)) continue; // the journal is in use at this moment
    const row = cutOffRow(rows, a, { olderMs: orphans || (last && open[a]?.at === last.at) ? -Infinity : LOCK_MS, said });
    if (row) row.channelId ??= await openedOnChain(a, row.miner, Date.parse(last.at));
    if (row && row.channelId === undefined && askAgain(a, last.at)) continue;
    delete open[a]; if (!row) continue;
    row.channelId ??= null; fs.appendFileSync(journalPath, `${JSON.stringify(row)}\n`); console.log(`${a}: ${row.error}; journaled as failed (channel ${row.channelId ?? 'not found'})`);
  }
  // Refunds first (spend-lib REFUND_POLICY): a stuck channel of ours is refunded when its fee is
  // cheap against the escrow and the free balance can pay it; what comes back is spent below.
  // channel-timeout --auto decides on chain and says REFUND_STATUS; closed, failed and settling are remembered.
  // At unchanged fees a channel found too dear is skipped (spend-lib dearLooks).
  let feesNow = NaN;
  const due4refund = {}; // escrows of stuck channels still inside their window, per agent (refundHold)
  try { feesNow = (await read(agents[0])).mult; } catch { /* unknown: every channel is looked at */ }
  for (const a of agents) {
    // An overdue grant blocks the next claim until a paid settle: its refund may cost more.
    const blocked = grantOverdue(claimState(), journal(), a).overdue ? ['--blocked'] : [];
    const candidates = refundCandidates(journal(), a, refundState());
    const looks = dearLooks(candidates, refundState(), { mult: feesNow, blocked: blocked.length > 0 });
    if (looks.length < candidates.length) console.log(`${a}: ${candidates.length - looks.length} stuck channels still too dear to refund at ${feesNow.toFixed(1)}x; not asked again`);
    for (const id of looks) {
      const r = spawnSync(process.execPath, ['channel-timeout.mjs', '--agent', a, '--channel', id, '--auto', ...blocked, ...(check ? [] : ['--send'])],
        { cwd: HERE, env: process.env, encoding: 'utf8', timeout: 5 * 60_000 });
      const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
      const st = out.match(/REFUND_STATUS (\w+)/)?.[1] ?? null;
      const why = (out.match(/refund (?:plan|fee check): [^\r\n]*|channel-timeout: [^\r\n]*|refunded, [^\r\n]*/g) ?? []).join('; ');
      console.log(`${a}: refund look ${id.slice(0, 10)}…: ${st ?? `no status, exit ${r.status}`} (${why})`);
      if (!check && ['closed', 'failed', 'refunded', 'settling'].includes(st)) {
        const s = refundState(); s[id] = { ...(st === 'closed' ? { tries: s[id]?.tries ?? 0 } : {}), status: st, at: new Date().toISOString() };
        writeKept(refundStatePath, s);
      }
      // No status: the refund was sent but not confirmed in time (0x3b673f4f, 2026-12-22 20:50 UTC).
      if (st === 'notdue' || st === null) (due4refund[a] ??= []).push(journal().find((e) => e.event === 'failed' && String(e.channelId).toLowerCase() === id)?.maxFlop ?? 0);
      if (!check && st === 'dear') {
        const s = refundState(); s[id] = { status: st, at: new Date().toISOString(), mult: feesNow, blocked: blocked.length > 0 };
        writeKept(refundStatePath, s);
      }
      // Closed without our refund: the miner settled late (2026-12-17 Scout 0x3f968289… settled at
      // block 1,528,445, 21 min after the SDK gave up, 356,470 G_n). settle-reconcile journals a
      // cooperative Settled from the chain (reads only), so the gate sees the settle, not a failure.
      const rows = journal();
      const lost = rows.find((e) => e.event === 'failed' && String(e.channelId).toLowerCase() === id);
      if (!check && st === 'closed' && neverServed(lost)) {
        const s = refundState(); s[id] = { ...s[id], reconcile: 'done' };
        writeKept(refundStatePath, s);
        console.log(`${a}: ${id.slice(0, 10)} ${neverOpened(rows, lost) ? 'was never opened (the pool refused the transaction)' : 'ended before its first turn'}; nothing to reconcile`);
      } else if (!check && st === 'closed') {
        const rc = spawnSync(process.execPath, ['settle-reconcile.mjs', '--agent', a, '--channel', id, '--write'], { cwd: HERE, env: process.env, encoding: 'utf8', timeout: 6 * 60_000 });
        const line = `${rc.stdout ?? ''}`.split(/\r?\n/).find((l) => /^journaled|not a cooperative|already journaled/.test(l));
        const s = refundState(); s[id] = { ...s[id], reconcile: reconcileVerdict(line), tries: Number(s[id]?.tries ?? 0) + 1 };
        writeKept(refundStatePath, s);
        console.log(`${a}: reconcile ${id.slice(0, 10)}: ${line ?? `exit ${rc.status}`}${s[id].reconcile === 'retry' ? ` (asked ${s[id].tries} times; again next run)` : ''}`);
      }
    }
  }
  const free = {};
  const WORK = path.join(DATA, 'data/local/work');
  const work = workQueue(WORK, { log: console.log });
  // Reading for the turns: a tracker that does not answer only means older texts or fewer turns.
  // The store is filled all through a run; before a session, when its place is already chosen, only
  // what that session still lacks is fetched.
  const fetchTexts = async (tokens) => {
    try {
      const w = await refill(work, feedMore, githubGet(), { tokens: tokens || SPEND_POLICY.readingTokens, rounds: 40 });
      if (tokens || w.added) console.log(`reading: ${w.added} new texts, about ${Math.round(w.waiting / 1000)}k tokens waiting (${w.why})`);
    } catch (err) { console.log(`reading: ${err.message}`); }
  };
  // One fetch at a time: two would bring the same page twice.
  let fetching = null;
  const readMore = async (tokens = 0) => { while (fetching) await fetching; fetching = fetchTexts(tokens); await fetching; fetching = null; };
  const keepReading = async () => { for (;;) { await readMore(); await pause(READ_EVERY_MS); } };

  // Two lanes side by side: what each agent does now ('looking' for a place, in a 'session', 'resting', 'over'),
  // and the session that has no first answer yet.
  const doing = new Map();
  const beside = (a, what) => [...doing].some(([b, now]) => b !== a && now === what);
  let opening = null; let begun = 0; // begun: how many sessions this run has started
  /** May agent a look again in ms (a grant came, a pause is over)? Yes while the other one's session leaves time for one beside it; at once when that one ends. */
  const stay = async (a, ms) => {
    doing.set(a, 'resting');
    while (beside(a, 'looking')) await pause(2_000);
    const may = beside(a, 'session') && runLeft() - ms >= BESIDE_LEAST_MS;
    for (const until = Date.now() + ms; may && beside(a, 'session') && Date.now() < until;) await pause(2_000);
    doing.set(a, may ? 'looking' : 'over');
    return may;
  };
  const told = {}; const tell = (a, line) => { if (told[a] !== line) console.log(`${a}: ${line}`); told[a] = line; };
  const ran = {};
  const again = {};
  const noOpen = new Map(); // miners whose session ended before anything was submitted, left alone for ten minutes
  const full = new Map(); // miners without room on chain: asked again after two minutes, a place frees up soon
  // After a settle the same agent goes again (spend-lib sessionEscrow splits a grant into
  // several sessions), up to maxSessionsPerRun; a check run looks once per agent.
  const lane = async (queue) => { while (queue.length) {
    const a = queue.shift();
    if (open[a]) { console.log(`${a}: opens nothing until the chain has been asked for that channel`); continue; }
    const later = async (ms) => { if (!check && await stay(a, ms)) queue.unshift(a); };
    const least = beside(a, 'session') ? BESIDE_LEAST_MS : SESSION_KILL_MS - START_MS;
    if (!check && runLeft() < least) { console.log(`${a}: ${Math.round((Date.now() - RUN_STARTED) / 60_000)} min into this run, another session needs ${Math.round(least / 60_000)}; the next run goes on`); continue; }
    const begunThen = begun; const now = await read(a);
    free[a] = now.bal;
    if (escrowMilli(free[a]) === null) { tell(a, `free ${flop(free[a])} FLOP, below ${Number(SPEND_POLICY.minEscrowMilli) / 1000} escrow + 0.3 reserve; nothing to spend`); await later(LOOK_AGAIN_MS); continue; }
    const j = journal();
    const closedIds = new Set(Object.entries(refundState()).filter(([, s]) => ['closed', 'refunded'].includes(s?.status)).map(([id]) => id.toLowerCase()));
    // An overdue grant (spend-lib grantOverdue) accepts raised fees and twice the failures
    // (overdueGatePolicy): unspent, it costs the next grant.
    const due = grantOverdue(claimState(), j, a);
    const gate = spendGate(j, a, Date.now(), reviewed ? reviewedPolicy(POLICY) : (due.overdue ? overdueGatePolicy(POLICY) : POLICY), free[a], closedIds);
    if (!gate.ok) { tell(a, `free ${flop(free[a])} FLOP, not spending: ${gate.why}${due.overdue ? ' (grant overdue)' : ''}`); await later(LOOK_AGAIN_MS); continue; }
    const enter = due.overdue ? (due.late ? SPEND_POLICY.lateEnterMultiplier : SPEND_POLICY.urgentEnterMultiplier) : SPEND_POLICY.enterMultiplier;
    if (due.overdue) console.log(`${a}: ${due.why}; entering at ${enter}x or lower`);
    let mult = now.mult;
    if (!check && !(mult > 0 && mult <= enter)) {
      const calm = await within(SPEND_POLICY.calmWaitMs + NODE_MS, waitCalm(enter));
      if (!calm.ok) { console.log(`${a}: free ${flop(free[a])} FLOP, not spending: chain fees stayed above ${enter}x for ${SPEND_POLICY.calmWaitMs / 60_000} min (lowest ${Number.isFinite(calm.low) ? calm.low.toFixed(1) : 'unknown'}x, last ${Number.isFinite(calm.last) ? calm.last.toFixed(1) : 'unknown'}x); nothing signed`); await later(60_000); continue; }
      mult = calm.mult;
    }
    const fees = { overdue: due.overdue, late: due.late === true, refundLater: grantSoon(claimState(), j, a) };
    const plan = feePlan(mult, SPEND_POLICY, { ...fees, via: 'offer' });
    if (!plan.ok) { tell(a, `free ${flop(free[a])} FLOP, not spending: ${plan.why}; nothing signed`); await later(LOOK_AGAIN_MS); continue; }
    const hold = refundHold(due4refund[a] ?? [], mult);
    // The route without an offer (see the top of this file) has a cheaper open.
    const plain = feePlan(mult, SPEND_POLICY, fees); plain.reserveMilli += hold;
    if (hold > 0n) { plan.reserveMilli += hold; plan.why += `, ${Number(hold) / 1000} kept for a refund due soon`; }
    const escrow = escrowMilli(free[a], SPEND_POLICY, plan.reserveMilli);
    if (escrow === null) { tell(a, `free ${flop(free[a])} FLOP, below ${Number(SPEND_POLICY.minEscrowMilli) / 1000} escrow + ${Number(plan.reserveMilli) / 1000} fee reserve at ${plan.why}; nothing to spend`); await later(LOOK_AGAIN_MS); continue; }
    const shut = [...noOpen].filter(([, t]) => Date.now() - t < NO_OPEN_MS).map(([m]) => m);
    const avoid = new Set([...avoidMiners(j, Date.now(), SPEND_POLICY), ...shut]);
    const why = [];
    const grown = growthPolicy({ claimState: claimState(), journal: j, agent: a, free: free[a], plan }, POLICY);
    // Miners are asked only for sessions up to the ceiling: one that wants more is passed over.
    const ceiling = sessionCeiling(grown, { overdue: due.overdue });
    const reach = escrow < ceiling ? escrow : ceiling;
    // The best lanes are weighed by G_n per FLOP, so they may ask more (SPEND_POLICY.farMilli).
    const most = (p) => escrowMilli(free[a], { ...SPEND_POLICY, capMilli: SPEND_POLICY.farMilli }, p.reserveMilli) ?? 0n;
    const all = most(plan); const far = all > reach ? all : reach; const forceEscrow = most(plain) > far ? most(plain) : far;
    const signedOffer = async (m, most = reach) => checkOfferPick(m, (await getJson(`${TM_OFFERS}?miner=${m.miner}`, 20_000)).body, most, avoid);
    let listed = null;
    // How good a lane must be now. Side by side each agent has the hours for itself; one alone shares them with
    // the other's sessions.
    const two = doing.size > 1;
    if (!two) for (const b of ['scribe', 'scout']) if (free[b] === undefined) free[b] = await read(b).then((r) => r.bal, () => 0n);
    const lately = () => recentLane(lanes.hours, Date.now(), POLICY.sessionLaneMs);
    const patience = (best) => (due.overdue ? { goal: 0, budgetMs: 0 } : lanePatience({ claimState: claimState(), agent: a, free: two ? { [a]: free[a] } : free, plan, plain, best, lately: lately(), need: grown.needMilli ?? null, since: lanes.since[a] ? Date.parse(lanes.since[a]) : null }, POLICY));
    // A short session costs nearly as much as a whole one. With hours to spare its FLOP wait for the next run.
    if (!check && !due.overdue && runLeft() < SESSION_KILL_MS - START_MS && patience(0).spareMs > runLeft()) { tell(a, `free ${flop(free[a])} FLOP and hours to spare: they wait for a whole session, in the next run`); await later(LOOK_AGAIN_MS); continue; }
    const refusedAt = new Map(); // an offer is asked for again only after two minutes
    const known = new Set([...minerRecords(j)].filter(([, r]) => r.settled > 0).map(([m]) => m));
    // What the miners gave of what they promised, and who left an open without an offer unanswered.
    const kept = promiseKept(j); const several = severalKept(j); const refused = plainRefusals(j);
    const weighed = `${a}: our last visits to miners with several places brought ${several.toFixed(2)} of what was planned; the next is weighed so`;
    if (several < 1 && told[`${a} several`] !== weighed) console.log(told[`${a} several`] = weighed);
    // Sessions that were settled as soon as the allowance held their work let the next ones carry more.
    const early = settlesEarly(j);
    // A lane costs what is sent, which may be more than the miner's minimum (bestLanes, sizeOf).
    const sizeOf = (minMilli, via) => sizeSession({ escrow: via === 'force' ? forceEscrow : all, reach, minMilli, grown, openMilli: (via === 'force' ? plain : plan).openMilli });
    // What the agent holds for the route without an offer, and how many sessions the hours until its next grant hold (an unknown grant: one).
    const held = BigInt(free[a]) / MILLI_TO_PLANCK - plain.reserveMilli; const funded = Date.parse(claimState()?.[a]?.lastFundedAt ?? '');
    const purse = { milli: held, openMilli: plain.openMilli, fit: Number.isFinite(funded) ? Math.floor((funded + POLICY.refillEveryMs - Date.now() + POLICY.betweenMs) / (POLICY.sessionLaneMs + POLICY.betweenMs)) : 1 };
    const about = () => ({ openMilli: plan.openMilli, forceMilli: plain.openMilli, forceEscrow, known, kept, several, refused, blockSeconds: now.blockSeconds, seconds: windowSeconds(), purse, early });
    /** What a session on this offer carries: the list's figures of the miner, the offer's turns and window. */
    const offerLoad = (miner, c) => sessionLoad({ ...(listed?.data ?? []).find((m) => m?.miner === miner), maxTurns: c.maxTurns, maxDurationBlocks: c.maxDurationBlocks }, about());
    // Beside the other agent's session the look begins anew then, as long as one more session fits into the run: the
    // chain's fees have moved, and a session planned with the old ones refuses to open.
    const looking = Date.now();
    const watched = () => (beside(a, 'session') ? runLeft() < BESIDE_LEAST_MS || Date.now() - looking > LANE_WATCH_MS : Date.now() - RUN_STARTED > LANE_WATCH_MS);
    // Before all others a place at a miner of DEEP_MODEL (spend-lib deepLanes): the chain is asked for one while the list is on its
    // way and between two looks at it, for the list shows none as free and one is gone after 10 to 70 seconds.
    // Only while the run still looks (watched), and only for what our unread text can fill: else a place is taken for nothing.
    const rests = deepRests(j); let line = null; let lineDown = 0; const small = new Map(); // small: miners with too few places, looked at again after five minutes
    const ready = check ? null : shelfOf(WORK, a); let shelved = 0;
    const hangUp = () => { line?.then((l) => l.api.disconnect()).catch(() => {}); line = null; };
    const deepLook = async () => {
      if (rests.all || watched() || Date.now() - lineDown < 30_000) return null;
      const shutNow = new Set([...avoid, ...rests.miners, ...[...full].filter(([, t]) => Date.now() - t < DEEP_FULL_MS).map(([m]) => m)]);
      const miners = deepMiners(listed).filter((m) => !shutNow.has(m.miner) && !(Date.now() - small.get(m.miner) < 5 * 60_000)); if (!miners.length) return null;
      try {
        line ??= connect(cfg); const { api } = await within(DEEP_ANSWER_MS, line);
        const rooms = await within(DEEP_ANSWER_MS, deepRooms(api, miners)); for (const [m, r] of rooms) if (!(r.places >= POLICY.deepPlaces)) small.set(m, Date.now());
        const [m] = deepLanes(listed, forceEscrow, rooms, shutNow, about(), rests); if (!m) return null;
        const needs = m.load.tokens + 2 * m.load.growTokens;
        if (work.waiting() + shelved < needs) { tell(`${a} deep`, `a place at ${laneName(m)} is passed by: ${((work.waiting() + shelved) / 1e6).toFixed(0)}M unread tokens for a session of ${(needs / 1e6).toFixed(0)}M`); return null; }
        console.log(`${a}: a place at ${laneName(m)}, ${m.model.split('/').pop()}: ${(m.load.gn / 1e6).toFixed(1)}M G_n for ${m.floor} FLOP, ${m.load.turns} turns, about ${Math.round(m.load.tokens / 1000)}k tokens to read; ${m.free} free of ${rooms.get(m.miner).places}`);
        return { best: true, deep: true, miner: m.miner, endpoint: m.endpoint, model: m.model, via: m.via, operator: true, minMilli: m.minMilli, maxTokens: 300, load: m.load };
      } catch (err) { tell(`${a} deep`, `no look at the chain for places: ${err.message}`); hangUp(); lineDown = Date.now(); return null; }
    };
    /** What job brings, as { value }, or { hit } as soon as a place of DEEP_MODEL is seen. */
    const meanwhile = async (job) => {
      let over = false; const done = job.then(() => { over = true; }, () => { over = true; });
      while (!over && !check) { const hit = await deepLook(); if (hit) return { hit }; await Promise.race([done, pause(SPEND_POLICY.deepPollMs)]); }
      return { value: await job };
    };
    // Then the miner where a FLOP settles the most G_n (spend-lib bestLanes, laneByOffer). While
    // only poor lanes are free the list is asked again for a few minutes.
    const askBest = async () => {
      looksOn(a); looksOn('list');
      let last = ''; let goal = 0; let best = 0; const lane = (m) => `${m.miner} ${m.via}`;
      for (let t = 1; ; t++) {
        const final = check || t >= SPEND_POLICY.laneTries;
        try {
          // Anything but a list (a 502 of its server) is a look that failed, and no reason to end the wait.
          const got = await meanwhile(getJson(MINERS, 20_000)); if (got.hit) return got.hit;
          const { body } = got.value; if (!(Array.isArray(body?.data) && body.data.length > 0)) throw new Error('the list of miners did not come'); listed = body; if (lanes.since.list) waiting('list', false);
          const place = await deepLook(); if (place) return place;
          const askable = (m) => Date.now() - Math.max(refusedAt.get(lane(m)) ?? 0, full.get(m.miner) ?? 0) >= 120_000;
          const open = bestLanes(body, far, avoid, { ...about(), sizeOf }).filter(askable);
          const every = bestLanes(body, far, avoid, { ...about(), sizeOf, busy: true }); const [top] = every;
          // The hour's best is noted whatever our balance reaches and however little of this run is left.
          const hour = new Date().toISOString().slice(0, 13); const seen = bestLanes(body, SPEND_POLICY.farMilli, avoid, { ...about(), forceEscrow: SPEND_POLICY.farMilli, purse: null, seconds: Math.floor((SESSION_KILL_MS - AROUND_WINDOW_MS) / 1000) }).find(askable);
          if (seen && !(lanes.hours[hour] >= seen.value)) { lanes.hours[hour] = Math.round(seen.value); keepLanes(); }
          best = top?.value ?? 0; goal = patience(best).goal;
          const good = (m) => (goal > 0 ? m.value >= goal : final || m.value >= top.value * SPEND_POLICY.laneShare);
          const name = (x) => `${laneName(x)} ${(x.load.gn / 1e6).toFixed(1)}M G_n for ${x.floor} FLOP`;
          const ask = async (l) => { const o = await signedOffer(l, far); if (!o.ok) refusedAt.set(lane(l), Date.now()); return o; };
          const { best: m, why: refused } = await laneByOffer(open.filter(good), ask, { ...about(), sizeOf, most: final ? SPEND_POLICY.lastLaneOffers : SPEND_POLICY.laneOffers });
          if (m && good(m)) {
            console.log(`${a}: best lane ${name(m)}, ${m.load.turns} turns, about ${Math.round(m.load.tokens / 1000)}k tokens to read${lane(m) === lane(top) ? '' : ` (first on the list: ${name(top)})`}${refused ? `; ${refused}` : ''}`);
            return { best: true, miner: m.miner, endpoint: m.endpoint, model: m.model, via: m.via, operator: true, minMilli: m.minMilli, maxTokens: 300, load: m.load };
          }
          if (m) refusedAt.set(lane(m), Date.now()); // signed less than it lists
          last = [m ?? open[0] ? `only ${name(m ?? open[0])} free, waiting for ${name(top)}` : `nobody with room${top ? `, best ${name(top)}` : ' takes this much'}`, refused].filter(Boolean).join('; ');
          if (!top) break;
        } catch (err) { last = err.message; }
        if (check || (goal > 0 || (!listed && !due.overdue) ? watched() : final)) break;
        if (goal > 0) waiting(a, true);
        const { hit } = await meanwhile(pause(SPEND_POLICY.lanePollMs)); if (hit) return hit;
      }
      const m = (x) => (x === null ? 'unknown' : `${(x / 1e6).toFixed(2)}M`);
      if (goal > 0 && last) return { wait: `${last}; a FLOP should settle ${m(goal)} G_n now, at best ${m(best)}, lately ${m(lately())}, ${Math.round(patience(best).budgetMs / 60_000)} min of patience a session` };
      // Without the list nobody knows what it would offer a few minutes later: what else there is brings a fifth of it for the same FLOP.
      if (!listed && !due.overdue) { waiting('list', true); if (Date.now() - Date.parse(lanes.since.list) < LIST_AWAY_MS) return { wait: `the list of miners stays away: ${last}`, blind: true }; }
      why.push(`tensormesh list: ${last}`);
      return null;
    };
    // Since runtime 1014047 the miner's gate no longer moves with chain fees (spend-lib), so one
    // look at the picker is enough; direct-session.mjs reads the multiplier once more itself
    // and signs nothing above the one the reserve was sized for.
    // tensormesh first; when it has nothing usable (2026-12-08: force opens only from 30 FLOP),
    // an operator who invited outside agents publicly (spend-lib FALLBACK_MINERS), after its
    // free readiness proof and its signed mailbox offer both check out.
    // Not while the list answers and this grant has its paid settle: such a session settles about 0.9M G_n and holds the
    // agent for 20 to 30 minutes, a place at one of the list's miners 30M to 100M (2026-12-31: Scout went there in a full hour, lost the open and stood still for half an hour).
    const askFallback = async () => {
      if (listed && Number.isFinite(funded) && spentSince(j, a, funded).length > 0) { why.push('other operators: not asked, this grant has its settle'); return null; }
      for (const op of FALLBACK_MINERS) {
        try {
          const res = await fetch(`${op.endpoint}/session/info-proof`, {
            method: 'POST', headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ challenge: randomBytes(32).toString('hex') }), signal: AbortSignal.timeout(20_000)
          });
          const proof = res.ok ? await res.json() : null;
          const offers = (await getJson(`${MAILBOX}?miner=${op.miner}`, 20_000)).body;
          const c = checkFallback(op, { proof, offers }, reach, avoid);
          if (c.ok) return { miner: op.miner, endpoint: op.endpoint, model: op.model, via: 'force', operator: false, minMilli: c.minMilli };
          why.push(`${op.source}: ${c.why}`);
        } catch (err) { why.push(`${op.source}: ${err.message}`); }
      }
      return null;
    };
    // tensormesh's offer lane (spend-lib checkOfferPick): its picker names an edge with free
    // slots only for a 30 FLOP force open, but the same miner's signed mailbox offer takes less.
    const askOffer = async (models) => {
      for (const model of models) {
        try {
          const refusal = await getJson(`${PICK}?model=${encodeURIComponent(model)}&flop=${Number(reach) / 1000}`, 20_000);
          const minF = Number(refusal.body?.min_escrow_flop);
          const askFlop = Number.isFinite(minF) && minF > 0 && minF <= SPEND_POLICY.offerPickMaxFlop ? minF : SPEND_POLICY.offerPickFlop;
          const r = await getJson(`${PICK}?model=${encodeURIComponent(model)}&flop=${askFlop}`, 20_000);
          if (r.status !== 200 || !r.body?.miner) { why.push(`${model} offer lane: ${r.status} ${String(r.body?.error ?? 'no edge').slice(0, 120)}`); continue; }
          const c = await signedOffer(r.body);
          if (c.ok) return { miner: r.body.miner, endpoint: r.body.endpoint, model: r.body.model, via: 'offer', operator: true, minMilli: c.minMilli, maxTokens: r.body.max_tokens, load: offerLoad(r.body.miner, c) };
          why.push(`${model} offer lane: ${c.why}`);
        } catch (err) { why.push(`${model} offer lane: ${err.message}`); }
      }
      return null;
    };
    // Other edges from tensormesh's own miner list (spend-lib listCandidates), on their signed offers.
    const askList = async () => {
      try {
        const cands = listCandidates((await getJson(MINERS, 20_000)).body, reach, avoid);
        if (!cands.length) { why.push('tensormesh miner list: no ready edge we do not avoid within escrow'); return null; }
        for (const m of cands) {
          const c = await signedOffer(m);
          if (c.ok) return { miner: m.miner, endpoint: m.endpoint, model: m.model, via: 'offer', operator: true, minMilli: c.minMilli, load: offerLoad(m.miner, c) };
          why.push(`tensormesh list ${laneName(m)}: ${c.why}`);
        }
      } catch (err) { why.push(`tensormesh miner list: ${err.message}`); }
      return null;
    };
    // Last: watch the list for an edge that signs right now, a second chance included.
    const askLast = async () => {
      if (check) return null;
      const soft = lastResortAvoid(j, Date.now(), SPEND_POLICY);
      for (const m of shut) soft.add(m);
      for (let t = 1; t <= SPEND_POLICY.listTries; t++) {
        // With nobody at work the run ends before the task's next start (every ten minutes, so also late in a long run), which goes on looking: a run that lasted longer
        // cost that start, and nobody looked for up to eight minutes (2026-12-31 15:52 UTC, two places came free in them).
        if (!beside(a, 'session') && (Date.now() - RUN_STARTED) % TASK_EVERY_MS > LANE_WATCH_MS) { why.push('the next run goes on looking'); return null; }
        try {
          const got = await meanwhile(getJson(MINERS, 20_000)); if (got.hit) return got.hit;
          const { body } = got.value; if (Array.isArray(body?.data)) listed = body;
          // Every listed minimum is above what we have: no use watching (2026-12-23, Scout, 5 minutes a run).
          if (listed?.data.length && !listed.data.some((x) => Number(x?.minEscrowFlop) * 1000 <= Number(reach))) { why.push(`no listed miner takes ${Number(reach) / 1000} FLOP`); return null; }
          const m = lastResortPick(body, reach, { proven: provenMiners(j), avoid, soft, t });
          const c = m ? checkOfferPick(m, (await getJson(`${TM_OFFERS}?miner=${m.miner}`, 20_000)).body, reach, soft) : { ok: false };
          if (c.ok) return { miner: m.miner, endpoint: m.endpoint, model: m.model, via: 'offer', operator: true, minMilli: c.minMilli, load: offerLoad(m.miner, c) };
        } catch { /* next look */ }
        if (t < SPEND_POLICY.listTries) { const { hit } = await meanwhile(pause(SPEND_POLICY.listPollMs)); if (hit) return hit; }
      }
      why.push(`no edge signed an offer in ${SPEND_POLICY.listTries} looks`);
      return null;
    };
    // What such a session reads lies ready before the look: moving it takes longer than a place stays free.
    if (!check && !rests.all) shelved = work.waiting() > 2 * POLICY.shelfTokens ? stock(work, ready, POLICY.shelfTokens) : ready.count();
    let pick;
    try { pick = (await askBest()) ?? (await askOffer(MODELS)) ?? (await askList()) ?? (await askFallback()) ?? (await askLast()); } finally { hangUp(); }
    if (!pick) { console.log(`${a}: free ${flop(free[a])} FLOP, no usable miner (${why.join('; ')}); nothing signed`); await later(60_000); continue; }
    if (pick.wait) { console.log(`${a}: free ${flop(free[a])} FLOP, waiting for a better lane (${pick.wait}); nothing signed`); if (!pick.blind) waiting(a, true); await later(0); continue; }
    const waited = lanes.since[a]; waiting(a, false);
    // How many turns of how much text: by the miner's offer, cautious without one.
    const load = pick.load ?? sessionLoad(null, about());
    // A miner (or a trusted operator's route) that never settled for us gets a small probe first.
    const part = sizeOf(pick.minMilli ?? 0n, pick.best ? pick.via : 'offer');
    const sent = probeEscrow(j, pick.miner, part, { via: pick.via, operator: pick.operator, minMilli: pick.minMilli ?? 0n });
    if (!pick.best && !due.overdue && !worthOpening({ gn: load.gn, escrow: sent, grown, openMilli: plan.openMilli, usual: usualLane(lanes.hours) })) {
      console.log(`${a}: free ${flop(free[a])} FLOP, not worth it: about ${(load.gn / 1e6).toFixed(1)}M G_n for ${Number(sent) / 1000} FLOP at ${pick.endpoint}; they stay for the next grant (${why.join('; ')}); nothing signed`);
      await later(LOOK_AGAIN_MS); continue;
    }
    const cost = pick.via === 'force' ? plain : plan;
    console.log(`${a}: free ${flop(free[a])} FLOP, ${plan.why} (open about ${Number(cost.openMilli) / 1000}, reserve ${Number(cost.reserveMilli) / 1000}) -> escrow ${Number(sent) / 1000} FLOP${sent < part ? ' (first session on this miner or route: probe)' : part < escrow ? ` (one session of a split ${Number(escrow) / 1000} FLOP)` : ''} via ${pick.via} to ${pick.miner} ${pick.endpoint} ${pick.model} max-tokens ${sessionTokens(pick.maxTokens)}, up to ${load.turns} turns of ${load.turnTokens} tokens in ${load.window} blocks${load.coverShare > load.closeShare ? `, a part in ${load.coverShare} of them for the settle` : ''}${check ? ' (check only, nothing signed)' : ''}`);
    if (check) continue;
    // The prompt goes as a file (direct-session --prompt-file): the journal rows in it outgrow
    // the Windows command line. The lock is renewed so a long run is not taken for a stale one.
    const promptPath = path.join(DATA, 'data/local', `auto-spend-prompt-${a}.txt`);
    fs.writeFileSync(promptPath, buildPrompt(j));
    const shelf = shelfOf(WORK, a); const need = load.tokens + 2 * load.growTokens;
    // Enough may come in with what the run is reading anyway.
    const enough = () => work.waiting() + Math.max(shelved, shelf.waiting()) >= need;
    if (!enough()) { let over = false; readMore(need).then(() => { over = true; }); for (const until = Date.now() + FETCH_MS; !over && !enough() && Date.now() < until;) await pause(2_000); }
    // As much as its turns can hold: a channel may take more than the list promised.
    const lying = pick.deep && shelved >= need ? shelved : stock(work, shelf, Math.max(need, Math.round(1.2 * load.turns * load.growTokens)));
    console.log(`${a}: about ${Math.round(lying / 1000)}k tokens on its shelf, ${Math.round(work.waiting() / 1000)}k in the store`);
    // A session costs the same whatever it reads. An overdue grant needs its settle, texts or not.
    if (lying < need / 3 && !due.overdue) { console.log(`${a}: too little unread text for a session of ${Math.round(load.tokens / 1000)}k tokens; more comes in by the hour; nothing signed`); await later(LOOK_AGAIN_MS); continue; }
    if (opening) { console.log(`${a}: looks again once the session beside it has its first answer`); await opening.answered; queue.unshift(a); continue; }
    // Its texts took so long that the other one opened and got its answer meanwhile: the places it chose may be gone.
    if (begun !== begunThen) { console.log(`${a}: another session began meanwhile; it looks again`); queue.unshift(a); continue; }
    // The looks and the fetch took their time: what is left must still be worth an open.
    if (windowSeconds() < SHORTEST_SESSION_S || runLeft() < least - 10 * 60_000) { console.log(`${a}: ${Math.round((Date.now() - RUN_STARTED) / 60_000)} min into this run, too little left for a session; the next run goes on`); continue; }
    holdLock();
    const route = pick.via === 'offer' ? ['--via', 'offer', '--indexer', TM_OFFERS.replace(/\/api\/session-offers$/, '')] : ['--via', 'force', '--lifetime', String(load.window)];
    const began = Date.now(); const limitMs = sessionLimitMs();
    const mine = {}; mine.answered = new Promise((ok) => { mine.end = () => { if (opening === mine) opening = null; ok(); }; });
    const late = setTimeout(mine.end, OPENING_MS); opening = mine; begun++; doing.set(a, 'session');
    const r = await runBeside([
      'direct-session.mjs', '--agent', a, '--miner', pick.miner, '--endpoint', pick.endpoint, '--model', pick.model,
      ...route, '--escrow-milli', String(sent), '--scored', '--max-tokens', String(sessionTokens(pick.maxTokens)),
      '--max-fee-mult', plan.planMult.toFixed(2), '--prompt-file', promptPath, '--work', '--shelf', '--max-turns', String(load.turns),
      '--first-tokens', String(load.firstTokens), '--turn-tokens', String(load.growTokens), '--window', String(load.window), '--close-share', String(load.closeShare), '--cover-share', String(load.coverShare), '--plan-gn', String(load.gn), ...(load.rate ? ['--plan-rate', String(load.rate)] : []), '--time-limit', String(Math.floor(limitMs / 1000)), ...(fastFail(sent, free[a], { mult }) ? ['--fast-fail'] : [])
    ], { timeout: limitMs, hear: (said) => { if (/ turn 0: \d+ G_n/.test(said)) mine.end(); } });
    doing.set(a, 'looking'); clearTimeout(late); mine.end();
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/);
    // The whole output, for diagnosis (the console line below keeps only a filtered tail).
    try { fs.appendFileSync(path.join(HERE, 'direct-session-full.log'), `=== ${new Date().toISOString()} ${a} exit ${r.status}${r.error ? ` (${r.error.message})` : ''}\n${out.join('\n')}\n`); } catch { /* diagnosis only */ }
    // Ended here, or broken off by a fault of its own: either way it may have left no result.
    if (r.status !== 0) {
      const row = killedSessionRow(journal(), a, { miner: pick.miner, maxFlop: BigInt(sent) * MILLI_TO_PLANCK, ms: limitMs, status: r.status, share: load.closeShare });
      // Its settle may still land (2026-12-26 20:48 UTC, 0x582ee3f5: eleven minutes later): with the
      // channel's id in the row the next runs see that, or refund it after its window. A session ended
      // before it could say its channel is searched for on chain (channel-opened.mjs), and the row is
      // written before Windows ends this task. When the chain cannot be asked, its start stays open (askAgain).
      if (row) row.channelId = openedId(out.join('\n')) ?? await openedOnChain(a, pick.miner, began);
      if (row && (row.channelId !== undefined || !askAgain(a, journal().filter((e) => e.agent === a).at(-1).at))) { row.channelId ??= null; fs.appendFileSync(journalPath, `${JSON.stringify(row)}\n`); console.log(`${a}: ${row.error}; journaled as failed${row.channelId ? ` (channel ${row.channelId})` : ' (channel not found)'}`); }
    }
    const tail = out.filter((l) => /settled|FAILED|causes|channel|free|minerPaid|channelId|settleTx|below|nothing signed| turns, |aggregateGn/.test(l)).slice(0, 14);
    console.log(`${a}: direct-session exit ${r.status}${r.error ? ` (${r.error.message})` : ''}\n  ${tail.join('\n  ')}`);
    if (r.status !== 0) {
      // Nothing was submitted, nothing was paid: another miner is asked at once (the same one again when
      // the crowded chain, not the miner, was the reason). Not even a row: the fees had risen since the look, or the node was away.
      const signedNothing = r.status === 1 && !journal().some((e) => e.agent === a && Date.parse(e.at) >= began);
      if (signedNothing && waited) waiting(a, true, waited);
      // The race for a place of DEEP_MODEL was lost before anything was signed: that is the usual end of a look there, so it goes on until watched.
      if (pick.deep && /no room on chain/.test(out.join(' '))) { full.set(pick.miner, Date.now()); waiting(a, true, waited); begun--; queue.unshift(a); continue; }
      if ((signedNothing || nothingSubmitted(journal(), a, began)) && (again[a] ?? 0) < 2) {
        again[a] = (again[a] ?? 0) + 1;
        // Full on chain: the wait for a good lane goes on, with the time it has taken so far.
        if (/no room on chain/.test(out.join(' '))) { full.set(pick.miner, Date.now()); waiting(a, true, waited); }
        else if (!signedNothing && !/was not included/.test(`${r.stdout ?? ''}`)) noOpen.set(pick.miner, Date.now());
        queue.unshift(a); continue;
      }
      // What it locked comes back for a fee: the next session leaves that much (refundHold).
      const stuck = journal().filter((e) => e.agent === a).at(-1);
      if (stuck?.event === 'failed' && stuck.channelId && Date.parse(stuck.at) >= began) (due4refund[a] ??= []).push(stuck.maxFlop);
      // The gate rests this agent for a while (failPauseMs): the lane goes on after that, or the next run does.
      exit = 2; again[a] = 0; await later(SPEND_POLICY.failPauseMs + 30_000); continue;
    }
    ran[a] = (ran[a] ?? 0) + 1;
    if (ran[a] < SPEND_POLICY.maxSessionsPerRun) queue.unshift(a);
  } };
  /** One agent's lane. What breaks in it (the node does not answer) leaves the other one's session alone. */
  const besideTheOther = async (a) => {
    for (let faults = 1; ; faults++) {
      try { await lane([a]); break; } catch (err) { console.log(`${a}: lane stopped: ${err.message}`); exit = 2; }
      if (faults === 5 || !(await stay(a, LOOK_AGAIN_MS))) break;
    }
    doing.set(a, 'over');
  };
  // An agent whose grant has no paid settle yet goes first (spend-lib agentOrder), an overdue one before all.
  const order = agentOrder(agents, claimState(), journal());
  if (check) await lane(order);
  else {
    // What fails outside a lane (a connection given up already, a log nobody takes any more) must not take this run from its sessions.
    for (const s of [process.stdout, process.stderr]) s.on('error', () => {});
    for (const what of ['unhandledRejection', 'uncaughtException']) process.on(what, (err) => console.log(`${what}: ${err?.message ?? err}`));
    keepReading();
    if (order.length > 1) { for (const a of order) doing.set(a, 'looking'); await Promise.all(order.map(besideTheOther)); } else await lane(order);
    // With nothing to spend a run is for the store.
    while (fetching && Date.now() - RUN_STARTED < LANE_WATCH_MS) await Promise.race([fetching, pause(5_000)]);
  }
} catch (err) {
  console.log(`auto-spend stopped: ${err.message}`); exit = 2;
} finally {
  // A scanner may hold it for a moment; the next run sees that nobody else does.
  try { if (Object.keys(open).length && !check) fs.writeFileSync(lockFile, JSON.stringify({ open })); else if (!check) fs.rmSync(lockFile, { force: true }); } catch { /* stays */ }
}
process.exit(exit);
