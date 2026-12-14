"""Tests for the read-only 30-day usage route (GET /usage). Offline: Hermes's store reader and profile
helpers are faked in conftest (``usage_core``); one test uses the real core when it is importable."""

from __future__ import annotations

import json
import math
import os
import re
import sys
from datetime import date, datetime, time as dtime, timedelta
from pathlib import Path

import pytest

from conftest import FakeStoreContention

PLAN_KEYS = {"supported", "generated_at", "tz", "days", "partial", "truncated", "note", "profiles", "rows"}
ROW_KEYS = {"d", "profile", "provider", "model", "calls", "input", "output", "cache_read", "cache_write",
            "reasoning", "est_cost", "actual_cost", "tok_by_status"}
SECRET_BASE = "https://internal-gw.example/v1"


def ts(days_ago: int, hour: int = 12, minute: int = 0) -> float:
    return datetime.combine(date.today() - timedelta(days=days_ago), dtime(hour, minute)).timestamp()


def sess(sid, started, model="model-a", provider="prov-a", inp=0, out=0, cr=0, cw=0, calls=0,
         est=0.0, actual=0.0, status="estimated"):
    return {"id": sid, "source": "cli", "model": model, "started_at": started, "ended_at": None,
            "message_count": 3, "tool_call_count": 0, "input_tokens": inp, "output_tokens": out,
            "cache_read_tokens": cr, "cache_write_tokens": cw, "billing_provider": provider,
            "billing_base_url": SECRET_BASE, "billing_mode": "api", "estimated_cost_usd": est,
            "actual_cost_usd": actual, "cost_status": status, "cost_source": "snapshot", "api_call_count": calls}


def mrow(sid, model="model-a", provider="prov-a", inp=0, out=0, cr=0, cw=0, rs=0, calls=1,
         est=0.0, actual=0.0, status="estimated"):
    return {"session_id": sid, "model": model, "billing_provider": provider, "billing_base_url": SECRET_BASE,
            "billing_mode": "api", "api_call_count": calls, "input_tokens": inp, "output_tokens": out,
            "cache_read_tokens": cr, "cache_write_tokens": cw, "reasoning_tokens": rs,
            "estimated_cost_usd": est, "actual_cost_usd": actual, "cost_status": status, "cost_source": "snapshot"}


def rows_by(data, **match):
    return [r for r in data["rows"] if all(r[k] == v for k, v in match.items())]


# ── support / shape ──────────────────────────────────────────────────────────

def test_import_failure_is_unsupported(api, monkeypatch):
    monkeypatch.setitem(sys.modules, "persistence_assembly", None)  # an older core: module absent
    assert api.build_usage() == {"supported": False, "reason": "needs Hermes 0.23.3 or newer"}


def test_core_without_reader_names_is_unsupported(api, usage_core, fake_module):
    fake_module("persistence_assembly", store_exists=lambda s: True)  # module there, reader missing
    assert api.compute_usage() == {"supported": False, "reason": "needs Hermes 0.23.3 or newer"}


def test_shape_with_no_profiles_folder(api, usage_core):
    usage_core["store"](usage_core["root"], [mrow("s1", inp=10, out=5, est=0.01)], [sess("s1", ts(0), inp=10, out=5, calls=1, est=0.01)])
    data = api.get_usage()
    assert set(data) == PLAN_KEYS
    assert data["supported"] is True and data["partial"] is False and data["truncated"] is False
    assert data["note"] is None and isinstance(data["generated_at"], int)
    assert re.fullmatch(r"UTC[+-]\d\d:\d\d", data["tz"])
    assert data["profiles"] == [{"name": "default", "active": True, "status": "ok"}]
    assert len(data["rows"]) == 1 and set(data["rows"][0]) == ROW_KEYS
    assert set(data["rows"][0]["tok_by_status"]) == {"actual", "estimated", "included", "unknown"}


