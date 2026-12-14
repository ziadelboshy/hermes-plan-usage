"""Plan Usage backend: plan/credit/spend readouts for the desktop status bar.

Sections (each can be switched off on the plugin's Settings -> Plugins -> Plan Usage page):
  claude  - the Anthropic accounts in Hermes's credential pool (names, order, default)
  claude_code - the Claude Code subscription provider plugin (claude-subscription-directsdk-experimental):
            its pooled logins, or, with no pool, the one login the plugin is set to use
  codex   - the openai-codex accounts in Hermes's credential pool (names, order, default)
  nous    - Nous Portal subscription + top-up credits, through Hermes's own credits view
  api     - month-to-date API spend from an Anthropic and/or OpenAI *Admin* key

Usage windows (5-hour / weekly percentages) are NOT fetched here: the desktop half reads them from
the gateway's ``model.options`` RPC, which serves Hermes core's own per-account usage cache. This
backend never reads, holds or sends a subscription token.

Credentials: the two Admin keys are declared ``config_schema`` secrets (``ANTHROPIC_ADMIN_KEY`` /
``OPENAI_ADMIN_KEY``, set in Settings -> Plugins -> Plan Usage) and are read only with
``agent.secret_scope.get_secret``. The plugin never opens ``.env`` or ``auth.json``. Key values are
never returned, logged or stored by this plugin.

Writes: the plugin's own settings file under ``<root HERMES_HOME>/plugin-data/plan-usage/`` (one
file shared by every profile, since the status bar is app-wide), and, only
when the user clicks the star, the credential-pool order through Hermes's public
``CredentialPool.move_entry`` (same effect as ``hermes auth priority``).

Account keys: settings (names, switches) are keyed ``<provider>:<entry id>`` for accounts added with
``hermes auth add`` and ``<provider>:<source>`` (``claude_code``, ``hermes_pkce``, ``env:NAME``...) for
rows Hermes seeds itself, because in a named profile Hermes gives seeded rows a new id on each load.
"""

from __future__ import annotations

import contextvars
import json
import logging
import math
import os
import re
import tempfile
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import HTTPRedirectHandler, Request, build_opener

try:
    from fastapi import APIRouter
except Exception:  # pragma: no cover - lets the pure helpers import without fastapi
    class APIRouter:  # type: ignore[no-redef]
        def get(self, *_a, **_k):
            return lambda fn: fn

        post = get

logger = logging.getLogger("plan_usage")
router = APIRouter()

PLUGIN_ID = "plan-usage"
SETTINGS_FILE = "settings.json"

SECTIONS = ("nous", "codex", "claude", "claude_code", "api")  # display order
# Claude Code subscription provider plugin (drives a Claude plan through the official CLI). Its usage
# windows come from the same model.options cache; its logins can be pooled or a single config dir.
CLAUDE_CODE = "claude-subscription-directsdk-experimental"
POOL_PROVIDERS = {"claude": "anthropic", "codex": "openai-codex", "claude_code": CLAUDE_CODE}
FAMILY_NAMES = {"anthropic": "Claude", "openai-codex": "ChatGPT", CLAUDE_CODE: "Claude Code"}
LOGIN_KEY = "login"  # settings key suffix of the provider's own (unpooled) login: <provider>:login
# Fixed Admin-key slots. Each is a declared config_schema secret (plugin.yaml), read via get_secret.
ADMIN_KEYS = (
    {"env": "ANTHROPIC_ADMIN_KEY", "provider": "anthropic"},
    {"env": "OPENAI_ADMIN_KEY", "provider": "openai"},
)
ADMIN_ENVS = tuple(k["env"] for k in ADMIN_KEYS)
NAME_MAX = 40
KEY_MAX = 64      # longest account key / switch id kept in settings
MAX_ITEMS = 200   # most names / switched-off ids kept in settings

DEFAULT_CONFIG: dict[str, Any] = {
    "sections": {s: True for s in SECTIONS},
    "names": {},            # account key (see account_key) -> display name
    "key_names": {},        # ANTHROPIC_ADMIN_KEY / OPENAI_ADMIN_KEY -> display name
    "disabled": [],         # account keys and Admin-key names switched off
    "poll_seconds": 120,
    "warn_near_limit": False,  # pop up a warning when the default account passes 90% (off: chips show it)
}

PLUGIN_VERSION = "0.5.0"
NOUS_TTL_S = 300
API_TTL_S = 1800
FAIL_TTL_S = 120  # a failed fetch retries soon instead of pinning the error for a full TTL
# Hermes core drops a usage snapshot older than 15 min from model.options (SNAPSHOT_STALE_AFTER_S) and
# refreshes it only after answering, so polling slower than that would leave every plan chip empty.
POLL_MAX_S = 600
HTTP_TIMEOUT_S = 15
FORCE_FLOOR_S = 30  # a forced refresh (click / palette) bypasses the caches at most this often

_lock = threading.RLock()
_config_lock = threading.RLock()
_nous_cache: dict[str, Any] = {}
_api_cache: dict[str, dict] = {}
_inflight: set[str] = set()
_last_forced = 0.0


# ── config (plugin-owned, in Hermes plugin storage) ──────────────────────────

def _config_path() -> Path:
    """``<root HERMES_HOME>/plugin-data/plan-usage/settings.json``: ONE file for every profile.

    The status bar belongs to the desktop app, not to a profile, but Desktop routes each plugin
    request to the active profile. A per-profile file therefore made the chips swap between saved
    names and defaults as the active profile changed. The root home is resolved with the public
    ``hermes_constants.get_default_hermes_root`` (it ignores the per-request profile override and
    maps a ``profiles/<name>`` process home back to its root). Older cores without it keep the
    profile's own plugin-data dir."""
    try:
        from hermes_constants import get_default_hermes_root
    except ImportError:
        from plugins.plugin_storage import plugin_data_dir

        return Path(plugin_data_dir(PLUGIN_ID)) / SETTINGS_FILE
    return Path(get_default_hermes_root()) / "plugin-data" / PLUGIN_ID / SETTINGS_FILE


def _clean_name(value: Any) -> str:
    text = re.sub(r"[\x00-\x1f\x7f]", "", str(value or "")).strip()
    return text[:NAME_MAX]


