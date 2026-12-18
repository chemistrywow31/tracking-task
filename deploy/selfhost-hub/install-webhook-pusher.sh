#!/usr/bin/env bash
# install-webhook-pusher.sh — Idempotent macOS LaunchAgent installer for `hub-webhook-pusher`.
#
# Invariants:
# - Zero-restart sidecar: NEVER stops, starts, or restarts `com.tt.hubd`
# - Zero plaintext credentials in plist or logs (LaunchAgent passes --env-file only)
# - NEVER overwrites an existing env file; enforces chmod 600 on env file
# - Validates rendered plist with `plutil -lint`
# - Pure Python 3.9+ standard library only

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

DRY_RUN=0
UNINSTALL=0
REPO_DIR="$REPO_ROOT"
DB_PATH="$HOME/.local/state/tt/hub.sqlite3"
STATE_DB_PATH="$HOME/.local/state/tt-hub/webhook_pusher.sqlite3"
ENV_FILE="$HOME/.config/tt-hub/webhook-pusher.env"
PLIST_PATH="$HOME/Library/LaunchAgents/com.tt.hub-webhook-pusher.plist"
LOG_DIR="$HOME/Library/Logs/tt-hub-webhook-pusher"
PYTHON_BIN=""
LABEL="com.tt.hub-webhook-pusher"

usage() {
  cat <<'EOF'
Usage: install-webhook-pusher.sh [OPTIONS]

Install or uninstall the zero-restart `hub-webhook-pusher` sidecar as a macOS LaunchAgent.
This installer NEVER restarts or modifies the running Hub daemon (`com.tt.hubd`).

Options:
  --dry-run                Validate prerequisites, render plist to temp file + plutil -lint, make NO changes
  --uninstall              Unload `com.tt.hub-webhook-pusher` LaunchAgent and remove plist (preserves env & state DB)
  --repo-dir <dir>         Path to repository checkout (default: detected repo root)
  --db <path>              Hub SQLite DB path opened read-only (default: ~/.local/state/tt/hub.sqlite3)
  --state-db <path>        Dedicated 0600 pusher state DB path (default: ~/.local/state/tt-hub/webhook_pusher.sqlite3)
  --env-file <path>        External 0600 env config file (default: ~/.config/tt-hub/webhook-pusher.env)
  --plist-path <path>      LaunchAgent plist output path (default: ~/Library/LaunchAgents/com.tt.hub-webhook-pusher.plist)
  --log-dir <dir>          Log directory (default: ~/Library/Logs/tt-hub-webhook-pusher)
  --python <path>          Python 3.9+ executable (default: /usr/bin/python3 if >=3.9 else python3)
  -h, --help               Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    --repo-dir)
      REPO_DIR="${2:?missing value for --repo-dir}"
      shift 2
      ;;
    --db)
      DB_PATH="${2:?missing value for --db}"
      shift 2
      ;;
    --state-db)
      STATE_DB_PATH="${2:?missing value for --state-db}"
      shift 2
      ;;
    --env-file)
      ENV_FILE="${2:?missing value for --env-file}"
      shift 2
      ;;
    --plist-path)
      PLIST_PATH="${2:?missing value for --plist-path}"
      shift 2
      ;;
    --log-dir)
      LOG_DIR="${2:?missing value for --log-dir}"
      shift 2
      ;;
    --python)
      PYTHON_BIN="${2:?missing value for --python}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

GUI_DOMAIN="gui/$(id -u)"

if [[ "$UNINSTALL" -eq 1 ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    cat <<EOF
[DRY-RUN] hub-webhook-pusher uninstall plan (NO files modified; Hub daemon untouched):
  LaunchAgent : $GUI_DOMAIN/$LABEL (would bootout)
  Plist Path  : $PLIST_PATH (would remove if present)
  Env File    : $ENV_FILE (preserved)
  State DB    : $STATE_DB_PATH (preserved)
EOF
    exit 0
  fi
  launchctl bootout "$GUI_DOMAIN/$LABEL" 2>/dev/null || true
  if [[ -f "$PLIST_PATH" ]]; then
    rm -f "$PLIST_PATH"
    echo "Removed LaunchAgent plist: $PLIST_PATH"
  else
    echo "LaunchAgent plist not present: $PLIST_PATH"
  fi
  echo "hub-webhook-pusher uninstalled (env file, state DB, and Hub daemon untouched)."
  exit 0
fi

# 1. Validate required script, template, and example files
PUSHER_SCRIPT="$SCRIPT_DIR/hub-webhook-pusher"
TEMPLATE_FILE="$SCRIPT_DIR/com.tt.hub-webhook-pusher.plist.template"
ENV_EXAMPLE_FILE="$SCRIPT_DIR/webhook-pusher-env.example"

if [[ ! -f "$PUSHER_SCRIPT" ]]; then
  echo "ERROR: missing pusher script: $PUSHER_SCRIPT" >&2
  exit 1
fi
if [[ ! -f "$TEMPLATE_FILE" ]]; then
  echo "ERROR: missing plist template: $TEMPLATE_FILE" >&2
  exit 1
fi
if [[ ! -f "$ENV_EXAMPLE_FILE" ]]; then
  echo "ERROR: missing env example template: $ENV_EXAMPLE_FILE" >&2
  exit 1
fi

PYTHONPATH_DIR="$REPO_DIR/src"
if [[ ! -d "$PYTHONPATH_DIR" ]]; then
  PYTHONPATH_DIR="$SCRIPT_DIR"
fi

# 2. Resolve Python 3.9+
if [[ -z "$PYTHON_BIN" ]]; then
  if [[ -x "/usr/bin/python3" ]]; then
    PYTHON_BIN="/usr/bin/python3"
  elif command -v python3 >/dev/null 2>&1; then
    PYTHON_BIN="$(command -v python3)"
  else
    echo "ERROR: python3 not found; install Python 3.9+" >&2
    exit 1
  fi
fi

if ! "$PYTHON_BIN" -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 9) else 1)'; then
  echo "ERROR: $PYTHON_BIN must be Python 3.9 or newer" >&2
  exit 1
