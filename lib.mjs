// Shared helpers for fmrotate: config/keys/state IO, window logic, pricing.
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// Config dir defaults to this file's directory; override with FMROTATE_DIR (used by tests).
export const DIR = process.env.FMROTATE_DIR || dirname(fileURLToPath(import.meta.url));
export const CONFIG_PATH = join(DIR, "config.json");
export const KEYS_PATH = join(DIR, "keys.json");
export const STATE_PATH = join(DIR, "state.json");
export const LOG_PATH = join(DIR, "relay.log");

export const HOUR_MS = 3600 * 1000;

export function readJSON(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

export function loadConfig() {
  return readJSON(CONFIG_PATH, {});
}

export function loadKeys() {
  const raw = readJSON(KEYS_PATH, []);
  // Normalize: ensure id (1-based by order if missing) and string key.
  return raw
    .filter((k) => k && k.key)
    .map((k, i) => ({ id: k.id ?? i + 1, key: String(k.key), label: k.label ?? "" }));
}

export function loadState() {
  const s = readJSON(STATE_PATH, { active_id: null, keys: {} });
  if (!s.keys) s.keys = {};
  return s;
}

// Atomic write: tmp file + rename (rename is atomic on the same filesystem).
export function saveState(state) {
  if ("active_index" in state) delete state.active_index; // drop legacy field; active_id is canonical
  const tmp = STATE_PATH + ".tmp";
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, STATE_PATH);
}

export function blankKeyState() {
  return {
    used_usd: 0,
    window_start_ts: null,
    exhausted: false,
    requests: 0,
    in_tok: 0,
    out_tok: 0,
    cache_w_tok: 0,
    cache_r_tok: 0,
    last_error: null,
    last_used_ts: null,
  };
}

export function ensureKeyState(state, id) {
  const k = String(id);
  if (!state.keys[k]) state.keys[k] = blankKeyState();
  return state.keys[k];
}

// Expire any key whose 5h window has fully elapsed → fresh budget. Returns true if anything changed.
export function resetExpired(state, config, now = Date.now()) {
  const windowMs = (config.window_hours ?? 5) * HOUR_MS;
  let changed = false;
  for (const k of Object.keys(state.keys)) {
    const ks = state.keys[k];
    if (ks.window_start_ts && now - ks.window_start_ts >= windowMs) {
      ks.used_usd = 0;
      ks.exhausted = false;
      ks.window_start_ts = null;
      ks.last_error = null;
      changed = true;
    }
  }
  return changed;
}

// First non-exhausted key in id order. Returns the key object {id,key,label} or null.
export function pickActive(keys, state, config, now = Date.now()) {
  resetExpired(state, config, now);
  for (const k of keys) {
    const ks = ensureKeyState(state, k.id);
    if (!ks.exhausted) return k;
  }
  return null;
}

// ms until the soonest key becomes available again (for Retry-After when all exhausted).
export function soonestResetMs(state, config, now = Date.now()) {
  const windowMs = (config.window_hours ?? 5) * HOUR_MS;
  let best = Infinity;
  for (const k of Object.keys(state.keys)) {
    const ks = state.keys[k];
    if (ks.window_start_ts) best = Math.min(best, ks.window_start_ts + windowMs - now);
  }
  return Number.isFinite(best) ? Math.max(0, best) : windowMs;
}

export function priceFor(model, config) {
  const m = String(model || "").toLowerCase();
  for (const p of config.pricing || []) {
    if (p.match && m.includes(p.match.toLowerCase())) return p;
  }
  return config.fallback_pricing || { input: 0, output: 0, cache_write: 0, cache_read: 0 };
}

// usage: {input, output, cache_write, cache_read} (token counts). Returns USD.
export function costOf(usage, price) {
  return (
    ((usage.input || 0) * (price.input || 0) +
      (usage.output || 0) * (price.output || 0) +
      (usage.cache_write || 0) * (price.cache_write || 0) +
      (usage.cache_read || 0) * (price.cache_read || 0)) /
    1e6
  );
}

export function maskKey(key) {
  if (!key) return "";
  return key.length <= 12 ? key.slice(0, 4) + "…" : key.slice(0, 8) + "…" + key.slice(-4);
}

export function fmtDuration(ms) {
  if (ms <= 0) return "now";
  const s = Math.round(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h${String(m).padStart(2, "0")}m`;
  if (m > 0) return `${m}m${String(s % 60).padStart(2, "0")}s`;
  return `${s}s`;
}
