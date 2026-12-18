#!/usr/bin/env bash
# Optional git post-commit heartbeat hook for tracking-task (tt).
# Copy to .git/hooks/post-commit (or your core.hooksPath) and chmod +x.
# Always exits 0 so git commits are never blocked.
set +e

PING_BIN="${TT_HOOK_PING:-tt-hook-ping.sh}"
if command -v "$PING_BIN" >/dev/null 2>&1; then
  "$PING_BIN" --runtime git --event post_commit --cwd "$PWD" </dev/null >/dev/null 2>&1
elif command -v python3 >/dev/null 2>&1; then
  python3 -B -m tt.ops.hook_ping --runtime git --event post_commit --cwd "$PWD" </dev/null >/dev/null 2>&1
fi
exit 0