_ACCOUNT_KEY_RE = re.compile(r"^[a-z0-9-]+:[A-Za-z0-9_.:@+/-]+$")


def normalize_config(raw: Any) -> dict:
    """Coerce any stored/posted config into the known shape; unknown keys are dropped."""
    raw = raw if isinstance(raw, dict) else {}
    cfg = json.loads(json.dumps(DEFAULT_CONFIG))
    sections = raw.get("sections") if isinstance(raw.get("sections"), dict) else {}
    for s in SECTIONS:
        if s in sections:
            cfg["sections"][s] = bool(sections[s])
    names = raw.get("names") if isinstance(raw.get("names"), dict) else {}
    for k, v in names.items():
        if len(cfg["names"]) >= MAX_ITEMS:
            break
        key, name = str(k), _clean_name(v)
        if name and len(key) <= KEY_MAX and _ACCOUNT_KEY_RE.match(key):
            cfg["names"][key] = name
    key_names = raw.get("key_names") if isinstance(raw.get("key_names"), dict) else {}
    cfg["key_names"] = {str(k).upper(): _clean_name(v) for k, v in key_names.items()
                        if str(k).upper() in ADMIN_ENVS and _clean_name(v)}
    disabled = []
    for item in raw.get("disabled") or []:
        if len(disabled) >= MAX_ITEMS:
            break
        text = str(item or "").strip()
        if text and len(text) <= KEY_MAX and re.match(r"^[A-Za-z0-9_.:@+/-]+$", text) and text not in disabled:
            disabled.append(text)
    cfg["disabled"] = disabled
    try:
        cfg["poll_seconds"] = max(60, min(POLL_MAX_S, int(raw.get("poll_seconds", 120))))
    except (TypeError, ValueError):
        cfg["poll_seconds"] = 120
    cfg["warn_near_limit"] = raw.get("warn_near_limit") is True
    return cfg


def load_config() -> dict:
    with _config_lock:
        try:
            path = _config_path()
        except Exception:
            logger.debug("plan-usage: plugin storage unavailable, using defaults", exc_info=True)
            return normalize_config({})
        try:
            return normalize_config(json.loads(path.read_text("utf-8")))
        except FileNotFoundError:
            return normalize_config({})
        except Exception:
            logger.warning("plan-usage: unreadable settings file, using defaults")
            return normalize_config({})


def save_config(cfg: dict) -> dict:
    cfg = normalize_config(cfg)
    with _config_lock:
        path = _config_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        # One settings file serves every profile's process: a unique temp name per write, and one retry
        # because Windows refuses os.replace while another process briefly holds the target open.
        fd, tmp_name = tempfile.mkstemp(prefix="settings.", suffix=".json.tmp", dir=str(path.parent))
        tmp = Path(tmp_name)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(json.dumps(cfg, indent=2))
            try:
                os.replace(tmp, path)
            except PermissionError:
                time.sleep(0.2)
                os.replace(tmp, path)
        except BaseException:
            tmp.unlink(missing_ok=True)
            raise
    return cfg


# ── Claude / Codex accounts: metadata from Hermes's credential pool ─────────

_AUTO_LABEL_RE = re.compile(
    r"^(device_code|hermes_pkce|claude_code|codex_cli|gh_cli|manual(:.*)?|env:.*|[a-z0-9-]+-(oauth|api-key|key|token)-\d+)$",
    re.I)


def default_account_name(provider: str, label: str, index: int) -> str:
    """Pool label when the user chose one (hermes auth add --label), else 'Claude 1' / 'ChatGPT 1'."""
    if label and not _AUTO_LABEL_RE.match(label):
        return label[:NAME_MAX]
    return f"{FAMILY_NAMES.get(provider, provider)} {index}"


def _is_manual(source: str) -> bool:
    src = (source or "").strip().lower()
    return src == "manual" or src.startswith("manual:")


def account_keys(provider: str, entries: list) -> list[str]:
    """Stable settings key per pool entry, in pool order.

    Accounts added with ``hermes auth add`` (source ``manual``/``manual:*``) keep their entry id
    across loads, so they are keyed by id. Rows Hermes seeds itself (the Claude CLI login
    ``claude_code``, ``hermes_pkce``, ``env:NAME``...) are one row per source, and in a named profile
    they get a new random id on every ``load_pool()``, so they are keyed by source. A repeated
    source falls back to the entry id."""
    keys, seen = [], set()
    for entry in entries:
        source = str(getattr(entry, "source", "") or "")
        key = f"{provider}:{source}" if source and not _is_manual(source) else f"{provider}:{entry.id}"
        if key in seen:
            key = f"{provider}:{entry.id}"
        seen.add(key)
        keys.append(key)
    return keys


def pool_accounts(provider: str, names: dict, disabled: Optional[set] = None) -> dict:
    """One row per pool entry, in Hermes's priority order. Metadata only: never a token.

    Every entry is returned (``enabled`` says whether it is shown) because the desktop half joins
    these rows with the gateway's per-account usage by order and label, and because the
    default/fallback order is computed over all accounts (hiding one here does not stop Hermes
    from falling back to it)."""
    disabled = disabled or set()
    try:
        from agent.credential_pool import STATUS_DEAD, get_pool_strategy, load_pool
    except Exception as exc:  # Hermes moved its public API: degrade, don't crash the bar
        return {"ok": False, "error": f"Hermes credential pool API unavailable ({type(exc).__name__})",
                "accounts": []}
    try:
        entries = list(load_pool(provider).entries())
    except Exception:
        logger.debug("plan-usage: pool read failed for %s", provider, exc_info=True)
        return {"ok": False, "error": "could not read Hermes credential pool", "accounts": []}
    try:
        strategy = str(get_pool_strategy(provider))
    except Exception:
        strategy = "fill_first"
    rows = []
    for index, (entry, key) in enumerate(zip(entries, account_keys(provider, entries)), start=1):
        label = str(getattr(entry, "label", "") or "")
        rows.append({
            "key": key,
            "provider": provider,
            "pool_label": label,
            "name": names.get(key) or default_account_name(provider, label, index),
            "custom_name": bool(names.get(key)),
            "enabled": key not in disabled,
            "dead": getattr(entry, "last_status", None) == STATUS_DEAD,
            # An API-key row (e.g. env:ANTHROPIC_API_KEY) has no plan windows: not shown as a chip,
            # but it still counts for the default / fallback order.
            "api_key": str(getattr(entry, "auth_type", "") or "") == "api_key",
            "is_default": False,
            "login": False,
        })
    if not rows and provider == CLAUDE_CODE:
        return _claude_code_login(names, disabled, strategy)
    first_live = next((r for r in rows if not r["dead"]), None)
    if first_live is not None:
        first_live["is_default"] = True
    hint = None if rows else f"No {provider} account in Hermes. Add one with: hermes auth add {provider} --label \"Name\""
    return {"ok": True, "accounts": rows, "strategy": strategy, "hint": hint}


