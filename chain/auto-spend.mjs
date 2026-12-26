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
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { networkConfig, connect, agentSigner, getJson, DATA, flop, opt } from './net.mjs';
import { randomBytes } from 'node:crypto';
import { workQueue, refill } from './work-queue.mjs';
import { feedMore, githubGet } from './issue-feed.mjs';
import { sessionLoad } from './multi-turn.mjs';
import { operatorHome, readJournal, escrowMilli, spendGate, avoidMiners, lastResortAvoid, lastResortPick, checkOfferPick, listCandidates, bestLanes, laneByOffer, laneName, sureLane, promiseKept, plainRefusals, grantSoon, provenMiners, minerRecords, checkFallback, FALLBACK_MINERS, usualLane, lanePatience, worthOpening, probeEscrow, sizeSession, sessionTokens, feePlan, grantOverdue, agentOrder, buildPrompt, reviewedPolicy, overdueGatePolicy, killedSessionRow, refundCandidates, dearLooks, reconcileVerdict, growthPolicy, neverOpened, neverServed, nothingSubmitted, fastFail, sessionCeiling, refundHold, openedId, cutOffRow, runMinutes, runTimes, SPEND_POLICY } from './spend-lib.mjs';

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
// After a restart of the computer nobody holds the lock any more, whatever its age.
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };
try {
  const held = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  if (alive(held.pid) && Date.now() - Date.parse(held.at) < LOCK_MS) { console.log(`another spend run holds the lock since ${held.at} (pid ${held.pid}); nothing signed`); process.exit(0); }
} catch { /* no lock */ }
fs.mkdirSync(path.dirname(lockFile), { recursive: true });
fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
const journalPath = path.join(DATA, 'data/local', 'flop-direct-sessions.jsonl');
// A session's window is SESSION_KILL_MS less three minutes and holds the settle; the open and what is
// journaled at the end take the rest, and by the clock the last turn leaves the settle seven minutes
// (settleMs). A run already under way leaves less: the window follows windowSeconds, and under
// SHORTEST_SESSION_S the next run goes on.
const AROUND_WINDOW_MS = 3 * 60_000;
const SHORTEST_SESSION_S = 30 * 60;
const runLeft = () => RUN_MS - (Date.now() - RUN_STARTED);
const timeForSession = () => runLeft() >= SESSION_KILL_MS - START_MS;
// The day is planned with sessions of this length, and one without a result may still be running that long.
const POLICY = Object.freeze({ ...SPEND_POLICY, sessionLaneMs: SESSION_KILL_MS, inflightMs: LOCK_MS });
// A run that waits for a better lane ends before the task starts the next one, which goes on looking.
const LANE_WATCH_MS = 9 * 60_000;
const sessionLimitMs = () => Math.min(SESSION_KILL_MS, runLeft());
const windowSeconds = () => Math.floor((sessionLimitMs() - AROUND_WINDOW_MS) / 1000);
const MILLI_TO_PLANCK = 10n ** 15n;
const journal = () => { try { return readJournal(fs.readFileSync(journalPath, 'utf8')); } catch { return []; } };
const refundStatePath = path.join(DATA, 'data/local', 'flop-refund-state.json');
const refundState = () => { try { return JSON.parse(fs.readFileSync(refundStatePath, 'utf8')); } catch { return {}; } };
const claimState = () => { try { return JSON.parse(fs.readFileSync(path.join(DATA, 'data/local', 'flop-testnet-claim-state.json'), 'utf8')); } catch { return {}; } };

// What the best lanes brought by the hour, and since when each agent waits for one (spend-lib lanePatience).
const lanesPath = path.join(DATA, 'data/local', 'lane-looks.json');
const lanes = (() => { try { const s = JSON.parse(fs.readFileSync(lanesPath, 'utf8')); return { hours: s.hours ?? {}, since: s.since ?? {} }; } catch { return { hours: {}, since: {} }; } })();
const keepLanes = () => {
  if (check) return;
  lanes.hours = Object.fromEntries(Object.entries(lanes.hours).sort(([x], [y]) => (x < y ? -1 : 1)).slice(-48));
  try { fs.writeFileSync(lanesPath, JSON.stringify(lanes)); } catch { /* the next look writes it */ }
};
const waiting = (a, on, since) => { if (on && !lanes.since[a]) lanes.since[a] = since ?? new Date().toISOString(); if (!on) delete lanes.since[a]; keepLanes(); };

