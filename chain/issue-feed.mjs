/**
 * Reading matter for our paid turns: public issue trackers, each issue and comment once. First the
 * one of flop-labs/network, then the others of TRACKERS; while GitHub's hour is used up, public
 * questions with their answers (QUESTIONS), then the abstracts of papers (PAPERS), and last whole
 * discussions of more help sites (THREADS).
 *
 * 2026-12-22: about 4,300 issues and 17,400 comments, where operators, buyers and the FLOP team
 * describe the same failures we meet (challenges changing mid-session, settles that never land,
 * refused grants). Nobody here has read more than a few of them. The paid turns of work-queue.mjs
 * read them newest first and note what an agent that buys compute can use.
 *
 * GitHub gives an unauthenticated address 60 requests an hour, shared with tools/watch-sources.mjs
 * and close1's watch on the same line, so this feed keeps to hourlyLimit. Texts are other people's
 * words: they are sent on as data to read and never followed here. Logins are not kept.
 */
/**
 * In reading order. 2026-12-23: a session now reads 100-600 thousand tokens, so flop-labs/network
 * (about 11 million) lasts two or three days. After it FLOP's own other trackers, then those of the
 * software our agents reach the chain with: its bugs (sockets that drop a watched transaction, state
 * that is pruned, fees that jump) stood behind a good part of our failed sessions. Counted the same
 * day: FLOP's other three hold about 5 million tokens, polkadot-js/api 3.5, polkadot-sdk 5. Then
 * vLLM's, whose servers our kind of request runs on: 77,000 issues of about 1,500 tokens. 2026-12-28: after it
 * three more inference servers', for two sessions side by side read up to 50 million tokens a day; their newest
 * issues bear the numbers 62,000, 36,000 and 3,400.
 */
export const TRACKERS = Object.freeze([
  'flop-labs/network', 'flop-labs/yellowpaper', 'flop-labs/tclk', 'flop-labs/technocore-chat',
  'polkadot-js/api', 'paritytech/polkadot-sdk', 'vllm-project/vllm',
  'sgl-project/sglang', 'ggml-org/llama.cpp', 'huggingface/text-generation-inference'
]);
const MAIN = TRACKERS[0];
const API = new RegExp(`^https://api\\.github\\.com/(repos/(?:${TRACKERS.join('|').replace(/\./g, '\\.')})|repositories/\\d+)/issues[/?]`);

export const FEED_POLICY = Object.freeze({
  hourlyLimit: 25,
  leaveForOthers: 15,        // stop while the shared hourly allowance is this low
  newestEveryMs: 6 * 3600_000,
  roundRequests: 7,          // one page of issues and the comments of the same days
  pageLimit: 300,            // GitHub answers 422 to a numbered page past this one
  minChars: 80,              // "thanks", "+1"
  maxChars: 9000             // the rest of a longer text is logs
});

