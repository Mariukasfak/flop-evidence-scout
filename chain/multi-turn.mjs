/**
 * More than one paid turn per channel.
 *
 * Opening a channel costs the same (0.79 FLOP at 100x) whether it carries one turn or ten, and the
 * airdrop counts the G_n of the whole settled channel. runDirectSession buys one turn; nearly every
 * other buyer on the miners we use buys several (2026-12-23: of their last 726 settled channels 17
 * were opened for one turn; median 1.1M G_n at 9-20 turns, up to 58M above that). Ours settled 0.7M.
 * They open on the miner's signed offer, which names the turns: a force open with many was
 * acknowledged by none of them.
 *
 * What bounds a session is the pallet's allowance: a settle passes only when G_n <= capacity x
 * blocks since the open, inside the channel's window. So turns are paced to the allowance. Each one
 * starts when its work will be settleable by the time it is done: the session can be closed after
 * any turn, and one that fails costs only itself.
 *
 * Every turn carries reading nobody here has read yet (work-queue.mjs). No unread text, no turn.
 *
 * 2026-12-23: overnight the miners raised their smallest escrow from about 1 FLOP to 8-12 and list
 * their own limits: turns (4 to 1,024), window (2,400 or 3,600 blocks), G_n a block for one session
 * (4,700 to 31,700). What a session can settle now differs tenfold between them at the same price,
 * so sessionLoad sizes each session by the miner it goes to.
 */
export const TURN_POLICY = Object.freeze({
  // Blocks kept free before the window ends. A settle lands 13-150 blocks after it is allowed.
  closeBlocks: 240n,
  // What one turn takes: up to 60 s at the miner plus its acknowledgements.
  turnBlocks: 30n,
  // The same two by the clock, for a caller that ends us after a while (endsAt). 2026-12-22..23: in
  // 14 of 193 cases the next hour's blocks came over 1.19 times slower than the 300 we planned with,
  // and a session planned in blocks alone would have been ended before its settle.
  settleMs: 7 * 60_000,
  // Share of the capacity we plan with: a recalibration may lower it before the settle, and the
  // blocks that pass until then make up for some of that. Was 88; at edge-11, 16 and 58 other buyers
  // settle 92-99% of theirs (2026-12-23).
  capPct: 95n,
  maxTurns: 40,
  unknownTurns: 4,             // a miner that is not on the list: the lowest limit seen there
  // G_n of a prompt token on qwen3-14b, until the session's own turns tell. It grows with the
  // prompt: 34.8 at 9,000 tokens, 36.1 at 13,000, 39.4 at 22,000, 44 at 36,000.
  gnPerToken: 31.9,
  gnSlope: 3.35e-4,
  // The window asked for: as many blocks as pass in sessionSeconds at the chain's pace, inside the
  // miner's own limit. auto-spend ends a session after 65 minutes, sooner when its run is already
  // under way, and passes the seconds it leaves; settleMs above guards the end.
  sessionSeconds: 3720,
  minWindow: 1200,
  slowBlock: 2.3,              // seconds, when the pace is not known
  // Reading per turn. The miner answers within 60 s and reads as fast as the sessions beside ours
  // let it: turnSeconds of that speed is the most we ask, first by the list, then by how long the
  // turn before took. The context is 40,960 tokens, answer included, and our own count of a text is
  // up to a fifth off; from the second turn on it is corrected by what the miner counted. The first
  // turn is smaller: when it fails the whole session is lost. 2026-12-23: the best sessions for 10
  // FLOP and 20 turns, 31.5M G_n at edge-11 and 31.3M at edge-58, read about 36,000 tokens a turn.
  turnSeconds: 40,
  turnTokens: 13_000,
  leastTokens: 6_000,
  mostTokens: 35_000,
  firstTokens: 9_000,
  mostFirstTokens: 16_000,
  firstShare: 0.5
});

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
 * channel may stay open.
 * The miner's speed is shared with about half of the sessions beside ours, the others wait for their
 * allowance: edge-03 with 16-23 of them read 12,700-15,100 G_n a second of ours, a tenth of its
 * capacity (2026-12-22). turnTokens is what that lets us expect; a session that finds the miner
 * faster goes up to growTokens (runExtraTurns measures every turn).
 * Returns { turns, window (blocks), firstTokens, turnTokens, growTokens, gn (what should settle), tokens (reading it takes) }.
 */
export function sessionLoad(m, { blockSeconds = null, seconds = null } = {}, policy = TURN_POLICY) {
  const num = (v) => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);
  const turns = Math.min(policy.maxTurns, Math.max(1, Math.floor(num(m?.maxTurns) ?? policy.unknownTurns)));
  const pace = Math.max(policy.minWindow, Math.floor(Math.min(seconds ?? Infinity, policy.sessionSeconds) / (num(blockSeconds) ?? policy.slowBlock)));
  const window = Math.min(num(m?.maxDurationBlocks) ?? policy.minWindow, pace);
  const usable = Math.max(0, window - Number(policy.closeBlocks + policy.turnBlocks));
  const rate = num(m?.session_gflops); const cap = num(m?.cap_gflops);
  const allowed = rate === null ? Infinity : rate * Number(policy.capPct) / 100 * usable;
  const most = cap === null ? policy.turnTokens : tokensFor(cap / ((num(m.in_progress) ?? 0) / 2 + 1) * policy.turnSeconds, policy);
  const growTokens = Math.min(policy.mostTokens, Math.max(policy.turnTokens, allowed === Infinity ? 0 : tokensFor(allowed / turns, policy)));
  const turnTokens = Math.max(policy.leastTokens, Math.min(most, growTokens));
  const firstTokens = Math.min(turnTokens, policy.mostFirstTokens, Math.max(policy.firstTokens, Math.round(turnTokens * policy.firstShare)));
  const first = promptGn(firstTokens, policy); const each = promptGn(turnTokens, policy);
  const gn = Math.round(Math.min(allowed, first + (turns - 1) * each));
  return { turns, window, firstTokens, turnTokens, growTokens, gn, tokens: firstTokens + Math.max(0, Math.ceil((gn - first) / each)) * turnTokens };
}

