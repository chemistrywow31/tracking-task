#!/bin/bash
# tt 小幫手（給 session 用）。用法：
#   tt-helpers.sh rev <task>
#   tt-helpers.sh prog <task> <短識別字 evidence>   # 寫進度（自動帶 rev 與 run_id；有 ORCA_TERMINAL_HANDLE 就帶 --handle）
#     evidence 必須跨 task 和 run 唯一（建議帶 task 與 run id）：同 task 同 run 重送是冪等 exit 0；
#     別的 task 或別的 run 用過的 evidence 會被拒絕（receipt_reused，exit 4）。
#   tt-helpers.sh run <track args...>
#   tt-helpers.sh check-brief-ready <task> <term> [request]   # 唯讀：running + term(+run_id) 才 exit 0
#   tt-helpers.sh launch --task T --request REQ (--brief-file F|--brief-text S) (--agent A (--worktree W|--new-worktree N --repo R)|--term TERM) ...
#     先落 tt（dispatch→receipt→progress[→set-term --session]）再送 brief；前面任一步失敗即停、不送 brief。
# v2 (tt PR-1C, n-8/n-9): 不 cd（保留 worker cwd）；TT_BIN 可覆寫；prog 的 JSON 錯誤原樣留在 stderr；
# 查詢失敗一律在 stderr 印 {"error":"helper_lookup_failed",...} 並以非 0 結束。
TT="${TT_BIN:-track}"
jget(){
  "$TT" show --task "$1" 2>/dev/null | python3 -c '
import json, sys
task, field = sys.argv[1], sys.argv[2]
try:
    raw = sys.stdin.read()
    value = json.loads(raw[raw.find("{"):])[field]
    if value is None or isinstance(value, (dict, list)):
        raise KeyError(field)
    print(value)
except Exception:
    sys.stderr.write(json.dumps(dict(error="helper_lookup_failed", message="track show 查不到 %s 的 %s" % (task, field),
                                     detail=dict(task=task, field=field)), ensure_ascii=False) + "\n")
    sys.exit(1)
' "$1" "$2"
}
case "$1" in
 rev) jget "$2" rev;;
 prog)
  t=$2; shift 2; ev="$*"
  rev=$(jget "$t" rev) || exit 1
  rid=$(jget "$t" run_id) || exit 1
  set -- progress --task "$t" --expect-rev "$rev" --request "$rid" --evidence "$ev"
  [ -n "$ORCA_TERMINAL_HANDLE" ] && set -- "$@" --handle "$ORCA_TERMINAL_HANDLE"
  "$TT" "$@";;
 run) shift; "$TT" "$@" 2>&1;;
 check-brief-ready|launch) TT="$TT" exec python3 -I - "$@" <<'PY'
# v3 (launch order spec 49004361 PR-2): launch = agent launch (never --prompt) -> dispatch -> receipt -> progress
# [-> 4b set-term --session <real>] -> send brief; any step 1-4b failing stops before the brief (fail closed).
import datetime as dt, glob, hashlib, json, os, re, subprocess, sys, time
TT, ORCA = os.environ['TT'], os.environ.get('ORCA_BIN') or 'orca'
TERM_RE = re.compile(r'term_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|term_[0-9a-f]{8}')  # cli.py TERM_HANDLE
IDENT = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}')  # cli.py identifier
UUID = re.compile(r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}')
PENDING = 'tt-session-pending'
CTX = {}  # once a terminal is in play every error names it (term, worktree, request)

def out(obj, stream=sys.stdout):
    stream.write(json.dumps(obj, ensure_ascii=False) + '\n')

def die(error, code, message='', **detail):
    out(dict(error=error, message=message or error, detail=detail, **CTX), sys.stderr)
    sys.exit(code)

def sha8(text):
    return hashlib.sha256(text.encode()).hexdigest()[:8]

