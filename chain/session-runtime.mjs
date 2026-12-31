/**
 * What our paid sessions need on top of the SDK's own runtime (runDirectSession's second argument):
 * more than one turn per channel, and a session that outlives a passing fault.
 *
 * What each part answers, from the journal of 2026-12-19..22 (88 settled, 47 failed):
 * - forceOpen: the SDK opens for one turn; the channel gets maxTurns (multi-turn.mjs uses them).
 * - a call of ours that no block took in its short life (quickSigner) is signed again. 2026-12-26 21:06
 *   and 21:13 UTC two opens at edge-58 ended that way, and each time the search for a miner began anew.
 * - forceSettle: never sent. tensormesh channels need TOPLOC evidence, so it failed five times and
 *   burned ~1.3 FLOP more than waiting for the refund; elsewhere it locks the escrow for 12 days
 *   without a voucher (2026-12-14, 28.4 FLOP).
 * - info, open, ack, checkpoint: a 401 (the miner's challenge changed), a 5xx or a timeout ended the
 *   session at once. The same signed facts can be sent again, so they are.
 * - close: the SDK hands the settlement to the miner once and then only watches. Six sessions sat out
 *   their window that way (12.85 and 4.96 FLOP among them). Here it is handed over again. The miner proves
 *   and settles while it works on a hand-over, and a hand-over beside one it still works on costs nothing
 *   (409 "channel close is in progress", 50 times by 2026-12-28, those sessions settled). Until then we waited
 *   three minutes after one that took longer than ours to answer: at edge-58 (0x2883597a) the proofs stood
 *   still from 03:56:37 to the next hand-over at 03:58:25, and the settle came 16 minutes after the last turn. The outcome
 *   is read from the Settled event: the SDK reads the outer utility.forceBatch call and always lost
 *   it ("isSome"), and with it the answer we had paid for.
 * - closeNow: the SDK hands the settlement over only when the allowance holds the work. The miner begins to prove it then, so
 *   the settle came 3 to 35 minutes later. Once the turns are over the SDK is told that it may, and the miner has it at once,
 *   again every minute (earlyMs) and in the block that covers it (multi-turn.mjs aheadBlocks).
 * - snapshot: a miner between two calibrations has no capacity for a moment; the SDK then refunded
 *   verified work. A null capacity is asked again for a while.
 *   A channel that is not there at all is asked again too: the public RPC is several nodes, and one
 *   that lags does not have the block of our open yet. 2026-12-26 18:03 UTC: the SDK gave up a live
 *   6.82 FLOP channel a minute after opening it (0x31c5b141), 2.3 FLOP of fees. A closed channel
 *   stays readable as Closed, so "not there" never means that it ended.
 *   It also says how long the miner's answer to our open took to land (landing, in blocks): its settle
 *   goes the same way. 2026-12-26 20:00 UTC, 0x582ee3f5: 525 blocks for the one, 539 for the other, where
 *   closeBlocks keeps 240 (multi-turn.mjs nextTurn).
 */
import { isRefused } from './steady-rpc.mjs';

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const text = (err) => String(err?.message ?? err);

/** The miner refused before doing anything: the same request may go again. */
export const refusedEarly = (err) => /→ (401|429|503)\b/.test(text(err));
/** Worth sending again when the content is a signed fact the miner may already hold. */
export const worthResending = (err) => !/→ (400|404|409|413|422)\b/.test(text(err));

const hex = (id) => (typeof id === 'string' ? id : `0x${Buffer.from(id).toString('hex')}`);

/**
 * The registry's identity of a model that allows more than one decode policy: there the SDK gives up ("model must resolve to one verified registry
 * identity"). pin: { modelHash, policy } as hex. The registry still has to hold all of it: the entry verified, the policy allowed, one precision
 * with a measured root. sdk: { modelPrecisionCode }.
 */
