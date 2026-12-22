/**
 * Has a direct session already failed at the miner, long before the SDK says so?
 *
 * When a miner refuses /session/info, /session/open or /session/turn (or never finishes the turn),
 * the SDK waits for the channel's refund window before it reports anything. The window is counted in
 * blocks: --lifetime 1200 becomes 1,200 blocks (babe.expectedBlockTime 1000 ms), and with real
 * blocks of 1.5-1.9 s that is 30-37 minutes. 2026-12-17..22: about 30 failures held their agent
 * 25-35 min each, 11 of them until auto-spend's 35 min kill, which hid the reason as well, while
 * the median paid session took 6.
 *
 * The watch reads only which session calls were made and how they ended. A call to /session/ack or
 * /session/close means the turn was verified: from there on the SDK settles, and the watch is silent.
 */
const CALL = /\/session\/(info|open|turn|ack|close)(?:[?#].*)?$/;

export function sessionWatch({ quietMs = 90_000, turnMs = 330_000 } = {}) {
  let verified = false;
  let channelId = null;
  let last = null;
  return {
    get channelId() { return channelId; },
    start(url, init, now = Date.now()) {
      const path = CALL.exec(String(url))?.[1];
      if (!path) return null;
      if (path === 'ack' || path === 'close') verified = true;
      const id = typeof init?.body === 'string' ? /"channelId":"(0x[0-9a-f]{64})"/i.exec(init.body)?.[1] : null;
      if (id) channelId = id.toLowerCase();
      last = { path, startedAt: now, endedAt: null, ok: null, why: null };
      return last;
    },
    end(call, { ok, why = null }, now = Date.now()) {
      if (call) Object.assign(call, { ok, why, endedAt: now });
    },
    /** Why the session is lost, or null while it may still go on. */
    dead(now = Date.now()) {
      if (verified || !last) return null;
      // A turn's headers arrive before its answer, so an "ok" turn is judged by its start.
      if (last.path === 'turn' && last.ok !== false) return now - last.startedAt > turnMs ? `/session/turn gave no verified answer in ${Math.round(turnMs / 1000)} s` : null;
      if (last.endedAt === null || now - last.endedAt <= quietMs) return null;
      return last.ok ? `nothing followed /session/${last.path}` : `/session/${last.path} failed: ${last.why}`;
    }
  };
}

/** fetch that reports session calls to the watch and changes nothing else. */
export function watchedFetch(watch, inner) {
  return async (url, init) => {
    const call = watch.start(url?.url ?? url, init);
    try {
      const res = await inner(url, init);
      watch.end(call, { ok: res.ok, why: `HTTP ${res.status}` });
      return res;
    } catch (err) {
      watch.end(call, { ok: false, why: err?.message ?? String(err) });
      throw err;
    }
  };
}
