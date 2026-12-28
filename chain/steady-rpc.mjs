/**
 * The chain's public RPC over plain HTTPS instead of one long-lived socket.
 *
 * wss://testnet.flop.network drops its sockets (1006) after half a minute to a few minutes, from
 * every address we have. A dropped socket loses the watch on a submitted transaction for good
 * (@polkadot/api never re-subscribes author_* calls), so an open that was on chain within seconds
 * was reported "outcome unconfirmed (Timeout)". 2026-12-19..22: 10 of our 47 failed sessions carry a
 * lost watch or a dropped socket as their cause, among them 12 FLOP locked on 12-22 20:04 UTC, and a
 * drop while a settlement was awaited sent a force settle that only burned its fee. The same host
 * answers the same JSON-RPC over HTTPS: 68 of 68 polls from both machines while the socket fell.
 *
 * SteadyHttpProvider is a @polkadot/api provider. Reads that got no answer are sent again.
 * A transaction is submitted with author_submitExtrinsic and then looked for in the finalized
 * blocks, so its outcome comes from the chain and no connection has to live that long. The few
 * subscriptions @polkadot/api makes itself (runtime version, storage, heads) are polled.
 */
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** The error @polkadot/rpc-provider throws for a JSON-RPC error object: "code: message: data". rpc marks an answer of the node; every other error means no answer. */
export function rpcError(e) {
  const data = e?.data === undefined || e?.data === null ? '' : `: ${typeof e.data === 'string' ? e.data : JSON.stringify(e.data)}`;
  return Object.assign(new Error(`${e?.code}: ${e?.message}${data}`.slice(0, 400)), { code: e?.code, data: e?.data, rpc: true });
}

/** An answer worth asking again: the node is busy, or it has not seen this block yet. */
export function isPassing(err) {
  const m = String(err?.message ?? err);
  if (/State already discarded/i.test(m)) return true; // several nodes answer; another keeps more history
  return /rate limit|Too many|-32999|UnknownBlock|unknown Block|Header was not found|not found in the database/i.test(m);
}

/**
 * A signed call refused because the node that answered does not know the block it was signed on yet: that block is the
 * one after its own, or later. The same bytes are good in a moment. 2026-12-28 08:03 UTC: such an answer to an open
 * ended the try ("Transaction has an ancient birth block"), and the search for a miner began anew.
 */
export const isBehind = (err) => /^(?:Error: )?1010\b.*(?:ancient birth block|bad signature)/i.test(String(err?.message ?? err));
/**
 * Refused because this node still holds a call of ours with the same nonce that offers as much ("Priority is too low"):
 * the one before, dead on the finalized chain while the node has not seen that block yet. It lets go of it with its next ones.
 */
export const isHeld = (err) => /^(?:Error: )?1014\b/.test(String(err?.message ?? err));
/**
 * Refused because the waiting line of the node that answered is full ("Immediately Dropped ... because of the limit"): it kept nothing of the call.
 * 2026-12-28 16:05 UTC, 8,192 calls waiting: such an answer ended an opening of ours, and the search for a miner began anew. A moment later
 * there is room again, or another node takes the same bytes.
 */
export const isFull = (err) => /^(?:Error: )?1016\b/.test(String(err?.message ?? err));
/** One of the three: nothing of the call is in the network by this answer, and it may be sent again. */
export const isRefused = (err) => isBehind(err) || isHeld(err) || isFull(err);

const BY_HASH = new Set(['chain_getHeader', 'chain_getBlock', 'chain_getBlockHash']);

export class SteadyHttpProvider {
  constructor(url, { fetchImpl = (...a) => globalThis.fetch(...a), sleep = sleepMs, timeoutMs = 20_000, patienceMs = 120_000, passingTries = 8, maxBatch = 24, pollMs = 1500, rebroadcastMs = 25_000, now = () => Date.now() } = {}) {
    this.url = String(url).replace(/^ws(s?):/, 'http$1:');
    this.opts = { fetchImpl, sleep, timeoutMs, patienceMs, passingTries, maxBatch, pollMs, rebroadcastMs, now };
    this.queue = []; this.subs = new Map(); this.ids = 0; this.closed = false; this.flushing = false;
    this.counts = { posts: 0, calls: 0, again: 0 };
  }