def _provider_installed(provider: str) -> bool:
    """Whether Hermes has this provider registered (its plugin is installed and enabled)."""
    try:
        from providers import get_provider_profile

        return get_provider_profile(provider) is not None
    except Exception:
        logger.debug("plan-usage: provider registry unavailable", exc_info=True)
        return False


def _claude_code_login(names: dict, disabled: set, strategy: str) -> dict:
    """The Claude Code provider with an empty pool uses one login: the Claude config dir its own
    ``claude_config_dir`` setting (or the environment) selects. That login is one row keyed
    ``<provider>:login``; model.options reports its windows as the provider's single-account gauge.
    It is not a pool entry, so it has no star."""
    if not _provider_installed(CLAUDE_CODE):
        return {"ok": True, "accounts": [], "strategy": strategy,
                "hint": f"Install and enable the {CLAUDE_CODE} provider plugin to see its plan windows."}
    key = f"{CLAUDE_CODE}:{LOGIN_KEY}"
    return {"ok": True, "strategy": strategy, "hint": None, "accounts": [{
        "key": key, "provider": CLAUDE_CODE, "pool_label": "",
        "name": names.get(key) or FAMILY_NAMES[CLAUDE_CODE], "custom_name": bool(names.get(key)),
        "enabled": key not in disabled, "dead": False, "api_key": False, "is_default": True, "login": True,
    }]}


def set_default_account(key: str) -> dict:
    """Move an account to the top of Hermes's pool order (same as `hermes auth priority <p> <id> 0`).

    The settings key is resolved to the entry's *current* id at click time (seeded rows can change id
    between loads). Hermes may re-sort after the move (anthropic keeps manually added credentials
    ahead of seeded ones), so success is reported only when the entry really ends up first."""
    key = str(key or "")
    provider, _, rest = key.partition(":")
    if provider not in POOL_PROVIDERS.values() or not rest:
        raise ValueError("unknown account")
    if provider == CLAUDE_CODE and rest == LOGIN_KEY:
        raise ValueError("this Claude Code login is not in Hermes's credential pool, so there is nothing to reorder")
    from agent.credential_pool import get_pool_strategy, load_pool

    pool = load_pool(provider)
    entries = list(pool.entries())
    target = next((e for e, k in zip(entries, account_keys(provider, entries)) if k == key), None)
    if target is None:
        raise ValueError("that account is no longer in Hermes")
    moved = pool.move_entry(target.id, 0)
    if moved is None:
        raise ValueError("Hermes could not reorder that account")
    priority = getattr(moved, "priority", 0)
    if priority != 0:
        why = ("Hermes applies its own ordering to Anthropic accounts (it ranks manually added accounts "
               "and its own logins)" if provider == "anthropic" else "Hermes re-sorted the pool")
        return {"ok": False, "note": f"Not made the default: {why}, so this account stays at #{priority + 1}."}
    out: dict[str, Any] = {"ok": True}
    strategy = get_pool_strategy(provider)
    if strategy != "fill_first":
        out["note"] = (f"{provider} uses the {strategy} strategy, so Hermes spreads work across accounts and "
                       "does not really have a default. Set credential_pool_strategies."
                       f"{provider}: fill_first in config.yaml for default-then-fallback behaviour.")
    return out


# ── Nous Portal (Hermes's own credits view; the plugin makes no request) ─────

_MONEY_RE = re.compile(
    r"^\s*(Subscription credits|Top-up credits|Total usable|Balance|Credits)\s*:\s*\$?\s*(-?[0-9][0-9,]*\.?[0-9]*)",
    re.I)
_NOUS_SKIP = ("Top up", "(or run", "Provider:", "\U0001f4c8")
# A usage-window plan (Plus/Super/Ultra since Nov 2026: included usage with daily/weekly/monthly limits, no
# monthly credits) renders each allowance as "<title>  [bar]  <N>% used  ·  resets in 4h" (core
# _render_usage_window_lines; the bar is optional). Credit-grant plans render "Subscription: 60% remaining
# (40% used)" with single spaces, which never matches. The desktop draws the gauges from model.options'
# plan_usage when it has them, else from the ``windows`` parsed here; the rows leave the tooltip lines.
_NOUS_GAUGE_RE = re.compile(
    r"^\s*(?P<title>\S.*?)\s{2,}(?:\[[^\]]*\]\s{2,})?(?P<lt><)?(?P<pct>\d{1,3})%\s+used\b(?:\s+·\s+(?P<reset>.+?))?\s*$")


def parse_nous_lines(lines: list[str]) -> dict:
    """Pull the dollar figures out of Hermes's rendered Nous credit lines."""
    money: dict[str, float] = {}
    for line in lines:
        m = _MONEY_RE.match(line)
        if m:
            money[m.group(1).lower()] = float(m.group(2).replace(",", ""))
    total = money.get("total usable")
    if total is None:
        parts = [money[k] for k in ("subscription credits", "top-up credits") if k in money]
        total = sum(parts) if parts else money.get("balance", money.get("credits"))
    return {
        "subscription_usd": money.get("subscription credits"),
        "topup_usd": money.get("top-up credits"),
        "total_usd": total,
    }


def parse_nous_windows(lines: list[str]) -> list[dict]:
    """Gauge rows -> [{label, used_percent, reset_text, scope}] (fallback for when model.options has no
    plan_usage yet). "<1%" becomes 0.5 so it never reads as untouched."""
    out = []
    for line in lines:
        m = _NOUS_GAUGE_RE.match(line)
        if not m:
            continue
        pct = min(100.0, float(m.group("pct")))
        title = m.group("title").strip()
        out.append({"label": title, "used_percent": 0.5 if m.group("lt") and pct <= 1 else pct,
                    "reset_text": (m.group("reset") or "").strip() or None,
                    "scope": "top_tier" if "large" in title.lower() else "all"})
    return out


