#!/usr/bin/env bash
# Zero-token, non-blocking direct heartbeat wrapper for tracking-task (tt).
# Resolves TT_SRC or sibling ../src automatically (including through symlinks)
# and always exits 0 so host coding tools are never blocked.
# Keep stdin intact for prompt metadata. Permission and question hooks must
# never output a decision, even if Python fails to start.
set +e

PYTHON_BIN="${TT_PYTHON:-python3}"

if [ -n "${TT_SRC:-}" ]; then
  REPO_SRC="$TT_SRC"
else
  SOURCE="${BASH_SOURCE[0]}"
  while [ -L "$SOURCE" ]; do
    DIR="$(cd -P "$(dirname "$SOURCE")" 2>/dev/null && pwd)"
    SOURCE="$(readlink "$SOURCE")"
    case "$SOURCE" in
      /*) ;;
      *) SOURCE="$DIR/$SOURCE" ;;
    esac
  done
  SCRIPT_DIR="$(cd -P "$(dirname "$SOURCE")" 2>/dev/null && pwd)"
  REPO_SRC="${SCRIPT_DIR}/../src"
fi

if [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then
  printf 'tt %s\n' "$(cat "$REPO_SRC/../VERSION")"
  exit 0
fi

if [ -f "${REPO_SRC}/tt/ops/hook_ping.py" ]; then
  "$PYTHON_BIN" -BS "${REPO_SRC}/tt/ops/hook_ping.py" "$@" 2>/dev/null
elif [ -d "$REPO_SRC" ]; then
  PYTHONPATH="${REPO_SRC}${PYTHONPATH:+:${PYTHONPATH}}" \
    "$PYTHON_BIN" -B -m tt.ops.hook_ping "$@" 2>/dev/null
else
  "$PYTHON_BIN" -B -m tt.ops.hook_ping "$@" 2>/dev/null
fi
rc=$?

if [ "$rc" -ne 0 ]; then
  is_gemini=0
  is_stop=0
  is_quiet=0
  prev=""
  for arg in "$@"; do
    case "$arg" in
      --quiet|-q) is_quiet=1 ;;
      --runtime=gemini|--runtime=agy|--runtime=antigravity) is_gemini=1 ;;
      --event=stop) is_stop=1 ;;
      *)
        if [ "$prev" = "--runtime" ] && [[ "$arg" =~ ^(gemini|agy|antigravity)$ ]]; then is_gemini=1; fi
        if [ "$prev" = "--event" ] && [ "$arg" = "stop" ]; then is_stop=1; fi
        ;;
    esac
    prev="$arg"
  done
  if [ "$is_gemini" -eq 1 ] && [ "$is_quiet" -eq 0 ]; then
    if [ "$is_stop" -eq 1 ]; then
      printf '{"decision":""}\n'
    else
      printf '{}\n'
    fi
  fi
fi

exit 0
