/**
 * More than one paid turn per channel.
 *
 * Opening a channel costs the same (0.79 FLOP at 100x) whether it carries one turn or ten, and the
 * airdrop counts the G_n of the whole settled channel. runDirectSession buys one turn; nearly every
 * other buyer on the miners we use buys several (2026-12-23: of their last 726 settled channels 17
 * were opened for one turn; median 1.1M G_n at 9-20 turns, up to 58M above that). Ours settled 0.7M.
 * They open on the miner's signed offer, which names the turns. A force open names our own, and since
 * 2026-12-24 the miners say what they ask for one (spend-lib plainTerms).
 *
 * What bounds a session is the pallet's allowance: a settle passes only when G_n <= capacity x
 * blocks since the open, inside the channel's window. Only the settle has to wait for it, the answers need not
 * (aheadBlocks): what is answered and handed over early is proved by the time the allowance holds it. One turn that fails
 * costs only itself.
 *
 * Every turn carries reading nobody here has read yet (work-queue.mjs). No unread text, no turn.
 *
 * 2026-12-23: overnight the miners raised their smallest escrow from about 1 FLOP to 8-12 and list
 * their own limits: turns (4 to 1,024), window (2,400 to 7,200 blocks), G_n a block for one session
 * (4,700 to 31,700). What a session can settle now differs tenfold between them at the same price,
 * so sessionLoad sizes each session by the miner it goes to.
 *
 * 2026-12-24: what a miner lets a channel settle is known only once it is open (edge-58 gave another
 * buyer twice the listed rate, 45 times of 45), so the turns follow the channel's own rate, each as
 * long as the miner can read, until the allowance or the turns are used up. Long turns cost least: an
 * answer takes 15-60 s whatever was read, and a long text brings more G_n a token.
 */
