#!/usr/bin/env bash
# Wakes Muse when nobody listens for messages from the Gru App, as after it got another computer.
set -euo pipefail
source "$HATCH_HOOK_RUNTIME"
if why="$(python3 "$HOME/workspace/gru/gru.py" check 2>/dev/null)"; then
    silent "listening" '{}'
    exit 0
fi
# An error of the program itself is no reason to wake anybody.
[ -n "$why" ] || { silent "check failed" '{}'; exit 0; }
wake "$why" '{"event":"gru_listener_down"}'
