// Integration test: runs the real relay against a mock upstream in a throwaway
// config dir (FMROTATE_DIR), exercising SSE accounting, reactive rotation,
// threshold rotation, all-exhausted 429, and window reset.
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const RELAY = join(HERE, "relay.mjs");
const MOCK_PORT = 9911;
const RELAY_PORT = 8911;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`  ✓ ${m}`); } else { fail++; console.log(`  ✗ ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- mock upstream, keyed by x-api-key substring (mirrors freemodel's real error shapes):
//   "flaky"     → 529 Overloaded twice, then succeed (transient)
//   "ratelimit" → 429 twice, then succeed (transient; NOT exhaustion)
//   "gate"      → 403 "restricted to the official Claude Code client" (request-level gate)
//   "bad"       → 402 out-of-credit / insufficient (genuine per-key exhaustion)
//   else        → Anthropic-style SSE 200
const flakyHits = {}, rlHits = {};
const mock = http.createServer((req, res) => {
  const key = req.headers["x-api-key"] || "";
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    if (key.includes("flaky")) {
      flakyHits[key] = (flakyHits[key] || 0) + 1;
      if (flakyHits[key] <= 2) { // 529 twice, then succeed
        res.writeHead(529, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
        return;
      }
    }
    if (key.includes("ratelimit")) {
      rlHits[key] = (rlHits[key] || 0) + 1;
      if (rlHits[key] <= 2) { // 429 twice, then succeed
        res.writeHead(429, { "content-type": "application/json", "retry-after": "0" });
        res.end(JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "Too many requests" } }));
        return;
      }
    }
    if (key.includes("gate")) { // request-level client gate — must NEVER bench a key
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "forbidden", message: "This service is restricted to the official Claude Code client." } }));
      return;
    }
    if (key.includes("bad")) {
      res.writeHead(402, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "insufficient_credit", message: "out of credit" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(`event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100,"cache_creation_input_tokens":0,"cache_read_input_tokens":0,"output_tokens":1}}}\n\n`);
    res.write(`event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"pong"}}\n\n`);
    res.write(`event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":20}}\n\n`);
    res.write(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
    res.end();
  });
});

function mkDir(keys, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "fmrotate-test-"));
  const cfg = {
    port: RELAY_PORT, host: "127.0.0.1", upstream: `http://127.0.0.1:${MOCK_PORT}`,
    budget_usd: 8, threshold: 0.95, window_hours: 5, max_retries_per_request: 8,
    // price_multiplier intentionally omitted → defaults to 1, so accounting math below is raw list price.
    transient_rules: [429, 502, 503, 529], transient_max_retries: 6, transient_backoff_ms: 600,
    max_bench_per_request: 2,
    pricing: [{ match: "opus", input: 15, output: 75, cache_write: 18.75, cache_read: 1.5 }],
    fallback_pricing: { input: 15, output: 75, cache_write: 18.75, cache_read: 1.5 },
    // Genuine per-key credit exhaustion (body substrings only — bare status codes removed).
    exhaustion_rules: [{ body: "credit" }, { body: "insufficient" }, { body: "balance" }],
    credit_empty_body_statuses: [401, 402],
    // Request-level gates that must be surfaced, never rotated on.
    gate_rules: [{ body: "official claude code client" }, { body: "restricted to the official" }, { body: "please upgrade" }],
    ...overrides,
  };
  writeFileSync(join(dir, "config.json"), JSON.stringify(cfg));
  writeFileSync(join(dir, "keys.json"), JSON.stringify(keys.map((k, i) => ({ id: i + 1, key: k, label: "" }))));
  writeFileSync(join(dir, "state.json"), JSON.stringify({ active_id: null, keys: {} }));
  return dir;
}

async function withRelay(dir, fn) {
  const proc = spawn(process.execPath, [RELAY], { env: { ...process.env, FMROTATE_DIR: dir }, stdio: "ignore" });
  try {
    for (let i = 0; i < 50; i++) { // wait for listen
      try { const r = await fetch(`http://127.0.0.1:${RELAY_PORT}/__fmrotate/status`); if (r.ok) break; } catch {}
      await sleep(100);
    }
    await fn();
  } finally { proc.kill("SIGKILL"); await sleep(150); }
}

