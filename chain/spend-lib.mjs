/**
 * What the unattended spend run (auto-spend.mjs) may do, decided from the session journal
 * and the agent's free balance before any key is touched. It imports nothing that needs the
 * chain's node_modules, so the repo's tests reach it without them.
 *
 * Scored phase (vouchers live from Testnet block 448,897, @flop_labs 2026-11-30): an agent's
 * voucher equals the escrow of a cooperatively settled session, and the faucet's next grant
 * waits for a finalized spend of the previous one (403 agent_spend_missing). So every grant
 * is spent the same day, in one session per agent, to an independent miner whose operator
 * invites outside buyers (tensormesh, flop-labs/network#1884), keeping a fee reserve that
 * grows with the chain fee multiplier (feePlan).
 *
 * Lessons built in (FLOP mistakes log #24): turn timeouts made the SDK file
 * computeChannel.timeout on miners edge-03 / edge-04, so answers stay short (384 tokens),
 * a miner that failed us is skipped for 24 h, and an agent stops after two failures a day.
 */
import { sessionLoad, promptGn, TURN_POLICY, DEEP_MODEL, DEEP_TURNS } from './multi-turn.mjs';
import { spentSince } from './faucet-lib.mjs';

export const MILLI = 10n ** 15n;
export const SPEND_POLICY = Object.freeze({
  reserveMilli: 300n,        // open + settle fees stay on hand (a session costs ~0.01-0.03)
  // 0.6 FLOP (was 0.9, when tensormesh refused smaller opens): the picker's 14b minimum was 0.3 on
  // 2026-12-14, and the faucet refill needs >= 0.425 FLOP miner-paid (85% of 0.5) since the last
  // grant. Same day Scout's 28.4 FLOP sat in forced settlements with 1.72 free: at 0.9 it could
  // open only under ~40x, at 0.6 under ~65x.
  minEscrowMilli: 600n,
  capMilli: 12000n,          // direct-session --scored cap; a larger refill (2 x spend) is split into sessions
  // Split a grant into sessions of about 2 FLOP (sessionEscrow). Under the 2026-12-09 rule a
  // session's voucher is min(escrow, G_n x price) and G_n follows the tokens, not the escrow
  // (12-09: 1 FLOP and ~9 FLOP sessions both ~20-42k G_n at 384 tokens), so k sessions of E/k
  // earn min(E, k x G_n x price) >= min(E, G_n x price). Same day a 1 FLOP offer session settled
  // while 8.93 (tensormesh edge-34) and 9.897 (uncleflop) FLOP ones missed the cooperative settle.
  // Cost: one open + settle fee (~0.05 FLOP) per session.
  // 2026-12-17: 600 (was 2000). Since runtime 1014057 (12-16 ~15:46 UTC) each cooperative settle
  // issues the agent aggregateGn x 2e-8 vouchers (Scout 0x623f, block 1,522,690: 260,808 G_n ->
  // 0.00521616 for a 2 FLOP escrow), far below any escrow, and G_n follows the prompt, not the
  // escrow (0.629 FLOP -> 252,000, 12 FLOP -> 238,152 on 14b). The refill pays 2 x escrow spent
  // however it is split, so the same FLOP in 0.6 sessions buys about three times the G_n.
  sessionMilli: 600n,
  // 2026-12-14: at 88.7x an open costs 0.83 FLOP, 40% of a 2 FLOP session, and the refill pays
  // 2 x the escrow spent, so a FLOP of fees costs two of the next grant. A session is at least
  // sessionFeeRatio x its open fee (8.3 FLOP at 88.7x, still 2 FLOP below about 20x).
  // 2026-12-17: 2 (was 10). With vouchers per session fixed by G_n, an extra session is worth more
  // than its open fee; a session of at least twice the open still grows the next refill
  // (2 x escrow > escrow + open).
  sessionFeeRatio: 2n,
  refillCapMilli: 100_000n,  // faucet /limits rolling24HourCapFlop, when the page does not answer (refillCap)
  // The refill we work towards while the faucet's cap allows more: two days of sessions, because a claim waits a day
  // or longer for its turn. 2026-12-30: the cap went from 100 to 10,000 FLOP overnight; the sessions themselves settle
  // enough for this, so nothing is added to them for a refill nobody could use.
  refillAimMilli: 200_000n,
  refillMultiplier: 2n,      // faucet /limits refillSpendMultiplier
  sessionLossPct: 220n,      // a settled session's overhead in % of its open fee: the open plus half a failure (~2.2 FLOP at 100x)
  // What it really was from 2026-12-24 to 26, for the plan of a day (growthPolicy): 16 sessions at 100x
  // cost 1.07 of the open we plan with (1.317 FLOP on an offer, 1.001 without one), one of them 3.66 FLOP.
  sessionCostPct: 125n,
  // The least a session carries, in open fees, while the refill is still growing to its cap (growthPolicy).
  // One more session brings its G_n once and costs its fees twice in the next grant, FLOP that settle
  // G_n and grow again the day after: it pays from about 4 x its fees.
  growFeeRatio: 4n,
  // A miner's own minimum may raise a session to twice the planned size, never less than this
  // (sessionCeiling); a dearer lane is passed over and the next one asked.
  // 2026-12-23: 12000 (was 5000). Overnight every listed miner went to 8 FLOP or more (43 of 60 edges
  // to 10-33), so nobody fitted under 5 and 14.7 FLOP of Scribe's stood idle from 21:21 UTC. A session
  // now carries many turns and bestLanes weighs what it settles against what it costs; what is sent
  // beyond the miner's minimum is bounded by what the refill still needs (sessionEscrow).
  ceilingMilli: 12000n,
  // The best lanes may ask up to this. bestLanes counts G_n per FLOP, so a dearer miner is taken only
  // when it settles that much more, or when nobody is left under the ceiling: the minimums rose from 1
  // to 10 FLOP in one night (2026-12-22/23), and what is not spent costs the next grant (100 becomes 10).
  farMilli: 30_000n,
  maxSessionsPerRun: 8,
  // 2026-12-22: a session carries many turns and stays open for most of its 1,200 blocks
  // (multi-turn.mjs), for one open fee and about an hour of the lane its agent has (both shared one until
  // 2026-12-28), so the hours left before the next claim bound the number of sessions too. auto-spend puts in what its
  // run allows (runTimes), here and in inflightMs.
  sessionLaneMs: 65 * 60_000,
  refillEveryMs: 24 * 3600_000,
  // Between two sessions pass the rest of a run, the next start and the look at the list.
  betweenMs: 15 * 60_000,
  // What the smallest session without an offer costs that gets several places: 60 answers at the list's 6 + 0.02 FLOP.
  plainLeastMilli: 7_200n,
  maxFailsPerDay: 2,
  // 2026-12-20: at 100x fees a stuck channel stays Open for days (its refund costs more than 25% of
  // the escrow), so two 1.86 FLOP channels (edge-58 lost the session, edge-10 never settled) stopped
  // Scribe from 14:19 UTC with 47.78 FLOP free. The count of 2 was set when one session was the whole
  // grant. While the failures since the last settle lock at most smallLockShare of the free balance,
  // the agent stops at maxSmallLockFails instead; each failed miner is on the avoid list anyway.
  // 2026-12-29: 0.3 (was 0.15, for sessions of 1.86 FLOP). Two of 8 to 10 FLOP were a small part of more than 110 FLOP only, so
  // two lost ones stopped an agent until the first came home, and with the longer windows that takes 40 minutes more.
  maxSmallLockFails: 4,
  smallLockShare: 0.3,
  maxRefundedFailsPerDay: 4,  // failures whose escrow came back (fee only), see spendGate
  // A stop on a failure count waited for a person, up to a whole night, with 70+ FLOP free. While
  // the stuck escrow is small (smallLockShare), one more try is allowed every countRestMs instead:
  // at 100x a failure costs ~1-2.5 FLOP, a missed refill up to 100. Hard stop at maxRestedFails.
  countRestMs: 2 * 3600_000,
  maxRestedFails: 8,
  // direct-session --fast-fail (session-watch.mjs) reports a lost session at once and leaves its
  // escrow to the refund looks of the next runs, while a session is at most this share of the free
  // balance. 2026-12-23: 1, so always (was 0.08): a window lasts an hour now, the looks refund by
  // themselves once it ends (seen 12-22/23), and until then the other agent can use the lane.
  fastFailShare: 1,
  // 10 min (was 45): the failed edge is avoided or trusted on its record (avoidMiners), and the daily
  // counts still stop the agent. 2026-12-18 16:50 - 12-19 08:11 UTC: a failed session took ~33 min
  // and the pause another 45-50, so Scribe made 9 settles in 16 h with 62 FLOP idle.
  failPauseMs: 10 * 60_000,
  // bestLanes: a miner we have not settled with yet counts at this share of its value (0.8 until 2026-12-28; all of
  // them are tensormesh's own, and 530 of 542 long sessions at its smaller edges settled), and a lane
  // worth less than laneShare of the best one on the list (busy ones included) is taken only after
  // laneTries looks when there are no hours to wait for a better one.
  unknownShare: 0.97,
  // What the promise of a miner with TURN_POLICY.crowd places or more (edge-58 alone, 64) counts for: one account of it
  // sends one call after another, and in full blocks three a minute get in, too few for the evidence and the settles of
  // 60 sessions. The busiest buyer's there on 2026-12-28: 92 of 99 settled that were opened before 05:00 UTC, 33 of 41
  // from then to 07:00; of all 125 that were opened from 07:30 to 10:30 only 52. At the edges with 20 to 28 places 530
  // of 542, all day alike. By its places and not by who is there: at 12:45 only 28 were left, and what the others had left
  // behind still waited for its blocks. When it does settle, one of the small edges a few minutes later brings as much.
  // Of those opened from 13:00 to 18:25 it settled 75 of 78 again, but its free places go faster: in 6 of 8 looks that evening with four
  // or five of them none was left 90 seconds later, and a visit that finds none is lost. Counted in full, a session chosen in those looks
  // would have brought 147M G_n in the mean, as it stands 213M.
  crowdSettles: 0.4,
  laneShare: 0.6,
  laneTries: 15,
  lanePollMs: 12_000,
  // What a FLOP usually settles (usualLane, for worthOpening) before enough hours are known, in G_n; how many
  // hours make the usual.
  laneUsual: 3_000_000,
  laneHours: 6,
  // Patience (lanePatience), in shares of the best lane that could be waited for: the most that is asked, how
  // much more than was to be had lately (recentLane), and what a budget of waiting takes off; the longest budget for one
  // session, and the budget in session lengths when the balances hold more sessions than the day.
  laneAsk: 0.9,
  // A lane with this much of the best one's value is as good as the best (bestLanes).
  laneTie: 0.995,
  laneHope: 0.4,
  laneFall: 0.3,
  lanePatienceMs: 60 * 60_000,
  patienceShare: 0.15,
  // worthOpening: the least the faucet gives after a paid settle, and how much of a session's cost it
  // must bring back.
  refillLeastMilli: 10_000n,
  worthShare: 0.6,
  // How many of them are asked for an offer in one look, and in the last one.
  laneOffers: 4,
  lastLaneOffers: 10,
  // Two miners of a kind (plainKind) that left an open without an offer unacknowledged within plainRestMs, and no such
  // session settled there since: the terms on the list do not hold for us at such miners, so offers only for that long.
  plainRestMs: 6 * 3600_000,
  plainStrikes: 2,
  // So many paid sessions of that kind per lost open make a miner proven there: it rests plainRestMs, not a day.
  plainProven: 4,
  // What a visit without an offer is given (plainTerms): one place for every placeAnswers answers it buys, crowdAnswers at a miner with
  // TURN_POLICY.crowd places or more, plainPlaces at the most, and of those what is free. Who sells fewer than placesFrom answers gives one,
  // and so do the gc miners (onePlace): they sell 200 since 12-29, and of 111 visits of 140 to 200 answers there 04:00 to 07:50 UTC 104 were
  // given one place, 5 two and 2 three.
  placeAnswers: 24,
  crowdAnswers: 60,
  plainPlaces: 8,
  placesFrom: 100,
  onePlace: /^https:\/\/gc-\d/,
  // What it finds a minute or more after its choice (57 looks of 2026-12-28 20:14 to 20:43 UTC, half a minute apart): of three to six free
  // places all but placeLoss in the mean, of seven and more about rushedPlaces, for the busiest buyer goes there first.
  placeLoss: 0.5,
  calmFree: 6,
  rushedPlaces: 4,
  // Our last visits to the miners that sell several places, for what the next one is worth (severalKept). Three days, as promiseKept:
  // with one day (until 2026-12-31) the weight of 0.10 jumped back to 1 at 09:06 UTC, and both agents waited nearly an hour for edges
  // that promised 300M G_n. Of 15 others who paid eleven of them 8.5 to 11.5 FLOP in those 24 hours none was given more than one place.
  severalLast: 6,
  severalLeast: 3,
  severalMs: 72 * 3600_000,
  // How many places a wait hopes for (bestLanes, busy).
  hopePlaces: 4,
  // Requests at the miners of DEEP_MODEL (deepRests, deepLanes).
  // deepPlaces: only miners with so many places. In 913 blocks of 2026-12-31 (19:40 to 20:12 UTC) the operator's qwen edges answered 80 of the 146
  // requests of its busiest buyer that were 200 blocks old and none of the 109 of all others; at the edges of DEEP_MODEL with two places none of three.
  // edge-58, with 16, answered the one stranger's request in 8 blocks, and one at 19:22; one of 19:35 it left. Few cases: our own count from here on.
  deepPlaces: 8,
  // What such a session has to be planned with: more than a gc miner's place brings.
  deepLeastGn: 100_000_000,
  deepRestMs: 30 * 60_000,
  deepStrikes: 3,
  deepAllMs: 90 * 60_000,
  deepFaultMs: 12 * 3600_000,
  // How long before the next look at the list the chain is asked for a free place there, and how often: one is taken within 10 to 70 s.
  deepPollMs: 2_000,
  // Unread text on an agent's shelf before it looks for a place: 85 questions of 117,500 tokens, and two to spare.
  shelfTokens: 10_300_000,
  // Unread text kept waiting for the turns: a session of 110 reads 4.5 million tokens, and two agents side by
  // side read as much in an hour as comes in (issue-feed.mjs), more when arXiv is busy. So the store takes in
  // a night's reading while there is nothing to spend.
  readingTokens: 30_000_000,
  // An agent that has earned its next grant and gets it within this long keeps no refund fee back: a
  // refund loses nothing by waiting for the grant, and the FLOP would lie idle until then (grantSoon).
  grantSoonMs: 5 * 3600_000,
  // Nobody usable: keep looking at the operator's list, where edges accept for a few seconds.
  listTries: 30,
  listPollMs: 8_000,
  secondChanceMs: 2 * 3600_000,
  inflightMs: 80 * 60_000,   // a session start younger than this without an end = still running
  avoidMinerMs: 24 * 3600_000,
  // History, runtime 1014042 (until 2026-12-04): a miner paid registerSessionEvidence at the
  // chain fee multiplier (about 2.7 FLOP per 1x), so tensormesh miners refused a 10 FLOP open
  // whenever fees were raised, twice after we had signed (12-02 16:20 and 12-03 08:23 UTC,
  // ~0.27 FLOP of fees lost). That gate was modelled here as "2.75 FLOP per 1x plus 3".
  // Runtime 1014047 (2026-12-04, SDK 0.15.0 "session evidence fee upgrade") caps that evidence
  // fee at 0.012 FLOP: blocks 749,864-751,628 show registerSessionEvidence at exactly 0.012 at
  // 20x-103x, and tensormesh edge-39 settled 24 of its last 25 sessions of 8-9.7 FLOP in that
  // span. The miner's side is flat again (the picker's min_escrow_flop decides); what scales
  // with the multiplier now is OUR OWN fee, measured in the same blocks:
  //   forceOpen        0.176 at 20.3x, 0.213 at 26.2x, 0.775 at 100.7x, 0.790 at 102.9x
  //   expireForceOpen  0.143 at 20.3x          timeout  1.470 at 100.7x
  // A forceOpen that fails in the block still pays its fee, and one whose account cannot cover
  // escrow plus fee fails exactly so. Since 07:22 UTC that day the multiplier saws between
  // about 16x and 740x: it climbs at most 3% a block (x1.41 over 12 blocks, 240 blocks read)
  // for a minute or two, then drops, and stood at or under 40x in about a third of the blocks.
  // So the reserve is sized for the open plus the dearer refund call at a multiplier a third
  // above the one just read, and nothing is signed above the ceiling: at 52x an open burns
  // about 0.5 FLOP, 5% of a grant, where a day without a spend costs the whole next 10 FLOP
  // grant (0.42 FLOP an hour).
  buyerFeeBaseMilli: 30n,
  // What our tip (session-runtime TOP_TIP, 0.15 since 2026-12-31) costs beside the fees below, kept once: the reserve
  // then holds an open and a refund with it. At 100x a force open costs 0.851 FLOP without a tip, an open on an offer 1.167 (30 sessions, 12-28 to 12-31).
  buyerTipMilli: 120n,        // with the 30 above the whole tip, so that it holds at low multipliers too
  buyerOpenFeePerMult: 9,     // milli-FLOP per 1x, forceOpen (measured 7.7-8.7)
  buyerOfferFeePerMult: 12,   // milli-FLOP per 1x, openChannelWithOffer (measured 11.1-11.7: 1.16 beside the escrow at 100x)
  buyerRefundFeePerMult: 16,  // milli-FLOP per 1x, computeChannel.timeout (measured 14.6)
  maxChainMultiplier: 145,
  // auto-spend waits inside a run for the multiplier to dip to enterMultiplier or lower; a third
  // on top of it (multiplierSlack) still fits under the ceiling.
  // 09:20 UTC run: eight minutes of looks every 6 s never saw 30x or lower (lowest 30.5x, the
  // dips had been 16-20x two hours earlier), so the entry was 40x and the looks are 3 s apart.
  // 2026-12-14: the faucet refill grows with spend (/limits refillSpendMultiplier 2): Scout's
  // 17:16 UTC claim after one 12 FLOP settle paid 24 FLOP (tx 0xaf99…521c). Every FLOP left
  // idle before a claim now costs two FLOP of the next grant, while an open at 100x costs about
  // 0.93 FLOP. The chain sat at 60-100x for the whole day (40x only in night dips), so the
  // entry is 110x: in practice any fee level since runtime 1014047, and the ceiling a third above.
  enterMultiplier: 110,
  calmWaitMs: 8 * 60_000,
  calmPollMs: 3_000,
  // Since runtime 1014057 the chain's multiplier stops at 100x (2026-12-19: 72 looks over 2.5 days,
  // none above 100). Planning a climb to 130x kept 0.75 FLOP idle: Scout's 4.34 FLOP gave a
  // 1.03 escrow instead of 1.75. A reading above this means the cap moved: the old rule applies.
  chainMultCap: 101,
  multiplierSlack: 1.3,
  multiplierRoom: 10,
  // Overdue grant (2026-12-06): from 12-05 16:20 UTC the multiplier never came near 40x again
  // (lowest per 8-minute run 79-357x for 22 h), so Scout's 10 FLOP grant sat unspent while
  // other agents settled 5.6-6.2 FLOP sessions with the same tensormesh miners. One grant per
  // IP per day alternates between the agents, and the faucet refuses the next one until the
  // previous grant is spent (agent_spend_missing), so an unspent grant costs the WHOLE next
  // 10 FLOP grant. Once a grant has waited urgentAfterMs, auto-spend enters at
  // urgentEnterMultiplier or lower and signs up to urgentMaxMultiplier, keeping only the open
  // fee (at the planned multiplier) plus the base reserve: the refund fee is not reserved, since
  // a failed channel's escrow stays ours and can be recovered when fees fall (the 2-failure stop
  // still halts the agent for a person). At 250x an open costs about 2.3 FLOP, the escrow about 7.7.
  urgentAfterMs: 6 * 3600_000,
  urgentEnterMultiplier: 250,
  urgentMaxMultiplier: 330,
  // Late grant (2026-12-06 15:20 UTC): with 250x entry Scout's grant still sat unspent 23 h; per
  // 8-minute run lows stayed 250-360x on 12-06 (a dip under 250x in about 1 run of 6). The
  // agent's next grant comes about 48 h after its last (one grant per IP a day, alternating),
  // and the faucet refuses it while this one is unspent, so after lateAfterMs the entry rises
  // again. Picker at 417x (15:20 UTC): min escrow 5.4 FLOP, open fee 3.69; at the 450x ceiling
  // the open reserve is about 4.4 FLOP, which leaves about 6.5 FLOP of a 10.9 grant as escrow.
  lateAfterMs: 30 * 3600_000,
  lateEnterMultiplier: 400,
  lateMaxMultiplier: 450,
  // Voucher rule change (@flop_labs 2026-12-09 ~10:11 UTC, x.com/flop_labs/status/2130606135707398374):
  // vouchers = min(escrow, G_n processed x fixed network price), retroactive; a large escrow no
  // longer raises the count. The fixed price is not published yet, so for the same escrow a
  // session should process as much real work as it can: the prompt carries all recent journal
  // rows (prefill G_n), which costs no turn time to speak of. The answer stays at 384 tokens:
  // the SDK's direct-session turn deadline is a hard 60 s, and 1024 tokens missed it twice on
  // 11-30 (mistakes #24) and again on 2026-12-09 15:13 UTC (tensormesh edge-37, offer lane,
  // channel 0xc994…3131 left Open with 3.5 FLOP); every settled session ran at 384.
  maxTokens: 384,
  // tensormesh offer lane: the picker names an edge only for its force-open minimum (30 FLOP on
  // 2026-12-09); we ask for that figure just to learn an edge, then open on the miner's offer.
  offerPickFlop: 30,
  offerPickMaxFlop: 1000,
  promptSettledRows: 400,
  promptFailedRows: 80,
  // The prompt's real journal rows are prefill G_n (~1.7 chars a token, 30 G_n a token on 14b,
  // tensormesh reads ~15,500 G_n/s inside a 60 s turn). 36,000 chars is about 21k tokens and
  // 40 s of prefill, under the picker's own 22k-token example task; the oldest rows go first.
  // 2026-12-22: 30,000. Four of 47 failures were "session inference deadline exceeded" and the
  // prompt had grown to 760,000 G_n, 50 s at the picker's own 15,115 G_n/s. This report is only the
  // first turn when no unread text is left (work-queue.mjs).
  maxPromptChars: 30000
});

