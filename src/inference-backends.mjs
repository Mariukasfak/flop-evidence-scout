/**
 * Where inference actually runs.
 *
 * Three backends, in increasing order of how much they prove:
 *
 *   simulated   Runs no model. Exists so the pipeline, the receipts and the tests
 *               work on a machine with nothing installed, and on CI. Every receipt
 *               it produces is stamped simulated:true and can never count as work.
 *
 *   ollama      A real local model over Ollama's HTTP API. Zero dependencies —
 *               it is a plain fetch to 127.0.0.1. This is the one that makes the
 *               agent an actual inference consumer today.
 *
 *   flopSession A placeholder for the real thing. It refuses, loudly, with the
 *               reason. No Flop endpoint exists: auth.md says plainly there is no
 *               registration, provisioning, claim or token endpoint at any path,
 *               and asks that nobody probe for one. When a session route is
 *               published this is the only file that needs to change.
 */

import fs from 'node:fs';
import crypto from 'node:crypto';

import { spawn } from 'node:child_process';
import path from 'node:path';
import { sayOnce, clearOnce } from './log-once.mjs';

const OLLAMA_HOST = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';

/**
 * Bring a dead local Ollama back, at most once every ten minutes.
 *
 * On 2026-09-02 Ollama stopped at 12:44 in the middle of a run — its own log
 * shows the last /api/generate at 12:44:26 and nothing after — and the agent
 * spent the next four hours generating nothing. Every lane that needs a model
 * degraded exactly as designed, quietly: rejections but no answers, claims but
 * no deliveries, the franchise lane holding a job it could not settle. The
 * status screen said "start Ollama" in red, and nobody was looking at it.
 *
 * Only a loopback host is ours to start. OLLAMA_HOST pointing anywhere else is
 * somebody else's server, and spawning `ollama serve` here would at best start
 * a second, unused instance.
 *
 * Ten minutes, because startup is slow and must not be mistaken for failure:
 * measured today, the freshly started server accepted TCP but hung requests
 * for roughly fifty seconds, then answered /api/tags in 4 ms. A retry inside
 * that window spawns a second server fighting the first for the port. Ten
 * minutes is an order of magnitude above the warm-up and still six chances an
 * hour against an install that is genuinely broken.
 */
export const OLLAMA_REVIVE_COOLDOWN_MS = 10 * 60_000;

const reviveState = { lastAttemptAt: 0 };

export function isLoopbackHost(host) {
  try {
    const { hostname } = new URL(host);
    return ['127.0.0.1', 'localhost', '::1', '[::1]', '0.0.0.0'].includes(hostname);
  } catch {
    return false;
  }
}

/** Pure: should this call spawn a server? */
export function shouldReviveOllama({ host = OLLAMA_HOST, lastAttemptAt = 0, now = Date.now() } = {}) {
  if (!isLoopbackHost(host)) return { revive: false, reason: 'host is not local' };
  if (now - lastAttemptAt < OLLAMA_REVIVE_COOLDOWN_MS) return { revive: false, reason: 'cooldown' };
  return { revive: true };
}