const msg = (stream = true) => ({
  method: "POST", headers: { "content-type": "application/json", "x-api-key": "client-dummy" },
  body: JSON.stringify({ model: "claude-opus-4-8", max_tokens: 16, stream, messages: [{ role: "user", content: "hi" }] }),
});
const RELAY_URL = `http://127.0.0.1:${RELAY_PORT}`;
const status = async () => (await fetch(RELAY_URL + "/__fmrotate/status")).json();

async function main() {
  await new Promise((r) => mock.listen(MOCK_PORT, "127.0.0.1", r));

  console.log("\n[1] happy path: SSE passthrough + accounting");
  await withRelay(mkDir(["good1", "good2"]), async () => {
    const r = await fetch(RELAY_URL + "/v1/messages", msg(true));
    const text = await r.text();
    ok(r.status === 200, "200 from relay");
    ok(text.includes("message_start") && text.includes("message_stop"), "SSE streamed through intact");
    const s = await status();
    const k1 = s.keys.find((k) => k.id === 1);
    ok(Math.abs(k1.used_usd - 0.003) < 1e-6, `accounted $${k1.used_usd} (expected 0.003)`);
    ok(k1.out_tok === 20 && k1.in_tok === 100, `tokens in=${k1.in_tok} out=${k1.out_tok}`);
    ok(s.active_id === 1, "key#1 still active (not exhausted)");
  });

  console.log("\n[2] reactive rotation: bad key#1 → transparent retry on key#2");
  await withRelay(mkDir(["bad1", "good2"]), async () => {
    const r = await fetch(RELAY_URL + "/v1/messages", msg(true));
    const text = await r.text();
    ok(r.status === 200, "client sees 200 (no error surfaced)");
    ok(text.includes("message_stop"), "got good SSE from key#2");
    const s = await status();
    ok(s.keys.find((k) => k.id === 1).exhausted === true, "key#1 marked exhausted");
    ok(s.active_id === 2, "key#2 now active");
  });

  console.log("\n[3] threshold rotation: tiny budget flips active key after one request");
  await withRelay(mkDir(["good1", "good2"], { budget_usd: 0.001, threshold: 0.95 }), async () => {
    await fetch(RELAY_URL + "/v1/messages", msg(true)); // $0.003 > 0.00095 → exhaust key#1
    const s = await status();
    ok(s.keys.find((k) => k.id === 1).exhausted === true, "key#1 exhausted by accounting");
    ok(s.active_id === 2, "advanced to key#2");
  });

  console.log("\n[4] all exhausted → 429 + Retry-After");
  await withRelay(mkDir(["bad1", "bad2"]), async () => {
    const r = await fetch(RELAY_URL + "/v1/messages", msg(true));
    ok(r.status === 429, `429 returned (got ${r.status})`);
    ok(!!r.headers.get("retry-after"), "Retry-After header present");
  });

  console.log("\n[5] window reset: exhausted key auto-recovers after window elapses");
  // window_hours = 4s; tiny budget so one call exhausts; then wait > window; should route again.
  await withRelay(mkDir(["good1"], { budget_usd: 0.001, window_hours: 4 / 3600 }), async () => {
    await fetch(RELAY_URL + "/v1/messages", msg(true));
    let s = await status();
    ok(s.keys.find((k) => k.id === 1).exhausted === true, "key#1 exhausted");
    const r2 = await fetch(RELAY_URL + "/v1/messages", msg(true));
    ok(r2.status === 429, "while exhausted → 429");
    await sleep(4500); // wait out the 4s window
    const r3 = await fetch(RELAY_URL + "/v1/messages", msg(true));
    ok(r3.status === 200, "after window reset → 200 again");
  });

  console.log("\n[6] transient 529: back off and retry the SAME key (no rotation)");
  await withRelay(mkDir(["flaky1", "good2"], { transient_backoff_ms: 30, transient_max_retries: 6 }), async () => {
    const r = await fetch(RELAY_URL + "/v1/messages", msg(true));
    const text = await r.text();
    ok(r.status === 200, "eventually 200 after backing off through 529s");
    ok(text.includes("message_stop"), "got the good SSE from the same key");
    const s = await status();
    ok(s.active_id === 1, "stayed on key#1 (did NOT rotate on 529)");
    ok(s.keys.find((k) => k.id === 2).requests === 0, "key#2 was never touched");
  });

  // ── REGRESSION: the exact bug that nuked all 9 keys. A 403 client-gate is request-level;
  //    it must be surfaced to the client and bench ZERO keys (never cascade the pool). ──
  console.log("\n[7] gate: 403 client-gate is surfaced and benches ZERO keys");
  await withRelay(mkDir(["gate1", "good2"]), async () => {
    const r = await fetch(RELAY_URL + "/v1/messages", msg(true));
    const text = await r.text();
    ok(r.status === 403, `client sees the 403 gate (got ${r.status})`);
    ok(text.includes("official Claude Code client"), "gate error body surfaced to client");
    const s = await status();
    ok(s.keys.find((k) => k.id === 1).exhausted === false, "key#1 NOT marked exhausted");
    ok(s.keys.find((k) => k.id === 2).exhausted === false, "key#2 NOT marked exhausted");
    ok(s.keys.find((k) => k.id === 2).requests === 0, "key#2 never touched (no cascade)");
    ok(s.active_id === 1, "key#1 still active");
  });

  console.log("\n[8] bench cap: a credit-keyword error benches at most max_bench_per_request keys");
  await withRelay(mkDir(["bad1", "bad2", "bad3", "bad4", "bad5"], { max_bench_per_request: 2 }), async () => {
    const r = await fetch(RELAY_URL + "/v1/messages", msg(true));
    ok(r.status === 402, `surfaced the upstream error, not a pool-wide 429 (got ${r.status})`);
    const s = await status();
    const exhausted = s.keys.filter((k) => k.exhausted).length;
    ok(exhausted === 2, `exactly 2 keys benched (got ${exhausted}) — pool not nuked`);
    ok(s.keys.filter((k) => !k.exhausted).length === 3, "3 keys remain healthy");
  });

  console.log("\n[9] 429 rate-limit is transient: back off SAME key, no rotation, no bench");
  await withRelay(mkDir(["ratelimit1", "good2"], { transient_backoff_ms: 20 }), async () => {
    const r = await fetch(RELAY_URL + "/v1/messages", msg(true));
    const text = await r.text();
    ok(r.status === 200, `eventually 200 after backing off through 429s (got ${r.status})`);
    ok(text.includes("message_stop"), "got the good SSE from the same key");
    const s = await status();
    ok(s.keys.find((k) => k.id === 1).exhausted === false, "key#1 NOT exhausted by 429");
    ok(s.active_id === 1, "stayed on key#1 (did NOT rotate on 429)");
    ok(s.keys.find((k) => k.id === 2).requests === 0, "key#2 never touched");
  });

  console.log("\n[10] genuine multi-key exhaustion still rotates: bad1, bad2 → served by good3");
  await withRelay(mkDir(["bad1", "bad2", "good3"]), async () => {
    const r = await fetch(RELAY_URL + "/v1/messages", msg(true));
    const text = await r.text();
    ok(r.status === 200, `client served by a good key (got ${r.status})`);
    ok(text.includes("message_stop"), "good SSE from key#3");
    const s = await status();
    ok(s.keys.find((k) => k.id === 1).exhausted === true, "key#1 exhausted");
    ok(s.keys.find((k) => k.id === 2).exhausted === true, "key#2 exhausted");
    ok(s.active_id === 3, "advanced to key#3");
  });

  console.log(`\n──────── ${pass} passed, ${fail} failed ────────\n`);
  mock.close();
  process.exit(fail ? 1 : 0);
}
main();
