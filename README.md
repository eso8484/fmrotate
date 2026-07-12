# fmrotate

**Automatic API-key rotation for Claude Code (and any Anthropic-compatible proxy).**

`fmrotate` is a tiny zero-dependency local relay that sits between Claude Code and an
upstream API (built for [freemodel.dev](https://freemodel.dev), which gives ~$8 of
credit per rolling 5-hour window per key). It watches how much credit each key has burned
and, when a key nears its limit, **transparently switches to the next key** — so your
session never stalls. Give it up to N keys; it cycles `1 → 2 → … → N → 1`, and each key
automatically becomes available again once its 5-hour window resets.

```
Claude Code ──HTTP(127.0.0.1:8787)──▶ fmrotate ──HTTPS──▶ cc.freemodel.dev
                                         │ injects the active key
                                         │ reads token usage from each response
                                         └ rotates at ~95% OR on an out-of-credit error
```

## Why a relay?

To rotate keys *transparently* you need to (a) see every request/response so you can
track usage, and (b) be able to swap the key and **replay a failed request** before the
client ever sees an error. A man-in-the-middle relay is the only place you can do both.
Claude Code is simply pointed at `http://127.0.0.1:8787` instead of the upstream.

## How it decides to rotate (hybrid)

1. **Proactive (accounting).** The relay parses the `usage` block out of each response
   (input/output/cache tokens), multiplies by a price table, and tracks `$ used` per key.
   At **95%** of the per-key budget (i.e. **$7.60** of $8) it marks the key spent and moves on.
2. **Reactive (backstop).** Every upstream `>=400` is **classified**, and only a genuine
   *per-key credit* failure rotates. This is what handles a key with **zero credit from the start**.

### Error classification (why it won't nuke your whole pool)

The relay never rotates on a bare status code. It sorts each error into one of four kinds:

| kind | example | action |
|---|---|---|
| **transient** | `529 Overloaded`, `503/502`, `429` rate-limit, network blip | back off and **retry the *same* key** (honors `Retry-After`); never benches a key |
| **gate** | `403 "restricted to the official Claude Code client"`, `"please upgrade your Claude Code client"` | **surface to the client, bench nothing** — see below |
| **credit** | `401 "Insufficient balance"`, body with `insufficient`/`credit`/`quota`/… (or an empty-body `401/402`) | mark this key spent, **rotate + retry** on the next key |
| **passthrough** | `400 bad request`, any other error | forward untouched |

**Why `gate` is a separate kind — and the bug it fixes.** freemodel sometimes rejects a
request based on the *client* (e.g. it wants the official Claude Code, or a newer version).
That `403` is identical on **every** key, so treating it as "this key is out of credit"
made fmrotate cascade through *all* keys in seconds and report "all keys exhausted" while
every balance was still full. Gates are now surfaced to you (so you can, e.g., update Claude
Code) and **never** mark a key. As a belt-and-suspenders guard, `max_bench_per_request`
caps how many keys any single request may bench (default **2**), so no one request can ever
retire the whole pool again.

Genuine errors (a malformed `400`, an upstream `5xx` outage) are passed straight through.

## Install

```bash
git clone https://github.com/eso8484/fmrotate.git
cd fmrotate
./install.sh                      # copies to ~/.config/fmrotate, installs systemd --user service
```

Add your keys (one per line):

```bash
printf '%s\n' fe_oa_KEY1 fe_oa_KEY2 fe_oa_KEY3 | fmrotate import
```

Point Claude Code at the relay — in `~/.claude/settings.json` (back it up first):

```json
{ "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787" } }
```

Restart Claude Code. Done.

## Usage

```bash
fmrotate status        # live table: which key is active, % used, when each resets
fmrotate keys          # list configured keys (masked)
fmrotate add <key>     # append a key (hot — no restart)
fmrotate rm <id>       # remove a key
fmrotate import        # replace the whole pool from stdin (one key per line)
fmrotate reset [id]    # clear usage for one key (or all)
fmrotate logs          # tail the relay log
```

```
fmrotate — ● relay live  | budget $10/key  threshold 95%  active: key#1

  #  key            usage                          $used    resets-in  reqs
 ▶ 1  fe_oa_af…f3a4  ██████░░░░░░░░░░░░░░  29%  $  2.93      4h06m    16
   2  fe_oa_48…9f73  ██████░░░░░░░░░░░░░░  29%  $  2.87      4h24m    16
   3  fe_oa_96…6db3  ░░░░░░░░░░░░░░░░░░░░   0%  $  0.00          —     0
```

## Configuration (`~/.config/fmrotate/config.json`)

| key | meaning |
|---|---|
| `port` / `host` | where the relay listens (default `127.0.0.1:8787`) |
| `upstream` | the real API base (default `https://cc.freemodel.dev`) |
| `budget_usd` | credit per key per window (default `8`) |
| `threshold` | rotate at this fraction of budget (default `0.95`) |
| `window_hours` | how long until a spent key resets (default `5`) |
| `pricing` / `fallback_pricing` | $ per 1M tokens, matched on the request `model` |
| `price_multiplier` | scales all prices — **calibration knob** (see below) |
| `transient_rules` | statuses meaning "busy/rate-limited, retry same key" (`429/502/503/529`) |
| `gate_rules` | body substrings for request-level client gates → **surfaced, never rotated on** |
| `exhaustion_rules` | body substrings that mean "this key is out of credit" → rotate |
| `credit_empty_body_statuses` | statuses (`401/402`) that mean credit-exhaustion when the body is empty |
| `max_bench_per_request` | max keys one request may retire — anti-cascade guard (default `2`) |

### ⚠️ Calibrate `price_multiplier` to your provider

The accounting is only as good as the price table. freemodel meters at roughly **0.30×**
Anthropic list price (it's promo credit), so this repo ships with `price_multiplier: 0.30`.
**Verify against your provider's dashboard:** if `fmrotate status` shows a key at, say,
$9 while the dashboard says $3, your multiplier is 3× too high — set it to `0.30×current`.
Getting this wrong doesn't break anything (the reactive backstop still catches real
exhaustion), but it makes the % and rotation timing accurate.

## How it works under the hood

- **Streaming-safe accounting.** Claude Code uses SSE streaming. The relay pipes the
  byte stream straight to the client while *also* scanning it for the `message_start`
  (input/cache tokens) and `message_delta` (final output tokens) events. It forces
  `accept-encoding: identity` upstream so the stream stays parseable.
- **State is in-memory + persisted.** The relay is a single process holding the source of
  truth; it writes `state.json` (atomic tmp-rename) after every change, so usage survives
  restarts.
- **Window resets.** Each key records when its window started (first use). After
  `window_hours`, it's wiped back to $0 and re-enters rotation — so by the time you've
  cycled through all keys, the first one is fresh again.
- **systemd --user service.** Runs on login, auto-restarts on crash. Logs to the journal
  and to `~/.config/fmrotate/relay.log`.

## Tests

```bash
node ~/.config/fmrotate/test.mjs
```

A self-contained integration suite spins up a mock upstream and verifies SSE accounting,
reactive rotation with transparent retry, threshold rotation, all-keys-exhausted → 429,
and window auto-reset.

## Notes & limitations

- Designed for a single machine (all your Claude Code traffic on one box).
- The provider may **gate** on real client requests — freemodel inspects the request
  body, so only genuine Claude Code traffic passes (which is exactly what flows through
  the relay). It also exposes **no** balance in response headers, which is why accounting
  + a calibrated multiplier is used instead of reading a live number.
- Not affiliated with Anthropic or freemodel.

## License

MIT © Eso8484
