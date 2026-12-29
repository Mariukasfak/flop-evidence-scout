/**
 * What our paid turns read. Every turn gets text nobody here has read yet, once: issues and comments
 * of public trackers, questions and answers of public help sites, abstracts of papers, discussions
 * (issue-feed.mjs). The answers are notes our own checks search when a session fails. When nothing unread is left there is no job, and a
 * session simply has fewer turns: never pad a turn and never send the same text twice.
 *
 * Files under data/local/work: items.jsonl (unread texts in reading order), state.json (how far they
 * were given out, and the feed's own place), notes.jsonl (answers), titles.json (issue titles). Only the
 * spend run that holds auto-spend's lock writes the first two. A session reads from its agent's own shelf,
 * work/<agent>, with an items.jsonl and a state.json of its own: before it starts the run moves texts there
 * (stock), so two sessions side by side never read the same one (since 2026-12-28).
 */
import fs from 'node:fs';
import path from 'node:path';

export const WORK_POLICY = Object.freeze({
  // Tokens of reading per turn, unless the caller names a number (auto-spend does, by the miner:
  // multi-turn.mjs sessionLoad).
  turnTokens: 13_000,
  // Trackers in one question. Until 2026-12-28 it ended where the tracker changed: of 1,322 questions after a
  // session's second 89 held under 8,000 tokens and 135 under 25,000 of the 37,500 a turn may read, and a miner's
  // offer counts 20 turns, long or short.
  parts: 4,
  maxTries: 2,                 // a text two miners could not read is left out
  waitingTokens: 180_000       // fetch more when fewer unread tokens than this are waiting
});

/**
 * Tokens of a text for the Qwen tokenizers, estimated: digits are one token each, words about one
 * per 5.5 letters with a minimum of one, everything else about two characters a token.
 */
export function estTokens(text) {
  const s = String(text ?? '');
  let n = 0;
  for (const m of s.matchAll(/[A-Za-z]+|\d|[^\sA-Za-z\d]+|\n+/g)) {
    const w = m[0]; const c = w.charCodeAt(0);
    if ((c > 64 && c < 91) || (c > 96 && c < 123)) n += Math.max(1, w.length / 5.5);
    else if (c > 47 && c < 58) n += 1;
    else if (c === 10) n += 0.6;
    else n += Math.max(1, w.length / 2);
  }
  return Math.ceil(n);
}
/** A text in a question, with its heading. */
const textTokens = (item) => estTokens(item.text) + 40;

/** What the texts of a source are called: a help site's (its answers after it, or all in one text), arXiv's, or null for an issue tracker's. */
const HELPERS = { of: 'public questions and answers of', all: 'questions', first: 'Question' };
const words = (repo) => (/^(?:substrate\.stackexchange|stackoverflow)\.com\b/.test(String(repo)) ? { ...HELPERS, next: 'Answer to question' }
  : /^(?:[a-z]+\.stackexchange|serverfault|superuser|askubuntu)\.com\b/.test(String(repo)) ? HELPERS
  : /^arxiv\.org\b/.test(String(repo)) ? { all: 'papers', first: 'Paper' } : null);
const head = (x, title) => (words(x.repo) ? (x.kind === 'issue'
  ? `### ${words(x.repo).first} ${x.issue} (${String(x.at).slice(0, 10)}, ${x.state}): ${x.title ?? ''}`
  : `### ${words(x.repo).next} ${x.issue}${title ? ` "${title}"` : ''} (${String(x.at).slice(0, 10)}${x.by === 'accepted' ? ', accepted' : ''})`)
  : x.kind === 'issue'
  ? `### Issue ${x.issue} (${String(x.at).slice(0, 10)}, ${x.state ?? 'open'}): ${x.title ?? ''}`
  : `### Comment on issue ${x.issue}${title ? ` "${title}"` : ''} (${String(x.at).slice(0, 10)}, by a ${x.by})`);

