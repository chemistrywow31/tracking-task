"""Offline fake adapter for tests: argv = [python, this file, mode, dump_dir]. Never touches the network.
It records stdin, argv and environment to dump_dir, then answers per mode:
can = every target can_parallel with every other alias; serial = must_serial alone; unknown; sleep; bad;
grandchild = leave a `sleep 5` holding stdout (its PID goes to dump_dir/grandchild.pid), then sleep."""
import json
import os
import subprocess
import sys
import time
import uuid

mode, dump = sys.argv[1], sys.argv[2]
raw = sys.stdin.read()
with open(os.path.join(dump, uuid.uuid4().hex + '.json'), 'w') as f:
    json.dump(dict(stdin=raw, argv=sys.argv, env=dict(os.environ), cwd=os.getcwd()), f)
req = json.loads(raw)
if mode == 'grandchild':
    child = subprocess.Popen(['/bin/sleep', '5'])  # inherits stdout, outlives this process if not killed
    with open(os.path.join(dump, 'grandchild.pid'), 'w') as f:
        f.write(str(child.pid))
    time.sleep(30)
if mode == 'sleep':
    time.sleep(30)
if mode == 'bad':
    print('{"schema_version": 1, "results": "x"}')
    sys.exit(0)
aliases = [t['id'] for t in req['tasks']]
results = []
for t in req['targets']:
    if mode == 'can':
        results.append(dict(task=t, peers=[a for a in aliases if a != t], verdict='can_parallel',
                            reason_codes=['independent'], needs_fields=[]))
    elif mode == 'serial':
        results.append(dict(task=t, peers=[], verdict='must_serial', reason_codes=['serial_policy'], needs_fields=[]))
    else:
        results.append(dict(task=t, peers=[], verdict='unknown', reason_codes=['missing'], needs_fields=['touches']))
print(json.dumps(dict(schema_version=1, request_id=req['request_id'], context=req['context'], results=results)))
