"""Locate the checkout and load tracker modules as dicts (the module globals).

Tests must run inside the sandbox prepared by scripts/test: a temporary HOME, a
synthetic profile and no access to real state. Importing this module checks that.
"""
import importlib
import os
from pathlib import Path
import sys
import tempfile

REPO = Path(__file__).resolve().parents[2]
SRC = REPO/'src'
BIN = REPO/'bin'
FIXTURES = REPO/'fixtures'
EXAMPLES = REPO/'examples'
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))

_home = Path(os.environ.get('HOME', '/')).resolve()
if os.environ.get('TT_TEST_SANDBOX') != '1' or not _home.is_relative_to(Path(tempfile.gettempdir()).resolve()):
    raise RuntimeError('run the suites through scripts/test (sandboxed HOME and profile)')

MODULES = {'track': 'tt.cli', 'reconcile': 'tt.reconcile', 'event-source': 'tt.event_source',
           'import-existing': 'tt.import_existing', 'delivery': 'tt.delivery', 'shadow': 'tt.shadow',
           'legacy': 'tt.legacy_from_ccwatch', 'quota': 'tt.quota', 'migrate': 'tt.migrate',
           'catalog': 'tt.catalog', 'routing': 'tt.routing', 'store': 'tt.ui.store', 'server': 'tt.ui.server',
           'paths': 'tt.paths', 'merge': 'tt.merge'}


def load(name):
    return vars(importlib.import_module(MODULES[name]))
