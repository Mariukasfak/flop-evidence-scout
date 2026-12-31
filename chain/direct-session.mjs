#!/usr/bin/env node
/**
 * One direct paid session from an agent's own account to a named miner — the
 * path that books compute spend on the account registered as the agent.
 *
 *   node direct-session.mjs --miner <ss58> --endpoint https://… [--model qwen/qwen2.5-0.5b-instruct]
 *        [--escrow-milli 10] [--agent scout] [--via auto|offer|force] [--prompt "…" | --prompt-file <path>] [--lifetime 600] [--check]
 *
 * --indexer <url> names an offer index for --via offer (https://mailbox.testnet.flop.network).
 * --lifetime sets the force-open channel lifetime in seconds (SDK 0.7+, needs --via force).
 * The SDK default 120 s is what network#166 saw end in AttestationStale; settled
 * examples there ran 600 s.
 * --fast-fail reports a session the miner already refused at once (session-watch.mjs) instead of
 * waiting 30-37 min for the refund window; the escrow stays locked until auto-spend refunds it.
 * --check stops after the genesis and balance check: nothing is signed.
 * --max-turns N (default 1) opens the channel for N turns and --work fills them with unread public
 * text (work-queue.mjs), the first one included, --shelf with that on the agent's own shelf; --prompt is used when nothing unread is left. The
 * session then takes most of its window for the one open fee (multi-turn.mjs). --first-tokens and
 * --turn-tokens (1,000-39,000) say how much text the first and each later turn carries, --window N
 * after how many blocks we mean to be done when an offer keeps the channel open for longer,
 * --close-share N which part of the window stays free for the settle (5: a fifth), and
 * --time-limit N after how many seconds the caller ends this process, settled or not.
 *
 * Network comes from net.mjs (network.json beside the script, env FLOP_FAUCET /
 * FLOP_RPC / FLOP_INDEXER_URL, devnet fallback); the faucet's /chain must report
 * the same genesis as the RPC, and a mismatch stops before signing.
 * Escrow is capped at 0.1 FLOP per run (12 with --scored); a cooperative settle pays
 * the escrow. --max-tokens 1..2048 (default 64).
 *
 * Only open channels to miners whose operator agreed to outside buyers: an open
 * reserves the miner's capacity (flop-labs/network#255). Results append to
 * data/local/flop-direct-sessions.jsonl under FLOP_DATA_DIR. Never prints keys.
 *
 * First settled session 2026-11-23 (SDK 0.9.0, --via force --lifetime 900, escrow 0.01):
 * miner 5HdTbhVY… (miner.ecamliflop.fyi), channel 0xb2623cb5…cd8e, cooperative settle
 * at block 4441082, minerPaid 0.0085 FLOP, aggregate G_n 81, about 7 minutes end to end.
 *
 * Devnet rehearsal 2026-11-13 (miner 5Hb5PRJP…, m1.flop.ariabrain.com): force-open
 * and automatic expiry refund both worked on chain; the miner never acknowledged
 * (two models tried), fees 0.014 FLOP per attempt. Even acknowledged force-opens
 * currently end in AttestationStale and a refund (network#166).
 */