  get hasSubscriptions() { return true; }
  get isClonable() { return true; }
  get isConnected() { return !this.closed; }
  clone() { return new SteadyHttpProvider(this.url, this.opts); }
  async connect() { this.closed = false; }
  async disconnect() { this.closed = true; for (const s of this.subs.values()) s.stopped = true; this.subs.clear(); }
  on() { return () => {}; }

  /** One JSON-RPC call. Reads without an answer are sent again; calls of the same tick share a request. */
  send(method, params) {
    if (this.closed) return Promise.reject(new Error('the RPC provider is disconnected'));
    if (/^author_submit/.test(method)) return this.#post([{ method, params }]).then(([r]) => { if (r.error) throw rpcError(r.error); return r.result; });
    return new Promise((resolve, reject) => {
      this.queue.push({ method, params, resolve, reject, since: this.opts.now(), tries: 0 });
      this.#wake();
    });
  }

  #wake() {
    if (this.flushing) return;
    this.flushing = true;
    setImmediate(() => {
      this.flushing = false;
      while (this.queue.length) this.#flush(this.queue.splice(0, this.opts.maxBatch));
    });
  }

  async #post(calls) {
    const body = calls.map((c, i) => ({ jsonrpc: '2.0', id: i + 1, method: c.method, params: c.params ?? [] }));
    this.counts.posts++; this.counts.calls += calls.length;
    const res = await this.opts.fetchImpl(this.url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body.length === 1 ? body[0] : body), signal: AbortSignal.timeout(this.opts.timeoutMs) });
    const text = await res.text();
    if (!res.ok) throw new Error(`RPC HTTP ${res.status} ${text.slice(0, 120)}`);
    let j; try { j = JSON.parse(text); } catch { throw new Error(`RPC answered no JSON (${text.length} characters)`); }
    const list = Array.isArray(j) ? j : [j];
    return calls.map((_c, i) => {
      const r = list.find((x) => x?.id === i + 1);
      if (r) return r;
      if (list.length === 1 && list[0]?.error) return list[0]; // a refusal of the whole request
      throw new Error('RPC answer lacks one of the calls');
    });
  }

  async #flush(calls) {
    let answers = null; let failure = null;
    try { answers = await this.#post(calls); } catch (err) { failure = err; }
    calls.forEach((c, i) => {
      const r = answers?.[i];
      const err = failure ?? (r.error ? rpcError(r.error) : null);
      // A node that lags a block answers null for a block another node just named.
      const unseen = !err && r.result === null && BY_HASH.has(c.method) && (c.params?.length ?? 0) > 0;
      if (!err && !unseen) { c.resolve(r.result); return; }
      c.tries++;
      const again = !this.closed && (failure ? this.opts.now() - c.since < this.opts.patienceMs : (unseen || isPassing(err)) && c.tries < this.opts.passingTries);
      if (!again) { if (unseen) c.resolve(null); else c.reject(err); return; }
      this.counts.again++;
      this.opts.sleep(Math.min(8000, (failure ? 500 : 350) * 2 ** Math.min(c.tries - 1, 5))).then(() => {
        if (this.closed) { c.reject(err ?? new Error('the RPC provider is disconnected')); return; }
        this.queue.push(c); this.#wake();
      });
    });
  }

  async subscribe(_type, method, params, cb) {
    const id = `http-${++this.ids}`;
    const sub = { stopped: false, hex: method === 'author_submitAndWatchExtrinsic' ? String(params[0]).toLowerCase() : null };
    this.subs.set(id, sub);
    try {
      if (method === 'author_submitAndWatchExtrinsic') await this.#submit(params[0], sub, cb);
      else if (method === 'state_subscribeRuntimeVersion') this.#poll(sub, () => this.send('state_getRuntimeVersion', []), 60_000, cb);
      else if (method === 'state_subscribeStorage') this.#poll(sub, async () => (await this.send('state_queryStorageAt', params))?.[0], 6000, cb, (v) => JSON.stringify(v?.changes));
      else if (/^chain_subscribe(NewHeads?|AllHeads)$/.test(method)) this.#poll(sub, () => this.send('chain_getHeader', []), 2000, cb);
      else if (/^chain_subscribeFinalizedHeads?$/.test(method)) this.#poll(sub, async () => this.send('chain_getHeader', [await this.send('chain_getFinalizedHead', [])]), 2000, cb);
      else throw new Error(`${method} is not available over HTTPS`);
    } catch (err) { this.subs.delete(id); sub.stopped = true; throw err; }
    return id;
  }

  /** Nobody waits for this call any more, it is dead (session-runtime quickSigner): its search ends. @polkadot/api can end a watch only after its first status, and over HTTPS that is the last one. */
  forget(hex) { for (const s of this.subs.values()) if (s.hex === String(hex).toLowerCase()) s.stopped = true; }

  async unsubscribe(_type, _method, id) {
    const s = this.subs.get(id);
    if (s) s.stopped = true;
    return this.subs.delete(id);
  }

  async #poll(sub, read, everyMs, cb, key = JSON.stringify) {
    let last;
    while (!sub.stopped && !this.closed) {
      try {
        const v = await read(); const k = key(v);
        if (!sub.stopped && v != null && k !== last) { last = k; cb(null, v); }
      } catch { /* asked again below */ }
      // Not a reason to keep the process alive.
      await new Promise((r) => { setTimeout(r, everyMs).unref?.(); });
    }
  }

  async #height(hash) { return Number((await this.send('chain_getHeader', [hash])).number); }

  /**
   * Hand the signed bytes to the node, then find them in a finalized block. The bytes carry their
   * nonce, so sending them again is the same transaction and can be included only once.
   */
  async #submit(hex, sub, cb) {
    const from = await this.#height(await this.send('chain_getFinalizedHead', []));
    let unsure = false; let refusal = null;
    for (let i = 0; ; i++) {
      if (sub.stopped) return; // forgotten between two sends: the next call has this one's nonce
      try { await this.send('author_submitExtrinsic', [hex]); break; } catch (err) {
        if (isRefused(err)) refusal = err;
        // A node that refused the bytes for being behind bans them for half an hour (1012): it says nothing new, another node may take them.
        if (!err.rpc || isPassing(err) || isRefused(err) || (refusal && err.code === 1012)) { // no answer: it may be in the pool already
          unsure ||= !err.rpc;
          if (i < 5) { await this.opts.sleep(Math.min(8000, 700 * 2 ** i)); continue; }
          if (!unsure) throw refusal ?? err;
          break;
        }
        if (err.code === 1013) break; // already in the pool
        // An earlier copy arrived: the blocks decide. After a refusal only the word that the call's number is used says that.
        if ((unsure && (err.code === 1012 || err.code === 1010)) || (refusal && err.code === 1010 && /outdated/i.test(err.message))) break;
        throw err;
      }
    }
    this.#find(sub.hex, from, sub, cb);
  }

  async #find(hex, from, sub, cb) {
    let next = from + 1; let sent = this.opts.now();
    while (!sub.stopped && !this.closed) {
      try {
        const head = await this.send('chain_getFinalizedHead', []);
        const top = await this.#height(head);
        for (; next <= top && !sub.stopped; next++) {
          const hash = next === top ? head : await this.send('chain_getBlockHash', [next]);
          const block = await this.send('chain_getBlock', [hash]);
          if (!block) throw new Error(`block ${next} not served yet`);
          if (block.block.extrinsics.some((x) => String(x).toLowerCase() === hex)) {
            if (!sub.stopped) { sub.stopped = true; cb(null, { finalized: hash }); }
            return;
          }
        }
        // Nor again once it is forgotten: the pass it was forgotten in may end after the next call went out.
        if (!sub.stopped && this.opts.now() - sent > this.opts.rebroadcastMs) {
          sent = this.opts.now();
          await this.send('author_submitExtrinsic', [hex]).catch(() => { /* known already, or used */ });
        }
      } catch { /* the next round asks again */ }
      await this.opts.sleep(this.opts.pollMs);
    }
  }
}