/**
 * Minutes one auto-spend run may take: what its Windows task allows (schtasks /query /xml), less two to
 * end by itself. most: no limit there, or more than two sessions side by side can use (runTimes: 250 minutes, and what the run needs
 * before them and for a good place to come free); usual: nobody could say.
 */
export function runMinutes(xml, { most = 298, usual = 78 } = {}) {
  const m = /<ExecutionTimeLimit>P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?<\/ExecutionTimeLimit>/.exec(String(xml ?? '').replaceAll('\0', ''));
  if (!m) return usual;
  const [days, hours, minutes, seconds] = m.slice(1).map((x) => Number(x ?? 0));
  const all = days * 1440 + hours * 60 + minutes + Math.floor(seconds / 60);
  return all + seconds === 0 ? most : Math.min(most, all - 2);
}

/**
 * How the time of one run is shared (ms). A session is ended after killMs, its settle included; one is
 * begun while at most startMs of that is missing, so a run that finds its lane late opens a shorter one.
 * 2026-12-26: the miners sell up to 3,600 blocks (105 min) for the same open fee, and 1,496 sessions of
 * other buyers that ran 2,800 to 3,650 of them had settled, at 65 edges. Ours were ended after 62
 * minutes with a sixth of the answers paid for and never asked: 45-54M G_n for 6.8 FLOP at edge-58, whose
 * place holds 99M in a whole window, for 7.2. 2026-12-28: 125 minutes, 115 before. A block took 1.94 to 2.34 s that day,
 * so 3,600 of them two hours and more. More than 125 only in a run that has 23 minutes beside them, for the open and for a good
 * place to come free.
 * 2026-12-29: 7,200 blocks for the same price, and 240 answers. In 125 minutes four places of a small edge settle 144M G_n for 8.1 FLOP, in 250
 * minutes 307M for 10.5: the allowance holds the work by block 6,750 (multi-turn closing), 233 minutes with blocks of 2.07 s, and the settle
 * and what is around it take fifteen. A task limit of 4 h 35 min gives them, one of 2 h 15 min 125.
 */
export function runTimes(minutes, { full = 250, usual = 125, start = 10, room = 23 } = {}) {
  const runMs = minutes * 60_000;
  const killMs = Math.min(full * 60_000, Math.max(Math.min(usual * 60_000, runMs - 3 * 60_000), runMs - room * 60_000));
  return { runMs, killMs, startMs: start * 60_000, lockMs: killMs + 15 * 60_000 };
}

/**
 * Answer cap for one session: SPEND_POLICY.maxTokens, lowered to the picker's own max_tokens for
 * that edge (2026-12-12: 300 on the qwen3-14b heavy lane; 14b at 384 timed out turn 0 on
 * 2026-12-11, channel 0x82ab…696b).
 */
export function sessionTokens(pickMaxTokens, policy = SPEND_POLICY) {
  const m = Number(pickMaxTokens);
  return Number.isInteger(m) && m >= 64 && m < policy.maxTokens ? m : policy.maxTokens;
}

/**
 * Has this agent's last faucet grant waited long enough unspent to accept raised fees?
 * claimState: flop-testnet-claim-state.json; a grant counts as spent once a session settled after it.
 */
export function grantOverdue(claimState, journal, agent, now = Date.now(), policy = SPEND_POLICY) {
  const c = claimState?.[agent];
  // A later refused claim (agent_spend_missing, 2026-12-06) replaces the funded entry; its
  // lastFundedAt keeps the grant that is still unspent, so the overdue tiers keep applying.
  const funded = c?.result === 'funded' ? Date.parse(c.doneAt ?? c.at) : Date.parse(c?.lastFundedAt ?? '');
  if (!Number.isFinite(funded)) return { overdue: false, why: 'no funded grant on record' };
  const settledAfter = spentSince(journal, agent, funded).length > 0;
  if (settledAfter) return { overdue: false, why: 'grant already spent' };
  const waited = now - funded;
  if (waited < policy.urgentAfterMs) return { overdue: false, unspent: true, why: `grant waiting ${(waited / 3600_000).toFixed(1)} h` };
  const late = waited >= policy.lateAfterMs;
  return { overdue: true, unspent: true, late, why: `grant funded ${new Date(funded).toISOString()} waiting ${(waited / 3600_000).toFixed(1)} h unspent${late ? ' (late)' : ''}` };
}

/** Does this agent's next grant (one a day, only after a paid settle since the last) come within grantSoonMs? */
export function grantSoon(claimState, journal, agent, now = Date.now(), policy = SPEND_POLICY) {
  const c = claimState?.[agent];
  const funded = c?.result === 'funded' ? Date.parse(c.doneAt ?? c.at) : Date.parse(c?.lastFundedAt ?? '');
  const left = funded + DAY_MS - now;
  return left > 0 && left <= policy.grantSoonMs && spentSince(journal, agent, funded).length > 0;
}

/**
 * Who goes first in a run: an overdue grant, then a grant without a paid settle yet (without one
 * the next claim is refused), then the given order. 2026-12-22: Scribe, already safe with two
 * settles, had up to 8 sessions in a run ahead of Scout, whose new grant had none.
 */
export function agentOrder(agents, claimState, journal, now = Date.now(), policy = SPEND_POLICY) {
  const rank = (a) => { const g = grantOverdue(claimState, journal, a, now, policy); return g.overdue ? 0 : g.unspent ? 1 : 2; };
  return [...agents].sort((x, y) => rank(x) - rank(y));
}

/**
 * Our own fees at this chain fee multiplier (transactionPayment.nextFeeMultiplier, 1 = normal):
 * may we sign, and how much must stay free beside the escrow. via: how the channel is opened; an
 * open on a miner's signed offer costs a third more than a force open. refundLater: the next grant can
 * pay for a refund (grantSoon).
 */
export function feePlan(chainMult, policy = SPEND_POLICY, { overdue = false, late = false, via = 'force', refundLater = false } = {}) {
  const m = Number(chainMult);
  if (!Number.isFinite(m) || m <= 0) return { ok: false, why: 'chain fee multiplier unknown' };
  const perOpen = via === 'offer' ? policy.buyerOfferFeePerMult : policy.buyerOpenFeePerMult;
  const open = policy.buyerFeeBaseMilli + BigInt(Math.ceil(m * perOpen));
  const ceiling = overdue ? (late ? policy.lateMaxMultiplier : policy.urgentMaxMultiplier) : policy.maxChainMultiplier;
  if (m > ceiling) return { ok: false, why: `chain fees ${m.toFixed(1)}x normal, above the ${ceiling}x ceiling (our open alone would burn about ${open} milli)` };
  // Room for the climb between this look and the signature a few blocks later (+3% a block):
  // a third, and never less than 10x, so a look at the bottom of a dip is not refused seconds later.
  const top = m <= policy.chainMultCap ? Math.min(ceiling, policy.chainMultCap) : ceiling;
  const planMult = Math.min(top, Math.max(m * policy.multiplierSlack, m + policy.multiplierRoom));
  // Overdue: only the open at the planned multiplier. 2026-12-15: Scout (1.718 free, grant from
  // 12-14 17:23 UTC in forced settlements) missed a 67.4x dip by 2 milli because of the extra
  // 0.3 base reserve, although a cooperative session costs the buyer the open fee and nothing
  // more (journal 12-14: Scribe 0.752 at 88.7x and 0.788 at 92.8x, picker 0.6 at 84x; the model
  // here gives 0.83 / 0.87 / 0.79) and direct-session signs nothing above planMult.
  const need = overdue
    ? policy.buyerTipMilli + policy.buyerFeeBaseMilli + BigInt(Math.ceil(planMult * perOpen))
    : policy.buyerTipMilli + 2n * policy.buyerFeeBaseMilli + BigInt(Math.ceil(planMult * (perOpen + (refundLater ? 0 : policy.buyerRefundFeePerMult))));
  return { ok: true, why: `chain fees ${m.toFixed(1)}x${overdue || refundLater ? ` (${overdue ? 'overdue grant' : 'next grant soon'}: open fee reserved, refund not)` : ''}`, planMult, openMilli: open, reserveMilli: need > policy.reserveMilli ? need : policy.reserveMilli };
}

