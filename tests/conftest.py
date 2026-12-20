"""Shared fixtures for the Plan Usage tests. Everything is offline: no network, no real credentials,
no real Hermes home. Hermes core modules the backend imports are replaced with small fakes."""

from __future__ import annotations

import importlib.util
import sys
import types
import uuid
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent


def load_api():
    spec = importlib.util.spec_from_file_location("plan_usage_api", ROOT / "dashboard" / "plugin_api.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture
def api(tmp_path, monkeypatch):
    """A fresh backend module whose settings live in tmp_path and whose caches start empty."""
    module = load_api()
    monkeypatch.setattr(module, "_config_path", lambda: tmp_path / "plugin-data" / "settings.json")
    monkeypatch.setattr(module, "_spawn", lambda tag, fn: fn())  # run background jobs inline
    return module


@pytest.fixture
def fake_module(monkeypatch):
    """Install a fake ``a.b.c`` module (and fake parents when the real ones are not importable)."""

    def install(dotted: str, **attrs):
        parts = dotted.split(".")
        for i in range(1, len(parts)):
            parent = ".".join(parts[:i])
            if parent in sys.modules:
                continue
            try:
                importlib.import_module(parent)
            except Exception:
                pkg = types.ModuleType(parent)
                pkg.__path__ = []  # mark as package
                monkeypatch.setitem(sys.modules, parent, pkg)
        mod = types.ModuleType(dotted)
        for k, v in attrs.items():
            setattr(mod, k, v)
        monkeypatch.setitem(sys.modules, dotted, mod)
        return mod

    return install


class FakeEntry(types.SimpleNamespace):
    """Stand-in for agent.credential_pool.PooledCredential. Carries a token so tests can prove the
    backend never returns or forwards it."""


class FakePool:
    """Stand-in for CredentialPool. ``move_entry`` renumbers priorities like core does; ``pinned``
    ids are re-sorted back to the front afterwards, like core's anthropic manual-first ordering."""

    def __init__(self, entries, pinned=()):
        self._entries = list(entries)
        self._renumber()
        self.pinned = set(pinned)
        self.moves = []
        self.move_result_none = False

    def _renumber(self):
        for p, e in enumerate(self._entries):
            e.priority = p

    def entries(self):
        return list(self._entries)

    def move_entry(self, entry_id, position):
        self.moves.append((entry_id, position))
        if self.move_result_none:
            return None
        target = next(e for e in self._entries if e.id == entry_id)
        rest = [e for e in self._entries if e.id != entry_id]
        rest.insert(position, target)
        rest.sort(key=lambda e: 0 if e.id in self.pinned else 1)  # stable: pinned rows stay first
        self._entries = rest
        self._renumber()
        return target


@pytest.fixture
def pools(fake_module):
    """Fake ``agent.credential_pool`` with per-provider pools; returns the provider -> FakePool map.

    ``state["factories"][provider]`` (a zero-arg callable) makes every ``load_pool`` call build a new
    pool, the way core re-seeds borrowed rows with fresh ids in a named profile."""
    state = {"pools": {}, "factories": {}, "loaded": [], "strategy": "fill_first", "raise": False}

    def load_pool(provider):
        if state["raise"]:
            raise RuntimeError("pool unreadable")
        if provider in state["factories"]:
            pool = state["factories"][provider]()
            state["loaded"].append(pool)
            return pool
        return state["pools"].setdefault(provider, FakePool([]))

    fake_module("agent.credential_pool", STATUS_DEAD="dead", STATUS_EXHAUSTED="exhausted",
                load_pool=load_pool, get_pool_strategy=lambda provider: state["strategy"])
    return state


def entry(eid, label, status=None, token="tok-SECRET-VALUE", source="manual", auth_type="oauth"):
    return FakeEntry(id=eid, label=label, last_status=status, priority=0, access_token=token,
                     runtime_api_key=token, source=source, auth_type=auth_type)


def fresh_id() -> str:
    return uuid.uuid4().hex[:6]


# ── fake Hermes store reader for the usage route (tests/test_usage.py) ───────

class FakeStoreContention(Exception):
    """Stand-in for persistence.StoreContention (another connection holds the store)."""


class _FakeAnalytics:
    def __init__(self, spec, calls):
        self.spec, self.calls = spec, calls

    def _filter(self, rows, started_since, by_session):
        if self.spec.get("ignore_cutoff"):
            return list(rows)
        if by_session:
            keep = {s["id"] for s in self.spec["sessions"] if (s.get("started_at") or 0) >= started_since}
            return [r for r in rows if r.get("session_id") in keep]
        return [s for s in rows if (s.get("started_at") or 0) >= started_since]

    def insight_model_usage(self, *, started_since, source=None):
        self.calls.append(("model_usage", started_since))
        return self._filter(self.spec["model_rows"], started_since, True)

    def insight_sessions(self, *, started_since, source=None):
        self.calls.append(("sessions", started_since))
        if self.spec.get("raise_in_read") is not None:
            raise self.spec["raise_in_read"]
        return self._filter(self.spec["sessions"], started_since, False)


@pytest.fixture
def usage_core(fake_module, tmp_path):
    """Fake ``persistence_assembly`` + ``persistence`` + ``hermes_constants`` over a temp Hermes root.

    ``state["stores"][<home path str>]`` = {"model_rows": [...], "sessions": [...], "raise": exc|None,
    "delay": seconds, "ignore_cutoff": bool}. ``state["add_profile"](name)`` makes a live named profile;
    ``state["store"](home, ...)`` registers its store. ``state["home"]`` is the current (active) home."""
    import contextlib
    import re
    import time as _time

    root = tmp_path / "hroot"
    root.mkdir()
    (root / "config.yaml").write_text("{}\n", encoding="utf-8")
    state = {"root": root, "home": root, "stores": {}, "calls": [], "opened": [], "closed": 0}

    def add_profile(name, live=True):
        home = root / "profiles" / name
        home.mkdir(parents=True)
        if live:
            (home / "config.yaml").write_text("{}\n", encoding="utf-8")
        return home

    def store(home, model_rows=(), sessions=(), **extra):
        state["stores"][str(Path(home))] = {"model_rows": list(model_rows), "sessions": list(sessions), **extra}

    state["add_profile"], state["store"] = add_profile, store

    def profile_scope(profile=None, *, home=None):
        return types.SimpleNamespace(profile_dir=Path(home))

    def store_exists(scope):
        return str(scope.profile_dir) in state["stores"]

    @contextlib.contextmanager
    def open_persistence_reader(target, *, patience_s=None, check_drift=False):
        spec = state["stores"][str(Path(target))]
        state["opened"].append((Path(target).name, patience_s))
        try:
            if spec.get("delay"):
                _time.sleep(spec["delay"])
            if spec.get("raise") is not None:
                raise spec["raise"]
            yield types.SimpleNamespace(usage_analytics=_FakeAnalytics(spec, state["calls"]))
        finally:
            state["closed"] += 1

    def profile_name_for_home(path):
        p = Path(path)
        if p == root:
            return "default"
        return p.name if p.parent.name == "profiles" else None

    fake_module("persistence_assembly", open_persistence_reader=open_persistence_reader,
                store_exists=store_exists, profile_scope=profile_scope)
    fake_module("persistence", StoreContention=FakeStoreContention)
    fake_module("hermes_constants", get_default_hermes_root=lambda: state["root"],
                get_hermes_home=lambda: state["home"], PROFILE_ID_RE=re.compile(r"^[a-z0-9][a-z0-9_-]{0,63}$"),
                named_profile_is_live=lambda p: Path(p).is_dir() and (Path(p) / "config.yaml").is_file(),
                profile_name_for_home=profile_name_for_home)
    return state


# ── fake gateway status + outbound send + core usage fetch (tests/test_alerts.py) ──

@pytest.fixture
def push_core(fake_module, tmp_path):
    """Fake ``gateway.status``, ``gateway.outbound.send``, ``hermes_constants`` and
    ``agent.account_usage.fetch_account_usage``.

    ``state["record"]`` is the gateway_state.json content (None = gateway not running); by default this
    test process IS the gateway and the default profile's phone is paired. ``state["profile_records"]``
    maps a named profile to its own ``profiles/<name>/gateway_state.json``. ``runtime_status_pid_is_live``
    says a record is live when its pid is in ``state["live_pids"]`` (core never deletes the file).
    ``state["result"]`` is what ``send_message_tool`` returns (dict, JSON-encoded like core),
    ``state["sent"]`` collects messages, ``state["on_send"]`` (callable(args)) runs before each send.
    ``state["snapshots"][provider]`` is what ``fetch_account_usage`` returns; ``state["fetches"]`` logs calls
    (``state["fetch_kwargs"]`` their keyword arguments).
    ``state["profile"](name)`` switches the active profile home."""
    import json as _json
    import os as _os

    root = tmp_path / "hroot"
    root.mkdir(exist_ok=True)
    state = {"root": root, "home": root, "sent": [], "result": {"success": True}, "raise": None,
             "record": {"pid": _os.getpid(), "platforms": {"push": {"state": "connected"}}},
             "profile_records": {}, "live_pids": {_os.getpid()}, "on_send": None,
             "status_paths": [], "snapshots": {}, "fetches": [], "fetch_kwargs": []}

    def profile(name):
        state["home"] = root if name == "default" else root / "profiles" / name
        state["home"].mkdir(parents=True, exist_ok=True)

    state["profile"] = profile

    def read_runtime_status(path=None):
        state["status_paths"].append(path)
        if path is not None and Path(path).parent != root:
            rec = state["profile_records"].get(Path(path).parent.name)
        else:
            rec = state["record"]
        return _json.loads(_json.dumps(rec)) if rec is not None else None

    def runtime_status_pid_is_live(record):
        return isinstance(record, dict) and record.get("pid") in state["live_pids"]

    def send_message_tool(args, **kw):
        if state["on_send"] is not None:
            state["on_send"](args)
        if state["raise"] is not None:
            raise state["raise"]
        state["sent"].append(dict(args))
        return _json.dumps(state["result"])

    def fetch_account_usage(provider, **kw):
        state["fetches"].append(provider)
        state["fetch_kwargs"].append(dict(kw))
        snap = state["snapshots"].get(provider)
        if isinstance(snap, Exception):
            raise snap
        return snap

    def profile_name_for_home(path):
        p = Path(path)
        if p == root:
            return "default"
        return p.name if p.parent.name == "profiles" else None

    fake_module("gateway.status", read_runtime_status=read_runtime_status,
                runtime_status_pid_is_live=runtime_status_pid_is_live)
    fake_module("gateway.outbound.send", send_message_tool=send_message_tool)
    fake_module("agent.account_usage", fetch_account_usage=fetch_account_usage)
    fake_module("hermes_constants", get_default_hermes_root=lambda: root, get_hermes_home=lambda: state["home"],
                profile_name_for_home=profile_name_for_home)
    return state


def usage_snapshot(windows, fetched_at=None, unavailable_reason=None):
    """Stand-in for agent.account_usage.AccountUsageSnapshot (windows = [(label, used, reset_dt)])."""
    from datetime import datetime, timezone

    return types.SimpleNamespace(
        provider="x", source="test", fetched_at=fetched_at or datetime.now(timezone.utc),
        unavailable_reason=unavailable_reason,
        windows=tuple(types.SimpleNamespace(label=lbl, used_percent=used, reset_at=reset, scope="account")
                      for lbl, used, reset in windows))
