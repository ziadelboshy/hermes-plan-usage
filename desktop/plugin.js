/**
 * Plan Usage: status-bar chips for Claude / ChatGPT (Codex) / Claude Code plan windows per pooled
 * account, Nous Portal plan limits (usage-window plans) or credits (older plans), and Admin-key API spend.
 *
 * Where the numbers come from:
 *   - usage windows: the gateway's `model.options` RPC (host.request), i.e. Hermes core's own
 *     per-account usage cache. This plugin never sees a subscription token.
 *   - account names / order / default, Nous plan lines and credits, API spend: this package's backend
 *     (ctx.rest -> /api/plugins/plan-usage/*).
 * Preferences live on the plugin's own page under Settings -> Plugins -> Plan Usage
 * (ctx.registerSettingsPage); the Admin-key form is its "Agent settings" sub-page.
 * No secret ever reaches the renderer.
 */
import {
  Button, Codicon, Input, ListRow, PALETTE_AREA, SETTINGS_PLUGINS_AREA, STATUSBAR_AREAS, StatusDot, Switch,
  Tip, ToggleRow, cn, haptic, host, pluginSettingsHref, queryClient, useQuery,
} from '@hermes/plugin-sdk'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useState, useSyncExternalStore } from 'react'

const ID = 'plan-usage'
const STATUS_KEY = ['plan-usage-status']
const USAGE_KEY = ['plan-usage-model-options']
const CONFIG_KEY = ['plan-usage-config']
const CLICK_REFRESH_MS = 30_000
const CLAUDE_CODE = 'claude-subscription-directsdk-experimental'
const FAMILY = { claude: 'Claude', codex: 'ChatGPT / Codex', claude_code: 'Claude Code' }
const SLUG = { claude: 'anthropic', codex: 'openai-codex', claude_code: CLAUDE_CODE }
const POOL_SECTIONS = ['codex', 'claude', 'claude_code']  // chip and warning order

let _rest = null
let _storage = null
let _lastClick = 0

// ── active profile (query-cache scope) ────────────────────────────────────────
// Desktop routes ctx.rest / host.request to the active profile, and model.options (usage windows,
// pool order) differ per profile. Keying the caches by profile keeps one profile's answer from being
// shown under another after a switch. Settings themselves are one file for all profiles (backend).
const NO_PROFILE = { get: () => '', listen: () => () => {} }

function profileAtom() {
  const a = host.state?.profile
  return a && typeof a.get === 'function' && typeof a.listen === 'function' ? a : NO_PROFILE
}

const subscribeProfile = cb => profileAtom().listen(cb)
const currentProfile = () => String(profileAtom().get() || '')
const useProfile = () => useSyncExternalStore(subscribeProfile, currentProfile)
const scoped = (key, profile) => [...key, profile]

function openSettings(e) {
  e?.preventDefault?.()
  host.navigate(pluginSettingsHref(ID))
}

// ── formatting ────────────────────────────────────────────────────────────────

function fmtReset(iso) {
  if (!iso) return ''
  const ms = Date.parse(iso) - Date.now()
  if (!Number.isFinite(ms)) return ''
  if (ms <= 0) return 'resetting'
  const m = Math.round(ms / 60000)
  if (m < 60) return `resets in ${m}m`
  const h = Math.floor(m / 60)
  if (h < 48) return `resets in ${h}h ${m % 60}m`
  return `resets in ${Math.round(h / 24)}d`
}

