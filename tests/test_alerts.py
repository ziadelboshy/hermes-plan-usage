"""Push alerts (0.6.0): evaluator, ledger, routes, hook and /plan-usage. All offline: core's gateway
status, outbound send and usage fetch are fakes (conftest.push_core)."""

from __future__ import annotations

import importlib.util
import json
import os
import subprocess
import sys
import textwrap
import time
from datetime import datetime, timedelta, timezone

import pytest

from conftest import ROOT, FakePool, entry, usage_snapshot

NOW = 1_800_000_000.0  # fixed epoch for the pure evaluator


def load_alerts():
    spec = importlib.util.spec_from_file_location("plan_usage_alerts_test", ROOT / "dashboard" / "alerts.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


A = load_alerts()


def win_row(used, key="anthropic:abc123", label="5h", reset=NOW + 3 * 3600, fetched=NOW - 30, name="Work"):
    return {"key": key, "kind": "window", "name": name,
            "windows": [{"label": label, "used_pct": used, "reset_at": reset, "fetched_at": fetched}]}


def on(value=80, kind="window", armed_at=NOW - 86400):
    return {"on": True, "value": value, "kind": kind, "armed_at": armed_at}


def run(rows, alerts, ledger, now=NOW, profile="default", claim=True, ok=True):
    """Evaluate, then commit every message as sent (ok) or failed."""
    msgs, ledger = A.evaluate(rows, alerts, ledger, profile=profile, now=now, claim=claim)
    for m in msgs:
        ledger = A.commit(ledger, m, ok=ok, now=now, state=None if ok else "unreachable", text="Phone not reachable")
    return msgs, ledger


def seen(ledger, now=NOW):
    """Prime the ledger with an earlier reading so the next alert is not an "already at" one."""
    return A.evaluate([win_row(10)], {}, ledger, profile="default", now=now)[1]


# ── evaluator: plan windows ──────────────────────────────────────────────────

def test_user_level_alerts_once_per_window():
    cfg = {"anthropic:abc123": on(80)}
    led = seen({})
    msgs, led = run([win_row(83)], cfg, led)
    assert len(msgs) == 1 and "Work 5h at 83% (alert at 80%)" in msgs[0]["text"]
    assert msgs[0]["text"].startswith("Plan Usage: ")
    msgs, led = run([win_row(85)], cfg, led, now=NOW + 120)
    assert msgs == []


def test_99_after_user_level():
    cfg = {"anthropic:abc123": on(80)}
    _, led = run([win_row(83)], cfg, seen({}))
    msgs, led = run([win_row(99.2)], cfg, led, now=NOW + 60)
    assert len(msgs) == 1 and "(99% alert)" in msgs[0]["text"]
    assert run([win_row(99.6)], cfg, led, now=NOW + 120)[0] == []


def test_jump_past_both_levels_is_one_alert_and_marks_both():
    cfg = {"anthropic:abc123": on(80)}
    msgs, led = run([win_row(99.5)], cfg, seen({}))
    assert len(msgs) == 1 and "passed 80% and 99%" in msgs[0]["text"]
    assert {e["level"] for e in led["sent"].values()} == {"user", "99"}
    assert all(e["at"] == NOW for e in led["sent"].values())


def test_enable_while_past_sends_already_at():
    cfg = {"anthropic:abc123": on(80, armed_at=NOW - 10)}
    led = seen({}, now=NOW - 600)  # last reading came before the switch was turned on
    msgs, _ = run([win_row(85)], cfg, led)
    assert len(msgs) == 1 and "already at 85% (alert at 80%)" in msgs[0]["text"]


def test_new_window_rearms():
    cfg = {"anthropic:abc123": on(80)}
    _, led = run([win_row(90)], cfg, seen({}))
    # Next 5h window: reset moved 5 h later.
    msgs, _ = run([win_row(90, reset=NOW + 8 * 3600, fetched=NOW + 5 * 3600)], cfg, led, now=NOW + 5 * 3600 + 30)
    assert len(msgs) == 1


def test_reset_drift_within_two_hours_is_the_same_window():
    cfg = {"anthropic:abc123": on(80)}
    _, led = run([win_row(90)], cfg, seen({}))
    assert run([win_row(91, reset=NOW + 3 * 3600 + 5400)], cfg, led, now=NOW + 60)[0] == []
    assert len(run([win_row(91, reset=NOW + 3 * 3600 + 3 * 3600)], cfg, led, now=NOW + 60)[0]) == 1


def test_threshold_change_mid_window_does_not_realert():
    _, led = run([win_row(83)], {"anthropic:abc123": on(80)}, seen({}))
    assert run([win_row(83)], {"anthropic:abc123": on(70)}, led, now=NOW + 60)[0] == []


def test_stale_unknown_and_passed_readings_are_skipped():
    cfg = {"anthropic:abc123": on(80)}
    led = seen({})
    assert run([win_row(95, fetched=NOW - 16 * 60)], cfg, led)[0] == []       # stale
    assert run([win_row(None)], cfg, led)[0] == []                             # unknown
    assert run([win_row("n/a")], cfg, led)[0] == []
    assert run([win_row(95, fetched=None)], cfg, led)[0] == []                 # no fetch time
    assert run([win_row(95, reset=NOW - 10)], cfg, led)[0] == []               # window already reset
    assert run([win_row(95, fetched=NOW + 3600)], cfg, led)[0] == []           # from the future
    assert len(run([win_row(95, fetched=NOW - 14 * 60)], cfg, led)[0]) == 1    # 14 min is fresh


def test_rows_for_keys_without_an_alert_are_ignored_but_remembered():
    msgs, led = run([win_row(99, key="openai-codex:ffff00")], {"anthropic:abc123": on(80)}, {})
    assert msgs == [] and "*|openai-codex:ffff00" in led["readings"]


def test_anthropic_exact_100_without_a_climb_never_alerts():
    cfg = {"anthropic:abc123": on(80)}
    led = {}
    msgs, led = run([win_row(100.0)], cfg, led)
    assert msgs == [] and not led["sent"]         # core's 1% -> 100% bug: no alert, levels stay armed
    # Core keeps reporting 100 until the window reaches 2%: repeated 100s minutes apart stay ignored.
    for i in range(1, 6):
        msgs, led = run([win_row(100.0, fetched=NOW + i * 120)], cfg, led, now=NOW + i * 120 + 5)
        assert msgs == [] and not led["sent"]
    # 2% follows; the levels are still armed for a real climb later in the window.
    msgs, led = run([win_row(2.0, fetched=NOW + 900)], cfg, led, now=NOW + 905)
    assert msgs == []
    msgs, led = run([win_row(85.0, fetched=NOW + 1800)], cfg, led, now=NOW + 1805)
    assert len(msgs) == 1 and "80%" in msgs[0]["text"]


def test_anthropic_100_after_a_low_reading_is_still_the_bug():
    cfg = {"anthropic:abc123": on(80)}
    _, led = run([win_row(0.0)], cfg, seen({}))
    msgs, led = run([win_row(100.0)], cfg, led, now=NOW + 60)
    assert msgs == [] and not led["sent"]


def test_anthropic_100_after_97_sends_the_99_alert():
    cfg = {"anthropic:abc123": on(80)}
    _, led = run([win_row(97.0)], cfg, seen({}))          # 80% alert goes out here
    msgs, _ = run([win_row(100.0)], cfg, led, now=NOW + 60)
    assert len(msgs) == 1 and "99% alert" in msgs[0]["text"]


def test_anthropic_100_after_a_trusted_high_reading_fires_at_once():
    cfg = {"anthropic:abc123": on(80)}
    _, led = run([win_row(60)], cfg, seen({}))
    msgs, _ = run([win_row(100.0)], cfg, led, now=NOW + 60)
    assert len(msgs) == 1 and "passed 80% and 99%" in msgs[0]["text"]


def test_100_guard_is_anthropic_only():
    cfg = {"openai-codex:abc123": on(80)}
    msgs, _ = run([win_row(100.0, key="openai-codex:abc123")], cfg, {})
    assert len(msgs) == 1
    cfg = {"claude-subscription-directsdk-experimental:login": on(80)}
    msgs, _ = run([win_row(100.0, key="claude-subscription-directsdk-experimental:login")], cfg, {})
    assert msgs == []


def test_user_percent_is_clamped_below_99():
    assert A.threshold({"value": 150}, "window") == 98
    assert A.threshold({"value": 0}, "window") == 1
    assert A.threshold({"value": None}, "window") == 80


def test_window_kinds_match_desktop_and_core_labels():
    k = A.window_kind
    # Desktop rows arrive canonical and pass through unchanged.
    for label in ("5h", "weekly", "monthly", "daily", "weekly opus", "monthly large", "weekly fable"):
        assert k(label) == label
    # Core labels (hook path) map to the same kinds as the desktop's alertWindowLabel.
    assert k("Current session", scope="account") == k("Session", NOW + 3600, NOW, "account") == "5h"
    assert k("Current week", scope="account") == k("Weekly", scope="account") == "weekly"
    assert k("Opus week", scope="model") == k("Opus week") == "weekly opus"
    assert k("Session", NOW + 3 * 86400, NOW, "account") == "weekly"     # Codex positional label
    assert k("Session", NOW + 20 * 86400, NOW, "account") == "monthly"   # ChatGPT Free 30-day window
    assert k("Large models (monthly)", scope="top_tier") == "monthly large"
    assert k("Weekly limit", scope="all") == k("Weekly limit") == "weekly"
    assert k("Daily usage", scope="all") == "daily"
    assert k("Current week (all models)") == "weekly"


def test_claude_code_scope_follows_the_desktop_rule(api):
    import types as _t

    w = lambda label: _t.SimpleNamespace(label=label, scope="account")
    assert api._window_scope(api.CLAUDE_CODE, w("Current week")) == "account"
    assert api._window_scope(api.CLAUDE_CODE, w("Fable week")) == "model"
    assert api._window_scope("anthropic", _t.SimpleNamespace(label="Opus week", scope="model")) == "model"
    assert A.window_kind("Fable week", scope="model") == "weekly fable"


def test_codex_monthly_window_keeps_its_kind_in_its_last_week():
    cfg = {"openai-codex:abc123": on(80)}
    reset = NOW + 20 * 86400
    _, led = run([win_row(85, key="openai-codex:abc123", label="Session", reset=reset)], cfg, {})
    later = reset - 3 * 86400  # 3 days left: by time-left alone this would now read "weekly"
    msgs, _ = run([win_row(86, key="openai-codex:abc123", label="Session", reset=reset, fetched=later - 30)],
                  cfg, led, now=later)
    assert msgs == []


def test_5h_window_never_borrows_the_weekly_kind():
    """5h resets 18:30, weekly 18:00 (within 2 h): the 5h 85% is a 5h alert, never "weekly at 85%"."""
    for key in ("anthropic:abc123", "openai-codex:abc123"):
        cfg = {key: on(80)}

        def row(w5, ww, fetched=NOW - 30):
            return {"key": key, "kind": "window", "name": "Work", "windows": [
                {"label": "weekly", "used_pct": ww, "reset_at": NOW + 3 * 3600, "fetched_at": fetched},
                {"label": "5h", "used_pct": w5, "reset_at": NOW + 3.5 * 3600, "fetched_at": fetched}]}

        led = A.evaluate([row(10, 10, NOW - 600)], {}, {}, profile="default", now=NOW - 570)[1]
        msgs, led = run([row(85, 60)], cfg, led)
        assert len(msgs) == 1, key
        assert "Work 5h at 85% (alert at 80%)" in msgs[0]["text"], msgs[0]["text"]
        assert "weekly" not in msgs[0]["text"]
        assert {e["win"] for e in led["sent"].values()} == {"5h"}


def test_codex_weekly_only_window_keeps_its_kind_in_its_last_hours():
    cfg = {"openai-codex:abc123": on(80)}
    reset = NOW + 3 * 86400

    def row(used, fetched):  # core's positional "Session" label, account-scoped (as the hook builds it)
        r = win_row(used, key="openai-codex:abc123", label="Session", reset=reset, fetched=fetched)
        r["windows"][0]["scope"] = "account"
        return r

    _, led = run([row(85, NOW - 30)], cfg, {})
    later = reset - 3 * 3600  # 3 h left: by time-left alone this would now read "5h"
    assert A.window_kind("Session", reset, later - 30, "account") == "5h"
    msgs, _ = run([row(86, later - 30)], cfg, led, now=later)
    assert msgs == []


def test_reading_of_another_kind_than_the_stored_alert_is_skipped():
    cfg = {"nous": on(5, kind="credit")}
    nous_win = lambda used: win_row(used, key="nous", label="daily", reset=None, name="Nous Portal")
    msgs, led = run([nous_win(10)], cfg, {})
    assert msgs == []                              # a $5 credit alert is not "alert at 5%"
    assert "default|nous" in led["readings"]       # still remembered
    assert len(run([credit_row(4)], cfg, led)[0]) == 1
    cfg = {"nous": on(50, kind="window")}
    assert run([credit_row(4)], cfg, {})[0] == []
    assert len(run([nous_win(60)], cfg, {})[0]) == 1


def test_reclaim_extends_own_claim_and_refuses_a_lost_one():
    cfg = {"anthropic:abc123": on(80)}
    msgs, led = A.evaluate([win_row(95)], cfg, seen({}), profile="default", now=NOW, owner="me")
    assert len(msgs) == 1 and msgs[0]["owner"] == "me"
    ok, led2 = A.reclaim(json.loads(json.dumps(led)), msgs[0], now=NOW + 200)
    assert ok and all(e["claim"] == NOW + 200 for e in led2["sent"].values())
    late = NOW + A.CLAIM_TTL_S + 1
    assert A.evaluate([win_row(95)], cfg, led2, profile="default", now=late, owner="other")[0] == []  # extended
    # The first claim expired and another sender took the level: ours is lost, our commit leaves theirs.
    msgs_b, led3 = A.evaluate([win_row(95)], cfg, led, profile="default", now=late, owner="other")
    assert len(msgs_b) == 1
    assert A.reclaim(led3, msgs[0], now=late + 1)[0] is False
    led4 = A.commit(led3, msgs[0], ok=False, now=late + 1)
    assert led4["sent"] and all(e["owner"] == "other" and e["claim"] == late for e in led4["sent"].values())
    # Already sent: nothing to re-claim.
    led5 = A.commit(led, msgs[0], ok=True, now=NOW + 1)
    assert A.reclaim(led5, msgs[0], now=NOW + 2)[0] is False
    assert A.reclaim(led, {"levels": msgs[0]["levels"]}, now=NOW + 2)[0] is False  # no owner


def test_ledger_scope_id_keyed_global_source_keyed_per_profile():
    assert A.ledger_scope("anthropic:abc123", "p1") == "*"
    assert A.ledger_scope("anthropic:claude_code", "p1") == "p1"
    assert A.ledger_scope("claude-subscription-directsdk-experimental:login", "default") == "default"
    assert A.ledger_scope("nous", "p3") == "p3"
    cfg = {"anthropic:claude_code": on(80)}
    _, led = run([win_row(90, key="anthropic:claude_code")], cfg, seen({}), profile="p1")
    # Same source key in another profile is another real account: it alerts on its own.
    assert len(run([win_row(90, key="anthropic:claude_code")], cfg, led, profile="p2")[0]) == 1
    cfg = {"anthropic:abc123": on(80)}
    _, led = run([win_row(90)], cfg, seen({}), profile="p1")
    assert run([win_row(90)], cfg, led, profile="p2")[0] == []  # one pool account: alert once


def test_no_claim_records_but_never_messages():
    cfg = {"anthropic:abc123": on(80)}
    msgs, led = A.evaluate([win_row(95)], cfg, {}, profile="default", now=NOW, claim=False)
    assert msgs == [] and not led["sent"] and led["readings"]


def test_claim_blocks_a_second_sender_until_it_expires():
    cfg = {"anthropic:abc123": on(80)}
    msgs, led = A.evaluate([win_row(95)], cfg, seen({}), profile="default", now=NOW)
    assert len(msgs) == 1
    assert A.evaluate([win_row(95)], cfg, led, profile="default", now=NOW + 5)[0] == []
    assert len(A.evaluate([win_row(95)], cfg, led, profile="default", now=NOW + A.CLAIM_TTL_S + 1)[0]) == 1


def test_rearm_lets_every_level_alert_again_in_the_same_window():
    cfg = {"anthropic:abc123": on(80)}
    msgs, led = run([win_row(90)], cfg, seen({}))
    assert len(msgs) == 1
    assert not run([win_row(91)], cfg, led, now=NOW + 60)[0]            # sent: quiet for the window
    led, dropped = A.rearm(led, "anthropic:abc123", "*")
    assert dropped == 1
    st = A.status_for("anthropic:abc123", cfg["anthropic:abc123"], led, profile="default", paired=True, now=NOW + 60)
    assert st["state"] == "armed"
    msgs, led = run([win_row(92)], cfg, led, now=NOW + 120)              # still past 80%: alerts again
    assert len(msgs) == 1


def test_rearm_with_a_higher_level_waits_for_the_new_level():
    cfg = {"anthropic:abc123": on(25)}
    _, led = run([win_row(30)], cfg, seen({}))
    cfg = {"anthropic:abc123": on(50)}
    led, _ = A.rearm(led, "anthropic:abc123", "*")
    assert not run([win_row(35)], cfg, led, now=NOW + 60)[0]
    assert len(run([win_row(55)], cfg, led, now=NOW + 120)[0]) == 1


def test_rearm_leaves_other_keys_scopes_and_in_flight_claims():
    led = A.empty_ledger()
    led["sent"] = {
        "*|anthropic:abc123|5h|user": {"scope": "*", "key": "anthropic:abc123", "level": "user", "at": NOW},
        "*|anthropic:abc123|5h|99": {"scope": "*", "key": "anthropic:abc123", "level": "99", "at": None, "claim": NOW},
        "*|anthropic:other1|5h|user": {"scope": "*", "key": "anthropic:other1", "level": "user", "at": NOW},
        "work|nous|daily|user": {"scope": "work", "key": "nous", "level": "user", "at": NOW},
    }
    led["status"]["*|anthropic:abc123"] = {"state": "unreachable", "text": "Phone not reachable", "at": NOW}
    out, dropped = A.rearm(led, "anthropic:abc123", "*")
    assert dropped == 1
    assert set(out["sent"]) == {"*|anthropic:abc123|5h|99", "*|anthropic:other1|5h|user", "work|nous|daily|user"}
    assert "*|anthropic:abc123" not in out["status"]


def test_failed_send_keeps_the_level_armed_and_sets_status():
    cfg = {"anthropic:abc123": on(80)}
    msgs, led = run([win_row(90)], cfg, seen({}), ok=False)
    assert len(msgs) == 1 and not led["sent"]
    st = A.status_for("anthropic:abc123", cfg["anthropic:abc123"], led, profile="default", paired=True, now=NOW)
    assert st == {"state": "unreachable", "text": "Phone not reachable"}
    msgs, led = run([win_row(90)], cfg, led, now=NOW + 60)
    assert len(msgs) == 1 and led["sent"]
    st = A.status_for("anthropic:abc123", cfg["anthropic:abc123"], led, profile="default", paired=True, now=NOW + 60)
    assert st["state"] == "sent" and st["text"].startswith("Sent 80% at ") and ", re-arms " in st["text"]


def test_status_states():
    e = on(80)
    assert A.status_for("k:x", {"on": False}, {}, profile="d", paired=True, now=NOW)["state"] == "off"
    assert A.status_for("k:x", e, {}, profile="d", paired=False, now=NOW) == {"state": "no_phone", "text": "No phone paired"}
    assert A.status_for("k:x", e, {}, profile="d", paired=True, now=NOW) == {"state": "waiting", "text": "Waiting for a reading"}
    led = A.evaluate([win_row(10, key="k:x")], {}, {}, profile="d", now=NOW)[1]
    assert A.status_for("k:x", e, led, profile="d", paired=True, now=NOW) == {"state": "armed", "text": "Armed"}


def test_ledger_prunes_windows_that_reset_long_ago():
    cfg = {"anthropic:abc123": on(80)}
    _, led = run([win_row(90)], cfg, seen({}))
    later = NOW + 8 * 86400 + 3 * 3600
    _, led = A.evaluate([], cfg, led, profile="default", now=later)
    assert not led["sent"] and not led["last"]


# ── evaluator: credits and budgets ───────────────────────────────────────────

def credit_row(balance, fetched=NOW - 30):
    return {"key": "nous", "kind": "credit", "name": "Nous Portal", "balance_usd": balance, "fetched_at": fetched}


def budget_row(spend, start="2027-01-01T00:00:00Z", fetched=NOW - 60, key="ANTHROPIC_ADMIN_KEY"):
    return {"key": key, "kind": "budget", "name": "Anthropic API", "spend_usd": spend, "period_start": start,
            "fetched_at": fetched}


def test_credit_threshold_zero_and_recharge_hysteresis():
    cfg = {"nous": on(5, kind="credit")}
    led = A.evaluate([credit_row(9)], {}, {}, profile="default", now=NOW - 60)[1]
    msgs, led = run([credit_row(4.2)], cfg, led)
    assert len(msgs) == 1 and "Nous Portal credits at $4.20 (alert at $5.00)" in msgs[0]["text"]
    assert run([credit_row(3)], cfg, led)[0] == []
    msgs, led = run([credit_row(0)], cfg, led)
    assert len(msgs) == 1 and "used up ($0.00)" in msgs[0]["text"]
    # $5.40 is within the $0.50 margin: still not re-armed.
    _, led = run([credit_row(5.4)], cfg, led)
    assert run([credit_row(4.9)], cfg, led)[0] == []
    # A real top-up (> $5.50) re-arms both levels.
    _, led = run([credit_row(20)], cfg, led)
    assert not led["sent"]
    assert len(run([credit_row(4.0)], cfg, led)[0]) == 1


def test_credit_unknown_balance_is_never_zero():
    cfg = {"nous": on(5, kind="credit")}
    assert run([credit_row(None)], cfg, {})[0] == []
    assert run([credit_row(0, fetched=NOW - 20 * 60)], cfg, {})[0] == []


def test_budget_90_100_and_month_roll():
    cfg = {"ANTHROPIC_ADMIN_KEY": on(50, kind="budget")}
    assert run([budget_row(44)], cfg, {})[0] == []
    msgs, led = run([budget_row(45.5)], cfg, {})
    assert len(msgs) == 1 and "90% of your $50.00 budget" in msgs[0]["text"]
    msgs, led = run([budget_row(51)], cfg, led)
    assert len(msgs) == 1 and "over your $50.00 budget" in msgs[0]["text"]
    assert run([budget_row(60)], cfg, led)[0] == []
    # Next UTC month (from the reading's own period_start): re-armed.
    msgs, _ = run([budget_row(46, start="2027-02-01T00:00:00Z")], cfg, led)
    assert len(msgs) == 1


def test_budget_without_value_never_alerts_and_admin_spend_may_be_older():
    assert run([budget_row(999)], {"ANTHROPIC_ADMIN_KEY": {"on": True, "value": None, "kind": "budget"}}, {})[0] == []
    cfg = {"ANTHROPIC_ADMIN_KEY": on(50, kind="budget")}
    assert len(run([budget_row(60, fetched=NOW - 40 * 60)], cfg, {})[0]) == 1  # 30-min cache is fine
    assert run([budget_row(60, fetched=NOW - 3 * 3600)], cfg, {})[0] == []


def test_value_validation():
    v = A.validate_value
    assert v("window", 80) == (80, None) and v("window", 80.0) == (80, None)
    assert v("window", 99)[1] and v("window", 0)[1] and v("window", 80.5)[1] and v("window", True)[1]
    assert v("credit", 0) == (0.0, None) and v("credit", 4.567) == (4.57, None) and v("credit", -1)[1]
    assert v("budget", 0)[1] and v("budget", 12.345) == (12.35, None) and v("budget", "x")[1]


def test_clean_rows_caps_and_drops_bad_keys():
    rows = [win_row(10, key=f"anthropic:{i:06x}") for i in range(250)] + [{"key": "../etc", "kind": "window"}]
    out = A.clean_rows(rows)
    assert len(out) == A.MAX_ROWS and all(A.valid_key(r["key"]) for r in out)
    assert A.clean_rows("nope") == [] and A.clean_rows([{"key": "bad key"}]) == []


# ── files: lock + atomic writes ──────────────────────────────────────────────

def test_corrupt_files_read_as_empty(tmp_path):
    (tmp_path / A.LEDGER_FILE).write_text("[" * 100000, "utf-8")
    assert A.read_json(tmp_path / A.LEDGER_FILE) == {}
    (tmp_path / A.ALERTS_FILE).write_text("not json", "utf-8")
    assert A.load_alerts(tmp_path) == {}


def test_stale_lock_is_broken(tmp_path):
    lock = tmp_path / A.LOCK_FILE
    lock.write_text("999999 0", "utf-8")
    old = time.time() - 120
    os.utime(lock, (old, old))
    with A.file_lock(tmp_path, timeout=2):
        assert lock.exists()
    assert not lock.exists()


def test_busy_lock_times_out(tmp_path):
    with A.file_lock(tmp_path):
        with pytest.raises(A.LockTimeout):
            with A.file_lock(tmp_path, timeout=0.2):
                pass


def test_two_processes_share_one_ledger_lock(tmp_path):
    """Two OS processes each do 40 locked read-modify-writes on the same file: none is lost."""
    script = textwrap.dedent(f"""
        import importlib.util, sys
        spec = importlib.util.spec_from_file_location("a", {str(ROOT / "dashboard" / "alerts.py")!r})
        a = importlib.util.module_from_spec(spec); spec.loader.exec_module(a)
        def bump(d):
            d["n"] = d.get("n", 0) + 1
        for _ in range(40):
            a.update_file({str(tmp_path)!r}, "counter.json", bump)
    """)
    path = tmp_path / "worker.py"
    path.write_text(script, "utf-8")
    procs = [subprocess.Popen([sys.executable, "-B", str(path)]) for _ in range(2)]
    assert [p.wait(timeout=120) for p in procs] == [0, 0]
    assert json.loads((tmp_path / "counter.json").read_text("utf-8"))["n"] == 80
    assert not (tmp_path / A.LOCK_FILE).exists()


def test_update_file_refuses_an_unreadable_file(tmp_path):
    """An empty, cut-short or garbage file is never treated as {} and written back (that would wipe the
    sent records and re-send every alert); only a missing file starts empty."""
    path = tmp_path / A.LEDGER_FILE
    for content in ("", "  \n", '{"sent": {', "[1, 2]", "[" * 100000):
        path.write_text(content, "utf-8")
        with pytest.raises(A.FileUnreadable):
            A.update_file(tmp_path, A.LEDGER_FILE, lambda d: d.update(x=1))
        assert path.read_text("utf-8") == content
        assert not (tmp_path / A.LOCK_FILE).exists()
    assert issubclass(A.FileUnreadable, OSError)
    path.unlink()
    A.update_file(tmp_path, A.LEDGER_FILE, lambda d: d.update(x=1))
    assert json.loads(path.read_text("utf-8")) == {"x": 1}


def test_write_json_fsyncs_before_replace(tmp_path, monkeypatch):
    order = []
    real_fsync, real_replace = os.fsync, os.replace
    monkeypatch.setattr(os, "fsync", lambda fd: (order.append("fsync"), real_fsync(fd))[1])
    monkeypatch.setattr(os, "replace", lambda a, b: (order.append("replace"), real_replace(a, b))[1])
    A.write_json(tmp_path / "x.json", {"a": 1})
    assert order == ["fsync", "replace"]
    assert json.loads((tmp_path / "x.json").read_text("utf-8")) == {"a": 1}


# ── backend glue: routes, sending, gateway-only ──────────────────────────────

def iso(ts):
    return datetime.fromtimestamp(ts, timezone.utc).isoformat()


def live_row(used, key="anthropic:abc123", **kw):
    now = time.time()
    return win_row(used, key=key, reset=iso(now + 3 * 3600), fetched=iso(now - 20), **kw)


def ledger_of(api):
    return json.loads((api._alerts_dir() / A.LEDGER_FILE).read_text("utf-8"))


def test_get_alerts_shape(api, push_core):
    body = api.get_alerts()
    assert body == {"supported": True, "reason": None, "paired": True, "pair_hint": None,
                    "defaults": {"window": 80, "credit": 5, "budget": None}, "alerts": {}}


def test_post_alerts_saves_and_returns_full_body(api, push_core):
    out = api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 75})
    assert out["alerts"]["anthropic:abc123"] == {"on": True, "value": 75, "kind": "window",
                                                 "status": {"state": "waiting", "text": "Waiting for a reading"}}
    out = api.post_alerts({"key": "anthropic:abc123", "on": False, "value": None})
    assert out["alerts"]["anthropic:abc123"]["on"] is False
    assert out["alerts"]["anthropic:abc123"]["value"] == 75           # kept while off
    assert out["alerts"]["anthropic:abc123"]["status"] == {"state": "off", "text": "Off"}
    out = api.post_alerts({"key": "nous", "on": True, "value": None})
    assert out["alerts"]["nous"]["value"] == 5 and out["alerts"]["nous"]["kind"] == "credit"
    out = api.post_alerts({"key": "nous", "on": True, "value": 60, "kind": "window"})
    assert out["alerts"]["nous"]["kind"] == "window"