def test_profiles_listed_sorted_live_valid_only(api, usage_core):
    add = usage_core["add_profile"]
    work, side = add("work"), add("side")
    add("ghost", live=False)        # no identity marker: not a profile
    add("Bad Name")                 # not a valid profile id
    add("default")                  # a named 'default' dir is never a second default
    usage_core["home"] = work
    for h in (usage_core["root"], work, side):
        usage_core["store"](h)
    data = api.compute_usage()
    assert [(p["name"], p["active"]) for p in data["profiles"]] == [("default", False), ("side", False), ("work", True)]
    assert all(p["status"] == "no_data" for p in data["profiles"])


def test_permission_error_on_listing_falls_back_to_current(api, usage_core, monkeypatch):
    work = usage_core["add_profile"]("work")
    usage_core["home"] = work
    usage_core["store"](work, [mrow("s1", inp=4)], [sess("s1", ts(1), inp=4, calls=1)])
    usage_core["store"](usage_core["root"], [mrow("s9", inp=9)], [sess("s9", ts(1), inp=9, calls=1)])
    real_iterdir = Path.iterdir

    def deny(self):
        if self.name == "profiles":
            raise PermissionError("denied")
        return real_iterdir(self)

    monkeypatch.setattr(Path, "iterdir", deny)
    data = api.compute_usage()
    assert data["note"] == "profiles_unreadable"
    assert data["profiles"] == [{"name": "work", "active": True, "status": "ok"}]
    assert sum(r["input"] for r in data["rows"]) == 4
    assert "denied" not in json.dumps(data)


def test_profile_cap_keeps_active(api, usage_core):
    homes = [usage_core["add_profile"](f"p{i:02d}") for i in range(14)]
    usage_core["home"] = homes[-1]
    data = api.compute_usage()
    names = [p["name"] for p in data["profiles"]]
    assert len(names) == api.USAGE_MAX_PROFILES and names[0] == "default" and "p13" in names
    assert data["note"] == "profiles_capped"


def test_profile_without_store_is_missing(api, usage_core):
    usage_core["add_profile"]("side")
    data = api.compute_usage()
    assert {p["name"]: p["status"] for p in data["profiles"]} == {"default": "missing", "side": "missing"}
    assert usage_core["opened"] == []  # a missing store is never opened


def test_busy_and_unreadable_never_leak_text(api, usage_core):
    work, side = usage_core["add_profile"]("work"), usage_core["add_profile"]("side")
    usage_core["store"](usage_core["root"], [mrow("s1", inp=3)], [sess("s1", ts(2), inp=3, calls=1)])
    usage_core["store"](work)
    usage_core["stores"][str(work)]["raise"] = FakeStoreContention("held by pid 4242")
    usage_core["store"](side)
    usage_core["stores"][str(side)]["raise"] = RuntimeError(r"C:\private\home\state.db is malformed")
    data = api.compute_usage()
    assert {p["name"]: p["status"] for p in data["profiles"]} == {"default": "ok", "side": "unreadable", "work": "busy"}
    text = json.dumps(data)
    assert "pid 4242" not in text and "private" not in text and "malformed" not in text
    assert data["partial"] is False


def test_reader_patience_and_closed(api, usage_core):
    usage_core["store"](usage_core["root"], [], [])
    api.compute_usage()
    assert usage_core["opened"] == [("hroot", 1.0)]
    assert usage_core["closed"] == 1


# ── aggregation ──────────────────────────────────────────────────────────────

def test_empty_window_is_no_data(api, usage_core):
    usage_core["store"](usage_core["root"], [], [])
    data = api.compute_usage()
    assert data["profiles"][0]["status"] == "no_data" and data["rows"] == []
    assert len(data["days"]) == 30


def test_old_store_without_usage_rows_uses_session_counters(api, usage_core):
    # A store from before per-call usage rows answers [] for insight_model_usage.
    usage_core["store"](usage_core["root"], [], [sess("s1", ts(3), model="model-old", provider="prov-b",
                                                     inp=100, out=40, cr=7, cw=2, calls=5, est=0.2)])
    data = api.compute_usage()
    [row] = data["rows"]
    assert (row["model"], row["provider"], row["d"]) == ("model-old", "prov-b", 26)
    assert (row["calls"], row["input"], row["output"], row["cache_read"], row["cache_write"]) == (5, 100, 40, 7, 2)
    assert row["est_cost"] == pytest_approx(0.2) and row["tok_by_status"]["estimated"] == 149