function fmtWhen(iso) {
  const t = iso ? Date.parse(iso) : NaN
  if (!Number.isFinite(t)) return ''
  const s = Math.max(0, Math.round((Date.now() - t) / 1000))
  if (s < 90) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)}m ago`
  return `${Math.round(s / 3600)}h ago`
}

/** Whole percent used, same rule as Hermes core and the Portal: floor, any sliver reads "<1%", and
 *  "100%" only once the limit is actually used up (99.6% shows 99%). */
function fmtPct(used) {
  const v = Number(used)
  if (!Number.isFinite(v) || v <= 0) return '0%'
  // Basis points rounded to 6 decimals first (core's format_percent_used): 1 - 0.9 must not floor to 9%.
  const bp = Math.floor(Math.round(Math.min(100, v) * 100 * 1e6) / 1e6)
  if (bp <= 0) return '0%'
  if (bp < 100) return '<1%'
  return `${Math.floor(bp / 100)}%`
}

/** Epoch ms -> ISO, or null for a value Date cannot represent (toISOString would throw). */
function msToIso(ms) {
  const d = new Date(Number(ms))
  return Number.isFinite(d.getTime()) ? d.toISOString() : null
}

function money(v) {
  return typeof v === 'number' && Number.isFinite(v) ? `$${v.toFixed(2)}` : '—'
}

function shortLabel(label) {
  const l = String(label || '').toLowerCase()
  if (l.includes('session') || l.includes('5h') || l.includes('5-hour') || l.includes('hour')) return '5h'
  if (l.includes('large')) return 'large'  // before 'month': "Large models (monthly)"
  if (l.includes('top')) return 'top'
  if (l.includes('week')) return 'wk'
  if (l.includes('month')) return 'mo'
  if (l.includes('day') || l.includes('daily')) return 'day'
  return String(label || '').slice(0, 4)
}

// Hermes names Codex windows by length but only knows 5h and 7d; a ChatGPT Free account's 30-day
// window falls back to the positional "Session" label, and the wire carries no plan name. A window
// whose reset is more than 5h away cannot be a 5-hour window, so it is renamed Monthly (reset over a
// week away) or Weekly. Once a reset over a week away is seen for an account, that reset time keeps
// the name Monthly in its last week and last 5 hours too, so the label (and warning ids) never flip.
const _monthlyResets = new Map()  // `${accountKey}|${label}` -> reset ms

function fixWindow(w, accountKey = '') {
  const low = String(w.label || '').toLowerCase()
  const t = w.resets_at ? Date.parse(w.resets_at) : NaN
  const secs = (t - Date.now()) / 1000
  if ((low.includes('session') || low.includes('5h') || low.includes('5-hour')) && Number.isFinite(t)) {
    const mem = `${accountKey}|${low}`
    const seen = _monthlyResets.get(mem)
    let label = null
    if (secs > 7 * 86400 + 3600) {
      _monthlyResets.set(mem, t)
      label = 'Monthly'
    } else if (Number.isFinite(seen) && Math.abs(seen - t) < SAME_WINDOW_MS) {
      label = 'Monthly'
    } else if (secs > 5 * 3600 + 600) {
      label = 'Weekly'
    }
    if (label) return { ...w, label, short: shortLabel(label) }
  }
  return w.short ? w : { ...w, short: shortLabel(w.label) }
}

function toneForUsed(maxUsed) {
  if (maxUsed >= 90) return 'bad'
  if (maxUsed >= 80) return 'warn'
  return 'good'
}

// ── joining pool rows (backend) with Hermes's usage cache (model.options) ────

function providerRow(options, slug) {
  return (options?.providers || []).find(p => p && p.slug === slug) || null
}

// The Claude Code provider builds every window without a scope, so core's default "account" lands on
// its per-model weekly caps too ("Fable week"). Only its session and all-model week stop the account.
const CLAUDE_CODE_ACCOUNT = /^current (session|week)$/i

/** Does a full window stop the whole account ("account"), or only some models ("model")? */
function windowScope(w, slug) {
  if (slug === CLAUDE_CODE) return CLAUDE_CODE_ACCOUNT.test(String(w?.label || '').trim()) ? 'account' : 'model'
  return w?.scope || 'account'
}

function isLimited(windows, slug) {
  return windows.some(w => windowScope(w, slug) === 'account' && Number(w.used_percent) >= 100)
}

/** Latest reset among the full account windows: when the account is usable again. */
function limitedUntil(windows, slug) {
  const ts = windows.filter(w => windowScope(w, slug) === 'account' && Number(w.used_percent) >= 100)
    .map(w => Date.parse(w.resets_at)).filter(Number.isFinite)
  return ts.length ? new Date(Math.max(...ts)).toISOString() : null
}

/**
 * Attach usage windows to the backend's pool rows. `model.options` lists a multi-entry pool as
 * `usage.accounts` in pool order (one row per account, several credentials of one Codex account
 * merged), each with the entry's label; a single-account provider carries `usage.windows`.
 * Rows are matched by label in order; a pool row whose label was already consumed by a merged
 * account is marked `duplicate` and hidden, so one account shows once. When every usage account is
 * matched and live plan rows are left over, core merged them under another label: also duplicates.
 */
function joinUsage(section, options, slug) {
  const rows = (section?.accounts || []).map(r => ({ ...r, windows: [], state: r.dead ? 'unavailable' : 'unknown', resets_at: null }))
  const prow = providerRow(options, slug)
  // A provider's own login (not a pool entry, e.g. Claude Code's config dir) is signed out (or, on newer
  // cores, cannot be verified) when model.options says the provider is not authenticated.
  if (prow && prow.authenticated === false) for (const r of rows) if (r.login) r.state = 'unavailable'
  const usage = prow?.usage
  if (!usage) return rows
  if (Array.isArray(usage.accounts) && usage.accounts.length) {
    const used = new Set()
    const leftover = []
    for (const row of rows) {
      const idx = usage.accounts.findIndex((a, i) => !used.has(i) && String(a.label || '') === row.pool_label)
      if (idx < 0) {
        if (usage.accounts.some((a, i) => used.has(i) && String(a.label || '') === row.pool_label)) row.duplicate = true
        else leftover.push(row)
        continue
      }
      used.add(idx)
      const acc = usage.accounts[idx]
      row.windows = Array.isArray(acc.windows) ? acc.windows : []
      row.state = acc.state || row.state
      row.resets_at = acc.resets_at || null
      // Core marks a row limited from any full "account" window; for Claude Code that includes per-model
      // weekly caps (see windowScope), which leave the login usable.
      if (slug === CLAUDE_CODE && row.state === 'limited' && row.windows.length && !isLimited(row.windows, slug)) {
        row.state = 'ready'
        row.resets_at = null
      }
    }
    if (used.size === usage.accounts.length) {
      for (const row of leftover) if (!row.dead && !row.api_key && row.state !== 'unavailable') row.duplicate = true
    }
    return rows
  }
  const live = rows.filter(r => !r.dead && r.state !== 'unavailable')
  if (live.length === 1) {
    const ws = Array.isArray(usage.windows) ? usage.windows : []
    const limit = prow.limit && prow.limit.scope === 'account' ? prow.limit : null  // pool cooldown (core _apply_limits)
    if (ws.length) {
      live[0].windows = ws
      live[0].state = isLimited(ws, slug) || limit ? 'limited' : 'ready'
      live[0].resets_at = limit?.resets_at || limitedUntil(ws, slug)
    } else if (limit) {
      live[0].state = 'limited'
      live[0].resets_at = limit.resets_at || null
    }
  }
  return rows
}

/** Default (first live), the one Hermes is on now (first not limited), and the next fallback. */
function poolOrder(rows, strategy) {
  const live = rows.filter(r => !r.dead && !r.duplicate)
  const def = live[0] || null
  const inUse = live.find(r => r.state !== 'limited') || null
  const next = live.slice(1).find(r => r.state !== 'limited') || null
  return {
    strategy: strategy || 'fill_first',
    default_name: def ? def.name : null,
    default_resets_at: def && def.state === 'limited' ? def.resets_at : null,
    in_use_key: inUse ? inUse.key : null,
    in_use_name: inUse ? inUse.name : null,
    next_name: next ? next.name : null,
    fallback_active: !!(def && inUse && inUse !== def),
    all_out: live.length > 0 && !inUse,
  }
}

function sectionView(data, options, key) {
  const sec = data?.[key]
  if (!sec) return null
  if (!sec.ok) return { ok: false, error: sec.error, accounts: [], order: null }
  const rows = joinUsage(sec, options, SLUG[key])
  const order = poolOrder(rows, sec.strategy)
  for (const r of rows) r.in_use = r.key === order.in_use_key
  return { ok: true, accounts: rows, order, hint: sec.hint }
}

// ── chips ─────────────────────────────────────────────────────────────────────

const CHIP_HINT = 'Click to refresh · right-click for settings'

const CHIP = cn(
  'inline-flex h-full items-center gap-1 px-1.5 text-[0.6875rem] tabular-nums transition-colors whitespace-nowrap',
  'text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground'
)

// Click and palette share this throttle; the backend enforces the same 30 s floor on /refresh.
async function refreshNow() {
  const now = Date.now()
  if (!_rest || now - _lastClick < CLICK_REFRESH_MS) return
  _lastClick = now
  haptic('tap')
  try {
    const fresh = await _rest('/refresh', { method: 'POST', body: {} })
    if (fresh && typeof fresh === 'object') queryClient.setQueryData(scoped(STATUS_KEY, currentProfile()), fresh)
    queryClient.invalidateQueries({ queryKey: USAGE_KEY })
    // Background fetches land a few seconds later.
    setTimeout(() => {
      queryClient.invalidateQueries({ queryKey: STATUS_KEY })
      queryClient.invalidateQueries({ queryKey: USAGE_KEY })
    }, 6000)
  } catch { /* backend off: chips show their own error state */ }
}

function Chip({ tone, text, tip }) {
  return jsx(Tip, {
    label: tip,
    children: jsxs('button', {
      type: 'button',
      className: CHIP,
      onClick: refreshNow,
      onContextMenu: openSettings,
      children: [jsx(StatusDot, { tone }), jsx('span', { children: text })]
    })
  })
}

function tipLines(lines) {
  return jsx('span', {
    className: 'grid gap-0.5 py-0.5 text-[0.6875rem]',
    children: lines.filter(Boolean).map((l, i) => jsx('span', { className: i === 0 ? 'font-medium' : '', children: l }, i))
  })
}

function accountChip(acc, family, slug) {
  const ws = (acc.windows || []).map(w => fixWindow(w, acc.key))
  if (!ws.length) {
    const why = {
      unknown: acc.usage_error || 'no usage data from Hermes yet',
      unavailable: acc.login ? 'signed out or not verifiable — sign in to Claude Code again (claude auth login)' : 'signed out — sign in again with hermes auth add',
      limited: `limit reached${acc.resets_at ? ` · ${fmtReset(acc.resets_at)}` : ''}`
    }[acc.state] || acc.state
    return jsx(Chip, { key: acc.key, tone: acc.state === 'unavailable' || acc.state === 'limited' ? 'bad' : 'muted', text: `${acc.name} …`,
      tip: tipLines([`${acc.name} (${family})`, why, CHIP_HINT]) })
  }
  // Chip text: the windows that stop the whole account ("5h · wk"). Per-model caps (Opus week, Sonnet
  // week, ...) would all read "wk", so they stay in the tooltip and only colour the dot amber when full.
  const acct = ws.filter(w => windowScope(w, slug) === 'account')
  const inText = acct.length ? acct : ws
  const maxUsed = Math.max(...inText.map(w => Number(w.used_percent) || 0))
  const modelFull = ws.some(w => windowScope(w, slug) !== 'account' && Number(w.used_percent) >= 100)
  const text = `${acc.name} ${inText.map(w => `${w.short || shortLabel(w.label)} ${fmtPct(w.used_percent)}`).join(' · ')}`
  const lines = [
    `${acc.name} — ${family}`,
    ...ws.map(w => `${w.label}: ${fmtPct(w.used_percent)} used${w.resets_at ? ` · ${fmtReset(w.resets_at)}` : ''}`),
    acc.state === 'limited' ? `Limit reached${acc.resets_at ? ` · ${fmtReset(acc.resets_at)}` : ''}` : null,
    // A provider's own login is not a fallback pool: Hermes uses it only in chats on that provider.
    acc.login ? `Used by chats on the ${CLAUDE_CODE} provider` :
    acc.is_default && acc.in_use ? 'Default — Hermes is using this account' : acc.is_default ? 'Default — out for now, Hermes is using a fallback' : acc.in_use ? 'In use as fallback' : null,
    CHIP_HINT
  ]
  let tone = acc.state === 'limited' ? 'bad' : toneForUsed(maxUsed)
  if (tone === 'good' && modelFull) tone = 'warn'
  return jsx(Chip, { key: acc.key, tone, text, tip: tipLines(lines) })
}

const GAUGE_WORDS = { day: 'Daily', week: 'Weekly', month: 'Monthly', top_tier: 'Large models (monthly)' }
const GAUGE_SHORT = { day: 'day', week: 'wk', month: 'mo', top_tier: 'large' }

/** Nous usage-window plans (Plus/Super/Ultra since Nov 2026: included usage with daily/weekly/monthly
 * limits, no monthly credits): gauges from model.options' `plan_usage` (left_fraction -> % used). */
function nousWindows(options, n = null) {
  const plan = providerRow(options, 'nous')?.plan_usage
  const out = []
  for (const g of plan?.gauges || []) {
    const left = Number(g.left_fraction)
    if (!Number.isFinite(left)) continue
    const label = GAUGE_WORDS[g.label] || g.title || String(g.label || '')
    out.push({ label, short: GAUGE_SHORT[g.label] || shortLabel(label), scope: g.scope || 'all',
      used_percent: Math.max(0, Math.min(100, (1 - left) * 100)),
      resets_at: g.resets_at_ms ? msToIso(g.resets_at_ms) : null })
  }
  // model.options has no plan_usage until the gateway has a Portal snapshot (cold start, empty Nous
  // catalog, an older gateway): use the rows the backend parsed from Hermes's own /billing lines.
  if (!out.length && Array.isArray(n?.windows)) {
    for (const w of n.windows) {
      const used = Number(w?.used_percent)
      if (!Number.isFinite(used)) continue
      const label = String(w.label || '')
      out.push({ label, short: shortLabel(label), scope: w.scope || 'all', used_percent: Math.max(0, Math.min(100, used)),
        resets_at: null, reset_text: w.reset_text || null })
    }
  }
  return { plan: plan?.plan || null, windows: out, paused: !!plan?.paused_reason, creditsPay: plan?.credits_pay ?? null }
}

/**
 * Pure: the Nous chip's tone, text and tooltip lines.
 * - Usage-window plan: the gauges are the plan; top-up credits are only an overflow balance, so a $0
 *   top-up is normal and never colours the chip. A full large-model gauge only stops large models: warn.
 * - Credit plan (older subscriptions, top-up only, Free): the dollar balance, warn under $1.
 * - Never signed in to Nous (API-key or non-Nous user): no chip (null).
 */
function nousChipModel(n, options) {
  if (!n || n.loading) return { tone: 'muted', text: 'Nous …', lines: ['Nous Portal', 'loading…'] }
  if (!n.ok && n.signed_out) return null
  if (!n.ok) return { tone: 'bad', text: 'Nous !', lines: ['Nous Portal', n.error || 'unavailable'] }
  const { plan, windows: ws, paused, creditsPay } = nousWindows(options, n)
  const extra = (n.lines || []).filter(Boolean)
  const hasStatus = extra.some(l => /^\s*Status:/i.test(l))
  const tail = [
    ...extra,
    n.depleted && !hasStatus ? 'Paid access paused — top up in the Portal' : null,
    n.fetched_at ? `Updated ${fmtWhen(n.fetched_at)}` : null
  ]
  const topup = typeof n.topup_usd === 'number' && Number.isFinite(n.topup_usd) ? n.topup_usd : null
  if (ws.length || n.usage_window) {
    const all = ws.filter(w => w.scope !== 'top_tier')
    const allUsed = all.length ? Math.max(...all.map(w => w.used_percent)) : 0
    const topFull = ws.some(w => w.scope === 'top_tier' && w.used_percent >= 100)
    let tone = paused ? 'warn' : toneForUsed(allUsed)
    if (tone === 'good' && topFull) tone = 'warn'
    // Hermes is stopped: a limit that stops every model is used up (or included usage is paused) and
    // nothing can pay past it (keep-going off, or no top-up), or paid access itself is paused.
    if (((allUsed >= 100 || paused) && creditsPay === false) || n.depleted) tone = 'bad'
    const gauges = ws.map(w => `${w.short} ${fmtPct(w.used_percent)}`).join(' · ')
    const text = `Nous${gauges ? ` ${gauges}` : ''}${topup ? ` · ${money(topup)}` : ''}`
    const lines = [
      `Nous Portal${plan ? ` (${plan})` : ''} · included usage`,
      ...ws.map(w => `${w.label}: ${fmtPct(w.used_percent)} used${w.resets_at ? ` · ${fmtReset(w.resets_at)}` : w.reset_text ? ` · ${w.reset_text}` : ''}`),
      ...tail
    ]
    return { tone, text, lines }
  }
  const tone = n.depleted ? 'bad' : (typeof n.total_usd === 'number' && n.total_usd < 1) ? 'warn' : 'good'
  return { tone, text: `Nous ${money(n.total_usd)}`, lines: [`Nous Portal${plan ? ` (${plan})` : ''} · credits`, ...tail] }
}

function nousChip(n, options) {
  const model = nousChipModel(n, options)
  if (!model) return null
  const { tone, text, lines } = model
  const ready = n && !n.loading && n.ok
  return jsx(Chip, { key: 'nous', tone, text, tip: tipLines(ready ? [...lines, CHIP_HINT] : lines) })
}

function apiChip(k) {
  if (k.loading) return jsx(Chip, { key: k.env, tone: 'muted', text: `${k.name} …`, tip: tipLines([k.name, k.env, 'loading…']) })
  if (!k.ok) return jsx(Chip, { key: k.env, tone: 'bad', text: `${k.name} !`, tip: tipLines([k.name, k.env, k.error]) })
  return jsx(Chip, {
    key: k.env, tone: 'good', text: `${k.name} ${money(k.month_to_date_usd)}`,
    tip: tipLines([`${k.name} — month-to-date spend`, `${money(k.month_to_date_usd)} since ${k.period_start}`, k.note, `Key: ${k.env}`,
      k.fetched_at ? `Updated ${fmtWhen(k.fetched_at)}` : null, CHIP_HINT])
  })
}

// ── default-account / fallback warnings ───────────────────────────────────────

const WARN_AT = 90
const WARNED_KEY = 'warned.v2'
const SAME_WINDOW_MS = 2 * 3_600_000  // reset times this close belong to one window (shortest is 5h)

/** Storage mark for one warning: `<base>@<reset ms>`, or `<base>@day-<UTC date>` when Hermes
 *  reports no reset time (then it shows at most once a day). */
function warnMark(base, iso) {
  const t = iso ? Date.parse(iso) : NaN
  return Number.isFinite(t) ? `${base}@${t}` : `${base}@day-${new Date().toISOString().slice(0, 10)}`
}

/** Pure: has this warning already been shown for its limit window? Hermes recomputes the reset
 *  time from the seconds left on every fetch, so it drifts by seconds; a fixed bucket (e.g. the
 *  hour) still flips at its edge. Compare against earlier marks with a tolerance instead. */
function alreadyWarned(seen, mark) {
  const at = mark.lastIndexOf('@')
  const base = mark.slice(0, at), t = Number(mark.slice(at + 1))
  return seen.some(s => {
    if (typeof s !== 'string') return false
    const i = s.lastIndexOf('@')
    if (s.slice(0, i) !== base) return false
    const u = Number(s.slice(i + 1))
    return Number.isFinite(t) && Number.isFinite(u) ? Math.abs(t - u) < SAME_WINDOW_MS : s === mark
  })
}

function _warnedOnce(mark) {
  let seen = []
  try { seen = _storage ? (_storage.get(WARNED_KEY, []) || []) : [] } catch { seen = [] }
  if (!Array.isArray(seen)) seen = []
  if (alreadyWarned(seen, mark)) return false
  try { _storage?.set(WARNED_KEY, [...seen, mark].slice(-60)) } catch { /* storage unavailable */ }
  return true
}

/** Pure: which warnings this joined snapshot calls for. */
function fallbackWarnings(views, { nearLimit = false } = {}) {
  const out = []
  for (const key of POOL_SECTIONS) {
    const sec = views[key]
    const family = FAMILY[key]
    const order = sec?.order
    if (!sec?.ok || !order || order.strategy !== 'fill_first') continue
    if (order.fallback_active) {
      out.push({
        id: warnMark(`switched:${key}:${order.default_name}`, order.default_resets_at),
        kind: 'warning', persistent: true, title: `${family}: switched account`,
        message: `${order.default_name} is out. Hermes moves to ${order.in_use_name}` +
          (order.default_resets_at ? ` and goes back to ${order.default_name} when its limit ${fmtReset(order.default_resets_at)}.` : '.')
      })
      continue
    }
    if (order.all_out) {
      out.push({ id: warnMark(`allout:${key}`, order.default_resets_at), kind: 'error', persistent: true,
        title: `${family}: every account is out`, message: `No ${family} account has usage left. Hermes can't use ${family} until a limit resets.` })
      continue
    }
    if (!nearLimit) continue  // "almost out" pop-ups are opt-in; the chips already show it
    const def = (sec.accounts || []).find(a => a.is_default)
    if (!def) continue
    const hot = (def.windows || []).map(w => fixWindow(w, def.key))
      .filter(w => windowScope(w, SLUG[key]) === 'account' && w.used_percent >= WARN_AT)
      .sort((a, b) => b.used_percent - a.used_percent)[0]
    if (!hot) continue
    out.push({
      id: warnMark(`near:${key}:${def.name}:${hot.label}`, hot.resets_at),
      kind: 'warning', persistent: true, title: `${family}: ${def.name} almost out`,
      message: `${def.name} is at ${fmtPct(hot.used_percent)} of its ${hot.label.toLowerCase()} limit. ` +
        (order.next_name
          ? `Hermes will move to ${order.next_name} when it runs out.`
          : `There's no other ${family} account, so Hermes will stop using ${family} until its limit ${hot.resets_at ? fmtReset(hot.resets_at) : 'resets'}.`)
    })
  }
  return out
}