def split_nous_lines(lines: list[str]) -> tuple[list[str], bool]:
    """(tooltip lines, usage_window). A usage-window layout starts with the plan name (or the title) and
    lists gauge rows; both are dropped because the chip shows the plan and draws the gauges itself."""
    gauges = [ln for ln in lines if _NOUS_GAUGE_RE.match(ln)]
    if not gauges:
        return lines, False
    first = lines.index(gauges[0])
    head = lines[:first]
    # Everything before the first gauge is the plan/title header ("Plus", or "Nous credits").
    rest = [ln for ln in lines[first:] if ln not in gauges]
    return [ln for ln in head if ":" in ln] + rest, True


def _fetch_nous() -> dict:
    from agent.account_usage import build_credits_view

    view = build_credits_view(markdown=False, timeout=HTTP_TIMEOUT_S)
    if not getattr(view, "logged_in", False):
        failure = str(getattr(getattr(view, "failure", None), "value", getattr(view, "failure", None)) or "")
        if failure == "auth_rejected":  # a token is held but the Portal refused it
            return {"ok": False, "error": "Nous Portal refused the sign-in: run hermes auth add nous again"}
        if failure:  # outage, timeout or transport error: try again later
            return {"ok": False, "error": "Nous Portal is unreachable right now; retrying in 2 minutes"}
        # Never signed in (API-key or non-Nous user): not an error, the desktop shows no chip.
        return {"ok": False, "signed_out": True, "error": "not signed in to Nous Portal (hermes auth add nous)"}
    raw = [str(ln) for ln in (getattr(view, "balance_lines", ()) or ())
           if str(ln).strip() and not str(ln).lstrip().startswith(_NOUS_SKIP)]
    lines, usage_window = split_nous_lines(raw)
    return {"ok": True, "lines": lines[:8], **parse_nous_lines(raw), "usage_window": usage_window,
            "windows": parse_nous_windows(raw), "depleted": bool(getattr(view, "depleted", False))}


# ── API spend (Admin keys, declared config_schema secrets) ──────────────────

def _secret(name: str) -> str:
    """Read one declared secret through Hermes's profile-aware route. Never .env, never os.environ."""
    if name not in ADMIN_ENVS:
        raise ValueError("not a declared Plan Usage secret")
    try:
        from agent.secret_scope import get_secret

        return str(get_secret(name) or "").strip()
    except Exception:  # no scope (multiplexed gateway) or Hermes too old: treat as not set
        logger.debug("plan-usage: get_secret(%s) unavailable", name, exc_info=True)
        return ""


def admin_key_slots(cfg: dict) -> list[dict]:
    """The two fixed Admin-key slots with presence, enabled state and display name. Never values."""
    disabled = set(cfg.get("disabled", []))
    out = []
    for slot in ADMIN_KEYS:
        env = slot["env"]
        out.append({**slot, "present": bool(_secret(env)), "enabled": env not in disabled,
                    "name": cfg.get("key_names", {}).get(env) or _default_key_name(slot["provider"])})
    return out


def _default_key_name(provider: str) -> str:
    return "Anthropic API" if provider == "anthropic" else "OpenAI API"


def _month_window(now: Optional[datetime] = None) -> tuple[datetime, datetime]:
    now = now or datetime.now(timezone.utc)
    start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    end = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    return start, end


