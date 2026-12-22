/**
 * More than one paid turn per channel.
 *
 * Opening a channel costs the same (0.79 FLOP at 100x) whether it carries one turn or ten, and the
 * airdrop counts the G_n of the whole settled channel. runDirectSession buys one turn; nearly every
 * other buyer buys several (2026-12-22, 40 blocks: 172 of 184 force opens asked for 2-1024 turns).
 * On the miners we use, sessions of 4 and 8 turns settled 6.1-7.1M G_n for 0.9-1.2 FLOP while ours
 * settled 0.7M for 1.9.
 *
 * What bounds a session is the pallet's allowance: a settle passes only when G_n <= capacity x
 * blocks since the open, inside the channel's window. So turns are paced to the allowance. Each one
 * starts when its work will be settleable by the time it is done: the session can be closed after
 * any turn, and one that fails costs only itself.
 *
 * Every turn carries reading nobody here has read yet (work-queue.mjs). No unread text, no turn.
 */
export const TURN_POLICY = Object.freeze({
  // Blocks kept free before the window ends. A settle lands 13-150 blocks after it is allowed.
  closeBlocks: 240n,
  // What one turn takes: up to 60 s at the miner plus its acknowledgements.
  turnBlocks: 30n,
  // Share of the capacity we plan with: a recalibration may lower it before the settle.
  capPct: 88n,
  maxTurns: 16,
  // G_n of a prompt token on qwen3-14b, until the session's own turns tell (34.6 at 8,000 tokens,
  // 36.2 at 13,000, 38.6 at 20,000).
  gnPerToken: 37
});

const min = (a, b) => (a < b ? a : b);
/** How long to sleep while a turn has to wait this many blocks (1.3-2.3 s each): the public RPC is asked again every 2-20 s. */
export const pauseMs = (blocks) => Math.min(20_000, Math.max(2_000, blocks * 1000));
const ceilDiv = (a, b) => (a + b - 1n) / b;

/**
 * May one more turn of about estGn start? { go } | { wait: blocks } | { stop: why }.
 * channel: the runtime's snapshot; aggregateGn and turns: what is verified so far.
 */
export function nextTurn({ block, channel, aggregateGn, turns, estGn, basePerTurn = 0n, maxTurns }, policy = TURN_POLICY) {
  if (channel?.state !== 'Open') return { stop: `the channel is ${channel?.state ?? 'gone'}` };
  if (turns >= maxTurns) return { stop: `turn limit ${maxTurns}` };
  if (channel.snapshotCap === null || channel.currentCap === null) return { stop: 'the miner has no calibrated capacity' };
  const rate = min(channel.snapshotCap, channel.currentCap) * policy.capPct / 100n;
  if (rate <= 0n) return { stop: 'the miner has no calibrated capacity' };
  const total = aggregateGn + estGn;
  if (basePerTurn * BigInt(turns + 1) + total * (channel.pricePerGn ?? 0n) > channel.escrow) return { stop: 'the escrow covers no further turn' };
  const allowedAt = channel.authoredOpenedAt + ceilDiv(total, rate);
  const end = channel.openedAt + channel.maxDuration;
  const doneAt = block + policy.turnBlocks > allowedAt ? block + policy.turnBlocks : allowedAt;
  if (doneAt + policy.closeBlocks > end) return { stop: 'the window leaves no room for another turn and the settle' };
  const wait = allowedAt - policy.turnBlocks - block;
  return wait > 0n ? { wait: Number(wait) } : { go: true };
}

/**
 * The turns after the first, on a session whose first turn is verified. Resolves to why it ended.
 * chatTurn: the session's own, unwrapped; snapshot(): { block, channel }; pause(blocks); first: its receipt.
 * work: { next(scale) -> job | null, done(job, receipt, turn), release(job, why, failed) }, job =
 * { prompt, tokens }; scale is how many real tokens an estimated one turned out to be.
 * Ends at the first turn that fails: what is verified gets settled.
 */
export async function runExtraTurns({ session, chatTurn, request, first, firstTokens = 0, snapshot, pause, basePerTurn, maxTurns, work, log = () => {} }, policy = TURN_POLICY) {
  let perToken = policy.gnPerToken; let scale = 1;
  const learn = (receipt, tokens) => {
    const real = Number(receipt.promptTokens ?? 0n);
    if (!(real > 0)) return;
    perToken = Number(receipt.gN) / real;
    if (tokens > 0) scale = Math.min(2, Math.max(0.6, real / tokens));
  };
  learn(first, firstTokens);
  for (;;) {
    const turns = session.turnsVerified();
    if (turns >= maxTurns) return `turn limit ${maxTurns}`;
    const job = await work.next(scale);
    if (!job) return 'nothing unread is left';
    const estGn = BigInt(Math.ceil(job.tokens * scale * perToken));
    let seen; let v;
    for (;;) {
      seen = await snapshot();
      v = nextTurn({ ...seen, aggregateGn: session.aggregateGn(), turns, estGn, basePerTurn, maxTurns }, policy);
      if (!v.wait) break;
      await pause(v.wait);
    }
    if (v.stop) { work.release(job, v.stop, false); return v.stop; }
    let receipt;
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
    learn(receipt, job.tokens);
    try { work.done(job, receipt, turns); } catch (err) { log(`answer not stored: ${err.message}`); }
  }
}

/**
 * Make the SDK's next direct session carry extra turns: wraps the session object it builds.
 * ChannelSession is the SDK's class; plan() receives the live session once its first turn is
 * verified and acknowledged. Whatever plan() does, the verified turns are settled afterwards.
 * Returns a function that puts the SDK back as it was.
 */
export function installExtraTurns(ChannelSession, plan, log = () => {}) {
  const make = ChannelSession.fromOpenChannel;
  ChannelSession.fromOpenChannel = function fromOpenChannel(cfg, params) {
    const session = make.call(this, cfg, params);
    const chatTurn = session.chatTurn.bind(session);
    session.chatTurn = async (request, ...rest) => {
      const first = await chatTurn(request, ...rest); // a first turn that fails ends the session as before
      try { await plan({ session, chatTurn, request, first, channelId: params.channelId }); } catch (err) { log(`extra turns ended: ${err?.message ?? err}`); }
      return first;
    };
    return session;
  };
  return () => { ChannelSession.fromOpenChannel = make; };
}
