/**
 * A small state file that must not be lost: written beside itself and put in place whole, with a copy of the last good one.
 * flop-refund-state.json is the only place that remembers stuck channels older than 14 days (spend-lib refundCandidates):
 * a file cut off by a restart was read as {} and the next write kept one entry of all.
 */
import fs from 'node:fs';

const parse = (file) => { const v = JSON.parse(fs.readFileSync(file, 'utf8')); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('no object'); return v; };

/** The state, or its copy when the file is gone or broken; {} only when neither can be read. */
export function readKept(file) {
  for (const f of [file, `${file}.bak`]) try { return parse(f); } catch { /* the next one */ }
  return {};
}

// Flushed: after a power cut a renamed file may otherwise be there without its text.
const put = (file, text) => {
  const tmp = `${file}.tmp`; fs.writeFileSync(tmp, text, { flush: true });
  try { fs.renameSync(tmp, file); } catch {
    // Somebody else's look may hold the file on Windows: then it is written in place.
    fs.writeFileSync(file, text, { flush: true });
    try { fs.rmSync(tmp, { force: true }); } catch { /* the next write takes it over */ }
  }
};

/** Whole or not at all. The copy first: whatever breaks off, one of the two is whole. A copy that cannot be written stops nothing. */
export function writeKept(file, state) {
  const text = JSON.stringify(state, null, 1);
  try { put(`${file}.bak`, text); } catch { /* the file itself matters more */ }
  put(file, text);
}