import fs from 'node:fs';
import path from 'node:path';
import { u8aToHex } from '@polkadot/util';
import { runDirectSession, computeChannel } from '@flop-labs/sdk';
import { networkConfig, connect, agentSigner, DATA } from './net.mjs';
import { findTerminal, reconciledRow, withHistory, isPruned } from './settle-find.mjs';
import { sessionWatch, watchedFetch } from './session-watch.mjs';
import { tuneRuntime, closeDelivery, quickSigner, noRoomWords, pinnedIdentity } from './session-runtime.mjs';
import { installExtraTurns, runExtraTurns, pauseMs, sharesOf, turnsFor, TURN_POLICY, DEEP_MODEL, DEEP_PIN } from './multi-turn.mjs';
import { workQueue, shelfOf } from './work-queue.mjs';
import { ENDPOINT as TENSORMESH, roomOf } from './spend-lib.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
const cfg = networkConfig();
// --indexer: where the SDK lists signed session offers for --via offer|auto (it needs
// GET /api/session-offers; testnet.flopscan.io answers 404 there, the official mailbox serves it).
const INDEXER = opt('indexer') ?? cfg.indexer;
let RPC = cfg.rpc;
const agent = opt('agent', 'scout');
const miner = opt('miner');
const endpoint = opt('endpoint');
const model = opt('model', 'qwen/qwen2.5-0.5b-instruct');
const TURNS = turnsFor(model); // how long a question may be and what it counts go by the model
const via = opt('via', 'auto');
const milli = BigInt(opt('escrow-milli', '10'));
const lifetime = opt('lifetime') ? Number(opt('lifetime')) : undefined;
if (lifetime !== undefined && (!Number.isSafeInteger(lifetime) || lifetime < 60 || lifetime > TURN_POLICY.mostWindow || via !== 'force')) { console.log(`--lifetime must be 60..${TURN_POLICY.mostWindow} seconds and needs --via force`); process.exit(1); }
// --prompt-file: auto-spend's prompt outgrows the Windows command line (32,767 chars) as the
// journal grows (14,917 chars on 2026-12-17, ~170 more per settle), so it comes as a file.
const promptFile = opt('prompt-file');
// Our caller gets the output only when we are done; the log says it meanwhile, and after a restart of the
// computer which channel was open (spend-lib cutOffRow).
const sessionLog = path.join(DATA, 'data/local', `session-${agent}.log`);
const say = (line) => { const l = `${new Date().toISOString().slice(11, 19)} ${line}`; console.log(l); try { fs.appendFileSync(sessionLog, `${l}\n`); } catch { /* only for looking */ } };
const maxTurns = Number(opt('max-turns', '1'));
if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > TURN_POLICY.maxTurns) { console.log(`--max-turns must be 1..${TURN_POLICY.maxTurns}`); process.exit(1); }
const size = (name, dflt) => { const n = Number(opt(name, String(dflt))); if (!Number.isSafeInteger(n) || n < 1000 || n > TURNS.mostTokens + 500) { console.log(`--${name} must be 1000..${TURNS.mostTokens + 500}`); process.exit(1); } return n; };
const firstTokens = size('first-tokens', TURN_POLICY.firstTokens);
const turnTokens = size('turn-tokens', TURN_POLICY.turnTokens);
const window = opt('window') === undefined ? null : Number(opt('window'));
if (window !== null && !(Number.isSafeInteger(window) && window >= 300)) { console.log('--window must be 300 blocks or more'); process.exit(1); }
const share = (name) => { const n = opt(name) === undefined ? null : Number(opt(name)); if (n !== null && !(Number.isSafeInteger(n) && n >= 3 && n <= 15)) { console.log(`--${name} must be 3..15`); process.exit(1); } return n; };
const closeShare = share('close-share'); const coverShare = share('cover-share');
const timeLimit = opt('time-limit') === undefined ? null : Number(opt('time-limit'));
if (timeLimit !== null && !(timeLimit >= 600)) { console.log('--time-limit must be 600 seconds or more'); process.exit(1); }
// --plan-gn: what the caller expects to settle, --plan-rate: the G_n a block it counts with, for the journal (spend-lib promiseKept compares).
const planGn = opt('plan-gn') === undefined ? undefined : Number(opt('plan-gn')); const planRate = Number(opt('plan-rate')) > 0 ? Number(opt('plan-rate')) : undefined;
if (planGn !== undefined && !(Number.isSafeInteger(planGn) && planGn > 0)) { console.log('--plan-gn must be a positive whole number'); process.exit(1); }
const endsAt = timeLimit === null ? null : Date.now() + (timeLimit - process.uptime()) * 1000;
// --shelf: the run filled this agent's shelf. A run from before 2026-12-28 says --work only and fills none.
const queue = args.includes('--shelf') ? shelfOf(path.join(DATA, 'data/local/work'), agent, { log: say }) : args.includes('--work') ? workQueue(path.join(DATA, 'data/local/work'), { log: say }) : null;
const firstJob = queue?.next({ tokens: firstTokens }) ?? null;
const prompt = firstJob?.prompt ?? (promptFile ? fs.readFileSync(promptFile, 'utf8') : opt('prompt', 'In one sentence, what does a compute channel settle on the FLOP network?'));
if (!prompt.trim()) { console.log('empty prompt'); process.exit(1); }
const maxTokens = Number(opt('max-tokens', '64'));
if (!miner || !endpoint) { console.log('need --miner <ss58> and --endpoint https://…'); process.exit(1); }
if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 2048) { console.log('--max-tokens must be 1..2048'); process.exit(1); }
const maxFeeMult = opt('max-fee-mult') === undefined ? undefined : Number(opt('max-fee-mult'));
if (maxFeeMult !== undefined && !(maxFeeMult > 0)) { console.log('--max-fee-mult must be a positive number'); process.exit(1); }
// Scored phase (vouchers live since testnet block 448,896, @flop_labs 2026-11-30): an agent's
// voucher equals the escrow it spends in a settled session, so --scored lifts the 0.1 FLOP
// rehearsal cap and keeps FEE_RESERVE free for open and settle fees.
const scored = args.includes('--scored');
// 30 FLOP (was 12, a grant of 10 plus leftovers): the largest miner's minimum auto-spend goes to
// (spend-lib SPEND_POLICY.farMilli).
const capMilli = scored ? 30_000n : 100n;
if (milli <= 0n || milli > capMilli) { console.log(`escrow must be 1..${capMilli} milli-FLOP${scored ? '' : ' (pass --scored for up to 30000)'}`); process.exit(1); }
const maxFlop = milli * 10n ** 15n;
const FEE_RESERVE = 300n * 10n ** 15n;
// How many blocks a chain call of this session has to get into one, before it is signed again (quickSigner).
const CALL_LIFE = 12;