def pytest_approx(x):
    class _A:
        def __eq__(self, other):
            return math.isclose(other, x, rel_tol=1e-9, abs_tol=1e-9)
    return _A()


def test_residual_mirrors_core_insights(api, usage_core):
    # Session counters 1000/200, 4 calls; usage rows cover 600/150 over 3 calls on two models; a background
    # task (compression) lives only in the usage rows and must not reduce the residual below 0 for others.
    rows = [mrow("s1", model="model-a", inp=400, out=100, calls=2, est=0.4),
            mrow("s1", model="model-b", provider="prov-b", inp=200, out=50, calls=1, est=0.1),
            mrow("s1", model="model-aux", provider="prov-c", inp=30, out=0, calls=1)]
    usage_core["store"](usage_core["root"], rows, [sess("s1", ts(5), model="model-a", inp=1000, out=200, calls=4, est=0.6)])
    data = api.compute_usage()
    a = rows_by(data, model="model-a")[0]
    # residual: input max(0, 1000-630)=370, output 200-150=50, calls 4-4=0, est 0.6-0.5=0.1
    assert (a["input"], a["output"], a["calls"]) == (400 + 370, 100 + 50, 2)
    assert a["est_cost"] == pytest_approx(0.5)
    assert rows_by(data, model="model-aux")[0]["input"] == 30
    assert sum(r["input"] for r in data["rows"]) == 1000 + 0  # session total; aux counted inside the window total
    assert sum(r["output"] for r in data["rows"]) == 200


def test_cost_statuses_and_mixed(api, usage_core):
    rows = [mrow("s1", model="m-act", inp=10, est=0.1, actual=0.3, status="actual"),
            mrow("s1", model="m-est", inp=20, est=0.2, status="estimated"),
            mrow("s1", model="m-inc", inp=30, status="included"),
            mrow("s1", model="m-unk", inp=40, status="unknown"),
            # mixed group: actual with a real charge, actual stored as 0 (no charge known), included, odd status
            mrow("s1", model="m-mix", inp=5, out=5, est=0.05, actual=0.07, status="actual"),
            mrow("s1", model="m-mix", inp=1, est=0.01, actual=0.0, status="actual"),
            mrow("s1", model="m-mix", inp=8, status="included"),
            mrow("s1", model="m-mix", inp=3, status=None)]
    usage_core["store"](usage_core["root"], rows, [sess("s1", ts(0), inp=0)])
    data = api.compute_usage()
    one = {r["model"]: r for r in data["rows"]}
    assert one["m-act"]["actual_cost"] == pytest_approx(0.3) and one["m-act"]["tok_by_status"]["actual"] == 10
    assert one["m-est"]["actual_cost"] == 0 and one["m-est"]["tok_by_status"]["estimated"] == 20
    assert one["m-inc"]["est_cost"] == 0 and one["m-inc"]["tok_by_status"]["included"] == 30
    assert one["m-unk"]["tok_by_status"]["unknown"] == 40
    mix = one["m-mix"]
    assert mix["tok_by_status"] == {"actual": 11, "estimated": 0, "included": 8, "unknown": 3}
    assert mix["actual_cost"] == pytest_approx(0.07) and mix["est_cost"] == pytest_approx(0.06)


def test_empty_and_unknown_providers_merge(api, usage_core):
    rows = [mrow("s1", provider="", inp=1), mrow("s1", provider="unknown", inp=2), mrow("s1", provider=None, inp=4),
            mrow("s1", provider="Unknown", inp=8)]
    usage_core["store"](usage_core["root"], rows, [sess("s1", ts(0))])
    data = api.compute_usage()
    assert [(r["provider"], r["input"]) for r in data["rows"]] == [("unknown", 15)]