export const TURN_POLICY = Object.freeze({
  // Blocks kept free before the window ends. A settle lands 13-150 blocks after it is allowed; when the
  // miner's answer to our open took long to land, so will the settle (closing). A longer window keeps a fifth
  // of itself: 2026-12-28 edge-58 settled one session 16 minutes after its last turn, and two more (93.7M and
  // 94.7M G_n) not at all in the 310 blocks that were left them. A miner proves and settles all its sessions through
  // one account, and that one carries 64 at a time, the next largest 24: at `crowd` or more a quarter is kept. Of the
  // 371 long sessions edge-58 had to prove that day and the day before, 38% were settled 10 minutes after the first
  // proof, 67% after 21, 78% after 30. By them a reserve of 720 blocks settles 59M G_n a session, 850 to 1,000 settle
  // 61M, 1,300 58M, and one that follows the miner's latest settles no more than a fixed one.
  closeBlocks: 240n,
  closeShare: 5n,
  crowdShare: 4n,
  crowd: 40,
  // The parts are those of 3,600 blocks at the most: since 2026-12-29 the miners sell 7,200 at the same price, and a settle takes no longer
  // for them. Of 67 sessions of the busiest buyer that lasted over 3,700 half were settled 133 blocks after the allowance held their
  // work, nineteen in twenty after 449, the last after 522. mostWindow: the longest we ask for.
  shareBlocks: 3600n,
  mostWindow: 7200,
  // What the miner proved before the allowance held it needs only its settle behind that block: an eighth of the window, 450 blocks of 3,600,
  // twelve minutes of the caller's clock (of 261 stretches of 900 blocks on 2026-12-27/28 nine in ten ended 3 minutes later than their pace
  // before had said, the worst 7). Only while our own sessions show it (spend-lib settlesEarly), never at the miner with 64 places. 62,600 G_n
  // a block settle 193M G_n then, 177M before.
  earlyShare: 8n,
  earlyMs: 12 * 60_000,
  // What one turn takes: up to 60 s at the miner plus its acknowledgements.
  turnBlocks: 30n,
  // How far the questions may run ahead of the allowance. Until 2026-12-28 each one waited until its work could be settled when it
  // was done. A miner proves a session only after its end, in 3 to 35 minutes at the edges, and settles then: 10 to 20% of what the
  // channel allows went unused. The SDK's own long sessions never wait (long-session.js planLive), and others here had whole sessions
  // of 20 turns answered in 175 to 580 blocks, up to 1,000 before the allowance held them; 18 of 18 that were closed so early settled
  // 6 to 41 blocks after it did at two small edges (7 of two and three answers), 42 to 387 at edge-58 (11 of twenty). A miner that refuses is asked at the old pace (paced).
  aheadBlocks: 900n,
  // The same two by the clock, for a caller that ends us after a while (endsAt). 2026-12-22..23: in
  // 14 of 193 cases the next hour's blocks came over 1.19 times slower than the 300 we planned with,
  // and a session planned in blocks alone would have been ended before its settle. 2026-12-28: of 34 long
  // sessions at the small edges half were settled 11 minutes after the miner's first proof, nine in ten after 17, the last after 26.
  // Until then we go on handing the settlement over: a proof that dies in full blocks is sent again for that. They are
  // counted from the start of the last turn, which takes one to three of them (7 before).
  settleMs: 20 * 60_000,
  // The same for the work itself: so long before the caller ends us the allowance holds it. As long as before for now: first the
  // sessions have to show that a close handed over early settles as soon as that (direct-session journals handed, covered, settled).
  coverMs: 19 * 60_000,
  // Share of the capacity we plan with: a recalibration may lower it before the settle, and the
  // blocks that pass until then make up for that. Was 88, then 95; at edge-58 the busiest buyer had 98% of what
  // its channel may settle when the miner's first proof came (the middle one of 271 settled sessions, one in ten
  // over 102%), and no settle comes less than a minute later (2026-12-28).
  capPct: 99n,
  // The list sells up to 240 answers without an offer (since 2026-12-28 20:10 UTC; 120 that afternoon, 100 that morning, 60 before).
  // How many of them a session buys goes by what it can settle and read (spend-lib plainTerms).
  maxTurns: 240,
  // What one session reads, however many places it has: a quarter of its miner's capacity a second (cap_gflops), readMost at the most. The middle
  // answers of 15 sessions of 2026-12-28 gave 28,000 to 40,000 G_n a second at the edges of 133,000, 50,000 at one of 215,000, 69,000 to 84,000 at
  // two of 292,000, and 94,000 to 101,000 at edge-58, which has 2,029,000.
  readPart: 4,
  // Answers are bought for a third of it (spend-lib plainTerms): one costs 0.02 FLOP and counts 1.72M G_n when it is used, nearly four times what
  // a FLOP brings else, so they pay when one in four of them is used. The busiest buyer settles 0.31 to 0.41 of the capacity with eight places (924
  // sessions over 100M G_n at 86 edges, 2026-12-29). MEASURE BOTH AGAIN with the first sessions whose answers are short where it counts (shortAnswer).
  buyPart: 3,
  readMost: 100_000,
  unknownTurns: 4,             // a miner that is not on the list: the lowest limit seen there
  // G_n of a prompt token on qwen3-14b, until the session's own turns tell. It grows with the
  // prompt: 34.8 at 9,000 tokens, 36.1 at 13,000, 39.4 at 22,000, 44 at 36,000.
  gnPerToken: 31.9,
  gnSlope: 3.35e-4,
  // The window asked for is the miner's own limit (7,200 blocks, about four hours), where the caller has no less time than that: it costs the
  // same as a shorter one, and what it has left after the last turn is the miner's time to settle. It runs lateMs longer than the caller lets
  // us live (spend-lib plainTerms): four sessions of ours that were ended before their settle were settled 6 to 34 minutes later. More would
  // only keep the escrow of a lost session longer. Until 2026-12-28 we asked for as many blocks as pass, at the
  // chain's pace, in the seconds the caller has: 2,871 to 3,399, a fifth of them kept free. Those seconds only end the turns now,
  // settleMs earlier. auto-spend always names them (spend-lib runTimes); sessionSeconds is for a caller that does not.
  // By the clock of a quick chain: over 300 blocks one took 1.17 to 3.22 s, 1.98 in the middle (4,335 looks, 12-27 to 12-29), and by the pace of the
  // open's own minute the window would have ended less than 34 minutes after us in 27 of 100 cases, by quickBlock never less than 41.
  lateMs: 45 * 60_000,
  quickBlock: 1.75,
  sessionSeconds: 3720,
  minWindow: 1200,
  slowBlock: 2.3,              // seconds, when the pace is not known
  // Reading per turn. The miner reads as fast as the sessions beside ours let it: turnSeconds of
  // that speed by the list is what we plan with. In the session itself it is mostSeconds of the best
  // speed among the last three turns: at edge-45 (2026-12-23) every answer took 57 s, of 6,000 tokens
  // as of 30,000, and by the last turn alone the questions shrank until 29.6M G_n had become 7.9M.
  // Answers of 60-92 s came through; one that does not is asked again smaller (turnFault). mostSeconds
  // was 75 until 2026-12-27: at a full gc miner an answer waits its turn for one to three minutes, 5,000
  // tokens as long as 37,000 (4,364: 150 s; 36,823: 157 s), so questions shrank to 5,000 and 20 answers
  // brought 3.8, 5.4 and 5.9M G_n of 30M planned. None of some 1,050 later turns ran out of time, up to 240 s;
  // the SDK gives up at 255. The allowance of one place lets a full turn go every 100 to 180 s anyway. The
  // context is 40,960 tokens, answer included, and our own count of a text is up to a fifth off; from
  // the second turn on it is corrected by what the miner counted (of 1,004 full questions the middle one held
  // 1.5% less than asked for, one in ten 1.6% more or beyond, the worst 9.1%; none was refused, up to 40,901
  // tokens). The first turn is smaller: when it fails the whole session is lost.
  turnSeconds: 55,             // 40 until 2026-12-28: 29 full questions at edge-36 took 51 s in the mean, 33,000 G_n a second where the list's figures gave 24,700
  mostSeconds: 170,
  turnFaults: 3,               // failed turns in a row a session asks again; in all of it until 2026-12-28, too few for 100 answers
  quickSeconds: 10,            // an answer takes 17 to 90 s: an error that is there sooner did not come from the reading
  patienceMs: 10 * 60_000,     // so long such errors, a shut door or a line that is down are asked again, 6 to 20 s apart: an engine that starts again takes minutes, and the session is paid
  turnTokens: 13_000,
  leastTokens: 6_000,
  mostTokens: 38_500,          // was 37,500 until 2026-12-28
  firstTokens: 9_000,
  mostFirstTokens: 16_000,
  firstShare: 0.5,
  // How long an answer is. A loaded miner writes one token of every answer it has in hand between two pieces of somebody's question, so the
  // time goes by the tokens of the answer more than by those of the question: at edge-45 57 s after 6,000 tokens as after 30,000 (2026-12-23),
  // at six gc miners 79 to 140 s after 4,000 to 9,000 and 60 to 91 s after 37,000 (12-27). Of the work the 300 tokens of an answer are one part in
  // a hundred, and the notes begin with the most useful. 2026-12-29 edge-64: 64 s an answer where four places held one every 43 s. So answers are
  // shortAnswer tokens long while less than leadBlocks of work lie ahead of the allowance (what the end of a session can use: closing less covering).
  // The first trialTurns questions are asked with each length by turns; only when the short ones come to less than trialPart of the long ones'
  // speed are all of them long from then on. Six of each often say the wrong thing (one time in four where a short one is quicker by a third),
  // and a short answer loses half a hundredth of its question, a long one up to a fifth of the session.
  shortAnswer: 100,
  leadBlocks: 300,
  trialTurns: 12,
  trialPart: 0.85
});

