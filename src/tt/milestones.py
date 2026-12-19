"""Shared milestone write (track consume/merged and the spec hand-off). A leaf module: it imports nothing
from tt, so cli and spec_delivery can both use it without an import cycle."""
from pathlib import Path

# Query ④ of queries.sql (same split as cli.SQL): which waiting children this milestone unlocks.
UNLOCK = [s.strip() for s in (Path(__file__).resolve().parent/'queries.sql').read_text(encoding='utf-8').split(';') if s.strip()][3]


def milestone(db, t, kind, scope, at, evidence):
    """Record milestone (t, kind, scope) once and move children waiting only on it to ready (CAS on rev)."""
    db.execute('INSERT OR IGNORE INTO milestone VALUES (?,?,?,?,?)', (t, kind, scope, evidence, at))
    for child in db.execute(UNLOCK, dict(parent=t, kind=kind, scope=scope)).fetchall():
        if db.execute("""UPDATE task SET state='ready',wait_for=NULL,last_action='前置齊備',last_at=?,check_at=?,
            rev=rev+1 WHERE id=? AND rev=?""", (at, at, child['id'], child['rev'])).rowcount != 1:
            raise ValueError('task revision changed')