function useFallbackWarnings(views, ready, data, options) {
  useEffect(() => {
    if (!ready) return
    for (const w of fallbackWarnings(views, { nearLimit: !!data?.warn_near_limit })) {
      if (_warnedOnce(w.id)) host.notify({ ...w, id: `plan-usage:${w.id.slice(0, w.id.lastIndexOf('@'))}` })
    }
  }, [data, options, ready])  // views is derived from data + options
}

const LOADING_POLL_MS = 4_000
const USAGE_RETRY_MS = 10_000
const USAGE_RETRIES = 3

/** Pure: is any backend section still on its first fetch? */
function anyLoading(data) {
  return !!(data?.nous?.loading || (data?.api?.keys || []).some(k => k.loading))
}

function pollMs(q) {
  const data = q?.state?.data
  // The first /status only starts the background fetches: re-ask soon instead of a whole poll later.
  if (anyLoading(data)) return LOADING_POLL_MS
  return Math.max(60, Number(data?.poll_seconds) || 120) * 1000
}

/** Pure: shown pool rows Hermes had no windows for. Core serves a stale snapshot without windows and
 *  refreshes it only after answering, so a quick second ask usually has them. */
function rowsWaiting(views) {
  return POOL_SECTIONS.some(k => (views[k]?.accounts || []).some(a => a.enabled && !a.duplicate && !a.api_key && !a.dead &&
    a.state === 'unknown' && !(a.windows || []).length))
}

