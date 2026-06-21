#!/usr/bin/env bash
# fmrotate installer — copies the relay into ~/.config/fmrotate, installs the
# CLI shim and a systemd --user service, and enables it. Safe to re-run: it
# never overwrites your keys.json or state.json.
set -euo pipefail

SRC="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DST="$HOME/.config/fmrotate"
BIN="$HOME/.local/bin"
UNIT="$HOME/.config/systemd/user"

echo "▶ installing fmrotate from $SRC"
mkdir -p "$DST" "$BIN" "$UNIT"

# Code (always refreshed)
cp "$SRC"/relay.mjs "$SRC"/lib.mjs "$SRC"/cli.mjs "$SRC"/test.mjs "$SRC"/run.sh "$DST"/
chmod +x "$DST/run.sh"

# Config (only if absent, so re-running keeps your tuning)
[ -f "$DST/config.json" ] || cp "$SRC/config.json" "$DST/config.json"

# Keys (only if absent) — start from the example, locked down
if [ ! -f "$DST/keys.json" ]; then
  cp "$SRC/keys.example.json" "$DST/keys.json"
  echo "  • created $DST/keys.json from example — EDIT IT with your real keys"
fi
chmod 600 "$DST/keys.json"

# Fresh state if absent
[ -f "$DST/state.json" ] || echo '{ "active_id": null, "keys": {} }' > "$DST/state.json"
chmod 600 "$DST/state.json"

# CLI shim
cp "$SRC/bin/fmrotate" "$BIN/fmrotate"
chmod +x "$BIN/fmrotate"

# systemd --user service
cp "$SRC/systemd/fmrotate.service" "$UNIT/fmrotate.service"
systemctl --user daemon-reload
systemctl --user enable --now fmrotate.service

echo "✓ installed. service: $(systemctl --user is-active fmrotate.service)"
cat <<'EOF'

Next steps:
  1) Put your freemodel keys in ~/.config/fmrotate/keys.json
     (or:  printf '%s\n' KEY1 KEY2 ... | fmrotate import )
  2) Point Claude Code at the relay — in ~/.claude/settings.json:
        "env": { "ANTHROPIC_BASE_URL": "http://127.0.0.1:8787" }
     (back up settings.json first)
  3) Restart Claude Code, then watch:  fmrotate status

Make sure ~/.local/bin is on your PATH.
EOF