def test_local_day_edges_and_exact_30_days(api, usage_core):
    today = date.today()
    first = today - timedelta(days=29)
    sessions = [sess("late", ts(1, 23, 30)), sess("early", ts(0, 0, 30)),
                sess("first", datetime.combine(first, dtime(0, 0, 30)).timestamp())]
    rows = [mrow("late", model="m-late", inp=1), mrow("early", model="m-early", inp=1), mrow("first", model="m-first", inp=1)]
    usage_core["store"](usage_core["root"], rows, sessions)
    data = api.compute_usage()
    assert len(data["days"]) == 30 and data["days"][0] == first.isoformat() and data["days"][-1] == today.isoformat()
    assert len(set(data["days"])) == 30 and data["days"] == sorted(data["days"])
    assert {r["model"]: r["d"] for r in data["rows"]} == {"m-late": 28, "m-early": 29, "m-first": 0}
    cutoff = datetime.combine(first, datetime.min.time()).timestamp()
    assert usage_core["calls"] and all(c[1] == cutoff for c in usage_core["calls"])


def test_session_started_before_cutoff_excluded(api, usage_core):
    first = date.today() - timedelta(days=29)
    before = datetime.combine(first, datetime.min.time()).timestamp() - 60
    # The fake ignores the cutoff (as if a reader returned extra rows): the plugin still drops them.
    usage_core["store"](usage_core["root"], [mrow("old", model="m-old", inp=999), mrow("new", inp=1)],
                        [sess("old", before, model="m-old", inp=5000, calls=9), sess("new", ts(0), inp=1)],
                        ignore_cutoff=True)
    data = api.compute_usage()
    assert [r["model"] for r in data["rows"]] == ["model-a"]
    assert sum(r["input"] for r in data["rows"]) == 1


def test_names_cut_and_bad_numbers_zeroed(api, usage_core):
    long_name = "m" * 200
    rows = [mrow("s1", model=long_name, inp=None, out=float("nan"), calls=0, est=float("nan"), actual=float("inf")),
            mrow("s1", model="\x00\x1b", inp="abc", out=7, est=-3.0)]
    usage_core["store"](usage_core["root"], rows, [sess("s1", ts(0), out=7)])
    data = api.compute_usage()
    by = {r["model"]: r for r in data["rows"]}
    assert set(by) == {"unknown"}  # the long row has no usage left after cleaning (all zero) and is dropped
    assert by["unknown"]["output"] == 7 and by["unknown"]["est_cost"] == 0
    rows2 = [mrow("s1", model=long_name, inp=5)]
    usage_core["store"](usage_core["root"], rows2, [sess("s1", ts(0))])
    data2 = api.compute_usage()
    assert [len(r["model"]) for r in data2["rows"]] == [80]
    json.dumps(data2, allow_nan=False)


def test_payload_cap_folds_smallest_into_other(api, usage_core):
    sessions = [sess(f"s{d}", ts(d)) for d in range(30)]
    rows = [mrow(f"s{d}", model=f"model-{m:03d}", inp=(m + 1) * 10) for d in range(30) for m in range(100)]
    usage_core["store"](usage_core["root"], rows, sessions)
    data = api.compute_usage()
    assert data["truncated"] is True and len(data["rows"]) <= 2000
    models = {r["model"] for r in data["rows"]}
    assert "other" in models and "model-099" in models and "model-000" not in models
    assert sum(r["input"] for r in data["rows"]) == sum(r["input_tokens"] for r in rows)
    assert len(rows_by(data, model="other")) == 30  # one 'other' row per day


def test_cap_usage_rows_unit(api):
    def row(d, model, tok):
        return {"d": d, "profile": "default", "provider": "p", "model": model, "calls": 1, "input": tok, "output": 0,
                "cache_read": 0, "cache_write": 0, "reasoning": 0, "est_cost": 0.0, "actual_cost": 0.0,
                "tok_by_status": {"actual": 0, "estimated": tok, "included": 0, "unknown": 0}}
    rows = [row(d, m, t) for d in range(3) for m, t in (("big", 100), ("mid", 10), ("tiny", 1))]
    out, truncated = api.cap_usage_rows(rows, cap=6)
    assert truncated and len(out) == 6 and {r["model"] for r in out} == {"big", "other"}
    assert api.cap_usage_rows(rows, cap=9) == (rows, False)