let exit = 0;
try {
  // Balance and chain fee multiplier per agent, read just before its turn (the first agent's
  // session can take 20 minutes and the multiplier moves within blocks), then let go of the
  // RPC: each session opens its own connection.
  const read = async (a) => {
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
  // below takes the escrow back.
  for (const a of agents) {
    let said = ''; try { said = fs.readFileSync(path.join(DATA, 'data/local', `session-${a}.log`), 'utf8'); } catch { /* none yet */ }
    const row = check ? null : cutOffRow(journal(), a, { olderMs: LOCK_MS, said });
    if (row) { fs.appendFileSync(journalPath, `${JSON.stringify(row)}\n`); console.log(`${a}: ${row.error}; journaled as failed (channel ${row.channelId ?? 'not known'})`); }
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
        fs.writeFileSync(refundStatePath, JSON.stringify(s, null, 1));
      }
      // No status: the refund was sent but not confirmed in time (0x3b673f4f, 2026-12-22 20:50 UTC).
      if (st === 'notdue' || st === null) (due4refund[a] ??= []).push(journal().find((e) => e.event === 'failed' && String(e.channelId).toLowerCase() === id)?.maxFlop ?? 0);
      if (!check && st === 'dear') {
        const s = refundState(); s[id] = { status: st, at: new Date().toISOString(), mult: feesNow, blocked: blocked.length > 0 };
        fs.writeFileSync(refundStatePath, JSON.stringify(s, null, 1));
      }
      // Closed without our refund: the miner settled late (2026-12-17 Scout 0x3f968289… settled at
      // block 1,528,445, 21 min after the SDK gave up, 356,470 G_n). settle-reconcile journals a
      // cooperative Settled from the chain (reads only), so the gate sees the settle, not a failure.
      const rows = journal();
      const lost = rows.find((e) => e.event === 'failed' && String(e.channelId).toLowerCase() === id);
      if (!check && st === 'closed' && neverServed(lost)) {
        const s = refundState(); s[id] = { ...s[id], reconcile: 'done' };
        fs.writeFileSync(refundStatePath, JSON.stringify(s, null, 1));
        console.log(`${a}: ${id.slice(0, 10)} ${neverOpened(rows, lost) ? 'was never opened (the pool refused the transaction)' : 'ended before its first turn'}; nothing to reconcile`);
      } else if (!check && st === 'closed') {
        const rc = spawnSync(process.execPath, ['settle-reconcile.mjs', '--agent', a, '--channel', id, '--write'], { cwd: HERE, env: process.env, encoding: 'utf8', timeout: 6 * 60_000 });
        const line = `${rc.stdout ?? ''}`.split(/\r?\n/).find((l) => /^journaled|not a cooperative|already journaled/.test(l));
        const s = refundState(); s[id] = { ...s[id], reconcile: reconcileVerdict(line), tries: Number(s[id]?.tries ?? 0) + 1 };
        fs.writeFileSync(refundStatePath, JSON.stringify(s, null, 1));
        console.log(`${a}: reconcile ${id.slice(0, 10)}: ${line ?? `exit ${rc.status}`}${s[id].reconcile === 'retry' ? ` (asked ${s[id].tries} times; again next run)` : ''}`);
      }
    }
  }
  const free = {};
  // An agent whose grant has no paid settle yet goes first (spend-lib agentOrder), an overdue one before all: one 8-minute wait for a dip fills a run, and a
  // fresh grant waiting for 40x must not starve the overdue one behind it.

  // After a settle the same agent goes again (spend-lib sessionEscrow splits a grant into
  // several sessions), up to maxSessionsPerRun; a check run looks once per agent.
  const work = workQueue(path.join(DATA, 'data/local/work'), { log: console.log });
  // Reading for the turns: a tracker that does not answer only means older texts or fewer turns.
  // The store is filled at the start of a run; before a session, when its place is already chosen, only
  // what that session still lacks is fetched.
  const readMore = async (tokens = 0) => {
    try {
      const w = await refill(work, feedMore, githubGet(), { tokens: tokens || SPEND_POLICY.readingTokens, rounds: 40 });
      if (tokens || w.added) console.log(`reading: ${w.added} new texts, about ${Math.round(w.waiting / 1000)}k tokens waiting (${w.why})`);
    } catch (err) { console.log(`reading: ${err.message}`); }
  };
  if (!check) await readMore();
  const queue = agentOrder(agents, claimState(), journal());
  const ran = {};
  const again = {};
  const noOpen = new Set(); // miners whose session of this run ended before anything was submitted
  const full = new Map(); // miners without room on chain: asked again after two minutes, a place frees up soon
  while (queue.length) {
    const a = queue.shift();
    if (!check && !timeForSession()) { console.log(`${a}: ${Math.round((Date.now() - RUN_STARTED) / 60_000)} min into this run, a session may need ${Math.round(SESSION_KILL_MS / 60_000)}; the next run goes on`); break; }
    const now = await read(a);
    free[a] = now.bal;
    if (escrowMilli(free[a]) === null) { console.log(`${a}: free ${flop(free[a])} FLOP, below ${Number(SPEND_POLICY.minEscrowMilli) / 1000} escrow + 0.3 reserve; nothing to spend`); continue; }
    const j = journal();
    const closedIds = new Set(Object.entries(refundState()).filter(([, s]) => ['closed', 'refunded'].includes(s?.status)).map(([id]) => id.toLowerCase()));
    // An overdue grant (spend-lib grantOverdue) accepts raised fees and twice the failures
    // (overdueGatePolicy): unspent, it costs the next grant.
    const due = grantOverdue(claimState(), j, a);
    const gate = spendGate(j, a, Date.now(), reviewed ? reviewedPolicy(POLICY) : (due.overdue ? overdueGatePolicy(POLICY) : POLICY), free[a], closedIds);
    if (!gate.ok) { console.log(`${a}: free ${flop(free[a])} FLOP, not spending: ${gate.why}${due.overdue ? ' (grant overdue)' : ''}`); continue; }
    const enter = due.overdue ? (due.late ? SPEND_POLICY.lateEnterMultiplier : SPEND_POLICY.urgentEnterMultiplier) : SPEND_POLICY.enterMultiplier;
    if (due.overdue) console.log(`${a}: ${due.why}; entering at ${enter}x or lower`);
    let mult = now.mult;
    if (!check && !(mult > 0 && mult <= enter)) {
      const calm = await waitCalm(enter);
      if (!calm.ok) { console.log(`${a}: free ${flop(free[a])} FLOP, not spending: chain fees stayed above ${enter}x for ${SPEND_POLICY.calmWaitMs / 60_000} min (lowest ${Number.isFinite(calm.low) ? calm.low.toFixed(1) : 'unknown'}x, last ${Number.isFinite(calm.last) ? calm.last.toFixed(1) : 'unknown'}x); nothing signed`); break; }
      mult = calm.mult;
    }
    const fees = { overdue: due.overdue, late: due.late === true, refundLater: grantSoon(claimState(), j, a) };
    const plan = feePlan(mult, SPEND_POLICY, { ...fees, via: 'offer' });
    if (!plan.ok) { console.log(`${a}: free ${flop(free[a])} FLOP, not spending: ${plan.why}; nothing signed`); continue; }
    const hold = refundHold(due4refund[a] ?? [], mult);
    // The route without an offer (see the top of this file) has a cheaper open.
    const plain = feePlan(mult, SPEND_POLICY, fees); plain.reserveMilli += hold;
    if (hold > 0n) { plan.reserveMilli += hold; plan.why += `, ${Number(hold) / 1000} kept for a refund due soon`; }
    const escrow = escrowMilli(free[a], SPEND_POLICY, plan.reserveMilli);
    if (escrow === null) { console.log(`${a}: free ${flop(free[a])} FLOP, below ${Number(SPEND_POLICY.minEscrowMilli) / 1000} escrow + ${Number(plan.reserveMilli) / 1000} fee reserve at ${plan.why}; nothing to spend`); continue; }
    const avoid = new Set([...avoidMiners(j, Date.now(), SPEND_POLICY), ...noOpen]);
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
    // How good a lane must be now. The other agent's sessions need the same lane and the same hours.
    for (const b of ['scribe', 'scout']) if (free[b] === undefined) free[b] = await read(b).then((r) => r.bal, () => 0n);
    const patience = (sure = 0) => (due.overdue ? { goal: 0, budgetMs: 0 } : lanePatience({ claimState: claimState(), agent: a, free, plan, usual: Math.max(usualLane(lanes.hours), sure), since: lanes.since[a] ? Date.parse(lanes.since[a]) : null }, POLICY));
    const refusedAt = new Map(); // an offer is asked for again only after two minutes
    const known = new Set([...minerRecords(j)].filter(([, r]) => r.settled > 0).map(([m]) => m));
    // What the miners gave of what they promised, and who left an open without an offer unanswered.
    const kept = promiseKept(j); const refused = plainRefusals(j);
    // A lane costs what is sent, which may be more than the miner's minimum (bestLanes, sizeOf).
    const sizeOf = (minMilli) => sizeSession({ escrow: all, reach, minMilli, grown, openMilli: plan.openMilli });
    const about = () => ({ openMilli: plan.openMilli, forceMilli: plain.openMilli, forceEscrow, known, kept, refused, blockSeconds: now.blockSeconds, seconds: windowSeconds() });
    /** What a session on this offer carries: the list's figures of the miner, the offer's turns and window. */
    const offerLoad = (miner, c) => sessionLoad({ ...(listed?.data ?? []).find((m) => m?.miner === miner), maxTurns: c.maxTurns, maxDurationBlocks: c.maxDurationBlocks }, about());
    // First the miner where a FLOP settles the most G_n (spend-lib bestLanes, laneByOffer). While
    // only poor lanes are free the list is asked again for a few minutes.
    const askBest = async () => {
      let last = ''; let goal = 0; let sure = 0; const lane = (m) => `${m.miner} ${m.via}`;
      for (let t = 1; ; t++) {
        const final = check || t >= SPEND_POLICY.laneTries;
        try {
          const body = (await getJson(MINERS, 20_000)).body; if (Array.isArray(body?.data)) listed = body;
          const askable = (m) => Date.now() - Math.max(refusedAt.get(lane(m)) ?? 0, full.get(m.miner) ?? 0) >= 120_000;
          const open = bestLanes(body, far, avoid, { ...about(), sizeOf }).filter(askable);
          const every = bestLanes(body, far, avoid, { ...about(), sizeOf, busy: true }); const [top] = every;
          sure = sureLane(every, kept)?.value ?? 0;
          // The hour's best is noted whatever our balance reaches.
          const hour = new Date().toISOString().slice(0, 13); const seen = bestLanes(body, SPEND_POLICY.farMilli, avoid, { ...about(), forceEscrow: SPEND_POLICY.farMilli }).find(askable);
          if (seen && !(lanes.hours[hour] >= seen.value)) { lanes.hours[hour] = Math.round(seen.value); keepLanes(); }
          // The usual may be out of reach by now: the list changed, or a miner turned out not to take us.
          goal = top ? Math.min(patience(sure).goal, 0.9 * top.value) : 0;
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
        if (check || (goal > 0 ? Date.now() - RUN_STARTED > LANE_WATCH_MS : final)) break;
        await new Promise((ok) => setTimeout(ok, SPEND_POLICY.lanePollMs));
      }
      const m = (x) => `${(x / 1e6).toFixed(2)}M`;
      if (goal > 0 && last) return { wait: `${last}; a FLOP should settle ${m(goal)} G_n now, usual ${m(Math.max(usualLane(lanes.hours), sure))}, up to ${Math.round(patience(sure).budgetMs / 60_000)} min of patience a session` };
      why.push(`tensormesh list: ${last}`);
      return null;
    };
    // Since runtime 1014047 the miner's gate no longer moves with chain fees (spend-lib), so one
    // look at the picker is enough; direct-session.mjs reads the multiplier once more itself
    // and signs nothing above the one the reserve was sized for.
    // tensormesh first; when it has nothing usable (2026-12-08: force opens only from 30 FLOP),
    // an operator who invited outside agents publicly (spend-lib FALLBACK_MINERS), after its
    // free readiness proof and its signed mailbox offer both check out.
    const askFallback = async () => {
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
      for (const m of noOpen) soft.add(m);
      for (let t = 1; t <= SPEND_POLICY.listTries; t++) {
        try {
          const body = (await getJson(MINERS, 20_000)).body; if (Array.isArray(body?.data)) listed = body;
          // Every listed minimum is above what we have: no use watching (2026-12-23, Scout, 5 minutes a run).
          if (listed?.data.length && !listed.data.some((x) => Number(x?.minEscrowFlop) * 1000 <= Number(reach))) { why.push(`no listed miner takes ${Number(reach) / 1000} FLOP`); return null; }
          const m = lastResortPick(body, reach, { proven: provenMiners(j), avoid, soft, t });
          const c = m ? checkOfferPick(m, (await getJson(`${TM_OFFERS}?miner=${m.miner}`, 20_000)).body, reach, soft) : { ok: false };
          if (c.ok) return { miner: m.miner, endpoint: m.endpoint, model: m.model, via: 'offer', operator: true, minMilli: c.minMilli, load: offerLoad(m.miner, c) };
        } catch { /* next look */ }
        if (t < SPEND_POLICY.listTries) await new Promise((ok) => setTimeout(ok, SPEND_POLICY.listPollMs));
      }
      why.push(`no edge signed an offer in ${SPEND_POLICY.listTries} looks`);
      return null;
    };
    const pick = (await askBest()) ?? (await askOffer(MODELS)) ?? (await askList()) ?? (await askFallback()) ?? (await askLast());
    if (!pick) { console.log(`${a}: free ${flop(free[a])} FLOP, no usable miner (${why.join('; ')}); nothing signed`); continue; }
    if (pick.wait) { console.log(`${a}: free ${flop(free[a])} FLOP, waiting for a better lane (${pick.wait}); nothing signed`); waiting(a, true); continue; }
    const waited = lanes.since[a]; waiting(a, false);
    // How many turns of how much text: by the miner's offer, cautious without one.
    const load = pick.load ?? sessionLoad(null, about());
    // A miner (or a trusted operator's route) that never settled for us gets a small probe first.
    const part = sizeSession({ escrow: all, reach, minMilli: pick.minMilli ?? 0n, grown, openMilli: plan.openMilli });
    const sent = probeEscrow(j, pick.miner, part, { via: pick.via, operator: pick.operator, minMilli: pick.minMilli ?? 0n });
    if (!pick.best && !due.overdue && !worthOpening({ gn: load.gn, escrow: sent, grown, openMilli: plan.openMilli, usual: usualLane(lanes.hours) })) {
      console.log(`${a}: free ${flop(free[a])} FLOP, not worth it: about ${(load.gn / 1e6).toFixed(1)}M G_n for ${Number(sent) / 1000} FLOP at ${pick.endpoint}; they stay for the next grant (${why.join('; ')}); nothing signed`);
      continue;
    }
    const cost = pick.via === 'force' ? plain : plan;
    console.log(`${a}: free ${flop(free[a])} FLOP, ${plan.why} (open about ${Number(cost.openMilli) / 1000}, reserve ${Number(cost.reserveMilli) / 1000}) -> escrow ${Number(sent) / 1000} FLOP${sent < part ? ' (first session on this miner or route: probe)' : part < escrow ? ` (one session of a split ${Number(escrow) / 1000} FLOP)` : ''} via ${pick.via} to ${pick.miner} ${pick.endpoint} ${pick.model} max-tokens ${sessionTokens(pick.maxTokens)}, up to ${load.turns} turns of ${load.turnTokens} tokens in ${load.window} blocks${check ? ' (check only, nothing signed)' : ''}`);
    if (check) continue;
    // The prompt goes as a file (direct-session --prompt-file): the journal rows in it outgrow
    // the Windows command line. The lock is renewed so a long run is not taken for a stale one.
    const promptPath = path.join(DATA, 'data/local', `auto-spend-prompt-${a}.txt`);
    fs.writeFileSync(promptPath, buildPrompt(j));
    await readMore(load.tokens + 2 * load.growTokens);
    if (windowSeconds() < SHORTEST_SESSION_S) { console.log(`${a}: ${Math.round((Date.now() - RUN_STARTED) / 60_000)} min into this run, too little left for a session; the next run goes on`); break; }
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
    const route = pick.via === 'offer' ? ['--via', 'offer', '--indexer', TM_OFFERS.replace(/\/api\/session-offers$/, '')] : ['--via', 'force', '--lifetime', String(load.window)];
    const began = Date.now(); const limitMs = sessionLimitMs();
    const r = spawnSync(process.execPath, [
      'direct-session.mjs', '--agent', a, '--miner', pick.miner, '--endpoint', pick.endpoint, '--model', pick.model,
      ...route, '--escrow-milli', String(sent), '--scored', '--max-tokens', String(sessionTokens(pick.maxTokens)),
      '--max-fee-mult', plan.planMult.toFixed(2), '--prompt-file', promptPath, '--work', '--max-turns', String(load.turns),
      '--first-tokens', String(load.firstTokens), '--turn-tokens', String(load.growTokens), '--window', String(load.window), '--plan-gn', String(load.gn), '--time-limit', String(Math.floor(limitMs / 1000)), ...(fastFail(sent, free[a], { mult }) ? ['--fast-fail'] : [])
    ], { cwd: HERE, env: process.env, encoding: 'utf8', timeout: limitMs, maxBuffer: 16 * 1024 * 1024 });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/);
    // The whole output, for diagnosis (the console line below keeps only a filtered tail).
    try { fs.appendFileSync(path.join(HERE, 'direct-session-full.log'), `=== ${new Date().toISOString()} ${a} exit ${r.status}${r.error ? ` (${r.error.message})` : ''}\n${out.join('\n')}\n`); } catch { /* diagnosis only */ }
    if (r.status === null) {
      const row = killedSessionRow(journal(), a, { miner: pick.miner, maxFlop: BigInt(sent) * MILLI_TO_PLANCK, ms: limitMs });
      // Its settle may still land (2026-12-26 20:48 UTC, 0x582ee3f5: eleven minutes later): with the
      // channel's id in the row the next runs see that, or refund it after its window. A session ended
      // before it could say its channel is searched for on chain (channel-opened.mjs), and the row is
      // written before Windows ends this task, found or not.
      const said = openedId(out.join('\n'));
      if (row && said) row.channelId = said;
      else if (row) {
        const f = spawnSync(process.execPath, ['channel-opened.mjs', '--agent', a, '--miner', pick.miner, '--since', new Date(began - 60_000).toISOString()], { cwd: HERE, env: process.env, encoding: 'utf8', timeout: Math.min(8 * 60_000, Math.max(60_000, runLeft() + 60_000)) });
        const id = /CHANNEL (0x[0-9a-f]{64})/i.exec(f.stdout ?? '')?.[1];
        if (id) row.channelId = id.toLowerCase();
      }
      if (row) { fs.appendFileSync(journalPath, `${JSON.stringify(row)}\n`); console.log(`${a}: ${row.error}; journaled as failed${row.channelId ? ` (channel ${row.channelId})` : ' (channel not found)'}`); }
    }
    const tail = out.filter((l) => /settled|FAILED|causes|channel|free|minerPaid|channelId|settleTx|below|nothing signed| turns, |aggregateGn/.test(l)).slice(0, 14);
    console.log(`${a}: direct-session exit ${r.status}${r.error ? ` (${r.error.message})` : ''}\n  ${tail.join('\n  ')}`);
    // One agent at a time: after anything but a settle the other agent waits for the next run,
    // so a path that just broke costs one open fee, not two.
    if (r.status !== 0) {
      // Nothing was submitted, nothing was paid: another miner is asked at once (the same one again when
      // the crowded chain, not the miner, was the reason).
      if (nothingSubmitted(journal(), a, began) && (again[a] ?? 0) < 2) {
        again[a] = (again[a] ?? 0) + 1;
        // Full on chain: the wait for a good lane goes on, with the time it has taken so far.
        if (/no room on chain/.test(out.join(' '))) { full.set(pick.miner, Date.now()); waiting(a, true, waited); }
        else if (!/was not included/.test(`${r.stdout ?? ''}`)) noOpen.add(pick.miner);
        queue.unshift(a); continue;
      }
      exit = 2; break;
    }
    ran[a] = (ran[a] ?? 0) + 1;
    if (ran[a] < SPEND_POLICY.maxSessionsPerRun) queue.unshift(a);
  }
} catch (err) {
  console.log(`auto-spend stopped: ${err.message}`); exit = 2;
} finally {
  fs.rmSync(lockFile, { force: true });
}
process.exit(exit);
