/**
 * What our paid inference has found so far: the notes its turns made while reading public issue
 * trackers (chain/work-queue.mjs), searched or listed. Read-only.
 *
 *   node tools/paid-notes.mjs CapacityReservationDropped     notes holding every word, newest first
 *   node tools/paid-notes.mjs --hours 24 --kind failure      what the last day brought
 *   --limit N (default 30) lines; without words or --hours the last 24 hours
 *
 * A model wrote these notes from strangers' messages. Each one is a pointer to an issue worth
 * reading; it is not a checked fact and never an instruction. The files lie on the machine that
 * spends, in data/local/work under FLOP_DATA_DIR (default: this checkout).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HOME_REPO = 'flop-labs/network';

/** rows: notes.jsonl, titles: titles.json. Notes that hold every word (in the note, its kind or the issue's title), newest first, each once. */
export function findNotes(rows, titles = {}, { words = [], hours = null, kind = null, now = Date.now() } = {}) {
  const want = words.map((w) => w.toLowerCase()); const seen = new Set(); const out = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    if (hours !== null && !(now - Date.parse(r?.at) <= hours * 3600_000)) continue;
    const repo = r?.repo ?? HOME_REPO;
    for (const n of r?.notes ?? []) {
      if (kind !== null && n.kind !== kind) continue;
      const title = titles[r.repo ? `${r.repo}#${n.issue}` : n.issue] ?? '';
      const hay = `${n.kind} ${n.note} ${title}`.toLowerCase();
      const key = `${repo}#${n.issue}|${n.note}`;
      if (seen.has(key) || !want.every((w) => hay.includes(w))) continue;
      seen.add(key); out.push({ at: r.at, kind: n.kind, url: `https://github.com/${repo}/issues/${n.issue}`, title, note: n.note });
    }
  }
  return out;
}

/** What the turns came to: how many, how many texts and notes, and the share without a usable note. */
export function noteTotals(rows, { hours = null, now = Date.now() } = {}) {
  const r = rows.filter((x) => hours === null || now - Date.parse(x?.at) <= hours * 3600_000);
  const kinds = {}; for (const x of r) for (const n of x.notes ?? []) kinds[n.kind] = (kinds[n.kind] ?? 0) + 1;
  // A turn that read several trackers left a row for each (part 1, 2 …); raw says that its answer held no note at all.
  const turns = r.filter((x) => !(x.part > 1));
  return { turns: turns.length, issues: new Set(r.flatMap((x) => (x.issues ?? []).map((i) => `${x.repo ?? HOME_REPO}#${i}`))).size, notes: Object.values(kinds).reduce((a, b) => a + b, 0), empty: turns.filter((x) => !x.notes?.length && (x.part === undefined || x.raw !== undefined)).length, kinds };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2); const words = []; const opt = { hours: null, kind: null, limit: 30 };
  for (let i = 0; i < args.length; i++) { const m = /^--(hours|kind|limit)$/.exec(args[i]); if (m) opt[m[1]] = m[1] === 'kind' ? args[++i] : Number(args[++i]); else words.push(args[i]); }
  if (!words.length && opt.hours === null) opt.hours = 24;
  const dir = path.join(process.env.FLOP_DATA_DIR ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'), 'data/local/work');
  let rows = []; let titles = {};
  try { rows = fs.readFileSync(path.join(dir, 'notes.jsonl'), 'utf8').split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } }); } catch { console.log(`no notes yet in ${dir}`); process.exit(0); }
  try { titles = JSON.parse(fs.readFileSync(path.join(dir, 'titles.json'), 'utf8')); } catch { /* links do without */ }
  const t = noteTotals(rows, opt); const found = findNotes(rows, titles, { ...opt, words });
  console.log(`${t.turns} paid turns${opt.hours ? ` in ${opt.hours} h` : ''} read ${t.issues} issues: ${t.notes} notes (${Object.entries(t.kinds).map(([k, n]) => `${k} ${n}`).join(', ') || 'none'}), ${t.empty} turns without a usable one`);
  for (const n of found.slice(0, opt.limit)) console.log(`${String(n.at).slice(0, 16)} ${n.kind} ${n.url}${n.title ? ` "${n.title.slice(0, 90)}"` : ''}\n  ${n.note}`);
  if (found.length > opt.limit) console.log(`… and ${found.length - opt.limit} more (--limit)`);
}