def test_no_paths_base_urls_or_session_ids(api, usage_core):
    work = usage_core["add_profile"]("work")
    usage_core["store"](usage_core["root"], [mrow("sess-secret-1", inp=5)], [sess("sess-secret-1", ts(0), inp=5)])
    usage_core["store"](work, [mrow("sess-secret-2", inp=5)], [sess("sess-secret-2", ts(0), inp=5)])
    text = json.dumps(api.compute_usage())
    for needle in ("sess-secret", "internal-gw", "billing_base_url", "base_url", str(usage_core["root"]),
                   str(usage_core["root"]).replace("\\", "\\\\"), "hroot", "title", "snapshot"):
        assert needle not in text, needle


# ── budget, cache, force, lock ───────────────────────────────────────────────

def test_budget_marks_rest_skipped_and_partial(api, usage_core, monkeypatch):
    monkeypatch.setattr(api, "USAGE_BUDGET_S", 0.05)
    work, side = usage_core["add_profile"]("work"), usage_core["add_profile"]("side")
    usage_core["store"](usage_core["root"], [mrow("s1", inp=1)], [sess("s1", ts(0), inp=1)], delay=0.08)
    usage_core["store"](work)
    usage_core["store"](side)
    data = api.build_usage()
    assert data["partial"] is True
    assert {p["name"]: p["status"] for p in data["profiles"]} == {"default": "ok", "side": "skipped", "work": "skipped"}
    assert api._usage_cache["ttl"] == api.FAIL_TTL_S


def test_cache_hit_date_key_and_ttls(api, usage_core):
    usage_core["store"](usage_core["root"], [mrow("s1", inp=1)], [sess("s1", ts(0), inp=1)])
    first = api.build_usage()
    assert api._usage_cache["ttl"] == api.USAGE_TTL_S == 300
    assert api.build_usage() == first and len(usage_core["opened"]) == 1  # cache hit
    api._usage_cache["key"] = "1999-01-01"  # the day changed since the read
    api.build_usage()
    assert len(usage_core["opened"]) == 2
    api._usage_cache["at"] -= 301  # complete result expires after 5 minutes
    api.build_usage()
    assert len(usage_core["opened"]) == 3
    # a busy profile makes the result short-lived
    usage_core["stores"][str(usage_core["root"])]["raise"] = FakeStoreContention()
    api._usage_cache.clear()
    assert api.build_usage()["profiles"][0]["status"] == "busy"
    assert api._usage_cache["ttl"] == api.FAIL_TTL_S


def test_cached_payload_is_a_copy(api, usage_core):
    usage_core["store"](usage_core["root"], [mrow("s1", inp=1)], [sess("s1", ts(0), inp=1)])
    data = api.build_usage()
    data["rows"].clear()
    assert len(api.build_usage()["rows"]) == 1


def test_force_floor_has_its_own_timestamp(api, usage_core):
    usage_core["store"](usage_core["root"], [], [])
    api.build_usage()
    assert len(usage_core["opened"]) == 1
    assert api._allow_force(True) is True  # a status-bar refresh does not use up the usage force
    api.build_usage(force=True)
    assert len(usage_core["opened"]) == 2
    api.build_usage(force=True)  # within FORCE_FLOOR_S: served from the cache
    assert len(usage_core["opened"]) == 2
    api._usage_last_forced -= api.FORCE_FLOOR_S + 1
    api.get_usage(force="1")
    assert len(usage_core["opened"]) == 3


def test_lock_held_elsewhere_answers_busy_shape(api, usage_core, monkeypatch):
    monkeypatch.setattr(api, "USAGE_LOCK_WAIT_S", 0.01)
    assert api._usage_lock.acquire()
    try:
        data = api.build_usage()
    finally:
        api._usage_lock.release()
    assert set(data) == PLAN_KEYS and data["note"] == "busy" and data["partial"] is True and data["rows"] == []


def test_usage_route_registered():
    src = (Path(__file__).resolve().parent.parent / "dashboard" / "plugin_api.py").read_text("utf-8")
    assert '@router.get("/usage")' in src
    head = src.split("# ── usage trends")[0]
    assert "persistence_assembly" not in head.split('"""', 2)[2]  # no module-level import of the reader