fi

render_plist() {
  local dest="$1"
  "$PYTHON_BIN" - "$TEMPLATE_FILE" "$dest" \
    "$PYTHON_BIN" "$PUSHER_SCRIPT" "$DB_PATH" "$STATE_DB_PATH" "$ENV_FILE" \
    "$PYTHONPATH_DIR" "$REPO_DIR" "$LOG_DIR" <<'PY'
import sys
from pathlib import Path
from xml.sax.saxutils import escape

(
    tpl_path,
    out_path,
    py_bin,
    pusher_script,
    db_path,
    state_db_path,
    env_file,
    py_path,
    work_dir,
    log_dir,
) = sys.argv[1:]

text = Path(tpl_path).read_text(encoding="utf-8")
replacements = {
    "__PYTHON_BIN__": escape(py_bin),
    "__PUSHER_SCRIPT__": escape(pusher_script),
    "__DB_PATH__": escape(db_path),
    "__STATE_DB_PATH__": escape(state_db_path),
    "__ENV_FILE__": escape(env_file),
    "__PYTHONPATH__": escape(py_path),
    "__WORK_DIR__": escape(work_dir),
    "__LOG_DIR__": escape(log_dir),
}
for k, v in replacements.items():
    text = text.replace(k, v)
Path(out_path).write_text(text, encoding="utf-8")
PY
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tt-webhook-pusher-dryrun.XXXXXX")"
  TMP_PLIST="$TMP_DIR/$LABEL.plist"
  trap 'rm -rf "$TMP_DIR"' EXIT
  render_plist "$TMP_PLIST"
  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "$TMP_PLIST"
  fi
  if [[ -f "$ENV_FILE" ]]; then
    ENV_STATUS="exists (will be preserved, NEVER overwritten; chmod 600 enforced)"
  else
    ENV_STATUS="absent (will copy webhook-pusher-env.example with mode 0600 and WEBHOOK_ENABLED=0)"
  fi
  cat <<EOF
[DRY-RUN] hub-webhook-pusher installation plan (NO files modified; Hub daemon untouched):
  Python      : $PYTHON_BIN
  Pusher      : $PUSHER_SCRIPT
  Hub DB (RO) : $DB_PATH
  State DB    : $STATE_DB_PATH
  Env File    : $ENV_FILE [$ENV_STATUS]
  Plist Path  : $PLIST_PATH (plutil -lint: OK)
  Log Dir     : $LOG_DIR
EOF
  exit 0
fi

# 3. Create runtime directories (Hub daemon is NEVER touched or restarted)
mkdir -p "$(dirname "$STATE_DB_PATH")" "$LOG_DIR" "$(dirname "$PLIST_PATH")"
chmod 700 "$(dirname "$STATE_DB_PATH")"

ENV_DIR="$(dirname "$ENV_FILE")"
mkdir -p "$ENV_DIR"
chmod 700 "$ENV_DIR"

# 4. Prepare env file (NEVER overwrite existing file; always enforce chmod 600)
if [[ -f "$ENV_FILE" ]]; then
  chmod 600 "$ENV_FILE"
  echo "Env file already exists at $ENV_FILE (preserved, chmod 600 confirmed)."
else
  (
    umask 077
    cp "$ENV_EXAMPLE_FILE" "$ENV_FILE"
  )
  chmod 600 "$ENV_FILE"
  echo "Initialized safe dry-run env file at $ENV_FILE (mode 0600, WEBHOOK_ENABLED=0)."
fi

# 5. Render and validate LaunchAgent plist (ZERO secrets inside plist)
render_plist "$PLIST_PATH"
chmod 644 "$PLIST_PATH"
if command -v plutil >/dev/null 2>&1; then
  plutil -lint "$PLIST_PATH"
fi

# 6. Load/reload ONLY the pusher sidecar LaunchAgent (NEVER touch com.tt.hubd)
launchctl bootout "$GUI_DOMAIN/$LABEL" 2>/dev/null || true
launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"
launchctl kickstart -k "$GUI_DOMAIN/$LABEL" 2>/dev/null || true

# 7. Verify pure-stdlib status command works cleanly (no secrets printed)
"$PYTHON_BIN" "$PUSHER_SCRIPT" \
  --db "$DB_PATH" \
  --state-db "$STATE_DB_PATH" \
  --env-file "$ENV_FILE" \
  --status

echo "hub-webhook-pusher installed successfully (Hub daemon untouched)."