let _usageRetries = 0

function StatusGroup() {
  const profile = useProfile()
  const { data, error } = useQuery({ queryKey: scoped(STATUS_KEY, profile), queryFn: () => _rest('/status'), refetchInterval: pollMs, staleTime: 20_000 })
  const wantsUsage = !!(data && (data.claude || data.codex || data.claude_code || data.nous))
  const pollSeconds = Math.max(60, Number(data?.poll_seconds) || 120)
  const [waiting, setWaiting] = useState(false)
  const { data: options, isFetched, error: usageError, dataUpdatedAt } = useQuery({
    queryKey: scoped(USAGE_KEY, profile),
    queryFn: () => host.request('model.options', {}),
    enabled: wantsUsage,
    // At most USAGE_RETRIES quick re-asks while rows lack windows, then back to the normal poll.
    refetchInterval: waiting && _usageRetries < USAGE_RETRIES ? USAGE_RETRY_MS : pollSeconds * 1000,
    refetchOnWindowFocus: false,
    staleTime: 20_000
  })
  const views = Object.fromEntries(POOL_SECTIONS.map(key => [key, sectionView(data, options, key)]))
  const nowWaiting = !!options && rowsWaiting(views)
  useEffect(() => {
    _usageRetries = nowWaiting ? _usageRetries + 1 : 0
    setWaiting(nowWaiting)
  }, [nowWaiting, dataUpdatedAt])
  useFallbackWarnings(views, !!data && isFetched, data, options)
  if (error && !data) {
    return jsx(Chip, { tone: 'muted', text: 'Plan usage off', tip: tipLines(['Plan Usage backend not reachable',
      'Enable it with: hermes plugins enable plan-usage, then restart Hermes']) })
  }
  if (!data) return null
  const usageMsg = usageError && !options ? `Hermes did not answer the usage request (${usageError?.message || usageError})` : null
  const chips = []
  // API-key rows (e.g. env:ANTHROPIC_API_KEY) never have plan windows: no chip, but they still
  // count for the default / fallback order above.
  const shown = acc => acc.enabled && !acc.duplicate && !acc.api_key
  if (data.nous) {
    const chip = nousChip(data.nous, options)
    if (chip) chips.push(chip)
  }
  for (const key of POOL_SECTIONS) {
    const view = views[key]
    if (!view) continue
    if (!view.ok) chips.push(jsx(Chip, { key: `${key}-err`, tone: 'bad', text: `${FAMILY[key].split(' /')[0]} !`, tip: tipLines([FAMILY[key], view.error]) }))
    chips.push(...view.accounts.filter(shown).map(a => accountChip(usageMsg && a.state === 'unknown' ? { ...a, usage_error: usageMsg } : a, FAMILY[key], SLUG[key])))
  }
  if (data.api) chips.push(...(data.api.keys || []).map(apiChip))
  return jsx(Fragment, { children: chips })
}