# ── W1 review regressions ────────────────────────────────────────────────────

def test_profile_cap_with_active_not_listed(api, usage_core):
    for i in range(14):
        usage_core["add_profile"](f"p{i:02d}")
    usage_core["home"] = usage_core["add_profile"]("zz-new", live=False)  # current home not live yet
    data = api.compute_usage()
    assert len(data["profiles"]) == api.USAGE_MAX_PROFILES and data["note"] == "profiles_capped"
    assert not any(p["active"] for p in data["profiles"])


def test_one_unreadable_entry_hides_only_itself(api, usage_core, fake_module, monkeypatch):
    import hermes_constants
    for name in ("side", "work"):
        usage_core["add_profile"](name)
    real = hermes_constants.named_profile_is_live

    def live(p):
        if Path(p).name == "side":
            raise PermissionError("denied")
        return real(p)

    monkeypatch.setattr(hermes_constants, "named_profile_is_live", live)
    data = api.compute_usage()
    assert [p["name"] for p in data["profiles"]] == ["default", "work"] and data["note"] is None


def test_profile_names_need_a_full_match(api, usage_core):
    usage_core["add_profile"]("work")
    usage_core["add_profile"]("Work-Upper")
    usage_core["add_profile"]("bad!x")
    assert [p["name"] for p in api.compute_usage()["profiles"]] == ["default", "work"]


def test_pair_fold_keeps_totals(api):
    def row(d, prof, prov, tok):
        return {"d": d, "profile": prof, "provider": prov, "model": "m", "calls": 1, "input": tok, "output": 0,
                "cache_read": 0, "cache_write": 0, "reasoning": 0, "est_cost": tok / 100, "actual_cost": 0.0,
                "tok_by_status": {"actual": 0, "estimated": tok, "included": 0, "unknown": 0}}
    rows = [row(d, f"pr{p}", f"pv{v}", (p + 1) * (v + 1)) for d in range(3) for p in range(3) for v in range(3)]
    out, truncated = api.cap_usage_rows(rows, cap=10)
    assert truncated and len(out) <= 10
    assert sum(r["input"] for r in out) == sum(r["input"] for r in rows)
    assert round(sum(r["est_cost"] for r in out), 6) == round(sum(r["est_cost"] for r in rows), 6)
    assert sum(r["tok_by_status"]["estimated"] for r in out) == sum(r["input"] for r in rows)
    assert any(r["provider"] == "other" and r["model"] == "other" for r in out)


def test_local_file_model_names_keep_only_the_file(api, usage_core):
    rows = [mrow("s1", model=r"C:\Users\someone\models\m.gguf", inp=2),
            mrow("s1", model="/home/someone/models/n.gguf", inp=3),
            mrow("s1", model="org/model-name", inp=4)]
    usage_core["store"](usage_core["root"], rows, [sess("s1", ts(0))])
    data = api.compute_usage()
    assert {r["model"] for r in data["rows"]} >= {"m.gguf", "n.gguf", "org/model-name"}
    assert "someone" not in json.dumps(data)


def test_unpriced_rows_stay_unknown_and_zero(api, usage_core):
    row = mrow("s1", model="m-raw", inp=7, status="")
    row["cost_source"] = ""
    usage_core["store"](usage_core["root"], [row], [sess("s1", ts(0))])
    one = rows_by(api.compute_usage(), model="m-raw")[0]
    assert one["est_cost"] == 0 and one["tok_by_status"]["unknown"] == 7


def test_route_takes_force_only(api, usage_core):
    import inspect
    assert list(inspect.signature(api.get_usage).parameters) == ["force"]
    usage_core["store"](usage_core["root"], [], [])
    api.get_usage()
    for value, forced in (("0", False), ("TRUE ", True), ("yes", True), ("nope", False)):
        api._usage_last_forced -= api.FORCE_FLOOR_S + 1
        before = len(usage_core["opened"])
        api.get_usage(force=value)
        assert (len(usage_core["opened"]) > before) is forced, value