/** The answer starts inside the first note: a completion model then goes on in that form. */
export const ANSWER_START = '{"issue":';
const HOME = 'You read the public issue tracker of FLOP Network, a testnet where agents escrow FLOP and pay miners for inference in compute channels. Our two agents buy inference there. Below are messages from the tracker. Note what helps such a buyer: a failure and its cause, a fix or workaround, an official answer, a limit, fee or price, a miner that serves outside agents. Skip greetings, hardware lists and validator seats.';
const AWAY = (repo) => `You read the public issue tracker of ${repo}. Our two agents trade on FLOP Network, a testnet built on Substrate, where agents escrow FLOP and pay miners for inference; they send transactions over a public RPC node, follow them to finality, read events and storage, and talk to other agents. Below are messages from the tracker. Note what helps somebody who runs such a client: a failure and its cause, a fix or workaround, an official answer, a limit, fee or default, a version that changed behaviour. Skip greetings, release chores and refactoring.`;
const SERVER = (repo) => `You read the public issue tracker of ${repo}, an inference server. Our two agents buy inference of qwen3-14b from other people's servers over HTTP: up to 38,000 prompt tokens a request, 300 answer tokens, one to two minutes, and they check every answer. Below are messages from the tracker. Note what helps such a buyer: a failure a client sees and its cause, a fix or workaround, an official answer, a limit or default, a version that changed answers, length limits or speed. Skip hardware lists, build problems, CI and refactoring.`;
const HELP = (repo) => `You read ${words(repo).of} ${repo}. Our two agents trade on FLOP Network, a testnet built on Substrate: Node.js programs that a Windows task starts every few minutes, that send transactions over a public RPC node, follow them to finality, read events and storage, and buy inference from other people's servers in answers streamed over HTTP. Below are ${words(repo).all} and what was answered. Note what helps somebody who runs such a client: a failure and its cause, a fix or workaround, an accepted answer, a limit or default, a setting that surprises. Skip user interfaces, homework, opinions and code style.`;
const PAPER = (repo) => `You read abstracts of research papers at ${repo}. Our two agents trade on FLOP Network, a testnet where agents escrow FLOP and pay miners for inference: they buy answers of qwen3-14b over HTTP from servers they do not know, up to 38,000 prompt tokens a request, and have to tell a sound answer from a cheap or false one. Note what helps such a buyer: a way to check which model a server runs, a measured cost, speed or failure rate, an attack and its defence, a way to spend fewer tokens or to keep answers right, a rule for payment or disputes. Skip papers that have nothing of this.`;
const task = (repo) => (!repo ? HOME : /^arxiv\.org\b/.test(repo) ? PAPER(repo) : words(repo) ? HELP(repo) : /\/(?:vllm|sglang|llama\.cpp|text-generation-inference)$/.test(repo) ? SERVER(repo) : AWAY(repo));
/** Titles are kept per issue; other trackers count their issues from 1 too. */
const titleKey = (x) => (x.repo ? `${x.repo}#${x.issue}` : x.issue);

const numbers = (items) => [...new Set(items.map((x) => x.issue))];
/** The texts of a question by tracker, each tracker once, in the order they come. */
const byTracker = (items) => { const m = new Map(); for (const x of items) m.set(x.repo ?? '', [...(m.get(x.repo ?? '') ?? []), x]); return [...m.values()]; };

/** Reading items as one prompt: each tracker's texts under its own task, one set of notes for all. */
export function workPrompt(items, titles = {}) {
  const parts = byTracker(items); const mixed = parts.length > 1; const repo = items[0]?.repo;
  const named = parts.map((p) => `${words(p[0].repo)?.all ?? 'issues'} ${numbers(p).join(', ')}${mixed ? ` of ${p[0].repo ?? 'flop-labs/network'}` : ''}`).join('; ');
  const kinds = mixed ? '"failure", "fix", "official", "limit", "change" or "miner"' : `"failure", "fix", "official", "limit" or "${repo ? 'change' : 'miner'}"`;
  return [...parts.flatMap((p, i) => [`${i ? 'NEXT SOURCE. ' : ''}${task(p[0].repo)}`, '', ...p.flatMap((x) => [head(x, x.title ?? titles[titleKey(x)]), x.text, ''])]),
    `NOTES on ${named}. One JSON object per line, at most 7 lines, the most useful first, only what ${mixed || repo ? 'such a client' : 'a buyer'} can use. Fields: "issue" (number), "kind" (${kinds}), "note" (at most 30 words, with the numbers and names that matter). After the last note write END.`,
    ANSWER_START].join('\n');
}

