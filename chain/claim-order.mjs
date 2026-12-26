#!/usr/bin/env node
/**
 * Prints the agents in the order faucet-claims.ps1 should claim, e.g. "scout scribe":
 * the one funded longest ago first (faucet-lib claimOrder; an IP gets three grants a day).
 * Reads only the claim log; no network, no keys.
 */
import fs from 'node:fs';
import path from 'node:path';
import { claimOrder } from './faucet-lib.mjs';

const DATA = process.env.FLOP_DATA_DIR || 'C:/TriAgent';
let jsonl = '';
try { jsonl = fs.readFileSync(path.join(DATA, 'data/local', 'flop-testnet-claim.jsonl'), 'utf8'); } catch { /* no claims yet */ }
console.log(claimOrder(jsonl).join(' '));
