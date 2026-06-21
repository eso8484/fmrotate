#!/usr/bin/env bash
# Launcher for the fmrotate relay under systemd. Re-resolves node via nvm each
# start so an nvm version bump doesn't break the service.
if [ -s "$HOME/.nvm/nvm.sh" ]; then
  export NVM_DIR="$HOME/.nvm"
  # shellcheck disable=SC1091
  . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 || true
fi
exec node "$HOME/.config/fmrotate/relay.mjs"
