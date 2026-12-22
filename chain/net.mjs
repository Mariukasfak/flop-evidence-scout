/**
 * Which FLOP network the chain scripts talk to, and the agent key that signs.
 *
 * One place decides the network so launch day is one file edit: `network.json`
 * next to the scripts (or FLOP_NETWORK_FILE) may set { faucet, rpc, indexer,
 * gateway }; env FLOP_FAUCET / FLOP_RPC / FLOP_INDEXER_URL / FLOP_GATEWAY win over
 * it; devnet is the fallback. The faucet's /chain names the RPC and genesis, and
 * connect() refuses an RPC whose genesis differs from it.
 *
 * `genesis` (or FLOP_GENESIS) pins the chain: a faucet that serves another chain is
 * refused (testnet opened 2026-11-24 while faucet.flop.network still served devnet),
 * and with `rpc` set the scripts read the chain before any faucet exists.
 * network.testnet.json / network.devnet.json hold both; use-network.mjs switches.
 *
 * `transport` (or FLOP_RPC_TRANSPORT) is "https" where the RPC's sockets do not last (testnet,
 * steady-rpc.mjs), "ws" otherwise.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SteadyHttpProvider } from './steady-rpc.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// faucet.flop.network serves testnet since 2026-11-25 ~07:00 UTC; devnet moved to faucet.devnet.
const DEVNET = {
  faucet: 'https://faucet.devnet.flop.network',
  rpc: 'wss://rpc.devnet.flop.network',
  indexer: 'https://explorer.devnet.flop.network',
  gateway: 'https://api.flop.network'
};

export const DATA = process.env.FLOP_DATA_DIR || 'C:/TriAgent';

function fileConfig() {
  const file = process.env.FLOP_NETWORK_FILE || path.join(HERE, 'network.json');
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
}

/** Origins with env > network.json > devnet. `rpc` stays null when only the faucet should name it. */
export function networkConfig() {
  const f = fileConfig();
  const faucet = process.env.FLOP_FAUCET || f.faucet || DEVNET.faucet;
  const onDevnet = faucet === DEVNET.faucet;
  return {
    faucet,
    rpc: process.env.FLOP_RPC || f.rpc || (onDevnet ? DEVNET.rpc : null),
    indexer: process.env.FLOP_INDEXER_URL || f.indexer || (onDevnet ? DEVNET.indexer : null),
    gateway: process.env.FLOP_GATEWAY || f.gateway || DEVNET.gateway,
    transport: (process.env.FLOP_RPC_TRANSPORT || f.transport) === 'https' ? 'https' : 'ws',
    genesis: (process.env.FLOP_GENESIS || f.genesis || '').toLowerCase() || null,
    network: f.network ?? (onDevnet ? 'devnet' : null)
  };
}

export async function getJson(url, ms = 30_000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  return { status: res.status, body };
}

/**
 * Which chain to trust, from the faucet's /chain answer (or its failure) and the pin.
 * A faucet on another chain than the pin is refused. Without a faucet answer the pin
 * with an rpc stands in ({ faucetLive: false }); without a pin the faucet must answer.
 */
export function resolveChainInfo(cfg, { status = null, body = null, error = null } = {}) {
  const answered = !error && status === 200 && body?.genesisHash;
  if (answered) {
    const g = String(body.genesisHash).toLowerCase();
    if (cfg.genesis && g !== cfg.genesis) throw new Error(`faucet ${cfg.faucet} serves ${body.chain ?? body.network ?? 'another chain'} (genesis ${g.slice(0, 12)}…), not the pinned ${cfg.genesis.slice(0, 12)}…`);
    return { ...body, genesisHash: g, faucetLive: true };
  }
  const why = error ? `faucet ${cfg.faucet}/chain failed: ${error}` : `faucet ${cfg.faucet}/chain answered ${status}`;
  if (cfg.genesis && cfg.rpc) return { chain: null, network: cfg.network ?? null, genesisHash: cfg.genesis, rpc: cfg.rpc, faucetLive: false, faucetError: why };
  throw new Error(why);
}

/** The faucet's view of its chain, checked against the pin; the pin alone when no faucet answers. */
export async function chainInfo(cfg = networkConfig()) {
  let r;
  try { r = await getJson(`${cfg.faucet}/chain`, 15_000); } catch (err) { r = { error: err?.cause?.code || err?.message || String(err) }; }
  return resolveChainInfo(cfg, r);
}

/**
 * May a JSON-RPC call that failed on a dropped socket be sent again after the reconnect?
 * Never sent ("WebSocket is not connected"): always. In flight when the socket closed
 * ("disconnected from ..."): only calls that change nothing, never author_* (a submission
 * may already be in the pool, and resending it signs nothing new but can double-report).
 */
