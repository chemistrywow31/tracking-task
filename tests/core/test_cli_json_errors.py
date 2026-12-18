"""mv2 PR-0: every `track` failure is one JSON line on stderr with a known exit status. Temporary DB only."""
import ast
import contextlib
import io
import json
import os
from pathlib import Path
import sqlite3
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest import mock
from ttenv import BIN, load  # noqa: E402

core = load('track')
merge = load('merge')


class Base(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name).resolve()
        self.db_path = self.root/'tasks.sqlite3'

    def track(self, *args):
        return subprocess.run([str(BIN/'track'), '--db', str(self.db_path), *args], capture_output=True, text=True)

    def one_line(self, result, status, code):
        self.assertEqual(result.returncode, status, result.stderr)
        self.assertEqual(result.stdout, '')
        self.assertNotIn('Traceback', result.stderr)
        lines = result.stderr.splitlines()
        self.assertEqual(len(lines), 1, result.stderr)
        payload = json.loads(lines[0])
        self.assertEqual(payload['error'], code)
        self.assertIn('message', payload)
        self.assertIsInstance(payload['detail'], dict)
        return payload


class Usage(Base):
    def test_missing_required_flag(self):
        payload = self.one_line(self.track('merged', '--task', 't'), 2, 'usage_error')
        self.assertIn('required', payload['message'])
        self.assertEqual(payload['detail']['command'], 'merged')

    def test_invalid_choice(self):
        payload = self.one_line(self.track('add', '--task', 'x', '--project', 'p', '--title', 't',
                                           '--state', 'nonsense', '--next-action', 'n', '--segment', 'dev'), 2, 'usage_error')
        self.assertIn('invalid choice', payload['message'])

    def test_unknown_subcommand(self):
        payload = self.one_line(self.track('no-such-command'), 2, 'usage_error')
        self.assertIsNone(payload['detail']['command'])

    def test_shared_receipt_needs_reason(self):
        payload = self.one_line(self.track('merged', '--task', 't', '--expect-rev', '1', '--scope', 't-r1',
                                           '--branch', 'main', '--evidence', 'abcdef12', '--shared-receipt'),
                                2, 'usage_error')
        self.assertIn('--shared-receipt requires --reason', payload['message'])
        self.assertEqual(payload['detail']['command'], 'merged')

    def test_help_still_prints_help(self):
        result = self.track('--help')
        self.assertEqual(result.returncode, 0)
        self.assertIn('usage:', result.stdout)
        self.assertEqual(result.stderr, '')


class Refusals(Base):
    def test_existing_refusal_code_unchanged(self):
        core['connect'](self.db_path).close()
        payload = self.one_line(self.track('add', '--task', 'demo-1', '--project', 'demo', '--title', 't',
                                           '--state', 'ready', '--next-action', 'n', '--segment', 'dev'), 4, 'add_invalid')
        self.assertNotIn('internal', payload['error'])

    def test_real_sqlite_failure_is_exit_3(self):
        self.db_path = self.root  # a directory cannot be opened as a database
        payload = self.one_line(self.track('show', '--task', 'x'), 3, 'db_error')
        self.assertNotIn(str(self.root), payload['message'])


class BadProfile(Base):
    def test_unsafe_profile_is_config_error(self):
        profile = self.root/'profile.json'
        profile.write_text('{}')
        profile.chmod(0o644)
        env = dict(os.environ, GG_TRACKING_PROFILE=str(profile))
        result = subprocess.run([str(BIN/'track'), '--db', str(self.db_path), 'show', '--task', 'x'],
                                capture_output=True, text=True, env=env)
        payload = self.one_line(result, 3, 'config_error')
        self.assertEqual(payload['message'], 'ValueError: unsafe profile permissions')

    def test_missing_profile_hides_path(self):
        env = dict(os.environ, GG_TRACKING_PROFILE=str(self.root/'nope.json'))
        result = subprocess.run([str(BIN/'track'), '--db', str(self.db_path), 'show', '--task', 'x'],
                                capture_output=True, text=True, env=env)
        payload = self.one_line(result, 3, 'config_error')
        self.assertEqual(payload['message'], 'FileNotFoundError')


