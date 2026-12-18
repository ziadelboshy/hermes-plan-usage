"""Plan Usage: desktop status-bar plugin (desktop/plugin.js) + backend routes (dashboard/plugin_api.py).

The agent half registers two things for phone push alerts (0.6.0), and no tools:
  * a ``post_llm_call`` hook that returns at once; at most once a minute it starts one background
    worker that, only in the gateway process with a paired phone and an alert switched on, asks
    Hermes core for fresh usage (at most once per 120 s per provider) and pushes due alerts. It skips
    cron runs and delegated subagents, and never calls a model.
  * the ``/plan-usage`` slash command: plain-text usage of every account, Nous and Admin-key spend
    plus each alert's status. No model call.
Both load ``dashboard/plugin_api.py`` by file path (the same file Hermes mounts for the routes).
"""

from __future__ import annotations

import importlib.util
import logging
import threading
from pathlib import Path

logger = logging.getLogger("plan_usage")
_backend_lock = threading.Lock()
_backend = None


def _load_backend():
    """``dashboard/plugin_api.py``, loaded once by path (the dashboard folder is not a package)."""
    global _backend
    with _backend_lock:
        if _backend is None:
            path = Path(__file__).resolve().parent / "dashboard" / "plugin_api.py"
            spec = importlib.util.spec_from_file_location(f"plan_usage_backend_{abs(hash(str(path))):x}", path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            _backend = module
        return _backend


def _on_post_llm_call(platform=None, **kwargs):
    try:
        return _load_backend().on_post_llm_call(platform=platform, **kwargs)
    except Exception:  # a hook must never break a turn
        logger.debug("plan-usage: post_llm_call hook failed", exc_info=True)
        return None


def _plan_usage_command(raw_args: str = "", **kwargs) -> str:
    try:
        return _load_backend().plan_usage_command(raw_args, **kwargs)
    except Exception as exc:
        return f"Plan Usage: unavailable ({type(exc).__name__})."


def register(ctx=None):
    if ctx is None:
        return None
    if hasattr(ctx, "register_hook"):
        ctx.register_hook("post_llm_call", _on_post_llm_call)
    if hasattr(ctx, "register_command"):
        ctx.register_command("plan-usage", _plan_usage_command,
                             description="Show plan usage, credits, API spend and push alert status (no model call); "
                                         "rearm <name|all> re-arms push alerts",
                             args_hint="[rearm <name|all>]")
    return None