def test_concurrent_requests_read_once(api, usage_core):
    import threading
    usage_core["store"](usage_core["root"], [mrow("s1", inp=1)], [sess("s1", ts(0), inp=1)], delay=0.2)
    out = []
    threads = [threading.Thread(target=lambda: out.append(api.build_usage())) for _ in range(2)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert len(usage_core["opened"]) == 1
    strip = [{k: v for k, v in d.items() if k != "generated_at"} for d in out]
    assert strip[0] == strip[1]


def test_read_error_after_open_closes_reader(api, usage_core):
    usage_core["store"](usage_core["root"], [], [], raise_in_read=RuntimeError(r"C:\x\state.db: bad page"))
    data = api.compute_usage()
    assert data["profiles"][0]["status"] == "unreadable" and "bad page" not in json.dumps(data)
    assert usage_core["closed"] == len(usage_core["opened"]) == 1


def test_any_import_error_is_unsupported(api, fake_module, monkeypatch):
    import builtins
    real_import = builtins.__import__

    def boom(name, *a, **kw):
        if name == "persistence_assembly":
            raise RuntimeError("core broke while importing")
        return real_import(name, *a, **kw)

    monkeypatch.setattr(builtins, "__import__", boom)
    assert api.compute_usage() == {"supported": False, "reason": "needs Hermes 0.23.3 or newer"}


# ── real core (skipped unless Hermes core is importable) ─────────────────────

def test_real_core_upsert_rows(api, tmp_path, monkeypatch):
    core = os.environ.get("HERMES_CORE_PATH")
    if core:
        monkeypatch.syspath_prepend(core)
    try:
        import persistence_assembly as pa
        from persistence.conversation.usage import BillingRoute, TokenCounts, UsageDelta
    except Exception:
        pytest.skip("Hermes core not importable (set HERMES_CORE_PATH)")
    home = tmp_path / "core-home"
    home.mkdir()
    (home / "config.yaml").write_text("{}\n", encoding="utf-8")
    monkeypatch.setenv("HERMES_HOME", str(home))
    route_a = BillingRoute(model="model-a", billing_provider="anthropic", billing_base_url=SECRET_BASE, billing_mode="api")
    store = pa.open_persistence(pa.profile_scope(home=home), eager=True)
    try:
        for _ in range(2):  # the upsert accumulates into one row
            store.usage.queue_usage("sess-real-1", UsageDelta(
                tokens=TokenCounts(input_tokens=100, output_tokens=20, cache_read_tokens=5), api_call_count=1,
                estimated_cost_usd=0.01, cost_status="estimated", route=route_a, source="cli"))
        store.usage.queue_usage("sess-real-1", UsageDelta(
            tokens=TokenCounts(input_tokens=7), api_call_count=1, cost_status="unknown", source="cli",
            route=BillingRoute(model="model-b", billing_provider="unknown")))
        store.usage.record_auxiliary_usage("sess-real-1", "compression", model="model-c", billing_provider="prov-x",
                                           tokens=TokenCounts(input_tokens=11, output_tokens=3))
        assert store.usage.flush_usage(5.0)
    finally:
        store.close()
        pa.close_stores_under(home)
    try:
        data = api.compute_usage()
    finally:
        pa.close_stores_under(home)
    assert data["supported"] is True
    assert data["profiles"] == [{"name": "default", "active": True, "status": "ok"}]
    by = {(r["provider"], r["model"]): r for r in data["rows"]}
    a = by[("anthropic", "model-a")]
    assert (a["d"], a["calls"], a["input"], a["output"], a["cache_read"]) == (29, 2, 200, 40, 10)
    assert a["est_cost"] == pytest_approx(0.02) and a["tok_by_status"]["estimated"] == 250
    assert by[("unknown", "model-b")]["input"] == 7
    assert by[("prov-x", "model-c")]["input"] == 11
    assert sum(r["input"] for r in data["rows"]) == 218  # no residual double count
    text = json.dumps(data)
    assert "sess-real" not in text and "internal-gw" not in text and str(home) not in text