/**
 * May one more turn of about estGn start? { go } | { wait: blocks } | { stop: why }.
 * channel: the runtime's snapshot; aggregateGn and turns: what is verified so far; window: the blocks
 * we planned with, when the channel itself lasts longer (an offer brings its own).
 */
export function nextTurn({ block, channel, aggregateGn, turns, estGn, basePerTurn = 0n, maxTurns, window = null }, policy = TURN_POLICY) {
  if (channel?.state !== 'Open') return { stop: `the channel is ${channel?.state ?? 'gone'}` };
  if (turns >= maxTurns) return { stop: `turn limit ${maxTurns}` };
  if (channel.snapshotCap === null || channel.currentCap === null) return { stop: 'the miner has no calibrated capacity' };
  const rate = min(channel.snapshotCap, channel.currentCap) * policy.capPct / 100n;
  if (rate <= 0n) return { stop: 'the miner has no calibrated capacity' };
  const total = aggregateGn + estGn;
  if (basePerTurn * BigInt(turns + 1) + total * (channel.pricePerGn ?? 0n) > channel.escrow) return { stop: 'the escrow covers no further turn' };
  const allowedAt = channel.authoredOpenedAt + ceilDiv(total, rate);
  const end = channel.openedAt + (window !== null && BigInt(window) < channel.maxDuration ? BigInt(window) : channel.maxDuration);
  const doneAt = block + policy.turnBlocks > allowedAt ? block + policy.turnBlocks : allowedAt;
  if (doneAt + policy.closeBlocks > end) return { stop: 'the window leaves no room for another turn and the settle' };
  const wait = allowedAt - policy.turnBlocks - block;
  return wait > 0n ? { wait: Number(wait) } : { go: true };
}

/**
 * The turns after the first, on a session whose first turn is verified. Resolves to why it ended.
 * chatTurn: the session's own, unwrapped; snapshot(): { block, channel }; pause(blocks); first: its
 * receipt, firstTokens as we had counted them, firstSeconds until it was verified.
 * work: { next(scale, most) -> job | null, done(job, receipt, turn, seconds), release(job, why, failed) }, job =
 * { prompt, tokens }; scale is how many real tokens an estimated one turned out to be, most the
 * real tokens this miner reads in turnSeconds, going by the turn before.
 * endsAt: when the caller ends us, on now()'s clock; the last turn leaves settleMs before it.
 * Ends at the first turn that fails: what is verified gets settled.
 */
export async function runExtraTurns({ session, chatTurn, request, first, firstTokens = 0, firstSeconds = 0, snapshot, pause, basePerTurn, maxTurns, window = null, endsAt = null, work, log = () => {}, now = () => Date.now() }, policy = TURN_POLICY) {
  let base = policy.gnPerToken; let scale = 1; let most = Infinity;
  const learn = (receipt, tokens, seconds) => {
    const real = Number(receipt.promptTokens ?? 0n);
    if (!(real > 0)) return;
    // The price of a token at this length, less what the length itself adds: the next turn may be longer.
    base = Math.max(1, Number(receipt.gN) / real - policy.gnSlope * real);
    if (tokens > 0) scale = Math.min(2, Math.max(0.6, real / tokens));
    if (seconds > 0) most = Math.max(policy.leastTokens, tokensFor(Number(receipt.gN) / seconds * policy.turnSeconds, policy));
  };
  learn(first, firstTokens, firstSeconds);
  for (;;) {
    const turns = session.turnsVerified();
    if (turns >= maxTurns) return `turn limit ${maxTurns}`;
    const job = await work.next(scale, most);
    if (!job) return 'nothing unread is left';
    const estGn = BigInt(promptGn(job.tokens * scale, { ...policy, gnPerToken: base }));
    let seen; let v;
    for (;;) {
      seen = await snapshot();
      v = endsAt !== null && now() + policy.settleMs > endsAt ? { stop: 'the clock leaves no room for another turn and the settle' }
        : nextTurn({ ...seen, aggregateGn: session.aggregateGn(), turns, estGn, basePerTurn, maxTurns, window }, policy);
      if (!v.wait) break;
      await pause(v.wait);
    }
    if (v.stop) { work.release(job, v.stop, false); return v.stop; }
    let receipt; const began = now();
    try {
      const { escrow } = seen.channel; const price = seen.channel.pricePerGn ?? 0n;
      receipt = await chatTurn({ ...request, messages: [{ role: 'user', content: job.prompt }] }, (r) => {
        // The pallet refuses a settle whose tariff is above the escrow: such a turn is not signed for.
        if (basePerTurn * BigInt(turns + 1) + (session.aggregateGn() + r.gN) * price > escrow) throw new Error('turn tariff exceeds escrow');
      });
    } catch (err) {
      work.release(job, err.message, true);
      return `turn ${turns} failed: ${String(err.message).slice(0, 200)}`;
    }
    const seconds = (now() - began) / 1000;
    learn(receipt, job.tokens, seconds);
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
    const chatTurn = session.chatTurn.bind(session);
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
