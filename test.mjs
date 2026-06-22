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

// --- mock upstream: x-api-key containing "bad" → 402 credit error; else Anthropic-style SSE ---
const flakyHits = {};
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
    budget_usd: 10, threshold: 0.95, window_hours: 5, max_retries_per_request: 8,
    pricing: [{ match: "opus", input: 15, output: 75, cache_write: 18.75, cache_read: 1.5 }],
    fallback_pricing: { input: 15, output: 75, cache_write: 18.75, cache_read: 1.5 },
    exhaustion_rules: [{ status: 402 }, { status: 429 }, { body: "credit" }, { body: "insufficient" }],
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

  console.log(`\n──────── ${pass} passed, ${fail} failed ────────\n`);
  mock.close();
  process.exit(fail ? 1 : 0);
}
main();
