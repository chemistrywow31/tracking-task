"""PR1 import-compat: cross-platform helpers, every tt module importable, explicit UTF-8 reads.
Standalone (no ttenv sandbox needed): touches only a temporary directory."""
import ast
import importlib
import os
from pathlib import Path
import pkgutil
import subprocess
import sys
import tempfile
import unittest

SRC = Path(__file__).resolve().parents[2] / 'src'
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

from tt import compat  # noqa: E402


class CompatHelpers(unittest.TestCase):
    def test_flags_are_ints_and_posix_values_preserved(self):
        for name in ('O_NOFOLLOW', 'O_NONBLOCK', 'O_DIRECTORY'):
            self.assertIsInstance(getattr(compat, name), int)
            self.assertEqual(getattr(compat, name), getattr(os, name, 0))

    def test_fchmod_is_safe(self):
        with tempfile.TemporaryDirectory() as d:
            fd = os.open(os.path.join(d, 'f'), os.O_RDWR | os.O_CREAT, 0o600)
            try:
                compat.fchmod(fd, 0o600)  # must never raise, even where os.fchmod is missing
            finally:
                os.close(fd)

    def test_flock_exclusive_contention_and_release(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'x.lock')
            a = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
            b = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
            try:
                compat.flock(a, nonblock=True)
                with self.assertRaises(BlockingIOError):
                    compat.flock(b, nonblock=True)
                compat.funlock(a)
                compat.flock(b, nonblock=True)
                compat.funlock(b)
            finally:
                os.close(a)
                os.close(b)

    def test_flock_accepts_file_objects(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, 'y.lock'), 'a') as f:
                compat.flock(f)
                compat.funlock(f)


class ServerEntryPoint(unittest.TestCase):
    def test_help_runs_as_isolated_script(self):
        server = Path(__file__).resolve().parents[2] / 'src' / 'tt' / 'ui' / 'server.py'
        env = {name: value for name, value in os.environ.items() if not name.startswith('TT_')}
        with tempfile.TemporaryDirectory() as home:
            env['HOME'] = home
            result = subprocess.run(
                [sys.executable, '-IB', str(server), '--help'],
                capture_output=True,
                text=True,
                check=False,
                env=env,
                timeout=10,
            )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('usage:', result.stdout)


class EveryModuleImports(unittest.TestCase):
    def test_import_all_tt_modules(self):
        import tt
        failed = []
        for m in pkgutil.walk_packages(tt.__path__, 'tt.'):
            try:
                importlib.import_module(m.name)
            except Exception as exc:  # noqa: BLE001
                failed.append((m.name, type(exc).__name__, str(exc)[:80]))
        self.assertEqual(failed, [])


class ExplicitEncoding(unittest.TestCase):
    def test_no_bare_read_text_in_src(self):
        bad = []
        # PR1 scope: all of src/tt plus the test files already fixed; other tests/ files are tracked separately.
        tests = Path(__file__).resolve().parent
        files = list((SRC / 'tt').rglob('*.py')) + [tests / 'test_mcp_server.py', Path(__file__)]
        for path in files:
            for node in ast.walk(ast.parse(path.read_text(encoding='utf-8'))):
                if (isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute)
                        and node.func.attr == 'read_text' and not node.args
                        and not any(k.arg == 'encoding' for k in node.keywords)):
                    bad.append(f'{path.name}:{node.lineno}')
        self.assertEqual(bad, [])

    def test_no_bare_fcntl_import(self):
        bad = []
        for path in (SRC / 'tt').rglob('*.py'):
            if path.name == 'compat.py':
                continue
            for node in ast.walk(ast.parse(path.read_text(encoding='utf-8'))):
                if isinstance(node, ast.Import) and any(a.name == 'fcntl' for a in node.names):
                    bad.append(f'{path.relative_to(SRC)}:{node.lineno}')
        self.assertEqual(bad, [])


if __name__ == '__main__':
    unittest.main()