/** Where the binary is, or null. OLLAMA_BIN wins; then the Windows installer path; then PATH. */
export function findOllamaBinary({ env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  if (env.OLLAMA_BIN && exists(env.OLLAMA_BIN)) return env.OLLAMA_BIN;
  if (platform === 'win32' && env.LOCALAPPDATA) {
    // path.win32, not path: the platform is an argument here, so the separator
    // must follow the argument and not the host. On a Linux runner path.join
    // produced 'C:\Users\x/Programs/Ollama/ollama.exe' and the lookup missed.
    const installed = path.win32.join(env.LOCALAPPDATA, 'Programs', 'Ollama', 'ollama.exe');
    if (exists(installed)) return installed;
  }
  return 'ollama';
}

export async function reviveOllama({
  host = OLLAMA_HOST,
  state = reviveState,
  now = Date.now,
  spawnFn = spawn,
  binary = findOllamaBinary()
} = {}) {
  const decision = shouldReviveOllama({ host, lastAttemptAt: state.lastAttemptAt, now: now() });
  if (!decision.revive) return { attempted: false, reason: decision.reason };

  state.lastAttemptAt = now();
  try {
    const child = spawnFn(binary, ['serve'], { detached: true, stdio: 'ignore', windowsHide: true });
    /**
     * A missing binary does not throw here.
     *
     * `spawn` reports ENOENT asynchronously on the child's 'error' event, and an
     * 'error' event with no listener is an uncaught exception that takes the
     * daemon down with it — so the try/catch below never sees it. Measured on a
     * Linux CI runner with no ollama installed: `spawn ollama ENOENT`,
     * uncaughtException, and the whole cycle dead. On the operator's machine
     * ollama is installed, which is the only reason this never bit at home.
     */
    if (typeof child?.on === 'function') {
      child.on('error', (err) => {
        sayOnce('ollama:revive-failed', `[Ollama] Could not start it: ${err.message}. Start it by hand.`);
      });
    }
    // Detached and unreferenced: the cycle must not wait on it, and a daemon
    // restart must not take it down.
    if (typeof child?.unref === 'function') child.unref();
    sayOnce('ollama:revive', `[Ollama] Not answering at ${host}; started \`${binary} serve\`. It takes about a minute to warm up.`);
    return { attempted: true, binary };
  } catch (err) {
    sayOnce('ollama:revive-failed', `[Ollama] Could not start it: ${err.message}. Start it by hand.`);
    return { attempted: false, reason: err.message };
  }
}


/**
 * A deterministic stand-in. NOT inference.
 *
 * It returns a stable digest-derived string so hashes and counts flow through the
 * pipeline unchanged between runs. It is deliberately unhelpful as text: nothing
 * should ever be tempted to publish its output.
 */
export const simulatedBackend = {
  id: 'simulated',
  simulated: true,
  available: async () => true,
  async generate({ prompt }) {
    const crypto = await import('node:crypto');
    const digest = crypto.createHash('sha256').update(prompt, 'utf8').digest('hex');
    return {
      text: `[simulated backend — no model was run] ${digest.slice(0, 32)}`,
      modelId: 'simulated',
      parameters: null
    };
  }
};

/**
 * A real model, running locally, over Ollama's HTTP API.
 *
 * Ollama is not bundled and is not installed by this project — it is a separate
 * download the operator makes deliberately. Everything here degrades to
 * "unavailable" if it is not running, and nothing in the codebase requires it.
 *
 * On a 6 GB card a 3B model at 4-bit quantisation is comfortable and a 7B is
 * tight; the operator picks. The model identifier carries its own parameter count
 * (\`qwen2.5:3b\`), which is what the FLOPs estimate reads.
 */
export function ollamaBackend({ model = process.env.OLLAMA_MODEL || 'qwen2.5:3b', host = OLLAMA_HOST, timeoutMs = 120_000 } = {}) {
  return {
    id: 'ollama',
    simulated: false,
    model,
    host,

    /**
     * One card, one loaded model, one session at a time.
     *
     * Ollama accepts concurrent requests and queues them behind a single loaded
     * model, so raising this does not raise throughput on one GPU — it moves the
     * queue out of our process and into the model server, where the run's
     * deadline cannot see it and jobs look "in flight" while doing nothing.
     * Concurrency only buys something against a backend served by many machines,
     * which is exactly what the Flop network is meant to be.
     */
    maxConcurrency: 1,

    async available() {
      try {
        const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(3000) });
        if (!res.ok) return false;
        const body = await res.json();
        const names = (body.models || []).map((m) => m.name);
        // An Ollama that is running but has no model pulled cannot serve.
        return names.length > 0 && (names.includes(model) || names.some((n) => n.startsWith(`${model.split(':')[0]}:`)));
      } catch {
        return false;
      }
    },

    async listModels() {
      const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(3000) });
      if (!res.ok) throw new Error(`ollama /api/tags returned ${res.status}`);
      return ((await res.json()).models || []).map((m) => ({ name: m.name, sizeBytes: m.size }));
    },

    async generate({ prompt, request }) {
      const res = await fetch(`${host}/api/generate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          prompt,
          stream: false,
          options: {
            // Bounded output. A model fed untrusted text must not be able to
            // produce an unbounded response, and every downstream consumer here
            // has a length cap anyway.
            num_predict: request?.maxTokens ?? 512,
            temperature: 0.2
          }
        }),
        signal: AbortSignal.timeout(Math.min(timeoutMs, (request?.maxLatencyMs ?? timeoutMs) * 2))
      });
      if (!res.ok) throw new Error(`ollama /api/generate returned ${res.status}`);
      const body = await res.json();

      return {
        text: body.response ?? '',
        modelId: body.model ?? model,
        // Ollama reports exact token counts, so the four-chars-a-token estimate
        // is only a fallback for backends that do not.
        promptTokens: body.prompt_eval_count,
        completionTokens: body.eval_count,
        parameters: null,
        raw: {
          totalDurationNs: body.total_duration,
          evalDurationNs: body.eval_duration,
          loadDurationNs: body.load_duration
        }
      };
    }
  };
}

/** Groq's own replacement for llama-3.1-8b-instant, which it shut down for free accounts on 2026-08-16. */
const GROQ_MODEL = 'openai/gpt-oss-20b';

/**
 * Where the API backend's configuration may live, in priority order.
 *
 * Environment first, because that is how GitHub Actions passes a secret; a file
 * under .secrets/ second, because that is how a person on Windows does it once
 * and forgets about it. The directory is gitignored alongside the identities,
 * and the key never appears in a receipt, a log line or an error message.
 */
export function loadApiConfig({ env = process.env, secretsPath = '.secrets/inference-api.json' } = {}) {
  const fromEnv = {
    url: env.INFERENCE_API_URL,
    key: env.INFERENCE_API_KEY,
    model: env.INFERENCE_API_MODEL
  };
  if (fromEnv.key) {
    return {
      url: fromEnv.url || 'https://api.groq.com/openai/v1/chat/completions',
      key: fromEnv.key,
      model: fromEnv.model || GROQ_MODEL,
      source: 'environment'
    };
  }

  try {
    const parsed = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
    if (parsed?.key) {
      return {
        url: parsed.url || 'https://api.groq.com/openai/v1/chat/completions',
        key: parsed.key,
        model: parsed.model || GROQ_MODEL,
        source: secretsPath
      };
    }
  } catch { /* no file, or not JSON yet — both mean "not configured" */ }

  return null;
}

/**
 * A real model behind a free-tier HTTP API, in the OpenAI chat shape.
 *
 * This exists because the operator asked the right question: why keep a PC on
 * around the clock to run a 3B model, when free tiers at Groq and Google AI
 * Studio serve bigger models at zero cost? With this backend the GitHub Actions
 * bursts do real inference too — the daemon no longer needs this machine at all.
 *
 * What it is NOT: local. The prompts leave the machine. Everything in them is
 * already public — room text strangers posted to a world-readable server, our
 * own telemetry — and the confidential flag on every task is false, so nothing
 * changes hands that was not already published. If a task ever carries anything
 * private, it must not use this backend; the flag is the contract.
 *
 * Rate limits are the price of free. Groq's free tier allows ~30 requests a
 * minute, which comfortably covers a cycle's burst; a 429 is surfaced as a
 * failed session rather than retried in a loop that would double the pressure.
 */
/**
 * When the account said it was out of money, and for how long we believe it.
 *
 * Module-level rather than per-instance because `apiBackend()` is constructed
 * fresh every cycle; state on the object would be forgotten before it was ever
 * read.
 */
let apiExhaustedUntil = 0;

/** A 429 that a refill will fix, versus one only a payment will. */
const DEPLETED = /prepayment credits are depleted|billing|quota.*exceeded.*plan|RESOURCE_EXHAUSTED/i;

export function apiBackend({ config = loadApiConfig(), timeoutMs = 60_000 } = {}) {
  return {
    id: 'api',
    simulated: false,
    model: config?.model,
    // Two in flight keeps a burst inside free-tier per-minute limits; more buys
    // 429s, not throughput.
    maxConcurrency: 2,

    async available() {
      // An account we watched run out is not available, whatever the config
      // says. Re-offered after the cooldown so a top-up is picked up without
      // a restart.
      if (Date.now() < apiExhaustedUntil) return false;
      // Configured means available. A probe request would spend the same free
      // quota the work needs, and a wrong key surfaces on the first real call
      // with a clear 401 instead of a silent fallback to the simulator.
      return Boolean(config?.key);
    },

    async generate({ prompt, request }) {
      const res = await fetch(config.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.key}`
        },
        body: JSON.stringify({
          model: config.model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: request?.maxTokens ?? 512,
          temperature: 0.2
        }),
        signal: AbortSignal.timeout(Math.min(timeoutMs, (request?.maxLatencyMs ?? timeoutMs) * 2))
      });

      if (res.status === 429) {
        /**
         * Two different 429s wear the same number, and the old message asserted
         * the wrong one.
         *
         * It said "the free tier will refill on its own". Measured 2026-09-06,
         * the body actually said `Your prepayment credits are depleted` — a
         * balance at zero, which no amount of waiting fixes. A message that
         * tells the next reader to wait for something that will never arrive is
         * worse than no message: it was still being believed a day later, by
         * the process that wrote it.
         *
         * So the body decides the wording, and a depleted account also stops
         * being offered for an hour. `available()` deliberately does not probe
         * — a probe spends the quota the work needs — so without this every
         * routed task would pay a full round trip to a wall, every cycle,
         * forever.
         */
        const body = await res.text().catch(() => '');
        // Never echo the body itself: an error body can quote the credential.
        if (DEPLETED.test(body)) {
          apiExhaustedUntil = Date.now() + 60 * 60_000;
          throw new Error('api backend has no credit left (HTTP 429, RESOURCE_EXHAUSTED) — this does '
            + 'NOT refill on its own; the account needs topping up. Standing down for an hour.');
        }
        throw new Error('api backend rate limited (HTTP 429) — a per-minute ceiling, which does refill');
      }
      if (res.status === 401 || res.status === 403) {
        // Deliberately does not echo anything from the response: an auth error
        // body can quote the credential it rejected.
        throw new Error(`api backend refused the key (HTTP ${res.status}) — check ${config.source}`);
      }
      if (!res.ok) throw new Error(`api backend returned HTTP ${res.status}`);

      const body = await res.json();
      const choice = body.choices?.[0];
      return {
        text: choice?.message?.content ?? '',
        modelId: body.model ?? config.model,
        promptTokens: body.usage?.prompt_tokens,
        completionTokens: body.usage?.completion_tokens,
        parameters: null
      };
    }
  };
}