class _NoRedirect(HTTPRedirectHandler):
    """Refuse every redirect: urllib would otherwise re-send x-api-key / Authorization to the new URL.
    The 3xx then surfaces as an HTTPError."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


_OPENER = build_opener(_NoRedirect)


def _http_json(url: str, headers: dict) -> dict:
    req = Request(url, headers={**headers, "Accept": "application/json", "User-Agent": f"hermes-plan-usage/{PLUGIN_VERSION}"})
    with _OPENER.open(req, timeout=HTTP_TIMEOUT_S) as resp:
        return json.loads(resp.read().decode("utf-8"))


def sum_anthropic_cost(pages: list[dict]) -> float:
    """Anthropic cost_report amounts are decimal strings in cents."""
    cents = 0.0
    for page in pages:
        for bucket in page.get("data") or []:
            for result in bucket.get("results") or []:
                try:
                    cents += float(result.get("amount") or 0)
                except (TypeError, ValueError):
                    continue
    return round(cents / 100.0, 2)


def sum_openai_cost(pages: list[dict]) -> float:
    """OpenAI /organization/costs amounts are {value, currency} in dollars."""
    dollars = 0.0
    for page in pages:
        for bucket in page.get("data") or []:
            for result in bucket.get("results") or []:
                amount = result.get("amount") or {}
                try:
                    dollars += float(amount.get("value") or 0)
                except (TypeError, ValueError, AttributeError):
                    continue
    return round(dollars, 2)


def _paged(first_url: str, headers: dict, page_param: str, max_pages: int = 6) -> list[dict]:
    pages, url = [], first_url
    for _ in range(max_pages):
        page = _http_json(url, headers)
        pages.append(page)
        nxt = page.get("next_page")
        if not page.get("has_more") or not nxt:
            break
        sep = "&" if "?" in first_url else "?"
        url = f"{first_url}{sep}{urlencode({page_param: nxt})}"
    return pages


def _fetch_api_spend(provider: str, key: str) -> dict:
    if not key:
        return {"ok": False, "error": "key not set"}
    start, end = _month_window()
    try:
        if provider == "anthropic":
            qs = urlencode({"starting_at": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
                            "ending_at": end.strftime("%Y-%m-%dT%H:%M:%SZ"),
                            "bucket_width": "1d", "limit": 31})
            pages = _paged(f"https://api.anthropic.com/v1/organizations/cost_report?{qs}",
                           {"x-api-key": key, "anthropic-version": "2023-06-01"}, "page")
            spend = sum_anthropic_cost(pages)
        else:
            qs = urlencode({"start_time": int(start.timestamp()), "bucket_width": "1d", "limit": 31})
            pages = _paged(f"https://api.openai.com/v1/organization/costs?{qs}",
                           {"Authorization": f"Bearer {key}"}, "page")
            spend = sum_openai_cost(pages)
    except HTTPError as exc:
        hint = {401: "key rejected", 403: "not an Admin key / no org access", 404: "endpoint not found",
                429: "rate limited"}.get(exc.code, "redirect refused" if 300 <= exc.code < 400 else "request failed")
        return {"ok": False, "error": f"HTTP {exc.code}: {hint}"}
    except (URLError, TimeoutError, OSError) as exc:
        return {"ok": False, "error": f"network error ({type(exc).__name__})"}
    except Exception as exc:  # never echo payloads that could contain secrets
        return {"ok": False, "error": f"unexpected response ({type(exc).__name__})"}
    return {"ok": True, "month_to_date_usd": spend, "period_start": start.date().isoformat(),
            "note": "Month to date in UTC; daily data, can lag a few hours."}


# ── background refresh helpers ───────────────────────────────────────────────

def _spawn(tag: str, fn: Callable[[], None]) -> None:
    """One short-lived daemon thread per fetch, deduplicated by tag; started only by a poll."""
    with _lock:
        if tag in _inflight:
            return
        _inflight.add(tag)

    def run():
        try:
            fn()
        except Exception:
            logger.debug("plan-usage: %s refresh failed", tag, exc_info=True)
        finally:
            with _lock:
                _inflight.discard(tag)

    # Carry the caller's contextvars (Hermes's secret scope / profile home) into the worker, so
    # get_secret and plugin storage resolve for the same profile under multi-profile hosting.
    ctx = contextvars.copy_context()
    try:
        threading.Thread(target=ctx.run, args=(run,), name=f"plan-usage-{tag}", daemon=True).start()
    except Exception:  # e.g. RuntimeError: can't start new thread; let the next poll try again
        with _lock:
            _inflight.discard(tag)
        logger.debug("plan-usage: could not start the %s refresh", tag, exc_info=True)


def _nous_state(force: bool) -> dict:
    now = time.time()
    with _lock:
        cached = dict(_nous_cache)
    if force or not cached or now - cached.get("_at", 0) > (
            NOUS_TTL_S if cached.get("ok") or cached.get("signed_out") else FAIL_TTL_S):
        def job():
            try:
                result = _fetch_nous()
            except Exception as exc:
                result = {"ok": False, "error": f"Nous credits unavailable ({type(exc).__name__})"}
            with _lock:
                _nous_cache.clear()
                _nous_cache.update(result, _at=time.time())
        _spawn("nous", job)
    if not cached:
        return {"ok": None, "loading": True}
    cached["fetched_at"] = datetime.fromtimestamp(cached.pop("_at"), timezone.utc).isoformat()
    return cached


def _api_state(cfg: dict, force: bool) -> dict:
    now = time.time()
    rows = []
    for slot in admin_key_slots(cfg):
        if not slot["enabled"] or not slot["present"]:
            continue  # an unset slot is not shown in the bar (the settings page lists it)
        env, provider = slot["env"], slot["provider"]
        row = {k: slot[k] for k in ("env", "provider", "name", "present")}
        with _lock:
            cached = dict(_api_cache.get(env, {}))
        if force or not cached or now - cached.get("_at", 0) > (API_TTL_S if cached.get("ok") else FAIL_TTL_S):
            def job(env=env, provider=provider):
                result = _fetch_api_spend(provider, _secret(env))
                with _lock:
                    _api_cache[env] = {**result, "_at": time.time()}
            _spawn(f"api:{env}", job)
        if cached:
            cached["fetched_at"] = datetime.fromtimestamp(cached.pop("_at"), timezone.utc).isoformat()
            rows.append({**row, **cached})
        else:
            rows.append({**row, "ok": None, "loading": True})
    hint = None if rows else "Set ANTHROPIC_ADMIN_KEY or OPENAI_ADMIN_KEY in Settings -> Plugins -> Plan Usage."
    return {"ok": True, "keys": rows, "hint": hint}


def _allow_force(force: bool) -> bool:
    """At most one cache-bypassing refresh per FORCE_FLOOR_S, however often the UI asks."""
    global _last_forced
    if not force:
        return False
    now = time.time()
    with _lock:
        if now - _last_forced < FORCE_FLOOR_S:
            return False
        _last_forced = now
        return True


def build_status(force: bool = False) -> dict:
    force = _allow_force(force)
    cfg = load_config()
    disabled = set(cfg["disabled"])
    out: dict[str, Any] = {"sections": cfg["sections"], "poll_seconds": cfg["poll_seconds"],
                           "warn_near_limit": cfg["warn_near_limit"],
                           "generated_at": datetime.now(timezone.utc).isoformat()}
    for section, provider in POOL_PROVIDERS.items():
        if cfg["sections"][section]:
            out[section] = pool_accounts(provider, cfg["names"], disabled)
    if cfg["sections"]["nous"]:
        out["nous"] = _nous_state(force)
    if cfg["sections"]["api"]:
        out["api"] = _api_state(cfg, force)
    return out


# ── usage trends (Settings page): 30 days per profile, read-only ─────────────
#
# Read through Hermes's public read-only store reader (``persistence_assembly``, core >= 0.23.3), imported
# inside the usage function so an older core still loads the rest of the backend. Only the per-model usage
# rows and the sessions' start time + counters of the window are read; no message content or titles. A
# session's usage counts on the local calendar day it STARTED (Hermes's own Usage page rule). Nothing runs
# unless the Settings page asks; the work happens in the request's worker thread (no new thread).

USAGE_DAYS = 30
USAGE_TTL_S = 300          # a complete result; a partial or failed one keeps FAIL_TTL_S
USAGE_BUDGET_S = 4.0       # overall read budget, checked between profiles
USAGE_PATIENCE_S = 1.0     # how long one profile's reader waits on a store another connection holds
USAGE_MAX_PROFILES = 12
USAGE_MAX_ROWS = 2000
USAGE_NAME_MAX = 80        # model / provider names are cut to this length
USAGE_LOCK_WAIT_S = 15     # a request waiting on another request's read gives up after this
USAGE_UNSUPPORTED = {"supported": False, "reason": "needs Hermes 0.23.3 or newer"}
COST_STATUSES = ("actual", "estimated", "included", "unknown")
# response field -> per-model usage row column (insight_model_usage)
_USAGE_COUNTERS = (("calls", "api_call_count"), ("input", "input_tokens"), ("output", "output_tokens"),
                   ("cache_read", "cache_read_tokens"), ("cache_write", "cache_write_tokens"),
                   ("reasoning", "reasoning_tokens"))
# counters the sessions row carries (insight_sessions has no reasoning column; core's residual sets it to 0)
_RESIDUAL_COUNTERS = ("calls", "input", "output", "cache_read", "cache_write")
_TOKEN_FIELDS = ("input", "output", "cache_read", "cache_write")  # core's total_tokens convention

_usage_lock = threading.Lock()
_usage_cache: dict[str, Any] = {}
_usage_last_forced = 0.0


def _num(value: Any) -> float:
    """A stored number as a finite float >= 0; None, NaN, text and negatives become 0."""
    try:
        f = float(value or 0)
    except (TypeError, ValueError):
        return 0.0
    return f if math.isfinite(f) and f > 0 else 0.0


_PATHLIKE_RE = re.compile(r"^([A-Za-z]:[\\/]|[\\/~])")


def _usage_name(value: Any) -> str:
    """A display name: control characters stripped, cut to USAGE_NAME_MAX. A local file path (a custom or
    local provider can name a model by its file) keeps only the file name, so no user folder reaches the JSON."""
    text = re.sub(r"[\x00-\x1f\x7f]", "", str(value or "")).strip()
    if _PATHLIKE_RE.match(text):
        text = re.split(r"[\\/]", text)[-1].strip()
    return text[:USAGE_NAME_MAX] or "unknown"


def _usage_provider(value: Any) -> str:
    """Billing provider slug; '' and 'unknown' are one group."""
    text = _usage_name(value)
    return "unknown" if text.lower() == "unknown" else text


def usage_window(now: Optional[datetime] = None) -> dict:
    """The 30 local calendar days ending today: day strings oldest first, the start cutoff (local midnight
    29 days ago, as a timestamp) and a tz label like ``UTC+02:00``."""
    now = now or datetime.now()
    first = now.date() - timedelta(days=USAGE_DAYS - 1)
    offset = datetime.now().astimezone().utcoffset() or timedelta(0)
    mins = int(offset.total_seconds() // 60)
    tz = f"UTC{'+' if mins >= 0 else '-'}{abs(mins) // 60:02d}:{abs(mins) % 60:02d}"
    return {"first": first, "days": [(first + timedelta(days=i)).isoformat() for i in range(USAGE_DAYS)],
            "cutoff": datetime.combine(first, datetime.min.time()).timestamp(), "tz": tz}


def _usage_profiles(get_default_hermes_root, get_hermes_home, profile_id_re, named_profile_is_live,
                    profile_name_for_home) -> tuple[list[tuple[str, Path]], Optional[str], str]:
    """(profile name, home) pairs: ``default`` = the root, then live named profiles; the note; the active name.

    Mirrors core's own named-profile scan with public names only. A profiles folder that cannot be listed
    (denied) falls back to the current profile with note ``profiles_unreadable``."""
    home = Path(get_hermes_home())
    active = profile_name_for_home(home) or "default"
    root = Path(get_default_hermes_root())
    note = None
    homes: list[tuple[str, Path]] = [("default", root)] if root.is_dir() else []
    try:
        entries = sorted((root / "profiles").iterdir())
    except (FileNotFoundError, NotADirectoryError):
        entries = []  # a single-profile install: the root only
    except OSError:
        entries, homes, note = [], [(active, home)], "profiles_unreadable"
    for entry in entries:
        if entry.name == "default" or not profile_id_re.fullmatch(entry.name):
            continue
        try:
            live = named_profile_is_live(entry)
        except OSError:
            continue  # one unreadable entry hides only itself
        if live:
            homes.append((entry.name, entry))
    if len(homes) > USAGE_MAX_PROFILES:
        keep = homes[:USAGE_MAX_PROFILES]
        act = next((h for h in homes if h[0] == active), None)
        if act is not None and act not in keep:
            keep[-1] = act
        homes, note = keep, note or "profiles_capped"
    return homes, note, active


def _empty_usage_group() -> dict:
    return {**{k: 0 for k, _ in _USAGE_COUNTERS}, "est_cost": 0.0, "actual_cost": 0.0,
            "tok_by_status": dict.fromkeys(COST_STATUSES, 0)}


def aggregate_profile_usage(model_rows: list, sessions: list, first_day) -> dict[tuple, dict]:
    """Group one profile's window into {(day index, provider, model): totals}.

    Each usage row counts on the local start day of its session. Then, like core ``agent/insights.py``, each
    session adds ``max(0, session counter - sum of its usage rows)`` per counter under its own model/provider
    (covers legacy sessions and absolute updates; background tasks live only in the usage rows). ``actual_cost``
    sums ``actual_cost_usd`` only where it is > 0; ``tok_by_status`` splits input+output+cache tokens by the
    row's cost status."""
    def day_index(ts: Any) -> Optional[int]:
        try:
            idx = (datetime.fromtimestamp(float(ts)).date() - first_day).days
        except (TypeError, ValueError, OverflowError, OSError):
            return None
        return idx if 0 <= idx < USAGE_DAYS else None

    session_day: dict[Any, Optional[int]] = {}
    for s in sessions:
        if isinstance(s, dict) and s.get("id") is not None:
            session_day[s["id"]] = day_index(s.get("started_at"))
    groups: dict[tuple, dict] = {}

    def add(day: int, provider: Any, model: Any, counts: dict, est: float, actual: float, status: Any) -> None:
        g = groups.setdefault((day, _usage_provider(provider), _usage_name(model)), _empty_usage_group())
        for k, _ in _USAGE_COUNTERS:
            g[k] += counts.get(k, 0)
        g["est_cost"] += est
        if actual > 0:
            g["actual_cost"] += actual
        g["tok_by_status"][status if status in COST_STATUSES else "unknown"] += sum(counts.get(k, 0) for k in _TOKEN_FIELDS)

    totals: dict[Any, dict] = {}
    for r in model_rows:
        if not isinstance(r, dict) or r.get("session_id") not in session_day:
            continue  # a row of a session outside the window
        counts = {k: int(_num(r.get(col))) for k, col in _USAGE_COUNTERS}
        # Stored estimate only. Core Insights re-prices rows with no cost_status AND no cost_source from its
        # private pricing table; here they stay $0 / "unknown" (the UI says "not priced").
        est, actual = _num(r.get("estimated_cost_usd")), _num(r.get("actual_cost_usd"))
        t = totals.setdefault(r["session_id"], {**dict.fromkeys(_RESIDUAL_COUNTERS, 0), "est": 0.0, "actual": 0.0})
        for k in _RESIDUAL_COUNTERS:
            t[k] += counts[k]
        t["est"] += est
        t["actual"] += actual
        day = session_day[r["session_id"]]
        if day is not None:
            add(day, r.get("billing_provider"), r.get("model"), counts, est, actual, r.get("cost_status"))
    columns = dict(_USAGE_COUNTERS)
    for s in sessions:
        day = session_day.get(s.get("id")) if isinstance(s, dict) else None
        if day is None:
            continue
        t = totals.get(s["id"]) or {**dict.fromkeys(_RESIDUAL_COUNTERS, 0), "est": 0.0, "actual": 0.0}
        residual = {k: max(0, int(_num(s.get(columns[k]))) - t[k]) for k in _RESIDUAL_COUNTERS}
        res_est = max(0.0, _num(s.get("estimated_cost_usd")) - t["est"])
        res_actual = max(0.0, _num(s.get("actual_cost_usd")) - t["actual"])
        if any(residual.values()) or res_est or res_actual:
            add(day, s.get("billing_provider"), s.get("model"), residual, res_est, res_actual,
                s.get("cost_status"))
    return {k: g for k, g in groups.items()
            if any(g[c] for c, _ in _USAGE_COUNTERS) or g["est_cost"] or g["actual_cost"]}


