/**
 * What our paid turns read. Every turn gets text nobody here has read yet, once: issues and comments
 * of public trackers, questions and answers of public help sites, abstracts of papers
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

/** What the texts of a source are called: a help site's, arXiv's, or null for an issue tracker's. */
const words = (repo) => (/^(?:substrate\.stackexchange|stackoverflow)\.com\b/.test(String(repo)) ? { of: 'public questions and answers of', all: 'questions', first: 'Question', next: 'Answer to question' }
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

/** Reading items of one tracker as one prompt. */
export function workPrompt(items, titles = {}) {
  const nums = [...new Set(items.map((x) => x.issue))].join(', '); const repo = items[0]?.repo;
  return [task(repo), '', ...items.flatMap((x) => [head(x, x.title ?? titles[titleKey(x)]), x.text, '']),
    `NOTES on ${words(repo)?.all ?? 'issues'} ${nums}. One JSON object per line, at most 7 lines, the most useful first, only what ${repo ? 'such a client' : 'a buyer'} can use. Fields: "issue" (number), "kind" ("failure", "fix", "official", "limit" or "${repo ? 'change' : 'miner'}"), "note" (at most 30 words, with the numbers and names that matter). After the last note write END.`,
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
      const items = []; let end = offset; let sum = 250;
      for (const l of lines(offset)) {
        const cost = l.item ? estTokens(l.item.text) + 40 : 0;
        // One tracker a job: the task and the issue numbers are the tracker's.
        if (items.length && (sum + cost > tokens || (l.item && l.item.repo !== items[0].repo))) break;
        if (l.item) { items.push(l.item); sum += cost; }
        end = l.end;
      }
      if (!items.length) return null;
      return { items, tokens: sum, offset, end, ...(items[0].repo ? { repo: items[0].repo } : {}), issues: [...new Set(items.map((x) => x.issue))], prompt: workPrompt(items, titles) };
    },
    /** Tokens waiting to be read, estimated from the unread bytes (one token is about 3.4 of them). */
    waiting() {
      let size = 0; try { size = fs.statSync(f('items.jsonl')).size; } catch { /* none yet */ }
      return Math.floor(Math.max(0, size - state().offset) / 3.4);
    },
    done(job, { answer = '', ...meta } = {}) {
      const s = state();
      if (s.offset !== job.offset) { log('the queue moved on meanwhile; this answer is kept, its place is not'); } else save({ offset: job.end, tries: 0, read: s.read + job.items.length });
      const notes = readNotes(answer, job.issues);
      fs.appendFileSync(f('notes.jsonl'), `${JSON.stringify({ at: now(), ...meta, ...(job.repo ? { repo: job.repo } : {}), issues: job.issues, notes, ...(notes.length ? {} : { raw: String(answer).slice(0, 1500) }) })}\n`);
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
          offset = l.end; if (l.item) { items.push(l.item); sum += estTokens(l.item.text) + 40; }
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
        for (const x of items) if (x.kind === 'issue' && x.title && !/^arxiv\.org\b/.test(x.repo)) titles[titleKey(x)] = x.title; // nothing follows a paper that would name it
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

/** Move texts from the store to a shelf until about tokens lie there. Returns what waits on the shelf. */
export function stock(store, shelf, tokens) {
  const lack = tokens - shelf.waiting();
  if (lack > 0) shelf.add(store.take(lack));
  return shelf.waiting();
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
