// fmrotate relay — sits between Claude Code and cc.freemodel.dev.
// Injects the active freemodel key, accounts token usage per key, and rotates
// to the next key when one crosses the budget threshold OR returns an
// out-of-credit error (transparently retrying the request on the next key).
import http from "node:http";
import { appendFileSync } from "node:fs";
import {
  DIR, LOG_PATH,
  loadConfig, loadKeys, loadState, saveState,
  ensureKeyState, resetExpired, pickActive, soonestResetMs,
  priceFor, costOf, maskKey,
} from "./lib.mjs";

let config = loadConfig();
let keys = loadKeys();
const state = loadState(); // in-memory source of truth for this single process

// Hop-by-hop / auth headers we must not forward upstream.
const STRIP = new Set([
  "host", "connection", "content-length", "authorization", "x-api-key",
  "accept-encoding", "transfer-encoding", "keep-alive", "proxy-authorization",
  "te", "trailer", "upgrade",
]);

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  try { appendFileSync(LOG_PATH, line + "\n"); } catch {}
  console.log(line);
}

function persist() {
  state.active_id = (pickActive(keys, state, config) || {}).id ?? null;
  try { saveState(state); } catch (e) { log("WARN saveState failed:", e.message); }
}

function bodyMatches(rules, bodyText) {
  const body = (bodyText || "").toLowerCase();
  for (const rule of rules || []) {
    if (rule.body && body.includes(rule.body.toLowerCase())) return rule.body;
  }
  return null;
}

// Classify an upstream >=400 response so we rotate ONLY on genuine per-key credit
// exhaustion. The costly historical bug: a request-level gate (freemodel's "must be the
// official Claude Code client" / "please upgrade") is identical on EVERY key, so treating
// it as exhaustion cascade-nuked the whole pool in seconds. Kinds:
//   transient   — upstream busy / rate-limited (529/503/502/429). Back off, retry SAME key.
//   gate        — request-level rejection. Surface it; NEVER bench a key.
//   credit      — this key is genuinely out of credit. Bench it, rotate, retry next key.
//   passthrough — any other error (bad request, etc.). Forward untouched.
// Order matters: transient → gate → credit → passthrough (gate/credit phrase sets are disjoint).
function classifyError(status, bodyText) {
  const transient = new Set(config.transient_rules ?? [429, 502, 503, 529]);
  if (transient.has(status)) return { kind: "transient", why: `status ${status}` };

  const gate = bodyMatches(config.gate_rules, bodyText);
  if (gate) return { kind: "gate", why: `gate~"${gate}" (status ${status})` };

  const credit = bodyMatches(config.exhaustion_rules, bodyText);
  if (credit) return { kind: "credit", why: `credit~"${credit}" (status ${status})` };

  // freemodel sometimes returns a terse balance error: 401/402 with an empty body.
  const emptyStatuses = new Set(config.credit_empty_body_statuses ?? [401, 402]);
  if (emptyStatuses.has(status) && (bodyText || "").trim().length <= 2) {
    return { kind: "credit", why: `status ${status} (empty body → balance)` };
  }

  return { kind: "passthrough", why: `status ${status}` };
}

function markExhausted(key, reason) {
  const ks = ensureKeyState(state, key.id);
  ks.exhausted = true;
  ks.last_error = reason;
  if (!ks.window_start_ts) ks.window_start_ts = Date.now();
  log(`ROTATE key#${key.id} (${maskKey(key.key)}) exhausted: ${reason}`);
}

// Parse Anthropic usage from an SSE transcript (message_start has input/cache; message_delta has final output).
function usageFromSSE(text) {
  const u = { input: 0, output: 0, cache_write: 0, cache_read: 0 };
  let saw = false;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (!t.startsWith("data:")) continue;
    const payload = t.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    let j;
    try { j = JSON.parse(payload); } catch { continue; }
    if (j.type === "message_start" && j.message?.usage) {
      const mu = j.message.usage;
      u.input = mu.input_tokens || 0;
      u.cache_write = mu.cache_creation_input_tokens || 0;
      u.cache_read = mu.cache_read_input_tokens || 0;
      u.output = mu.output_tokens || 0;
      saw = true;
    } else if (j.type === "message_delta" && j.usage) {
      if (typeof j.usage.output_tokens === "number") u.output = j.usage.output_tokens;
      saw = true;
    }
  }
  return saw ? u : null;
}