export async function pinnedIdentity(api, slug, pin, { modelPrecisionCode }) {
  const at = await api.at(await api.rpc.chain.getFinalizedHead()); const registry = at.query.modelRegistry; const raw = (x) => Uint8Array.from(Buffer.from(x.toHex().slice(2), 'hex'));
  const words = (x) => { const s = x.toString(); return s.startsWith('0x') ? Buffer.from(s.slice(2), 'hex').toString('utf8') : s; };
  const [found, policies] = await Promise.all([registry.models(pin.modelHash), registry.allowedDecodePolicies(pin.modelHash)]);
  const entry = found.isSome ? found.unwrap() : null; const policy = policies.isSome ? Array.from(policies.unwrap()).find((p) => p.toHex() === pin.policy) : null;
  if (!entry || entry.status.toString() !== 'Verified' || !policy) throw new Error(`the registry does not hold ${slug} as it is pinned here. No channel was submitted`);
  const precisions = Array.from(entry.supportedPrecisions); const root = precisions.length === 1 ? await registry.measuredRoots(pin.modelHash, precisions[0].toString()) : null;
  if (!root?.isSome) throw new Error(`${slug} has no single measured root in the registry. No channel was submitted`);
  return { requestedSlug: slug, registryModel: words(entry.get?.('modelName') ?? entry.modelName), registryVersion: words(entry.get?.('version') ?? entry.version),
    modelHash: Uint8Array.from(Buffer.from(pin.modelHash.slice(2), 'hex')), measuredRoot: raw(root.unwrap()), decodePolicyHash: raw(policy), precision: modelPrecisionCode(precisions[0].toString()) };
}

/** The words of noRoom (tuneRuntime) in an error the SDK wrapped around them, or null. */
export function noRoomWords(err) {
  for (let e = err, i = 0; e && i < 6; e = e.cause, i++) if (/^the miner has no room on chain\b/.test(text(e))) return text(e);
  return null;
}

