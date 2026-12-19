import subprocess
import sys
import unittest
from pathlib import Path


SERVER = Path(__file__).resolve().parents[1] / 'src' / 'tt' / 'ui' / 'server.py'


class CompatImportTests(unittest.TestCase):
    def test_server_help_runs_as_isolated_script(self):
        result = subprocess.run(
            [sys.executable, '-I', str(SERVER), '--help'],
            capture_output=True,
            text=True,
            check=False,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('usage:', result.stdout)


if __name__ == '__main__':
    unittest.main()
