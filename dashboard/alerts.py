"""Plan Usage push alerts: the pure evaluator and the two alert files. No Hermes import, no network.

Loaded by file path from ``plugin_api.py`` (which the agent half also loads by path), so every
process that evaluates alerts runs this same code. It keeps NO state in memory: all dedupe lives in
``alerts-ledger.json`` under a cross-process lock, because Hermes can run several copies of the
plugin at once (the gateway's hook and router, one plugin-host process per secondary profile).

Files (both beside ``settings.json`` in the ROOT plugin-data dir, never inside it, so a settings save
cannot erase them):
  alerts.json         {"v": 1, "alerts": {<key>: {"on", "value", "kind", "armed_at"}}}
  alerts-ledger.json  sent levels, the last reading per window (false-100% guard), send status and
                      the latest reading per key (for /plan-usage text and the card status line).

Levels: plan windows "user" (the card's %) and "99"; credits "credit-user" (the card's $) and
"credit-0"; Admin-key budgets "budget-90" and "budget-100". A ledger key is
``<scope>|<key>|<window kind>|<level>``: never the threshold value, so changing the % mid-window does
not alert again. ``scope`` is "*" for pool accounts keyed by their entry id (one real account, alert
once) and the profile name for everything else (``anthropic:claude_code``, ``...:login``, ``nous`` and
Admin keys can be a different account in each profile).
"""

from __future__ import annotations

import json
import math
import os
import re
import tempfile
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

ALERTS_FILE = "alerts.json"
LEDGER_FILE = "alerts-ledger.json"
LOCK_FILE = "alerts.lock"

KINDS = ("window", "credit", "budget")
DEFAULTS = {"window": 80, "credit": 5, "budget": None}
ADMIN_ENVS = ("ANTHROPIC_ADMIN_KEY", "OPENAI_ADMIN_KEY")
NOUS_KEY = "nous"
ACCOUNT_KEY_RE = re.compile(r"^[a-z0-9-]+:[A-Za-z0-9_.:@+/-]+$")  # same rule as settings keys
ID_KEYED_RE = re.compile(r"^[a-z0-9-]+:[0-9a-f]{6,32}$")           # pool entries added with hermes auth add
ANTHROPIC_FAMILY = ("anthropic:", "claude-subscription-directsdk-experimental:")
KEY_MAX = 64
NAME_MAX = 40
MAX_KEYS = 200
MAX_ROWS = 200
MAX_WINDOWS = 12
MAX_LEDGER = 2000

SAME_WINDOW_S = 2 * 3600       # core recomputes reset_at on every fetch: same window within 2 h
STALE_S = {"window": 15 * 60, "credit": 15 * 60, "budget": 2 * 3600}  # Admin spend is cached 30 min
FUTURE_SLACK_S = 300
CLAIM_TTL_S = 6 * 60           # a send in flight blocks a second sender; the caller re-claims each
                               # message right before its send and stops waiting after 120 s
GUARD_TRUST_PCT = 50           # Anthropic 100.0 counts only after a trusted reading this high (same window)
PRUNE_AFTER_S = 7 * 86400
READING_KEEP_S = 7 * 86400
CREDIT_MARGIN_MIN = 0.50
CREDIT_MARGIN_PCT = 0.10
LOCK_TIMEOUT_S = 10.0
LOCK_STALE_S = 30.0

WINDOW_LEVELS = ("user", "99")
CREDIT_LEVELS = ("credit-user", "credit-0")
BUDGET_LEVELS = ("budget-90", "budget-100")


# ── small helpers ────────────────────────────────────────────────────────────

def clean_name(value: Any) -> str:
    return re.sub(r"[\x00-\x1f\x7f]", "", str(value or "")).strip()[:NAME_MAX]


def _num(value: Any) -> Optional[float]:
    if isinstance(value, bool) or value is None:
        return None
    try:
        out = float(value)
    except (TypeError, ValueError):
        return None
    return out if math.isfinite(out) else None


def parse_time(value: Any) -> Optional[float]:
    """ISO-8601 text (``Z`` allowed) or epoch seconds -> epoch seconds; None when unknown."""
    if isinstance(value, bool) or value is None:
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) and value > 0 else None
    if isinstance(value, datetime):
        dt = value
    else:
        text = str(value).strip()
        if not text or len(text) > 64:
            return None
        try:
            dt = datetime.fromisoformat(text.replace("Z", "+00:00").replace("z", "+00:00"))
        except ValueError:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def iso(ts: Optional[float]) -> Optional[str]:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat().replace("+00:00", "Z") if ts else None


