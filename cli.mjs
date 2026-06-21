// fmrotate CLI — status / keys / add / rm / reset / import / logs
import { readFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import {
  KEYS_PATH, LOG_PATH, loadConfig, loadKeys, loadState,
  resetExpired, pickActive, maskKey, fmtDuration, ensureKeyState,
} from "./lib.mjs";

const config = loadConfig();
const base = `http://${config.host ?? "127.0.0.1"}:${config.port ?? 8787}`;
const [cmd, ...args] = process.argv.slice(2);

async function getStatus() {
  try {
    const r = await fetch(base + "/__fmrotate/status", { signal: AbortSignal.timeout(2000) });
    if (r.ok) return { live: true, data: await r.json() };
  } catch {}
  // Fallback: compute from disk (may be slightly stale).
  const keys = loadKeys(), state = loadState();
  resetExpired(state, config);
  const now = Date.now(), windowMs = (config.window_hours ?? 5) * 3600 * 1000;
  const active = pickActive(keys, state, config, now);
  return {
    live: false,
    data: {
      active_id: active?.id ?? null, budget_usd: config.budget_usd, threshold: config.threshold,
      keys: keys.map((k) => {
        const ks = ensureKeyState(state, k.id);
        return {
          id: k.id, label: k.label, masked: maskKey(k.key), used_usd: ks.used_usd,
          pct: (ks.used_usd / (config.budget_usd || 10)) * 100, exhausted: ks.exhausted,
          active: active?.id === k.id, requests: ks.requests, in_tok: ks.in_tok, out_tok: ks.out_tok,
          resets_in_ms: ks.window_start_ts ? Math.max(0, ks.window_start_ts + windowMs - now) : null,
          last_error: ks.last_error,
        };
      }),
    },
  };
}

async function control(action, extra = {}) {
  const r = await fetch(base + "/__fmrotate/control", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ action, ...extra }), signal: AbortSignal.timeout(2000),
  });
  return r.json();
}

function bar(pct) {
  const n = Math.max(0, Math.min(20, Math.round((pct / 100) * 20)));
  return "█".repeat(n) + "░".repeat(20 - n);
}

async function cmdStatus() {
  const { live, data } = await getStatus();
  const budget = data.budget_usd ?? 10;
  console.log(`\nfmrotate — ${live ? "● relay live" : "○ relay DOWN (disk view)"}  | budget $${budget}/key  threshold ${(data.threshold ?? 0.95) * 100}%  active: key#${data.active_id ?? "none"}\n`);
  console.log("  #  key            usage                          $used    resets-in  reqs   note");
  console.log("  ─────────────────────────────────────────────────────────────────────────────────────");
  for (const k of data.keys) {
    const mark = k.active ? "▶" : k.exhausted ? "✗" : " ";
    const pct = (k.pct ?? 0).toFixed(0).padStart(3);
    const reset = k.resets_in_ms == null ? "—" : fmtDuration(k.resets_in_ms);
    const note = k.exhausted ? (k.last_error ? "exhausted" : "exhausted") : "";
    console.log(
      ` ${mark}${String(k.id).padStart(2)}  ${k.masked.padEnd(14)} ${bar(k.pct ?? 0)} ${pct}%  $${(k.used_usd ?? 0).toFixed(2).padStart(6)}  ${reset.padStart(9)}  ${String(k.requests).padStart(4)}   ${note}`
    );
  }
  console.log("");
}

function cmdKeys() {
  const keys = loadKeys();
  console.log(`${keys.length} key(s) in ${KEYS_PATH}:`);
  for (const k of keys) console.log(`  #${k.id}  ${maskKey(k.key)}  ${k.label || ""}`);
}

function writeKeys(keys) {
  const norm = keys.map((k, i) => ({ id: i + 1, key: k.key, label: k.label || "" }));
  writeFileSync(KEYS_PATH, JSON.stringify(norm, null, 2) + "\n");
  chmodSync(KEYS_PATH, 0o600);
  return norm;
}

async function cmdAdd(key, ...label) {
  if (!key) return console.error("usage: fmrotate add <key> [label]");
  const keys = loadKeys();
  keys.push({ key, label: label.join(" ") });
  const norm = writeKeys(keys);
  console.log(`Added key#${norm.length} (${maskKey(key)}). Total ${norm.length}.`);
  await control("reload").then((r) => console.log("relay reloaded:", r.keys, "keys")).catch(() => console.log("(relay down — will load on next start)"));
}

async function cmdRm(id) {
  if (!id) return console.error("usage: fmrotate rm <id>");
  const keys = loadKeys().filter((k) => String(k.id) !== String(id));
  const norm = writeKeys(keys);
  console.log(`Removed key#${id}. Total ${norm.length}.`);
  await control("reload").catch(() => {});
}

async function cmdImport() {
  // Read keys from stdin, one per line (blank lines / # comments ignored).
  const data = readFileSync(0, "utf8");
  const lines = data.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  if (!lines.length) return console.error("no keys on stdin");
  const norm = writeKeys(lines.map((key, i) => ({ key, label: `key-${i + 1}` })));
  console.log(`Imported ${norm.length} key(s).`);
  for (const k of norm) console.log(`  #${k.id}  ${maskKey(k.key)}`);
  await control("reload").then((r) => console.log("relay reloaded.")).catch(() => console.log("(relay down — will load on next start)"));
}

async function cmdReset(id) {
  const r = await control("reset", id ? { id } : {}).catch(() => null);
  if (r) console.log("reset:", r.reset?.join(", ") || "all");
  else console.log("relay down — start it, then reset");
}

function cmdLogs() {
  if (!existsSync(LOG_PATH)) return console.log("(no log yet)");
  const lines = readFileSync(LOG_PATH, "utf8").trim().split("\n");
  console.log(lines.slice(-40).join("\n"));
}

const HELP = `fmrotate — freemodel key rotator
  status            live table of keys, usage %, resets
  keys              list configured keys (masked)
  add <key> [label] append a key
  rm <id>           remove a key by id
  import            read keys from stdin (one per line) → replaces pool
  reset [id]        clear usage for one key (or all)
  logs              tail the relay log`;

switch (cmd) {
  case "status": case undefined: await cmdStatus(); break;
  case "keys": cmdKeys(); break;
  case "add": await cmdAdd(...args); break;
  case "rm": await cmdRm(args[0]); break;
  case "import": await cmdImport(); break;
  case "reset": await cmdReset(args[0]); break;
  case "logs": cmdLogs(); break;
  default: console.log(HELP);
}