def _usage_tokens(row: dict) -> int:
    return sum(row[k] for k in _TOKEN_FIELDS)


def _merge_usage_row(into: dict, row: dict) -> None:
    for k, _ in _USAGE_COUNTERS:
        into[k] += row[k]
    into["est_cost"] += row["est_cost"]
    into["actual_cost"] += row["actual_cost"]
    for s in COST_STATUSES:
        into["tok_by_status"][s] += row["tok_by_status"][s]


def cap_usage_rows(rows: list[dict], cap: int = USAGE_MAX_ROWS) -> tuple[list[dict], bool]:
    """At most ``cap`` rows: the smallest models (30-day tokens, then cost) fold into model ``other`` of their
    (profile, provider) until the rows fit. Returns (rows, truncated)."""
    if len(rows) <= cap:
        return rows, False
    size: dict[tuple, list] = {}
    days_of: dict[tuple, set] = {}
    other_days: dict[tuple, set] = {}
    for r in rows:
        key = (r["profile"], r["provider"], r["model"])
        s = size.setdefault(key, [0, 0.0])
        s[0] += _usage_tokens(r)
        s[1] += r["est_cost"]
        days_of.setdefault(key, set()).add(r["d"])
        if r["model"] == "other":
            other_days.setdefault(key[:2], set()).add(r["d"])
    count, folded = len(rows), set()
    for key in sorted((k for k in size if k[2] != "other"), key=lambda k: (size[k][0], size[k][1], k)):
        if count <= cap:
            break
        merged = other_days.setdefault(key[:2], set())
        count += len(days_of[key] - merged) - len(days_of[key])
        merged |= days_of[key]
        folded.add(key)
    out: dict[tuple, dict] = {}
    for r in rows:
        model = "other" if (r["profile"], r["provider"], r["model"]) in folded else r["model"]
        key = (r["d"], r["profile"], r["provider"], model)
        if key in out:
            _merge_usage_row(out[key], r)
        else:
            out[key] = {**r, "model": model, "tok_by_status": dict(r["tok_by_status"])}
    merged_rows = list(out.values())
    if len(merged_rows) > cap:  # still more (profile, provider, day) cells than the cap: fold whole pairs
        merged_rows = _fold_pairs(merged_rows, cap)
    merged_rows.sort(key=lambda r: (r["d"], r["profile"], r["provider"], r["model"]))
    return merged_rows, True