function usageFromJSON(obj) {
  const mu = obj?.usage;
  if (!mu) return null;
  return {
    input: mu.input_tokens || 0,
    output: mu.output_tokens || 0,
    cache_write: mu.cache_creation_input_tokens || 0,
    cache_read: mu.cache_read_input_tokens || 0,
  };
}

function account(key, model, usage) {
  const ks = ensureKeyState(state, key.id);
  const price = priceFor(model, config);
  const cost = costOf(usage, price) * (config.price_multiplier ?? 1);
  if (!ks.window_start_ts) ks.window_start_ts = Date.now();
  ks.used_usd += cost;
  ks.requests += 1;
  ks.in_tok += usage.input || 0;
  ks.out_tok += usage.output || 0;
  ks.cache_w_tok += usage.cache_write || 0;
  ks.cache_r_tok += usage.cache_read || 0;
  ks.last_used_ts = Date.now();
  const limit = (config.budget_usd ?? 10) * (config.threshold ?? 0.95);
  if (ks.used_usd >= limit && !ks.exhausted) {
    ks.exhausted = true;
    log(`THRESHOLD key#${key.id} hit $${ks.used_usd.toFixed(3)} >= $${limit.toFixed(2)} — rotating`);
  }
  log(`acct key#${key.id} +$${cost.toFixed(4)} (in ${usage.input} out ${usage.output} cw ${usage.cache_write} cr ${usage.cache_read}) total $${ks.used_usd.toFixed(3)}`);
  persist();
}