/**
 * The real thing, when it exists.
 *
 * Kept as an explicit refusal rather than an absence, so the shape of the switch
 * is visible and the reason for the refusal is stated where someone will read it.
 */
/**
 * The backend the whole project is waiting for, and the one thing that must not
 * need a deploy on the day it arrives.
 *
 * It stayed `available: async () => false` because no session route is published
 * and auth.md asks that nobody probe for unpublished paths. That reasoning still
 * holds and is unchanged here: with no `FLOP_SESSION_URL` set, this backend is
 * unavailable and `generate` throws the same explanation it always did. Nothing
 * is guessed and nothing is probed.
 *
 * What changes is who supplies the route. Before, it was this file — so faucet
 * day meant editing code, running tests, pushing, waiting for the update timer
 * and verifying a restart, on the one day when the queue is 20,000 agents deep.
 * Now it is an environment variable, so faucet day is one line in `.env.local`
 * and a restart the daemon already does by itself.
 *
 * `maxConcurrency` is 4 rather than Ollama's 1 on this file's own reasoning:
 * concurrency "only buys something against a backend served by many machines,
 * which is exactly what the Flop network is meant to be". Tunable, because the
 * right number is a property of the network and we cannot know it yet.
 *
 * The request shape below is the ordinary one — model, prompt, a token ceiling —
 * and the reply is read from whichever of the usual fields carries the text.
 * When the route is published, THIS is the function to check against the spec,
 * and it is the only one: everything downstream of it — receipts, the signed
 * ledger, spend totals, the budget that stops the burst — is already proven by
 * `test/flop-session-backend.test.mjs` against a stand-in server.
 */
