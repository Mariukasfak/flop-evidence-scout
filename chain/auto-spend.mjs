#!/usr/bin/env node
/**
 * Hourly unattended spend of the agents' faucet grants on FLOP Testnet (mini PC task
 * FLOP-auto-spend, C:/FlopChain/auto-spend.ps1, log C:/FlopChain/auto-spend.log).
 *
 *   node auto-spend.mjs [--agent scout|scribe] [--check]
 *
 * For each agent (Scribe, then Scout): when its free balance leaves at least 0.9 FLOP above
 * the 0.3 FLOP fee reserve and spend-lib's gate is clear (no session in flight, under two
 * failures a day, a pause after a failure), ask the tensormesh picker
 * (flop.tensormesh.app/api/pick, operator invites outside buyers in flop-labs/network#1884)
 * for its freest miner, check the answer (tensormesh edge, allowed model, min escrow, not a
 * miner that failed us in 24 h), and run one direct-session.mjs --scored session with
 * escrow = free - reserve, --max-tokens 384, lifetime 1200 s. direct-session.mjs logs the
 * result to data/local/flop-direct-sessions.jsonl, which is also the gate's memory.
 *
 * Testnet only: refuses unless the network file is testnet with the pinned genesis.
 * Never prints keys. --check reads balances and the picker and signs nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { networkConfig, connect, agentSigner, getJson, DATA, flop, opt } from './net.mjs';
import { readJournal, escrowMilli, spendGate, avoidMiners, checkPick, buildPrompt, SPEND_POLICY } from './spend-lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GENESIS = '0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800';
const PICK = 'https://flop.tensormesh.app/api/pick';
const MODELS = ['qwen/qwen3-8b', 'qwen/qwen3-14b'];
const args = process.argv.slice(2);
const check = args.includes('--check');
const only = opt(args, 'agent', null);
const agents = only ? [only] : ['scribe', 'scout'];
if (agents.some((a) => !['scout', 'scribe'].includes(a))) { console.log('agent must be scout or scribe'); process.exit(2); }

const cfg = networkConfig();
if (cfg.network !== 'testnet' || cfg.genesis !== GENESIS) { console.log(`network file is ${cfg.network} ${cfg.genesis?.slice(0, 10)}…, not the pinned testnet: set FLOP_NETWORK_FILE; nothing signed`); process.exit(2); }

const lockFile = path.join(DATA, 'data/local', 'auto-spend.lock');
try {
  const held = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  if (Date.now() - Date.parse(held.at) < 90 * 60_000) { console.log(`another spend run holds the lock since ${held.at} (pid ${held.pid}); nothing signed`); process.exit(0); }
} catch { /* no lock */ }
fs.mkdirSync(path.dirname(lockFile), { recursive: true });
fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
const journalPath = path.join(DATA, 'data/local', 'flop-direct-sessions.jsonl');
const journal = () => { try { return readJournal(fs.readFileSync(journalPath, 'utf8')); } catch { return []; } };

let exit = 0;
try {
  // Balances first, then let go of the RPC: each session opens its own connection.
  const free = {};
  const { api } = await connect(cfg);
  try {
    for (const a of agents) {
      const s = await agentSigner(a);
      free[a] = (await api.query.system.account(s.address)).data.free.toBigInt();
    }
  } finally { await api.disconnect(); }

  for (const a of agents) {
    const escrow = escrowMilli(free[a]);
    if (escrow === null) { console.log(`${a}: free ${flop(free[a])} FLOP, below 0.9 escrow + 0.3 reserve; nothing to spend`); continue; }
    const j = journal();
    const gate = spendGate(j, a);
    if (!gate.ok) { console.log(`${a}: free ${flop(free[a])} FLOP, not spending: ${gate.why}`); continue; }
    const avoid = avoidMiners(j);
    const why = [];
    const ask = async (models) => {
      for (const model of models) {
        try {
          const r = await getJson(`${PICK}?model=${encodeURIComponent(model)}&flop=${Number(escrow) / 1000}`, 20_000);
          const c = checkPick(r.body, escrow, avoid);
          if (r.status === 200 && c.ok) return r.body;
          why.push(`${model}: ${r.status} ${c.why}`);
        } catch (err) { why.push(`${model}: ${err.message}`); }
      }
      return null;
    };
    let pick = await ask(MODELS);
    // Raised fees swing within minutes (3.3x -> 5.4x in two minutes on 2026-12-02), and the miner
    // refuses after the open is signed. So the picker must allow the escrow twice in a row.
    if (pick && !check && Number(pick.fee_multiplier) > SPEND_POLICY.feeCalmMultiplier) {
      const first = Number(pick.fee_multiplier);
      await new Promise((r) => setTimeout(r, SPEND_POLICY.recheckMs));
      pick = await ask([pick.model]);
      if (!pick) why.unshift(`fees were ${first.toFixed(2)}x, second look ${SPEND_POLICY.recheckMs / 1000} s later refused`);
    }
    if (!pick) { console.log(`${a}: free ${flop(free[a])} FLOP, no usable miner (${why.join('; ')}); nothing signed`); continue; }
    console.log(`${a}: free ${flop(free[a])} FLOP -> escrow ${Number(escrow) / 1000} FLOP to ${pick.miner} ${pick.endpoint} ${pick.model}${check ? ' (check only, nothing signed)' : ''}`);
    if (check) continue;
    const r = spawnSync(process.execPath, [
      'direct-session.mjs', '--agent', a, '--miner', pick.miner, '--endpoint', pick.endpoint, '--model', pick.model,
      '--via', 'force', '--lifetime', '1200', '--escrow-milli', String(escrow), '--scored', '--max-tokens', '384',
      '--prompt', buildPrompt(j)
    ], { cwd: HERE, env: process.env, encoding: 'utf8', timeout: 35 * 60_000 });
    const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim().split(/\r?\n/);
    const tail = out.filter((l) => /settled|FAILED|causes|channel|free|minerPaid|channelId|settleTx|below/.test(l)).slice(0, 12);
    console.log(`${a}: direct-session exit ${r.status}${r.error ? ` (${r.error.message})` : ''}\n  ${tail.join('\n  ')}`);
    if (r.status !== 0) exit = 2;
  }
} catch (err) {
  console.log(`auto-spend stopped: ${err.message}`); exit = 2;
} finally {
  fs.rmSync(lockFile, { force: true });
}
process.exit(exit);