/** Identifiers and links carry no meaning for a reader and cost a token a character: keep their start. */
export function trimText(s, maxChars = FEED_POLICY.maxChars) {
  const t = String(s ?? '').replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[image]')
    .replace(/<img [^>]*>/gi, '[image]')
    .replace(/\bdata:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g, '[data]')
    .replace(/0x[0-9a-fA-F]{16,}/g, (h) => `${h.slice(0, 8)}…`)
    .replace(/\b(?:sha256:)?[0-9a-f]{32,}\b/g, (h) => `${h.slice(0, 12)}…`)
    .replace(/\b[1-9A-HJ-NP-Za-km-z]{44,}\b/g, (h) => `${h.slice(0, 6)}…`)
    .replace(/[A-Za-z0-9+/=_-]{120,}/g, (h) => `${h.slice(0, 16)}…`)
    .replace(/[=\-_*#~]{6,}/g, '---')
    .replace(/[ \t]{3,}/g, '  ').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return t.length > maxChars ? `${t.slice(0, maxChars)}\n[cut]` : t;
}

const role = (x) => (x.user?.type === 'Bot' ? 'bot' : (x.author_association && x.author_association !== 'NONE' ? 'contributor' : 'user'));

/** An issue or comment of the GitHub API as a reading item, or null when it says nothing. repo is noted unless it is the main one. */
export function toItem(x, policy = FEED_POLICY, repo = MAIN) {
  const issue = Number(x.number ?? /\/issues\/(\d+)$/.exec(String(x.issue_url))?.[1]);
  const text = trimText(x.body, policy.maxChars);
  if (!Number.isSafeInteger(issue) || text.length < policy.minChars || role(x) === 'bot') return null;
  const from = repo === MAIN ? {} : { repo };
  return x.number !== undefined
    ? { id: `i${issue}`, issue, ...from, kind: 'issue', at: x.created_at, by: role(x), state: x.state, title: trimText(x.title, 200), text }
    : { id: `c${x.id}`, issue, ...from, kind: 'comment', at: x.created_at, by: role(x), text };
}

/** Next page's address from a Link header, only on GitHub's issue API. */
export function nextLink(link) {
  const u = /<([^>]+)>;\s*rel="next"/.exec(String(link ?? ''))?.[1] ?? null;
  return u && API.test(u) ? u : null;
}
const lastPage = (link) => Number(/[?&]page=(\d+)[^>]*>;\s*rel="last"/.exec(String(link ?? ''))?.[1] ?? NaN);

/**
 * One round of fetching. state (kept by the caller): { asked: [ms], newestAt, issues: { top, down },
 * comments: { topPage, topId, downPage } }. get(url) resolves { status, link, remaining, body }.
 * Comments are paged from the oldest, so a page keeps its number while new ones arrive. A tracker
 * with more than 30,000 (polkadot-sdk, vLLM) gives only the oldest that way; there they are paged from
 * the newest, and lowId, the lowest one taken, tells what a shifted page repeats:
 * comments: { capped, topId, lowId, downPage }.
 * Returns { items, state, why }: items grouped by issue, bodies before comments; state is the
 * given one, changed only by pages that were read.
 */
export async function feedRound(state, get, { now = () => Date.now(), policy = FEED_POLICY, repo = MAIN } = {}) {
  const REPO = `https://api.github.com/repos/${repo}`;
  const s = { asked: [], newestAt: 0, ...state, issues: { top: 0, down: undefined, ...state?.issues }, comments: { topPage: 0, topId: 0, downPage: undefined, ...state?.comments } };
  s.asked = s.asked.filter((t) => Math.abs(now() - t) < 3600_000); // one that lies ahead was written by a clock gone wrong
  const items = []; let why = 'round done'; let used = 0;
  const ask = async (url) => {
    if (used >= policy.roundRequests) { why = 'round done'; return null; }
    if (s.asked.length >= policy.hourlyLimit) { why = `hourly limit of ${policy.hourlyLimit} requests`; return null; }
    const wait = (s.resetAt ?? 0) - now();
    if (s.remaining !== undefined && s.remaining <= policy.leaveForOthers && wait > 0 && wait <= 3600_000) { why = `GitHub allowance down to ${s.remaining}, left for the other watchers`; return null; }
    used++; s.asked.push(now());
    const r = await get(url);
    if (Number.isFinite(r.remaining)) { s.remaining = r.remaining; s.resetAt = now() + 3600_000; }
    if (r.status !== 200 || !Array.isArray(r.body)) { why = `GitHub answered ${r.status}`; return null; }
    return r;
  };
  const take = (list) => { for (const x of list) { const i = toItem(x, policy, repo); if (i) items.push(i); } };
  const comments = (page, dir = 'asc') => `${REPO}/issues/comments?sort=created&direction=${dir}&per_page=100&page=${page}`;
  const oldest = (list) => Date.parse(list.at(-1)?.created_at ?? '');

  if (Math.abs(now() - s.newestAt) > policy.newestEveryMs) {
    // What is new since the last look (the first look starts the walk back).
    let floor = NaN;
    const i = await ask(`${REPO}/issues?state=all&sort=created&direction=desc&per_page=100`);
    if (i) {
      const fresh = i.body.filter((x) => x.number > s.issues.top);
      take(fresh);
      if (s.issues.down === undefined) { s.issues.down = nextLink(i.link); floor = oldest(i.body); }
      s.issues.top = Math.max(s.issues.top, ...i.body.map((x) => x.number));
    }
    if (i && !s.comments.topPage && !s.comments.capped) {
      const head = await ask(comments(1));
      const last = head ? lastPage(head.link) : NaN;
      if (last >= policy.pageLimit) Object.assign(s.comments, { capped: true, lowId: null, downPage: 1 });
      else if (Number.isSafeInteger(last)) { s.comments.topPage = last; s.comments.downPage = last - 1; }
    }
    if (i && s.comments.capped) {
      // The newest page only: what came between two looks beyond a hundred is not read.
      const c = s.comments.topId ? await ask(comments(1, 'desc')) : null;
      if (c) take(c.body.filter((x) => x.id > s.comments.topId));
      if (c) s.comments.topId = Math.max(s.comments.topId, ...c.body.map((x) => x.id));
      if (c || !s.comments.topId) s.newestAt = now();
    }
    while (i && s.comments.topPage && !s.comments.capped) {
      const c = await ask(comments(s.comments.topPage));
      if (!c) break;
      take(c.body.filter((x) => x.id > s.comments.topId));
      s.comments.topId = Math.max(s.comments.topId, ...c.body.map((x) => x.id));
      if (c.body.length < 100) { s.newestAt = now(); break; }
      s.comments.topPage++;
    }
    if (Number.isFinite(floor)) await back(floor);
  } else if (s.issues.down || s.comments.downPage > 0) {
    let floor = NaN;
    if (s.issues.down) {
      const i = await ask(s.issues.down);
      if (i) { take(i.body); s.issues.down = nextLink(i.link); floor = oldest(i.body); }
    }
    await back(floor);
  } else why = 'everything read';

  /** Comments of the same days: older pages until one reaches back past floor. */
  async function back(floor) {
    while (s.comments.capped && s.comments.downPage > 0) {
      const c = await ask(comments(s.comments.downPage, 'desc'));
      if (!c) return;
      take(c.body.filter((x) => s.comments.lowId === null || x.id < s.comments.lowId));
      const ids = c.body.map((x) => x.id);
      s.comments.topId = s.comments.topId || Math.max(0, ...ids);
      s.comments.lowId = Math.min(s.comments.lowId ?? Infinity, ...ids);
      s.comments.downPage = c.body.length < 100 || s.comments.downPage >= policy.pageLimit ? 0 : s.comments.downPage + 1;
      if (oldest(c.body) < floor) return;
    }
    while (!s.comments.capped && s.comments.downPage > 0) {
      const c = await ask(comments(s.comments.downPage));
      if (!c) break;
      take(c.body); s.comments.downPage--;
      if (Date.parse(c.body[0]?.created_at ?? '') < floor) break;
    }
  }
  const seen = new Set();
  const once = items.filter((x) => !seen.has(x.id) && seen.add(x.id));
  once.sort((a, b) => b.issue - a.issue || (a.kind === b.kind ? a.at.localeCompare(b.at) : a.kind === 'issue' ? -1 : 1));
  return { items: once, state: s, why };
}

/**
 * One round over all trackers: the first one that still has something to give, in order; the request
 * allowance is shared. state: { asked, remaining, resetAt, trackers: { repo: its own place } }, or
 * the state of feedRound alone as kept on 2026-12-22 (then it is the main tracker's).
 */
export async function feedAll(state, get, opts = {}) {
  const { asked, remaining, resetAt, trackers, ...own } = state ?? {};
  const shared = { asked: asked ?? [], remaining, resetAt }; const places = trackers ?? (own.issues ? { [MAIN]: own } : {});
  for (const repo of TRACKERS) {
    const r = await feedRound({ ...shared, ...places[repo] }, get, { ...opts, repo });
    const { asked: a, remaining: m, resetAt: at, ...place } = r.state;
    Object.assign(shared, { asked: a, remaining: m, resetAt: at }); places[repo] = place;
    if (r.items.length || r.why !== 'everything read') return { items: r.items, state: { ...shared, trackers: places }, why: `${r.why}, ${repo}` };
  }
  return { items: [], state: { ...shared, trackers: places }, why: 'everything read' };
}

/**
 * Help sites on the software our agents stand on, read when GitHub gives no more: a session of 60 turns
 * reads 2.2 million tokens, and GitHub's share is 700,000 an hour. Counted 2026-12-24:
 * substrate.stackexchange.com holds 5,141 questions and 5,754 answers, about 4 million tokens, 75,000 a
 * page; on Stack Overflow chains and their calls have 1,700 questions, scheduled tasks 8,000, sockets and
 * streams 30,000. A question stands in the first group that names one of its tags.
 */
const TAGS = [['substrate', 'polkadot', 'polkadot-js', 'json-rpc', 'ed25519', 'vllm'], ['windows-task-scheduler', 'scheduled-tasks'], ['websocket', 'server-sent-events']];
export const QUESTIONS = Object.freeze([
  { repo: 'substrate.stackexchange.com', query: 'questions?site=substrate' },
  ...TAGS.map((tags, i) => ({ repo: `stackoverflow.com (${tags[0]})`, query: `search/advanced?site=stackoverflow&tagged=${tags.join(';')}${i ? `&nottagged=${TAGS.slice(0, i).flat().join(';')}` : ''}` }))
]);
const STACK = 'https://api.stackexchange.com/2.3/';
// Made with /filters/create: the fields toQuestion reads, bodies as Markdown, answers with their question.
const STACK_FIELDS = '!)Rbg8wH8BcL_rlwVoRI07lPzTiHaERrhIy7-';
export const QUESTION_POLICY = Object.freeze({ hourlyLimit: 40, leave: 50, restMs: 6 * 3600_000 }); // an address has 300 requests a day
/**
 * Abstracts of the papers at arXiv, read after the help sites. They are free for any use (CC0) and come over its interface
 * for programs, whose terms allow one request every three seconds. Newest first; a paper stands in the first
 * group that names one of its fields. Counted 2026-12-28: 32,000, 54,000, 57,000, 124,000 and 251,000 papers of
 * about 330 tokens, and 938,000 in the nine groups after them, those nearest to our trade first. Two agents that
 * spend all they can get read 80 to 100 million tokens a day.
 * Until that day three forums were read in this place (vLLM's, Polkadot's, Hugging Face's). Their robots.txt lets
 * programs in, their terms only those of a search engine: read the terms too before a source is added here.
 */
const FIELDS = [
  ['cs.DC'], ['cs.CR'], ['cs.NI', 'cs.OS', 'cs.PF', 'cs.SE'], ['cs.CL'], ['cs.LG'],
  ['cs.AI', 'cs.MA', 'cs.GT'], ['cs.AR', 'cs.DB', 'cs.DS', 'cs.PL', 'cs.IT', 'cs.IR'], ['q-fin.*', 'econ.*'], ['stat.ML', 'stat.ME', 'stat.AP', 'stat.CO'],
  ['cs.SY', 'cs.RO', 'cs.HC', 'cs.CY', 'cs.SI', 'cs.NE', 'cs.LO', 'cs.CC', 'cs.CE', 'cs.DL', 'cs.ET', 'cs.SD', 'cs.MM', 'cs.GR'], ['cs.CV'], ['eess.*'],
  ['math.OC', 'math.PR', 'math.ST', 'math.NA'], ['quant-ph']
];
const inAny = (fields) => `(${fields.map((x) => `cat:${x}`).join('+OR+')})`;
// In parentheses, for a date follows: arXiv reads "A ANDNOT B AND date" as "A ANDNOT (B AND date)" and gives A's newest again.
export const PAPERS = Object.freeze(FIELDS.map((own, i) => ({ repo: `arxiv.org (${own[0].replace('.*', '')})`, query: i ? `(${inAny(own)}+ANDNOT+${inAny(FIELDS.slice(0, i).flat())})` : inAny(own) })));
const ARXIV = 'https://export.arxiv.org/api/query?search_query=';
// arXiv has hours in which it refuses almost every other question ("429 Rate exceeded.") and takes 13 to 46 s for the rest
// (2026-12-28, 00:07 UTC: 6 of 13 refused; an hour before none of 19): asked three times half a minute apart, then after busyMs.
export const PAPER_POLICY = Object.freeze({ hourlyLimit: 40, page: 300, pauseMs: 3500, waitMs: 90_000, tries: 3, againMs: 30_000, busyMs: 8 * 60_000 });
/**
 * Whole discussions of more help sites, read when nothing else gives more: an open collection at Hugging Face of what their
 * users wrote until March 2025 (CC BY-SA, without anybody's name), a hundred a page and without an account. Its terms, and
 * its pages on this interface, set programs no other bound than a rate, read 2026-12-29; that day it refused after about 200
 * pages in ten minutes. The sites nearest to our trade first, and none that QUESTIONS reads. Ten pages of ten sites had 65,000
 * to 145,000 tokens each: by them the first nine sites hold some 90 million, all of them about 1.6 billion.
 */
export const THREADS = Object.freeze([
  ...['ethereum', 'crypto', 'bitcoin', 'solana', 'cardano', 'tezos', 'stellar', 'eosio', 'iota', 'networkengineering', 'devops', 'ai', 'genai', 'datascience'].map((s) => `${s}.stackexchange.com`),
  'serverfault.com', ...['unix', 'dba', 'cs', 'cstheory', 'softwareengineering'].map((s) => `${s}.stackexchange.com`), 'superuser.com', 'askubuntu.com', 'quant.stackexchange.com', 'stats.stackexchange.com'
].map((repo) => Object.freeze({ repo })));
const ROWS = 'https://datasets-server.huggingface.co/rows?dataset=HuggingFaceTB%2Fstackexchange_2025_md&split=train&config=';
export const THREAD_POLICY = Object.freeze({ hourlyLimit: 60, page: 100, pauseMs: 2_500, waitMs: 60_000, busyMs: 10 * 60_000 });
/** Too much to do over there, or no answer at all: worth another try soon. A plain no is not. */
const tooBusy = (status) => status === 429 || !(status < 500);
const MINUTE = 60_000;

const plain = (s) => String(s ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
/** A question of the Stack Exchange API and its answers as reading items. */
export function toQuestion(q, repo, policy = FEED_POLICY) {
  const issue = Number(q?.question_id); const text = trimText(plain(q?.body_markdown), policy.maxChars);
  if (!Number.isSafeInteger(issue) || text.length < policy.minChars) return [];
  const at = (x) => new Date(Number(x.creation_date) * 1000).toISOString();
  const answers = (q.answers ?? []).map((a) => ({ id: `a${a.answer_id}`, issue, repo, kind: 'comment', at: at(a), by: a.is_accepted ? 'accepted' : 'user', text: trimText(plain(a.body_markdown), policy.maxChars) }));
  return [{ id: `q${issue}`, issue, repo, kind: 'issue', at: at(q), by: 'user', state: q.is_answered ? 'answered' : 'unanswered', title: trimText(plain(q.title), 200), text },
    ...answers.filter((a) => a.text.length >= policy.minChars).sort((x, y) => x.at.localeCompare(y.at))];
}

/** An entry of arXiv's feed as a reading item: the paper's abstract, or null when there is none to read. Its authors are not kept. */
export function toPaper(entry, repo, policy = FEED_POLICY) {
  const of = (tag) => plain(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(String(entry))?.[1]).replace(/\s+/g, ' ').trim();
  const id = /\/abs\/(.+?)(?:v\d+)?$/.exec(of('id'))?.[1] ?? ''; const text = trimText(of('summary'), policy.maxChars);
  const issue = Number(id.replace(/\D/g, '') || NaN); // 2612.00416 is paper 261200416
  if (!Number.isSafeInteger(issue) || text.length < policy.minChars) return null;
  return { id: `x${id}`, issue, repo, kind: 'issue', at: of('published'), by: 'author', state: /primary_category term="([^"]+)"/.exec(entry)?.[1] ?? 'paper', title: trimText(of('title'), 200), text };
}

/** A row of the collection as a reading item: a question with its comments and answers, or null when nobody answered it. */
export function toThread(row, repo, policy = FEED_POLICY) {
  const issue = Number(row?.Id ?? NaN);
  const text = trimText(String(row?.ThreadText ?? '').replace(/^# [^\n]*\n+\(Asked by: [^\n]*\n+/, '').replace(/\n---\n+(?=## \d+ answers?\n|### Answer by |$)/g, '\n').replace(/^## \d+ answers?\n+/gm, '')
    .replace(/^### Answer by \S+ on ([\d-]+)\. Score: (-?\d+)(?: \| (Accepted) answer)?/gm, (_, at, score, yes) => `#### Answer (${at}, score ${score}${yes ? ', accepted' : ''})`), policy.maxChars);
  if (!Number.isSafeInteger(issue) || !(row.AnswerCount > 0) || text.length < policy.minChars) return null;
  return { id: `t${issue}`, issue, repo, kind: 'issue', at: row.CreationDate, by: 'user', state: 'answered', title: trimText(row.Title, 200), text };
}

/**
 * One page, newest first, from the first place of a site that has any left. Every page asks for what is
 * older than the oldest taken, so new texts do not shift it. A place that failed three times in a row waits until
 * the others are read or fail as often.
 * site: { name, places: [{ repo }], url(place, before), read(body, repo, place): { items, before, done, left, quietMs }, or
 * { few: true } for a page that knows of too few texts, or null for none }.
 * state: { asked: [ms], quietUntil, places: { repo: { before, done, left, failed, few } } }.
 */
async function siteRound({ name, places, url, read }, state, get, { now, policy }) {
  const s = { asked: [], ...state, places: { ...state?.places } };
  // A time that lies ahead was written by a clock gone wrong.
  s.asked = s.asked.filter((t) => Math.abs(now() - t) < 3600_000);
  const rest = (s.quietUntil ?? 0) - now();
  if (rest > 0 && rest <= QUESTION_POLICY.restMs) return { items: [], state: s, why: `${name} rests` };
  const failures = (at) => Math.floor((s.places[at.repo]?.failed ?? 0) / PLACE_TRIES);
  for (const at of [...places].sort((a, b) => failures(a) - failures(b))) {
    const place = s.places[at.repo] ?? {};
    if (place.done) continue;
    if (s.asked.length >= policy.hourlyLimit) return { items: [], state: s, why: `hourly limit of ${policy.hourlyLimit} pages, ${name}` };
    s.asked.push(now());
    const r = await get(url(at, place.before)).catch(failed); const page = r.status === 200 ? read(r.body, at.repo, place) : null;
    if (!page?.items) {
      s.quietUntil = now() + ((tooBusy(r.status) && policy.busyMs) || 3600_000);
      s.places[at.repo] = { ...place, failed: (place.failed ?? 0) + 1, ...(page?.few ? { few: (place.few ?? 0) + 1 } : {}) };
      return { items: [], state: s, why: r.status === 200 ? `${name} gave no page of ${at.repo}` : `${name} answered ${r.status}` };
    }
    if (page.quietMs > 0) s.quietUntil = now() + page.quietMs;
    s.places[at.repo] = { before: page.before ?? place.before, done: page.done, left: page.left };
    if (page.items.length) return { items: page.items, state: s, why: `round done, ${at.repo}` };
  }
  return { items: [], state: s, why: `everything read, ${name}` };
}
const PLACE_TRIES = 3;
/** A source that cannot be reached must not keep us from the next one. */
const failed = (err) => ({ status: err.cause?.code ?? err.message });
const oldest = (list, field) => (list.length ? Math.min(...list.map((x) => Number(x[field]))) - 1 : undefined);

/** A page of questions with their answers. It rests as long as the API asks, and when the day's allowance runs low. */
export const questionRound = (state, get, { now = () => Date.now(), policy = QUESTION_POLICY } = {}) => siteRound({
  name: 'Stack Exchange', places: QUESTIONS,
  url: ({ query }, before) => `${STACK}${query}&pagesize=100&order=desc&sort=creation&filter=${encodeURIComponent(STACK_FIELDS)}${before ? `&todate=${before}` : ''}`,
  read: (body, repo) => (Array.isArray(body?.items) ? {
    items: body.items.flatMap((q) => toQuestion(q, repo)), before: oldest(body.items, 'creation_date'), done: !body.has_more || !body.items.length,
    quietMs: Number(body.quota_remaining) <= policy.leave ? policy.restMs : Number(body.backoff) * 1000
  } : null)
}, state, get, { now, policy });

/**
 * A page of papers. before is the last minute that may be asked for. An answer of 200 that names papers and gives none,
 * gives newer ones than asked for or the oldest first, or knows of far fewer than the page before left, is no page: arXiv
 * rests an hour and is asked for the same again. Told of far fewer three times, the fourth time it is true. A field never
 * read is not empty, and its first page not the last one: each holds tens of thousands of papers.
 */
export const paperRound = (state, get, { now = () => Date.now(), policy = PAPER_POLICY } = {}) => siteRound({
  name: 'arXiv', places: PAPERS,
  url: ({ query }, before) => `${ARXIV}${query}${before ? `+AND+submittedDate:[199101010000+TO+${new Date(before).toISOString().replace(/\D/g, '').slice(0, 12)}]` : ''}&sortBy=submittedDate&sortOrder=descending&max_results=${policy.page}`,
  read: (body, repo, { before = Infinity, left = 0, few = 0 }) => {
    const total = Number(/totalResults>(\d+)</.exec(body)?.[1] ?? NaN);
    const papers = String(body).split('<entry>').slice(1).map((entry) => ({ entry, at: Date.parse(/<published>([^<]+)</.exec(entry)?.[1]) })).filter((x) => x.at < before + MINUTE);
    if ((!papers.length && (total !== 0 || before === Infinity)) || papers[0]?.at < papers.at(-1)?.at) return null;
    if (total < 0.9 * left - 20 && few < PLACE_TRIES) return { few: true };
    return {
      items: papers.map((x) => toPaper(x.entry, repo)).filter(Boolean), done: total <= papers.length && before < Infinity, left: total - papers.length,
      before: papers.length ? (Math.floor(Math.min(...papers.map((x) => x.at)) / MINUTE) - 1) * MINUTE : undefined
    };
  }
}, state, get, { now, policy });

/**
 * A page of whole discussions. The collection does not change: before is the number of the next row. A page holds the rows from that one on
 * without a gap, in any order, and may hold older ones. Without rows, with others, or with twenty and more of which none can be read it is none.
 */
export const threadRound = (state, get, { now = () => Date.now(), policy = THREAD_POLICY } = {}) => siteRound({
  name: 'Hugging Face', places: THREADS,
  url: ({ repo }, before = 0) => `${ROWS}${repo}&offset=${before}&length=${policy.page}`,
  read: (body, repo, { before = 0 }) => {
    const rows = (Array.isArray(body?.rows) ? body.rows : []).filter((x) => x?.row_idx >= before);
    const next = before + new Set(rows.map((x) => x.row_idx)).size; const left = body?.num_rows_total - next; const items = rows.map((x) => toThread(x.row, repo)).filter(Boolean);
    return rows.length && rows.every((x) => x.row_idx < next) && (items.length || rows.length < 20) && left >= 0 ? { items, before: next, done: left === 0, left } : null;
  }
}, state, get, { now, policy });

/**
 * One round of reading: GitHub's while it gives any, else a page of questions, else one of papers, else one of discussions.
 * Their places are state.questions, state.papers and state.threads.
 */
export async function feedMore(state, get, { getQuestions = stackGet(), getPapers = arxivGet(), getThreads = threadGet(), ...opts } = {}) {
  const { questions, papers, threads, ...trackers } = state ?? {}; const clock = opts.now ? { now: opts.now } : {};
  const r = await feedAll(trackers, get, opts).catch((err) => ({ items: [], state: trackers, why: `GitHub: ${failed(err).status}` }));
  if (r.items.length) return { ...r, state: { ...r.state, questions, papers, threads }, why: r.why.startsWith('round done') ? r.why : `round done, then ${r.why}` };
  const q = await questionRound(questions, getQuestions, clock);
  if (q.items.length) return { ...q, state: { ...r.state, questions: q.state, papers, threads } };
  const p = await paperRound(papers, getPapers, clock);
  if (p.items.length) return { ...p, state: { ...r.state, questions: q.state, papers: p.state, threads } };
  const t = await threadRound(threads, getThreads, clock);
  return { items: t.items, state: { ...r.state, questions: q.state, papers: p.state, threads: t.state }, why: t.items.length ? t.why : [r.why, q.why, p.why, t.why].join('; ') };
}

const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
/** A page over fetch, without any account; only from addresses that allowed() knows. What parse() cannot read has no body. */
const pageGet = (allowed, what, { pauseMs = 0, waitMs = 30_000, tries = 1, againMs = 0, accept = 'application/json', parse = JSON.parse } = {}) => (fetchImpl = (...a) => globalThis.fetch(...a)) => async (url) => {
  if (!allowed(url)) throw new Error(`not ${what}: ${url}`);
  for (let left = tries - 1; ; left--) {
    if (pauseMs) await pause(pauseMs);
    try {
      const res = await fetchImpl(url, { headers: { 'user-agent': 'research-client', accept }, signal: AbortSignal.timeout(waitMs) });
      const text = await res.text(); // broken off in the middle it is no answer at all
      let body = null; try { body = parse(text); } catch { /* status tells */ }
      if (!left || !tooBusy(res.status)) return { status: res.status, body };
    } catch (err) { if (!left) throw err; }
    await pause(againMs);
  }
};
export const stackGet = pageGet((url) => url.startsWith(STACK), 'the Stack Exchange API');
export const arxivGet = pageGet((url) => url.startsWith(ARXIV), "arXiv's interface for programs", { ...PAPER_POLICY, accept: 'application/atom+xml', parse: String });
export const threadGet = pageGet((url) => url.startsWith(ROWS), 'the open collection of discussions', THREAD_POLICY);

/** The GitHub API over fetch, without any account. */
export function githubGet(fetchImpl = (...a) => globalThis.fetch(...a)) {
  return async (url) => {
    if (!API.test(url)) throw new Error(`not an issue page: ${url}`);
    const res = await fetchImpl(url, { headers: { 'user-agent': 'research-client', accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(30_000) });
    const text = await res.text();
    let body = null; try { body = JSON.parse(text); } catch { /* status tells */ }
    return { status: res.status, link: res.headers.get('link'), remaining: Number(res.headers.get('x-ratelimit-remaining') ?? NaN), body };
  };
}