def test_post_alerts_rearm_route(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    api.post_alerts_evaluate({"rows": [live_row(10)]})
    api.post_alerts_evaluate({"rows": [live_row(90)]})
    assert len(push_core["sent"]) == 1
    assert api.get_alerts()["alerts"]["anthropic:abc123"]["status"]["state"] == "sent"
    out = api.post_alerts_rearm({"key": "anthropic:abc123"})
    assert out["alerts"]["anthropic:abc123"]["status"] == {"state": "armed", "text": "Armed"}
    api.post_alerts_evaluate({"rows": [live_row(91)]})
    assert len(push_core["sent"]) == 2                                   # alerts again once re-armed
    assert api.post_alerts_rearm({"key": "../x"})["error"] == "invalid"
    assert api.post_alerts_rearm({})["error"] == "invalid"


def test_post_alerts_validation_and_unpaired_refusal(api, push_core):
    assert api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 99})["error"] == "invalid"
    assert api.post_alerts({"key": "bad key", "on": True, "value": 50})["error"] == "invalid"
    r = api.post_alerts({"key": "ANTHROPIC_ADMIN_KEY", "on": True, "value": None})
    assert r["error"] == "invalid" and "budget" in r["message"]
    assert api.post_alerts({"key": "OPENAI_ADMIN_KEY", "on": True, "value": 0})["error"] == "invalid"
    push_core["record"]["platforms"]["push"]["state"] = "disconnected"
    r = api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    assert r["ok"] is False and r["error"] == "no_phone" and r["message"]
    assert not (api._alerts_dir() / A.ALERTS_FILE).exists()            # nothing stored
    assert api.post_alerts({"key": "anthropic:abc123", "on": False, "value": 70})["alerts"]  # off still saves
    body = api.get_alerts()
    assert body["paired"] is False and body["pair_hint"]