class CatchAll(Base):
    def invoke(self, exc):
        """Run track in-process with main() raising exc; returns (status, stdout, stderr)."""
        def boom():
            raise exc
        out, err = io.StringIO(), io.StringIO()
        state = self.root/'state'
        with mock.patch.dict(core, main=boom), mock.patch.object(core['paths'], 'state', state), \
                mock.patch.object(sys, 'argv', ['track', 'show']), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            with self.assertRaises(SystemExit) as caught:
                core['run']()
        return caught.exception.code, out.getvalue(), err.getvalue()

    def check(self, exc, status, code):
        result = subprocess.CompletedProcess([], *self.invoke(exc))
        return self.one_line(result, status, code)

    def test_unexpected_exception_is_exit_1_and_logged(self):
        payload = self.check(RuntimeError('kaboom https://hooks.example.invalid/secret'), 1, 'internal_error')
        self.assertTrue(payload['message'].startswith('RuntimeError: kaboom'))
        self.assertNotIn('hooks.example', payload['message'])
        log = self.root/'state'/'logs'/'cli-errors.log'
        self.assertTrue(log.is_file())
        self.assertEqual(stat.S_IMODE(log.stat().st_mode), 0o600)
        text = log.read_text()
        self.assertIn('Traceback', text)
        self.assertIn('RuntimeError', text)
        self.assertNotIn('hooks.example', text)

    def in_command(self, target, exc, argv):
        """Run a real command in-process with an inner function (target) raising exc."""
        core['connect'](self.db_path).close()

        def boom(*args, **kwargs):
            raise exc
        out, err = io.StringIO(), io.StringIO()
        with mock.patch.dict(core, {target: boom, 'COMMAND': None}), mock.patch.object(core['paths'], 'state', self.root/'state'), \
                mock.patch.object(sys, 'argv', ['track', '--db', str(self.db_path), *argv]), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            with self.assertRaises(SystemExit) as caught:
                core['run']()
        return subprocess.CompletedProcess([], caught.exception.code, out.getvalue(), err.getvalue())

    ADD = ['add', '--task', 'x', '--project', 'p', '--title', 't', '--state', 'ready', '--next-action', 'n',
           '--segment', 'dev']
    LOG = property(lambda self: self.root/'state'/'logs'/'cli-errors.log')

    def test_runtime_error_inside_a_real_command(self):
        """AT-F3c(1): RuntimeError deep in add_task goes through add_main's own handler."""
        self.one_line(self.in_command('add_task', RuntimeError('injected in add'), self.ADD), 1, 'error')
        self.assertEqual(stat.S_IMODE(self.LOG.stat().st_mode), 0o600)
        text = self.LOG.read_text()
        self.assertIn('injected in add', text)
        self.assertIn('add_task', text)
        self.assertTrue(text.split('\n', 1)[0].endswith(' add'))

    def test_in_command_raw_exceptions_map_by_class(self):
        self.one_line(self.in_command('add_task', OSError('disk'), self.ADD), 3, 'error')
        self.one_line(self.in_command('add_task', sqlite3.OperationalError('locked'), self.ADD), 3, 'error')
        self.one_line(self.in_command('add_task', ValueError('bad'), self.ADD), 4, 'error')
        self.one_line(self.in_command('add_task', KeyError('k'), self.ADD), 4, 'error')
        self.one_line(self.in_command('reader', OSError('gone'), ['model', 'history', 'nope']), 3, 'error')
        self.assertFalse(self.LOG.exists())

    def test_migrate_required_is_3_everywhere(self):
        exc = ValueError('請先執行 track migrate')
        inner = self.one_line(self.in_command('add_task', exc, self.ADD), 3, 'migrate_required')
        top = self.check(exc, 3, 'migrate_required')
        self.assertEqual(inner, top)

    def test_same_answer_top_level_and_in_command(self):
        for exc, status, code in ((ValueError('task revision changed'), 5, 'task revision changed'),
                                  (ValueError('unknown task'), 1, 'missing')):
            inner = self.one_line(self.in_command('add_task', exc, self.ADD), status, code)
            self.assertEqual(self.check(exc, status, code), inner)

    def test_ui_error_keeps_detail(self):
        payload = self.check(core['ui']['Error'](409, 'revision', 'stale', current=3), 5, 'revision')
        self.assertEqual(payload['detail'], dict(current=3))

    def test_long_message_truncated(self):
        payload = self.check(RuntimeError('x'*2000), 1, 'internal_error')
        self.assertEqual(len(payload['message']), 500)

    def test_os_and_sqlite_errors_are_exit_3(self):
        self.check(OSError('disk'), 3, 'io_error')
        self.check(sqlite3.OperationalError('locked'), 3, 'db_error')

    def test_validation_errors_are_exit_4(self):
        payload = self.check(ValueError('bad input'), 4, 'validation_error')
        self.assertEqual(payload['message'], 'track: ValueError: bad input')
        payload = self.check(merge['MergeError']('not on configured merge ref'), 4, 'merge_refused')
        self.assertEqual(payload['message'], 'track: merged refused: not on configured merge ref')

    def test_revision_is_exit_5(self):
        self.check(ValueError('task revision changed'), 5, 'task revision changed')

    def test_scrubber(self):
        for secret in ('access_token=abc123', 'client_secret=abc123', 'Bearer abc123',
                       'https://hooks.example.invalid/abc123', 'GG_X_WEBHOOK_TOKEN=abc123', 'Authorization: abc123',
                       'Authorization: Bearer abc123', '"access_token": "abc123"', "{'client_secret': 'abc123'}",
                       'Authorization: token abc123', '"Authorization": "token abc123"',
                       'Authorization: Digest username="u", response="abc123"', 'password: "hunter abc123"',
                       "password: 'hunter abc123'", '"password": "a\\"abc123"', "'password': 'a\\'abc123'",
                       'password="x"abc123'):
            self.assertNotIn('abc123', core['scrub'](secret), secret)
            payload = self.check(ValueError('bad '+secret), 4, 'validation_error')
            self.assertNotIn('abc123', payload['message'], secret)
        self.assertEqual(core['scrub']('task revision changed'), 'task revision changed')

    def test_bin_track_scrubber_matches_cli(self):
        tree = ast.parse((BIN/'track').read_text())
        copy, = [ast.literal_eval(node.value) for node in ast.walk(tree)
                 if isinstance(node, ast.Assign) and getattr(node.targets[0], 'id', None) == 'SECRET']
        self.assertEqual(copy, core['SECRET'].pattern)

    def test_refusal_keeps_its_mapping(self):
        self.check(core['Refusal']('revision', 'stale'), 5, 'revision')
        self.check(core['Refusal']('add_invalid', 'bad'), 4, 'add_invalid')

    def test_interrupt_is_130(self):
        self.check(KeyboardInterrupt(), 130, 'interrupted')

    def test_int_system_exit_passes_through(self):
        status, out, err = self.invoke(SystemExit(4))
        self.assertEqual((status, out, err), (4, '', ''))

    def test_no_log_for_expected_errors(self):
        self.check(ValueError('bad input'), 4, 'validation_error')
        self.assertFalse((self.root/'state'/'logs'/'cli-errors.log').exists())


if __name__ == '__main__':
    unittest.main()
