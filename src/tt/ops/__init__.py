"""Generic, config-driven factory operations (sync, sense, sre, verify-merge, gc, hook-ping)."""

from __future__ import annotations

import importlib

__all__ = ["gc_cli", "hook_ping", "sense_cli", "sre_cli", "sync_cli", "verify_merge"]


def __getattr__(name: str):
    """Lazy-load submodules so `python3 -m tt.ops.hook_ping` avoids eager import overhead."""
    if name in __all__:
        mod = importlib.import_module(f".{name}", __name__)
        globals()[name] = mod
        return mod
    raise AttributeError(f"module {__name__!r} has no attribute {name!r}")