def _fold_pairs(rows: list[dict], cap: int) -> list[dict]:
    """Second fold stage: the smallest (profile, provider) pairs merge into provider ``other`` / model ``other``
    of their profile until the rows fit. Totals stay equal; nothing is dropped. With every pair folded at most
    USAGE_MAX_PROFILES x USAGE_DAYS cells remain (360 < USAGE_MAX_ROWS)."""
    size: dict[tuple, list] = {}
    for r in rows:
        s = size.setdefault((r["profile"], r["provider"]), [0, 0.0])
        s[0] += _usage_tokens(r)
        s[1] += r["est_cost"]
    folded: set = set()
    out: dict[tuple, dict] = {}
    for pair in sorted(size, key=lambda k: (size[k][0], size[k][1], k)):
        folded.add(pair)
        out = {}
        for r in rows:
            gone = (r["profile"], r["provider"]) in folded
            key = (r["d"], r["profile"], "other" if gone else r["provider"], "other" if gone else r["model"])
            if key in out:
                _merge_usage_row(out[key], r)
            else:
                out[key] = {**r, "provider": key[2], "model": key[3], "tok_by_status": dict(r["tok_by_status"])}
        if len(out) <= cap:
            break
    return list(out.values()) if out else rows


def _usage_error_status(exc: BaseException, contention: Any) -> str:
    """``busy`` for a held/locked store, ``unreadable`` for anything else. Never the exception text."""
    if contention is not None and isinstance(exc, contention):
        return "busy"
    if any(c.__name__ == "StoreContention" for c in type(exc).__mro__):
        return "busy"
    try:
        from storage_errors import is_sqlite_lock_error

        if is_sqlite_lock_error(exc):
            return "busy"
    except Exception:
        pass
    return "unreadable"


