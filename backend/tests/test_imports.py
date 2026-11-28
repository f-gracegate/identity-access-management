"""Every module imports: catches stale code left behind from earlier projects."""

import importlib
import pkgutil

import app


def test_every_module_imports():
    failures = []
    for mod in pkgutil.walk_packages(app.__path__, "app."):
        try:
            importlib.import_module(mod.name)
        except Exception as exc:  # noqa: BLE001
            failures.append(f"{mod.name}: {exc!r}")
    assert failures == []