export function tuneRuntime(rt, {
  maxTurns = 1, deliverClose, findOutcome, sleep = sleepMs, now = () => Date.now(), log = () => {},
  pauseMs = 2000, resendMs = 6000, resends = 10, capWaitMs = 8 * 60_000, absentMs = 3 * 60_000,
  redeliverMs = 60_000, redeliverSlowMs = 15_000, redeliverErrorMs = 10_000, earlyMs = 60_000, graceBlocks = 40n, chainFaultMs = 10 * 60_000, onClose = () => {},
  notTaken = () => null, noRoom = async () => null, landTries = 6, offerRoom = 24, offerTries = 8, offerMs = 12_000
} = {}) {
  // notTaken: quickSigner's dead, set only when the call was not included and never can be: nothing was
  // paid and there is no second one. until: the last block its content is good for (an offer's expiry);
  // offerRoom: how many blocks after the old life the new one is over.
  // noRoom: why the miner can no longer take an open, or null. The open is signed again for minutes, and meanwhile others
  // take the place. 2026-12-30 gc-18 and gc-113: ours landed 104 and 16 blocks after the last place was gone, was never
  // acknowledged, and cost 1.73 FLOP and half an hour each.
  const landed = async (send, until = null, opens = false) => {
    for (let i = 1; ; i++) {
      try { return await send(); } catch (err) {
        const dead = notTaken();
        if (!dead || i >= landTries || (until !== null && dead.death + offerRoom > Number(until))) throw err;
        // A call that was refused may still have some of its life left: then nothing can be said about the channel yet.
        const full = opens && !dead.refused ? await noRoom().catch(() => null) : null;
        if (full) throw new Error(full);
        log(`no block took our call before ${dead.death}; signed again (${i + 1} of ${landTries})`);
      }
    }
  };
  // The channel is named as soon as it exists: whoever has to end this session knows which one to look
  // after (spend-lib openedId).
  const named = (r) => { if (r?.channelId) log(`channel ${hex(r.channelId)} is on the chain`); return r; };
  const forceOpen = rt.chain.forceOpen.bind(rt.chain); const offerOpen = rt.chain.openChannelWithOffer?.bind(rt.chain);
  rt.chain.forceOpen = async (open) => named(await landed(() => forceOpen({ ...open, maxTurns }), null, true));
  if (offerOpen) rt.chain.openChannelWithOffer = async (open) => named(await landed(() => offerOpen(open), open.offer?.expiry ?? 0, true));
  for (const call of ['timeout', 'expireForceOpen']) { const send = rt.chain[call]?.bind(rt.chain); if (send) rt.chain[call] = (id) => landed(() => send(id)); }
  rt.chain.forceSettle = async () => { throw new Error('force settle is off (it needs evidence only the miner has, or locks the escrow for 12 days); the escrow comes back after the window'); };
  rt.pause = () => sleep(pauseMs);

  rt.refusals = 0; // questions the miner sent back unread, for multi-turn.mjs
  let peer = null; // what info() was called with: the way to a fresh challenge
  const again = async (what, fn, { ok, tries = resends }) => {
    for (let i = 1; ; i++) {
      try { return await fn(); } catch (err) {
        if (i >= tries || !ok(err)) throw err;
        log(`${what}: ${text(err).slice(0, 140)}; try ${i + 1} of ${tries}`); if (what === 'turn') rt.refusals++;
        await sleep(resendMs * Math.min(i, 4));
        if (/→ 401\b/.test(text(err)) && peer) await info(...peer).catch(() => { /* the next try tells */ });
      }
    }
  };
  const info = rt.info.bind(rt);
  rt.info = (...a) => { peer = a; return again('session info', () => info(...a), { ok: worthResending, tries: 5 }); };
  // A miner in demand signs an offer only in the moment a place is free and answers "busy, ask again in 20 s"
  // otherwise. 2026-12-27: a dozen tries of one night ended because the offer auto-spend had seen was gone ten
  // seconds later (or the index said 502), and each time the search began anew. Nothing is signed yet here.
  const offers = rt.offers?.bind(rt);
  if (offers) rt.offers = async (...a) => {
    for (let i = 1; ; i++) {
      let found = []; let fault = null;
      try { found = await offers(...a); } catch (err) { if (!/HTTP 5\d\d|timeout|fetch failed/i.test(text(err))) throw err; fault = err; }
      if (found.length > 0) return found;
      if (i >= offerTries) { if (fault) throw fault; return found; }
      if (i === 1) log(`the miner has no offer at this moment${fault ? ` (${text(fault).slice(0, 100)})` : ''}; asked again for up to ${Math.round((offerTries - 1) * offerMs / 1000)} s`);
      await sleep(offerMs);
    }
  };
  const open = rt.open.bind(rt);
  rt.open = (...a) => again('session open', () => open(...a), { ok: worthResending, tries: 5 });

  const transport = rt.transport.bind(rt);
  rt.transport = (...a) => {
    const t = transport(...a);
    const serveTurn = t.serveTurn.bind(t); const recordAck = t.recordAck?.bind(t); const recordCheckpoint = t.recordCheckpoint?.bind(t);
    t.serveTurn = (input) => again('turn', () => serveTurn(input), { ok: refusedEarly, tries: 4 });
    // An unacknowledged turn that we count and the miner does not makes the whole channel unsettleable.
    if (recordAck) t.recordAck = (ack) => again('ack', () => recordAck(ack), { ok: worthResending });
    if (recordCheckpoint) t.recordCheckpoint = (c) => again('checkpoint', () => recordCheckpoint(c), { ok: worthResending });
    return t;
  };

  const snapshot = rt.snapshot.bind(rt); let asked = null; // the first block that showed our open waiting for the miner
  const look = async (id) => {
    for (const began = now(); ;) {
      const seen = await snapshot(id);
      const c = seen.channel;
      if (c?.state === 'PendingAck') asked ??= seen.block;
      const s = { ...seen, landing: asked !== null && c?.openedAt > asked ? c.openedAt - asked : 0n };
      if (!c) {
        if (now() - began > absentMs) return s;
        log('the node that answered does not have the channel yet; asked again');
        await sleep(6000); continue;
      }
      if (c.state !== 'Open' || (c.snapshotCap !== null && c.currentCap !== null)) return s;
      if (now() - began > capWaitMs || s.block + 60n > c.openedAt + c.maxDuration) return s;
      await sleep(6000);
    }
  };
  // The SDK counts the allowance from authoredOpenedAt: from the first block on it holds all that the whole window may settle.
  // Only until the close has begun: a forced settle after it is still not sent before its time.
  let over = false; rt.closeNow = () => { over = true; };
  // A look that fails then is made again, as while the settlement is awaited: the SDK would go for a forced settle, which is off, and nothing would reach the miner.
  rt.snapshot = async (id) => {
    for (let since = null; ;) {
      try { const s = await look(id); return over && s.channel ? { ...s, channel: { ...s.channel, authoredOpenedAt: 0n } } : s; } catch (err) {
        since ??= now(); if (!over || now() - since > chainFaultMs) throw err;
        await sleep(6000);
      }
    }
  };

  if (deliverClose && findOutcome) {
    rt.close = async (claim, key, fromBlock) => {
      over = false; let from = fromBlock; // the last block that showed the channel open: the event lies behind it
      const faults = []; let busy = false; let due = 0; let deliveries = 0; let blindSince = null; let said = null; let early = false; let handed = null;
      // The same answer again is told only every tenth time.
      const tell = (m) => { const kind = m.replace(/0x[0-9a-f]+/gi, '0x'); if (kind !== said || deliveries % 10 === 0) log(`settlement handed over (${deliveries}): ${m.slice(0, 160)}`); said = kind; };
      const lost = (message, code) => Object.assign(new Error(message, { cause: faults.length ? new Error(faults.slice(-3).join(' | ')) : undefined }), { code });
      for (;;) {
        let seen;
        try { seen = await look(claim.channelId); blindSince = null; } catch (err) {
          // The settle goes on without us: only a chain nobody can read for long ends the watch.
          blindSince ??= now();
          if (now() - blindSince > chainFaultMs) { faults.push(text(err)); throw lost('the chain could not be read while the settlement was awaited', 'RECONCILIATION_UNKNOWN'); }
          await sleep(6000); continue;
        }
        const { block, channel } = seen;
        if (!channel) throw lost('the channel left finalized state', 'RECONCILIATION_UNKNOWN');
        const rate = channel.snapshotCap < channel.currentCap ? channel.snapshotCap : channel.currentCap; const covered = rate > 0n ? channel.authoredOpenedAt + (claim.aggregateGn + rate - 1n) / rate : null;
        if (channel.state !== 'Open') {
          const found = await findOutcome(claim.channelId, from);
          if (!found) throw lost(`the channel is ${channel.state} and its terminal event was not found`, 'RECONCILIATION_UNKNOWN');
          if (found.method !== 'Settled' || !found.cooperative) throw lost(`channel terminal outcome: ${found.method} (transaction ${found.txHash})`, 'TERMINAL_OUTCOME');
          if (found.aggregateGn !== claim.aggregateGn) log(`settled for ${found.aggregateGn} G_n, we had verified ${claim.aggregateGn}`);
          log(`settled at block ${found.block} after ${deliveries} hand-over${deliveries === 1 ? '' : 's'}`); if (handed) onClose({ ...handed, settled: Number(found.block) });
          return { channelId: claim.channelId, minerPaid: found.minerPaid, burned: found.burned, aggregateGn: found.aggregateGn, cooperative: true, txHash: found.txHash };
        }
        from = block; const end = channel.openedAt + channel.maxDuration;
        if (block > end + graceBlocks) throw lost('cooperative settlement was not finalized within the channel lifetime and finality grace', 'RECONCILIATION_UNKNOWN');
        // The block that covers the work: whatever the miner said before, it may settle now.
        const wait = covered !== null && covered > block; if (early && !wait) { due = 0; log(`the allowance holds the work since block ${covered ?? block}`); } early = wait;
        if (handed === null) { handed = { handed: Number(block), covered: Number(covered ?? block) }; onClose(handed); if (wait) log(`the settlement goes to the miner ${covered - block} blocks before the allowance holds the work`); }
        if (!busy && now() >= due && block <= end) {
          busy = true; deliveries++;
          // Not awaited: the miner may answer only after its settle is final, or never.
          deliverClose(claim, key, peer?.[2]).then(
            // Settled by its word: the chain shows it in a moment. null: it has nobody to submit it just now.
            (r) => { due = now() + (early ? earlyMs : r === null ? redeliverSlowMs : redeliverMs); if (r === null) faults.push('miner has no cooperative chain submitter'); },
            (err) => { const m = text(err); faults.push(m); const slow = /accepted retirement|timeout|timed out|aborted|in progress/i.test(m); due = now() + (early ? earlyMs : slow ? redeliverSlowMs : redeliverErrorMs); tell(m); }
          ).finally(() => { busy = false; });
        }
        await (early && covered - block > 10n ? sleep(10_000) : rt.pause());
      }
    };
  }
  return rt;
}