const logPath = path.join(DATA, 'data/local/flop-direct-sessions.jsonl');
// Receipts carry bigint fields (completionTokens and others). 2026-11-23 a settled,
// paid session was reported FAILED because JSON.stringify threw on one of them.
const jsonSafe = (_k, v) => (typeof v === 'bigint' ? v.toString() : v);
// Rows name the route and operator, so auto-spend can tell a proven lane from a new one.
const log = (e) => {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), agent, rpc: RPC, miner, model, maxFlop: maxFlop.toString(), via, endpoint, operator: TENSORMESH.test(String(endpoint)) ? 'tensormesh' : undefined, planGn, planRate, ...e }, jsonSafe)}\n`);
};

const signer = await agentSigner(agent);
let api; let chainInfo;
try { ({ api, info: chainInfo, rpc: RPC } = await connect(cfg)); } catch (err) { console.log(err.message); process.exit(1); }
const free = async () => (await api.query.system.account(signer.address)).data.free.toBigInt();
const before = await free();
console.log(`${new Date().toISOString()} ${agent} ${signer.address} free ${before} escrow ${maxFlop} model ${model} miner ${miner} (${chainInfo.chain})`);
if (before < maxFlop + FEE_RESERVE) { console.log(`free ${before} is below escrow ${maxFlop} + fee reserve ${FEE_RESERVE}: nothing signed`); await api.disconnect(); process.exit(1); }
// --max-fee-mult: the chain fee multiplier the caller sized its fee reserve for. Our own open
// costs about 0.009 FLOP per 1x since runtime 1014047 (0.78 FLOP at 100x) and the multiplier
// moves within blocks, so it is read once more here, right before signing.
let feeMult = null;
try { feeMult = Number((await api.query.transactionPayment.nextFeeMultiplier()).toBigInt() / 10n ** 12n) / 1e6; } catch { /* stays unknown */ }
if (maxFeeMult !== undefined && !(feeMult !== null && feeMult <= maxFeeMult)) { console.log(`chain fee multiplier ${feeMult ?? 'unknown'} is above the allowed ${maxFeeMult}: nothing signed`); await api.disconnect(); process.exit(1); }
if (args.includes('--check')) { console.log('check only: nothing signed'); await api.disconnect(); process.exit(0); }
// The log first: a session cut off right after its start row must not be taken for the one before it.
try { fs.writeFileSync(sessionLog, `${new Date().toISOString()} ${agent} at ${endpoint}\n`); } catch { /* only for looking */ }
log({ event: 'start', chain: chainInfo.chain, genesis: chainInfo.genesisHash, freeBefore: before.toString(), feeMult });

// Every verified turn, for the journal: its G_n and how many notes its answer held.
const turns = []; let ended = null; let firstDone = false; let rate = null; // G_n a block the channel may settle
let close = closeShare === null ? null : { share: closeShare }; // the part of the window kept for it; blocks: handed (the settlement given to the miner), covered (the allowance holds the work), settled
const turnFields = () => (turns.length ? { turns: turns.length, ...(rate ? { rate } : {}), ...(close ? { close } : {}), turnGn: turns.map((t) => t.gn), turnSeconds: turns.map((t) => t.seconds), notes: turns.reduce((n, t) => n + t.notes, 0), ...(ended ? { turnsEnded: ended } : {}) } : {});
// The finalized head before signing: where a lost settle outcome is looked up (settle-find.mjs).
let startBlock = null; let quick = null;
try { startBlock = (await api.rpc.chain.getHeader(await api.rpc.chain.getFinalizedHead())).number.toNumber(); } catch { /* no lookup then */ }
let exit = 0;
try {
  // The SDK refuses opens above 50x by default (0.16.0); --max-fee-mult is the ceiling our fee
  // reserve was sized for (auto-spend feePlan: up to 400x for a late grant), so it replaces that
  // default (2026-12-12 10:22 UTC: Scout's late grant refused at 51.8x, nothing signed).
  const feeCap = maxFeeMult !== undefined ? { maxFeeMultiplierRaw: BigInt(Math.ceil(maxFeeMult * 1e6)) * 10n ** 12n } : {};
  let lost = null;
  if (args.includes('--fast-fail')) {
    const watch = sessionWatch();
    globalThis.fetch = watchedFetch(watch, globalThis.fetch);
    lost = new Promise((_, reject) => {
      setInterval(() => {
        const why = watch.dead();
        if (why) reject(Object.assign(new Error(`miner failed the session: ${why}${watch.channelId ? ` (channel ${watch.channelId})` : ''}`), { channelId: watch.channelId }));
      }, 5_000).unref();
    });
  }
  // An open the miner has no room for fails on chain and costs its fee all the same, 1.1 FLOP at
  // 100x (2026-12-19 edge-17, 12-20 edge-38: MinerCapacityFullyReserved): so the chain is asked first.
  // Without an offer the miner could not acknowledge it, which costs the same.
  // Without an offer by the best block, as the run saw the place (deep-rooms.mjs): the finalized one is some 15 s behind, and by it a place that
  // has just come free is still taken.
  const noRoom = async (waitMs = 10_000) => {
    if (via !== 'offer' && !TENSORMESH.test(String(endpoint))) return null;
    // Between two signings ten seconds at the most: an offer in the call runs out meanwhile.
    const room = await Promise.race([(via === 'force' ? api.rpc.chain.getBlockHash() : Promise.resolve()).then((best) => computeChannel.readMinerCapacityState(api, miner, best)).then((s) => (s ? roomOf(s, computeChannel.minerCapacity(s), via === 'force' ? planRate : null) : null)).catch(() => null), new Promise((r) => setTimeout(r, waitMs, null))]);
    return room && !room.fits ? `the miner has no room on chain (${room.reason}: ${room.reserved} of ${room.cap} G_n/s reserved, a session takes ${room.rate}). No channel was submitted` : null;
  };
  {
    const full = await noRoom(120_000); if (full) throw new Error(full);
  }
  const options = { api, signer, miner, model, endpoint, maxFlop, maxTokens, via, indexerUrl: INDEXER, prompt, ...feeCap, ...(lifetime ? { maxDurationSeconds: lifetime } : {}) };
  // The SDK exports its session flow but not the runtime it builds for itself, so by file.
  const { createDirectSessionRuntime } = await import(new URL('./node_modules/@flop-labs/sdk/dist/compute-channel/direct-session-chain.js', import.meta.url).href);
  const { notifyMinerClose, signSessionRequest, decodeTextTurnOutput, ChannelSession } = computeChannel;
  const rt = tuneRuntime(await createDirectSessionRuntime(options), {
    maxTurns, log: say, notTaken: () => quick?.dead ?? null, noRoom, landTries: 12, offerRoom: 2 * CALL_LIFE, deliverClose: closeDelivery(endpoint, { notifyMinerClose, signSessionRequest, u8aToHex }),
    findOutcome: (id, from) => findTerminal(api, u8aToHex(id), Number(from), { waitMs: 60_000 }), onClose: (blocks) => { close = { ...close, ...blocks }; }
  });
  if (model === DEEP_MODEL) rt.resolveIdentity = () => pinnedIdentity(api, model, DEEP_PIN, computeChannel);
  // One tip for all of them: what is kept back for fees (spend-lib feePlan) counts with no more.
  quick = quickSigner(api, signer, { era: 32, life: CALL_LIFE, sameTip: Infinity, everyMs: 2000, log: say }); rt.chain.chain.prepareSigned = quick;
  const answer = (receipt) => new TextDecoder().decode(decodeTextTurnOutput(receipt.output));
  installExtraTurns(ChannelSession, async ({ session: live, chatTurn, request, first, seconds, channelId }) => {
    const id = u8aToHex(channelId);
    const keep = (job, receipt, turn, took) => {
      const n = job ? queue.done(job, { answer: answer(receipt), agent, channelId: id, turn, gn: receipt.gN.toString(), tokens: [job.tokens, Number(receipt.promptTokens ?? 0)] }) : 0;
      turns.push({ gn: receipt.gN.toString(), notes: n, seconds: Math.round(took) });
      say(`turn ${turn}: ${receipt.gN} G_n, ${receipt.promptTokens ?? '?'}+${receipt.completionTokens ?? '?'} tokens${job ? ` (planned ${job.tokens}), ${job.items.length} texts, ${n} notes` : ''}, ${Math.round(took)} s`);
    };
    firstDone = true; keep(firstJob, first, 0, seconds);
    if (maxTurns < 2 || !queue) return;
    const { channel } = await rt.snapshot(channelId);
    if (channel?.snapshotCap) { rate = Number(channel.snapshotCap); say(`the channel may settle ${rate} G_n a block`); }
    // An offer carries its own turn limit; a force open the one we asked for.
    const limit = Math.min(maxTurns, (await api.query.computeChannel.channels(channelId)).unwrap().sla.maxTurns.toNumber());
    try { ended = await runExtraTurns({
      session: live, chatTurn, request, first, firstTokens: firstJob?.tokens ?? 0, firstSeconds: seconds, basePerTurn: rt.basePerTurn, maxTurns: limit, window, endsAt, refusals: () => rt.refusals, log: say,
      snapshot: () => rt.snapshot(channelId), pause: (blocks) => new Promise((r) => setTimeout(r, pauseMs(blocks))),
      work: {
        next: (scale, most) => queue.next({ tokens: Math.round(Math.min(turnTokens, most) / scale) }),
        done: keep, release: (job, why, failed) => queue.release(job, why, { failed })
      }
    }, sharesOf(closeShare, coverShare, TURNS)); } finally { rt.closeNow(); }
    say(`${live.turnsVerified()} turns, ${live.aggregateGn()} G_n: ${ended}`);
  }, say);
  const session = runDirectSession(options, rt);
  // The loser of the race may still reject while the failure is journaled.
  if (lost) { session.catch(() => {}); lost.catch(() => {}); }
  const r = await (lost ? Promise.race([session, lost]) : session);
  const after = await free();
  const rc = r.receipts[0] ?? {};
  // The SDK falls back to forceSettle when the miner does not submit the cooperative settle:
  // that only POSTS the receipt (SettlementPosted) and opens a challenge window of 604,800 blocks
  // (~12.6 days at 1.8 s); the escrow stays locked, no voucher is issued and the faucet does not
  // see finalized miner-paid spend until finalize. 2026-12-14 18:14-18:21 UTC: three Scout
  // sessions (28.4 FLOP) went this way at ~89x and were journaled as 'settled'.
  const forced = r.settlement.challengeEnd != null;
  if (forced) exit = 3;
  const out = {
    event: forced ? 'posted' : 'settled', channelId: u8aToHex(r.channelId), settleTx: r.settleTx,
    ...(forced ? { challengeEnd: r.settlement.challengeEnd.toString(), finalRoot: r.settlement.finalRoot ?? null } : {}),
    minerPaid: r.settlement.minerPaid?.toString() ?? null, burned: r.settlement.burned?.toString() ?? null,
    aggregateGn: r.settlement.aggregateGn?.toString() ?? null, cooperative: r.settlement.cooperative ?? null,
    finishReason: rc.finishReason ?? null, completionTokens: rc.completionTokens?.toString() ?? null,
    freeAfter: after.toString(), spentTotal: (before - after).toString(), ...turnFields(), ...(firstJob ? {} : { reply: r.reply.slice(0, 4000) })
  };
  log(out);
  console.log(JSON.stringify(out, jsonSafe, 2));
} catch (thrown) {
  // An open that was not included in its short life never will be: no channel, no fee. One that every node refused may still have some of that life left.
  const late = quick?.dead && /open (?:submission )?outcome unknown/.test(thrown.message) && (!quick.dead.refused || await quick.gone());
  // The SDK wraps our own reason not to sign again (tuneRuntime noRoom); auto-spend looks for its words.
  const full = late ? noRoomWords(thrown) : null;
  const err = full ? new Error(full) : late ? new Error(`the opening was not included before block ${quick.dead.death} and no longer can be. No channel was submitted`) : thrown;
  exit = 2;
  const after = await free().catch(() => null);
  const channelId = err.channelId ? (typeof err.channelId === 'string' ? err.channelId : u8aToHex(err.channelId)) : null;
  const causes = [];
  for (let c = err.cause; c && causes.length < 4; c = c.cause) causes.push(c.errors ? c.errors.map((x) => x.message).join(' | ') : c.message);
  // SDK 0.16.0 on the upgraded runtime loses every cooperative settle outcome (settle-find.mjs):
  // the finalized Settled event says what happened, so the journal records that. A miner may also
  // settle on its own after the last acknowledged turn, before we hand the settlement over.
  let found = null;
  if (channelId && startBlock !== null && /cooperative settlement outcome unknown|cannot settle without a finalized Open channel|channel terminal outcome/.test(err.message)) {
    try {
      found = await findTerminal(api, channelId, startBlock).catch((e) => {
        if (!isPruned(e)) throw e;
        return withHistory(() => connect(networkConfig()), (a) => findTerminal(a, channelId, startBlock, { waitMs: 60_000 }));
      });
    } catch (e) { causes.push(`settle lookup: ${e.message}`); }
  }
  if (found?.method === 'Settled' && found.cooperative) {
    exit = 0;
    const out = { ...reconciledRow(found, { sdkError: [err.message, ...causes].join(' || '), freeBefore: before, freeAfter: after }), ...turnFields() };
    log(out);
    console.log(JSON.stringify(out, jsonSafe, 2));
  } else {
    // A turn that was sent and brought no verified answer: after two such the text is left out.
    if (firstJob && !firstDone && /turn 0 timed out|turn failed|\/session\/turn/.test([err.message, ...causes].join(' '))) queue.release(firstJob, err.message, { failed: true });
    log({ event: 'failed', error: err.message, causes, channelId, freeAfter: after?.toString() ?? null, ...turnFields(), ...(found ? { chainOutcome: found.method, chainOutcomeBlock: found.block, chainOutcomeTx: found.txHash } : {}) });
    console.log(`FAILED ${err.message}\n causes: ${causes.join(' || ')}\n channel ${channelId} (inspect finalized state before any retry) free after ${after}${found ? `; chain says ${found.method} at block ${found.block}` : ''}`);
  }
}
await api.disconnect();
process.exit(exit);