export function retryableRpc(method, message) {
  const msg = String(message ?? '');
  if (/WebSocket is not connected/.test(msg)) return true;
  if (/disconnected from /.test(msg)) return !/^author_/.test(String(method));
  return false;
}

/**
 * A WsProvider that rides out the public RPC's dropped sockets. 2026-12-13: from the mini PC
 * wss://testnet.flop.network closed the socket (1006) every 1-4 minutes; WsProvider reconnects
 * in 2.5 s and resubscribes, but any call made in that gap threw "WebSocket is not connected",
 * which broke the SDK's direct sessions mid-way and left force opens PendingAck with escrow locked.
 */
export function patientProviderClass(WsProvider, { waitMs = 60_000, tries = 4 } = {}) {
  return class PatientWsProvider extends WsProvider {
    async send(method, params, isCacheable, subscription) {
      for (let i = 0; ; i++) {
        for (const until = Date.now() + waitMs; !this.isConnected && Date.now() < until;) await new Promise((r) => setTimeout(r, 200));
        try { return await super.send(method, params, isCacheable, subscription); } catch (err) {
          if (i + 1 >= tries || !retryableRpc(method, err?.message)) throw err;
        }
      }
    }
  };
}

/** Which transport the i-th try to connect uses: https first where it is configured, the socket when that fails. */
export const transportFor = (cfg, i) => (cfg.transport === 'https' && i < 5 ? 'https' : 'ws');

/** Connect to the network's RPC and refuse a genesis that differs from the faucet's. */
export async function connect(cfg = networkConfig()) {
  const { ApiPromise, WsProvider: BaseWsProvider } = await import('@polkadot/api');
  const WsProvider = patientProviderClass(BaseWsProvider);
  const info = await chainInfo(cfg);
  const rpc = cfg.rpc || info.rpc;
  if (!rpc) throw new Error('no RPC: set rpc in network.json or FLOP_RPC');
  // The public testnet RPC answers "Too many connections" now and then: a few spaced tries.
  let api;
  for (let i = 0; ; i++) {
    const provider = transportFor(cfg, i) === 'https' ? new SteadyHttpProvider(rpc, { patienceMs: 20_000 }) : new WsProvider(rpc);
    try {
      api = await ApiPromise.create({ provider, noInitWarn: true, throwOnConnect: true });
      // Short while the socket is still an alternative; a session under way waits out a longer pause.
      if (provider instanceof SteadyHttpProvider) provider.opts.patienceMs = 120_000;
      break;
    } catch (err) {
      await provider.disconnect().catch(() => {});
      if (i >= 9) throw new Error(`rpc ${rpc}: ${err?.message || 'connect failed'} (busy public RPC: 429 Too many connections; try again later)`);
      await new Promise((res) => setTimeout(res, Math.min(3000 * (i + 1), 15_000)));
    }
  }
  if (!info.chain) info.chain = (await api.rpc.system.chain()).toString();
  if (api.genesisHash.toHex() !== info.genesisHash) {
    const got = api.genesisHash.toHex();
    await api.disconnect();
    throw new Error(`genesis mismatch: rpc ${got} faucet ${info.genesisHash}`);
  }
  return { api, info, rpc, cfg };
}

/** The agent's SS58 address (no key material leaves this function). */
export function agentIdentity(agent = 'scout') {
  return JSON.parse(fs.readFileSync(path.join(DATA, '.secrets', `${agent}-identity.json`), 'utf8'));
}

/** Ed25519 signer from the agent's did:key identity. Never print what this returns. */
export async function agentSigner(agent = 'scout', ss58Format = 42) {
  const { Keyring } = await import('@polkadot/keyring');
  const { cryptoWaitReady } = await import('@polkadot/util-crypto');
  const id = agentIdentity(agent);
  const seed = Buffer.from(crypto.createPrivateKey(id.privateKeyPem).export({ format: 'jwk' }).d, 'base64url');
  await cryptoWaitReady();
  return new Keyring({ type: 'ed25519', ss58Format }).addFromSeed(seed);
}

/** Append one JSON line under DATA/data/local. */
export function logLine(file, entry) {
  const p = path.join(DATA, 'data/local', file);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.appendFileSync(p, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);
}

export const flop = (planck) => (planck === null || planck === undefined ? '-' : (Number(BigInt(planck) / 10n ** 12n) / 1e6).toFixed(6));

export const opt = (args, name, dflt) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : dflt; };