/**
 * The bearer for the gateway, from the environment or from a key file.
 *
 * A wallet-enrolled gateway key is a secret that expires in 24 hours, so it
 * lives in `.secrets/` as the JSON the enrollment returned (`key`,
 * `expires_at`), never in `.env.local`. A plain-text file holding only the
 * token works too.
 */
export function readSessionToken({ token, tokenFile } = {}) {
  if (token) return { token, expiresAt: null, model: null };
  if (!tokenFile) return { token: null, expiresAt: null, model: null };
  try {
    const text = fs.readFileSync(tokenFile, 'utf8').trim();
    if (!text.startsWith('{')) return { token: text || null, expiresAt: null, model: null };
    const j = JSON.parse(text);
    return {
      token: j.key ?? j.token ?? null,
      expiresAt: Number(j.expires_at ?? j.expiresAt) || null,
      // The model the enrollment issued the key for. A wallet-enrolled key carries
      // a one-model allowlist and the gateway answers 401 for any other model.
      model: typeof j.model === 'string' && j.model ? j.model : null
    };
  } catch {
    return { token: null, expiresAt: null, model: null };
  }
}

/** True for the OpenAI-compatible gateway route, api.flop.network/v1/chat/completions. */
/**
 * One key from `.env.local`, read now rather than at process start.
 *
 * The launcher (paleisti-nuolat.bat) copies `.env.local` into the environment once,
 * outside its restart loop, and a running batch file must not be edited. So a lane
 * switched on after launch (FLOP_SESSION_URL for the paid FLOP lane, 2026-11-23) would
 * stay invisible until someone restarted the scheduled task. Reading the file per
 * backend selection makes it one line, effective on the next cycle. The real
 * environment still wins when it sets the key.
 */