// ── settings page (Settings -> Plugins -> Plan Usage) ─────────────────────────

const SECTION_META = {
  claude: { title: 'Claude', sub: 'Plan windows for each Claude account in Hermes' },
  codex: { title: 'ChatGPT / Codex', sub: 'Plan windows for each ChatGPT account in Hermes' },
  claude_code: { title: 'Claude Code (subscription)', sub: `Plan windows for the Claude login the ${CLAUDE_CODE} provider uses` },
  nous: { title: 'Nous Portal', sub: 'Plan limits (daily, weekly, monthly) on current plans, credits on older plans, and your top-up balance' },
  api: { title: 'API spend', sub: 'Month-to-date (UTC) spend from Anthropic / OpenAI Admin keys' }
}

const SECTION_HELP = {
  codex: 'Add another ChatGPT account with: hermes auth add openai-codex --label "Name". Remove one with: hermes auth remove openai-codex <id>.',
  claude: 'Add another Claude account with: hermes auth add anthropic --label "Name". Remove one with: hermes auth remove anthropic <id>.',
  claude_code: `Without a pool this is the login the provider's claude_config_dir setting points at. Add more logins with: hermes auth add ${CLAUDE_CODE} --label "Name".`,
  api: 'Only Admin keys can read spend: sk-ant-admin… (Anthropic organization) or sk-admin… (OpenAI organization owner). Paste them on the Agent settings sub-page; Hermes stores them. This page never shows the values.'
}