/** The operator's second model: since 2026-12-31 06:27 UTC nine edges serve it, edge-58 with its 16 places among them. */
export const DEEP_MODEL = 'deepseek-ai/deepseek-v4.1-flash-1017';
/**
 * The same for a session on DEEP_MODEL. Its context is 131,072 tokens and a question of the usual buyer there counts 4.38 to 4.40M G_n, 117,500
 * tokens by the SDK's own reference work (33.7 G_n a token at 1,000 tokens, 34.5 at 16,000, 37.3 at 118,000).
 */
export const DEEP_TURNS = Object.freeze({ ...TURN_POLICY, gnPerToken: 34.1, gnSlope: 2.74e-5, mostTokens: 117_500 });
/** What the registry calls it, and the one of its two decode policies that every open channel at the operator's edges was served under (16 of 16 on 2026-12-31). */
export const DEEP_PIN = Object.freeze({ modelHash: '0x7cc5e6b564d0c7ab77e8e0dbfe7a9ee7b1cbd70eb861e1f82bfed9ed398920f9', policy: '0x4b13250fab6b97a8a3ee445aaee5ac3b49bf27831a19a83f1bc8d3376124492c' });
export const turnsFor = (model) => (model === DEEP_MODEL ? DEEP_TURNS : TURN_POLICY);

const min = (a, b) => (a < b ? a : b);
/** How long to sleep while a turn has to wait this many blocks (1.3-2.3 s each): the public RPC is asked again every 2-20 s. */
export const pauseMs = (blocks) => Math.min(20_000, Math.max(2_000, blocks * 1000));
const ceilDiv = (a, b) => (a + b - 1n) / b;

/** G_n of a turn that reads this many tokens, and the other way round (qwen3-14b). */
export const promptGn = (tokens, p = TURN_POLICY) => Math.round(tokens * (p.gnPerToken + p.gnSlope * tokens));
export const tokensFor = (gn, p = TURN_POLICY) => Math.floor((Math.sqrt(p.gnPerToken ** 2 + 4 * p.gnSlope * gn) - p.gnPerToken) / (2 * p.gnSlope));

