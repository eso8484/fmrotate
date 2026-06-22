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

function matchesExhaustion(status, bodyText) {
  const body = (bodyText || "").toLowerCase();
  for (const rule of config.exhaustion_rules || []) {
    if (rule.status && status === rule.status) return `status ${status}`;
    if (rule.body && body.includes(rule.body.toLowerCase())) return `body~"${rule.body}"`;
  }
  return null;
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

  // Transient overload (529/503/502) and network blips are NOT key exhaustion —
  // they mean "upstream is busy, wait and retry", so we back off on the SAME key
  // rather than burning through keys. Bounded so a global outage can't hang forever.
  const transientStatuses = new Set(config.transient_rules ?? [502, 503, 529]);
  const maxTransient = config.transient_max_retries ?? 6;
  const baseBackoff = config.transient_backoff_ms ?? 600;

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
    const backoffOrGiveUp = async (label) => {
      ensureKeyState(state, key.id).last_error = "transient: " + label;
      totalTransient++;
      if (totalTransient <= maxTransient) {
        const wait = Math.min(baseBackoff * 2 ** (totalTransient - 1), 8000);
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

      // 1) Transient overload/server hiccup → wait on the same key.
      if (transientStatuses.has(status)) {
        if (await backoffOrGiveUp(`status ${status}`)) continue;
        break; // budget spent → surface below
      }
      // 2) Credit / auth / quota exhaustion → retire this key, rotate.
      const reason = matchesExhaustion(status, text);
      if (reason) {
        markExhausted(key, `${reason} :: ${text.slice(0, 160)}`);
        persist();
        triedKeys.add(key.id);
        continue;
      }
      // 3) Genuine error (bad request, etc.) → forward as-is.
      log(`passthrough error key#${key.id} status ${status}: ${text.slice(0, 160)}`);
      const fwd = {};
      upstream.headers.forEach((v, k) => { const lk = k.toLowerCase(); if (lk !== "content-encoding" && lk !== "content-length") fwd[k] = v; });
      const b = Buffer.from(text);
      fwd["content-length"] = b.length;
      res.writeHead(status, fwd);
      res.end(b);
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
    else log(`no usage parsed key#${key.id} (status ${status}, ctype ${ctype})`);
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