const CAPTION = 'text-[0.6875rem] text-(--ui-text-quaternary)'

/** One account/key line: switch, name field, and a quiet caption underneath. */
function ItemRow({ on, onToggle, value, placeholder, onName, caption, extra }) {
  return jsxs('div', {
    className: cn('flex items-start gap-3', !on && 'opacity-60'),
    children: [
      jsx('div', { className: 'pt-2', children: onToggle
        ? jsx(Switch, { size: 'xs', checked: on, onCheckedChange: v => onToggle(!!v), 'aria-label': `Show ${placeholder}` })
        : jsx('span', { className: 'inline-block w-7' }) }),
      jsxs('div', {
        className: 'grid min-w-0 flex-1 gap-1',
        children: [
          jsx(Input, { value, placeholder, maxLength: 40, onChange: e => onName(e.target.value), 'aria-label': `Display name for ${placeholder}` }),
          jsx('div', { className: cn('truncate', CAPTION), children: caption })
        ]
      }),
      extra ? jsx('div', { className: 'pt-1.5', children: extra }) : null
    ]
  })
}

function SettingsPage() {
  const [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false)
  const [busyDefault, setBusyDefault] = useState(null)
  const profile = useProfile()
  const { data, error } = useQuery({ queryKey: scoped(CONFIG_KEY, profile), queryFn: () => _rest('/config'), staleTime: 0, refetchOnWindowFocus: false })

  // Seed the draft once, so a refetch (after a star click) never wipes unsaved edits.
  useEffect(() => { if (data?.config && !draft) setDraft(JSON.parse(JSON.stringify(data.config))) }, [data, draft])

  const set = fn => setDraft(prev => { const next = JSON.parse(JSON.stringify(prev)); fn(next); return next })
  const isOn = key => !(draft?.disabled || []).includes(key)
  const toggle = (key, on) => set(d => {
    d.disabled = (d.disabled || []).filter(k => k !== key)
    if (!on) d.disabled.push(key)
  })
  const setName = (map, key, v) => set(d => { if (v.trim()) d[map][key] = v; else delete d[map][key] })
  const dirty = !!(draft && data?.config && JSON.stringify(draft) !== JSON.stringify(data.config))

  async function save() {
    setSaving(true)
    try {
      const res = await _rest('/config', { method: 'POST', body: { config: draft } })
      if (res?.config) setDraft(JSON.parse(JSON.stringify(res.config)))
      await queryClient.invalidateQueries({ queryKey: CONFIG_KEY })
      await queryClient.invalidateQueries({ queryKey: STATUS_KEY })
      host.notify({ kind: 'success', message: 'Plan Usage settings saved' })
    } catch (e) {
      host.notify({ kind: 'error', message: `Could not save: ${e?.message || e}` })
    } finally { setSaving(false) }
  }

  async function makeDefault(acc) {
    setBusyDefault(acc.key)
    try {
      const res = await _rest('/default', { method: 'POST', body: { key: acc.key } })
      await queryClient.invalidateQueries({ queryKey: CONFIG_KEY })
      await queryClient.invalidateQueries({ queryKey: STATUS_KEY })
      if (!res || !res.ok) {
        // ok:false with a note = Hermes kept another account first (its own ordering rules).
        host.notify({ kind: res?.note ? 'warning' : 'error', message: res?.note || res?.error || 'Could not set default' })
        return
      }
      host.notify({ kind: res.note ? 'warning' : 'success', message: res.note || `${draft.names[acc.key] || acc.name} is now the default ${FAMILY[acc.section]} account` })
    } catch (e) {
      host.notify({ kind: 'error', message: `${e?.message || e}` })
    } finally {
      setBusyDefault(null)
    }
  }

  function accountRows(section) {
    const cli = SLUG[section]
    const rows = (data?.accounts || []).filter(a => a.section === section)
    if (!rows.length) {
      return jsx('div', { className: 'text-xs text-(--ui-text-tertiary)',
        children: section === 'claude_code'
          ? `Install and enable the ${CLAUDE_CODE} provider plugin to see its plan windows.`
          : `No account yet. Add one in a terminal: hermes auth add ${cli} --label "Name"` })
    }
    return rows.map(acc => jsx(ItemRow, {
      key: acc.key,
      on: acc.api_key ? true : isOn(acc.key), onToggle: acc.api_key ? null : v => toggle(acc.key, v),
      value: draft.names[acc.key] ?? '', placeholder: acc.name,
      onName: v => setName('names', acc.key, v),
      caption: [acc.login ? 'Claude Code login (the provider\'s claude_config_dir)' : acc.pool_label ? `Hermes account: ${acc.pool_label}` : 'Hermes account',
        acc.api_key ? 'API key, no plan windows (no chip; still in the fallback order)' : null,
        acc.dead ? 'signed out' : null].filter(Boolean).join(' · '),
      extra: acc.login ? null : acc.is_default
        ? jsx(Tip, { label: 'Hermes uses this account first and falls back to the next one only when it runs out',
            children: jsxs('span', { className: 'inline-flex items-center gap-1 rounded-full border border-(--ui-stroke-secondary) px-2 py-0.5 text-[0.6875rem] text-(--ui-text-secondary)',
              children: [jsx(Codicon, { name: 'star-full' }), 'Default'] }) })
        : jsx(Tip, { label: 'Make this the account Hermes uses first (same as hermes auth priority)',
            children: jsx(Button, { size: 'sm', variant: 'ghost', className: 'text-(--ui-text-tertiary)', disabled: busyDefault === acc.key || acc.dead,
              'aria-label': 'Make default', onClick: () => makeDefault(acc), children: jsx(Codicon, { name: 'star-empty' }) }) })
    }))
  }

  function keyRows() {
    return (data?.api_keys || []).map(slot => jsx(ItemRow, {
      key: slot.env,
      on: isOn(slot.env), onToggle: v => toggle(slot.env, v),
      value: draft.key_names[slot.env] ?? '', placeholder: slot.name || 'Display name',
      onName: v => setName('key_names', slot.env, v),
      caption: [slot.env, slot.provider === 'openai' ? 'OpenAI' : 'Anthropic',
        slot.present ? 'set' : 'not set — add it on the Agent settings sub-page'].join(' · ')
    }))
  }

  function section(id, children) {
    const meta = SECTION_META[id]
    return jsx(ToggleRow, {
      key: id, wide: true, label: meta.title,
      description: SECTION_HELP[id] ? `${meta.sub}. ${SECTION_HELP[id]}` : meta.sub,
      checked: !!draft.sections[id], onChange: v => set(d => { d.sections[id] = !!v }),
      below: children && draft.sections[id] ? jsx('div', { className: 'mt-3 grid gap-3', children }) : null
    })
  }

  if (error && !data) {
    return jsx(ListRow, { title: 'Plan Usage backend not reachable',
      description: 'Enable it with: hermes plugins enable plan-usage, then restart Hermes.' })
  }
  if (!draft) return jsx('div', { className: 'py-6 text-sm text-(--ui-text-tertiary)', children: 'Loading…' })

  return jsxs('div', {
    className: 'grid gap-1',
    children: [
      jsx('div', { className: 'pb-2 text-xs text-(--ui-text-tertiary)',
        children: 'Choose what shows in the status bar. These settings are shared by every Hermes profile; no secrets are stored here.' }),
      section('nous'),
      section('codex', accountRows('codex')),
      section('claude', accountRows('claude')),
      section('claude_code', accountRows('claude_code')),
      section('api', keyRows()),
      jsx(ToggleRow, {
        wide: true, label: 'Almost-out warnings',
        description: `Pop up a warning when the default account passes ${WARN_AT}% of a limit. Off by default: the chips already show it. Account-switch and all-out warnings always show.`,
        checked: !!draft.warn_near_limit, onChange: v => set(d => { d.warn_near_limit = !!v })
      }),
      jsx(ListRow, {
        title: 'Refresh', description: 'How often the status bar asks for new numbers (60–600 seconds; Hermes hides usage older than 15 minutes).',
        action: jsx(Input, { className: 'w-24', type: 'number', min: 60, max: 600, value: draft.poll_seconds, 'aria-label': 'Poll interval in seconds',
          onChange: e => { const v = parseInt(e.target.value, 10); set(d => { d.poll_seconds = Number.isFinite(v) ? v : 120 }) } })
      }),
      jsxs('div', {
        className: 'flex justify-end gap-2 border-t border-(--ui-stroke-secondary) pt-3',
        children: [
          jsx(Button, { variant: 'ghost', disabled: !dirty || saving, onClick: () => setDraft(JSON.parse(JSON.stringify(data.config))), children: 'Discard' }),
          jsx(Button, { disabled: saving || !dirty, onClick: save, children: saving ? 'Saving…' : 'Save' })
        ]
      })
    ]
  })
}