def hhmm(ts: Optional[float], now: Optional[float] = None) -> str:
    """Local 12-hour wall-clock time of the machine running the gateway (where the phone owner is):
    ``9:40 PM`` today, ``tomorrow 1:00 AM`` / ``yesterday 11:00 PM``, ``Thu 6:00 PM`` within a week,
    else ``Jan 3 6:00 PM``."""
    if not ts:
        return ""
    dt = datetime.fromtimestamp(ts)
    clock = f"{dt.hour % 12 or 12}:{dt.minute:02d} {'AM' if dt.hour < 12 else 'PM'}"
    days = (dt.date() - datetime.fromtimestamp(now if now is not None else time.time()).date()).days
    if days == 0:
        return clock
    if days == 1:
        return f"tomorrow {clock}"
    if days == -1:
        return f"yesterday {clock}"
    if 1 < days < 7:
        return f"{dt.strftime('%a')} {clock}"
    return f"{dt.strftime('%b')} {dt.day} {clock}"


def money(value: Optional[float]) -> str:
    return f"${value:,.2f}" if value is not None else "$?"


def pct(value: Optional[float]) -> str:
    if value is None:
        return "?%"
    return f"{value:.0f}%" if abs(value - round(value)) < 0.05 else f"{value:.1f}%"


def valid_key(key: Any) -> bool:
    key = str(key or "")
    return (key == NOUS_KEY or key in ADMIN_ENVS
            or (len(key) <= KEY_MAX and bool(ACCOUNT_KEY_RE.match(key))))


def key_kind(key: str, hint: Any = None) -> str:
    """Best guess of an alert key's kind: Admin keys are budgets, accounts are windows, and Nous is
    whatever the caller saw (windows on usage-window plans, credits on credit plans)."""
    if key in ADMIN_ENVS:
        return "budget"
    if key == NOUS_KEY:
        return hint if hint in ("window", "credit") else "credit"
    return "window"


def ledger_scope(key: str, profile: str) -> str:
    return "*" if ID_KEYED_RE.match(key or "") else (profile or "default")


def month_bucket(ts: float) -> str:
    return datetime.fromtimestamp(ts, timezone.utc).strftime("%Y-%m")


def window_bucket(win: str, ts: float) -> str:
    """Fallback period for a window with no reset time (Nous's text-only gauges): one alert per UTC
    day, ISO week or month, matching the window's length, so a weekly gauge cannot re-alert daily."""
    dt = datetime.fromtimestamp(ts, timezone.utc)
    if win.startswith("weekly"):
        y, w, _ = dt.isocalendar()
        return f"{y}-W{w:02d}"
    if win.startswith("monthly"):
        return dt.strftime("%Y-%m")
    return dt.strftime("%Y-%m-%d")


_CANONICAL_RE = re.compile(r"^(5h|weekly|monthly|daily)( [a-z0-9][a-z0-9 ]{0,30})?$")
_FILLER_RE = re.compile(r"\b(current|weekly|week|monthly|month|daily|day|limits?|usage|models?|all)\b")


def window_kind(label: Any, reset: Optional[float] = None, fetched: Optional[float] = None,
                scope: Optional[str] = None) -> str:
    """Canonical window kind, the same rule as the desktop's ``alertWindowLabel``: a base (``5h``,
    ``weekly``, ``monthly``, ``daily``) plus the model words for a per-model cap (``weekly opus``,
    ``monthly large``). Desktop rows arrive already canonical; Hermes core labels (``Current session``,
    ``Current week``, ``Opus week``, Codex ``Session``, Nous ``Large models (monthly)``) are mapped here.
    ``scope``: "account"/"all" = base only, "model"/"top_tier" = base + model words, None = infer."""
    low = re.sub(r"\s+", " ", re.sub(r"[^a-z0-9 ]", " ", str(label or "").lower())).strip()
    canonical = _CANONICAL_RE.match(low) if scope is None else None
    if canonical and not (canonical.group(2) and _FILLER_RE.search(canonical.group(2))):
        return low
    if re.search(r"session|5h|5 hour|hour", low):
        base = "5h"
        # Core labels a ChatGPT Free account's 30-day window "Session" (it only knows 5h and 7d): a
        # reset further away than 5 hours cannot be a 5-hour window (the desktop renames it the same way).
        if reset and fetched:
            left = reset - fetched
            if left > 7 * 86400 + 3600:
                return "monthly"
            if left > 5 * 3600 + 600:
                return "weekly"
    elif "week" in low:
        base = "weekly"
    elif "month" in low:
        base = "monthly"
    elif "day" in low or "daily" in low:
        base = "daily"
    else:
        return low[:24] or "window"
    if scope in ("account", "all"):
        return base
    model = re.sub(r"\s+", " ", _FILLER_RE.sub(" ", low)).strip()[:20].strip()
    return f"{base} {model}" if model else base


