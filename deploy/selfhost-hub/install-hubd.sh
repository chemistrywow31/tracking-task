#!/usr/bin/env bash
# install-hubd.sh — Idempotent macOS LaunchAgent installer for self-hosted `tt hubd`.
#
# Invariants:
# - Binds strictly to a Tailscale IPv4 address (or explicit non-wildcard --host); refuses 0.0.0.0 / :: / *
# - Persists a 48-char hex Bearer credential in 0600 ~/.config/tt-hub/token (NEVER overwrites, NEVER prints)
# - Zero plaintext credentials in plist or logs (LaunchAgent passes --token-file)
# - Pure Python 3.9+ standard library only

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"

DRY_RUN=0
REPO_DIR="$REPO_ROOT"
DB_PATH="$HOME/.local/state/tt/hub.sqlite3"
PORT="8780"
BIND_HOST=""
TOKEN_FILE="$HOME/.config/tt-hub/token"
PLIST_PATH="$HOME/Library/LaunchAgents/com.tt.hubd.plist"
LOG_DIR="$HOME/Library/Logs/tt-hubd"
PYTHON_BIN=""

usage() {
  cat <<'EOF'
Usage: install-hubd.sh [OPTIONS]

Install self-hosted `tt hubd` as a macOS LaunchAgent on an always-on LAN/Tailscale host.

Options:
  --dry-run                Validate prerequisites, render plist to temp file + plutil -lint, make NO changes
  --repo-dir <dir>         Path to tt repository checkout containing src/tt (default: detected repo root)
  --db <path>              SQLite hub DB path (default: ~/.local/state/tt/hub.sqlite3)
  --port <port>            Listen port (default: 8780)
  --host <ip>              Bind host (default: auto-detect via `tailscale ip -4`; rejects 0.0.0.0 / :: / *)
  --token-file <path>      Persistent 0600 Bearer credential file (default: ~/.config/tt-hub/token)
  --plist-path <path>      LaunchAgent plist output path (default: ~/Library/LaunchAgents/com.tt.hubd.plist)
  --log-dir <dir>          Log directory (default: ~/Library/Logs/tt-hubd)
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
    --repo-dir)
      REPO_DIR="${2:?missing value for --repo-dir}"
      shift 2
      ;;
    --db)
      DB_PATH="${2:?missing value for --db}"
      shift 2
      ;;
    --port)
      PORT="${2:?missing value for --port}"
      shift 2
      ;;
    --host)
      BIND_HOST="${2:?missing value for --host}"
      shift 2
      ;;
    --token-file)
      TOKEN_FILE="${2:?missing value for --token-file}"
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

# 1. Validate required repository and template files
TEMPLATE_FILE="$SCRIPT_DIR/com.tt.hubd.plist.template"
if [[ ! -f "$TEMPLATE_FILE" ]]; then
  echo "ERROR: missing plist template: $TEMPLATE_FILE" >&2
  exit 1
fi
PYTHONPATH_DIR="$REPO_DIR/src"
if [[ ! -f "$PYTHONPATH_DIR/tt/hub/hubd.py" ]]; then
  echo "ERROR: tt hubd package not found under $PYTHONPATH_DIR/tt/hub/hubd.py" >&2
  exit 1
fi

# 2. Validate port
if ! [[ "$PORT" =~ ^[0-9]+$ ]] || (( PORT < 1 || PORT > 65535 )); then
  echo "ERROR: invalid --port '$PORT' (expected integer 1..65535)" >&2
  exit 2
fi

# 3. Resolve Python 3.9+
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

# 4. Resolve and validate bind host (Tailscale-only red line)
if [[ -z "$BIND_HOST" ]]; then
  if ! command -v tailscale >/dev/null 2>&1; then
    echo "ERROR: tailscale CLI not found and --host was not specified." >&2
    echo "Refusing to fall back to 0.0.0.0. Start Tailscale or pass --host <tailscale-ipv4>." >&2
    exit 1
  fi
  BIND_HOST="$(tailscale ip -4 2>/dev/null | head -n 1 | tr -d '[:space:]' || true)"
  if [[ -z "$BIND_HOST" ]]; then
    echo "ERROR: 'tailscale ip -4' returned empty output (is Tailscale connected?)." >&2
    echo "Refusing to fall back to 0.0.0.0. Connect Tailscale or pass --host <tailscale-ipv4>." >&2
    exit 1
  fi
fi

if [[ "$BIND_HOST" == "0.0.0.0" || "$BIND_HOST" == "::" || "$BIND_HOST" == "*" ]]; then
  echo "ERROR: red-line violation — refusing to bind wildcard host '$BIND_HOST'." >&2
  echo "Bind strictly to a Tailscale IPv4 address (e.g. 100.64.x.y) or 127.0.0.1." >&2
  exit 2
fi