def compute_usage() -> dict:
    """One fresh 30-day read over every profile (no cache). See the section comment."""
    try:
        from hermes_constants import (PROFILE_ID_RE, get_default_hermes_root, get_hermes_home,
                                      named_profile_is_live, profile_name_for_home)
        from persistence_assembly import open_persistence_reader, profile_scope, store_exists
    except Exception as exc:  # missing on old cores (ImportError); anything else must not 500 the route
        if not isinstance(exc, (ImportError, AttributeError)):
            logger.debug("plan-usage: core reader import failed (%s)", type(exc).__name__)
        return dict(USAGE_UNSUPPORTED)
    try:
        from persistence import StoreContention
    except (ImportError, AttributeError):
        StoreContention = None  # noqa: N806 - classified by class name instead
    window = usage_window()
    try:
        homes, note, active = _usage_profiles(get_default_hermes_root, get_hermes_home, PROFILE_ID_RE,
                                              named_profile_is_live, profile_name_for_home)
    except Exception as exc:
        logger.debug("plan-usage: profile listing failed (%s)", type(exc).__name__)
        homes, note, active = [], "profiles_unreadable", ""
    started = time.monotonic()
    profiles, rows, partial = [], [], False
    for name, home in homes:
        entry = {"name": name, "active": name == active, "status": "skipped"}
        profiles.append(entry)
        if time.monotonic() - started >= USAGE_BUDGET_S:
            partial = True
            continue
        try:
            home = Path(home)
            if not store_exists(profile_scope(home=home)):
                entry["status"] = "missing"
                continue
            with open_persistence_reader(home, patience_s=USAGE_PATIENCE_S) as store:
                analytics = store.usage_analytics
                model_rows = list(analytics.insight_model_usage(started_since=window["cutoff"]) or [])
                sessions = list(analytics.insight_sessions(started_since=window["cutoff"]) or [])
        except Exception as exc:
            entry["status"] = _usage_error_status(exc, StoreContention)
            logger.debug("plan-usage: usage read failed for one profile (%s)", type(exc).__name__)
            continue
        groups = aggregate_profile_usage(model_rows, sessions, window["first"])
        entry["status"] = "ok" if groups else "no_data"
        for (day, provider, model), g in groups.items():
            rows.append({"d": day, "profile": name, "provider": provider, "model": model, **g})
    for r in rows:
        r["est_cost"], r["actual_cost"] = round(r["est_cost"], 6), round(r["actual_cost"], 6)
    rows.sort(key=lambda r: (r["d"], r["profile"], r["provider"], r["model"]))
    rows, truncated = cap_usage_rows(rows)
    return {"supported": True, "generated_at": int(time.time()), "tz": window["tz"], "days": window["days"],
            "partial": partial, "truncated": truncated, "note": note, "profiles": profiles, "rows": rows}


def _allow_usage_force(force: bool) -> bool:
    """Like _allow_force, with its own timestamp so a status-bar refresh does not eat the usage one."""
    global _usage_last_forced
    if not force:
        return False
    now = time.time()
    with _lock:
        if now - _usage_last_forced < FORCE_FLOOR_S:
            return False
        _usage_last_forced = now
        return True


def _usage_complete(data: dict) -> bool:
    if data.get("supported") is False:
        return True
    return (not data.get("partial") and data.get("note") != "profiles_unreadable"
            and all(p["status"] not in ("busy", "unreadable", "skipped") for p in data.get("profiles", [])))


def build_usage(force: bool = False) -> dict:
    """The cached 30-day usage payload. One module lock: a second request waits for the first read and then
    answers from its cache. The cache key holds the local date, so the series moves on after midnight."""
    force = _allow_usage_force(force)  # used up even when the lock wait times out; FORCE_FLOOR_S bounds that
    key = datetime.now().date().isoformat()
    if not _usage_lock.acquire(timeout=USAGE_LOCK_WAIT_S):
        cached = _usage_cache.get("data")
        if cached is not None and _usage_cache.get("key") == key:
            return json.loads(json.dumps(cached))
        window = usage_window()
        return {"supported": True, "generated_at": int(time.time()), "tz": window["tz"], "days": window["days"],
                "partial": True, "truncated": False, "note": "busy", "profiles": [], "rows": []}
    try:
        key = datetime.now().date().isoformat()  # again under the lock: the wait may have crossed midnight
        cached = dict(_usage_cache)
        if (not force and cached.get("key") == key
                and time.time() - cached.get("at", 0) < cached.get("ttl", 0)):
            return json.loads(json.dumps(cached["data"]))
        data = compute_usage()
        _usage_cache.clear()
        _usage_cache.update(key=key, at=time.time(), data=data,
                            ttl=USAGE_TTL_S if _usage_complete(data) else FAIL_TTL_S)
        return json.loads(json.dumps(data))
    finally:
        _usage_lock.release()


# ── routes ───────────────────────────────────────────────────────────────────

@router.get("/status")
def get_status():
    return build_status(force=False)


@router.post("/refresh")
def post_refresh():
    return build_status(force=True)


@router.get("/config")
def get_config():
    cfg = load_config()
    accounts = []
    for section, provider in POOL_PROVIDERS.items():
        data = pool_accounts(provider, cfg["names"], set(cfg["disabled"]))
        for row in data.get("accounts", []):
            accounts.append({k: row[k] for k in ("key", "provider", "pool_label", "name", "custom_name",
                                                  "enabled", "is_default", "dead", "api_key", "login")}
                            | {"section": section})
    return {"config": cfg, "accounts": accounts, "api_keys": admin_key_slots(cfg)}


@router.post("/config")
def post_config(body: dict):
    raw = body.get("config") if isinstance(body, dict) and "config" in body else body
    saved = save_config(raw if isinstance(raw, dict) else {})
    with _lock:
        _api_cache.clear()
    return {"ok": True, "config": saved}


@router.post("/default")
def post_default(body: dict):
    body = body if isinstance(body, dict) else {}
    try:
        return set_default_account(str(body.get("key") or ""))
    except ValueError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:
        logger.warning("plan-usage: set default failed (%s)", type(exc).__name__)
        return {"ok": False, "error": f"could not set default ({type(exc).__name__})"}


@router.get("/usage")
def get_usage(force: Optional[str] = None):
    """30-day usage per profile for the Settings page. Read-only; no path, profile or days parameter."""
    return build_usage(force=str(force or "").strip().lower() in ("1", "true", "yes"))