/**
 * What one session with this miner can carry. m: its row on the operator's list (GET /api/miners:
 * maxTurns, maxDurationBlocks, session_gflops = G_n a block for one session, cap_gflops = G_n a
 * second of the whole miner, in_progress), or null when it is not listed. seconds: how long the
 * caller lets the session run. early: our last sessions were settled as soon as the allowance held their work.
 * closeShare is the part of the window kept for the proof and the settle, coverShare the part behind the block at which the
 * allowance holds the work, both for the session (--close-share, --cover-share).
 * The miner's speed is shared with about half of the sessions beside ours, the others wait for their
 * allowance: edge-03 with 16-23 of them read 12,700-15,100 G_n a second of ours, a tenth of its
 * capacity (2026-12-22). turnTokens is what that lets us expect; the session measures every turn and
 * goes up to growTokens (runExtraTurns), the most a turn may read at a miner whose limits we know.
 * Returns { turns, window (blocks), closeShare, coverShare, firstTokens, turnTokens, growTokens, gn (what should settle), rate (G_n a block that counts with), tokens (reading it takes) }.
 */
export function sessionLoad(m, { blockSeconds = null, seconds = null, early = false } = {}, policy = TURN_POLICY) {
  const num = (v) => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);
  const soon = early && num(m?.session_gflops) !== null && num(m.places) !== null && num(m.places) < policy.crowd && !(2 * num(m.cap_gflops) < 3 * num(m.session_gflops));
  const turns = Math.min(policy.maxTurns, Math.max(1, Math.floor(num(m?.maxTurns) ?? policy.unknownTurns)));
  const speed = num(blockSeconds) ?? policy.slowBlock;
  const window = Math.floor(num(m?.maxDurationBlocks) ?? policy.minWindow);
  const closeShare = (num(m?.in_progress) ?? 0) >= policy.crowd ? policy.crowdShare : policy.closeShare; const coverShare = soon ? policy.earlyShare : closeShare;
  // The last turn ends where the settle begins, by the channel's window or by the clock of whoever ends us.
  const until = (share, ms) => Math.max(0, Math.min(window - Number(closing(0n, BigInt(window), { ...policy, closeShare: share })),
    Math.max(policy.minWindow, Math.floor((seconds ?? policy.sessionSeconds) / speed)) - Math.ceil(ms / 1000 / speed)) - Number(policy.turnBlocks));
  const usable = until(coverShare, soon ? policy.earlyMs : policy.settleMs);
  const rate = num(m?.session_gflops); const cap = num(m?.cap_gflops);
  // The questions end where they always did (nextTurn): what is settled early adds blocks to the allowance, none to the reading.
  const reads = cap === null ? Infinity : Math.min(policy.readMost, cap / policy.readPart) * speed * until(closeShare, policy.settleMs);
  const allowed = usable === 0 ? 0 : Math.min(rate === null ? Infinity : rate * Number(policy.capPct) / 100 * usable, reads);
  const most = cap === null ? policy.turnTokens : tokensFor(cap / ((num(m.in_progress) ?? 0) / 2 + 1) * policy.turnSeconds, policy);
  const growTokens = rate === null ? policy.turnTokens : policy.mostTokens;
  const turnTokens = Math.max(policy.leastTokens, Math.min(most, growTokens));
  const firstTokens = Math.min(turnTokens, policy.mostFirstTokens, Math.max(policy.firstTokens, Math.round(turnTokens * policy.firstShare)));
  const first = promptGn(firstTokens, policy); const each = promptGn(turnTokens, policy);
  const gn = Math.round(Math.min(allowed, first + (turns - 1) * each));
  return { turns, window, closeShare: Number(closeShare), coverShare: Number(coverShare), firstTokens, turnTokens, growTokens, gn, rate, tokens: firstTokens + Math.max(0, Math.ceil((gn - first) / each)) * turnTokens };
}

/** How many blocks the channel lasts for us, and how many of them are kept for the settle: closeBlocks or the window's closeShare (of shareBlocks at the most), or half as many again as the miner's answer to our open took (landing), at most two fifths. */
const lasting = (channel, window) => (window !== null && BigInt(window) < channel.maxDuration ? BigInt(window) : channel.maxDuration);
export const closing = (landing, lasts, policy = TURN_POLICY) => [min(landing * 3n / 2n, lasts * 2n / 5n), min(lasts, policy.shareBlocks) / policy.closeShare].reduce((a, b) => (a > b ? a : b), policy.closeBlocks);
/**
 * Milliseconds a block takes, by the looks at the chain so far ([{ block, at }], each 100 blocks or more after the one before it): the
 * middle one of the last nine stretches. So a chain that stands still for some minutes is not taken for a slow one, one that has changed
 * its pace soon is, and two looks at nodes that are far apart say little.
 */
