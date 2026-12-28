"""Regression tests for H3: retiring open decision cards in CLI card-reply and refresh timeout."""

import tempfile
import unittest
from pathlib import Path

from ttenv import load

core = load('track')


class DecisionCardRetireTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory(prefix='tt-h3-test-')
        self.addCleanup(self.folder.cleanup)
        self.db_path = str(Path(self.folder.name) / 'tasks.sqlite3')
        self.db = core['connect'](self.db_path)
        self.addCleanup(self.db.close)

    def _add_task(self, key, state, project='demo'):
        with core['transaction'](self.db):
            self.db.execute(
                """INSERT INTO task(id,project,title,state,driver,next_action,last_action,last_at,check_at)
                   VALUES (?,?,?,?,?,'next','init',200,200)""",
                (key, project, key, state, 'dispatcher'),
            )

    def _cmd(self, *args, now=200):
        parsed = core['parser']().parse_args(list(args))
        with core['transaction'](self.db):
            return core['handle_command'](self.db, parsed, now)

    def test_card_reply_retires_remaining_decision_card_only(self):
        self._add_task('t-mix', 'ready', 'demo')
        self._cmd('open-card', '--task', 't-mix', '--expect-rev', '1', '--card', 'c-deploy', '--scope', 'deploy_auth')
        with core['transaction'](self.db):
            self.db.execute(
                """INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)
                   VALUES ('c-dec','t-mix','decision','拍板題？','["A","B"]','A','背景','A','open',?)""",
                (200 + 14400,),
            )
            self.db.execute(
                """INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)
                   VALUES ('c-other','t-mix','push-r2','另一張確認卡？','["approve","pause"]','pause','保護','pause','open',?)""",
                (200 + 14400,),
            )

        self._cmd('card-reply', '--card', 'c-deploy', '--choice', 'approve', '--reply', 'rep-deploy')
        self.assertEqual(core['one'](self.db, 't-mix')['state'], 'review')
        c_deploy = self.db.execute("SELECT status, answer, rev FROM card WHERE id='c-deploy'").fetchone()
        c_dec = self.db.execute("SELECT status, answer, rev, used_at FROM card WHERE id='c-dec'").fetchone()
        c_other = self.db.execute("SELECT status, rev FROM card WHERE id='c-other'").fetchone()
        self.assertEqual((c_deploy['status'], c_deploy['answer'], c_deploy['rev']), ('answered', 'approve', 2))
        self.assertEqual((c_dec['status'], c_dec['answer'], c_dec['rev']), ('skipped', 'state->review', 2))
        self.assertIsNotNone(c_dec['used_at'])
        self.assertEqual((c_other['status'], c_other['rev']), ('open', 1))

    def test_refresh_timeout_retires_decision_card_without_metrics_and_keeps_non_decision_cards(self):
        # 1) pause_project decision-scope card times out -> blocked, card skipped, no card-overdue wake
        self._add_task('t-to-dec', 'decision', 'review_gate')
        with core['transaction'](self.db):
            self.db.execute(
                """INSERT INTO card(id,task_id,action_scope,question,options,advice,reason,fallback,status,due_at)
                   VALUES ('c-to-dec','t-to-dec','decision','逾時拍板題？','["A","B"]','A','背景','A','open',?)""",
                (200 + 100,),
            )
        wakes = self._cmd('claim', now=200 + 100)
        self.assertEqual(core['one'](self.db, 't-to-dec')['state'], 'blocked')
        c_to = self.db.execute("SELECT status, answer, rev, used_at FROM card WHERE id='c-to-dec'").fetchone()
        self.assertEqual((c_to['status'], c_to['answer'], c_to['rev']), ('skipped', 'state->blocked', 2))
        self.assertIsNotNone(c_to['used_at'])
        self.assertFalse(any(w['task'] == 't-to-dec' and w['reason'] == 'card-overdue' for w in wakes))

        # 2) pause_project push-r1 card times out -> blocked, card stays open, emits card-overdue, still replyable
        self._add_task('t-to-push', 'blocked', 'review_gate')
        self._cmd('open-card', '--task', 't-to-push', '--expect-rev', '1', '--card', 'c-to-push', '--scope', 'push-r1')
        wakes2 = self._cmd('claim', now=200 + 14400)
        self.assertTrue(any(w['task'] == 't-to-push' and w['reason'] == 'card-overdue' for w in wakes2))
        self._cmd('card-reply', '--card', 'c-to-push', '--choice', 'skip', '--reply', 'rep-push')
        self.assertEqual(core['one'](self.db, 't-to-push')['state'], 'blocked')
        self.assertEqual(self.db.execute("SELECT answer FROM card WHERE id='c-to-push'").fetchone()[0], 'pause')


if __name__ == '__main__':
    unittest.main()