def window_name(win: str) -> str:
    return win


# ── files: cross-process lock + atomic writes ─────────────────────────────────

def read_json(path: Path) -> dict:
    try:
        data = json.loads(Path(path).read_text("utf-8"))
    except FileNotFoundError:
        return {}
    except (OSError, ValueError, RecursionError):
        return {}
    return data if isinstance(data, dict) else {}


class FileUnreadable(OSError):
    """An alerts file exists but cannot be read as a JSON object (empty, cut short, garbage, or an I/O
    error). ``update_file`` raises it instead of starting from {}: writing {} back would wipe the sent
    records and re-send every alert."""


def read_json_strict(path: Path) -> dict:
    """{} only when the file does not exist; anything else unreadable raises ``FileUnreadable``."""
    path = Path(path)
    try:
        text = path.read_text("utf-8")
    except FileNotFoundError:
        return {}
    except (OSError, ValueError) as exc:  # ValueError: not UTF-8
        raise FileUnreadable(f"{path.name}: {type(exc).__name__}") from exc
    if not text.strip():
        raise FileUnreadable(f"{path.name}: empty")
    try:
        data = json.loads(text)
    except (ValueError, RecursionError) as exc:
        raise FileUnreadable(f"{path.name}: not JSON") from exc
    if not isinstance(data, dict):
        raise FileUnreadable(f"{path.name}: not an object")
    return data


def write_json(path: Path, data: dict) -> None:
    """Unique temp file, flushed to disk (fsync), then os.replace (one retry: Windows refuses a replace
    while another process briefly holds the target open)."""
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=path.stem + ".", suffix=".json.tmp", dir=str(path.parent))
    tmp = Path(tmp_name)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(json.dumps(data, indent=1, sort_keys=True))
            fh.flush()
            os.fsync(fh.fileno())
        try:
            os.replace(tmp, path)
        except PermissionError:
            time.sleep(0.2)
            os.replace(tmp, path)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


class LockTimeout(RuntimeError):
    pass