export const paceOf = (marks, policy = TURN_POLICY) => {
  const usual = policy.slowBlock * 1000; const l = marks.slice(-10);
  const each = l.slice(1).map((m, i) => (m.at - l[i].at) / Number(m.block - l[i].block)).sort((x, y) => x - y);
  return each.length ? Math.min(Math.max(each[each.length >> 1], usual / 2), 1.15 * usual) : usual;
};
/**
 * Nothing is asked ahead of the allowance: the miner refused that once, or our channel holds more than two thirds of its capacity, and a
 * fall of that capacity would leave the work without a settle. Half of it was the bound until the edges gave one visit up to eight of their ten
 * places (2026-12-28); the capacities of 290 listed miners were the same at 08:41 and at 20:15 UTC that day, every one.
 */
const tied = (channel, paced) => paced || (typeof channel?.snapshotCap === 'bigint' && typeof channel.currentCap === 'bigint' && 2n * channel.currentCap < 3n * channel.snapshotCap);
/** How many of them lie behind the block at which the allowance holds the work: as many, or coverShare's part when the miner has proved it by then (it answers ahead of the allowance). */
const covering = (landing, lasts, onTime, policy) => closing(landing, lasts, onTime || !policy.coverShare ? policy : { ...policy, closeShare: policy.coverShare });
/** The policy of one session: the two parts of its window that its caller planned with (sessionLoad), null for the usual ones. */
export const sharesOf = (closeShare = null, coverShare = null, policy = TURN_POLICY) => {
  const close = closeShare === null ? policy.closeShare : BigInt(closeShare); const cover = coverShare === null ? close : BigInt(coverShare);
  return { ...policy, closeShare: close, coverShare: cover, coverMs: cover > close ? policy.earlyMs : policy.coverMs };
};

/**
 * May one more turn of about estGn start? { go, ahead: blocks until the allowance holds it } | { wait: blocks } | { stop: why }.
 * channel: the runtime's snapshot; aggregateGn and turns: what is verified so far; window: the blocks
 * we planned with, when the channel itself lasts longer (an offer brings its own); coverBy: the last block at which the
 * allowance may come to hold the work, by the caller's clock; paced: this miner answers nothing ahead of it.
 */
export function nextTurn({ block, channel, aggregateGn, turns, estGn, basePerTurn = 0n, maxTurns, window = null, landing = 0n, coverBy = null, paced = false }, policy = TURN_POLICY) {
  if (channel?.state !== 'Open') return { stop: `the channel is ${channel?.state ?? 'gone'}` };
  if (turns >= maxTurns) return { stop: `turn limit ${maxTurns}` };
  if (channel.snapshotCap === null || channel.currentCap === null) return { stop: 'the miner has no calibrated capacity' };
  const rate = min(channel.snapshotCap, channel.currentCap) * policy.capPct / 100n;
  if (rate <= 0n) return { stop: 'the miner has no calibrated capacity' };
  const total = aggregateGn + estGn;
  if (basePerTurn * BigInt(turns + 1) + total * (channel.pricePerGn ?? 0n) > channel.escrow) return { stop: 'the escrow covers no further turn' };
  const allowedAt = channel.authoredOpenedAt + ceilDiv(total, rate);
  const lasts = lasting(channel, window); const end = channel.openedAt + lasts;
  // The proof takes its time from the last answer on, the settle its own from the allowance on.
  const onTime = tied(channel, paced);
  if (block + policy.turnBlocks + closing(landing, lasts, policy) > end || allowedAt + covering(landing, lasts, onTime, policy) > end) return { stop: 'the window leaves no room for another turn and the settle' };
  if (coverBy !== null && allowedAt > coverBy) return { stop: 'the clock leaves no room for another turn and the settle' };
  const early = allowedAt - policy.turnBlocks - block; const wait = early - (onTime ? 0n : policy.aheadBlocks);
  return wait > 0n ? { wait: Number(wait) } : { go: true, ahead: early > 0n ? Number(early) : 0 };
}

/**
 * May a failed turn be asked again? 'size': the miner refused the prompt before serving it; 'slow': it
 * did not finish the answer; 'refused': it did not take the question, for another reason; 'away': its door or our own line
 * was shut. Its count of turns has not moved then, and a miner that did count
 * the turn refuses the next one. null: the session ends with what is verified.
 */
export function turnFault(err) {
  const s = String(err?.message ?? err);
  if (/rejected the turn before serving|→ (?:400|413)\b/.test(s)) return 'size';
  if (/→ (?:502|503|52[123])\b|fetch failed|^terminated$|other side closed|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT/.test(s)) return 'away';
  // Our own limit of 255 s too: 2026-12-28 22:16 UTC one answer that stayed away ended a session of 106 at gc-49 after 12, 19M G_n of 182M. A miner that
  // did count the question refuses the next one by its index, and then the session ends as it did before.
  if (/→ 5\d\d\b|deadline exceeded|miner turn failed|^turn \d+ timed out after \d+ms$/.test(s)) return 'slow';
  if (/\/session\/turn → 4\d\d\b/.test(s) && !/turn index/i.test(s)) return 'refused';
  return null;
}