def test_named_profile_pairing_uses_its_own_push_platform(api, push_core):
    push_core["profile"]("work")
    assert api.push_state()["paired"] is False
    push_core["record"]["platforms"]["work:push"] = {"state": "connected"}
    assert api.push_state()["paired"] is True


def test_no_gateway_or_old_core(api, push_core, monkeypatch):
    push_core["record"] = None
    st = api.push_state()
    assert st["supported"] is True and st["paired"] is False and "gateway" in st["pair_hint"]
    monkeypatch.delitem(sys.modules, "gateway.status")
    monkeypatch.setitem(sys.modules, "gateway.status", None)  # import fails like on an old core
    st = api.push_state()
    assert st["supported"] is False and "1.0.7" in st["reason"]


def test_evaluate_route_sends_in_the_gateway(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    assert api.post_alerts_evaluate({"rows": [live_row(10)]}) == {"ok": True}
    assert push_core["sent"] == []
    assert api.post_alerts_evaluate({"rows": [live_row(85)]}) == {"ok": True}
    assert len(push_core["sent"]) == 1
    sent = push_core["sent"][0]
    assert sent["action"] == "send" and sent["target"] == "push" and "Work 5h at 85%" in sent["message"]
    api.post_alerts_evaluate({"rows": [live_row(86)]})
    assert len(push_core["sent"]) == 1                                  # once per window
    st = api.get_alerts()["alerts"]["anthropic:abc123"]["status"]
    assert st["state"] == "sent" and st["text"].startswith("Sent 80% at ")


def test_turning_on_while_past_sends_one_alert_now(api, push_core):
    api.post_alerts_evaluate({"rows": [live_row(85)]})                  # reading known, alert off
    assert push_core["sent"] == []
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    assert len(push_core["sent"]) == 1 and "already at 85% (alert at 80%)" in push_core["sent"][0]["message"]


def test_no_send_outside_the_gateway_process(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    push_core["record"]["pid"] = os.getpid() + 1                        # a plugin-host child / classic CLI
    push_core["live_pids"].add(os.getpid() + 1)                         # (the gateway itself is running)
    api.post_alerts_evaluate({"rows": [live_row(95)]})
    assert push_core["sent"] == []
    led = ledger_of(api)
    assert led["sent"] == {} and "*|anthropic:abc123" in led["readings"]


def test_skipped_send_is_not_marked(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    push_core["result"] = {"success": True, "skipped": True, "reason": "cron duplicate"}
    api.post_alerts_evaluate({"rows": [live_row(90)]})
    assert len(push_core["sent"]) == 1 and ledger_of(api)["sent"] == {}
    push_core["result"] = {"success": True}
    api.post_alerts_evaluate({"rows": [live_row(90)]})
    assert len(push_core["sent"]) == 2 and ledger_of(api)["sent"]


def test_failed_send_keeps_armed_and_shows_unreachable(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    push_core["result"] = {"error": "push relay HTTP 502"}
    api.post_alerts_evaluate({"rows": [live_row(90)]})
    assert ledger_of(api)["sent"] == {}
    st = api.get_alerts()["alerts"]["anthropic:abc123"]["status"]
    assert st == {"state": "unreachable", "text": "Phone not reachable"}
    push_core["result"] = {"error": "No home channel set for push"}
    api.post_alerts_evaluate({"rows": [live_row(90)]})
    assert api.get_alerts()["alerts"]["anthropic:abc123"]["status"]["state"] == "no_phone"
    push_core["raise"] = RuntimeError("boom")
    api.post_alerts_evaluate({"rows": [live_row(90)]})
    assert ledger_of(api)["sent"] == {}
    push_core["raise"], push_core["result"] = None, {"success": True}
    api.post_alerts_evaluate({"rows": [live_row(90)]})
    assert api.get_alerts()["alerts"]["anthropic:abc123"]["status"]["state"] == "sent"


def test_send_push_result_parsing(api, push_core):
    push_core["result"] = {"success": True, "note": "Sent to push home channel"}
    assert api.send_push("x") == (True, None)
    push_core["result"] = {"success": True, "skipped": True}
    assert api.send_push("x") == (False, None)
    push_core["result"] = {"success": False, "partial_success": True}
    assert api.send_push("x") == (False, "unreachable")


def test_evaluate_route_caps_rows_and_ignores_garbage(api, push_core):
    assert api.post_alerts_evaluate({"rows": "nope"}) == {"ok": True}
    assert api.post_alerts_evaluate(None) == {"ok": True}
    rows = [live_row(10, key=f"anthropic:{i:06x}") for i in range(300)]
    api.post_alerts_evaluate({"rows": rows})
    assert len(ledger_of(api)["readings"]) == A.MAX_ROWS


def test_alerts_survive_post_config(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 70})
    api.post_config({"config": {"names": {"anthropic:abc123": "Work"}, "alerts": {"x": 1}}})
    api.post_config({})
    assert api.get_alerts()["alerts"]["anthropic:abc123"]["value"] == 70
    assert "alerts" not in json.loads(api._config_path().read_text("utf-8"))


def test_alert_files_sit_beside_the_shared_settings_file(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 70})
    assert (api._config_path().parent / "alerts.json").is_file()


# ── gateway liveness (core never deletes gateway_state.json) ─────────────────

def test_stale_profile_record_falls_back_to_the_root_gateway(api, push_core):
    push_core["profile"]("work")
    # Left behind by the profile's own gateway, which has stopped (pid not live).
    push_core["profile_records"]["work"] = {"pid": 424242, "platforms": {"push": {"state": "connected"}}}
    push_core["record"]["platforms"]["work:push"] = {"state": "disconnected"}
    st = api.push_state()
    assert st["paired"] is False and st["in_gateway"] is True       # the root gateway's work:push entry
    push_core["record"]["platforms"]["work:push"] = {"state": "connected"}
    assert api.push_state()["paired"] is True
    # The profile's own gateway is live again: its record (bare "push") wins.
    push_core["live_pids"].add(424242)
    push_core["record"]["platforms"]["work:push"] = {"state": "disconnected"}
    st = api.push_state()
    assert st["paired"] is True and st["in_gateway"] is False


def test_dead_or_stopped_root_record_means_no_gateway(api, push_core):
    push_core["live_pids"].clear()
    st = api.push_state()
    assert st["paired"] is False and st["in_gateway"] is False and "not running" in st["pair_hint"]
    push_core["live_pids"].add(os.getpid())
    push_core["record"]["gateway_state"] = "stopped"
    st = api.push_state()
    assert st["paired"] is False and "not running" in st["pair_hint"]
    r = api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    assert r["error"] == "no_phone" and "not running" in r["message"]
    push_core["profile"]("work")                                   # a profile with no live record either
    push_core["profile_records"]["work"] = {"pid": 424242, "platforms": {"push": {"state": "connected"}}}
    assert api.push_state()["paired"] is False


def test_older_core_without_the_liveness_helper_trusts_only_its_own_record(api, push_core, monkeypatch):
    monkeypatch.delattr(sys.modules["gateway.status"], "runtime_status_pid_is_live")
    assert api.push_state()["paired"] is True                      # this process wrote it
    push_core["record"]["pid"] = os.getpid() + 1
    push_core["live_pids"].add(os.getpid() + 1)
    st = api.push_state()
    assert st["paired"] is False and "not running" in st["pair_hint"]


# ── sending: re-claim, timeout, unreadable ledger ────────────────────────────

def test_slow_send_times_out_and_keeps_its_claim(api, push_core, monkeypatch):
    import threading

    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    release = threading.Event()
    push_core["on_send"] = lambda args: release.wait(10)
    monkeypatch.setattr(api, "SEND_TIMEOUT_S", 0.2)
    try:
        t0 = time.monotonic()
        msgs = api.run_alerts([live_row(90)])
        assert time.monotonic() - t0 < 5
        assert len(msgs) == 1 and msgs[0]["sent"] is None
        sent = ledger_of(api)["sent"]
        assert len(sent) == 1 and all(e["at"] is None and e["claim"] for e in sent.values())  # kept
        push_core["on_send"] = None
        assert api.run_alerts([live_row(91)]) == []                # still claimed: not sent again
        assert push_core["sent"] == []
    finally:
        release.set()


def test_message_whose_claim_was_lost_is_not_sent(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    api.post_alerts({"key": "anthropic:def456", "on": True, "value": 80})
    path = api._alerts_dir() / A.LEDGER_FILE

    def steal(args):  # while the first push is slow, another sender takes the second level
        if not push_core["sent"]:
            led = json.loads(path.read_text("utf-8"))
            for e in led["sent"].values():
                if e["key"] == "anthropic:def456":
                    e["owner"] = "someone-else"
            path.write_text(json.dumps(led), "utf-8")

    push_core["on_send"] = steal
    msgs = api.run_alerts([live_row(90), live_row(90, key="anthropic:def456", name="Two")])
    assert [m["sent"] for m in msgs] == [True, None]
    assert len(push_core["sent"]) == 1 and "Work" in push_core["sent"][0]["message"]
    other = [e for e in ledger_of(api)["sent"].values() if e["key"] == "anthropic:def456"]
    assert other and all(e["owner"] == "someone-else" and e["at"] is None for e in other)


def test_unreadable_ledger_skips_the_run_and_keeps_the_file(api, push_core):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    path = api._alerts_dir() / A.LEDGER_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("", "utf-8")
    assert api.run_alerts([live_row(95)]) == []
    assert push_core["sent"] == [] and path.read_text("utf-8") == ""
    path.write_text("{garbage", "utf-8")
    api.post_alerts_evaluate({"rows": [live_row(95)]})
    assert push_core["sent"] == [] and path.read_text("utf-8") == "{garbage"


def test_failed_result_write_keeps_the_claim(api, push_core, monkeypatch):
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    real = api.alerts.commit

    def broken(*a, **k):
        raise PermissionError("disk")

    monkeypatch.setattr(api.alerts, "commit", broken)
    msgs = api.run_alerts([live_row(90)])                          # must not raise
    assert len(msgs) == 1 and msgs[0]["sent"] is True and len(push_core["sent"]) == 1
    sent = ledger_of(api)["sent"]
    assert sent and all(e["at"] is None and e["claim"] for e in sent.values())
    monkeypatch.setattr(api.alerts, "commit", real)
    assert api.run_alerts([live_row(91)]) == [] and len(push_core["sent"]) == 1


def test_unreadable_alert_settings_are_not_overwritten(api, push_core):
    path = api._alerts_dir() / A.ALERTS_FILE
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("{oops", "utf-8")
    r = api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    assert r["ok"] is False and r["error"] == "unreadable"
    assert path.read_text("utf-8") == "{oops"


def test_nous_kind_change_stores_the_new_kind_and_never_reuses_the_other_value(api, push_core):
    api.post_alerts({"key": "nous", "on": True, "value": 5, "kind": "credit"})
    out = api.post_alerts({"key": "nous", "on": True, "value": None, "kind": "window"})
    assert out["alerts"]["nous"]["kind"] == "window" and out["alerts"]["nous"]["value"] == 80  # not 5%
    out = api.post_alerts({"key": "nous", "on": False, "value": None, "kind": "credit"})
    assert out["alerts"]["nous"]["kind"] == "credit" and out["alerts"]["nous"]["value"] is None
    api.post_alerts({"key": "nous", "on": True, "value": 50, "kind": "window"})
    credit = {"key": "nous", "kind": "credit", "name": "Nous Portal", "balance_usd": 1.0, "fetched_at": iso(time.time() - 20)}
    api.post_alerts_evaluate({"rows": [credit]})
    assert push_core["sent"] == []                                 # a 50% window alert never reads $1


# ── hook (post_llm_call) ─────────────────────────────────────────────────────

def test_hook_returns_immediately_and_is_single_flight(tmp_path, push_core, monkeypatch):
    from conftest import load_api

    api = load_api()  # real _spawn (a daemon thread)
    monkeypatch.setattr(api, "_config_path", lambda: tmp_path / "plugin-data" / "settings.json")
    started, release = [], __import__("threading").Event()

    def slow_worker():
        started.append(1)
        release.wait(5)

    monkeypatch.setattr(api, "hook_worker", slow_worker)
    t0 = time.monotonic()
    assert api.on_post_llm_call(platform="telegram", session_id="s") is None
    assert time.monotonic() - t0 < 0.5
    api._hook_state["last"] = 0.0
    api.on_post_llm_call(platform="telegram")                       # worker still running: no second one
    time.sleep(0.2)
    assert len(started) == 1
    release.set()


def test_hook_skips_cron_subagents_and_runs_at_most_once_a_minute(api, push_core, monkeypatch):
    calls = []
    monkeypatch.setattr(api, "hook_worker", lambda: calls.append(1))
    api.on_post_llm_call(platform="cron")
    api.on_post_llm_call(platform="subagent")
    assert calls == []
    api.on_post_llm_call(platform="telegram")
    api.on_post_llm_call(platform="push")
    assert calls == [1]
    api._hook_state["last"] -= api.ALERTS_HOOK_MIN_S + 1
    api.on_post_llm_call(platform="cli")
    assert calls == [1, 1]


def test_hook_never_raises(api, monkeypatch):
    monkeypatch.setattr(api, "_spawn", lambda tag, fn: (_ for _ in ()).throw(RuntimeError("x")))
    assert api.on_post_llm_call(platform="telegram") is None


def test_hook_worker_fetches_single_account_providers_with_alerts_on(api, push_core, pools):
    reset = datetime.now(timezone.utc) + timedelta(hours=2)
    pools["pools"]["anthropic"] = FakePool([entry("abc123", "Work")])
    pools["pools"]["openai-codex"] = FakePool([entry("aaa111", "One"), entry("bbb222", "Two")])
    push_core["snapshots"]["anthropic"] = usage_snapshot([("Current session", 91.0, reset), ("Current week", 20.0, None)])
    push_core["snapshots"]["openai-codex"] = usage_snapshot([("Session", 99.0, reset)])
    api.save_config({"sections": {"nous": False, "api": False, "claude_code": False}})
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    api.post_alerts({"key": "openai-codex:aaa111", "on": True, "value": 80})
    api.hook_worker()
    assert push_core["fetches"] == ["anthropic"]       # the two-account Codex pool is left to the desktop rows
    assert push_core["fetch_kwargs"] == [{"read_only": True}]  # a background check never refreshes the account
    assert len(push_core["sent"]) == 1 and "Work 5h already at 91%" in push_core["sent"][0]["message"]
    api.hook_worker()                                   # within 120 s: no second fetch, no second alert
    assert push_core["fetches"] == ["anthropic"] and len(push_core["sent"]) == 1


def test_hook_worker_does_nothing_without_gateway_phone_or_alerts(api, push_core, pools):
    pools["pools"]["anthropic"] = FakePool([entry("abc123", "Work")])
    push_core["snapshots"]["anthropic"] = usage_snapshot([("Current session", 95.0, None)])
    api.hook_worker()                                   # no alert on
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    push_core["record"]["pid"] = os.getpid() + 1
    push_core["live_pids"].add(os.getpid() + 1)
    api.hook_worker()                                   # not the gateway
    push_core["record"]["pid"] = os.getpid()
    push_core["record"]["platforms"]["push"]["state"] = "disconnected"
    api.hook_worker()                                   # not paired
    assert push_core["fetches"] == [] and push_core["sent"] == []


def test_hook_worker_backs_off_after_an_unavailable_reading(api, push_core, pools):
    pools["pools"]["anthropic"] = FakePool([entry("abc123", "Work")])
    push_core["snapshots"]["anthropic"] = usage_snapshot([], unavailable_reason="rate limited")
    api.save_config({"sections": {"nous": False, "api": False}})
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    api.hook_worker()
    for memo in api._fetch_memo.values():
        assert memo["ttl"] == api.ALERTS_FETCH_BACKOFF_S
    api.hook_worker()
    assert push_core["fetches"] == ["anthropic"]


def test_hook_worker_nous_credits_and_admin_budget(api, push_core, pools, fake_module, monkeypatch):
    api.save_config({"sections": {"claude": False, "codex": False, "claude_code": False}})
    monkeypatch.setattr(api, "_fetch_nous", lambda: {"ok": True, "total_usd": 3.5, "usage_window": False, "windows": []})
    monkeypatch.setattr(api, "_secret", lambda name: "sk-admin-x" if name == "ANTHROPIC_ADMIN_KEY" else "")
    monkeypatch.setattr(api, "_fetch_api_spend", lambda provider, key: {
        "ok": True, "month_to_date_usd": 95.0, "period_start": datetime.now(timezone.utc).strftime("%Y-%m-01")})
    api.post_alerts({"key": "nous", "on": True, "value": 5})
    api.post_alerts({"key": "ANTHROPIC_ADMIN_KEY", "on": True, "value": 100})
    api.hook_worker()
    texts = sorted(m["message"] for m in push_core["sent"])
    assert len(texts) == 2
    assert "Anthropic API spend $95.00 this month, 90% of your $100.00 budget" in texts[0]
    assert "Nous Portal credits already at $3.50 (alert at $5.00)" in texts[1]
    assert "sk-admin-x" not in json.dumps(ledger_of(api)) + " ".join(texts)


# ── /plan-usage command ──────────────────────────────────────────────────────

def test_plan_usage_command_text(api, push_core, pools, monkeypatch):
    reset = datetime.now(timezone.utc) + timedelta(hours=3)
    pools["pools"]["anthropic"] = FakePool([entry("abc123", "Work")])
    pools["pools"]["openai-codex"] = FakePool([entry("aaa111", "One"), entry("bbb222", "Two")])
    push_core["snapshots"]["anthropic"] = usage_snapshot([("Current session", 83.0, reset), ("Current week", 41.0, None)])
    monkeypatch.setattr(api, "_fetch_nous", lambda: {"ok": True, "total_usd": 12.0, "usage_window": False, "windows": []})
    api.save_config({"sections": {"api": False, "claude_code": False}})
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    api.post_alerts_evaluate({"rows": [live_row(30, key="openai-codex:aaa111", name="One")]})
    text = api.plan_usage_command("")
    blocks = [b.splitlines() for b in text.split("\n\n")]
    lines = text.splitlines()
    local = reset.timestamp()
    claude, chatgpt = "\u2734\ufe0f", "\u26ab"
    assert [f"{claude} Work", f"\U0001f7e1 5h 83% · resets {api.alerts.hhmm(local)}", "\U0001f7e2 Weekly 41%"] in blocks
    assert any(b[0] == f"{chatgpt} One" and b[1].startswith("\U0001f7e2 5h 30%") for b in blocks)
    assert [f"{chatgpt} Two · no reading yet"] in blocks
    assert ["\U0001f7e3 Nous Portal · credits $12.00"] in blocks
    assert any(ln.startswith("\U0001f514 Work at 80%: Sent 80% at ") for ln in lines)
    assert api.alerts.hhmm(local).endswith(("AM", "PM"))
    assert "tok-SECRET-VALUE" not in text


def test_hhmm_is_12_hour_with_day_names():
    from datetime import datetime as dt
    hhmm = A.hhmm
    base = dt(2026, 12, 18, 9, 0).timestamp()            # Fri 18 Dec, 9:00 AM local
    assert hhmm(dt(2026, 12, 18, 21, 40).timestamp(), base) == "9:40 PM"
    assert hhmm(dt(2026, 12, 18, 0, 5).timestamp(), base) == "12:05 AM"
    assert hhmm(dt(2026, 12, 18, 12, 0).timestamp(), base) == "12:00 PM"
    assert hhmm(dt(2026, 12, 19, 1, 0).timestamp(), base) == "tomorrow 1:00 AM"
    assert hhmm(dt(2026, 12, 17, 23, 0).timestamp(), base) == "yesterday 11:00 PM"
    assert hhmm(dt(2026, 12, 22, 18, 0).timestamp(), base) == "Tue 6:00 PM"
    assert hhmm(dt(2027, 1, 3, 18, 0).timestamp(), base) == "Jan 3 6:00 PM"
    assert hhmm(None) == ""


def test_plan_usage_command_in_the_classic_cli_never_sends(api, push_core, pools):
    pools["pools"]["anthropic"] = FakePool([entry("abc123", "Work")])
    push_core["record"] = None                                  # no gateway in this process
    push_core["snapshots"]["anthropic"] = None                  # and no reading
    api.save_config({"sections": {"nous": False, "api": False, "codex": False, "claude_code": False}})
    api.post_alerts({"key": "anthropic:abc123", "on": False, "value": 80})
    text = api.plan_usage_command("")
    assert "Work · no reading yet" in text and push_core["sent"] == []


def test_plan_usage_rearm_command(api, push_core, pools):
    pools["pools"]["anthropic"] = FakePool([entry("abc123", "Work"), entry("def456", "Workshop")])
    api.save_config({"sections": {"nous": False, "api": False, "codex": False, "claude_code": False}})
    assert api.plan_usage_command("rearm Work") == "\U0001f514 No push alerts are on."
    api.post_alerts({"key": "anthropic:abc123", "on": True, "value": 80})
    api.post_alerts({"key": "anthropic:def456", "on": True, "value": 80})
    api.post_alerts_evaluate({"rows": [live_row(10), live_row(10, key="anthropic:def456", name="Workshop")]})
    api.post_alerts_evaluate({"rows": [live_row(90), live_row(90, key="anthropic:def456", name="Workshop")]})
    assert len(push_core["sent"]) == 2
    state = lambda k: api.get_alerts()["alerts"][k]["status"]["state"]
    assert api.plan_usage_command("rearm").startswith("Usage: /plan-usage rearm")
    assert "Alerts on: Work, Workshop" in api.plan_usage_command("rearm")
    assert "matches Work, Workshop" in api.plan_usage_command("rearm wor")       # ambiguous start
    assert 'No alert named "nope"' in api.plan_usage_command("rearm nope")
    out = api.plan_usage_command("rearm work")                                   # exact name wins, any case
    assert out.startswith("\U0001f514 Re-armed Work.")
    assert state("anthropic:abc123") == "armed" and state("anthropic:def456") == "sent"
    assert api.plan_usage_command("Re-arm WORKS").startswith("\U0001f514 Re-armed Workshop.")  # unique start
    api.post_alerts_evaluate({"rows": [live_row(91), live_row(91, key="anthropic:def456", name="Workshop")]})
    assert len(push_core["sent"]) == 4
    assert api.plan_usage_command("rearm all").startswith("\U0001f514 Re-armed Work, Workshop.")
    assert state("anthropic:abc123") == "armed" and state("anthropic:def456") == "armed"


def test_plan_usage_command_never_raises(api, monkeypatch):
    monkeypatch.setattr(api, "plan_usage_text", lambda refresh=True: 1 / 0)
    assert api.plan_usage_command("").startswith("Plan Usage: could not read usage")


# ── agent half registration, manifest, code rules ────────────────────────────

def test_register_adds_the_hook_and_the_command():
    spec = importlib.util.spec_from_file_location("plan_usage_pkg", ROOT / "__init__.py")
    pkg = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(pkg)

    class Ctx:
        def __init__(self):
            self.hooks, self.commands = [], []

        def register_hook(self, name, cb, **kw):
            self.hooks.append((name, cb))

        def register_command(self, name, handler, description="", **kw):
            self.commands.append((name, handler, description))

    ctx = Ctx()
    assert pkg.register(ctx) is None
    assert [h[0] for h in ctx.hooks] == ["post_llm_call"]
    assert [c[0] for c in ctx.commands] == ["plan-usage"] and ctx.commands[0][2]
    assert pkg.register(None) is None
    assert pkg.register(object()) is None              # an older ctx without the methods


def test_versions_and_manifest_agree():
    api_text = (ROOT / "dashboard" / "plugin_api.py").read_text("utf-8")
    yaml_text = (ROOT / "plugin.yaml").read_text("utf-8")
    manifest = json.loads((ROOT / "dashboard" / "manifest.json").read_text("utf-8"))
    assert 'PLUGIN_VERSION = "0.6.2"' in api_text
    assert "\nversion: 0.6.2\n" in yaml_text and manifest["version"] == "0.6.2"
    assert 'requires_hermes: ">=1.0.7"' in yaml_text
    assert "provides_hooks: [post_llm_call]" in yaml_text


def test_new_code_has_no_env_reads_token_access_or_private_core_imports():
    import ast

    allowed_private = {"gateway.outbound.send", "gateway.outbound.send.send_message_tool"}
    for rel in ("dashboard/alerts.py", "dashboard/plugin_api.py", "__init__.py"):
        tree = ast.parse((ROOT / rel).read_text("utf-8"))
        attrs = {ast.unparse(n) for n in ast.walk(tree) if isinstance(n, ast.Attribute)}
        attr_names = {n.attr for n in ast.walk(tree) if isinstance(n, ast.Attribute)}
        imported = set()
        for n in ast.walk(tree):
            if isinstance(n, ast.Import):
                imported |= {a.name for a in n.names}
            elif isinstance(n, ast.ImportFrom):
                imported |= {n.module or ""} | {f"{n.module}.{a.name}" for a in n.names}
        assert not {"os.environ", "os.getenv", "os.environ.get"} & attrs, rel
        assert not {"runtime_api_key", "access_token", "refresh_token"} & attr_names, rel
        assert not [m for m in imported if "account_usage_cache" in m], rel
        assert not [m for m in imported if m.rsplit(".", 1)[-1].startswith("_") and m != "__future__"], rel
        core = {m for m in imported if m.split(".")[0] in ("gateway", "agent", "hermes_cli", "tools")}
        if rel == "dashboard/alerts.py":
            assert not core, core                         # the evaluator imports nothing from Hermes
        private = {m for m in core if m.startswith("gateway.") and m not in allowed_private
                   and not m.startswith("gateway.status")}
        assert not private, private