// Pure helpers, for the offline tests (tests/js/warnings.test.mjs).
export const _test = {
  warnMark, alreadyWarned, fallbackWarnings, joinUsage, currentProfile, scoped, openSettings, shortLabel, nousWindows,
  nousChipModel, fixWindow, poolOrder, sectionView, windowScope, isLimited, fmtPct, fmtWhen, msToIso, anyLoading, pollMs,
  rowsWaiting
}

export default {
  id: ID,
  name: 'Plan Usage',
  description: 'Claude / ChatGPT / Claude Code plan windows per account, Nous plan limits or credits and Admin-key API spend in the status bar.',
  register(ctx) {
    _rest = ctx.rest
    _storage = ctx.storage
    ctx.register({ id: 'chips', area: STATUSBAR_AREAS.right, order: 48, render: () => jsx(StatusGroup, {}) })
    // Preferences: one entry under Settings -> Plugins (the SDK's home for plugin settings).
    const page = { id: 'settings', title: 'Plan Usage', icon: 'pulse', render: () => jsx(SettingsPage, {}) }
    if (ctx.registerSettingsPage) ctx.registerSettingsPage(page)
    else ctx.register({ area: SETTINGS_PLUGINS_AREA, id: page.id, title: page.title, render: page.render, data: { icon: page.icon } })
    ctx.register({
      id: 'open-settings', area: PALETTE_AREA,
      data: { id: 'plan-usage.settings', label: 'Plan Usage: settings', keywords: ['quota', 'usage', 'claude', 'codex', 'nous', 'credits'],
        run: () => host.navigate(pluginSettingsHref(ID)) }
    })
    ctx.register({
      id: 'refresh', area: PALETTE_AREA,
      data: { id: 'plan-usage.refresh', label: 'Plan Usage: refresh now', keywords: ['quota', 'usage'], run: () => refreshNow() }
    })
    // An Admin key saved in Settings -> Plugins -> Plan Usage shows up without waiting for the poll.
    ctx.onEvent(`plugin.${ID}.settings.changed`, () => {
      queryClient.invalidateQueries({ queryKey: STATUS_KEY })
      queryClient.invalidateQueries({ queryKey: CONFIG_KEY })
    })
  }
}