function statusPayload() {
  resetExpired(state, config);
  const now = Date.now();
  const windowMs = (config.window_hours ?? 5) * 3600 * 1000;
  const active = pickActive(keys, state, config, now);
  return {
    active_id: active?.id ?? null,
    budget_usd: config.budget_usd,
    threshold: config.threshold,
    window_hours: config.window_hours,
    keys: keys.map((k) => {
      const ks = ensureKeyState(state, k.id);
      const resetsInMs = ks.window_start_ts ? Math.max(0, ks.window_start_ts + windowMs - now) : null;
      return {
        id: k.id, label: k.label, masked: maskKey(k.key),
        used_usd: +ks.used_usd.toFixed(4),
        pct: +((ks.used_usd / (config.budget_usd || 10)) * 100).toFixed(1),
        exhausted: ks.exhausted,
        active: active?.id === k.id,
        requests: ks.requests, in_tok: ks.in_tok, out_tok: ks.out_tok,
        resets_in_ms: resetsInMs,
        last_error: ks.last_error,
      };
    }),
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function handleControl(req, res, bodyBuf) {
  let cmd = {};
  try { cmd = JSON.parse(bodyBuf.toString() || "{}"); } catch {}
  if (cmd.action === "reload") {
    config = loadConfig();
    keys = loadKeys();
    for (const k of keys) ensureKeyState(state, k.id);
    persist();
    log("CONTROL reload: keys/config reloaded");
    return json(res, 200, { ok: true, keys: keys.length });
  }
  if (cmd.action === "reset") {
    const ids = cmd.id ? [String(cmd.id)] : keys.map((k) => String(k.id));
    for (const id of ids) {
      state.keys[id] = require_blank();
    }
    persist();
    log(`CONTROL reset: ${ids.join(",")}`);
    return json(res, 200, { ok: true, reset: ids });
  }
  return json(res, 400, { ok: false, error: "unknown action" });
}

// small helper kept local to avoid an extra import cycle
function require_blank() {
  return {
    used_usd: 0, window_start_ts: null, exhausted: false, requests: 0,
    in_tok: 0, out_tok: 0, cache_w_tok: 0, cache_r_tok: 0, last_error: null, last_used_ts: null,
  };
}

function json(res, code, obj) {
  const b = Buffer.from(JSON.stringify(obj, null, 2));
  res.writeHead(code, { "content-type": "application/json", "content-length": b.length });
  res.end(b);
}

// Forward an upstream error response verbatim to the client (drop encoding/length so we
// can resend the decoded body). Used for gate / passthrough / bench-cap surfacing.
function forwardError(res, upstream, status, text) {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const fwd = {};
  upstream.headers.forEach((v, k) => {
    const lk = k.toLowerCase();
    // We re-send a single decoded buffer with our own Content-Length, so drop the upstream
    // framing headers — leaving transfer-encoding alongside content-length is illegal HTTP.
    if (lk !== "content-encoding" && lk !== "content-length" && lk !== "transfer-encoding") fwd[k] = v;
  });
  const b = Buffer.from(text);
  fwd["content-length"] = b.length;
  res.writeHead(status, fwd);
  res.end(b);
}

// Retry-After may be seconds (number) or an HTTP date. Returns ms (0 if absent/unparseable).
function parseRetryAfterMs(h) {
  if (!h) return 0;
  const secs = Number(h);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const at = Date.parse(h);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// First non-exhausted key in id order, skipping ones we've given up on this request.
function pickActiveExcluding(excluded) {
  resetExpired(state, config);
  for (const k of keys) {
    if (excluded.has(k.id)) continue;
    if (!ensureKeyState(state, k.id).exhausted) return k;
  }
  return null;
}

async function proxy(req, res, bodyBuf) {
  // Extract model for pricing (best-effort).
  let model = "";
  try { model = JSON.parse(bodyBuf.toString()).model || ""; } catch {}

  // Transient overload/rate-limit (529/503/502/429) and network blips are NOT key
  // exhaustion — they mean "upstream is busy, wait and retry", so we back off on the SAME
  // key rather than burning through keys. Bounded so a global outage can't hang forever.
  // (classifyError() reads config.transient_rules for the status set.)
  const maxTransient = config.transient_max_retries ?? 6;
  const baseBackoff = config.transient_backoff_ms ?? 600;

  // Anti-cascade guard: hard ceiling on how many keys ONE request may bench. Even if a
  // global error slips past gate_rules but matches a credit keyword, it can never nuke
  // the whole pool again — we stop and surface the error instead.
  const maxBench = config.max_bench_per_request ?? 2;
  let benched = 0;

  const triedKeys = new Set();   // keys retired (out of credit) for THIS request
  let totalTransient = 0;        // global transient-retry budget for THIS request
  let lastErrStatus = 529, lastErrText = "";

  // One AbortController for the whole request; client disconnect cancels the in-flight upstream call.
  const ac = new AbortController();
  req.on("close", () => ac.abort());

  let guard = (keys.length || 1) + maxTransient + 4;
  while (guard-- > 0) {
    const key = pickActiveExcluding(triedKeys);
    if (!key) {
      const retryMs = soonestResetMs(state, config);
      log(`ALL EXHAUSTED — 429, retry in ${Math.round(retryMs / 1000)}s`);
      res.writeHead(429, { "content-type": "application/json", "retry-after": String(Math.ceil(retryMs / 1000)) });
      res.end(JSON.stringify({ type: "error", error: { type: "fmrotate_all_keys_exhausted", message: `All ${keys.length} keys exhausted. Soonest reset in ${Math.round(retryMs / 1000)}s.` } }));
      return;
    }

    // Back off and retry the SAME key; returns false (and surfaces) once the budget is spent.
    // explicitMs (from a Retry-After header) sets a floor on the wait, capped at 15s.
    const backoffOrGiveUp = async (label, explicitMs = 0) => {
      ensureKeyState(state, key.id).last_error = "transient: " + label;
      totalTransient++;
      if (totalTransient <= maxTransient) {
        const expo = Math.min(baseBackoff * 2 ** (totalTransient - 1), 8000);
        const wait = Math.min(Math.max(expo, explicitMs), 15000);
        log(`TRANSIENT key#${key.id} ${label} — backoff ${wait}ms (${totalTransient}/${maxTransient})`);
        await sleep(wait);
        return true;
      }
      return false;
    };

    const headers = {};
    for (const [h, v] of Object.entries(req.headers)) {
      if (!STRIP.has(h.toLowerCase())) headers[h] = v;
    }
    headers["x-api-key"] = key.key;
    headers["authorization"] = "Bearer " + key.key;
    headers["accept-encoding"] = "identity"; // keep SSE/JSON parseable

    const url = config.upstream.replace(/\/$/, "") + req.url;

    let upstream;
    try {
      upstream = await fetch(url, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : bodyBuf,
        signal: ac.signal,
      });
    } catch (e) {
      if (ac.signal.aborted) { log(`client aborted key#${key.id}`); return; }
      lastErrStatus = 529; lastErrText = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "network: " + e.message } });
      if (await backoffOrGiveUp(`network ${e.message}`)) continue;
      break;
    }

    const status = upstream.status;
    const ctype = upstream.headers.get("content-type") || "";

    if (status >= 400) {
      const text = await upstream.text();
      lastErrStatus = status; lastErrText = text;
      const cls = classifyError(status, text);

      // 1) Transient (busy / rate-limited) → wait on the SAME key, honoring Retry-After.
      if (cls.kind === "transient") {
        const ra = parseRetryAfterMs(upstream.headers.get("retry-after"));
        if (await backoffOrGiveUp(cls.why, ra)) continue;
        break; // budget spent → surface below
      }

      // 2) Request-level gate (client version / "must be official Claude Code"). This is
      //    NOT per-key — every key returns the identical error — so rotating would
      //    cascade-nuke the whole pool. Surface it to the client; bench nothing.
      if (cls.kind === "gate") {
        log(`GATE key#${key.id} ${cls.why} — surfacing, NOT rotating: ${text.slice(0, 160)}`);
        forwardError(res, upstream, status, text);
        return;
      }

      // 3) Genuine per-key credit exhaustion → retire this key, rotate, retry next key.
      if (cls.kind === "credit") {
        if (benched >= maxBench) {
          log(`BENCH CAP ${benched}/${maxBench} — "${cls.why}" looks global, surfacing instead of nuking the pool: ${text.slice(0, 160)}`);
          forwardError(res, upstream, status, text);
          return;
        }
        markExhausted(key, `${cls.why} :: ${text.slice(0, 160)}`);
        persist();
        triedKeys.add(key.id);
        benched++;
        continue;
      }

      // 4) Passthrough (bad request, unknown error) → forward as-is.
      log(`passthrough error key#${key.id} status ${status}: ${text.slice(0, 160)}`);
      forwardError(res, upstream, status, text);
      return;
    }

    // Success — stream to client while teeing for usage accounting.
    const fwd = {};
    upstream.headers.forEach((v, k) => {
      const lk = k.toLowerCase();
      if (lk === "content-encoding" || lk === "content-length" || lk === "transfer-encoding") return;
      fwd[k] = v;
    });
    res.writeHead(status, fwd);

    const isSSE = ctype.includes("text/event-stream");
    let captured = "";
    const CAP = 512 * 1024; // only need the small usage lines; cap memory

    if (upstream.body) {
      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          res.write(Buffer.from(value));
          if (captured.length < CAP) captured += decoder.decode(value, { stream: true });
        }
      } catch (e) {
        log(`stream error key#${key.id}: ${e.message}`);
      }
    }
    res.end();

    const usage = isSSE ? usageFromSSE(captured) : usageFromJSON(safeJSON(captured));
    if (usage) account(key, model, usage);
    else {
      // freemodel's newer gate arrives as a 200 with the denial *in the body* (no usage
      // block). It's harmless to accounting (nothing is charged, no key is benched), but
      // log it clearly as a gate so it's not mistaken for a silent failure.
      const gate = bodyMatches(config.gate_rules, captured);
      if (gate) log(`GATE key#${key.id} 200-body gate~"${gate}" — served through, NOT rotating (no charge, no bench)`);
      else log(`no usage parsed key#${key.id} (status ${status}, ctype ${ctype})`);
    }
    return;
  }

  // Fell through: sustained transient overload. Surface the last upstream error so
  // the client (which has its own retry) can try again later.
  log(`giving up after ${totalTransient} transient retries — returning ${lastErrStatus}`);
  if (!res.headersSent) {
    const b = Buffer.from(lastErrText || JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Upstream overloaded; fmrotate backed off but capacity did not recover." } }));
    res.writeHead(lastErrStatus || 529, { "content-type": "application/json", "content-length": b.length });
    res.end(b);
  }
}

function safeJSON(t) { try { return JSON.parse(t); } catch { return null; } }

const server = http.createServer(async (req, res) => {
  try {
    if (req.url === "/__fmrotate/status") return json(res, 200, statusPayload());
    const bodyBuf = await readBody(req);
    if (req.url === "/__fmrotate/control") return handleControl(req, res, bodyBuf);
    return proxy(req, res, bodyBuf);
  } catch (e) {
    log("handler error:", e.stack || e.message);
    if (!res.headersSent) json(res, 500, { type: "error", error: { type: "fmrotate_internal", message: e.message } });
    else try { res.end(); } catch {}
  }
});

for (const k of keys) ensureKeyState(state, k.id);
persist();
const PORT = config.port ?? 8787;
const HOST = config.host ?? "127.0.0.1";
server.listen(PORT, HOST, () => log(`fmrotate relay listening on http://${HOST}:${PORT} → ${config.upstream} (${keys.length} keys)`));