/** G_n the channel can still settle by the end of the window, or by coverBy, at its own rate. */
export function roomLeft({ channel, aggregateGn, window = null, landing = 0n, coverBy = null, paced = false }, policy = TURN_POLICY) {
  if (channel?.state !== 'Open' || channel.snapshotCap === null || channel.currentCap === null) return 0;
  const lasts = lasting(channel, window); const last = channel.openedAt + lasts - covering(landing, lasts, tied(channel, paced), policy);
  const blocks = (coverBy !== null && coverBy < last ? coverBy : last) - channel.authoredOpenedAt;
  return Math.max(0, Number(min(channel.snapshotCap, channel.currentCap) * policy.capPct / 100n * blocks - aggregateGn));
}

/**
 * The turns after the first, on a session whose first turn is verified. Resolves to why it ended.
 * chatTurn: the session's own, unwrapped; snapshot(): { block, channel }; pause(blocks); first: its
 * receipt, firstTokens as we had counted them, firstSeconds until it was verified.
 * work: { next(scale, most) -> job | null, done(job, receipt, turn, seconds), release(job, why, failed) }, job =
 * { prompt, tokens }; scale is how many real tokens an estimated one turned out to be, most the
 * real tokens this miner reads in mostSeconds and the channel's allowance still holds.
 * endsAt: when the caller ends us, on now()'s clock; the last turn leaves settleMs before it, and the allowance holds its work
 * coverMs before it, at the pace of the blocks since the first turn.
 * A failed turn is asked again, smaller, while turnFault allows; then what is verified gets settled. One that was ahead of the
 * allowance when the miner refused it, or failed twice in a row (three times when within seconds), is asked again when it is covered,
 * and so are all after it.
 * refusals: how many questions the miner sent back unread so far; the runtime sends those again by itself (session-runtime.mjs).
 */