def tt(*args):
    r = subprocess.run([TT, *args], capture_output=True, text=True)
    lines = (r.stdout if r.returncode == 0 else r.stderr).strip().splitlines()
    try:
        body = json.loads(lines[-1]) if lines else {}
    except ValueError:
        body = dict(error='tt_output_unreadable', message=lines[-1][:200])
    return r.returncode, body

def show(task, soft=False):
    rc, row = tt('show', '--task', task)
    if rc or 'state' not in row:
        if soft:
            return None
        die('helper_lookup_failed', rc or 1, 'track show 查不到 %s' % task, task=task)
    return row

def brief_ready(task, term, request=None):
    row = show(task)
    ok = row['state'] == 'running' and row['term'] == term and (request is None or row['run_id'] == request)
    return ok, dict(task=task, state=row['state'], term=row['term'], run_id=row['run_id'], rev=row['rev'])

def orca(*args):
    r = subprocess.run([ORCA, *args], capture_output=True, text=True)
    try:
        body = json.loads(r.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        body = {}
    return (r.returncode if r.returncode else (0 if body.get('ok') else 1)), body

def hook_session(term):
    """Step 4b source: newest cc-watch hook record (~/.cc-watch/hooks/cc-hook-event.py) for this terminal handle
    that carries a Claude session UUID; a no-prompt Claude emits Notification idle_prompt after about 60 s."""
    root = os.path.join(os.environ.get('CC_WATCH_DIR') or os.path.expanduser('~/.cc-watch'), 'events')
    days = {(dt.date.today() - dt.timedelta(days=n)).strftime('%Y%m%d') for n in (0, 1)}
    found = None
    for path in sorted(glob.glob(os.path.join(root, 'hook-*.jsonl'))):
        if os.path.basename(path)[5:13] not in days:
            continue
        with open(path, errors='replace') as stream:
            for line in stream:
                try:
                    rec = json.loads(line)
                except ValueError:
                    continue
                if rec.get('handle') == term and UUID.fullmatch(str(rec.get('session') or '')):
                    found = rec['session']
    return found

if sys.argv[1] == 'check-brief-ready':
    if len(sys.argv) not in (4, 5) or not TERM_RE.fullmatch(sys.argv[3]):
        die('usage_error', 2, 'tt-helpers.sh check-brief-ready <task> <term_handle> [request]')
    ok, state = brief_ready(*sys.argv[2:])
    if not ok:
        die('not_ready_for_brief', 4, 'tt 尚未落在 running + term', **state)
    out(dict(ok=True, **state))
    sys.exit(0)

VALUED = 'task request term session brief-file brief-text agent worktree new-worktree repo base-branch model effort ' \
         'harness-label from transport evidence'.split()
a, argv = {}, sys.argv[2:]
while argv:
    flag = argv.pop(0)
    if flag == '--dry-run':
        a['dry-run'] = True
    elif flag[2:] in VALUED and flag.startswith('--') and argv:
        a[flag[2:]] = argv.pop(0)
    else:
        die('usage_error', 2, 'launch: 未知或缺值的參數 %s' % flag)
T, REQ, TERM, resume = a.get('task', ''), a.get('request', ''), a.get('term'), 'term' in a
transport, sender = a.get('transport', 'orchestration'), a.get('from') or os.environ.get('ORCA_TERMINAL_HANDLE')
usage = [m for bad, m in (
    (not IDENT.fullmatch(T) or not IDENT.fullmatch(REQ), '--task 與 --request 必填且須為 identifier'),
    (('brief-file' in a) == ('brief-text' in a), '--brief-file 與 --brief-text 擇一'),
    ('brief-file' in a and not (os.path.isfile(a['brief-file']) and os.path.getsize(a['brief-file'])),
     'brief 檔不存在或是空的'),
    ('effort' in a and 'model' not in a, '--effort 必須搭配 --model'),
    (resume and not TERM_RE.fullmatch(TERM), '--term 須為 term_<8hex> 或 term_<uuid>'),
    (resume and any(k in a for k in ('agent', 'worktree', 'new-worktree', 'repo')), '--term 續跑不可帶開終端參數'),
    (not resume and ('agent' not in a or ('worktree' in a) == ('new-worktree' in a)
                     or ('new-worktree' in a) != ('repo' in a)), '新開終端需 --agent 與 --worktree 或 --new-worktree+--repo'),
    ('session' in a and (not IDENT.fullmatch(a['session']) or a['session'] == PENDING), '--session 須為真 session'),
    (transport not in ('orchestration', 'terminal'), '--transport orchestration|terminal'),
    ('evidence' in a and not (a['evidence'].startswith(T + '-') and IDENT.fullmatch(a['evidence'])),
     '--evidence 須以 <task>- 開頭、無空白、≤101 字元'),
    ('evidence' not in a and len('%s-launch-%s-%s' % (T, 'x' * 8, 'x' * 8)) > 101, '預設 evidence 超過 101 字元'),
) if bad]
if usage:
    die('usage_error', 2, usage[0], task=T)
if transport == 'orchestration' and not sender:
    die('send_from_required', 2, 'orchestration send 需 --from 或 $ORCA_TERMINAL_HANDLE；要打字進終端請明確 --transport terminal')
row = show(T)
fits = row['state'] in ('ready', 'claiming', 'running') and (row['state'] == 'ready' or row['run_id'] == REQ) \
    if resume else row['state'] == 'ready'
if not fits or row['paused']:
    die('not_ready_for_launch', 4, '任務狀態不能派工', task=T, state=row['state'], run_id=row['run_id'],
        paused=row['paused'], term=row['term'])
SESS = a.get('session') or PENDING
if a.get('dry-run'):
    out(dict(ok=True, dry_run=True, task=T, request=REQ, term=TERM, session=SESS, transport=transport, rev=row['rev'],
             steps=['agent launch' if not resume else 'reuse term', 'dispatch', 'receipt', 'progress',
                    '4b set-term --session' if SESS == PENDING else None, 'send brief']))
    sys.exit(0)
worktree = None
if not resume:  # Step 1: open the agent terminal, never with --prompt
    opts = ['--agent', a['agent'], '--surface', 'terminal', '--json']
    opts += ['--model', a['model']] if 'model' in a else []
    opts += ['--effort', a['effort']] if 'effort' in a else []
    if 'new-worktree' in a:
        cmd = ['worktree', 'create', '--name', a['new-worktree'], '--repo', a['repo']]
        cmd += ['--base-branch', a['base-branch']] if 'base-branch' in a else []
    else:
        cmd = ['agent', 'launch', '--worktree', a['worktree']]
    rc, body = orca(*cmd, *opts)
    result = body.get('result') or {}
    TERM = ((result.get('launch') or result).get('outcome') or {}).get('handle')
    worktree = (result.get('worktree') or {}).get('path') or (str(result.get('worktreeId') or '').partition('::')[2]
                                                               or None)
    if rc or not TERM_RE.fullmatch(str(TERM)):
        out(dict(error='launch_step_failed', failed_step=1, task=T, request=REQ, term=None, worktree=worktree,
                 tt_bound=False, event_written=False, cause=body.get('error') or body), sys.stderr)
        sys.exit(3)
term8 = TERM[5:13]
CTX.update(term=TERM, worktree=worktree, request=REQ)
EV = a.get('evidence') or '%s-launch-%s-%s' % (T, sha8(REQ), term8)

def failed(step, rc, cause):
    """Step 2-4b cleanup (C-OQ-4 A): leave the handle on stderr and one reported note event; never close the term."""
    now = show(T, soft=True) or {}
    ev = '%s-launch-fail-s%s-%s' % (REQ, step, term8)
    ev = ev if len(ev) <= 101 else '%s-launch-fail-s%s-%s-%s' % (T, step, sha8(REQ), term8)
    written = bool(now) and tt('note', '--task', T, '--expect-rev', str(now['rev']), '--kind', 'reported',
                               '--evidence', ev)[0] == 0
    out(dict(error='launch_step_failed', failed_step=step, task=T, request=REQ, term=TERM, worktree=worktree,
             tt_bound=now.get('term') == TERM, event_written=written, cause=cause), sys.stderr)
    sys.exit(rc)

# --term resume already running on this term + run_id: steps 2-3 are done; re-sending receipt with another
# session (placeholder or new) is refused by tt (receipt_session_mismatch, exit 5), so skip straight to progress
# run_id == REQ here is defensive only: fits (:151) already requires row['run_id'] == REQ when state != ready (B3 equivalent mutation; no extra test)
bound = resume and row['state'] == 'running' and row['term'] == TERM and row['run_id'] == REQ
for step, args in () if bound else ((2, ['dispatch', '--request', REQ]),
                                    (3, ['receipt', '--request', REQ, '--term', TERM, '--session', SESS])):
    rc, body = tt(args[0], '--task', T, '--expect-rev', str(show(T)['rev']), *args[1:])
    if rc:
        failed(step, rc, body)
rev_before = show(T)['rev']
rc, body = tt('progress', '--task', T, '--expect-rev', str(rev_before), '--request', REQ, '--evidence', EV,
              '--handle', TERM)
ok, state = brief_ready(T, TERM, REQ)
if rc or not ok or (state['rev'] <= rev_before and not resume):
    failed(4, rc or 4, body if rc else dict(error='progress_not_landed', **state))
now = show(T)
real = a.get('session')
if now['session'] in (None, hashlib.sha256(json.dumps([PENDING]).encode()).hexdigest()) or (
        real and now['session'] != hashlib.sha256(json.dumps([real]).encode()).hexdigest()):
    deadline = time.time() + float(os.environ.get('TT_LAUNCH_SESSION_WAIT') or 120)
    while not real:  # Step 4b: the real Claude session, from the term's hook evidence
        real = hook_session(TERM)
        if real or time.time() >= deadline:
            break
        time.sleep(2)
    if not real:
        failed('4b', 4, dict(error='session_unavailable', message='查不到此 term 的 Claude session (cc-watch hook)'))
    rc, body = tt('set-term', '--task', T, '--expect-rev', str(show(T)['rev']), '--term', TERM, '--session', real)
    if rc:
        failed('4b', rc, body)
ok, state = brief_ready(T, TERM, REQ)
if not ok:
    die('not_ready_for_brief', 4, 'tt 尚未落在 running + term', **state)
if transport == 'orchestration':  # Step 5: the brief goes last
    body = ['--body-file', a['brief-file']] if 'brief-file' in a else ['--body', a['brief-text']]
    rc, reply = orca('orchestration', 'send', '--from', sender, '--to', TERM, '--type', 'handoff', '--subject',
                     T + ' brief', *body, '--json')
else:
    text = a.get('brief-text') or '請讀並照做這份派工單：' + os.path.abspath(a['brief-file'])
    rc, reply = orca('terminal', 'send', '--terminal', TERM, '--text', text, '--enter', '--wait-submit', '5', '--json')
if rc:
    out(dict(error='launch_step_failed', failed_step=5, task=T, request=REQ, term=TERM, worktree=worktree,
             tt_bound=True, event_written=False, cause=reply.get('error') or reply,
             resume='--term %s --request %s' % (TERM, REQ)), sys.stderr)
    sys.exit(3)
out(dict(ok=True, task=T, request=REQ, term=TERM, rev=state['rev'], evidence=EV, brief_sent=True, worktree=worktree))
PY
;;
 *) echo '{"error":"usage_error","message":"tt-helpers.sh rev|prog|run|check-brief-ready|launch","detail":{}}' >&2; exit 2;;
esac