const FLOP = 10n ** 18n;
/**
 * What our calls offer the block author (raw FLOP). The pool ranks by the tip times how many such calls fit
 * into a block, and that number ends at 2^64: a force open is at the top from 0.044 FLOP, an open on an
 * offer from 0.060, a refund from 0.071 (weights of runtime 1014058). Among those at the top the call
 * whose life ends first goes first, whatever it pays. 2026-12-26 21:15 UTC, full blocks, 3,397 calls whose
 * life ended within a minute: 84% got in of those that offered 0.05 to 0.1 FLOP, 83% of those above 0.3, all
 * of them in the last three blocks of their life. Until then we offered up to 0.15 and lived 32 blocks.
 * 2026-12-28 11:20 UTC, blocks fuller still: 48% of the 837 calls that were their account's only one got in, all in
 * the last block of their life, the same share from 0.045 FLOP of tip to 0.4.
 * Since runtime 1014062 (2026-12-31 03:33 UTC, "scaled tip priority") there is no such top: more tip goes in first, and
 * within two to five blocks. 2026-12-31 07:55-08:00 UTC, two counts of the pool, opens by their tip: under 0.07 FLOP
 * none of 40 got in, 0.07 to 0.09 49 of 68, 0.09 to 0.13 86 of 98, 0.13 to 0.2 172 of 174, above that all but 5 of 1,292.
 */
