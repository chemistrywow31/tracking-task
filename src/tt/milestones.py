"""Shared milestone write (track consume/merged and the spec hand-off). A leaf module: it imports nothing
from tt, so cli and spec_delivery can both use it without an import cycle."""
from pathlib import Path

# Query ④ of queries.sql (same split as cli.SQL): which waiting children this milestone unlocks.
UNLOCK = [s.strip() for s in (Path(__file__).resolve().parent/'queries.sql').read_text().split(';') if s.strip()][3]


def milestone(db, t, kind, scope, at, evidence):
    """Record milestone (t, kind, scope) once and move children waiting only on it to ready (CAS on rev)."""
    db.execute('INSERT OR IGNORE INTO milestone VALUES (?,?,?,?,?)', (t, kind, scope, evidence, at))
    for child in db.execute(UNLOCK, dict(parent=t, kind=kind, scope=scope)).fetchall():
        if db.execute("""UPDATE task SET state='ready',wait_for=NULL,last_action='前置齊備',last_at=?,check_at=?,
            rev=rev+1 WHERE id=? AND rev=?""", (at, at, child['id'], child['rev'])).rowcount != 1:
            raise ValueError('task revision changed')


def retire_open_cards(conn, task_id, *, prev_state, new_state, now):
    """Retire unanswered open cards in the current transaction when leaving ``decision`` or closing.

    Moving to terminal ``closed`` retires all ``open`` cards on the task; leaving ``decision``
    to any other non-closed state retires only ``action_scope = 'decision'`` cards so independent
    confirmation cards (e.g. ``deploy_auth``, ``push-r1``) remain intact. Uses existing ``skipped``
    status (no schema change). No-op when staying in ``decision`` or when no ``card`` table exists.
    """
    if not task_id or new_state == 'decision':
        return 0
    if prev_state != 'decision' and new_state != 'closed':
        return 0
    has_card = conn.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='card'"
    ).fetchone()
    if not has_card:
        return 0
    scope_sql = '' if new_state == 'closed' else " AND action_scope = 'decision'"
    cur = conn.execute(
        f"""
        UPDATE card
        SET status = 'skipped',
            answer = COALESCE(answer, ?),
            rev = rev + 1,
            used_at = COALESCE(used_at, ?)
        WHERE task_id = ? AND status = 'open'{scope_sql}
        """,
        (f'state->{new_state}', int(now), task_id),
    )
    return int(cur.rowcount or 0)
