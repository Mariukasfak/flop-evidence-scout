#!/usr/bin/env node
// Journal a settle the SDK lost, from the finalized chain (settle-find.mjs).
//
//   node settle-reconcile.mjs --agent scribe --channel 0x… [--write]
//
// Looks up the journal's 'failed' row for that channel, scans finalized blocks from 10 minutes
// before its start for the channel's terminal event and prints it. With --write and a
// cooperative Settled event, appends a 'settled' row (at = now, settledBlock = the event's block)
// carrying the failed row's route fields. Signs nothing. A channel already journaled as settled
// is left alone.
import fs from 'node:fs';
import path from 'node:path';
import { connect, networkConfig, DATA } from './net.mjs';
import { findTerminal, reconciledRow, blockBefore, withHistory } from './settle-find.mjs';

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const agent = opt('--agent');
const channel = String(opt('--channel') ?? '').toLowerCase();
if (!['scout', 'scribe'].includes(agent) || !/^0x[0-9a-f]{64}$/.test(channel)) { console.log('usage: --agent scout|scribe --channel 0x<64 hex> [--write]'); process.exit(2); }

const logPath = path.join(DATA, 'data/local/flop-direct-sessions.jsonl');
const rows = fs.readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const mine = rows.filter((r) => r.agent === agent);
if (mine.some((r) => r.event === 'settled' && String(r.channelId ?? '').toLowerCase() === channel)) { console.log('already journaled as settled; nothing to do'); process.exit(0); }
const fail = mine.find((r) => r.event === 'failed' && String(r.channelId ?? '').toLowerCase() === channel);
if (!fail) { console.log('no failed journal row for this channel'); process.exit(2); }
const start = mine.slice(0, mine.indexOf(fail)).reverse().find((r) => r.event === 'start');

const found = await withHistory(() => connect(networkConfig()), async (api) => {
  const from = await blockBefore(api, Date.parse((start ?? fail).at) - 10 * 60_000);
  return findTerminal(api, channel, from, { maxBlocks: 3000, waitMs: 0 });
});
console.log(JSON.stringify(found, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)));
let exit = 0;
if (!found || found.method !== 'Settled' || !found.cooperative) {
  console.log(`not a cooperative settle (${found?.method ?? 'no terminal event found'}); journal unchanged`);
  exit = 1;
} else if (args.includes('--write')) {
  const route = Object.fromEntries(['rpc', 'miner', 'model', 'maxFlop', 'via', 'endpoint', 'operator'].map((k) => [k, fail[k]]));
  const row = { at: new Date().toISOString(), agent, ...route, ...reconciledRow(found, { sdkError: fail.error, freeAfter: null }), freeAfter: fail.freeAfter ?? null, failedAt: fail.at };
  fs.appendFileSync(logPath, `${JSON.stringify(row)}\n`);
  console.log(`journaled: ${agent} settled ${channel.slice(0, 10)}… minerPaid ${row.minerPaid} block ${row.settledBlock}`);
} else console.log('cooperative settle found; pass --write to journal it');
process.exit(exit);