render_plist() {
  local dest="$1"
  "$PYTHON_BIN" - "$TEMPLATE_FILE" "$dest" \
    "$PYTHON_BIN" "$BIND_HOST" "$PORT" "$DB_PATH" "$TOKEN_FILE" "$PYTHONPATH_DIR" "$REPO_DIR" "$LOG_DIR" <<'PY'
import sys
from pathlib import Path

tpl_path, out_path, py_bin, host, port, db_path, tok_file, py_path, work_dir, log_dir = sys.argv[1:]
text = Path(tpl_path).read_text(encoding="utf-8")
replacements = {
    "__PYTHON_BIN__": py_bin,
    "__BIND_HOST__": host,
    "__PORT__": port,
    "__DB_PATH__": db_path,
    "__TOKEN_FILE__": tok_file,
    "__PYTHONPATH__": py_path,
    "__WORK_DIR__": work_dir,
    "__LOG_DIR__": log_dir,
}
for k, v in replacements.items():
    text = text.replace(k, v)
Path(out_path).write_text(text, encoding="utf-8")
PY
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tt-hubd-dryrun.XXXXXX")"
  TMP_PLIST="$TMP_DIR/com.tt.hubd.plist"
  trap 'rm -rf "$TMP_DIR"' EXIT
  render_plist "$TMP_PLIST"
  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "$TMP_PLIST"
  fi
  if [[ -s "$TOKEN_FILE" ]]; then
    TOKEN_STATUS="exists (will be preserved, NOT overwritten)"
  else
    TOKEN_STATUS="absent (will generate persistent 48-char hex credential with mode 0600)"
  fi
  cat <<EOF
[DRY-RUN] tt hubd self-hosted installation plan (NO files modified):
  Python      : $PYTHON_BIN
  Repo Dir    : $REPO_DIR
  PYTHONPATH  : $PYTHONPATH_DIR
  DB Path     : $DB_PATH
  Bind Address: http://$BIND_HOST:$PORT
  Token File  : $TOKEN_FILE [$TOKEN_STATUS]
  Plist Path  : $PLIST_PATH (plutil -lint: OK)
  Log Dir     : $LOG_DIR
EOF
  exit 0
fi

# 5. Create runtime directories
mkdir -p "$(dirname "$DB_PATH")" "$LOG_DIR" "$(dirname "$PLIST_PATH")"
chmod 700 "$(dirname "$DB_PATH")"

# 6. Persistent 0600 Bearer credential (NEVER overwrite existing file, NEVER print value)
TOKEN_DIR="$(dirname "$TOKEN_FILE")"
mkdir -p "$TOKEN_DIR"
chmod 700 "$TOKEN_DIR"

if [[ -s "$TOKEN_FILE" ]]; then
  chmod 600 "$TOKEN_FILE"
  echo "Credential file already exists at $TOKEN_FILE (preserved, chmod 600 confirmed; value hidden)."
else
  (
    umask 077
    "$PYTHON_BIN" -c 'import secrets; print(secrets.token_hex(24))' > "$TOKEN_FILE"
  )
  chmod 600 "$TOKEN_FILE"
  echo "Generated new persistent 48-char hex credential at $TOKEN_FILE (mode 0600; value hidden)."
fi

# 7. Render and validate LaunchAgent plist (ZERO plaintext credentials inside plist)
render_plist "$PLIST_PATH"
chmod 644 "$PLIST_PATH"
plutil -lint "$PLIST_PATH"

# 8. Load/reload LaunchAgent idempotently
GUI_DOMAIN="gui/$(id -u)"
launchctl bootout "$GUI_DOMAIN/com.tt.hubd" 2>/dev/null || true
launchctl bootstrap "$GUI_DOMAIN" "$PLIST_PATH"
launchctl kickstart -k "$GUI_DOMAIN/com.tt.hubd" 2>/dev/null || true

# 9. Post-install health & auth verification
sleep 2

HEALTH_URL="http://${BIND_HOST}:${PORT}/health"
MEM_URL="http://${BIND_HOST}:${PORT}/api/mem"

HEALTH_TMP="$(mktemp "${TMPDIR:-/tmp}/tt-hubd-health.XXXXXX")"
trap 'rm -f "$HEALTH_TMP"' EXIT
HEALTH_CODE="$(curl -sS -o "$HEALTH_TMP" -w '%{http_code}' --max-time 5 "$HEALTH_URL" || echo "000")"
if [[ "$HEALTH_CODE" != "200" ]]; then
  echo "ERROR: GET $HEALTH_URL returned HTTP $HEALTH_CODE (expected 200). Check $LOG_DIR/stderr.log" >&2
  exit 1
fi
HEALTH_BODY="$(cat "$HEALTH_TMP")"

AUTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' --max-time 5 "$MEM_URL" || echo "000")"
if [[ "$AUTH_CODE" != "401" ]]; then
  echo "ERROR: unauthenticated GET $MEM_URL returned HTTP $AUTH_CODE (expected 401)!" >&2
  exit 1
fi

echo "tt hubd installed and verified successfully:"
echo "  Endpoint        : http://${BIND_HOST}:${PORT}"
echo "  Health 200      : $HEALTH_BODY"
echo "  Unauth /api/mem : HTTP $AUTH_CODE (expected 401)"
echo "  LaunchAgent     : $PLIST_PATH"
echo "  Token File      : $TOKEN_FILE (mode 0600; value hidden)"
echo "  Logs            : $LOG_DIR/stderr.log"