const TOP_TIP = (15n * FLOP) / 100n;

/** The block a call is signed on (its life starts there): the freshest that several looks find, or the one so many blocks before it. */
export async function signingBlock(api, { looks = 3, maxLag = 5, back = 0 } = {}) {
  let best = null;
  // One after another: calls of the same tick share a request and so a node.
  for (let i = 0; i < looks; i++) {
    const h = await api.rpc.chain.getHeader();
    if (!best || h.number.toNumber() > best.number.toNumber()) best = h;
  }
  const top = best.number.toNumber();
  if (back > 0) return { number: top - back, hash: await api.rpc.chain.getBlockHash(top - back) };
  // As @polkadot/api chooses: the finalized block while it is near, else the parent of the best one.
  const hash = await api.rpc.chain.getFinalizedHead();
  const number = (await api.rpc.chain.getHeader(hash)).number.toNumber();
  return top - number <= maxLag ? { number, hash } : { number: top - 1, hash: best.parentHash };
}

/**
 * Signs our chain calls so that each lands soon or never: a tip and a short life. The SDK gives
 * neither. 2026-12-23 08:50 UTC: 1,600 transactions waited, our open without a tip was included 79
 * blocks after it was signed and 34 after the offer in it had expired: 1.17 FLOP of fee for nothing.
 * In those minutes opens with 0.02 FLOP of tip or more were in after 6 blocks (nine of ten within 18),
 * those without after 25 (54). An offer lives 50 blocks, the call 32 or fewer (era), so it cannot outlive
 * the offer, and one that was not included costs nothing. In full blocks a call goes in at the end of its
 * life (TOP_TIP), so a shorter one is in sooner and far from the SDK's own limit of two minutes, after
 * which it gives up a channel that did open (2026-12-26 14:22 UTC, 0x61e83b7c, 2.4 FLOP). Meanwhile others
 * take the places that were free when we chose. 2026-12-28 11:20 UTC: of the calls first seen with 5 to 8 blocks to
 * live 123 of 175 got in, with 3 or 4 of them 24 of 56, with one or two none of 11. 2026-12-30: signing and sending eat
 * three to six blocks, so our calls of 8 blocks had 4 left at the signature; of 110 none got in that had fewer than 4, about
 * one in four of the others, and an open took up to 24 tries. So a session's call has 12 to live (direct-session). life: how many blocks after the best one it is over; it is
 * signed on an older one then, era before its end, which a node up to era - life blocks behind knows too.
 *
 * The result is the SDK submitter's prepareSigned hook; .dead is set when a call was not included in
 * its life: the finalized chain is past it and the account's nonce is unused.
 *
 * The life is counted from the very block the call was signed on. 2026-12-25 16:22 UTC: the public RPC
 * is several nodes, one was a period behind, and the block read from it after signing gave a death 16 s
 * after the signature. The open was called dead, then included 43 blocks later: 6.66 FLOP in a channel
 * nobody knew of (0xbeb5fff4).
 *
 * A call every node refuses because it does not know that block, or still holds the one before it (steady-rpc.mjs
 * isRefused: sent six times by then), lies in no pool: .dead at once, and no reason to offer more.
 */