@contextmanager
def file_lock(directory: Path, timeout: float = LOCK_TIMEOUT_S, stale: float = LOCK_STALE_S):
    """Cross-process lock: a lock file created with O_CREAT|O_EXCL. A lock older than ``stale``
    seconds (its holder died) is broken. Every holder only does a quick read-modify-write."""
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / LOCK_FILE
    deadline = time.monotonic() + timeout
    while True:
        try:
            fd = os.open(str(path), os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            break
        except FileExistsError:
            try:
                if time.time() - path.stat().st_mtime > stale:
                    path.unlink(missing_ok=True)
                    continue
            except OSError:
                pass
        except PermissionError:  # Windows: the file is being deleted by its last holder
            pass
        if time.monotonic() > deadline:
            raise LockTimeout("alerts files are busy")
        time.sleep(0.05)
    try:
        os.write(fd, f"{os.getpid()} {time.time():.0f}".encode())
    finally:
        os.close(fd)
    try:
        yield
    finally:
        try:
            path.unlink()
        except OSError:
            pass


def update_file(directory: Path, name: str, fn):
    """Locked read-modify-write of one alerts file: ``fn(data) -> result``; written when changed.
    Raises ``LockTimeout`` when busy and ``FileUnreadable`` (an OSError) when the file exists but
    cannot be read: callers skip this run rather than overwrite it."""
    with file_lock(directory):
        path = Path(directory) / name
        data = read_json_strict(path)
        before = json.dumps(data, sort_keys=True)
        result = fn(data)
        if json.dumps(data, sort_keys=True) != before:
            write_json(path, data)
        return result


# ── alert settings ───────────────────────────────────────────────────────────

def validate_value(kind: str, value: Any) -> tuple[Optional[float], Optional[str]]:
    """(clean value, error). window: whole % 1-98; credit: USD >= 0; budget: USD > 0."""
    num = _num(value)
    if num is None:
        return None, "Enter a number."
    if kind == "window":
        if abs(num - round(num)) > 1e-9 or not 1 <= num <= 98:
            return None, "Use a whole percentage from 1 to 98 (99% is a built-in alert)."
        return int(round(num)), None
    if kind == "credit":
        if not 0 <= num <= 1_000_000:
            return None, "Use a dollar amount of 0 or more ($0 is a built-in alert)."
        return round(num, 2), None
    if kind == "budget":
        if not 0 < num <= 100_000_000:
            return None, "Use a monthly budget above $0."
        return round(num, 2), None
    return None, "Unknown alert kind."


def normalize_alerts(raw: Any) -> dict:
    raw = raw if isinstance(raw, dict) else {}
    items = raw.get("alerts") if isinstance(raw.get("alerts"), dict) else {}
    out: dict[str, dict] = {}
    for key, entry in items.items():
        if len(out) >= MAX_KEYS:
            break
        if not valid_key(key) or not isinstance(entry, dict):
            continue
        kind = entry.get("kind") if entry.get("kind") in KINDS else key_kind(key)
        if key in ADMIN_ENVS:
            kind = "budget"
        elif key != NOUS_KEY:
            kind = "window"
        value = entry.get("value")
        value = validate_value(kind, value)[0] if value is not None else None
        out[key] = {"on": entry.get("on") is True and (kind != "budget" or value is not None),
                    "value": value, "kind": kind, "armed_at": _num(entry.get("armed_at"))}
    return {"v": 1, "alerts": out}


def load_alerts(directory: Path) -> dict:
    return normalize_alerts(read_json(Path(directory) / ALERTS_FILE))["alerts"]


def set_alert(directory: Path, key: str, on: bool, value: Any, kind: str, now: float) -> dict:
    """Store one card's switch + value (already validated). Returns the stored entry."""
    def apply(data: dict) -> dict:
        clean = normalize_alerts(data)
        alerts = clean["alerts"]
        prev = alerts.get(key) or {}
        if key not in alerts and len(alerts) >= MAX_KEYS:
            raise ValueError("too many alerts")
        prev_value = prev.get("value") if prev.get("kind") == kind else None  # $5 is not 5%
        entry = {"on": bool(on), "value": value if value is not None else prev_value,
                 "kind": kind, "armed_at": prev.get("armed_at")}
        if on and not prev.get("on"):
            entry["armed_at"] = now
        alerts[key] = entry
        data.clear()
        data.update(clean)
        return dict(entry)
    return update_file(directory, ALERTS_FILE, apply)


def threshold(entry: dict, kind: str) -> Optional[float]:
    value = _num(entry.get("value"))
    if value is None:
        value = DEFAULTS.get(kind)
    if value is None:
        return None
    if kind == "window":
        return float(max(1, min(98, int(round(value)))))
    return max(0.0, float(value))


# ── readings (rows from the desktop, or built by the hook worker) ─────────────

def clean_rows(rows: Any) -> list[dict]:
    """Coerce posted rows to the contract's shape; at most MAX_ROWS rows and MAX_WINDOWS windows."""
    out = []
    for row in (rows if isinstance(rows, list) else [])[:MAX_ROWS]:
        if not isinstance(row, dict) or not valid_key(row.get("key")):
            continue
        key = str(row["key"])
        kind = row.get("kind") if row.get("kind") in KINDS else key_kind(key)
        item: dict[str, Any] = {"key": key, "kind": kind, "name": clean_name(row.get("name")) or key[:NAME_MAX]}
        if kind == "window":
            wins = []
            for w in (row.get("windows") if isinstance(row.get("windows"), list) else [])[:MAX_WINDOWS]:
                if not isinstance(w, dict):
                    continue
                used = _num(w.get("used_pct", w.get("used_percent")))
                scope = w.get("scope") if w.get("scope") in ("account", "all", "model", "top_tier") else None
                wins.append({"label": clean_name(w.get("label"))[:24], "used_pct": used, "scope": scope,
                             "reset_at": parse_time(w.get("reset_at", w.get("resets_at"))),
                             "fetched_at": parse_time(w.get("fetched_at", row.get("fetched_at")))})
            item["windows"] = wins
        elif kind == "credit":
            item["balance_usd"] = _num(row.get("balance_usd"))
            item["fetched_at"] = parse_time(row.get("fetched_at"))
        else:
            item["spend_usd"] = _num(row.get("spend_usd"))
            item["period_start"] = parse_time(row.get("period_start"))
            item["fetched_at"] = parse_time(row.get("fetched_at"))
        out.append(item)
    return out


def _fresh(fetched: Optional[float], kind: str, now: float) -> bool:
    return fetched is not None and now - STALE_S[kind] <= fetched <= now + FUTURE_SLACK_S


# ── ledger ───────────────────────────────────────────────────────────────────

def empty_ledger() -> dict:
    return {"v": 1, "sent": {}, "last": {}, "pending": {}, "status": {}, "readings": {}}


def normalize_ledger(raw: Any) -> dict:
    raw = raw if isinstance(raw, dict) else {}
    out = empty_ledger()
    for part in ("sent", "last", "pending", "status", "readings"):
        val = raw.get(part)
        if isinstance(val, dict):
            out[part] = {str(k): v for k, v in val.items() if isinstance(v, dict)}
    return out


def same_window(entry: dict, reset: Optional[float], bucket: str, now: float) -> bool:
    old = _num(entry.get("reset"))
    if old is not None and reset is not None:
        return abs(old - reset) <= SAME_WINDOW_S
    if old is not None and reset is None:
        return old > now  # the recorded window has not reset yet
    return entry.get("bucket") == bucket


def _handled(entry: Optional[dict], reset, bucket, now) -> bool:
    if not entry or not same_window(entry, reset, bucket, now):
        return False
    if _num(entry.get("at")) is not None:
        return True
    claim = _num(entry.get("claim"))
    return claim is not None and now - claim < CLAIM_TTL_S


def prune(ledger: dict, now: float) -> None:
    cut = now - PRUNE_AFTER_S
    month = month_bucket(now)
    for lkey in list(ledger["sent"]):
        e = ledger["sent"][lkey]
        reset = _num(e.get("reset"))
        if reset is not None and reset < cut:
            del ledger["sent"][lkey]
        elif e.get("level", "").startswith("budget") and e.get("bucket", "") < month and \
                (_num(e.get("at")) or _num(e.get("claim")) or 0) < now - 62 * 86400:
            del ledger["sent"][lkey]
        elif reset is None and not e.get("level", "").startswith(("credit", "budget")) and \
                (_num(e.get("at")) or _num(e.get("claim")) or 0) < now - 40 * 86400:
            del ledger["sent"][lkey]
    for part in ("last", "pending"):
        for k in list(ledger[part]):
            e = ledger[part][k]
            reset = _num(e.get("reset"))
            if reset is not None:
                gone = reset < cut  # keep a window's last reading until it reset a week ago
            else:
                gone = (_num(e.get("at")) or _num(e.get("since")) or 0) < cut
            if gone:
                del ledger[part][k]
    for k in list(ledger["readings"]):
        if (_num(ledger["readings"][k].get("at")) or 0) < now - READING_KEEP_S:
            del ledger["readings"][k]
    for part in ("sent", "last", "pending", "readings", "status"):
        if len(ledger[part]) > MAX_LEDGER:
            keep = sorted(ledger[part].items(),
                          key=lambda kv: _num(kv[1].get("at")) or _num(kv[1].get("claim"))
                          or _num(kv[1].get("since")) or 0)[-MAX_LEDGER:]
            ledger[part] = dict(keep)


# ── the evaluator ────────────────────────────────────────────────────────────

def evaluate(rows: list[dict], alerts: dict, ledger: Any, *, profile: str, now: float,
             claim: bool = True, owner: Optional[str] = None) -> tuple[list[dict], dict]:
    """Readings + alert settings + ledger -> (messages to send, updated ledger). Pure.

    Every row is remembered as the latest reading of its key. Rows whose key has alerts on are
    evaluated; due levels not yet handled in the current window become one message per row and
    window. With ``claim`` (the gateway process with a paired phone) each due level is claimed in
    the ledger so no other process sends it too; the caller then sends and calls ``commit``. Without
    ``claim`` nothing is claimed and no message is returned (record only). ``owner`` tags the claims
    so the sender can re-claim each message right before sending it (``reclaim``).

    A reading whose kind differs from the alert's stored kind is skipped: the Nous card's value is a
    % on a usage-window plan and a $ on a credit plan, and one is never read as the other."""
    ledger = normalize_ledger(json.loads(json.dumps(ledger if isinstance(ledger, dict) else {})))
    prune(ledger, now)
    messages: list[dict] = []
    for row in clean_rows(rows):
        key = row["key"]
        scope = ledger_scope(key, profile)
        prev_reading = ledger["readings"].get(f"{scope}|{key}") or {}
        _remember_reading(ledger, scope, row, now)
        entry = alerts.get(key)
        if not entry or not entry.get("on"):
            continue
        # Q2=A: the first reading after the switch was turned on reports "already at" a passed level.
        armed_at = _num(entry.get("armed_at")) or 0
        first = (_num(prev_reading.get("at")) or 0) < armed_at or not prev_reading
        kind = row["kind"]
        if entry.get("kind") in KINDS and entry["kind"] != kind:
            continue  # e.g. a $5 credit alert must not become 5% on a usage-window plan
        if kind == "window":
            messages += _eval_windows(row, entry, ledger, scope, now, claim, first)
        elif kind == "credit":
            messages += _eval_credit(row, entry, ledger, scope, now, claim, first)
        else:
            messages += _eval_budget(row, entry, ledger, scope, now, claim)
    if claim and owner:
        for msg in messages:
            msg["owner"] = owner
            for lkey in msg["levels"]:
                ledger["sent"][lkey]["owner"] = owner
    return messages, ledger


def reclaim(ledger: Any, message: dict, *, now: float) -> tuple[bool, dict]:
    """Right before sending ``message``: True (every claim extended to ``now``) when all its levels are
    still claimed by this sender and not yet sent; False when a claim was lost (it expired and another
    process took the level, or the level was sent or re-armed meanwhile): the message is then dropped."""
    ledger = normalize_ledger(ledger)
    owner = message.get("owner")
    entries = [ledger["sent"].get(lkey) for lkey in message.get("levels", ())]
    if not owner or not entries or any(
            e is None or e.get("owner") != owner or _num(e.get("at")) is not None for e in entries):
        return False, ledger
    for e in entries:
        e["claim"] = now
    return True, ledger


def _remember_reading(ledger: dict, scope: str, row: dict, now: float) -> None:
    rec: dict[str, Any] = {"name": row["name"], "kind": row["kind"], "at": now}
    if row["kind"] == "window":
        rec["windows"] = [{"label": w["label"], "used_pct": w["used_pct"], "reset_at": w["reset_at"],
                           "fetched_at": w["fetched_at"], "scope": w["scope"]} for w in row["windows"]]
    elif row["kind"] == "credit":
        rec.update(balance_usd=row["balance_usd"], fetched_at=row["fetched_at"])
    else:
        rec.update(spend_usd=row["spend_usd"], period_start=row["period_start"], fetched_at=row["fetched_at"])
    ledger["readings"][f"{scope}|{row['key']}"] = rec


def _claim(ledger, scope, key, win, levels, reset, bucket, now, claim, label) -> list[str]:
    lkeys = []
    for level in levels:
        lkey = f"{scope}|{key}|{win}|{level}"
        lkeys.append(lkey)
        if claim:
            ledger["sent"][lkey] = {"scope": scope, "key": key, "win": win, "level": level, "reset": reset,
                                    "bucket": bucket, "at": None, "claim": now, "label": label}
    return lkeys


def _sticky_win(ledger: dict, scope: str, key: str, win: str, reset: Optional[float],
                own_weekly: bool = True) -> str:
    """Keep a Codex window whose label is derived from the time left under the kind it was first seen
    as, so its ledger key never changes mid-window: a 30-day window stays "monthly" in its last week
    and hours, and a ChatGPT weekly-only window stays "weekly" in its last 5 hours.

    "5h" sticks to "weekly" only on an ``openai-codex`` row with no weekly window of its own in this
    reading: a real 5-hour window often resets within 2 h of the account's real weekly window and
    must not borrow its kind (its 85% would be pushed as "weekly at 85%")."""
    if win not in ("5h", "weekly") or reset is None:
        return win
    candidates = ["monthly"]
    if win == "5h" and key.startswith("openai-codex:") and not own_weekly:
        candidates.append("weekly")
    for other in candidates:
        rec = ledger["last"].get(f"{scope}|{key}|{other}")
        if rec and _num(rec.get("reset")) is not None and abs(rec["reset"] - reset) <= SAME_WINDOW_S:
            return other
    return win


def _eval_windows(row, entry, ledger, scope, now, claim, first=False) -> list[dict]:
    out = []
    key, name = row["key"], row["name"]
    user = threshold(entry, "window")
    anthropic = key.startswith(ANTHROPIC_FAMILY)
    kinds = [window_kind(w["label"], w["reset_at"], w["fetched_at"], w.get("scope")) for w in row["windows"]]
    for i, w in enumerate(row["windows"]):
        used, reset, fetched = w["used_pct"], w["reset_at"], w["fetched_at"]
        if used is None or used < 0 or not _fresh(fetched, "window", now):
            continue  # stale, unknown or failed reading
        if reset is not None and reset <= now:
            continue  # the window already reset: this reading is old news
        own_weekly = any(k == "weekly" for j, k in enumerate(kinds) if j != i)
        win = _sticky_win(ledger, scope, key, kinds[i], reset, own_weekly)
        bucket = window_bucket(win, fetched)
        rk = f"{scope}|{key}|{win}"
        prev = ledger["last"].get(rk)
        prev_same = prev if prev and same_window(prev, reset, bucket, now) else None
        pend = ledger["pending"].get(rk)
        if pend and not same_window(pend, reset, bucket, now):
            ledger["pending"].pop(rk, None)
            pend = None
        if used < 99:
            ledger["pending"].pop(rk, None)
        # Core reads an Anthropic utilization of exactly 1 (%) as 100 (fraction scaling, upstream
        # #145660), and keeps reporting 100 until the window reaches 2%, so repeated readings prove
        # nothing. A 100.0 counts only when the previous trusted reading in this window was 50+ (it
        # climbed there); otherwise it is treated as the bug: no alert, the levels stay armed. Real
        # exhaustion climbs through the user level and 99 first. Other readings are never held back.
        if anthropic and used == 100.0:
            prev_used = _num(prev_same.get("used")) if prev_same else None
            trusted = prev_used is not None and prev_used >= GUARD_TRUST_PCT and not prev_same.get("suspect")
            if not trusted:
                ledger["pending"].pop(rk, None)
                ledger["last"][rk] = {"used": used, "reset": reset, "bucket": bucket, "at": now, "suspect": True}
                continue
        ledger["last"][rk] = {"used": used, "reset": reset, "bucket": bucket, "at": now}
        due = []
        if used >= user:
            due.append("user")
        if used >= 99:
            due.append("99")
        due = [lv for lv in due if not _handled(ledger["sent"].get(f"{scope}|{key}|{win}|{lv}"), reset, bucket, now)]
        if not due:
            continue
        ledger["pending"].pop(rk, None)
        already = first
        when = f", resets {hhmm(reset)}" if reset else ""
        label = window_name(win)
        if due == ["user"]:
            body = (f"{name} {label} already at {pct(used)} (alert at {pct(user)})" if already
                    else f"{name} {label} at {pct(used)} (alert at {pct(user)})")
            sent_label = pct(user)
        elif due == ["99"]:
            body = f"{name} {label} at {pct(used)} (99% alert)"
            sent_label = "99%"
        else:
            body = (f"{name} {label} already at {pct(used)} (alerts at {pct(user)} and 99%)" if already
                    else f"{name} {label} at {pct(used)} (passed {pct(user)} and 99%)")
            sent_label = "99%"
        lkeys = _claim(ledger, scope, key, win, due, reset, bucket, now, claim, sent_label)
        if claim:
            out.append({"key": key, "scope": scope, "levels": lkeys, "text": f"Plan Usage: {body}{when}"})
    return out


def _eval_credit(row, entry, ledger, scope, now, claim, first=False) -> list[dict]:
    key, name = row["key"], row["name"]
    bal = row["balance_usd"]
    if bal is None or not _fresh(row["fetched_at"], "credit", now):
        return []  # a balance that failed to parse is never $0
    user = threshold(entry, "credit")
    margin = max(CREDIT_MARGIN_MIN, CREDIT_MARGIN_PCT * user)
    lk = {lv: f"{scope}|{key}|credit|{lv}" for lv in CREDIT_LEVELS}
    if bal > user + margin:  # recharged: re-arm both levels
        for lkey in lk.values():
            ledger["sent"].pop(lkey, None)
        return []
    due = []
    if bal <= user:
        due.append("credit-user")
    if bal <= 0:
        due.append("credit-0")
    due = [lv for lv in due if not _handled(ledger["sent"].get(lk[lv]), None, "credit", now)]
    if not due:
        return []
    if "credit-0" in due:
        body, label = f"{name} credits used up ({money(bal)})", "$0"
    else:
        verb = "already at" if first else "at"
        body, label = f"{name} credits {verb} {money(bal)} (alert at {money(user)})", money(user)
    lkeys = _claim(ledger, scope, key, "credit", due, None, "credit", now, claim, label)
    return [{"key": key, "scope": scope, "levels": lkeys, "text": f"Plan Usage: {body}"}] if claim else []


def _eval_budget(row, entry, ledger, scope, now, claim) -> list[dict]:
    key, name = row["key"], row["name"]
    spend, start = row["spend_usd"], row["period_start"]
    budget = threshold(entry, "budget")
    if spend is None or start is None or not budget or not _fresh(row["fetched_at"], "budget", now):
        return []
    bucket = month_bucket(start)  # the reading's own UTC month, not "now" (a cached reading can cross the 1st)
    due = []
    if spend >= 0.9 * budget:
        due.append("budget-90")
    if spend >= budget:
        due.append("budget-100")
    due = [lv for lv in due if not _handled(ledger["sent"].get(f"{scope}|{key}|budget|{lv}"), None, bucket, now)]
    if not due:
        return []
    if "budget-100" in due:
        body, label = f"{name} spend {money(spend)} this month, over your {money(budget)} budget", "100%"
    else:
        body, label = f"{name} spend {money(spend)} this month, 90% of your {money(budget)} budget", "90%"
    lkeys = _claim(ledger, scope, key, "budget", due, None, bucket, now, claim, label)
    return [{"key": key, "scope": scope, "levels": lkeys, "text": f"Plan Usage: {body}"}] if claim else []


def commit(ledger: Any, message: dict, *, ok: bool, now: float, state: Optional[str] = None,
           text: Optional[str] = None) -> dict:
    """After a send: ``ok`` marks the claimed levels sent; otherwise the claims are dropped (the level
    stays armed and the next reading retries) and, with ``state``, the card shows why."""
    ledger = normalize_ledger(ledger)
    owner = message.get("owner")
    for lkey in message.get("levels", ()):
        entry = ledger["sent"].get(lkey)
        if entry is None or (owner and entry.get("owner") not in (None, owner)):
            continue  # another sender's claim since: not ours to mark or drop
        if ok:
            entry["at"], entry["claim"] = now, None
        elif _num(entry.get("at")) is None:
            del ledger["sent"][lkey]
        else:
            entry["claim"] = None
    skey = f"{message.get('scope')}|{message.get('key')}"
    if ok:
        ledger["status"].pop(skey, None)
    elif state:
        ledger["status"][skey] = {"state": state, "text": text or "", "at": now}
    return ledger


# ── manual re-arm (the card's Re-arm button) ─────────────────────────────────

def rearm(ledger: Any, key: str, scope: str) -> tuple[dict, int]:
    """Forget the sent marks of ``key`` in ``scope`` so every level can alert again at the next
    reading. A claim still in flight (a send under way) is left alone so it cannot double-send.
    Returns the new ledger and how many sent marks were dropped."""
    ledger = normalize_ledger(ledger)
    dropped = 0
    for lkey, e in list(ledger["sent"].items()):
        if e.get("scope") != scope or e.get("key") != key:
            continue
        if _num(e.get("at")) is None:
            continue  # only a claim: a send is in flight
        del ledger["sent"][lkey]
        dropped += 1
    ledger["status"].pop(f"{scope}|{key}", None)
    return ledger, dropped


# ── card status line ─────────────────────────────────────────────────────────

def status_for(key: str, entry: dict, ledger: Any, *, profile: str, paired: bool, now: float) -> dict:
    if not entry or not entry.get("on"):
        return {"state": "off", "text": "Off"}
    if not paired:
        return {"state": "no_phone", "text": "No phone paired"}
    ledger = normalize_ledger(ledger)
    scope = ledger_scope(key, profile)
    err = ledger["status"].get(f"{scope}|{key}")
    if err and err.get("state") in ("unreachable", "no_phone"):
        return {"state": err["state"], "text": err.get("text") or "Phone not reachable"}
    latest = None
    for e in ledger["sent"].values():
        if e.get("scope") != scope or e.get("key") != key or _num(e.get("at")) is None:
            continue
        reset = _num(e.get("reset"))
        if reset is not None and reset <= now:
            continue  # that window has reset: re-armed
        if e.get("level", "").startswith("budget") and e.get("bucket") != month_bucket(now):
            continue
        if latest is None or e["at"] > latest["at"]:
            latest = e
    if latest is not None:
        level = latest.get("level", "")
        if level.startswith("credit"):
            rearm = "re-arms after a top-up"
        elif level.startswith("budget"):
            rearm = "re-arms next month"
        elif _num(latest.get("reset")) is not None:
            rearm = f"re-arms {hhmm(latest['reset'])}"
        else:
            rearm = "re-arms next window"
        return {"state": "sent", "text": f"Sent {latest.get('label') or ''} at {hhmm(latest['at'])}, {rearm}"}
    if f"{scope}|{key}" in ledger["readings"]:
        return {"state": "armed", "text": "Armed"}
    return {"state": "waiting", "text": "Waiting for a reading"}
