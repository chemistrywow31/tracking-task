"""Send a leased wake batch. HTTP acceptance and dispatcher acknowledgement are distinct."""
from tt import compat
import hashlib
import hmac
import http.client
import json
import os
import stat
from pathlib import Path
from urllib.parse import urlsplit

from . import paths


WEBHOOK_KEYS = ('TT_WEBHOOK_URL', 'TT_WEBHOOK_SECRET', 'GG_TRACKING_WEBHOOK_URL', 'GG_TRACKING_WEBHOOK_SECRET')


def settings(path=None):
    if path is None:
        # Resolved per call: explicit env (TT_* preferred, GG_TRACKING_* fallback), profile, neutral default.
        path = (paths.env_get('TT_WEBHOOK_CONFIG', 'GG_TRACKING_WEBHOOK_CONFIG') or paths.profile.get('webhook')
                or Path.home()/'.config/tt/webhook.env')
    with os.fdopen(os.open(path, os.O_RDONLY | compat.O_NOFOLLOW | compat.O_NONBLOCK)) as stream:
        st = os.fstat(stream.fileno())
        if not stat.S_ISREG(st.st_mode) or stat.S_IMODE(st.st_mode) != 0o600 or st.st_uid != os.getuid():
            raise ValueError('invalid configuration permissions')
        keys = {}
        for line in stream:
            name, sep, value = line.rstrip('\r\n').partition('=')
            if sep and name in WEBHOOK_KEYS:
                if name in keys or not value:
                    raise ValueError('invalid configuration')
                keys[name] = value
    raw_url = keys.get('TT_WEBHOOK_URL') or keys.get('GG_TRACKING_WEBHOOK_URL')
    raw_secret = keys.get('TT_WEBHOOK_SECRET') or keys.get('GG_TRACKING_WEBHOOK_SECRET')
    if not raw_url or not raw_secret:
        raise KeyError('TT_WEBHOOK_URL' if not raw_url else 'TT_WEBHOOK_SECRET')
    url = urlsplit(raw_url)
    if not url.hostname or url.username or url.password or url.fragment or not (
        url.scheme == 'https' or (url.scheme == 'http' and url.hostname == '127.0.0.1')
    ):
        raise ValueError('invalid destination')
    return url, raw_secret.encode()


def post(db, core, config, now, route=False, catalog=None, extended=False):
    url, secret = config
    with core['transaction'](db):
        batch = core['claim'](db, now, route=route, extended=extended, catalog=catalog)
        if not batch:
            return
        items = []
        for row in batch:
            wake = db.execute("""SELECT condition_key FROM wake WHERE batch_id=? AND task_id=?
                AND reason=? AND delivery='leased' ORDER BY condition_key""",
                (row['batch'], row['task'], row['reason'])).fetchall()
            # Multiple open cards may share a task. Their evidence names the condition.
            condition = wake[0][0] if len(wake) == 1 else row['evidence']
            items.append(dict(task=row['task'], project=row['project'], rev=row['rev'], reason=row['reason'],
                              key=core['digest'](row['task'], row['reason'], condition)))
            if route:
                items[-1]['route'] = row['route']
            if extended:
                items[-1]['parallel'] = row['parallel']
    payload = dict(event=paths.batch_event, batch=batch[0]['batch'], items=items)
    body = json.dumps(payload, separators=(',', ':')).encode()
    signature = hmac.new(secret, body, hashlib.sha256).hexdigest()
    cls = http.client.HTTPSConnection if url.scheme == 'https' else http.client.HTTPConnection
    conn = cls(url.hostname, url.port, timeout=20)
    status = 0
    try:
        target = (url.path or '/') + ('?'+url.query if url.query else '')
        conn.request('POST', target, body, {'Content-Type': 'application/json',
                                            paths.signature_header: 'sha256='+signature})
        status = conn.getresponse().status
    finally:
        conn.close()
        with core['transaction'](db):
            core['record'](db, 'delivery', payload['batch'], None, None, 'http-'+str(status), now, payload['batch'])
    if not 200 <= status < 300:
        raise ValueError('delivery failed')