export function quickSigner(api, signer, { era = 32, life = era, sameTip = 2, everyMs = 3000, sleep = sleepMs, log = () => {} } = {}) {
  let missed = 0;
  /** Of a call that was good until death: null while the finalized chain is not past that, then whether its number was used. */
  const used = async ({ death, nonce }) => {
    const head = await api.rpc.chain.getFinalizedHead(); if ((await api.rpc.chain.getHeader(head)).number.toNumber() < death) return null;
    return (await (await api.at(head)).query.system.account(signer.address)).nonce.toNumber() > nonce;
  };
  const prepare = async (tx) => {
    // What gets in moves with the crowd: after sameTip calls that were not taken the next offers twice as much.
    const last = prepare.dead;
    const tip = TOP_TIP * 2n ** BigInt(Math.min(Math.max(missed - sameTip + 1, 0), 1));
    const born = await signingBlock(api, { back: era - life });
    await tx.signAsync(signer, { era: api.registry.createType('ExtrinsicEra', { current: born.number, period: era }), blockHash: born.hash, tip, ...(last ? { nonce: last.nonce } : {}) });
    // Not earlier: when the node gives no answer above, nothing new was signed and the old call is as dead as before.
    prepare.dead = null;
    // A node some blocks behind gives the new one a shorter life than the last, of the same number: it is over with the longer of the two.
    const nonce = tx.nonce.toNumber(); const death = Math.max(tx.era.asMortalEra.death(born.number), last?.nonce === nonce ? last.death : 0);
    log(`signed with a tip of ${Number(tip / 10n ** 14n) / 10_000} FLOP, good until block ${death}`);
    const send = tx.send.bind(tx);
    tx.send = async (report) => {
      let over = false;
      // @polkadot/api answers a send only with the first status, which over HTTPS is the final one.
      const sent = send((r) => { if (r.status?.isFinalized) { over = true; missed = 0; } report(r); });
      sent.catch((err) => { if (!over && isRefused(err)) prepare.dead = { death, tip, nonce, refused: true }; over = true; });
      (async () => {
        while (!over) {
          await sleep(everyMs);
          try {
            const taken = await used({ death, nonce }); if (!over && taken === null) continue;
            if (over || taken) return; // included: the watch above brings its outcome
            over = true; missed++; prepare.dead = { death, tip, nonce };
            report({ status: { isInvalid: true, type: 'Invalid' }, txHash: tx.hash });
            // Else the provider reads every block for it as long as the session lasts, one search beside the other.
            api._rpcCore?.provider?.forget?.(tx.toHex());
          } catch { /* asked again */ }
        }
      })();
      const stop = await sent;
      return () => { over = true; stop?.(); };
    };
    return tx;
  };
  prepare.dead = null;
  /** Is the last call, which every node refused, in no block either? true once its life is over and its number unused; false when that was used, or the chain did not say so in time. */
  prepare.gone = async (waitMs = 4 * 60_000) => {
    const call = prepare.dead;
    for (let i = 0; i * everyMs < waitMs; i++) { try { const taken = await used(call); if (taken !== null) return !taken; } catch { /* asked again */ } await sleep(everyMs); }
    return false;
  };
  return prepare;
}

/**
 * Hand a cooperative settlement to the miner with a fresh challenge. sdk: { notifyMinerClose,
 * signSessionRequest, u8aToHex }. key is the channel's session key, enclaveKey the miner's.
 */
export function closeDelivery(endpoint, sdk, { fetchImpl = (...a) => globalThis.fetch(...a), timeoutMs = 60_000 } = {}) {
  const base = String(endpoint).replace(/\/$/, '');
  return async (claim, key, enclaveKey) => {
    const headers = { 'x-flop-session-key': sdk.u8aToHex(enclaveKey) };
    const probe = await fetchImpl(`${base}/session/info`, { headers, redirect: 'error', signal: AbortSignal.timeout(10_000) });
    const challenge = probe.headers.get('x-flop-session-challenge');
    await probe.body?.cancel();
    if (!challenge) throw new Error('miner did not advertise a session authentication challenge');
    const signed = (method, path, body) => sdk.signSessionRequest(key, claim.channelId, method, path, body, challenge);
    return sdk.notifyMinerClose(base, claim, headers, AbortSignal.timeout(timeoutMs), signed);
  };
}