export async function runExtraTurns({ session, chatTurn, request, first, firstTokens = 0, firstSeconds = 0, snapshot, pause, basePerTurn, maxTurns, window = null, endsAt = null, work, refusals = () => 0, log = () => {}, now = () => Date.now() }, policy = TURN_POLICY) {
  let base = policy.gnPerToken; let scale = 1; let faults = 0; let top = Infinity; let limit = policy.mostSeconds; let speeds = []; let failedAt = null; let paced = false; let shorter = Infinity; let slows = 0; let down = 0; let cured = 0; let longest = 0; const marks = [];
  const full = Number(request.max_tokens) > policy.shortAnswer ? Number(request.max_tokens) : null; let brief = full !== null; const pace = { short: [], full: [] }; const tried = () => pace.short.length + pace.full.length;
  const weigh = (short, speed) => {
    if (!brief || tried() >= policy.trialTurns) return;
    (short ? pace.short : pace.full).push(speed); if (tried() < policy.trialTurns) return;
    const [x, y] = [pace.short, pace.full].map((l) => [...l].sort((a, b) => a - b)[l.length >> 1]); brief = x > policy.trialPart * y;
    log(`answers of ${policy.shortAnswer} tokens: ${Math.round(x)} G_n a second, of ${full}: ${Math.round(y)}; ${brief ? `short ones while less than ${policy.leadBlocks} blocks ahead of the allowance` : 'long ones from here on'}`);
  };
  const coverBy = ({ block, channel }) => {
    if (endsAt === null) return null;
    if (!marks.length || block - marks.at(-1).block >= 100n) marks.push({ block, at: now() });
    return block + BigInt(Math.max(0, Math.floor((endsAt - (tied(channel, paced) ? TURN_POLICY.coverMs : policy.coverMs) - now()) / paceOf(marks, policy))));
  };
  const learn = (receipt, tokens, seconds) => {
    const real = Number(receipt.promptTokens ?? 0n);
    if (!(real > 0)) return;
    // The price of a token at this length, less what the length itself adds: the next turn may be longer.
    base = Math.max(1, Number(receipt.gN) / real - policy.gnSlope * real);
    // A short question says little about how far off our count is: after one of 2,231 tokens the next was cut to 30,125.
    if (tokens >= policy.leastTokens / 2) scale = Math.min(2, Math.max(0.6, real / tokens));
    if (seconds > 0) speeds = [...speeds, Number(receipt.gN) / seconds].slice(-3);
  };
  learn(first, firstTokens, firstSeconds);
  // One look waits two minutes for our line to the chain (net.mjs); the paid session as long as for a miner that is away.
  const look = async () => {
    for (const since = now(); ;) {
      try { return await snapshot(); } catch (err) {
        if (now() - since > policy.patienceMs || (endsAt !== null && now() + policy.settleMs > endsAt)) throw err;
        log(`the chain gives no answer: ${String(err.message).slice(0, 120)}; asked again`); await pause(6);
      }
    }
  };
  for (;;) {
    const turns = session.turnsVerified();
    if (turns >= maxTurns) return `turn limit ${maxTurns}`;
    const most = Math.min(top, speeds.length ? tokensFor(Math.max(...speeds) * limit, policy) : Infinity);
    const here = await look(); const by = coverBy(here); const room = tokensFor(roomLeft({ ...here, aggregateGn: session.aggregateGn(), window, coverBy: by, paced }, policy), { ...policy, gnPerToken: base });
    const job = await work.next(scale, Math.max(policy.leastTokens, Math.min(most, room, shorter)));
    if (!job) return 'nothing unread is left';
    const estGn = BigInt(promptGn(job.tokens * scale, { ...policy, gnPerToken: base }));
    let seen; let v; let waited = false;
    for (;;) {
      seen = await look();
      v = endsAt !== null && now() + policy.settleMs > endsAt ? { stop: 'the clock leaves no room for another turn and the settle' }
        : nextTurn({ ...seen, aggregateGn: session.aggregateGn(), turns, estGn, basePerTurn, maxTurns, window, coverBy: by, paced }, policy);
      if (!v.wait) break;
      waited = true; await pause(v.wait);
    }
    if (v.stop) { work.release(job, v.stop, false); return v.stop; }
    const short = brief && (tried() < policy.trialTurns ? pace.short.length <= pace.full.length : !waited && !(v.ahead >= policy.leadBlocks));
    let receipt; const began = now(); const sentBack = refusals();
    try {
      const { escrow } = seen.channel; const price = seen.channel.pricePerGn ?? 0n;
      receipt = await chatTurn({ ...request, ...(short ? { max_tokens: policy.shortAnswer } : {}), messages: [{ role: 'user', content: job.prompt }] }, (r) => {
        // The pallet refuses a settle whose tariff is above the escrow: such a turn is not signed for.
        if (basePerTurn * BigInt(turns + 1) + (session.aggregateGn() + r.gN) * price > escrow) throw new Error('turn tariff exceeds escrow');
      });
    } catch (err) {
      const same = session.turnsVerified() === turns; const fault = same ? turnFault(err) : null; const took = (now() - began) / 1000; const trial = brief && !short && tried() < policy.trialTurns;
      const said = String(err.message); const deadline = /deadline|timed out after/i.test(said); const named = /allowance|ahead|not covered|elapsed/i.test(said);
      // Refused before any short answer has come, and not for being early: it may be the length asked for. That says nothing of the question.
      if (short && !pace.short.length && (fault === 'size' || fault === 'refused') && !(v.ahead > 0 && named)) {
        brief = false; work.release(job, err.message, false); log(`turn ${turns}: an answer of ${policy.shortAnswer} tokens was refused: ${said.slice(0, 200)}; from here on they are ${full} long`);
        await pause(6); continue;
      }
      // An error that is there within seconds may mean the length, said or not: the next question is shorter, that one alone. 2026-12-28 edge-91
      // answered fourteen long logs, 39,305 tokens by our count, three times with "Inference (openai) error 500" after three seconds, and the next texts well.
      const quick = fault === 'slow' && !deadline && took < policy.quickSeconds; if (quick) shorter = job.tokens * scale * 0.85;
      const soon = quick || fault === 'away' || fault === 'refused';
      // Refused ahead of the allowance: for that alone, unless it names the question's length. Taken for it wrongly, a refusal costs one wait; the other way round, the session.
      // An error that says neither is laid to it when it is the second in a row, one within seconds when it is the third: a shorter question had it too.
      const early = fault === 'slow' || fault === 'size' ? faults > (quick ? 1 : 0) || named || (fault === 'size' && (/cover/i.test(said) || !/context|length|token|prompt|payload|entity/i.test(said))) : /\/session\/turn → 4\d\d\b/.test(said);
      if (!paced && same && v.ahead > 0 && early) {
        // A miner that says nothing at all is not helped by waiting: four such times in a row end the session, lead or not.
        paced = true; faults = 0; slows = /timed out after/i.test(said) ? slows + 1 : 0; work.release(job, err.message, false);
        log(`turn ${turns} failed ${v.ahead} blocks ahead of the allowance: ${String(err.message).slice(0, 200)}; from here on each waits for it`);
        await pause(6); if (soon) down += now() - began;
        continue;
      }
      // A refusal may be about the words after all (a firewall that takes code for an attack): when the same texts are refused again and again, others are asked.
      work.release(job, err.message, fault === 'slow' || !fault || (fault === 'refused' && (faults === 1 || faults === 2)));
      const why = `turn ${turns} failed: ${String(err.message).slice(0, 200)}`;
      // A long answer that never came is the slowest there is: the next one of the trial is short.
      if (!short && fault === 'slow' && !quick) weigh(false, 0);
      faults++; if (!soon) slows++;
      if (!fault || slows > policy.turnFaults || (soon && down > policy.patienceMs)) return why;
      // A turn that ran into the miner's own deadline was too long for it, for good; one that took over
      // twice the time such a turn takes there met a stall, and the same length may go again. So may one its engine
      // broke down on, unless that happens twice in a row: 2026-12-28 edge-36 answered 31 questions of 37,600 tokens,
      // one with "Inference (openai) error 500", and got only half as long ones from then on; edge-58 answered the same
      // length right after each of its three. How long such an error took says nothing of the miner's own deadline.
      const broke = !deadline && failedAt !== turns; failedAt = turns;
      // What broke down after a quick error was short already, and that for this once. While both lengths are being tried a long answer that did
      // not come in time leaves the questions as they are: with a short answer the same question may well fit.
      const stall = broke || took < 20 || (!deadline && shorter < Infinity) || (speeds.length > 0 && took > 2 * Number(estGn) / Math.max(...speeds));
      if (fault === 'size') top = job.tokens * scale * 0.85;
      else if (fault === 'slow' && !stall && !trial) { top = job.tokens * scale * 0.75; if (deadline) limit = Math.min(limit, took * 0.85); }
      log(`${why}; asked again`);
      await pause(soon ? Math.min(20, 6 * (faults - slows)) : 6); if (soon) down += now() - began; // without the wait for the allowance before the next one
      continue;
    }
    const seconds = (now() - began) / 1000;
    learn(receipt, job.tokens, seconds); faults = 0; slows = 0; down = 0;
    if (seconds > 0) weigh(short, Number(receipt.gN) / seconds);
    // Three in a row that were answered only after a quick error, made shorter: it takes none that long, or, when it has answered a longer one, no lead.
    const size = job.tokens * scale; cured = shorter < Infinity ? cured + 1 : 0; shorter = Infinity;
    if (cured > 2) {
      cured = 0; const how = 'three questions in a row were answered only when shorter; from here on';
      if (longest <= 1.05 * size) { top = Math.min(top, size); log(`${how} none is longer than ${Math.round(size)} tokens`); }
      else if (!paced) { paced = true; top = Infinity; log(`${how} each waits for the allowance`); }
    }
    longest = Math.max(longest, size);
    if (!paced && v.ahead > 0 && refusals() - sentBack > 1) { paced = true; log(`turn ${turns} was sent back ${refusals() - sentBack} times ${v.ahead} blocks ahead of the allowance; from here on each waits for it`); }
    try { work.done(job, receipt, turns, seconds); } catch (err) { log(`answer not stored: ${err.message}`); }
  }
}

