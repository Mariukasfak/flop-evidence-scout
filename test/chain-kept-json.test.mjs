import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readKept, writeKept } from '../chain/kept-json.mjs';

test('kept state: a file cut off or gone is read from its copy, and the next write loses nothing', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kept-')); const f = path.join(dir, 's.json');
  try {
    assert.deepEqual(readKept(f), {}, 'nothing yet');
    writeKept(f, { a: { status: 'dear' }, b: { status: 'dear' } });
    assert.deepEqual(fs.readdirSync(dir).sort(), ['s.json', 's.json.bak'], 'nothing else is left behind');
    for (const broken of ['{"a": {"sta', '', 'null', '[]']) {
      fs.writeFileSync(f, broken);
      const s = readKept(f); assert.deepEqual(Object.keys(s), ['a', 'b'], JSON.stringify(broken));
    }
    fs.rmSync(f); const s = readKept(f); s.c = { status: 'closed' }; writeKept(f, s);
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(f, 'utf8'))), ['a', 'b', 'c']);
    fs.writeFileSync(`${f}.bak`, 'x'); assert.deepEqual(Object.keys(readKept(f)), ['a', 'b', 'c'], 'a broken copy does not matter');
    // A copy that cannot be written (here a folder stands in its place) does not stop the write of the file itself.
    fs.rmSync(`${f}.bak`); fs.mkdirSync(`${f}.bak`); writeKept(f, { d: { status: 'dear' } });
    assert.deepEqual(Object.keys(readKept(f)), ['d']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