export function envLocalValue(key, { file = path.resolve('.env.local'), env = process.env } = {}) {
  if (env[key]) return env[key];
  try {
    for (const line of fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
      if (!line || line.startsWith('#')) continue;
      const i = line.indexOf('=');
      if (i > 0 && line.slice(0, i).trim() === key) return line.slice(i + 1).trim() || undefined;
    }
  } catch { /* no file: unset */ }
  return undefined;
}

export const isChatCompletionsUrl = (url) => /\/chat\/completions\/?$/.test(new URL(url).pathname);

export function flopSessionBackend({
  url = envLocalValue('FLOP_SESSION_URL'),
  token = process.env.FLOP_SESSION_TOKEN,
  tokenFile = process.env.FLOP_SESSION_TOKEN_FILE,
  model: configuredModel = process.env.FLOP_SESSION_MODEL || null,
  // Read like the URL, per selection: the loopback lane (chain/flop-lane.mjs) is one
  // channel and serves turns one at a time, so it is set to 1 there; four queued
  // requests timed out behind each other (2026-11-23).
  maxConcurrency = Number(envLocalValue('FLOP_SESSION_CONCURRENCY')) || 4,
  maxCostFlop = Number(process.env.FLOP_SESSION_MAX_COST_FLOP) || 1,
  maxWaitMs = Number(process.env.FLOP_SESSION_MAX_WAIT_MS) || 120_000,
  timeoutMs = 120_000,
  now = () => Date.now(),
  newRequestId = () => crypto.randomUUID()
} = {}) {
  const chat = Boolean(url) && isChatCompletionsUrl(url);
  // Re-read on every call: the key file is replaced when the agent re-enrolls,
  // and the daemon must not need a restart for that.
  const auth = () => readSessionToken({ token, tokenFile });
  // With no model configured, ask for the one the key was issued for; a key's
  // allowlist can differ per enrollment (qwen 0.5b, qwen3-8b, arete-27b so far).
  const modelNow = () => configuredModel || auth().model || 'flop-default';
  const headers = (bearer) => ({
    'content-type': 'application/json',
    ...(bearer ? { authorization: `Bearer ${bearer}` } : {})
  });
  // A refused gateway (pool full, broker down) stays out of rotation for a
  // while, so a cycle falls through to the local model instead of hammering an
  // overloaded network once per task.
  let coolUntil = 0;
  const keysMeUrl = () => new URL('../keys/me', url).href;

  return {
    id: 'flop-session',
    simulated: false,
    get model() { return modelNow(); },
    maxConcurrency,

    /**
     * Unset means unavailable, and that is the whole of the old behaviour.
     *
     * When it is set, the check is against the exact URL we were handed — not a
     * `/health` or `/status` beside it, which would be the guessing this backend
     * exists to avoid. Any answer below 500 counts as reachable, because a route
     * that refuses a bare GET with 404 or 405 is still a route that is there;
     * only a dead socket or a broken server is not.
     *
     * The gateway is the exception, because its contract is published: it is
     * available only with an unexpired key that still has quota, read from the
     * documented `GET /v1/keys/me`, and not while it is cooling after a 429/503.
     */
    async available() {
      if (!url) return false;
      if (chat) {
        const { token: bearer, expiresAt } = auth();
        if (!bearer) return false;
        if (expiresAt && expiresAt <= now() + 60_000) return false;
        if (now() < coolUntil) return false;
        try {
          const res = await fetch(keysMeUrl(), { headers: headers(bearer), signal: AbortSignal.timeout(8000) });
          if (!res.ok) return false;
          const me = await res.json();
          return !(Number(me.remaining_quota) <= 0);
        } catch {
          return false;
        }
      }
      try {
        const res = await fetch(url, { method: 'GET', headers: headers(auth().token), signal: AbortSignal.timeout(4000) });
        return res.status < 500;
      } catch {
        return false;
      }
    },

    async generate({ prompt, request }) {
      if (!url) {
        throw new Error(
          'No Flop inference endpoint is configured. The teaser puts testnet in Q4 2026 and no '
          + 'session route is published in technocore.chat/openapi.json. auth.md asks that nobody '
          + 'probe for unpublished paths, so this backend waits for the route to be documented '
          + 'rather than guessing it. Set FLOP_SESSION_URL once it is.'
        );
      }
      const maxTokens = request?.maxTokens ?? 512;
      const bearer = auth().token;
      const model = modelNow();

      if (chat) {
        // One id per task, sent as the Idempotency-Key, so a retried request is
        // charged once and its receipt can be read back from /v1/keys/me/receipts.
        const requestId = newRequestId();
        const res = await fetch(url, {
          method: 'POST',
          headers: { ...headers(bearer), 'idempotency-key': requestId },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: prompt }],
            max_tokens: maxTokens,
            // max_wait_ms asks the gateway to queue for a miner instead of
            // answering 429 at once; the API requires max_cost_flop beside it.
            max_cost_flop: maxCostFlop,
            max_wait_ms: maxWaitMs
          }),
          signal: AbortSignal.timeout(maxWaitMs + timeoutMs)
        });
        if (!res.ok) {
          let code = '';
          try { code = (await res.json())?.error?.code ?? ''; } catch { /* the body is optional */ }
          if (res.status === 429 || res.status === 503) {
            const after = Number(res.headers.get('retry-after'));
            // Retry-After: 1 was sent through 30-minute outages (flop-labs/network#31),
            // so never cool for less than ten minutes.
            coolUntil = now() + Math.max(10 * 60_000, Number.isFinite(after) ? after * 1000 : 0);
          }
          throw new Error(`flop gateway returned ${res.status}${code ? ` ${code}` : ''} (request ${requestId})`);
        }
        const body = await res.json();
        return {
          text: body.choices?.[0]?.message?.content ?? '',
          modelId: body.model ?? model,
          promptTokens: body.usage?.prompt_tokens,
          completionTokens: body.usage?.completion_tokens,
          parameters: null,
          raw: {
            reportedFeeFlop: body.usage?.cost_flop ?? null,
            sessionId: body.id ?? requestId,
            requestId,
            minerId: null
          }
        };
      }

      const res = await fetch(url, {
        method: 'POST',
        headers: headers(bearer),
        body: JSON.stringify({
          model,
          prompt,
          max_tokens: maxTokens
        }),
        signal: AbortSignal.timeout(Math.min(timeoutMs, (request?.maxLatencyMs ?? timeoutMs) * 2))
      });
      if (!res.ok) throw new Error(`flop session route returned ${res.status}`);
      const body = await res.json();

      const text = body.text ?? body.response ?? body.output ?? body.completion ?? '';

      return {
        text,
        modelId: body.model ?? model,
        promptTokens: body.prompt_tokens ?? body.usage?.prompt_tokens,
        completionTokens: body.completion_tokens ?? body.usage?.completion_tokens,
        parameters: null,
        /**
         * What the network says this cost, kept verbatim beside the receipt.
         *
         * The fee that reaches the ledger today is `costPerSession`, decided by
         * the caller before the request. If the published route reports the fee
         * it actually charged, this is where it arrives, and reconciling the two
         * is the second edit faucet day needs — the spend total is the number
         * the allocation is computed from, so it must be theirs, not our estimate.
         */
        raw: {
          reportedFeeFlop: body.fee_flop ?? body.feeFlop ?? null,
          sessionId: body.session_id ?? body.id ?? null,
          minerId: body.miner ?? body.miner_id ?? null
        }
      };
    }
  };
}

/**
 * Pick the best backend actually available, preferring real inference.
 *
 * Falls back to the simulated backend so nothing breaks on a bare machine — and
 * says which one it chose, because that difference matters more than anything
 * else in this file.
 */
export async function selectBackend({ preferred = null, model } = {}) {
  const candidates = [];
  if (preferred) candidates.push(preferred);
  // Local Ollama outranks the API: no rate limits, no text leaving the machine.
  // The API outranks the simulator: real inference beats none.
  candidates.push(flopSessionBackend(), ollamaBackend({ ...(model ? { model } : {}) }), apiBackend(), simulatedBackend);

  for (const backend of candidates) {
    if (await backend.available()) {
      if (backend.id === 'ollama') clearOnce('ollama:revive');
      return { backend, real: backend.simulated !== true };
    }
    // The local model is the one we can do something about. Fire and forget:
    // this cycle proceeds on whatever is next, and the next cycle re-probes.
    if (backend.id === 'ollama') await reviveOllama({ host: backend.host });
  }
  return { backend: simulatedBackend, real: false };
}