/**
 * Make the SDK's next direct session carry extra turns: wraps the session object it builds.
 * ChannelSession is the SDK's class; plan() receives the live session once its first turn is
 * verified and acknowledged, and how many seconds that took. Whatever plan() does, the verified turns are settled afterwards.
 * Returns a function that puts the SDK back as it was.
 */
export function installExtraTurns(ChannelSession, plan, log = () => {}, now = () => Date.now()) {
  const make = ChannelSession.fromOpenChannel;
  ChannelSession.fromOpenChannel = function fromOpenChannel(cfg, params) {
    const session = make.call(this, cfg, params);
    const send = session.chatTurn.bind(session);
    // The SDK takes an answer into the root that signs the settlement before it compares that root with the miner's, and leaves it there when they differ
    // (agent-client.js appendChecked). A question sent again after a broken line can be computed twice under one number: the miner's root then holds the
    // other answer, and it would refuse the settlement of everything verified before.
    const chatTurn = async (...args) => {
      const clean = session.agent?.accumulator?.clone(); const turns = session.turnsVerified?.();
      try { return await send(...args); } catch (err) { if (clean && session.turnsVerified() === turns) session.agent.accumulator = clean; throw err; }
    };
    session.chatTurn = async (request, ...rest) => {
      const began = now();
      const first = await chatTurn(request, ...rest); // a first turn that fails ends the session as before
      try { await plan({ session, chatTurn, request, first, seconds: (now() - began) / 1000, channelId: params.channelId }); } catch (err) { log(`extra turns ended: ${err?.message ?? err}`); }
      return first;
    };
    return session;
  };
  return () => { ChannelSession.fromOpenChannel = make; };
}