/**
 * A session the miner was paid for (cooperative settle, or a finalize after a forced one).
 * 2026-12-14: forced settlements were journaled as 'settled' with minerPaid null; those are
 * posted only (escrow locked through the challenge window, no voucher, no faucet credit).
 */
export const isPaidSettle = (e) => e?.event === 'settled' && e.minerPaid !== null;
/** A forced settlement still in its challenge window (new 'posted' rows and the old null-paid ones). */
export const isPostedSettle = (e) => e?.event === 'posted' || (e?.event === 'settled' && e.minerPaid === null);

/** A miner's or the picker's chain-fee gate: nobody's fault, the same miner is fine once fees fall. */
export const isFeeGate = (text) => /chain fees are [\d.]+ times normal|"min_flop_now"|escrow_below_minimum|fee multiplier [\d.]+x exceeds ceiling/.test(String(text ?? ''));
const DAY_MS = 24 * 3600_000;

/** Journal lines (flop-direct-sessions.jsonl text) as objects, bad lines skipped. */
export function readJournal(jsonl) {
  const out = [];
  for (const line of String(jsonl ?? '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { const e = JSON.parse(line); if (e && Number.isFinite(Date.parse(e.at))) out.push(e); } catch { /* skip */ }
  }
  return out;
}

/** Escrow in milli-FLOP for this free balance (base units) after the fee reserve, or null when below the minimum. */
export function escrowMilli(free, policy = SPEND_POLICY, reserveMilli = policy.reserveMilli) {
  const m = BigInt(free) / MILLI - BigInt(reserveMilli);
  if (m < policy.minEscrowMilli) return null;
  return m > policy.capMilli ? policy.capMilli : m;
}

/**
 * One session's share of the spendable escrow (milli): sessionMilli, or the miner's own minimum
 * when higher; the whole escrow when what would be left could not open a session of its own, but no
 * more of it than the next refill still needs (growthPolicy needMilli): escrow buys no G_n, and what
 * stays is there for the next session.
 */
export function sessionEscrow(escrow, minMilli = 0n, policy = SPEND_POLICY, openMilli = 0n) {
  const e = BigInt(escrow);
  const min = BigInt(minMilli);
  const byFee = BigInt(openMilli) * policy.sessionFeeRatio;
  let target = min > policy.sessionMilli ? min : policy.sessionMilli;
  if (byFee > target) target = byFee;
  // The rest must reach the same miner's minimum too (2026-12-12: tensormesh serves from 4.4 FLOP)
  // and carry its own open fee at the same ratio.
  let rest = min > policy.minEscrowMilli ? min : policy.minEscrowMilli;
  if (byFee > rest) rest = byFee;
  // This session's own open fee leaves the balance as well (2026-12-23: of 12.2 FLOP a 6 FLOP session
  // left 5, and the cheapest miner asked for 6).
  if (e > target + rest + BigInt(openMilli)) return target;
  if (policy.needMilli === undefined || e <= target) return e;
  const useful = policy.needMilli < e ? policy.needMilli : e;
  return useful > target ? useful : target;
}

/**
 * The largest refill worth working for (milli): the faucet's cap of the moment (it was 1000, 100 and 10,000 FLOP within
 * three weeks), at most refillAimMilli. limits: the body of /limits; without a cap in it the policy's own figure.
 */
export function refillCap(limits, policy = SPEND_POLICY) {
  const cap = Number(limits?.faucet?.agent?.rolling24HourCapFlop);
  if (!Number.isFinite(cap) || cap < 1) return policy.refillCapMilli;
  const milli = BigInt(Math.floor(cap)) * 1000n;
  return milli < policy.refillAimMilli ? milli : policy.refillAimMilli;
}

/**
 * How large should this agent's next session be, so that its FLOP settle the most G_n over the days?
 * The refill pays refillMultiplier x the escrow settled since the last grant, at least 10 and at
 * most the faucet's cap in 24 h (refillCap). Grants 2026-12-13..21 against the escrow settled before them: 12 -> 24,
 * 5.75 -> 11, 10.9 -> 21, 26.2 -> 52, 36.9 -> 77, 46.8 -> 90. G_n does not follow the escrow, so a
 * session carries its miner's minimum (sessionEscrow), the last one all that is left, and more only when
 *   the hours until the next claim hold too few sessions (sessionLaneMs each) for what still has to
 *   settle for a full refill (need), or for all there is: that is then shared among them;
 *   the refill cannot be full: a session's fees are missing twice in the next grant, so it carries at
 *   least growFeeRatio x its open. Scout stood at 10 FLOP a day for a week with 1.86 FLOP sessions.
 * Until 2026-12-26 a balance too small for the full refill went out 12 FLOP at a time: Scout's 32.6 in two
 * sessions of 40.6M G_n, 48 for the next day and 5.9 idle. Four of 6.6 settle 162M and bring 54 to 55.
 * Before the first settle of a grant at most half goes into one session: a forced settlement locks
 * its escrow for 10 days, and without a settle the next claim is refused.
 * Returns the policy for sessionEscrow, or the given one when the grant time is unknown.
 */
export function growthPolicy({ claimState, journal, agent, free, plan, now = Date.now() }, policy = SPEND_POLICY) {
  const funded = Date.parse(claimState?.[agent]?.lastFundedAt ?? '');
  if (!Number.isFinite(funded) || !plan?.ok) return policy;
  let settled = 0n;
  for (const e of spentSince(journal, agent, funded)) {
    try { settled += BigInt(e.maxFlop ?? e.minerPaid) / MILLI; } catch { /* amount unknown */ }
  }
  const need = policy.refillCapMilli / policy.refillMultiplier - settled;
  // A full refill is earned: escrow buys nothing more, sessions do.
  if (need <= 0n) return { ...policy, sessionMilli: policy.minEscrowMilli, sessionFeeRatio: 0n, needMilli: 0n };
  const spendable = BigInt(free) / MILLI - plan.reserveMilli;
  const fit = BigInt(Math.max(2, Math.floor((funded + policy.refillEveryMs - now) / policy.sessionLaneMs)));
  // What is there for escrow when every hour left has its session.
  const room = spendable - fit * plan.openMilli * policy.sessionCostPct / 100n;
  const least = policy.growFeeRatio * plan.openMilli;
  // With a cap above what we work for nothing is lost by settling later: no session is made larger because the hours
  // are few. What is held must last until a claim gets its turn, which may take a day longer than planned.
  const roomy = policy.refillCapMilli >= policy.refillAimMilli;
  let target = roomy ? least : room >= need ? need / fit : (room / fit > least ? room / fit : least);
  if (settled === 0n && target > (spendable - plan.openMilli) / 2n) target = (spendable - plan.openMilli) / 2n;
  if (target > policy.capMilli) target = policy.capMilli;
  return { ...policy, needMilli: need, ...(target > policy.sessionMilli ? { sessionMilli: target } : {}) };
}

/**
 * Did this failure cost nothing at all (free balance unchanged: the open transaction was refused
 * by the pool, e.g. "Transaction outcome unconfirmed (Invalid …)" on 2026-12-10 21:10 and
 * 2026-12-12 10:30 UTC)? rows: the journal, any agents.
 */
export function costNothing(rows, fail) {
  const i = rows.indexOf(fail);
  const start = rows.slice(0, i).reverse().find((e) => e.event === 'start' && e.agent === fail.agent);
  try {
    return Boolean(start?.freeBefore) && fail.freeAfter != null && BigInt(start.freeBefore) === BigInt(fail.freeAfter);
  } catch { return false; }
}

/**
 * Was this failed session's open refused by the pool, so that no channel ever existed? 2026-12-22:
 * Scribe's 0xd9d0… ("1010: Invalid Transaction: Transaction is outdated", balance unchanged) was
 * searched for a settle on every run, up to 6 min each, while 78 FLOP waited.
 */
export function neverOpened(rows, fail) {
  return neverServed(fail)
    && (fail.causes ?? []).some((c) => /\b1010\b|Invalid Transaction/.test(String(c))) && costNothing(rows, fail);
}

/**
 * Did this session end before a single turn was asked for (the outcome of its open stayed unknown)?
 * A settle needs our signature under the turns, so there is none to search for, whatever became of
 * the channel. 2026-12-23 09:00 UTC: that search took six minutes of every run after 0x31f23f0b….
 */
export const neverServed = (fail) => fail?.event === 'failed' && !fail.turns && /open (?:submission )?outcome unknown/.test(String(fail.error));

/**
 * Did the agent's latest session, started at or after since, end before anything was submitted
 * (an offer that expired between the list and the open)? Another miner may be tried at once:
 * 2026-12-22 16:14 UTC edge-45's stale offer ended a whole run with 72 FLOP free, nothing signed.
 */
export function nothingSubmitted(journal, agent, since) {
  const last = journal.filter((e) => e.agent === agent).at(-1);
  return last?.event === 'failed' && last.channelId === null && /No channel was submitted/.test(String(last.error))
    && Date.parse(last.at) >= since && costNothing(journal, last);
}

/**
 * The largest session (milli) worth opening for this plan (growthPolicy's result): twice the planned
 * size, at least ceilingMilli. 2026-12-22 20:04 UTC: Scribe had 3.6 FLOP left to settle for a full
 * refill and was sending 1.86 a session, when tensormesh edge-45's signed offer asked for 8 FLOP;
 * sessionEscrow gave it all 12, the open's outcome was lost and 12 of 16.5 FLOP were locked. A paid
 * session earns its G_n at any escrow, so that money buys four small ones instead. An overdue grant
 * takes any miner that will settle: no ceiling.
 */
export function sessionCeiling(plan, { overdue = false } = {}, policy = SPEND_POLICY) {
  if (overdue) return policy.capMilli;
  const twice = 2n * plan.sessionMilli;
  const top = twice > policy.ceilingMilli ? twice : policy.ceilingMilli;
  return top < policy.capMilli ? top : policy.capMilli;
}

/**
 * What goes into the session (milli): sessionEscrow's share, at most reach, and the minimum itself of
 * a miner that asks more than reach (farMilli). escrow: all that is there for sessions. 2026-12-23:
 * it came capped at 12 FLOP, so no second session of 6 seemed to fit after the first, and each of
 * the first four of a 100 FLOP grant would have taken 12.
 */
export function sizeSession({ escrow, reach, minMilli = 0n, grown, openMilli }) {
  if (BigInt(minMilli) > reach) return BigInt(minMilli);
  const whole = sessionEscrow(escrow, minMilli, grown, openMilli);
  return whole < reach ? whole : reach;
}

/**
 * FLOP (milli) to keep free for a refund that comes due soon: the timeout fee, when one of these
 * channels (escrows in base units, still inside their window) is large enough to be refunded at
 * this multiplier. 2026-12-22: 12 FLOP locked with 3.37 free; one more failed session would have
 * left less than the 1.53 FLOP fee that brings them back. Refunds pay for one another, so one fee.
 */
export function refundHold(escrows, mult, policy = REFUND_POLICY) {
  const fee = refundFeeMilli('timeout', mult, policy);
  if (fee === null) return 0n;
  return escrows.some((e) => { try { return Number(BigInt(e) / MILLI) * policy.maxShare >= Number(fee); } catch { return false; } }) ? fee : 0n;
}

/**
 * May this session give up as soon as the miner failed it? When its escrow is a small part of the
 * balance (SPEND_POLICY.fastFailShare), or when the refund it would wait for is too dear at this
 * multiplier anyway: the SDK refunds at any price, 1.53 FLOP at 100x for an escrow of 1.86, after
 * holding the lane for 37 minutes. Left alone, the channel is refunded in a fee dip (REFUND_POLICY).
 */
export function fastFail(sentMilli, free, { mult = NaN } = {}, policy = SPEND_POLICY) {
  if (!(Number(sentMilli) > 0)) return false;
  const fee = refundFeeMilli('timeout', mult);
  return Number(sentMilli) <= Number(BigInt(free) / MILLI) * policy.fastFailShare || (fee !== null && Number(fee) > Number(sentMilli) * REFUND_POLICY.maxShare);
}

/**
 * Did this failed session's escrow come back (fee lost only), when journaled, by a later refund,
 * or as the agent's free balance shows now? freeNow (base units, optional): 2026-12-14 Scout's
 * 12 FLOP channel 0x3bf5… was journaled with the escrow still locked and closed by itself later,
 * and a session killed at 35 min has no balance at all; both read "kept their escrow" and stopped
 * Scout for a person although every FLOP was back within the hour. Any escrow still locked keeps
 * the balance low, so the check errs to "kept"; only a faucet grant in between can hide a lock.
 */
export function escrowReturned(rows, fail, freeNow = null) {
  // 2026-12-13: channels left PendingAck after "on-chain recovery failed" (RPC WebSocket drop)
  // came back by expireForceOpen; the later 'refunded' row proves the escrow is home again.
  if (fail.channelId && rows.some((e) => e.event === 'refunded' && e.channelId === fail.channelId)) return true;
  const i = rows.indexOf(fail);
  const start = rows.slice(0, i).reverse().find((e) => e.event === 'start');
  try {
    if (!start?.freeBefore || !fail.maxFlop) return false;
    return [fail.freeAfter, freeNow].some((v) => v != null && BigInt(start.freeBefore) - BigInt(v) < BigInt(fail.maxFlop) / 2n);
  } catch { return false; }
}

/**
 * May this agent start a session now? freeNow: the agent's free balance just read (see
 * escrowReturned). closed: channel ids auto-spend's refund look found closed on chain
 * (flop-refund-state.json). A closed channel holds no escrow: it came back or paid the miner.
 * 2026-12-15: Scribe's 13:57 and 15:03 UTC sessions failed with "cooperative settlement outcome
 * unknown" (public RPC 429 / WS 1006) although one settled (+12 vouchers) and one refunded; with
 * the 12:55 killed session they read "3 kept their escrow" and Scribe sat 16 h on 19.56 FLOP.
 */
export function spendGate(journal, agent, now = Date.now(), policy = SPEND_POLICY, freeNow = null, closed = null) {
  const mine = journal.filter((e) => e.agent === agent);
  const last = mine[mine.length - 1];
  if (last?.event === 'start' && now - Date.parse(last.at) < policy.inflightMs) return { ok: false, why: `a session started ${last.at} has no result yet` };
  // A settled session after a failure shows the path works again, so only failures since the
  // agent's last settle count (2026-12-01: Scribe's 10 FLOP grant sat 7.5 h because of two
  // failures on 11-30 08:22 / 08:42 that a settle at 08:46 had already followed).
  const lastSettle = Math.max(-Infinity, ...mine.filter(isPaidSettle).map((e) => Date.parse(e.at)));
  // A fee refusal before any channel existed signed nothing and says nothing about the path.
  const fails = mine.filter((e) => e.event === 'failed' && now - Date.parse(e.at) < DAY_MS && Date.parse(e.at) > lastSettle
    && !(e.channelId === null && !/\(channel 0x/.test(String(e.error)) && isFeeGate(e.error)) && !costNothing(mine, e));
  // A failure whose escrow came back (the open was never acknowledged and the channel closed by
  // itself) cost only its fee; those get more room before a person must look, because an agent
  // without a settle loses its next faucet refill (2026-12-11: Scout refused, no settle since
  // its grant). Each one also puts its miner on the 24 h avoid list, so retries go elsewhere.
  const isClosed = (e) => Boolean(closed && e.channelId && closed.has(String(e.channelId).toLowerCase()));
  const costly = fails.filter((e) => !escrowReturned(mine, e, freeNow) && !isClosed(e));
  const lastFail = fails[fails.length - 1];
  const small = smallLock(costly, freeNow, policy);
  const rested = small && fails.length < policy.maxRestedFails && lastFail && now - Date.parse(lastFail.at) >= policy.countRestMs;
  if (rested) return { ok: true, why: `clear: ${fails.length} failures, the last over ${policy.countRestMs / 3600_000} h ago, little escrow stuck` };
  const costlyLimit = small ? Math.max(policy.maxFailsPerDay, policy.maxSmallLockFails) : policy.maxFailsPerDay;
  if (costly.length >= costlyLimit) return { ok: false, why: `${costly.length} failed sessions in 24 h kept their escrow; a person looks first` };
  if (fails.length >= policy.maxRefundedFailsPerDay) return { ok: false, why: `${fails.length} failed sessions in 24 h; a person looks first` };
  if (lastFail && now - Date.parse(lastFail.at) < policy.failPauseMs) return { ok: false, why: `last session failed at ${lastFail.at}; pausing` };
  return { ok: true, why: 'clear' };
}

/** Do these failures lock only a small part of the live free balance? Unknown amounts: no. */
function smallLock(costly, freeNow, policy) {
  if (freeNow === null || freeNow === undefined || !(policy.smallLockShare > 0)) return false;
  let locked = 0n;
  for (const e of costly) {
    if (!/^[1-9]\d*$/.test(String(e.maxFlop ?? ''))) return false;
    locked += BigInt(e.maxFlop);
  }
  return locked * 1000n <= BigInt(freeNow) * BigInt(Math.round(policy.smallLockShare * 1000));
}

/**
 * auto-spend --reviewed: a person looked at the day's failures, so neither daily count stops the
 * agent; the pause after a failure stays. 2026-12-13: Scribe sat 5 h on "4 failed sessions" with
 * 19 FLOP because --reviewed lifted only maxFailsPerDay.
 */
export const reviewedPolicy = (policy = SPEND_POLICY) => ({ ...policy, maxFailsPerDay: Infinity, maxRefundedFailsPerDay: Infinity });

/**
 * The gate while the agent's grant is overdue (grantOverdue: no paid settle since the grant for
 * urgentAfterMs). Unspent, the grant costs the whole next refill (2 x escrow settled, up to the
 * 100 FLOP rolling cap) and the daily counts only clear 24 h after the failures. 2026-12-18:
 * Scribe's 52 FLOP grant (04:49 UTC) sat 7 h on "4 failed sessions in 24 h"; all four channels
 * were miners doing no work (lockedComputeConsumed 0, three closed by themselves), the --reviewed
 * retry then failed on an RPC timeout, and the counts would have cleared only at 21:35 UTC with
 * one more failure stopping it past its 04:49 UTC claim. Each count doubles; the pause after a
 * failure stays, and failed miners stay on the avoid list, so retries go elsewhere.
 */
export const overdueGatePolicy = (policy = SPEND_POLICY) => ({ ...policy, maxFailsPerDay: policy.maxFailsPerDay * 2, maxRefundedFailsPerDay: policy.maxRefundedFailsPerDay * 2 });

/**
 * Which call refunds one of our channels, if any, at block head? ch: computeChannel.channels JSON.
 * PendingAck (a force open the miner never acknowledged): expireForceOpen after ackDeadline.
 * Open: timeout after openedAt + sla.maxDuration. Settling (a forced settlement): finalize after
 * challengeEnd, which pays the verified work and returns the rest; anyone may call it and nobody
 * has to (2026-12-19: Scout's 28.4 FLOP from 12-14 and 1.86 from 12-19). Closed: nothing.
 * pending: not due yet, look again later.
 */
export function refundPlan(ch, head) {
  if (!ch) return { ok: false, why: 'channel not found (already closed?)' };
  const key = ch.state && typeof ch.state === 'object' ? Object.keys(ch.state)[0] : String(ch.state ?? '');
  if (/^pendingack$/i.test(key)) {
    const dl = Number(ch.state[key]?.ackDeadline);
    if (!Number.isFinite(dl)) return { ok: false, why: 'pendingAck without ackDeadline' };
    if (head <= dl) return { ok: false, why: `ack deadline at block ${dl}, now ${head}; nothing signed`, pending: true };
    return { ok: true, call: 'expireForceOpen', why: `force open never acknowledged (deadline ${dl})` };
  }
  if (/^open$/i.test(key)) {
    const ends = Number(ch.openedAt) + Number(ch.sla?.maxDuration ?? 0);
    if (!Number.isFinite(ends) || head <= ends) return { ok: false, why: `window ends at block ${ends}, now ${head}; nothing signed`, pending: true };
    return { ok: true, call: 'timeout', why: `open past its window (ended ${ends})` };
  }
  if (/^settling$/i.test(key)) {
    const ends = Number(ch.state[key]?.challengeEnd ?? NaN);
    if (!Number.isFinite(ends) || head <= ends) return { ok: false, why: `challenge window ends at block ${ends}, now ${head}; nothing signed`, pending: true, settling: true };
    return { ok: true, call: 'finalize', why: `forced settlement past its challenge window (ended ${ends})` };
  }
  return { ok: false, why: `channel is ${key || 'in an unknown state'}; nothing signed` };
}

/**
 * Automatic refunds of our own stuck channels (2026-12-15). Until then only a Claude run with
 * channel-timeout --send could refund them, and the cheap moments are night fee dips nobody
 * watches: Scout's 0.816 FLOP 0x4a58…1d87 (Open, acked, the SDK lost the open's outcome on an
 * RPC drop) needs ~1.1 FLOP of timeout fee at 75x with 0.27 free, Scribe's 2 FLOP 0xa1d3…23f3
 * (PendingAck) and 1 FLOP 0xbd4e…9e28 (Open) wait the same way. A refund is signed only when its
 * fee fits the free balance and is at most maxShare of the escrow it brings back.
 * 2026-12-19: the fee is the chain's own answer (paymentInfo, channel-timeout --auto) with
 * quoteSlack for the few blocks to inclusion; the model below (2.11 at 100x, the chain asked 1.354)
 * is only the fallback. It kept Scribe's 1.152 FLOP 0xac44 locked through the 16x dip of 12-18.
 * Fees, milli-FLOP per 1x: expireForceOpen 0.143 at 20.3x (7), timeout 1.470 at 100.7x (14.6),
 * finalize 7.343 at 99.7x (73.6).
 */
export const REFUND_POLICY = Object.freeze({
  feeBaseMilli: 30n,
  feePerMult: { expireForceOpen: 8, timeout: 16, finalize: 80 },
  quoteSlack: 1.1,
  maxShare: 0.25,
  // Small escrows: a quarter of 0.6 FLOP needs fees under 11x, which days go without. A fee up to
  // smallFeeMilli (timeout at about 16x, the floor of an ordinary dip) goes at up to smallMaxShare.
  smallFeeMilli: 240n,
  smallMaxShare: 0.5,
  // finalize pays the miner's verified work first, so what comes back is not known beforehand.
  finalizeMaxShare: 0.1,
  // An agent whose grant is overdue (no paid settle since it) has its next claim refused until
  // it settles, so the refund that frees FLOP for that settle may cost up to this share
  // (2026-12-15: Scout's 0.816 FLOP in 0x4a58 was its only way back; 25% allowed it under ~8x).
  blockedMaxShare: 0.75,
  slack: 1.3,
  retryAfterFailMs: 6 * 3600_000,
  lookbackMs: 14 * 24 * 3600_000,
  reconcileTries: 6,                    // runs that ask how a closed channel ended before giving up
  // A channel found too dear is not asked again while fees stand where they stood (dearLooks).
  dearRestMs: 3600_000,
  dearFallShare: 0.9,
  dearLooksPerRun: 2,
  settlingRestMs: 3600_000,             // inside its challenge window: one look an hour
  // Forced settlements (the challenge window alone is 604,800 blocks), and channels a look found on the chain and left there, mostly for
  // the fee. Until 2026-12-29 those had 14 days: sixteen of Scribe's with 26.1 FLOP, refused at 100x since 12-17, would have been
  // forgotten one after the other from 12-31 on. They come back when the fees fall, whenever that is.
  postedLookbackMs: 120 * 24 * 3600_000,
  // Of what the miner had not earned in a forced settlement a fifth is kept (the pallet's refundPenalty).
  finalizeBackShare: 0.8,
  // The campaign ends about 2027-02-28. If fees are still high then, a small gain that can still be spent is better than none: from this
  // day a refund goes as soon as its fee leaves a tenth of what comes back (at 100x: 0.5 to 1.3 FLOP of 1.86 to 2.72). Not a forced settlement: what the miner did
  // earn there goes to him first, so of 12 FLOP back less than the fee of 8.2 may be left.
  lastCallAt: Date.parse('2027-02-10T00:00:00Z'),
  lastCallShare: 0.9
});

/** Our fee for a refund call at this multiplier (milli), or null for an unknown call. */
export function refundFeeMilli(call, mult, policy = REFUND_POLICY) {
  const per = policy.feePerMult[call];
  const m = Number(mult);
  if (!per || !Number.isFinite(m) || m <= 0) return null;
  return policy.feeBaseMilli + BigInt(Math.ceil(m * policy.slack * per));
}

/** Did settle-reconcile's output settle how the closed channel ended? 'done' or 'retry'. */
export const reconcileVerdict = (line) => (/^journaled|^already journaled|^not a cooperative settle \((?!no terminal event found)/.test(String(line ?? '')) ? 'done' : 'retry');

/** May we sign this refund now? escrow, free and quote (the chain's fee for the call, if known) in base units. */
export function refundDecision({ call, mult, escrow, free, blocked = false, quote = null, now = Date.now() }, policy = REFUND_POLICY) {
  const fee = quote === null ? refundFeeMilli(call, mult, policy) : BigInt(Math.ceil(Number(BigInt(quote) / 10n ** 12n) * policy.quoteSlack / 1000));
  if (fee === null) return { ok: false, status: 'dear', why: `fee unknown (${call} at ${mult}x)` };
  const esc = BigInt(escrow ?? 0) / MILLI;
  const fr = BigInt(free ?? 0) / MILLI;
  const back = call === 'finalize' ? Number(esc) * policy.finalizeBackShare : Number(esc);
  const tag = `${call} about ${Number(fee) / 1000} FLOP at ${Number(mult).toFixed(1)}x for ${call === 'finalize' ? 'at most ' : ''}${Math.round(back) / 1000} FLOP back`;
  if (fee > fr) return { ok: false, status: 'dear', feeMilli: fee, why: `${tag}: free ${Number(fr) / 1000} cannot pay it` };
  if (call !== 'finalize' && now >= policy.lastCallAt && Number(fee) <= back * policy.lastCallShare) return { ok: true, status: 'go', feeMilli: fee, why: `${tag}, before the campaign ends` };
  const share = call === 'finalize' ? policy.finalizeMaxShare
    : blocked ? policy.blockedMaxShare
      : fee <= policy.smallFeeMilli ? policy.smallMaxShare : policy.maxShare;
  if (Number(fee) > Number(esc) * share) return { ok: false, status: 'dear', feeMilli: fee, why: `${tag}: over ${share * 100}% of the escrow${blocked ? ' (grant overdue)' : ''}` };
  return { ok: true, status: 'go', feeMilli: fee, why: tag };
}

/**
 * Channels of this agent worth a refund look: failed sessions with a channel id in the last
 * lookbackMs, and forced settlements (isPostedSettle) in the last postedLookbackMs, not refunded or
 * finalized later, not seen closed, and not failed a refund in the last retryAfterFailMs.
 * state: flop-refund-state.json, { [channelId]: { status, at } }. A channel seen there and not closed ('dear', 'settling', 'failed')
 * holds FLOP of ours and has postedLookbackMs too.
 */
export function refundCandidates(journal, agent, state = {}, now = Date.now(), policy = REFUND_POLICY) {
  const out = []; const size = {};
  for (const e of journal) {
    const posted = isPostedSettle(e);
    if (e.agent !== agent || !(e.event === 'failed' || posted) || !/^0x[0-9a-f]{64}$/i.test(String(e.channelId ?? ''))) continue;
    const id = e.channelId.toLowerCase(); const held = posted || ['dear', 'settling', 'failed'].includes(state[id]?.status);
    if (now - Date.parse(e.at) > (held ? policy.postedLookbackMs : policy.lookbackMs)) continue;
    if (out.includes(id)) continue;
    if (journal.some((r) => ['refunded', 'finalized'].includes(r.event) && String(r.channelId ?? '').toLowerCase() === id)) continue;
    const s = state[id];
    // Closed, but settle-reconcile could not say how (2026-12-21: 0x8f23… and 0xad3a…, "exit 1" on a
    // pruned RPC node): looked at again, a few times, or a paid settle would stay a failure.
    const recheck = s?.status === 'closed' && s.reconcile === 'retry' && Number(s.tries) < policy.reconcileTries;
    if ((s?.status === 'closed' && !recheck) || s?.status === 'refunded') continue;
    if (s?.status === 'failed' && now - Date.parse(s.at) < policy.retryAfterFailMs) continue;
    if (s?.status === 'settling' && now - Date.parse(s.at) < policy.settlingRestMs) continue;
    out.push(id); size[id] = Number(e.maxFlop) || 0;
  }
  // The largest escrow first: on 2026-12-22 fees dipped to 74x, 14 channels of 0.6-2.7 FLOP were
  // looked at again, and the 12 FLOP one, due for 9 minutes, came last after 7 more.
  return out.sort((a, b) => size[b] - size[a]);
}

/**
 * Which refund candidates to look at now. Each look is a process with its own RPC connection.
 * 2026-12-22: 19 looks at an unchanged 100x took about 2 minutes of every run (6-7 s each) and as
 * many connections to a public RPC that drops our sockets. A channel found 'dear' rests while
 * the multiplier stays above dearFallShare of the one it was refused at and 'blocked' is the same.
 * After dearRestMs it is looked at anyway (a late settle, a new balance), the longest unseen
 * first, dearLooksPerRun a run. Multiplier unknown now or then: looked at, as before.
 */
export function dearLooks(ids, state = {}, { mult, blocked = false } = {}, now = Date.now(), policy = REFUND_POLICY) {
  const rests = (id) => {
    const s = state[id];
    return s?.status === 'dear' && Boolean(s.blocked) === Boolean(blocked) && Number(s.mult) > 0
      && Number(mult) > 0 && Number(mult) >= Number(s.mult) * policy.dearFallShare;
  };
  const at = (id) => Date.parse(state[id].at) || 0;
  const again = new Set(ids.filter((id) => rests(id) && now - at(id) >= policy.dearRestMs)
    .sort((a, b) => at(a) - at(b)).slice(0, policy.dearLooksPerRun));
  return ids.filter((id) => !rests(id) || again.has(id));
}

/** The channel a session said it had opened (session-runtime named), from what it had printed when it was ended. */
export const openedId = (printed) => /channel (0x[0-9a-f]{64}) is on the chain/i.exec(String(printed ?? ''))?.[1].toLowerCase() ?? null;

/**
 * The journal row for a direct session that auto-spend had to kill (spawnSync timeout): the
 * session wrote 'start' but never its result, so without this row the gate forgot the failure
 * and the miner was not avoided (2026-12-13 12:28 UTC: Scribe on edge-10 hung 35 min; its
 * channel was acked but never attested, refunded by timeout). null when a result exists. status: the
 * exit code of one that broke off by itself.
 */
export function killedSessionRow(journal, agent, { miner, maxFlop, ms, status = null, share = null }, now = Date.now()) {
  const mine = journal.filter((e) => e.agent === agent);
  const last = mine[mine.length - 1];
  if (last?.event !== 'start') return null;
  return { at: new Date(now).toISOString(), agent, miner, ...(last.model ? { model: last.model } : {}), maxFlop: String(maxFlop), event: 'failed', error: status === null ? `direct-session killed after ${Math.round(ms / 60_000)} min without a result` : `direct-session broke off without a result (exit ${status})`, ...(share === null ? {} : { close: { share } }), channelId: null, freeAfter: null };
}

/**
 * The same for a session that was cut off together with its run (the computer restarted: 2026-12-10, 12-11,
 * 12-21): its start is older than a session can last. said: the session's own log.
 */
export function cutOffRow(journal, agent, { olderMs, said }, now = Date.now()) {
  const start = journal.filter((e) => e.agent === agent).at(-1);
  if (start?.event !== 'start' || !(now - Date.parse(start.at) >= olderMs)) return null;
  return { at: new Date(now).toISOString(), agent, miner: start.miner, ...(start.model ? { model: start.model } : {}), maxFlop: start.maxFlop, event: 'failed', error: 'direct-session was cut off with its run, without a result', channelId: openedId(said), freeAfter: null };
}

/**
 * A failure that says nothing about the miner a session on its signed offer would meet: the outcome
 * of our own open was lost on the way, the RPC node's socket dropped, our program broke off, or a force
 * open was not acknowledged (an offer needs no acknowledgement). 2026-12-21..23: 14 of 32 failures were of this
 * kind and kept six miners out for a day each, edge-11 among them, one of the two best lanes then.
 * 2026-12-26 18:03 UTC: so is "opened channel missing from finalized state", a node that lagged.
 */
export const notTheMiner = (e) => /open (?:submission )?outcome unknown|miner acknowledgement timed out|WebSocket is not connected|was cut off with its run|broke off without a result/.test(String(e?.error))
  || /^(?:disconnected from wss?:|opened channel missing from finalized state)/.test(String(e?.causes?.[0]));

/**
 * Miners that failed any of our sessions in the last 24 h (turn timeout, any error of theirs), or
 * left one to a forced settlement (no cooperative settle: escrow locked ~12.6 days).
 */
export function avoidMiners(journal, now = Date.now(), policy = SPEND_POLICY) {
  const out = new Set();
  // A failure whose channel settle-reconcile later found settled on chain paid its miner; only our
  // side lost the answer (2026-12-16: avoiding 5DAG35W6… for one left Scribe without a miner).
  // Until 2026-12-19 this was guessed from the free balance, and at 100x a refunded failure
  // (~2.1 FLOP of fees, 1.8 escrow) looked paid: edge-11 and edge-40 failed, were not avoided and
  // failed again.
  const paid = paidChannels(journal);
  for (const e of journal) if (e.event === 'failed' && e.miner && !isFeeGate(e.error) && !notTheMiner(e) && !costNothing(journal, e) && !paid.has(channelKey(e)) && now - Date.parse(e.at) < policy.avoidMinerMs) out.add(e.miner);
  // One failure does not bench an edge with a strong record: edge-16 settled 13 of 16, and six of
  // those settles came within a day of one of its failures.
  for (const m of minerRecords(journal, now).values()) if (m.settled > 0 && m.settled >= 2 * m.failed && !m.failingNow) out.delete(m.miner);
  for (const e of journal) if (isPostedSettle(e) && e.miner && now - Date.parse(e.at) < policy.avoidMinerMs) out.add(e.miner);
  return out;
}

/**
 * The avoid list for a last resort: when nobody else accepts, a miner that settled for us in the
 * last 48 h and whose single latest failure is over secondChanceMs old may be asked again.
 * 2026-12-21 12:30 UTC: 43 edges ready, one to three accepting at a time for some seconds
 * (28, 03, 10, 01), three of those benched for one failure each, and 83 FLOP stood idle.
 */
export function lastResortAvoid(journal, now = Date.now(), policy = SPEND_POLICY) {
  const out = avoidMiners(journal, now, policy);
  const posted = new Set(journal.filter((e) => isPostedSettle(e) && now - Date.parse(e.at) < policy.avoidMinerMs).map((e) => e.miner));
  for (const m of minerRecords(journal, now).values()) if (m.settled > 0 && !m.failingNow && now - m.lastFail > policy.secondChanceMs && !posted.has(m.miner)) out.delete(m.miner);
  return out;
}

const channelKey = (e) => (e?.channelId ? String(e.channelId).toLowerCase() : null);
const paidChannels = (journal) => new Set(journal.filter((e) => isPaidSettle(e) && e.channelId).map(channelKey));

/**
 * Per miner, our sessions (either agent) in the last windowMs: { miner, settled, failed, last (ms
 * of the last settle), failingNow (its two latest both failed) }. Fee refusals, failures of our own
 * (notTheMiner) and tries that opened and paid nothing (costNothing) do not count, and a failure whose
 * channel was later found settled counts once, as the settle. 2026-12-26 21:13 UTC: two opens no block took
 * made edge-58 "failing now", 17 paid settles or not; its bench for an earlier failure came back, and for ten
 * hours 32 FLOP went to miners that settled 4 to 31M G_n a session where edge-58 gave 39 to 54M.
 * Failures in a row means that a later session was opened after the first of them had failed. Side by side both
 * agents meet the same bad quarter of an hour: 2026-12-28 07:47 and 07:51 UTC, edge-58 again, three settles before.
 */
export function minerRecords(journal, now = Date.now(), windowMs = 48 * 3600_000) {
  const paid = paidChannels(journal);
  const results = []; const started = {};
  for (const e of journal) {
    if (e?.event === 'start') started[e.agent] = Date.parse(e.at);
    const from = started[e?.agent]; // one start, one result: a row without a start of its own counts from its end
    if (['settled', 'failed'].includes(e?.event) && !e.failedAt) delete started[e.agent];
    const t = Date.parse(e?.failedAt ?? e?.at);
    if (!e?.miner || !(now - t < windowMs)) continue;
    if (isPaidSettle(e)) results.push({ miner: e.miner, t, ok: true });
    else if (e.event === 'failed' && !isFeeGate(e.error) && !notTheMiner(e) && !costNothing(journal, e) && !paid.has(channelKey(e))) results.push({ miner: e.miner, t, ok: false, from: from ?? t });
  }
  const out = new Map();
  for (const r of results.sort((x, y) => x.t - y.t)) {
    const m = out.get(r.miner) ?? { miner: r.miner, settled: 0, failed: 0, last: 0, lastFail: 0, failingNow: false, prevFailed: false, firstFail: 0 };
    if (!r.ok && !m.prevFailed) m.firstFail = r.t; // of the failures since the last settle
    m.failingNow = !r.ok && m.prevFailed && r.from >= m.firstFail;
    if (r.ok) { m.settled++; m.last = r.t; } else { m.failed++; m.lastFail = r.t; }
    m.prevFailed = !r.ok;
    out.set(r.miner, m);
  }
  return out;
}

const SS58 = /^5[1-9A-HJ-NP-Za-km-z]{46,47}$/;
// tensormesh's own hosts: its edges, and since 2026-12-23 the gc-NN miners its list and picker name
// beside them (operator "Grandcroix TensorMesh"). 2026-12-24: 120 more at gc-NN.g, 49 of the 65 that took a
// 6.4 FLOP session; while they were refused here Scribe found "no usable miner" for hours.
// 2026-12-26: the operator renamed itself TensorNet; all 275 listed miners kept their account and number
// and moved to tensornet.app (its own page rewrites the old name to the new one).
export const ENDPOINT = /^https:\/\/(?:edge-\d{1,3}\.f|gc-\d{1,3}(?:\.g)?)\.tensor(?:mesh|net)\.app$/;
/** The operator's index: its present home first, the one from before the renaming while it still answers. */
export const OPERATOR_HOMES = ['https://flop.tensornet.app', 'https://flop.tensormesh.app'];
export async function operatorHome(ask, homes = OPERATOR_HOMES) {
  for (const home of homes) {
    try { if (Array.isArray((await ask(`${home}/api/miners`))?.body?.data)) return home; } catch { /* the next one */ }
  }
  return homes[0];
}
const MODEL = /^qwen\/qwen3-(8b|14b)$/;

/** Is a /api/pick answer one we may open a channel to, for this escrow? */
export function checkPick(pick, escrow, avoid = new Set(), policy = SPEND_POLICY) {
  if (!pick || typeof pick !== 'object') return { ok: false, why: 'no pick' };
  // The picker's own refusal (e.g. its chain-fee gate) is the reason to log, not the missing miner.
  if (pick.miner === undefined && typeof pick.error === 'string') return { ok: false, why: `picker refused: ${pick.error.slice(0, 200)}` };
  if (!SS58.test(String(pick.miner))) return { ok: false, why: 'miner is not an ss58 address' };
  if (!ENDPOINT.test(String(pick.endpoint))) return { ok: false, why: `endpoint ${pick.endpoint} is not a tensormesh edge` };
  if (!MODEL.test(String(pick.model))) return { ok: false, why: `model ${pick.model} not allowed` };
  const min = Number(pick.min_escrow_flop);
  if (!Number.isFinite(min) || BigInt(Math.ceil(min * 1000)) > BigInt(escrow)) return { ok: false, why: `min escrow ${pick.min_escrow_flop} above ${escrow} milli` };
  if (pick.free_slots !== undefined && !(Number(pick.free_slots) > 0)) return { ok: false, why: 'no free slots' };
  if (avoid.has(pick.miner)) return { ok: false, why: `miner ${pick.miner.slice(0, 8)}… failed us in the last 24 h` };
  return { ok: true, why: 'tensormesh edge, within escrow' };
}

/**
 * Offer lane at tensormesh: since 2026-12-08 21:10 UTC its picker acknowledges force opens only
 * from 30 FLOP, but its miners keep signed session offers in the official mailbox (minEscrow
 * 0.5 FLOP, maxTurns 1024, maxDuration 1200 on 2026-12-09) and its homepage says the CLI's
 * offer route works. pick: the picker's answer for a 30 FLOP session (only to learn an edge
 * with free slots); offers: mailbox /api/session-offers?miner= for that miner. The user approved
 * the extra lanes on 2026-12-09. Returns the smallest escrow its offer accepts (milli) and what the
 * channel gets with it: maxTurns, maxDurationBlocks (null when the offer does not say).
 */
export function checkOfferPick(pick, offers, escrow, avoid = new Set()) {
  if (!pick || typeof pick !== 'object' || pick.miner === undefined) return { ok: false, why: 'no tensormesh edge to ask for an offer' };
  if (!SS58.test(String(pick.miner))) return { ok: false, why: 'miner is not an ss58 address' };
  if (!ENDPOINT.test(String(pick.endpoint))) return { ok: false, why: `endpoint ${pick.endpoint} is not a tensormesh edge` };
  if (!MODEL.test(String(pick.model))) return { ok: false, why: `model ${pick.model} not allowed` };
  if (pick.free_slots !== undefined && !(Number(pick.free_slots) > 0)) return { ok: false, why: 'no free slots' };
  if (avoid.has(pick.miner)) return { ok: false, why: `miner ${pick.miner.slice(0, 8)}… failed us in the last 24 h` };
  const list = (Array.isArray(offers?.data) ? offers.data : []).filter((d) => d?.offer?.miner === pick.miner);
  if (list.some((d) => d?.onChainFacts?.blacklisted === true)) return { ok: false, why: 'miner blacklisted on chain' };
  const terms = list.map(({ offer: o }) => { try { return { min: BigInt(o.minEscrow), maxTurns: Number(o.maxTurns) || null, maxDurationBlocks: Number(o.maxDuration) || null }; } catch { return null; } }).filter((o) => o !== null && o.min <= BigInt(escrow) * MILLI);
  if (!terms.length) return { ok: false, why: `no signed mailbox offer from ${pick.miner.slice(0, 8)}… within ${escrow} milli` };
  const { min, ...rest } = terms.reduce((x, y) => (y.min < x.min ? y : x));
  return { ok: true, why: 'tensormesh edge, signed mailbox offer within escrow', minMilli: (min + MILLI - 1n) / MILLI, ...rest };
}

/**
 * tensormesh's own list of its miners (GET /api/miners: miner, endpoint, model, ready,
 * acceptingNow, minEscrowFlop; 44 of 52 ready on 2026-12-17). Its picker names one edge by load
 * and kept naming the two we avoid (5FCwis… edge-11, 5DAG35… edge-58), which left both agents
 * with no usable miner for a day. The list lets the offer lane try other listed edges: only
 * miners the operator lists as ready and accepting, on its own endpoints, cheapest floor first,
 * never one we avoid. Each still needs its signed mailbox offer (checkOfferPick) before an open.
 */
export function listCandidates(body, escrow, avoid = new Set(), max = 4) {
  const list = Array.isArray(body?.data) ? body.data : [];
  return list
    .filter((m) => m && m.ready === true && m.acceptingNow !== false && SS58.test(String(m.miner)) && ENDPOINT.test(String(m.endpoint)) && MODEL.test(String(m.model)) && !avoid.has(m.miner))
    .map((m) => ({ miner: m.miner, endpoint: m.endpoint, model: m.model, floor: Number(m.minEscrowFlop) }))
    .filter((m) => Number.isFinite(m.floor) && m.floor > 0 && BigInt(Math.ceil(m.floor * 1000 - 1e-6)) <= BigInt(escrow))
    .sort((x, y) => x.floor - y.floor)
    .slice(0, max);
}

/**
 * The listed qwen3-14b miners that take a session now, best first: what it should settle there
 * (multi-turn.mjs sessionLoad) per FLOP it costs, which is the miner's minimum escrow, our open
 * and a share of the failed ones. 2026-12-23: at 10 FLOP a session edge-11 carries about 22M G_n,
 * edge-14 17M and a gc miner 5M; the picker, which spreads load, named a gc miner every time.
 * Two free places at least: the last one is often gone before our open is acknowledged.
 * known: miners that settled for us; kept: what they gave of what they promised (promiseKept); busy:
 * also those without room now, to see what we could wait for; blockSeconds and seconds go to
 * sessionLoad. What the list says is a promise: laneByOffer asks.
 * What we could wait for is every miner with hopePlaces to be had, and no more sessions beside ours than leave them. In the 57 looks
 * of 2026-12-28 20:14 to 20:43 UTC a session that waits for that brings 213M G_n after 2 minutes in the mean, one time in ten after more
 * than 5; with one place less it takes the best of the moment, 183M. Until that day a busy miner counted with one place, so the bar
 * stood at 4.7M G_n a FLOP and Scribe took 89M G_n at edge-04 at 12:17.
 * A miner may stand here twice: via 'offer', and via 'force' at the price it lists for an open without
 * its signed offer (plainTerms). forceMilli: what that open costs; forceEscrow: what is there for it,
 * more than escrow because it is cheaper; refused: plainRefusals' answer.
 * sizeOf(minMilli, via): what a session with that minimum is sent (sizeSession). 2026-12-25 01:01 UTC: gc-197
 * asked for 4 FLOP and got 7.787, because Scout's refill had to grow; weighed at 4 it passed for a usual
 * lane, and two sessions brought 25M G_n each where edge-58 gives 99M for the same FLOP.
 * Lanes as good as the best one (laneTie) go by how many blocks their work takes at the places a visit is given. 240 answers hold 413M G_n
 * at the most, wherever they are bought, so in sessions of four hours 24 of 90 small edges came to the same value with five places free
 * and the order of the list took one of 191 minutes before one of 149 (2026-12-29).
 */
export function bestLanes(body, escrow, avoid = new Set(), { openMilli = 930n, forceMilli = openMilli, forceEscrow = escrow, known = new Set(), kept = new Map(), several = 1, refused = null, busy = false, sizeOf = null, ...time } = {}, policy = SPEND_POLICY) {
  const room = policy.hopePlaces + policy.placeLoss;
  const emptied = (m) => ({ ...m, acceptingNow: true, capacity_fits: true, capacity_free_slots: Math.max(Number(m.capacity_free_slots) || 0, Math.min(room, Number(m.places) || room)), in_progress: Math.min(Number(m.in_progress) || 0, Math.max(0, (Number(m.places) || Infinity) - room)) });
  const list = (Array.isArray(body?.data) ? body.data : []).map((m) => (busy && m ? emptied(m) : m));
  const soon = ({ row, load }) => load.gn / (Number(row.visit_gflops ?? row.session_gflops) || 1);
  const plain = list.filter((m) => !refused?.miners.has(m?.miner) && !refused?.kinds.has(plainKind(m?.endpoint, policy))).map((m) => plainTerms(m, { ...time, sends: sizeOf && ((milli) => sizeOf(milli, 'force')) })).filter(Boolean);
  const lanes = [['offer', list, escrow], ['force', plain, forceEscrow]].flatMap(([via, some, most]) => {
    const rows = new Map(some.map((m) => [m?.miner, m]));
    return listCandidates({ data: some }, most, avoid, Infinity).filter((c) => c.model === 'qwen/qwen3-14b').map((c) => ({ ...c, via, row: rows.get(c.miner) }));
  })
    .filter(({ row }) => row.capacity_fits !== false && !(Number(row.capacity_free_slots) < 2))
    .map((c) => { const load = sessionLoad(c.row, time); return { ...c, load, value: laneValue(c, load, c.floor, { openMilli, forceMilli, known, kept, several, sizeOf }, policy) }; })
    .sort((x, y) => y.value - x.value);
  const near = lanes.filter((l) => l.value >= policy.laneTie * lanes[0].value);
  return [...near.sort((x, y) => soon(x) - soon(y)), ...lanes.slice(near.length)];
}
/**
 * What a miner has room for on chain. state: the SDK's readMinerCapacityState, seen: its minerCapacity, one: the G_n a second one session is given
 * there, by the list, or null. Since the afternoon of 2026-12-31 116 of the operator's 335 miners (all edges but four) name a reservation of four
 * times their capacity: an open that reserves its place by itself is refused on chain, and "places are given to requests (computeChannel.forceOpen)
 * in the order they come". The SDK's figure says "fully reserved" there whatever is free, and the list no free place. What counts then is whether
 * one more session of the usual size fits beside the reservations that live: the middle one of them, or one when that is less. Elsewhere, or with
 * one null (an open on an offer does reserve its place by itself), the SDK's word stands.
 */
export function roomOf(state, seen, one = null) {
  if (!(one > 0) || !(seen?.cap > 0n) || !(seen.rate > 0n)) return seen;
  const live = state.reservations.filter((r) => r.lapsesAt > state.block).map((r) => r.rateGnPerSec).sort((x, y) => (x < y ? -1 : 1));
  const listed = BigInt(Math.floor(one)); const usual = live[live.length >> 1] ?? listed; const rate = seen.rate <= seen.cap ? seen.rate : usual < listed ? usual : listed;
  const full = live.length >= Number(state.maxReservations ?? Infinity);
  const free = full || rate <= 0n ? 0 : Number(seen.free / rate);
  return { ...seen, rate, places: Number(seen.cap / rate), places_free: free, fits: free > 0, ...(free > 0 ? { reason: undefined } : { reason: seen.reason ?? 'fully_reserved' }) };
}

/** The listed miners of DEEP_MODEL that take an open without an offer: whom to ask the chain about (roomOf). */
export const deepMiners = (body) => (Array.isArray(body?.data) ? body.data : []).filter((m) => m?.model === DEEP_MODEL && m.ready === true
  && SS58.test(String(m.miner)) && ENDPOINT.test(String(m.endpoint)) && Number(m.session_gflops) > 0 && Number(m.withoutSignedOffer?.otherwise?.baseFlop) > 0);

/**
 * Miners of DEEP_MODEL a request just went unanswered at (deepRestMs), and all: whether the last deepStrikes requests anywhere were lost, the
 * newest within deepAllMs. A lost request costs about 1.9 FLOP of fees and 20 minutes, a served one brings about 300M G_n.
 * A channel that was opened and brought no answer at all is another matter: something about our session does not fit there, and the next one would
 * lock its escrow the same way. Then nobody asks for deepFaultMs, so that a person looks first; once a session has settled there it is no longer a question of that.
 */
export function deepRests(journal, now = Date.now(), policy = SPEND_POLICY) {
  const visits = journal.filter((e) => e.model === DEEP_MODEL && e.channelId && (e.event === 'failed' || isPaidSettle(e)));
  const lost = (e) => e.event === 'failed' && /miner acknowledgement timed out/.test([e.error, ...(e.causes ?? [])].join(' ')); const age = (e) => now - Date.parse(e.failedAt ?? e.at);
  const last = visits.slice(-policy.deepStrikes); const fault = (e) => e?.event === 'failed' && !lost(e) && !(e.turns > 0) && age(e) < policy.deepFaultMs && !visits.some(isPaidSettle);
  return { miners: new Set(visits.filter((e) => lost(e) && age(e) < policy.deepRestMs).map((e) => e.miner)), all: fault(last.at(-1)) || (last.length === policy.deepStrikes && last.every(lost) && age(last.at(-1)) < policy.deepAllMs) };
}

/**
 * The places at DEEP_MODEL's miners an agent may ask for now, best first. rooms: roomOf by miner. One place there settles 126,808 to 133,956 G_n
 * a block, four to five times one of qwen3-14b, for 7.5 FLOP and up to 85 answers: 2026-12-31 13:30 to 16:20 UTC six sessions of 7.5 FLOP of one buyer
 * at edge-58 settled 302 to 311M G_n each in 3,200 to 3,280 blocks. Our best ones on qwen3-14b that day brought 77 to 99M for 6.4 to 11.2.
 */
export function deepLanes(body, escrow, rooms, avoid = new Set(), time = {}, rests = { miners: new Set(), all: false }, policy = SPEND_POLICY) {
  if (rests.all) return [];
  return deepMiners(body).filter((m) => !avoid.has(m.miner) && !rests.miners.has(m.miner) && rooms.get(m.miner)?.places_free > 0 && rooms.get(m.miner).places >= policy.deepPlaces).map((m) => {
    const o = m.withoutSignedOffer.otherwise; const room = rooms.get(m.miner);
    const turns = Math.min(DEEP_TURNS.maxTurns, Number(o.maxTurns) || 0); const floor = Math.ceil((Number(o.baseFlop) + (Number(o.perAnswerFlop) || 0) * turns) * 1000 - 1e-6) / 1000;
    const row = { ...m, maxTurns: turns, maxDurationBlocks: Math.min(Number(o.maxDurationBlocks) || 0, DEEP_TURNS.mostWindow), session_gflops: Number(room.rate), places: room.places, in_progress: Math.max(0, room.places - room.places_free) };
    return { miner: m.miner, endpoint: m.endpoint, model: m.model, via: 'force', floor, minMilli: BigInt(Math.round(floor * 1000)), free: room.places_free, turns, window: row.maxDurationBlocks, load: sessionLoad(row, time, DEEP_TURNS) };
  }).filter((l) => l.turns > 1 && l.window >= DEEP_TURNS.minWindow && l.minMilli <= BigInt(escrow) && l.load.gn >= policy.deepLeastGn)
    .sort((x, y) => y.free - x.free || y.load.gn - x.load.gn);
}
const laneKey = (x) => `${x.miner} ${x.via ?? 'offer'}`;
/** What a session costs in escrow: the miner's minimum, or more when we send more (sizeOf). */
const laneEscrow = (floor, sizeOf, via) => (sizeOf ? Math.max(floor, Number(sizeOf(BigInt(Math.ceil(floor * 1000 - 1e-6)), via)) / 1000) : floor);
/** G_n per FLOP a session costs: its escrow, the open and a share of the failed ones. A miner with so many places may not settle in time (crowdSettles). */
const laneValue = (lane, load, floor, { openMilli, forceMilli, known, kept, several = 1, sizeOf }, policy) => load.gn * (kept.get(laneKey(lane)) ?? (known.has(lane.miner) ? 1 : policy.unknownShare))
  * Math.min(Number(lane.row?.places) >= TURN_POLICY.crowd ? policy.crowdSettles : 1, lane.via === 'force' && plainKind(lane.endpoint, policy) === 'several' ? several : 1)
  / (laneEscrow(floor, sizeOf, lane.via) + Number(BigInt(lane.via === 'force' ? forceMilli : openMilli) * policy.sessionLossPct / 100n) / 1000);

/**
 * What tensormesh's list asks for a channel opened without a signed offer, as a row bestLanes can weigh,
 * or null. Its field withoutSignedOffer, first seen 2026-12-24: "6 FLOP plus 0.02 FLOP per answer, at
 * most 60 answers, up to 3600 blocks". By 14:00 UTC that day others had opened 458 channels at exactly
 * those prices and every one was acknowledged: 404 settled, 42 open, 12 refunded. Ours of 12-23 (0 of 17
 * acknowledged) had paid 4 FLOP. On offers the same miners sold 20 answers for 6.4 to 13.5 FLOP.
 * How many answers, and how many places they get: since 2026-12-28 20:00 UTC the small edges have 10 to 13 places in place of 20 to 28,
 * twice as fast each, and sell 240 answers. Of the busiest buyer's 56 visits until 20:41 those of 120 and 130 answers were given five
 * places at the most, of 160 six, of 200 and 240 eight (since 20:38 six of ten), otherwise what was free; at edge-58 120 answers were given
 * two and 240 four. So a place is bought with 24 answers, at edge-58 with 60. Those who sell 40 or 60 answers gave one place, whatever was free.
 * The answers are for all places that are free, as far as the session may read for them (multi-turn.mjs buyPart), and never more than
 * the balance holds (time.purse, answersToBuy). What is planned with is what a visit finds in the mean a minute later (placeLoss).
 */
export function plainTerms(m, time = {}, policy = SPEND_POLICY) {
  const num = (v) => (Number(v) > 0 && Number.isFinite(Number(v)) ? Number(v) : null);
  const o = m?.withoutSignedOffer?.otherwise; const one = num(m?.session_gflops); const places = num(m?.places) ?? 0;
  const [base, each, most, blocks] = [num(o?.baseFlop), num(o?.perAnswerFlop), num(o?.maxTurns), num(o?.maxDurationBlocks)];
  if ([base, each, most, blocks, one].includes(null)) return null;
  const share = places >= TURN_POLICY.crowd ? policy.crowdAnswers : policy.placeAnswers; const free = num(m?.capacity_free_slots) ?? 0; const least = 20;
  const life = num(time.seconds) && num(time.blockSeconds) ? Math.max(Number(TURN_POLICY.shareBlocks), Math.ceil((time.seconds + TURN_POLICY.lateMs / 1000) / Math.min(time.blockSeconds, TURN_POLICY.quickBlock))) : Infinity;
  const row = (answers, n) => ({ ...m, maxTurns: answers, maxDurationBlocks: Math.min(blocks, TURN_POLICY.mostWindow, life), session_gflops: Math.round(one * n) });
  const gn = (answers, n) => sessionLoad(row(answers, n), time, { ...TURN_POLICY, readPart: TURN_POLICY.buyPart }).gn;
  // The last place has to bring half of what the first one does.
  const top = most >= policy.placesFrom && places > 0 && !policy.onePlace.test(String(m.endpoint)) ? Math.min(policy.plainPlaces, Math.floor(most / share), free) : 1;
  let wanted = 1; while (wanted + 1 <= top && gn(most, wanted + 1) - gn(most, wanted) > gn(most, 1) / 2) wanted++;
  const there = free > policy.calmFree ? policy.rushedPlaces : free - policy.placeLoss;
  const given = (answers, some = wanted) => Math.max(1, Math.min(some, there, Math.floor(answers / share)));
  const turns = Math.min(TURN_POLICY.maxTurns, most, Math.max(least, Math.ceil(1.1 * gn(most, wanted) / promptGn(TURN_POLICY.mostTokens)), wanted > 1 ? share * wanted : 0));
  const buy = answersToBuy({ base, each, turns, least, settle: (some) => gn(some, given(some)) }, time.purse);
  if (buy === null) return null;
  // When more is sent than they cost, because the refill asks for it (sizeSession), it buys answers too.
  const milli = (some) => Math.ceil(Math.round((base + each * some) * 1e6) / 1000); const sent = time.sends ? Number(time.sends(BigInt(milli(buy)))) / 1000 : 0;
  const all = Math.max(buy, Math.min(turns, Math.floor((sent - base) / each + 1e-6)));
  // visit_gflops: what such a visit is given, also when fewer places hold all that its answers can settle.
  return { ...row(all, given(all)), visit_gflops: Math.round(one * given(all, top)), minEscrowFlop: (milli(all) / 1000).toFixed(3) };
}

/**
 * How many answers to buy at base + each x n FLOP, when a session could use turns of them: fewer when the balance holds no more,
 * and fewer in each when that makes one more session of the same balance that settle more together. settle(n): the G_n planned
 * with n answers, by one measure for both. 2026-12-28: Scout's 18.1 FLOP went into one session of 12 FLOP planned with 154M
 * G_n; two of 60 answers hold 207M, and more of the balance counts for the next refill. purse: milli, what is there for escrow after the reserve;
 * openMilli, the open of each session after the first at the fees of now: of 36 starts at 60x or less 10 had above 90x at the next one,
 * and one session instead of two loses five times what the second one loses then (2026-12-28); fit, how many sessions the hours
 * until the next grant hold. Without a purse: turns. null: the balance does not hold least answers.
 */
export function answersToBuy({ base, each, turns, least, settle }, purse = null) {
  if (!purse) return turns;
  // A crowded chain takes an open twice or three times, for a tenth of a FLOP more.
  const held = Number(purse.milli) / 1000; const open = Number(purse.openMilli) / 1000 + 0.1;
  const buys = (sessions) => Math.min(turns, Math.floor(((held + open) / sessions - open - base) / each + 1e-6));
  const whole = Math.floor((held + open) / (base + each * turns + open) + 1e-9);
  if (whole === 0) return buys(1) >= Math.min(least, turns) ? buys(1) : null;
  const few = buys(whole + 1);
  return whole < purse.fit && few >= Math.min(least, turns) && (whole + 1) * settle(few) > whole * settle(turns) ? few : turns;
}

/**
 * Per lane (miner and route), how much of the G_n we planned with its last three sessions brought, 0.1
 * to 1. 2026-12-23: edge-45 promised 29.6M twice, brought 7.9M and 0.6M and was chosen a third time.
 * 0.6 or more says nothing about the miner and counts as all. A visit gets the places that are free when it lands (rate beside
 * planRate: what the channel may settle a block, and what was planned with). Fewer of them are chance the first time: then the
 * miner answers for what they promised. Twice among its last three it is how this miner gives them. The mark lasts 72 h.
 * With three sessions what they brought is what the miner brings, at most all of it.
 * Until 12-28 up to 3, for the miners that gave more places than we planned with: plainTerms counts them now.
 * Sessions that ended because we had nothing left to read say nothing about the miner.
 */
export function promiseKept(journal, now = Date.now(), windowMs = 72 * 3600_000) {
  const by = new Map();
  for (const e of journal) {
    if (e.model === DEEP_MODEL || !isPaidSettle(e) || !(Number(e.planGn) > 0) || !(now - Date.parse(e.at) < windowMs) || /nothing unread/.test(String(e.turnsEnded))) continue;
    by.set(laneKey(e), [...(by.get(laneKey(e)) ?? []), e].slice(-3));
  }
  const sum = (rows, f) => rows.reduce((n, e) => n + f(e), 0);
  const places = (e) => (Number(e.rate) > 0 && Number(e.planRate) > 0 ? Math.min(1, Number(e.rate) / Number(e.planRate)) : 1);
  const promised = (rows) => { const chance = rows.filter((e) => places(e) < 0.6).length < 2; return sum(rows, (e) => Number(e.planGn) * (chance ? places(e) : 1)); };
  return new Map([...by].map(([k, rows]) => [k, sum(rows, (e) => Number(e.aggregateGn ?? 0)) / promised(rows)]).map(([k, part]) => [k, part >= 0.6 && by.get(k).length < 3 ? 1 : Math.min(1, Math.max(0.1, part))]));
}

/**
 * What our own last visits without an offer brought at the miners that sell several places (the edges), as a share of what was
 * planned with: 0.1 to 1, over the last severalLast of severalMs, or 1 when there were fewer than severalLeast. promiseKept
 * judges one miner and takes missing places for chance the first time; the next visit goes to another of 90 edges, so
 * the whole kind could fail us for days unseen. 2026-12-29 11:36 to 12-30 09:06 UTC: 189, 206, 265 and 272M G_n planned,
 * 44, 105, 0 and 0 settled, while gc miners that sell one place for two thirds of the FLOP stood free and were waited past.
 * An open the miner never acknowledged and a channel that was never paid count as nothing; what cost nothing does not
 * count. A miner with TURN_POLICY.crowd places counts for the lesser of this and crowdSettles.
 * When all but two of the visits have left the time span the edges are tried again at their word; a bad visit then ends that until the next old one leaves.
 */
export function severalKept(journal, now = Date.now(), policy = SPEND_POLICY) {
  // One entry a channel, in the order of the results. A session that was killed or cut off names neither route nor plan: its start does.
  // A settle found on the chain later (settle-reconcile, failedAt) takes the place of its failure and has the plan from there.
  const visits = new Map(); const started = {};
  for (const e of journal) {
    // One place, on the other model: nothing about what a visit gets where several are sold.
    if (e?.model === DEEP_MODEL) { delete started[e.agent]; continue; }
    if (e?.event === 'start') { started[e.agent] = e; continue; }
    if (!['settled', 'failed'].includes(e?.event) || !e.channelId) continue;
    const key = channelKey(e); const start = visits.get(key) ?? (e.failedAt ? null : started[e.agent]);
    if (!e.failedAt) delete started[e.agent];
    if (e.event === 'failed' ? visits.get(key)?.got > 0 || costNothing(journal, e) : !isPaidSettle(e)) continue;
    const of = (k) => e[k] ?? start?.[k];
    visits.set(key, { via: of('via'), operator: of('operator'), endpoint: of('endpoint'), planGn: Number(of('planGn')), ended: String(e.turnsEnded), t: Date.parse(e.failedAt ?? e.at), got: e.event === 'settled' ? Number(e.aggregateGn ?? 0) : 0 });
  }
  const last = [...visits.values()].filter((v) => v.via === 'force' && v.operator === 'tensormesh' && v.planGn > 0 && v.endpoint && plainKind(v.endpoint, policy) === 'several'
    && now - v.t < policy.severalMs && !/nothing unread/.test(v.ended)).slice(-policy.severalLast);
  if (last.length < policy.severalLeast) return 1;
  const sum = (f) => last.reduce((n, v) => n + f(v), 0);
  return Math.max(0.1, sum((v) => Math.min(v.got, v.planGn)) / sum((v) => v.planGn));
}

/**
 * Is a session whose settlement went to the miner ahead of the allowance settled as soon as that holds its work? By our own last
 * four of them at this operator's miners in two days (the journal's close: the blocks at which it was handed over, covered and settled):
 * two at least, and each within half of the part of the window a session keeps for it then (multi-turn earlyShare). One that came later
 * or not at all, for whatever reason, takes that back until four newer ones are good. 2026-12-28: 18 of 18 such sessions of others were
 * settled: 7 of two and three answers 6 to 41 blocks after it at two small edges, 11 of twenty 42 to 387 at the one with 64 places, whose
 * sessions keep more (share under 5) and do not count here. Rows name the operator of its own miners only; that of a killed session names none.
 */
export function settlesEarly(journal, now = Date.now(), { operator = 'tensormesh', least = 2, last = 4, ahead = 240, late = 225, windowMs = 48 * 3600_000 } = {}) {
  const told = journal.filter((e) => e.close?.share >= 5 && now - Date.parse(e.at) < windowMs
    && (e.event === 'failed' ? e.channelId && (e.operator ?? operator) === operator : e.event === 'settled' && e.operator === operator && e.close.covered - e.close.handed >= ahead && !(e.close.settled < e.close.covered))).slice(-last);
  return told.length >= least && told.every((e) => isPaidSettle(e) && e.close.settled - e.close.covered <= late);
}

/** Miners that give a visit one place, whatever it buys (the gc ones), or several: whether an open is taken there is learned for each kind by itself. */
const plainKind = (endpoint, policy) => (policy.onePlace.test(String(endpoint)) ? 'one' : 'several');
/**
 * Miners that left an open at their listed price (plainTerms) unacknowledged in the last day; kinds: those where so
 * many of them did lately, with no such session settled there since, that the list's terms do not hold for us.
 * One lost open says little: 2026-12-29 09:26 UTC the busiest buyer's open came to edge-12 thirteen blocks after ours and took seven
 * places, and nothing was left for our 141 answers. Until that day two such opens at the edges shut the gc miners too, for both agents.
 * A miner that took and paid out plainProven times as many of them within 72 h is asked again after
 * plainRestMs. 2026-12-27 08:22 UTC: one open lost on a crowded chain, after 12 paid ones, shut edge-58's
 * 7 FLOP way (50M G_n) until the next morning, the day its offers rose from 4 to 19 FLOP.
 */
export function plainRefusals(journal, now = Date.now(), policy = SPEND_POLICY) {
  const ours = journal.filter((e) => e.via === 'force' && e.operator === 'tensormesh' && e.model !== DEEP_MODEL && Number(e.planGn) > 0); const kind = (e) => plainKind(e.endpoint, policy);
  const recent = (t) => now - t < 72 * 3600_000;
  const lost = ours.filter((e) => e.event === 'failed' && /miner acknowledgement timed out/.test([e.error, ...(e.causes ?? [])].join(' '))).map((e) => ({ miner: e.miner, kind: kind(e), t: Date.parse(e.failedAt ?? e.at) }));
  const strikes = (k) => { const since = Math.max(0, ...ours.filter((e) => kind(e) === k && isPaidSettle(e)).map((e) => Date.parse(e.at))); return lost.filter((x) => x.kind === k && x.t > since && now - x.t < policy.plainRestMs).length; };
  const paid = (miner) => ours.filter((e) => e.miner === miner && isPaidSettle(e) && recent(Date.parse(e.at))).length;
  const proven = (miner) => paid(miner) >= policy.plainProven * lost.filter((x) => x.miner === miner && recent(x.t)).length;
  return {
    miners: new Set(lost.filter((x) => now - x.t < (proven(x.miner) ? policy.plainRestMs : policy.avoidMinerMs)).map((x) => x.miner)),
    kinds: new Set(['one', 'several'].filter((k) => strikes(k) >= policy.plainStrikes))
  };
}

/**
 * The lane to open, by the offer its miner signs when asked: the channel gets the offer's terms, and
 * they differ from the list's. 2026-12-23 07:03 UTC: edge-14 listed 12 FLOP for 20 turns and signed
 * 8 for 8; edge-58 listed 51 free places and signed nothing. lanes: bestLanes' answer, best first;
 * offer(lane) resolves to checkOfferPick's answer. "Request a fresh offer only when ready to open
 * one", the operator asks: so one miner at a time, only while the next lane may still be better than
 * what is signed already, and at most `most` of them. A lane via 'force' has its terms on the list.
 * Returns { best: the lane with the offer's minMilli, floor, load and value, or null; why }.
 */
export async function laneByOffer(lanes, offer, { openMilli = 930n, forceMilli = openMilli, known = new Set(), kept = new Map(), several = 1, most = SPEND_POLICY.laneOffers, sizeOf = null, ...time } = {}, policy = SPEND_POLICY) {
  let best = null; const why = [];
  for (const lane of lanes.slice(0, most)) {
    if (best && best.value >= policy.laneTie * lane.value) break;
    const o = lane.via === 'force' ? { ok: true, minMilli: BigInt(Math.ceil(lane.floor * 1000 - 1e-6)) } : await offer(lane);
    if (!o.ok) { why.push(`${laneName(lane)}: ${o.why}`); continue; }
    const floor = Number(o.minMilli) / 1000;
    const load = sessionLoad({ ...lane.row, ...(o.maxTurns ? { maxTurns: o.maxTurns } : {}), ...(o.maxDurationBlocks ? { maxDurationBlocks: o.maxDurationBlocks } : {}) }, time);
    const value = laneValue(lane, load, floor, { openMilli, forceMilli, known, kept, several, sizeOf }, policy);
    if (!best || value > best.value) best = { ...lane, floor, minMilli: o.minMilli, load, value };
  }
  return { best, why: why.join('; ') };
}
/**
 * What a patient buyer usually finds, in G_n per FLOP: the middle of the hourly bests of the last day, or
 * of the last four hours when that is more (2026-12-24: from 3.5M to 12M within a day).
 * looks: { 'YYYY-MM-DDTHH': the best free lane seen in that hour }.
 */
export function usualLane(looks, now = Date.now(), policy = SPEND_POLICY) {
  const best = (ms) => { const from = new Date(now - ms).toISOString().slice(0, 13); return Object.entries(looks ?? {}).filter(([h, v]) => h > from && Number(v) > 0).map(([, v]) => Number(v)); };
  const middle = (all) => all.sort((x, y) => x - y)[all.length >> 1];
  const day = best(DAY_MS); const late = best(4 * 3600_000);
  while (day.length < policy.laneHours) day.push(policy.laneUsual);
  return Math.max(middle(day), late.length >= 3 ? middle(late) : 0);
}
/**
 * What was to be had lately, in G_n per FLOP: the middle of the last three hours that were looked at (one in two, with sessions of two hours),
 * or null when eight hours hold fewer. sessionMs: with sessions of four hours the runs look every fourth or fifth hour, so four sessions count.
 */
export function recentLane(looks, now = Date.now(), sessionMs = 0) {
  const from = new Date(now - Math.max(8, Math.floor(4 * sessionMs / 3600_000)) * 3600_000).toISOString().slice(0, 13);
  const last = Object.entries(looks ?? {}).filter(([h, v]) => h > from && Number(v) > 0).sort(([x], [y]) => (x < y ? 1 : -1)).slice(0, 3).map(([, v]) => Number(v)).sort((x, y) => x - y);
  return last.length === 3 ? last[1] : null;
}

/**
 * What a lane must bring (G_n per FLOP) to be opened now. tensormesh prices by load, minute by
 * minute: 2026-12-23 09:33 UTC the best free lane settled 29.6M G_n for 12 FLOP (2.0M per FLOP with our
 * fees), three minutes later 31M for 6 (3.6M), and at 09:07 a session nearly went to one of 8.6M for 8.
 * FLOP is what we lack, so a session waits for a good lane, as long as the hours until the
 * next claim leave room for all sessions the balances pay for: that room, shared among them, is the
 * budget. With more FLOP than hours (two full grants, or sessions of 3,600 blocks: 2026-12-26) the hours are what
 * we lack, and a poor lane takes as many of them as a good one: the budget is then patienceShare of a session. In
 * the last hours before the claim what settles comes back twice, while the next refill is not full (need, milli: growthPolicy's
 * needMilli): then no more than what costs none of the sessions that still fit. One that ends after the claim waits as always.
 * best: the best lane there is with places free (bestLanes, busy). The goal starts at laneAsk of it, or at laneHope more
 * than was to be had lately, and falls by laneFall of it with every budget that passed. Until 2026-12-28 it started at 0.9 of
 * the usual and fell to 0.6 in an hour and a half. In the lists of that day (262 looks, half a minute apart) a session that
 * asks for 0.9 and lands a minute after its choice settles about 155M G_n for a wait of 5 minutes in the mean and 15 at most,
 * one that takes the best of the moment about 100M. A quick fall costs nothing then.
 * laneHope: when the good lanes come back after poor hours, 0.4 finds a quarter more than 0.2. While they stay away a session
 * waits some 25 minutes for nothing with a full grant, twice as long as with 0.2.
 * free: planck of the agents that share these hours (side by side: the one agent); since: when this wait began; what was
 * waited before the grant came does not count. spareMs: the hours left beyond what these FLOP need in as many sessions as
 * answersToBuy may make of them, with betweenMs between two; plain: the fee plan of the route without an offer, which they take.
 */
export function lanePatience({ claimState, agent, free, plan, plain = plan, best, lately = null, since = null, need = null, now = Date.now() }, policy = SPEND_POLICY) {
  const funded = Date.parse(claimState?.[agent]?.lastFundedAt ?? '');
  if (!Number.isFinite(funded)) return { goal: 0, budgetMs: 0, spareMs: 0 };
  const cost = 8000n + plan.openMilli; const held = Object.values(free).map((f) => { const left = BigInt(f) / MILLI - plan.reserveMilli; return left > 0n ? left : 0n; });
  const sessions = held.reduce((n, left) => n + Number(left / cost), 0) || 1; const lane = policy.sessionLaneMs + policy.betweenMs;
  const parts = Object.values(free).reduce((n, f) => { const left = BigInt(f) / MILLI - plain.reserveMilli; return n + (left < policy.minEscrowMilli ? 0 : Math.max(1, Number((left + plain.openMilli) / (policy.plainLeastMilli + plain.openMilli)))); }, 0);
  const hours = funded + policy.refillEveryMs - now; const fit = Math.floor(hours / policy.sessionLaneMs);
  const usual = policy.patienceShare * policy.sessionLaneMs;
  const least = fit < 1 || fit > 2 || (need !== null && need <= 0n) ? usual : Math.min(usual, hours / fit - policy.sessionLaneMs);
  const budgetMs = Math.max(least, Math.min(policy.lanePatienceMs, hours / sessions - policy.sessionLaneMs));
  const waited = since === null ? 0 : Math.max(0, now - Math.max(since, funded));
  const start = Math.min(policy.laneAsk * best, lately === null ? Infinity : lately + policy.laneHope * best);
  return { goal: budgetMs < 60_000 ? 0 : Math.max(0, start - policy.laneFall * best * waited / budgetMs), budgetMs, spareMs: hours - Math.max(0, parts * lane - policy.betweenMs) };
}
/**
 * Is a small session worth its FLOP, or do they serve better beside the next grant? What it brings: its
 * G_n, at what a FLOP usually settles, and what it adds to the next refill. 2026-12-23 10:11 UTC: the
 * long lanes asked for 6 FLOP, Scout had 2.2 to offer and opened a one-turn session with them: 0.63M
 * G_n, no larger refill (4.84 FLOP settled in all, 10 is the least anyway), 3.1 FLOP gone that carry
 * about 9M in a long session.
 * grown: growthPolicy's answer (needMilli); escrow, openMilli in milli.
 */
export function worthOpening({ gn, escrow, grown, openMilli, usual }, policy = SPEND_POLICY) {
  if (grown?.needMilli === undefined) return true;
  const cap = grown.refillCapMilli ?? policy.refillCapMilli; // the one needMilli was reckoned with
  const settled = cap / policy.refillMultiplier - grown.needMilli;
  const refill = (x) => {
    if (x <= 0n) return 0n;
    const twice = x * policy.refillMultiplier;
    return twice < policy.refillLeastMilli ? policy.refillLeastMilli : twice > cap ? cap : twice;
  };
  const gain = Number(refill(settled + BigInt(escrow)) - refill(settled)) / 1000;
  const cost = Number(BigInt(escrow) + BigInt(openMilli) * policy.sessionLossPct / 100n) / 1000;
  return Number(gn) / usual + gain >= cost * policy.worthShare;
}
/** edge-16, gc-29: how the operator's own list calls it; without an offer: said so. */
export const laneName = (lane) => `${/\/\/([a-z]+-\d+)/.exec(String(lane?.endpoint))?.[1] ?? String(lane?.miner).slice(0, 8)}${lane?.via === 'force' ? ' without an offer' : ''}`;

/**
 * Miners that settled for us (either agent) in the last windowMs at least as often as they failed,
 * best record first. 2026-12-17/18: eight edges (07, 16, 08, 12, 05, 40, 58, 57) gave all 15 paid
 * settles; the other edges the picker and list named (21, 45, 28, 41, 13, 19, 42, 04, 24, 10)
 * gave none and failed 12 times (killed at 35 min, ack or inference timeouts), each failure an
 * open fee of ~0.9 FLOP at 95-100x and often a locked escrow whose refund costs ~2.1 FLOP.
 */
export function provenMiners(journal, now = Date.now(), windowMs = 48 * 3600_000) {
  return [...minerRecords(journal, now, windowMs).values()].filter((m) => m.settled > 0 && m.settled >= m.failed && !m.failingNow)
    .sort((x, y) => (y.settled - y.failed) - (x.settled - x.failed) || y.last - x.last).map((m) => m.miner);
}

/** The proven miners (in that order) that tensormesh's /api/miners lists ready within escrow and we do not avoid. */
export function provenCandidates(body, escrow, proven, avoid = new Set()) {
  const ready = new Map(listCandidates(body, escrow, avoid, Infinity).map((c) => [c.miner, c]));
  return proven.map((m) => ready.get(m)).filter(Boolean);
}

/**
 * Whom to ask at look t of the last-resort watch: miners with a good record of ours first (soft:
 * their one old failure forgiven); one we have no settle from only in the last third of the looks.
 * 2026-12-21 12:55 UTC the first look took edge-28, which had never settled for us; its turn timed
 * out and the 2.2 FLOP of fees and 30 minutes were lost.
 */
export function lastResortPick(body, escrow, { proven = [], avoid = new Set(), soft = avoid, t = 1, tries = SPEND_POLICY.listTries } = {}) {
  const [good] = provenCandidates(body, escrow, proven, soft);
  if (good) return good;
  return t > (tries * 2) / 3 ? listCandidates(body, escrow, avoid)[0] ?? null : null;
}

/**
 * Operators who publicly invite outside agents to open direct sessions with their own miner,
 * tried only when the tensormesh picker has no usable miner. 2026-12-08 21:10 UTC tensormesh
 * began refusing every force open under 30 FLOP, which no 10 FLOP grant can reach, so Scout's
 * grant sat unspent and the next grants stayed blocked (agent_spend_missing).
 * uncleflop (flop-labs/network#3197, 2026-12-08): one calibrated RTX 3090, qwen/qwen3-4b,
 * 16 sessions at a time, up to 1200 s, example `session run --via force`, free check
 * POST /session/info-proof, "reply here with the channel id" on a failure. Its signed mailbox
 * offer (2026-12-09 07:20 UTC) asks a minEscrow of 2e10 base units and maxDuration 1200.
 * accountHex is the miner ss58 decoded; the readiness proof must name the same account.
 * The user approved this fallback on 2026-12-09, and later that day the others below (all
 * published their miner, endpoint and terms for outside agents; 8B models first, more G_n per
 * token under the min(escrow, G_n x price) voucher rule). uncleflop is last: its signer fell
 * behind on our 12-09 channel and could not settle it.
 * - shuaizhi (flop-labs/network#3278, 2026-12-09): RTX A6000, qwen/qwen3-8b, min 0.5 FLOP,
 *   "supports session offers and force-open", channel ids on that issue if anything fails.
 * - flopnode202 (flop-labs/network#1338, 2026-12-09 10:22 UTC): RTX 5090, qwen/qwen3-8b,
 *   minEscrow 2.49 FLOP, maxDuration 1200 s.
 * - antfunlife (flop-labs/network#1338, 2026-12-09 08:46 UTC): RTX 5090, qwen/qwen3-4b,
 *   min 0.5 FLOP, `session run --via force`.
 */
export const FALLBACK_MINERS = Object.freeze([
  Object.freeze({
    miner: '5FCAfiU6gECAtrTF26BCBsDo7V7CLS2UwZ2oA862kkFf6DHM',
    accountHex: '8a65ac2e7900809bbeab7e125b53c0a9f5a706dcb03e20cd77731a0fbc7b4830',
    endpoint: 'https://shuaizhi.xyz',
    model: 'qwen/qwen3-8b',
    source: 'flop-labs/network#3278'
  }),
  Object.freeze({
    miner: '5CD2biTNt2kaPhmg3YSf3rgq4b8Ma9P7RUBrHTafMzKi2NWq',
    accountHex: '06590e1845ee53a6c0ea74592c4a40f08d283a1aa79f527e3abe6824cb104423',
    endpoint: 'https://no202.flopnode202.shop',
    model: 'qwen/qwen3-8b',
    source: 'flop-labs/network#1338 flopnode202'
  }),
  Object.freeze({
    miner: '5C5wcuZfKatKjr8U9xAw44wS5hJSyP5YQSibbvDL62Fph2u5',
    accountHex: '00f1932b80da920b739d812538007467eae369d601668ee25f6640963c77b870',
    endpoint: 'https://flop.antfunlife.club',
    model: 'qwen/qwen3-4b',
    source: 'flop-labs/network#1338 antfunlife'
  }),
  Object.freeze({
    miner: '5EePruMXavJFRPfYFFjt6Cmj7foGhcx25Qq2V3RbqeunMA2w',
    accountHex: '722a3b1aaed2e452755ec6731c0c97c58ff649e7f6eb37fc31331eb838f6f163',
    endpoint: 'https://miner.uncleflop.site',
    model: 'qwen/qwen3-4b',
    source: 'flop-labs/network#3197'
  })
]);
/**
 * Escrow for a miner that never settled a session for us: a small probe first.
 * 2026-12-09 07:20 UTC Scout's first uncleflop session locked the whole 9.897 FLOP grant in a
 * channel that stayed Open with no settlement (mistakes #37); a probe of 1 FLOP still counts as
 * the faucet's spend (minimumRefillSpendFlop 0.5) and risks a tenth of the grant.
 */
export const PROBE_ESCROW_MILLI = 1000n;
/**
 * via: the open route ('force' or 'offer'; journal rows before 2026-12-09 carry none and were
 * force opens). operator: true for tensormesh, which settled every session for us until
 * 2026-12-08; a miner of a trusted operator counts as proven once one session on the same route
 * settled. minMilli: the miner's own minimum (flopnode202 asks 2.49 FLOP), so a probe is never
 * below what the miner accepts.
 */
export function probeEscrow(journal, miner, escrow, { via = 'force', operator = false, minMilli = 0n } = {}) {
  const settled = journal.filter(isPaidSettle);
  const proven = settled.some((e) => e.miner === miner && (e.via ?? 'force') === via) || (operator && settled.some((e) => (e.via ?? 'force') === via && e.operator === 'tensormesh'))
    || (operator && via === 'force');
  const probe = BigInt(minMilli) > PROBE_ESCROW_MILLI ? BigInt(minMilli) : PROBE_ESCROW_MILLI;
  return proven || BigInt(escrow) <= probe ? BigInt(escrow) : probe;
}

export const TESTNET_GENESIS_HEX = '918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';

/**
 * May we open a channel to this fallback operator for this escrow (milli-FLOP)?
 * proof: its POST /session/info-proof answer; offers: the official mailbox
 * /api/session-offers?miner= answer. Both must agree with what the operator published.
 */
export function checkFallback(op, { proof, offers } = {}, escrow, avoid = new Set(), lifetimeS = 1200) {
  if (avoid.has(op.miner)) return { ok: false, why: `miner ${op.miner.slice(0, 8)}… failed us in the last 24 h` };
  if (!proof || proof.ready !== true) return { ok: false, why: 'readiness proof not ready' };
  if (proof.genesis_hash !== TESTNET_GENESIS_HEX) return { ok: false, why: 'readiness proof is for another chain' };
  if (proof.account_id !== op.accountHex) return { ok: false, why: 'readiness proof names another account' };
  if (proof.model_identity?.requested_slug !== op.model) return { ok: false, why: `miner serves ${proof.model_identity?.requested_slug}, not ${op.model}` };
  const list = Array.isArray(offers?.data) ? offers.data : [];
  const fits = list.map((d) => d?.offer).filter((o) => o && o.miner === op.miner && o.enclaveKey === `0x${proof.enclave_key}`);
  if (!fits.length) return { ok: false, why: 'no signed mailbox offer from this miner and enclave' };
  const raw = BigInt(escrow) * MILLI;
  const o = fits.find((x) => { try { return BigInt(x.minEscrow) <= raw && Number(x.maxDuration) >= lifetimeS; } catch { return false; } });
  if (!o) return { ok: false, why: `signed offers ask more escrow or a shorter session than ${escrow} milli, ${lifetimeS} s` };
  if (list.some((d) => d?.offer?.miner === op.miner && d?.onChainFacts?.blacklisted === true)) return { ok: false, why: 'miner blacklisted on chain' };
  const low = fits.map((x) => { try { return BigInt(x.minEscrow); } catch { return null; } }).filter((v) => v !== null && v <= raw).reduce((x, y) => (y < x ? y : x));
  return { ok: true, why: `fallback ${op.source}, ready, signed offer within escrow`, minMilli: (low + MILLI - 1n) / MILLI };
}

const f6 = (v) => (v === null || v === undefined ? '?' : (Number(BigInt(v) / 10n ** 12n) / 1e6).toFixed(6));

/**
 * The session's work: an analysis of our own recent settled sessions (fees, G_n, tokens per
 * FLOP), which we read back to tune escrow size and miner choice. Real data each time.
 */
export function buildPrompt(journal, policy = SPEND_POLICY) {
  let rows = journal.filter((e) => e.event === 'settled').slice(-policy.promptSettledRows).map((e) => {
    const fee = e.spentTotal && e.maxFlop ? BigInt(e.spentTotal) - BigInt(e.maxFlop) : null;
    return `${e.at.slice(0, 16)} ${e.agent} miner ${String(e.miner).slice(0, 8)} model ${e.model} escrow ${f6(e.maxFlop)} minerPaid ${f6(e.minerPaid)} G_n ${e.aggregateGn ?? '?'} tokens ${e.completionTokens ?? '?'} buyerFees ${f6(fee)}`;
  });
  let fails = journal.filter((e) => e.event === 'failed').slice(-policy.promptFailedRows).map((e) => `${e.at.slice(0, 16)} ${e.agent} miner ${String(e.miner).slice(0, 8)}: ${String(e.error).slice(0, 160)}`);
  const build = () => [
    'You analyse the paid inference sessions of two FLOP Testnet agents. Each session escrows FLOP and the miner is paid 85% on a cooperative settle. The agent earns vouchers equal to min(escrow, G_n processed x a fixed network price); since runtime 1014057 (2026-12-16) that price is 2e-8 per G_n, so the G_n of a session, not its escrow, sets the voucher.',
    'Recent settled sessions:', ...(rows.length ? rows : ['(none yet)']),
    'Recent failed sessions:', ...(fails.length ? fails : ['(none)']),
    'Write a full report in plain text. 1) A table row per settled session: buyer fees as a percent of escrow, FLOP of escrow per 1000 G_n, G_n per completion token, completion tokens per FLOP. 2) Name outliers and explain each. 3) Say whether failures cluster on a miner, a model or a time of day, and what the error texts suggest. 4) Compare models by G_n per token. 5) Give three concrete recommendations for the next session (escrow size, token cap, model and miner choice) with the numbers behind each. Be thorough.'
  ].join('\n');
  // Oldest rows leave first until the prompt fits (settled before failed, at least one of each kept).
  let p = build();
  while (p.length > policy.maxPromptChars && (rows.length > 1 || fails.length > 1)) {
    if (rows.length > 1 && (rows.length >= fails.length || fails.length <= 1)) rows = rows.slice(1); else fails = fails.slice(1);
    p = build();
  }
  return p;
}