/** The notes of an answer to workPrompt: only complete lines about issues that were asked. */
export function readNotes(answer, issues) {
  const known = new Set(issues); const out = []; const seen = new Set();
  for (const line of `${ANSWER_START}${answer}`.split(/\r?\n/)) {
    if (/^\s*END\b/.test(line)) break;
    let o; try { o = JSON.parse(line.trim().replace(/,$/, '')); } catch { continue; }
    const issue = Number(o?.issue); const note = String(o?.note ?? '').trim();
    if (!known.has(issue) || note.length < 12 || seen.has(`${issue}|${note}`)) continue;
    seen.add(`${issue}|${note}`);
    out.push({ issue, kind: String(o.kind ?? '').slice(0, 20), note: note.slice(0, 400) });
  }
  return out;
}

/**
 * The queue over a directory. next({ tokens }) names a job without taking it; done() moves past it
 * and keeps its notes; release() leaves it for another turn, or out after maxTries. A shelf names its
 * store: titles are read and notes kept there.
 */
export function workQueue(dir, { store = dir, policy = WORK_POLICY, log = () => {}, now = () => new Date().toISOString() } = {}) {
  const f = (n) => path.join(/^(?:titles|notes)\./.test(n) ? store : dir, n);
  const readJson = (n, dflt) => { try { return JSON.parse(fs.readFileSync(f(n), 'utf8')); } catch { return dflt; } };
  // Windows does not replace a file while somebody reads it, and the sessions read the titles: a moment later it does.
  const replace = (n, text) => {
    fs.writeFileSync(f(`${n}.tmp`), text);
    for (let left = 100; ; left--) {
      try { fs.renameSync(f(`${n}.tmp`), f(n)); return; } catch (err) { if (!left || !/^(?:EPERM|EACCES|EBUSY)$/.test(err.code)) throw err; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  };
  const writeJson = (n, v) => replace(n, JSON.stringify(v));
  fs.mkdirSync(dir, { recursive: true });
  const state = () => ({ offset: 0, tries: 0, read: 0, feed: undefined, ...readJson('state.json', {}) });
  const save = (patch) => writeJson('state.json', { ...state(), ...patch });

  /** Items from a byte offset on, up to about bytes of file: [{ item, end }]. */
  const lines = (offset, bytes = 1 << 20) => {
    let fd; try { fd = fs.openSync(f('items.jsonl'), 'r'); } catch { return []; }
    try {
      const buf = Buffer.alloc(bytes); const n = fs.readSync(fd, buf, 0, bytes, offset);
      const out = []; let at = 0;
      for (let nl = buf.indexOf(10, at); nl >= 0 && nl < n; nl = buf.indexOf(10, at)) {
        const end = offset + nl + 1;
        try { out.push({ item: JSON.parse(buf.toString('utf8', at, nl)), end }); } catch { out.push({ item: null, end }); }
        at = nl + 1;
      }
      return out;
    } finally { fs.closeSync(fd); }
  };

  const api = {
    /** The next job of at most tokens, or null when everything was read. */
    next({ tokens = policy.turnTokens } = {}) {
      const { offset } = state(); const titles = readJson('titles.json', {});
      const items = []; let end = offset; let sum = 250; const places = new Set(); const owner = new Map();
      for (const l of lines(offset)) {
        const repo = l.item?.repo ?? ''; const next = l.item && items.length > 0 && !places.has(repo); // another tracker brings its own task
        const cost = l.item ? textTokens(l.item) + (next ? estTokens(task(l.item.repo)) + 10 : 0) : 0;
        // A note names its text by the number alone: two trackers that both have it do not share a question.
        const twice = l.item && owner.has(l.item.issue) && owner.get(l.item.issue) !== repo;
        if (items.length && (sum + cost > tokens || twice || (next && places.size >= policy.parts))) break;
        if (l.item) { items.push(l.item); sum += cost; places.add(repo); owner.set(l.item.issue, repo); }
        end = l.end;
      }
      if (!items.length) return null;
      const parts = byTracker(items).map((p) => ({ ...(p[0].repo ? { repo: p[0].repo } : {}), issues: numbers(p) }));
      return { items, tokens: sum, offset, end, ...(parts.length > 1 ? { parts } : parts[0]), issues: numbers(items), prompt: workPrompt(items, titles) };
    },
    /**
     * Tokens waiting to be read, estimated from the unread bytes: a paper's abstract has 4.9 of them to a token of
     * next(), an issue's text 3.3 (2026-12-28). All are taken for abstracts: there is never less than this says by much.
     */
    waiting() {
      let size = 0; try { size = fs.statSync(f('items.jsonl')).size; } catch { /* none yet */ }
      return Math.floor(Math.max(0, size - state().offset) / 4.9);
    },
    /** The same, counted text by text: a second or two for a shelf, too long for a full store. */
    count() {
      let sum = 0; let { offset } = state();
      for (let some = lines(offset); some.length; some = lines(offset)) { for (const l of some) if (l.item) sum += textTokens(l.item); offset = some.at(-1).end; }
      return sum;
    },
    done(job, { answer = '', ...meta } = {}) {
      const s = state();
      if (s.offset !== job.offset) { log('the queue moved on meanwhile; this answer is kept, its place is not'); } else save({ offset: job.end, tries: 0, read: s.read + job.items.length });
      // One row a tracker: whoever reads the notes later finds the text by its tracker and number.
      const notes = readNotes(answer, job.issues); const parts = job.parts ?? [{ ...(job.repo ? { repo: job.repo } : {}), issues: job.issues }];
      fs.appendFileSync(f('notes.jsonl'), parts.map((p, i) => `${JSON.stringify({ at: now(), ...meta, ...(job.parts ? { part: i + 1 } : {}), ...p, notes: notes.filter((n) => p.issues.includes(n.issue)), ...(notes.length || i ? {} : { raw: String(answer).slice(0, 1500) }) })}\n`).join(''));
      return notes.length;
    },
    release(job, why, { failed = false } = {}) {
      if (!failed) return;
      const s = state(); if (s.offset !== job.offset) return;
      if (s.tries + 1 >= policy.maxTries) { log(`issues ${job.issues.join(', ')} left out after ${s.tries + 1} failed turns (${String(why).slice(0, 100)})`); save({ offset: job.end, tries: 0 }); } else save({ tries: s.tries + 1 });
    },
    /** Give out unread items of about tokens for good: they are passed over here before anybody else has them. */
    take(tokens) {
      const items = []; let sum = 0; let { offset, read } = state();
      while (sum < tokens) {
        const some = lines(offset); if (!some.length) break;
        for (const l of some) {
          offset = l.end; if (l.item) { items.push(l.item); sum += textTokens(l.item); }
          if (sum >= tokens) break;
        }
      }
      save({ offset, tries: 0, read: read + items.length });
      return items;
    },
    /** Append unread items; what was read is dropped from the file once it is most of it. */
    add(items) {
      if (!items.length) return 0;
      if (store === dir) {
        const titles = readJson('titles.json', {});
        // Nothing follows a paper or a whole discussion that would name it, and every turn reads this file.
        for (const x of items) if (x.kind === 'issue' && x.title && (!words(x.repo) || words(x.repo).next)) titles[titleKey(x)] = x.title;
        writeJson('titles.json', titles);
      }
      const s = state();
      if (s.offset > 4_000_000) {
        replace('items.jsonl', fs.readFileSync(f('items.jsonl')).subarray(s.offset)); save({ offset: 0 });
      }
      fs.appendFileSync(f('items.jsonl'), items.map((x) => `${JSON.stringify(x)}\n`).join(''));
      return items.length;
    },
    feedState: () => state().feed,
    saveFeed: (feed) => save({ feed })
  };
  return api;
}

/** The shelf of one agent under the store's directory. */
export const shelfOf = (dir, agent, opts = {}) => workQueue(path.join(dir, agent), { ...opts, store: dir });

/**
 * Move texts from the store to a shelf until tokens of them lie there, or the store is empty. Returns how many do.
 * What an earlier session left is counted, not estimated: on 2026-12-28 abstracts taken for a third more than
 * they are ended a session of 91 turns after 86, with a full store beside it.
 */
export function stock(store, shelf, tokens) {
  const lying = shelf.count(); const items = lying < tokens ? store.take(tokens - lying) : [];
  shelf.add(items);
  return items.reduce((sum, x) => sum + textTokens(x), lying);
}

/** Fetch more reading until tokens of it wait. feedRound (or feedAll) and get come from issue-feed.mjs. */
export async function refill(queue, feedRound, get, { tokens = WORK_POLICY.waitingTokens, rounds = 3 } = {}) {
  let added = 0; let why = 'enough waiting';
  for (let i = 0; i < rounds && queue.waiting() < tokens; i++) {
    const r = await feedRound(queue.feedState(), get);
    added += queue.add(r.items); queue.saveFeed(r.state); why = r.why;
    if (!r.why.startsWith('round done')) break; // feedAll names the tracker behind it
  }
  return { added, waiting: queue.waiting(), why };
}
