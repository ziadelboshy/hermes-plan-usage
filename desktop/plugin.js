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
 * Phone push alerts: a "Push alerts" switch + threshold in each Settings card (GET/POST /alerts, saved at
 * once); after each status poll the shown rows go to POST /alerts/evaluate when any alert is on.
 * No secret ever reaches the renderer.
 */
import {
  Button, Codicon, Input, ListRow, PALETTE_AREA, Popover, PopoverContent, PopoverTrigger, SETTINGS_PLUGINS_AREA, STATUSBAR_AREAS, StatusDot, Switch,
  Tip, ToggleRow, cn, haptic, host, pluginSettingsHref, queryClient, useQuery,
} from '@hermes/plugin-sdk'
import { Fragment, jsx, jsxs } from 'react/jsx-runtime'
import { useEffect, useState, useSyncExternalStore } from 'react'

const ID = 'plan-usage'
const STATUS_KEY = ['plan-usage-status']
const USAGE_KEY = ['plan-usage-model-options']
const CONFIG_KEY = ['plan-usage-config']
const CHAT_KEY = ['plan-usage-chat']
const CLICK_REFRESH_MS = 30_000
const CLAUDE_CODE = 'claude-subscription-directsdk-experimental'
const FAMILY = { claude: 'Claude', codex: 'ChatGPT / Codex', claude_code: 'Claude Code' }
const SLUG = { claude: 'anthropic', codex: 'openai-codex', claude_code: CLAUDE_CODE }
const POOL_SECTIONS = ['codex', 'claude', 'claude_code']  // chip and warning order

let _rest = null
let _storage = null
let _lastClick = 0

// ── active profile (query-cache scope) ────────────────────────────────────────
// Desktop routes ctx.rest to the focused chat's profile but host.request to the window's own socket, so
// every request names the profile (fetchOptions). Usage windows and pool order differ per profile. Keying the caches by profile keeps one profile's answer from being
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

/** Host requests go out on this window's connection; ctx.rest follows the focused chat to another one. */
function onOwnConnection() {
  const read = name => { try { return host.state?.[name]?.get?.() } catch { return null } }
  const owner = read('focusedSessionOwner')?.connectionId, own = read('connectionId')
  return !owner || !own || owner === own
}

/** model.options for the profile /status answers for: another profile's figures must never sit under its names. */
async function fetchOptions(profile = currentProfile()) {
  if (!onOwnConnection()) throw new Error('the open chat is on another Hermes connection')
  return host.request('model.options', profile ? { profile } : {})
}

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
  if (h < 24) return `resets in ${h}h ${m % 60}m`
  if (h < 48) return `resets in 1d ${h - 24}h`
  return `resets in ${Math.round(h / 24)}d`
}

/** A credential pause Hermes set itself: when it may try the account again ('' = unknown or due now). */
function fmtRetry(iso) {
  const text = fmtReset(iso)
  return text.startsWith('resets in ') ? text.replace('resets in ', '~') : ''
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

/** A window's percent for display, used or remaining: a guarded Claude 100 (see guardClaudeWindow) reads
 *  "1%?" used. Display only: tones, warnings and alerts always work on the used figure. */
function winPct(w, mode = 'used') {
  if (mode !== 'remaining') return w?.suspect ? '1%?' : fmtPct(w?.used_percent)
  if (w?.suspect) return '99%?'
  const used = Number(w?.used_percent)
  return Number.isFinite(used) ? fmtPct(100 - Math.max(0, used)) : '—'
}

const numbersMode = data => (data?.numbers === 'remaining' ? 'remaining' : 'used')
/** "remaining" is always written out: a bare "wk 10%" would read as used. */
const modeTail = mode => (mode === 'remaining' ? ' remaining' : '')

const SUSPECT_NOTE = 'Hermes reports 100% used; most likely 1% (Hermes bug NousResearch/hermes-agent#145660)'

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
const _monthlyResets = new Map()  // `${accountKey}|${label}` -> reset ms; kept in plugin storage across restarts
const MONTHLY_KEY = 'monthly.v1'

function rememberMonthly(mem, t) {
  const prev = _monthlyResets.get(mem)
  _monthlyResets.set(mem, t)
  if (Number.isFinite(prev) && Math.abs(prev - t) < SAME_WINDOW_MS) return  // the reset drifts by seconds
  try { _storage?.set(MONTHLY_KEY, [..._monthlyResets].filter(([, ms]) => ms > Date.now()).slice(-50)) } catch { /* storage unavailable */ }
}

function loadMonthly() {
  try {
    for (const e of _storage?.get(MONTHLY_KEY, []) || []) if (Array.isArray(e) && Number.isFinite(e[1])) _monthlyResets.set(String(e[0]), e[1])
  } catch { /* storage unavailable */ }
}

function fixWindow(w, accountKey = '') {
  const low = String(w.label || '').toLowerCase()
  const t = w.resets_at ? Date.parse(w.resets_at) : NaN
  const secs = (t - Date.now()) / 1000
  if ((low.includes('session') || low.includes('5h') || low.includes('5-hour')) && Number.isFinite(t)) {
    const mem = `${accountKey}|${low}`
    const seen = _monthlyResets.get(mem)
    let label = null
    if (secs > 7 * 86400 + 3600) {
      rememberMonthly(mem, t)
      label = 'Monthly'
    } else if (Number.isFinite(seen) && Math.abs(seen - t) < SAME_WINDOW_MS) {
      label = 'Monthly'
    } else if (secs > 5 * 3600 + 600) {
      label = 'Weekly'
    }
    if (label) return { ...w, label, short: shortLabel(label), guessed: label === 'Weekly' }
  }
  return w.short ? w : { ...w, short: shortLabel(w.label) }
}

// Hermes core reads a Claude utilization of exactly 1 (%) as 100 (fraction scaling, upstream
// NousResearch/hermes-agent#145660) and keeps reporting 100 until the window reaches 2%. A Claude
// window at exactly 100 is trusted only when the previous trusted reading of that window (same reset,
// this desktop session) was 50%+; otherwise it is shown as "1%?" and does not mark the account
// limited or trigger warnings. `raw_used` keeps core's value: alert rows send it unchanged, and the
// backend applies the same rule with its persistent ledger.
const CLAUDE_GUARD_SLUGS = new Set(['anthropic', CLAUDE_CODE])
const CLAUDE_TRUST_PCT = 50
const _claudeLast = new Map()  // `${accountKey}|${label}` -> { used, reset, suspect }

function guardClaudeWindow(w, accountKey = '', slug = '') {
  if (!CLAUDE_GUARD_SLUGS.has(slug) || !w) return w
  const used = Number(w.used_percent)
  if (!Number.isFinite(used)) return w
  const mem = `${accountKey}|${String(w.label || '').toLowerCase()}`
  const reset = w.resets_at ? Date.parse(w.resets_at) : NaN
  const prev = _claudeLast.get(mem)
  const sameWindow = prev && (Number.isFinite(reset) && Number.isFinite(prev.reset)
    ? Math.abs(prev.reset - reset) < SAME_WINDOW_MS : !Number.isFinite(reset) && !Number.isFinite(prev.reset))
  if (used === 100) {
    const trusted = sameWindow && !prev.suspect && prev.used >= CLAUDE_TRUST_PCT
    if (!trusted) {
      _claudeLast.set(mem, { used, reset, suspect: true })
      return { ...w, used_percent: 1, raw_used: 100, suspect: true }
    }
  }
  _claudeLast.set(mem, { used, reset, suspect: false })
  return w
}

/** Claude rows: guard each window; a 'limited' state that came only from guarded windows is undone. */
function guardClaudeRow(row, slug) {
  if (!CLAUDE_GUARD_SLUGS.has(slug) || !row.windows?.length) return row
  const ws = row.windows.map(w => guardClaudeWindow(w, row.key, slug))
  if (!ws.some(w => w.suspect)) return row
  const out = { ...row, windows: ws }
  if (out.state === 'limited' && !isLimited(ws, slug)) {
    // Keep a real pool cooldown: its reset differs from every suspect window's reset.
    const r = Date.parse(out.resets_at || '')
    const fromSuspect = !Number.isFinite(r) || ws.some(w => w.suspect && Math.abs(Date.parse(w.resets_at || '') - r) < 60000)
    if (fromSuspect) { out.state = 'ready'; out.resets_at = null }
  }
  return out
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
 * Core says 'limited' for a used-up quota and for its own credential cooldown (up to an hour after a
 * failure, with `resets_at` = its retry time), and nothing on the wire tells them apart. Only a full
 * account window proves a quota limit; any other limited row is `paused`. A proven limit shows its own
 * window's reset, not a shorter cooldown's.
 */
function markPaused(row, slug) {
  if (row.state !== 'limited') return row
  if (!isLimited(row.windows, slug)) return { ...row, paused: true }
  return { ...row, resets_at: limitedUntil(row.windows, slug) || row.resets_at }
}

/** One line for a limited row: a proven quota limit, or a pause by Hermes. */
function limitText(acc) {
  if (acc.paused) {
    const retry = fmtRetry(acc.resets_at)
    return `Paused by Hermes${retry ? ` · retry in ${retry}` : ''} (quota limit not confirmed)`
  }
  return `Limit reached${acc.resets_at ? ` · ${fmtReset(acc.resets_at)}` : ''}`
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
    return rows.map(r => markPaused(guardClaudeRow(r, slug), slug))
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
  return rows.map(r => markPaused(guardClaudeRow(r, slug), slug))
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
    default_paused: !!(def && def.paused),
    any_paused: live.some(r => r.paused),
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

const WINDOW_MS = { '5h': 5 * 3_600_000, day: 86_400_000, wk: 7 * 86_400_000, mo: 30 * 86_400_000 }
const PACE_MIN_ELAPSED = 0.15  // earlier than this a single message swings the estimate

/** Pure: will this window last until its reset at the average pace since it started? Compares the share used
 *  with the share of time passed. -> { kind: 'spare' | 'even' | 'out', elapsed (0-100), text }, or null when
 *  there is nothing sound to say (no reset time, unknown length, too early, used up, a doubtful reading). */
function pace(w, now = Date.now()) {
  const length = WINDOW_MS[w?.short || shortLabel(w?.label)], left = Date.parse(w?.resets_at || '') - now
  const used = w?.used_percent === null ? NaN : Number(w?.used_percent)
  if (!length || w.suspect || w.guessed || !Number.isFinite(used) || used >= 100 || !(left > 0) || left > length) return null
  const gone = length - left, elapsed = gone / length
  if (elapsed < PACE_MIN_ELAPSED) return null
  const atReset = Math.max(0, used) / elapsed, mark = elapsed * 100
  if (atReset < 95) return { kind: 'spare', elapsed: mark, text: `~${Math.round(100 - atReset)}% spare at reset` }
  if (atReset <= 102) return { kind: 'even', elapsed: mark, text: 'Just enough until reset' }
  const min = Math.max(1, Math.round((100 - used) * gone / used / 60_000)), h = Math.round(min / 60)
  return { kind: 'out', elapsed: mark, text: `Runs out in ~${min < 60 ? `${min}m` : h < 48 ? `${h}h` : `${Math.round(h / 24)}d`}` }
}

/** Pure: one account's chip: tone, text and tooltip lines. */
function accountModel(acc, family, slug, mode = 'used', hint = CHIP_HINT) {
  const ws = (acc.windows || []).map(w => fixWindow(w, acc.key))
  if (!ws.length) {
    const why = {
      unknown: acc.usage_error || 'no usage data from Hermes yet',
      unavailable: acc.login ? 'signed out or not verifiable — sign in to Claude Code again (claude auth login)' : 'signed out — sign in again with hermes auth add',
      limited: limitText(acc)
    }[acc.state] || acc.state
    return { tone: acc.state === 'unavailable' || acc.state === 'limited' ? 'bad' : 'muted', text: `${acc.name} …`,
      lines: [`${acc.name} (${family})`, why, hint] }
  }
  // Chip text: the windows that stop the whole account ("5h · wk"). Per-model caps (Opus week, Sonnet
  // week, ...) would all read "wk", so they stay in the tooltip and only colour the dot amber when full.
  const acct = ws.filter(w => windowScope(w, slug) === 'account')
  const inText = acct.length ? acct : ws
  const maxUsed = Math.max(...inText.map(w => Number(w.used_percent) || 0))
  const modelFull = ws.some(w => windowScope(w, slug) !== 'account' && Number(w.used_percent) >= 100)
  const text = `${acc.name} ${inText.map(w => `${w.short || shortLabel(w.label)} ${winPct(w, mode)}`).join(' · ')}${modeTail(mode)}`
  const lines = [
    `${acc.name} — ${family}`,
    ...ws.map(w => [`${w.label}: ${winPct(w, mode)} ${mode}`, fmtReset(w.resets_at), pace(w)?.text].filter(Boolean).join(' · ')),
    ws.some(w => w.suspect) ? SUSPECT_NOTE : null,
    acc.state === 'limited' ? limitText(acc) : null,
    // A provider's own login is not a fallback pool: Hermes uses it only in chats on that provider.
    acc.login ? `Used by chats on the ${CLAUDE_CODE} provider` :
    acc.is_default && acc.in_use ? 'Default — Hermes is using this account' : acc.is_default ? 'Default — out for now, Hermes is using a fallback' : acc.in_use ? 'In use as fallback' : null,
    hint
  ]
  let tone = acc.state === 'limited' ? 'bad' : toneForUsed(maxUsed)
  if (tone === 'good' && modelFull) tone = 'warn'
  return { tone, text, lines: lines.filter(Boolean) }
}

function accountChip(acc, family, slug, mode) {
  const { tone, text, lines } = accountModel(acc, family, slug, mode)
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
function nousChipModel(n, options, mode = 'used') {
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
    const gauges = ws.map(w => `${w.short} ${winPct(w, mode)}`).join(' · ')
    const text = `Nous${gauges ? ` ${gauges}${modeTail(mode)}` : ''}${topup ? ` · ${money(topup)}` : ''}`
    const lines = [
      `Nous Portal${plan ? ` (${plan})` : ''} · included usage`,
      ...ws.map(w => `${w.label}: ${winPct(w, mode)} ${mode}${w.resets_at ? ` · ${fmtReset(w.resets_at)}` : w.reset_text ? ` · ${w.reset_text}` : ''}`),
      ...tail
    ]
    return { tone, text, lines }
  }
  const tone = n.depleted ? 'bad' : (typeof n.total_usd === 'number' && n.total_usd < 1) ? 'warn' : 'good'
  return { tone, text: `Nous ${money(n.total_usd)}`, lines: [`Nous Portal${plan ? ` (${plan})` : ''} · credits`, ...tail] }
}

function nousChip(n, options, mode) {
  const model = nousChipModel(n, options, mode)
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
      const retry = fmtRetry(order.default_resets_at)
      out.push({
        id: warnMark(`switched:${key}:${order.default_name}`, order.default_resets_at),
        kind: 'warning', persistent: true, title: `${family}: switched account`,
        message: order.default_paused
          ? `Hermes paused ${order.default_name} for now and moves to ${order.in_use_name}.` +
            (retry ? ` It can try ${order.default_name} again in ${retry}.` : '')
          : `${order.default_name} is out. Hermes moves to ${order.in_use_name}` +
          (order.default_resets_at ? ` and goes back to ${order.default_name} when its limit ${fmtReset(order.default_resets_at)}.` : '.')
      })
      continue
    }
    if (order.all_out) {
      out.push({ id: warnMark(`allout:${key}`, order.default_resets_at), kind: 'error', persistent: true,
        title: order.any_paused ? `${family}: no account available` : `${family}: every account is out`,
        message: order.any_paused
          ? `No ${family} account is available right now. Hermes paused at least one without a confirmed quota limit.`
          : `No ${family} account has usage left. Hermes can't use ${family} until a limit resets.` })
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

// ── phone push alerts (0.6.0): pure helpers ───────────────────────────────────
// GET/POST /alerts hold one entry per Settings card (account key, `nous`, or an Admin-key env name).
// The backend never sees plan windows itself: after each status poll the chips' joined rows are
// POSTed to /alerts/evaluate, which decides and sends in the gateway (contract: PUSH-ALERTS-CONTRACT.md).

const ALERTS_KEY = ['plan-usage-alerts']
const ADMIN_ENVS = ['ANTHROPIC_ADMIN_KEY', 'OPENAI_ADMIN_KEY']
const MAX_ALERT_ROWS = 200
const PAIR_HINT = 'Pair the Hermes Mobile app first'
const ALERT_FIELD = {
  window: { label: 'Alert at', unit: '%', min: 1, max: 98, step: 1,
    hint: 'Sends a phone alert once per window when usage reaches this % (1–98). 99% is built in. Re-arms when the window resets.' },
  credit: { label: 'Alert at ≤ $', unit: '', min: 0, step: 0.01,
    hint: 'Sends a phone alert when the balance is at or below this amount. $0 is built in. Re-arms after a top-up.' },
  budget: { label: 'Monthly budget $', unit: '', min: 0.01, step: 0.01,
    hint: 'Sends a phone alert at 90% and at 100% of this month-to-date (UTC) budget. Re-arms next month.' },
}
const ALERT_WARN_STATES = new Set(['no_phone', 'unreachable'])

/** Pure: does a GET /alerts body have at least one alert switched on? */
function anyAlertOn(resp) {
  if (!resp || resp.supported === false || !resp.alerts || typeof resp.alerts !== 'object') return false
  return Object.values(resp.alerts).some(a => a && a.on === true)
}

/** Pure: the alert kind a card key stands for (`nous` depends on whether Nous reports usage windows). */
function alertKindFor(key, { nousWindows: nw = false } = {}) {
  if (key === 'nous') return nw ? 'window' : 'credit'
  if (ADMIN_ENVS.includes(key)) return 'budget'
  return 'window'
}

/** Pure: the Nous card's kind from the chips' cached rows; the backend's guess when they are not there yet. */
function nousAlertKind(status, options, resp) {
  const n = status?.nous
  if (n && n.ok) return nousWindows(options, n).windows.length || n.usage_window ? 'window' : 'credit'
  const k = resp?.alerts?.nous?.kind
  return k === 'window' || k === 'credit' ? k : 'credit'
}

/** Pure: check a typed threshold. window = whole % 1-98; credit = $ >= 0; budget = $ > 0 (cents). */
function validateAlertValue(kind, raw) {
  const s = String(raw ?? '').trim().replace(/^\$/, '').replace(/%$/, '')
  if (!s) return { ok: false, error: 'Enter a value first' }
  const v = Number(s)
  if (!Number.isFinite(v)) return { ok: false, error: 'Enter a number' }
  if (kind === 'window') {
    if (!Number.isInteger(v) || v < 1 || v > 98) return { ok: false, error: 'Use a whole percent from 1 to 98 (99% is built in)' }
    return { ok: true, value: v }
  }
  const cents = Math.round(v * 100) / 100
  if (kind === 'credit') return cents >= 0 ? { ok: true, value: cents } : { ok: false, error: 'Use an amount of $0 or more' }
  if (kind === 'budget') return cents > 0 ? { ok: true, value: cents } : { ok: false, error: 'Use a budget above $0' }
  return { ok: false, error: 'Unknown alert type' }
}

/**
 * Pure: everything one card's alert control shows.
 * hidden: /alerts failed or is unsupported (older Hermes, no mobile connector) -> render nothing.
 * disabled: no phone paired, so the switch cannot turn on (an alert already on can still be turned off).
 * Absent entries are {on:false, value:null}; the field is prefilled with the last value, else the default.
 * A stored value of another kind (the Nous card's $ on a credit plan vs % on a window plan) is not reused.
 * pending: switched on locally with no valid value yet (a budget has no default): the switch shows on and
 * the field is open, but nothing is saved until a valid value is entered (alertFieldAction).
 */
function alertModel(resp, key, kind, { pending = false, error = null } = {}) {
  if (!resp || typeof resp !== 'object' || resp.supported !== true) return { hidden: true }
  const entry = resp.alerts?.[key] || {}
  const on = entry.on === true
  const sameKind = !entry.kind || entry.kind === kind
  const stored = sameKind && typeof entry.value === 'number' && Number.isFinite(entry.value) ? entry.value : null
  const dflt = resp.defaults?.[kind]
  const prefill = stored ?? (typeof dflt === 'number' && Number.isFinite(dflt) ? dflt : null)
  const paired = resp.paired !== false
  const state = entry.status?.state || (on ? 'armed' : 'off')
  const wait = !on && !!pending && paired
  return {
    hidden: false, on, kind, stored, pending: wait,
    checked: on || wait,
    prefill: prefill === null ? '' : String(prefill),
    showField: on || wait,
    disabled: !paired && !on,
    pairHint: paired ? null : (resp.pair_hint || PAIR_HINT),
    field: ALERT_FIELD[kind] || ALERT_FIELD.window,
    status: on ? (entry.status?.text || (paired ? '' : 'No phone paired'))
      : wait ? (error || (kind === 'budget' ? 'Enter a monthly budget to turn this alert on' : 'Enter a value to turn this alert on')) : '',
    warn: (on && (ALERT_WARN_STATES.has(state) || !paired)) || (wait && !!error),
    canRearm: on && state === 'sent',
  }
}

/** Pure: what flipping the switch does. On with a valid value -> save at once; on without one (no budget
 *  yet) -> open the field locally ('pending', nothing saved); off while pending -> cancel; off -> save off. */
function alertSwitchAction(m, checked, raw) {
  if (checked) return validateAlertValue(m.kind, raw).ok ? { type: 'save', on: true, raw } : { type: 'pending' }
  if (!m.on) return { type: 'cancel' }
  return { type: 'save', on: false, raw }
}

/** Pure: what leaving the field (blur, or Enter which blurs) does. Pending: save once the value is valid,
 *  else show why inline (an empty field just waits). On: save a changed value. */
function alertFieldAction(m, pending, draft) {
  if (pending) {
    const raw = draft ?? m.prefill
    const v = validateAlertValue(m.kind, raw)
    if (v.ok) return { type: 'save', on: true, raw }
    return String(raw ?? '').trim() ? { type: 'invalid', message: v.error } : { type: 'none' }
  }
  if (m.on && draft !== null && draft !== m.prefill) return { type: 'save', on: true, raw: draft }
  return { type: 'none' }
}

/** Pure: a plan window's alert label (5h / weekly / monthly / daily, plus the model for per-model caps). */
function alertWindowLabel(w, slug) {
  const low = String(w?.label || '').toLowerCase()
  const base = /session|5h|5-hour|hour/.test(low) ? '5h' : /week/.test(low) ? 'weekly'
    : /month/.test(low) ? 'monthly' : /day|daily/.test(low) ? 'daily' : null
  if (!base) return null
  const scope = w?.scope === 'top_tier' ? 'model' : windowScope(w, slug)
  if (scope === 'account' || scope === 'all') return base
  const model = low.replace(/\b(current|weekly|week|monthly|month|daily|day|limits?|usage|models?|all)\b|[()]/g, ' ')
    .replace(/\s+/g, ' ').trim()
  return model ? `${base} ${model}` : base
}

/** Pure: windows -> contract shape, one per label (the higher reading wins when two map together). */
function alertWindows(windows, slug, accountKey, fetchedAt) {
  const byLabel = new Map()
  for (const raw of windows || []) {
    const w = fixWindow(raw, accountKey)
    const label = alertWindowLabel(w, slug)
    const used = Number(w.raw_used ?? w.used_percent)  // core's value: the backend applies the 100% guard
    if (!label || !Number.isFinite(used)) continue
    const prev = byLabel.get(label)
    if (prev && prev.used_pct >= used) continue
    byLabel.set(label, { label, used_pct: used, reset_at: w.resets_at || null, fetched_at: w.fetched_at || fetchedAt || null })
  }
  return [...byLabel.values()]
}

/**
 * Pure: the POST /alerts/evaluate rows, built from what the status bar already joined. Only keys whose
 * alert is on are sent (the backend ignores the rest anyway). `fetchedAt` = when model.options answered.
 */
function alertRows({ views = {}, status = null, options = null, alerts = null, fetchedAt = null } = {}) {
  if (!anyAlertOn(alerts)) return []
  const on = new Set(Object.entries(alerts.alerts).filter(([, a]) => a && a.on === true).map(([k]) => k))
  const rows = []
  for (const sec of POOL_SECTIONS) {
    for (const acc of views[sec]?.accounts || []) {
      if (!on.has(acc.key) || acc.duplicate || acc.api_key) continue
      const windows = alertWindows(acc.windows, SLUG[sec], acc.key, acc.fetched_at || fetchedAt)
      if (windows.length) rows.push({ key: acc.key, kind: 'window', name: acc.name, windows })
    }
  }
  const n = status?.nous
  if (on.has('nous') && n && n.ok) {
    const nw = nousWindows(options, n)
    if (nw.windows.length) {
      const fromPlan = !!providerRow(options, 'nous')?.plan_usage?.gauges?.length
      const windows = alertWindows(nw.windows, 'nous', 'nous', fromPlan ? fetchedAt : (n.fetched_at || fetchedAt))
      if (windows.length) rows.push({ key: 'nous', kind: 'window', name: 'Nous Portal', windows })
    } else if (typeof n.total_usd === 'number' && Number.isFinite(n.total_usd)) {
      rows.push({ key: 'nous', kind: 'credit', name: 'Nous Portal', balance_usd: n.total_usd, fetched_at: n.fetched_at || fetchedAt || null })
    }
  }
  for (const k of status?.api?.keys || []) {
    if (!k || !k.ok || !on.has(k.env) || typeof k.month_to_date_usd !== 'number' || !Number.isFinite(k.month_to_date_usd)) continue
    rows.push({ key: k.env, kind: 'budget', name: k.name || k.env, spend_usd: k.month_to_date_usd,
      period_start: k.period_start || null, fetched_at: k.fetched_at || fetchedAt || null })
  }
  return rows.slice(0, MAX_ALERT_ROWS)
}

/** Fire-and-forget POST /alerts/evaluate; only when an alert is on and there is something to read.
 *  Never throws and never rejects (the chips must not break). Returns the request promise or null. */
function evaluateAlerts(rest, alerts, rows) {
  if (typeof rest !== 'function' || !anyAlertOn(alerts) || !Array.isArray(rows) || !rows.length) return null
  try {
    return Promise.resolve(rest('/alerts/evaluate', { method: 'POST', body: { rows: rows.slice(0, MAX_ALERT_ROWS) } })).catch(() => null)
  } catch { return null }
}

/** Save one card's alert at once (not via the Save bar). -> {ok:true, resp} or {ok:false, error, message}.
 *  Turning off keeps the last good value (the typed one when valid, else the stored one). The Nous card
 *  also sends the kind it shows (window % or credit $), so the backend stores and compares the right one. */
async function saveAlert(rest, { key, kind, on, raw, fallback = null }) {
  const v = validateAlertValue(kind, raw)
  if (on && !v.ok) return { ok: false, error: 'invalid', message: v.error }
  const value = v.ok ? v.value : fallback
  const body = { key, on: !!on, value }
  if (key === 'nous' && (kind === 'window' || kind === 'credit')) body.kind = kind
  try {
    const res = await rest('/alerts', { method: 'POST', body })
    if (!res || typeof res !== 'object') return { ok: false, error: 'invalid', message: 'No answer from the Plan Usage backend' }
    if (res.ok === false) return { ok: false, error: res.error || 'error', message: res.message || res.error || 'Could not save the alert' }
    return { ok: true, resp: res }
  } catch (e) {
    return { ok: false, error: 'error', message: `Could not save the alert: ${e?.message || e}` }
  }
}

/** Re-arm one card now (POST /alerts/rearm): forget what was sent so every level can alert again.
 *  -> {ok:true, resp} or {ok:false, error, message}. */
async function rearmAlert(rest, key) {
  try {
    const res = await rest('/alerts/rearm', { method: 'POST', body: { key } })
    if (!res || typeof res !== 'object') return { ok: false, error: 'invalid', message: 'No answer from the Plan Usage backend' }
    if (res.ok === false) return { ok: false, error: res.error || 'error', message: res.message || res.error || 'Could not re-arm the alert' }
    return { ok: true, resp: res }
  } catch (e) {
    return { ok: false, error: 'error', message: `Could not re-arm the alert: ${e?.message || e}` }
  }
}

const REARM_TIP = 'Re-arm now: forget the alerts already sent in this window, so they can fire again. If usage is still past a level, the next reading alerts again.'

/** The alerts config (shared cache with the Settings page); an older backend without /alerts just errors once. */
function useAlertsQuery(profile, extra = {}) {
  return useQuery({ queryKey: scoped(ALERTS_KEY, profile), queryFn: () => _rest('/alerts'), retry: false, refetchOnWindowFocus: false, ...extra })
}

/** After each successful status poll (and when model.options first answers), hand the shown rows to
 *  POST /alerts/evaluate, only when an alert is on. Fire-and-forget: never touches the chips. */
function usePushAlertEvaluate(profile, views, data, options, statusUpdatedAt, usageUpdatedAt) {
  const { data: alerts, error } = useAlertsQuery(profile, { staleTime: 60_000, enabled: !!data })
  const hasOptions = !!options
  useEffect(() => {
    if (!data || !statusUpdatedAt || error || !anyAlertOn(alerts)) return
    try {
      const fetchedAt = usageUpdatedAt ? msToIso(usageUpdatedAt) : null
      evaluateAlerts(_rest, alerts, alertRows({ views, status: data, options, alerts, fetchedAt }))
    } catch { /* alerts must never break the chips */ }
  }, [statusUpdatedAt, hasOptions, alerts])  // views is derived from data + options
}

let _usageRetries = 0

// ── compact layouts (1.0.0): one chip per provider, or one for the open chat ──
// Hermes does not tell a plugin which pool account a chat is on. With the default fill_first strategy every
// message starts from the first usable account in pool order, so that account is shown; with any other
// strategy the chip names the provider only and claims no account.

const LAYOUTS = ['all', 'provider', 'chat']
const COMPACT_HINT = 'Click for all accounts · right-click for settings'
const shortFamily = key => FAMILY[key].split(' /')[0]
const isShown = a => a.enabled && !a.duplicate && !a.api_key

/** Pure: the provider an unsent chat will use, from its model name. Null when several serve it: Desktop does
 *  not tell a plugin which one was picked, and the default provider would often be the wrong account. */
function providerForModel(options, model) {
  if (!model) return options?.provider || null
  const hits = (options?.providers || []).filter(p => (p?.models || []).includes(model))
  return hits.length === 1 ? hits[0].slug : null
}

/** Pure: the focused chat's provider. An existing chat waits for its own answer: guessing from the model
 *  while it loads could show the previous chat's account. Only a chat with no session yet is matched by model. */
function chatRoute({ sessionId = '', storedId = '', answer = null, heard = null, failed = false, options = null, model = '' } = {}) {
  const named = slug => ({ slug, name: providerRow(options, slug)?.name || slug })
  if (sessionId) {
    if (heard && (heard.picked || !answer?.provider || heard.at >= (answer.at || 0))) return named(heard.provider)
    if (answer?.provider) return named(answer.provider)
    return failed ? { unknown: true } : { loading: true }
  }
  // A saved chat that is still opening (or failed to) has no live id, and the model shown is the last chat's.
  if (storedId || !options) return { loading: true }
  const slug = providerForModel(options, model)
  return slug ? named(slug) : { unknown: true, draft: true }
}

/** Pure: one provider's compact chip. */
function providerChipModel(view, key, mode) {
  const short = shortFamily(key)
  if (!view.ok) return { tone: 'bad', text: `${short} !`, lines: [FAMILY[key], view.error] }
  const live = view.accounts.filter(a => !a.dead && !a.duplicate)
  if (!live.length) return { tone: 'muted', text: `${short} · no account`, lines: [FAMILY[key], 'No signed-in account in Hermes', COMPACT_HINT] }
  const order = view.order
  if (live.length > 1 && order.strategy !== 'fill_first') {
    return { tone: order.all_out ? 'bad' : 'muted', text: `${short} · ${live.length} accounts`,
      lines: [FAMILY[key], `Hermes spreads work across these accounts (${order.strategy}), so no single one is current`, COMPACT_HINT] }
  }
  if (live.length > 1 && order.all_out) {
    return { tone: 'bad', text: `${short} · ${order.any_paused ? 'none available' : 'all out'}`,
      lines: [FAMILY[key], ...live.filter(a => !a.api_key).map(a => `${a.name}: ${limitText(a)}`), COMPACT_HINT] }
  }
  const acc = live.find(a => a.in_use) || live[0]
  if (acc.api_key) return { tone: 'muted', text: `${acc.name} · API key`, lines: [`${acc.name} — ${FAMILY[key]}`, 'An API key has no plan limits', COMPACT_HINT] }
  return accountModel(acc, FAMILY[key], SLUG[key], mode, COMPACT_HINT)
}

/** Pure: the open chat's chip. */
function chatChipModel(route, { views = {}, data = null, options = null, mode = 'used' } = {}) {
  if (route.loading) return { tone: 'muted', text: 'Plan …', lines: ['Checking which provider this chat uses', COMPACT_HINT] }
  if (route.unknown) return { tone: 'muted', text: 'Plan usage', lines: [route.draft ? 'Several providers offer this model. The account shows once the chat starts.' : 'Hermes did not say which provider this chat uses', COMPACT_HINT] }
  const key = POOL_SECTIONS.find(k => SLUG[k] === route.slug)
  const off = title => ({ tone: 'muted', text: `${title} · hidden`, lines: [title, 'Switched off in Plan Usage settings', COMPACT_HINT] })
  if (key) return views[key] ? providerChipModel(views[key], key, mode) : off(shortFamily(key))
  if (route.slug === 'nous') {
    if (!data?.nous) return off('Nous')
    const m = nousChipModel(data.nous, options, mode)
    return m ? { ...m, lines: [...m.lines, COMPACT_HINT] } : { tone: 'muted', text: 'Nous · no plan data', lines: ['Nous Portal', 'Not signed in', COMPACT_HINT] }
  }
  return { tone: 'muted', text: `${route.name} · no plan limits`, lines: [route.name, 'Plan Usage has no plan limits for this provider', COMPACT_HINT] }
}

/** Pure: what one account row says under its name. */
function accountStateText(a, single) {
  if (a.dead || a.state === 'unavailable') return 'Signed out'
  if (a.state === 'limited') return limitText(a)
  if (single && a.in_use) return a.is_default || a.login ? 'In use' : 'In use as fallback'
  return single && a.is_default ? 'Default' : ''
}

/** Pure: the popover's groups, accounts in Hermes's fallback order. */
function panelModel(views, mode) {
  const out = []
  for (const key of POOL_SECTIONS) {
    const v = views[key]
    if (!v) continue
    if (!v.ok) { out.push({ key, title: FAMILY[key], error: v.error || 'unavailable', rows: [] }); continue }
    const shown = v.accounts.filter(isShown)
    if (!shown.length) continue
    const movable = v.accounts.filter(a => !a.dead && !a.duplicate && !a.login)
    const single = v.order.strategy === 'fill_first' || movable.length < 2
    out.push({ key, title: FAMILY[key], error: null, note: single ? null : `Hermes spreads work across these accounts (${v.order.strategy})`,
      rows: shown.map(a => {
        const ws = (a.windows || []).map(w => fixWindow(w, a.key))
        const acct = ws.filter(w => windowScope(w, SLUG[key]) === 'account')
        const main = acct.length ? acct : ws
        const fill = w => Math.max(0, Math.min(100, Number(w.used_percent) || 0))
        return {
          key: a.key, name: a.name, in_use: single && !!a.in_use && a.state !== 'limited' && a.state !== 'unavailable',
          state: accountStateText(a, single),
          star: single && movable.length > 1 && !a.login && !a.dead ? (a.is_default ? 'on' : 'off') : null,
          empty: !ws.length && a.state === 'unknown' ? (a.usage_error || 'No usage data yet') : null,
          windows: main.map(w => ({ pace: pace(w), label: w.label, short: w.short || shortLabel(w.label), pct: winPct(w, mode), reset: fmtReset(w.resets_at),
            width: mode === 'remaining' ? 100 - fill(w) : fill(w), tone: toneForUsed(fill(w)) })),
          extra: [...ws.filter(w => !main.includes(w)).map(w => `${w.label} ${winPct(w, mode)} ${mode}`), ...(ws.some(w => w.suspect) ? ['? = most likely 1% used (Hermes bug)'] : [])],
        }
      }) })
  }
  return out
}

/** The star (Settings page and popover): move an account to the top of Hermes's pool. -> {ok, message} */
async function setDefaultAccount(acc, name, family) {
  let kind = 'success', message, ok = false
  try {
    const res = await _rest('/default', { method: 'POST', body: { key: acc.key } })
    await queryClient.invalidateQueries({ queryKey: CONFIG_KEY })
    await queryClient.invalidateQueries({ queryKey: STATUS_KEY })
    queryClient.invalidateQueries({ queryKey: USAGE_KEY })  // same-label accounts are matched by order
    ok = !!res?.ok
    // ok:false with a note = Hermes kept another account first (its own ordering rules).
    kind = ok ? (res.note ? 'warning' : 'success') : res?.note ? 'warning' : 'error'
    message = ok ? res.note || `${name} is now the default ${family} account` : res?.note || res?.error || 'Could not set default'
  } catch (e) {
    kind = 'error'
    message = `${e?.message || e}`
  }
  return { ok, kind, message }
}

/** Where even use would stand now, on the same scale as the bar beside it. */
const paceMark = (p, mode) => Math.round(mode === 'remaining' ? 100 - p.elapsed : p.elapsed)

const SWITCH_NOTE = 'Open chats move to it on their next message. That message may use more quota if the provider has to read the whole chat again.'

function AccountsPanel({ views, mode, updatedAt, onClose }) {
  const [busy, setBusy] = useState(null)
  const [note, setNote] = useState(null)
  const groups = panelModel(views, mode)
  async function star(row, title) {
    setBusy(row.key)
    const res = await setDefaultAccount(row, row.name, title)
    setNote(res.ok ? `${res.message}. ${SWITCH_NOTE}` : res.message)
    setBusy(null)
  }
  // One button for both states, never `disabled`: replacing or disabling it would drop keyboard focus.
  const starEl = (row, title) => {
    if (!row.star) return jsx('span', { className: 'pu-pop-star' })
    const on = row.star === 'on'
    return jsx('button', { type: 'button', className: cn('pu-pop-star', on && 'pu-pop-star-on'), 'aria-pressed': on, 'aria-disabled': on || busy !== null,
      title: on ? 'Default account' : 'Use this account first', 'aria-label': on ? `${row.name} is the default` : `Make ${row.name} the default`,
      onClick: () => { if (!on && busy === null) star(row, title) }, children: jsx(Codicon, { name: on ? 'star-full' : 'star-empty' }) })
  }
  return jsxs('div', { className: 'pu-pop-body', children: [
    jsxs('div', { className: 'pu-pop-head', children: [
      jsxs('div', { children: [jsx('b', { children: 'Plan usage' }), jsx('span', { className: 'pu-pop-sub', children: ` % ${mode}${updatedAt ? ` · updated ${fmtWhen(updatedAt)}` : ''}` })] }),
      jsx('button', { type: 'button', className: 'pu-pop-act', title: 'Refresh (at most every 30 seconds)', 'aria-label': 'Refresh', onClick: refreshNow, children: jsx(Codicon, { name: 'refresh' }) }),
      jsx('button', { type: 'button', className: 'pu-pop-act', title: 'Settings', 'aria-label': 'Plan Usage settings', onClick: e => { onClose?.(); openSettings(e) }, children: jsx(Codicon, { name: 'settings-gear' }) }),
    ] }),
    jsx('div', { className: 'pu-pop-list', children: groups.length ? groups.map(g => jsxs('section', { 'aria-label': g.title, children: [
      jsx('div', { className: 'pu-pop-group', children: g.title }),
      g.error ? jsx('div', { className: 'pu-pop-sub', children: g.error }) : null,
      g.note ? jsx('div', { className: 'pu-pop-sub', children: g.note }) : null,
      ...g.rows.map(r => jsxs('div', { className: cn('pu-pop-row', !g.rows.some(x => x.star) && 'pu-pop-nostar', r.in_use && 'pu-pop-use'), children: [
        g.rows.some(x => x.star) ? starEl(r, g.title) : null,
        jsxs('div', { className: 'pu-pop-who', children: [
          jsx('div', { className: 'pu-pop-name', title: r.name, children: r.name }),
          r.state ? jsx('div', { className: 'pu-pop-sub', children: r.state }) : null,
          ...r.extra.map((x, i) => jsx('div', { className: 'pu-pop-sub', children: x }, i)),
        ] }),
        r.empty ? jsx('div', { className: 'pu-pop-sub', children: r.empty }) : jsx('div', { className: 'pu-pop-wins', children: r.windows.map(w => jsxs('div', { className: 'pu-pop-win',
          title: `${w.label}: ${w.pct} ${mode}${w.pace ? `. The line marks even use: ${paceMark(w.pace, mode)}% ${mode} by now` : ''}`, children: [
          jsxs('div', { children: [w.short, ' ', jsx('b', { children: w.pct })] }),
          jsx('div', { className: 'pu-pop-bar', children: jsx('i', { className: w.tone === 'bad' ? 'pu-pop-bad' : w.tone === 'warn' ? 'pu-pop-warn' : 'pu-pop-good', style: { width: `${w.width}%` } }) }),
          w.pace ? jsx('div', { className: 'pu-pop-mark', 'aria-hidden': 'true', style: { left: `${paceMark(w.pace, mode)}%` } }) : null,
          jsx('div', { className: 'pu-pop-sub', children: w.reset }),
          w.pace ? jsx('div', { className: cn('pu-pop-sub', w.pace.kind === 'out' && 'pu-pop-late'), children: w.pace.text.replace(/ (at|until) reset$/, '') }) : null,  // the reset time is the line above
        ] }, w.label)) }),
      ] }, r.key)),
    ] }, g.key)) : jsx('div', { className: 'pu-pop-sub', children: 'No plan accounts to show. Add one with hermes auth add, or switch one on in Settings.' }) }),
    note ? jsx('div', { className: 'pu-pop-note', role: 'status', children: note }) : null,
  ] })
}

/** A compact chip: click opens every account, right-click opens Settings. */
function PanelChip({ model, panel }) {
  const [open, setOpen] = useState(false)
  return jsxs(Popover, { open, onOpenChange: setOpen, children: [
    jsx(Tip, { label: tipLines(model.lines), disabled: open, children: jsx(PopoverTrigger, { asChild: true, children: jsxs('button', {
      type: 'button', className: CHIP, onContextMenu: openSettings, 'aria-label': `${model.text}. Show all accounts`,
      children: [jsx(StatusDot, { tone: model.tone }), jsx('span', { children: model.text })] }) }) }),
    jsx(PopoverContent, { side: 'top', align: 'end', className: 'pu-pop', 'aria-label': 'Plan usage accounts', children: jsx(AccountsPanel, { ...panel, onClose: () => setOpen(false) }) }),
  ] })
}

const hostHook = name => {
  const atom = () => { const a = host.state?.[name]; return a && typeof a.get === 'function' && typeof a.listen === 'function' ? a : NO_PROFILE }
  const listen = cb => atom().listen(cb), read = () => String(atom().get() ?? '')
  return () => useSyncExternalStore(listen, read)
}
const useFocusedSession = hostHook('focusedSessionId')
const useFocusedStored = hostHook('focusedStoredSessionId')
const useChatModel = hostHook('model')
const useBusy = hostHook('busy')

// What the gateway announced about each chat's provider. Asking alone is not enough: right after a model pick
// session.info still answers from the chat's old agent, which is only rebuilt when the next turn runs.
let _hearing = false       // only the Current chat layout listens
const _heard = new Map()  // session id -> { provider, at, picked, profile, connection }
const _heardListeners = new Set()

/** One gateway event (session.updated, session.info, message.complete). A committed pick wins until a turn has
 *  finished on it; from then on the newest of announcement and answer counts. */
function hearChat(event, now = Date.now()) {
  const p = event?.payload || {}, id = String(event?.session_id || p.session_id || ''), prev = _heard.get(id)
  if (!id) return
  let next = null
  if (event.type === 'message.complete') next = prev?.picked ? { ...prev, picked: false, at: now } : null
  else if (typeof p.provider === 'string' && p.provider) {
    if (event.type === 'session.updated') next = p.operation === 'model' ? { provider: p.provider, at: now, picked: true } : null
    else if (event.type === 'session.info' && !prev?.picked) next = { provider: p.provider, at: now, picked: false }
  }
  if (!next) return
  _heard.delete(id)
  _heard.set(id, { ...next, profile: event.profile || prev?.profile || '', connection: event.connectionId || prev?.connection || '' })
  if (_heard.size > 200) _heard.delete(_heard.keys().next().value)
  for (const cb of _heardListeners) cb()
}

/** The announcement for this chat, unless it names another profile or connection: ids are only unique within one. */
function heardFor(id, profile = '', connection = '') {
  const r = _heard.get(id)
  if (!r || (r.profile && profile && r.profile !== profile) || (r.connection && connection && r.connection !== connection)) return null
  return r
}

const listenHeard = cb => { _heardListeners.add(cb); return () => _heardListeners.delete(cb) }
const CHAT_EVENTS = ['session.updated', 'session.info', 'message.complete']

/** The focused chat's provider: announced by the gateway, and asked for when the chat, its model or its turn changes. */
function useChatRoute(on, profile, options, pollSeconds) {
  const sessionId = useFocusedSession(), model = useChatModel(), busy = useBusy()
  const storedId = useFocusedStored()
  const heard = useSyncExternalStore(listenHeard, () => heardFor(sessionId, profile, String(host.state?.focusedSessionOwner?.get?.()?.connectionId || '')))
  useEffect(() => { _hearing = on; if (!on) _heard.clear(); return () => { _hearing = false } }, [on])
  const { data: answer, error } = useQuery({
    queryKey: [...CHAT_KEY, profile, sessionId, model],
    queryFn: async () => {
      const at = Date.now()  // when it was asked: an announcement made meanwhile is newer
      if (!onOwnConnection()) throw new Error('the open chat is on another Hermes connection')
      const r = await host.request('session.info', { session_id: sessionId })
      const provider = typeof r?.provider === 'string' && r.provider !== 'auto' ? r.provider : ''
      return { at, provider }
    },
    enabled: on && !!sessionId, retry: false, refetchInterval: pollSeconds * 1000, refetchOnWindowFocus: false, staleTime: 20_000
  })
  // A finished turn may have moved the chat to a fallback provider.
  useEffect(() => { if (on && sessionId && busy === 'false') queryClient.invalidateQueries({ queryKey: [...CHAT_KEY, profile, sessionId] }) }, [busy])
  return chatRoute({ sessionId, storedId, answer, heard, failed: !!error || (!!answer && !answer.provider), options, model })
}

function StatusGroup() {
  const profile = useProfile()
  const { data, error, dataUpdatedAt: statusUpdatedAt } = useQuery({ queryKey: scoped(STATUS_KEY, profile), queryFn: () => _rest('/status'), refetchInterval: pollMs, staleTime: 20_000 })
  const wantsUsage = !!(data && (data.claude || data.codex || data.claude_code || data.nous))
  const pollSeconds = Math.max(60, Number(data?.poll_seconds) || 120)
  const [waiting, setWaiting] = useState(false)
  const { data: options, isFetched, error: usageError, dataUpdatedAt } = useQuery({
    queryKey: scoped(USAGE_KEY, profile),
    queryFn: () => fetchOptions(profile),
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
  usePushAlertEvaluate(profile, views, data, options, statusUpdatedAt, dataUpdatedAt)
  const layout = LAYOUTS.includes(data?.layout) ? data.layout : 'all'
  const mode = numbersMode(data)
  const route = useChatRoute(layout === 'chat', profile, options, pollSeconds)
  if (error && !data) {
    return jsx(Chip, { tone: 'muted', text: 'Plan usage off', tip: tipLines(['Plan Usage backend not reachable',
      'Enable it with: hermes plugins enable plan-usage, then restart Hermes']) })
  }
  if (!data) return null
  const usageMsg = usageError && !options ? `Hermes did not answer the usage request (${usageError?.message || usageError})` : null
  const chips = []
  // API-key rows (e.g. env:ANTHROPIC_API_KEY) never have plan windows: no chip, but they still
  // count for the default / fallback order above.
  if (usageMsg) for (const v of Object.values(views)) for (const a of v?.accounts || []) if (a.state === 'unknown') a.usage_error = usageMsg
  const panel = { views, mode, updatedAt: dataUpdatedAt ? msToIso(dataUpdatedAt) : null }
  // On a Nous chat the chat chip IS the Nous chip.
  if (data.nous && !(layout === 'chat' && route.slug === 'nous')) {
    const chip = nousChip(data.nous, options, mode)
    if (chip) chips.push(chip)
  }
  if (layout === 'chat') chips.push(jsx(PanelChip, { key: 'chat', model: chatChipModel(route, { views, data, options, mode }), panel }))
  for (const key of layout === 'chat' ? [] : POOL_SECTIONS) {
    const view = views[key]
    if (!view) continue
    if (layout === 'provider') {
      if (!view.ok || view.accounts.some(isShown)) chips.push(jsx(PanelChip, { key, model: providerChipModel(view, key, mode), panel }))
      continue
    }
    if (!view.ok) chips.push(jsx(Chip, { key: `${key}-err`, tone: 'bad', text: `${shortFamily(key)} !`, tip: tipLines([FAMILY[key], view.error]) }))
    chips.push(...view.accounts.filter(isShown).map(a => accountChip(a, FAMILY[key], SLUG[key], mode)))
  }
  if (data.api) chips.push(...(data.api.keys || []).map(apiChip))
  return jsx(Fragment, { children: chips })
}

// ── settings page styles (one scoped sheet, copied from reduce-token-usage with a pu- prefix) ──

const STYLE_ID = 'pu-styles'
const CSS = `
.pu-root{container:pu/inline-size;color:var(--ui-text-primary);
  --pu-warn:var(--ui-status-warning,var(--ui-yellow));
  --pu-glow:0 0 0 1px color-mix(in srgb,var(--ui-accent) 25%,transparent),0 20px 60px -20px color-mix(in srgb,var(--ui-accent) 55%,transparent);
  --pu-glow-sm:0 6px 20px color-mix(in srgb,var(--ui-accent) 40%,transparent);
  --pu-tint-a:color-mix(in srgb,var(--ui-accent) 32%,transparent);
  --pu-tint-b:color-mix(in srgb,var(--ui-blue) 16%,transparent);
  --pu-blur:10px;--pu-blur-sm:5px}
:root:not(.dark) .pu-root{
  --pu-glow:0 0 0 1px color-mix(in srgb,var(--ui-accent) 18%,transparent),0 10px 28px -18px color-mix(in srgb,var(--ui-accent) 35%,transparent);
  --pu-glow-sm:0 2px 8px color-mix(in srgb,var(--ui-accent) 22%,transparent);
  --pu-tint-a:color-mix(in srgb,var(--ui-accent) 13%,transparent);
  --pu-tint-b:color-mix(in srgb,var(--ui-blue) 7%,transparent);
  --pu-blur:3px;--pu-blur-sm:2px}
.pu-caption{font-size:12px;color:var(--ui-text-tertiary)}
.pu-code{font-family:var(--font-mono,monospace);font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.pu-empty{font-size:12.5px;color:var(--ui-text-tertiary);padding:10px 0}

.pu-head{display:grid;gap:10px;margin-bottom:20px}
.pu-title{margin:0;font-size:34px;font-weight:700;line-height:1.05;letter-spacing:.02em;text-transform:uppercase;
  background:linear-gradient(90deg,var(--ui-text-primary),color-mix(in srgb,var(--ui-accent) 75%,var(--ui-text-primary)) 60%,color-mix(in srgb,var(--ui-blue) 70%,var(--ui-text-primary)));
  -webkit-background-clip:text;background-clip:text;color:transparent}
.pu-toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.pu-chips{display:inline-flex;gap:4px;padding:4px;border-radius:999px;background:color-mix(in srgb,var(--ui-base) 4%,transparent);border:1px solid var(--ui-stroke-tertiary)}
.pu-chips-wrap{flex-wrap:wrap;max-width:100%;border-radius:16px;margin-top:14px}
.pu-chip{border:0;background:none;padding:5px 14px;border-radius:999px;font:inherit;font-size:12.5px;font-weight:600;color:var(--ui-text-tertiary);cursor:pointer;transition:background .15s,color .15s,box-shadow .15s}
.pu-chips-wrap .pu-chip{max-width:16rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pu-chip:hover{color:var(--ui-text-primary)}
.pu-chip[aria-pressed=true]{background:color-mix(in srgb,var(--ui-accent) 24%,transparent);color:var(--ui-text-primary);box-shadow:inset 0 0 0 1px color-mix(in srgb,var(--ui-accent) 55%,transparent),var(--pu-glow-sm)}
.pu-chip:focus-visible{outline:2px solid var(--ui-accent);outline-offset:2px}

.pu-hero{position:relative;overflow:hidden;border-radius:20px;padding:24px 26px 14px;box-shadow:var(--pu-glow);
  border:1px solid color-mix(in srgb,var(--ui-accent) 22%,var(--ui-stroke-secondary));
  background:radial-gradient(120% 140% at 0% 0%,var(--pu-tint-a),transparent 55%),radial-gradient(90% 120% at 100% 100%,var(--pu-tint-b),transparent 60%),var(--ui-bg-card)}
.pu-hero::after{content:"";position:absolute;inset:0;pointer-events:none;
  background-image:linear-gradient(color-mix(in srgb,var(--ui-base) 4%,transparent) 1px,transparent 1px),linear-gradient(90deg,color-mix(in srgb,var(--ui-base) 4%,transparent) 1px,transparent 1px);
  background-size:28px 28px;-webkit-mask-image:linear-gradient(180deg,var(--ui-base),transparent 80%);mask-image:linear-gradient(180deg,var(--ui-base),transparent 80%)}
.pu-hero>*{position:relative;z-index:1}
.pu-hero-top{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:20px}
.pu-eyebrow{font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-weight:700;color:color-mix(in srgb,var(--ui-accent) 70%,var(--ui-text-primary))}
.pu-stat{font-size:12px;color:var(--ui-text-tertiary)}
.pu-stat b{display:block;font-size:22px;font-weight:600;color:var(--ui-text-primary);font-variant-numeric:tabular-nums}
.pu-stat small{font-size:11px}
.pu-chart{margin-top:12px}
.pu-legend{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:11.5px;color:var(--ui-text-tertiary);margin-bottom:4px}
.pu-legend span::before{content:"";display:inline-block;width:8px;height:8px;border-radius:2px;margin-right:6px;background:var(--pu-c)}
.pu-legend-line{--pu-c:var(--ui-accent)}.pu-legend-bar{--pu-c:color-mix(in srgb,var(--ui-text-tertiary) 45%,transparent)}
.pu-plot{position:relative}
.pu-plot svg{display:block;width:100%;height:150px;overflow:visible}
.pu-axis{stroke:var(--ui-stroke-tertiary)}
.pu-bar{fill:url(#pu-grad-bar)}
.pu-bar-hover{fill:color-mix(in srgb,var(--ui-text-tertiary) 60%,transparent)}
.pu-stop-bar-a{stop-color:var(--ui-text-tertiary);stop-opacity:.38}.pu-stop-bar-b{stop-color:var(--ui-text-tertiary);stop-opacity:.08}
.pu-stop-area-a{stop-color:var(--ui-accent);stop-opacity:.42}.pu-stop-area-b{stop-color:var(--ui-accent);stop-opacity:0}
.pu-area{fill:url(#pu-grad-area)}
.pu-line{fill:none;stroke:var(--ui-accent);stroke-width:2;filter:drop-shadow(0 0 var(--pu-blur-sm) color-mix(in srgb,var(--ui-accent) 70%,transparent))}
.pu-hit{fill:transparent;cursor:crosshair;outline:none}
.pu-hit:focus-visible{fill:color-mix(in srgb,var(--ui-accent) 18%,transparent)}
.pu-dot{position:absolute;width:9px;height:9px;border-radius:50%;background:var(--ui-bg-card);border:2px solid var(--ui-accent);transform:translate(-50%,-50%);pointer-events:none;box-shadow:0 0 var(--pu-blur) color-mix(in srgb,var(--ui-accent) 60%,transparent)}
.pu-days{display:grid;margin-top:4px;font-size:10px;text-align:center;color:var(--ui-text-quaternary);font-variant-numeric:tabular-nums}
.pu-days span{overflow:visible;white-space:nowrap}
.pu-tip{position:absolute;top:0;z-index:5;pointer-events:none;transform:translate(-50%,0);white-space:nowrap;font-size:12px;color:var(--ui-text-secondary);
  background:var(--ui-bg-elevated);border:1px solid var(--ui-stroke-secondary);border-radius:8px;padding:6px 9px;box-shadow:0 8px 24px color-mix(in srgb,var(--ui-base) 16%,transparent)}
.pu-tip-start{transform:translate(0,0)}.pu-tip-end{transform:translate(-100%,0)}

.pu-h2{font-size:18px;font-weight:600;letter-spacing:.04em;text-transform:uppercase;color:var(--ui-text-secondary);margin:30px 0 4px}
.pu-note{font-size:12px;color:var(--ui-text-tertiary);margin:0 0 12px}
.pu-chips-wrap+.pu-note{margin-top:12px}
.pu-two{display:grid;grid-template-columns:minmax(0,1.2fr) minmax(0,1fr);gap:14px}
.pu-panel{border-radius:18px;padding:6px 18px;border:1px solid var(--ui-stroke-tertiary);background:color-mix(in srgb,var(--ui-base) 2.5%,var(--ui-bg-card))}
.pu-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 12px;align-items:baseline;padding:9px 0;border-bottom:1px solid var(--ui-stroke-tertiary)}
.pu-row:last-child{border-bottom:0}
.pu-row-meta{font-size:12.5px;color:var(--ui-text-secondary);text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.pu-row-note{grid-column:1/-1;font-size:12px;color:var(--ui-text-tertiary)}
.pu-track{grid-column:1/-1;height:5px;border-radius:3px;overflow:hidden;background:color-mix(in srgb,var(--ui-base) 6%,transparent)}
.pu-track b{--pu-c:var(--ui-accent);display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,var(--ui-accent),var(--ui-blue));box-shadow:0 0 var(--pu-blur) color-mix(in srgb,var(--pu-c) 55%,transparent)}
.pu-statgrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(9.5rem,1fr));gap:12px 20px;padding:12px 0}
.pu-statgrid .pu-stat b{font-size:18px}

.pu-intro{margin:0 0 14px;font-size:12.5px;color:var(--ui-text-tertiary)}
.pu-tiles{display:grid;gap:14px}
.pu-tile{border-radius:18px;padding:20px;border:1px solid var(--ui-stroke-secondary);background:linear-gradient(180deg,color-mix(in srgb,var(--ui-base) 4%,var(--ui-bg-card)),var(--ui-bg-card))}
.pu-tile-h{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:20px;align-items:start}
.pu-tile-title{margin:0 0 6px;font-size:19px;font-weight:600;letter-spacing:.03em;text-transform:uppercase}
.pu-tile-desc{margin:0;font-size:13px;color:var(--ui-text-tertiary)}
.pu-numbox,.pu-input{height:32px;border:1px solid var(--ui-stroke-secondary);border-radius:8px;
  background:color-mix(in srgb,var(--ui-base) 5%,transparent);padding:0 10px;transition:border-color .15s,box-shadow .15s}
.pu-numbox{width:6rem;flex:none;text-align:right;font-variant-numeric:tabular-nums}
.pu-numbox:focus,.pu-input:focus{outline:none;border-color:var(--ui-accent);box-shadow:0 0 0 3px color-mix(in srgb,var(--ui-accent) 25%,transparent)}
.pu-savebar{position:sticky;bottom:16px;z-index:3;display:grid;gap:10px;margin-top:18px;padding:12px 14px 12px 18px;border-radius:16px;
  background:var(--ui-bg-elevated);border:1px solid var(--ui-stroke-secondary)}
.pu-savebar-dirty{border-color:color-mix(in srgb,var(--ui-accent) 45%,transparent);box-shadow:var(--pu-glow);
  background:linear-gradient(135deg,color-mix(in srgb,var(--ui-accent) 20%,var(--ui-bg-elevated)),var(--ui-bg-elevated))}
.pu-savebar-row{display:flex;flex-wrap:wrap;align-items:center;gap:10px 12px}
.pu-savebar-text{display:grid;gap:2px;margin-right:auto;min-width:0;font-size:13px}
.pu-savebar-text span{font-size:12.5px;color:var(--ui-text-secondary)}
.pu-savebar-dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--pu-warn);box-shadow:0 0 var(--pu-blur-sm) var(--pu-warn)}

.pu-alert{display:grid;gap:4px;margin-top:4px}
.pu-alert-head{display:flex;flex-wrap:wrap;align-items:center;gap:6px 8px;font-size:12.5px;color:var(--ui-text-secondary)}
.pu-alert-hint{font-size:11.5px;color:var(--ui-text-tertiary)}
.pu-alert-body{display:grid;grid-template-rows:0fr;opacity:0;transform:translateY(-4px);visibility:hidden;
  transition:grid-template-rows .22s ease,opacity .18s ease,transform .22s ease,visibility 0s linear .22s}
.pu-alert-open{grid-template-rows:1fr;opacity:1;transform:none;visibility:visible;transition:grid-template-rows .22s ease,opacity .18s ease,transform .22s ease,visibility 0s}
.pu-alert-inner{display:grid;gap:4px;min-height:0;overflow:hidden;padding:3px}
.pu-alert-field{display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.pu-alert-unit{font-size:12.5px;color:var(--ui-text-tertiary);font-variant-numeric:tabular-nums}
.pu-alert-status{font-size:11.5px;font-weight:600;color:color-mix(in srgb,var(--ui-accent) 70%,var(--ui-text-secondary))}
.pu-alert-statusrow{display:flex;flex-wrap:wrap;align-items:center;gap:4px 8px}
.pu-alert-rearm{height:22px;gap:4px;padding:0 6px;font-size:11.5px;color:var(--ui-text-tertiary)}
.pu-alert-warn{color:var(--pu-warn)}

@container pu (max-width:719px){
  .pu-hero{padding:18px 16px 12px}
  .pu-two,.pu-row{grid-template-columns:minmax(0,1fr)}
  .pu-row-meta{text-align:left;white-space:normal}
}
.pu-pop{width:min(400px,calc(100vw - 24px));padding:0;font-size:12px;color:var(--ui-text-primary)}
.pu-pop-body{display:flex;flex-direction:column;max-height:min(70vh,560px)}
.pu-pop-head{display:flex;align-items:center;gap:4px;padding:10px 10px 8px 14px;border-bottom:1px solid var(--ui-stroke-tertiary)}
.pu-pop-head>div{flex:1;min-width:0}
.pu-pop-list{overflow-y:auto;min-height:0;padding:2px 8px 8px}
.pu-pop-sub{font-size:11px;color:var(--ui-text-tertiary);overflow-wrap:anywhere}
.pu-pop-group{padding:10px 6px 3px;font-size:11px;font-weight:600;color:var(--ui-text-secondary)}
.pu-pop-row{display:grid;grid-template-columns:22px minmax(0,1fr) minmax(0,190px);gap:8px;align-items:center;padding:6px;border-radius:8px}
.pu-pop-nostar{grid-template-columns:minmax(0,1fr) minmax(0,190px)}
.pu-pop-use{background:color-mix(in srgb,var(--ui-accent) 12%,transparent)}
.pu-pop-who{min-width:0}
.pu-pop-name{font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pu-pop-wins{display:grid;grid-template-columns:repeat(auto-fit,minmax(80px,1fr));gap:8px}
.pu-pop-win{position:relative;min-width:0;font-variant-numeric:tabular-nums}
.pu-pop-bar{height:4px;margin:3px 0 2px;border-radius:3px;overflow:hidden;background:color-mix(in srgb,var(--ui-base) 12%,transparent)}
.pu-pop-bar i{display:block;height:100%;border-radius:3px}
.pu-pop-mark{position:relative;width:2px;height:10px;margin:-9px 0 -1px -1px;border-radius:1px;background:var(--ui-text-primary)}
.pu-pop-late{color:var(--ui-status-warning,var(--ui-yellow))}
.pu-pop-good{background:var(--ui-green)}
.pu-pop-warn{background:var(--ui-status-warning,var(--ui-yellow))}
.pu-pop-bad{background:var(--ui-red)}
.pu-pop-star,.pu-pop-act{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;padding:0;border:0;border-radius:6px;background:none;color:var(--ui-text-tertiary)}
button.pu-pop-star,.pu-pop-act{cursor:pointer}
button.pu-pop-star:hover,.pu-pop-act:hover{background:color-mix(in srgb,var(--ui-base) 8%,transparent);color:var(--ui-text-primary)}
button.pu-pop-star:focus-visible,.pu-pop-act:focus-visible{outline:2px solid var(--ui-accent);outline-offset:1px}
button.pu-pop-star[aria-disabled=true]{cursor:default}
button.pu-pop-star-on,button.pu-pop-star-on:hover{color:var(--ui-yellow)}
.pu-pop-note{padding:8px 14px;border-top:1px solid var(--ui-stroke-tertiary);font-size:11.5px;color:var(--ui-text-secondary)}
@media (prefers-reduced-motion:reduce){
  .pu-root,.pu-root *{animation:none!important;transition:none!important}
}
`

/** Add the plugin stylesheet once (a hot reload replaces the old copy); returns the remover for onDispose. */
function injectStyles(doc = globalThis.document) {
  if (!doc || !doc.head || typeof doc.createElement !== 'function') return () => {}
  const old = doc.getElementById?.(STYLE_ID)
  if (old) old.remove()
  const el = doc.createElement('style')
  el.id = STYLE_ID
  el.textContent = CSS
  doc.head.appendChild(el)
  return () => { if (el.parentNode) el.remove() }
}

// ── usage trends (Settings page only): pure helpers ───────────────────────────
// GET /usage: 30 local days, rows per (day, profile, provider, model). Day strings are printed as given.

const USAGE_TRENDS_KEY = ['plan-usage-trends']
const TOP_N = 8
const TOKEN_FIELDS = ['input', 'output', 'cache_read', 'cache_write', 'reasoning']
const COST_STATUSES = ['actual', 'estimated', 'included', 'unknown']
const STATUS_WORDS = { missing: 'no database yet', busy: 'busy', unreadable: 'unreadable', skipped: 'skipped' }
const CAVEAT = 'Counted on the day each chat started. A chat that runs for several days shows all its usage on its first day; chats started before this window are not included. Includes background tasks (compression, titles, vision).'

const USAGE_COPY = {
  loading: 'Loading 30-day usage…',
  error: 'Could not load usage. Try Refresh.',
  unsupported: reason => `Usage trends are not available here: ${reason || 'this Hermes is too old'}.`,
  note_busy: 'Another request is reading usage right now. Try Refresh in a moment.',
  none: 'No profile could be read, so there is no usage to show.',
  missing: 'This profile has no session database yet. Usage appears after its first chat.',
  busy: 'This profile’s database was busy. Try Refresh in a moment.',
  unreadable: 'This profile’s database could not be read.',
  skipped: 'This profile was skipped to keep the page fast. Try Refresh.',
  zero: 'No usage in the last 30 days.',
}
const USAGE_NOTES = {
  partial: 'Some profiles were skipped to keep this page fast, so totals may be low. Refresh to try again.',
  truncated: 'Smaller models are grouped as “other” to keep this page light.',
  profiles_capped: 'Only the first 12 profiles are read.',
  profiles_unreadable: 'Other profiles could not be listed, so only this one is shown.',
}

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0)

function fmtTok(n) {
  const v = Number(n)
  if (n === null || n === undefined || n === '' || !Number.isFinite(v)) return '—'
  const a = Math.abs(v)
  let s
  if (a < 1000) s = String(Math.round(a))
  else if (a < 10_000) s = `${(a / 1000).toFixed(1).replace(/\.0$/, '')}k`
  else if (a < 999_500) s = `${Math.round(a / 1000)}k`
  else if (a < 100_000_000) s = `${(a / 1e6).toFixed(1).replace(/\.0$/, '')}M`
  else s = `${Math.round(a / 1e6)}M`
  return v < 0 && s !== '0' ? `-${s}` : s
}

const fmtCount = n => (Number.isFinite(Number(n)) ? Math.round(Number(n)).toLocaleString('en-US') : '—')
const plural = (n, one, many = `${one}s`) => `${fmtCount(n)} ${Math.round(Number(n)) === 1 ? one : many}`

function usd(v) {
  const x = num(v)
  if (x > 0 && x < 0.01) return '<$0.01'
  return `$${x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

const rowTokens = r => TOKEN_FIELDS.reduce((s, k) => s + num(r?.[k]), 0)

function emptyTotals() {
  return { calls: 0, input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, tokens: 0, est_cost: 0, actual_cost: 0,
    tok_by_status: { actual: 0, estimated: 0, included: 0, unknown: 0 } }
}

function addRow(t, r) {
  t.calls += num(r?.calls)
  for (const k of TOKEN_FIELDS) t[k] += num(r?.[k])
  t.tokens += rowTokens(r)
  t.est_cost += num(r?.est_cost)
  t.actual_cost += Math.max(0, num(r?.actual_cost))
  for (const k of COST_STATUSES) t.tok_by_status[k] += num(r?.tok_by_status?.[k])
  return t
}

const sumRows = rows => (rows || []).reduce(addRow, emptyTotals())

/** Profile view: one profile's rows. Provider view: one provider's rows over every profile. */
function viewRows(data, view, pick) {
  const key = view === 'provider' ? 'provider' : 'profile'
  return (Array.isArray(data?.rows) ? data.rows : []).filter(r => r && r[key] === pick)
}

/** One totals object per day string, oldest first; rows outside `days` are ignored. */
function dailyTotals(rows, days) {
  const out = (Array.isArray(days) ? days : []).map(day => ({ day: String(day), ...emptyTotals() }))
  for (const r of rows || []) {
    const i = Number(r?.d)
    if (Number.isInteger(i) && out[i]) addRow(out[i], r)
  }
  return out
}

/** Top N groups by tokens: provider · model (Profile view) or profile · model (Provider view). */
function breakdown(rows, view, n = TOP_N) {
  const groups = new Map()
  for (const r of rows || []) {
    const name = `${view === 'provider' ? r.profile : r.provider} · ${r.model}`
    groups.set(name, addRow(groups.get(name) || { name, ...emptyTotals() }, r))
  }
  const all = [...groups.values()].sort((a, b) => b.tokens - a.tokens || b.calls - a.calls || (a.name < b.name ? -1 : 1))
  return { top: all.slice(0, n), more: Math.max(0, all.length - n), max: all.length ? all[0].tokens : 0 }
}

/** Chip row: every profile in the payload, or the providers seen in rows (most tokens first). */
function chipOptions(data, view) {
  if (view !== 'provider') return (Array.isArray(data?.profiles) ? data.profiles : []).map(p => p.name)
  const tok = new Map()
  for (const r of Array.isArray(data?.rows) ? data.rows : []) tok.set(r.provider, (tok.get(r.provider) || 0) + rowTokens(r))
  return [...tok.keys()].sort((a, b) => tok.get(b) - tok.get(a) || (a < b ? -1 : 1))
}

function defaultPick(data, view) {
  const opts = chipOptions(data, view)
  if (view !== 'provider') return (data?.profiles || []).find(p => p.active)?.name ?? opts[0] ?? null
  return opts[0] ?? null
}

/** Cost tile (M3): an API-price estimate, never Admin spend. */
function costView(t) {
  const s = t?.tok_by_status || {}
  const [act, est, inc, unk] = COST_STATUSES.map(k => num(s[k]))
  const total = act + est + inc + unk
  let value
  if (total > 0 && inc === total) value = 'included in plan'
  else if (total > 0 && unk === total) value = 'not priced'
  else if (unk > 0) value = `${usd(t.est_cost)} + ${fmtTok(unk)} tokens not priced`
  else value = usd(t?.est_cost)
  const sub = [num(t?.actual_cost) > 0 ? `actual ${usd(t.actual_cost)}` : null,
    inc > 0 && inc < total ? `${fmtTok(inc)} tokens included in plan` : null].filter(Boolean).join(' · ')
  return { label: 'API-price estimate', value, sub }
}

/** Which message (if any) replaces the usage body, plus the notes shown above it. */
function usageState({ data, error, view, pick }) {
  if (!data) return error ? { kind: 'error', text: `${USAGE_COPY.error} (${error?.message || error})`, notes: [] }
    : { kind: 'loading', text: USAGE_COPY.loading, notes: [] }
  if (data.supported === false) return { kind: 'unsupported', text: USAGE_COPY.unsupported(data.reason), notes: [] }
  if (data.note === 'busy') return { kind: 'note_busy', text: USAGE_COPY.note_busy, notes: [] }
  const profiles = Array.isArray(data.profiles) ? data.profiles : []
  const notes = ['partial', 'truncated'].filter(k => data[k]).map(k => USAGE_NOTES[k])
  if (data.note && USAGE_NOTES[data.note]) notes.push(USAGE_NOTES[data.note])
  if (!profiles.some(p => p.status === 'ok' || p.status === 'no_data')) return { kind: 'none', text: USAGE_COPY.none, notes }
  if (view === 'provider') {
    const unread = profiles.filter(p => STATUS_WORDS[p.status])
    if (unread.length) notes.push(`Not included: ${unread.map(p => `${p.name} (${STATUS_WORDS[p.status]})`).join(', ')}.`)
  } else {
    const p = profiles.find(x => x.name === pick)
    if (p && STATUS_WORDS[p.status]) return { kind: p.status, text: USAGE_COPY[p.status], notes }
  }
  const t = sumRows(viewRows(data, view, pick))
  if (!(t.tokens > 0 || t.calls > 0)) return { kind: 'zero', text: USAGE_COPY.zero, notes }
  return { kind: 'ok', text: '', notes }
}

/** Bars = calls per day, line/area = tokens per day, in a w x h viewBox (RTU geometry). */
function chartModel(daily, { w = 640, h = 150, pt = 12, pb = 2 } = {}) {
  const vals = (Array.isArray(daily) ? daily : []).map(d => ({ bar: Math.max(0, num(d?.calls)), eq: Math.max(0, num(d?.tokens)) }))
  const n = vals.length
  if (!n) return { n: 0, w, h, bars: [], points: [], line: '', area: '', maxBar: 0, maxEq: 0 }
  const maxBar = Math.max(...vals.map(v => v.bar))
  const maxEq = Math.max(...vals.map(v => v.eq))
  const bw = w / n
  const ih = h - pt - pb
  const base = h - pb
  const bars = vals.map((v, i) => {
    const bh = maxBar > 0 ? (ih * v.bar) / maxBar : 0
    return { i, x: r1(i * bw + bw * 0.2), w: r1(bw * 0.6), y: r1(base - bh), h: r1(bh) }
  })
  const points = vals.map((v, i) => [r1(i * bw + bw / 2), r1(maxEq > 0 ? pt + ih * (1 - v.eq / maxEq) : base)])
  const line = points.map((p, i) => `${i ? 'L' : 'M'}${p[0]} ${p[1]}`).join(' ')
  const area = `${line} L${points[n - 1][0]} ${base} L${points[0][0]} ${base} Z`
  return { n, w, h, bars, points, line, area, maxBar, maxEq }
}

const r1 = x => Math.round(x * 10) / 10

/** 'MM-DD' every k-th day counted back from the newest, '' elsewhere. */
function dayLabels(days) {
  const list = Array.isArray(days) ? days : []
  const n = list.length
  const k = n <= 8 ? 1 : n <= 16 ? 2 : Math.ceil(n / 8)
  return list.map((d, i) => ((n - 1 - i) % k === 0 ? String(d || '').slice(5) : ''))
}

function dayTip(d) {
  if (!d) return ''
  if (!(d.tokens > 0 || d.calls > 0)) return `${d.day} · no usage`
  return `${d.day} · ${fmtTok(d.tokens)} tokens (in ${fmtTok(d.input)}, out ${fmtTok(d.output)}, cache ${fmtTok(d.cache_read + d.cache_write)}) · ${plural(d.calls, 'call')}`
}

const tipAlign = (i, n) => (n > 2 && i < n * 0.15 ? 'start' : n > 2 && i > n * 0.85 - 1 ? 'end' : 'center')

// Provider view: live plan data beside a database provider, from /status + model.options only (M4).
const LIVE_MAP = { anthropic: ['claude', 'api'], 'openai-codex': ['codex'], openai: ['api'], [CLAUDE_CODE]: ['claude_code'], nous: ['nous'] }
const ACCOUNTS_LABEL = 'this profile’s accounts'
const ORG_LABEL = 'organisation, month to date (UTC)'
const NO_LIVE = 'No live plan data for this provider'
const LIVE_OFF = 'Switched off in the settings below'

function liveAccount(a, slug, mode = 'used') {
  const ws = (a.windows || []).map(w => fixWindow(w, a.key))
  const acct = ws.filter(w => windowScope(w, slug) === 'account')
  const shown = acct.length ? acct : ws
  const meta = shown.length ? shown.map(w => `${w.short || shortLabel(w.label)} ${winPct(w, mode)}`).join(' · ') + modeTail(mode)
    : a.state === 'limited' ? (a.paused ? 'paused by Hermes' : 'limit reached') : a.state === 'unavailable' ? 'signed out' : 'no usage data yet'
  return `${a.name}: ${meta}`
}

/** Pure: [{ title, label, off, items }] for one provider slug; [] = no live data. Gauge % only, never tokens. */
function liveGroups(slug, { status, options, config } = {}) {
  const on = sec => !!config?.config?.sections?.[sec]
  const out = []
  for (const sec of LIVE_MAP[slug] || []) {
    const g = { title: sec === 'api' ? SECTION_META.api.title : SECTION_META[sec].title, label: ACCOUNTS_LABEL, off: !on(sec), items: [] }
    if (sec === 'api') {
      if (!(config?.api_keys || []).some(k => k.provider === slug && k.present)) continue  // Admin spend only when a key is set
      g.label = ORG_LABEL
      if (!g.off) g.items = (status?.api?.keys || []).filter(k => k.provider === slug)
        .map(k => `${k.name}: ${k.loading ? 'loading…' : k.ok ? money(k.month_to_date_usd) : k.error || 'unavailable'}`)
    } else if (sec === 'nous') {
      const m = g.off || !status?.nous ? null : nousChipModel(status.nous, options, numbersMode(status))
      g.label = m ? m.lines[0] : ''
      if (m) g.items = [m.text.replace(/^Nous\s*/, '') || '—']
      else if (!g.off && status?.nous) g.items = ['not signed in to Nous']
    } else if (!g.off) {
      const v = sectionView(status, options, sec)
      if (v && !v.ok) g.items = [v.error || 'unavailable']
      else if (v) g.items = v.accounts.filter(isShown).map(a => liveAccount(a, SLUG[sec], numbersMode(status)))
    }
    out.push(g)
  }
  return out
}

// ── usage trends: components ──────────────────────────────────────────────────

const stat = (label, value, small) => jsxs('div', { className: 'pu-stat', children: [label, jsx('b', { children: value }), small ? jsx('small', { children: small }) : null] })

function UsageChart({ daily, tz }) {
  const [hover, setHover] = useState(null)
  const m = chartModel(daily)
  if (!m.n) return null
  const last = m.points[m.n - 1]
  const align = hover === null ? 'center' : tipAlign(hover, m.n)
  const stop = (offset, className) => jsx('stop', { offset, className })
  return jsxs('div', { className: 'pu-chart', children: [
    jsxs('div', { className: 'pu-legend', children: [
      jsx('span', { className: 'pu-legend-line', children: 'Tokens per day' }),
      jsx('span', { className: 'pu-legend-bar', children: 'Calls per day' }),
    ] }),
    jsxs('div', { className: 'pu-plot', onMouseLeave: () => setHover(null), children: [
      jsxs('svg', { viewBox: `0 0 ${m.w} ${m.h}`, preserveAspectRatio: 'none', role: 'group', 'aria-label': 'Tokens and calls per day, last 30 days',
        children: [
          jsxs('defs', { children: [
            jsxs('linearGradient', { id: 'pu-grad-area', x1: 0, y1: 0, x2: 0, y2: 1, children: [stop(0, 'pu-stop-area-a'), stop(1, 'pu-stop-area-b')] }),
            jsxs('linearGradient', { id: 'pu-grad-bar', x1: 0, y1: 0, x2: 0, y2: 1, children: [stop(0, 'pu-stop-bar-a'), stop(1, 'pu-stop-bar-b')] }),
          ] }),
          jsx('line', { className: 'pu-axis', x1: 0, x2: m.w, y1: m.h - 2, y2: m.h - 2, vectorEffect: 'non-scaling-stroke' }),
          jsx('g', { children: m.bars.map(b => jsx('rect', { className: cn('pu-bar', hover === b.i && 'pu-bar-hover'), x: b.x, y: b.y, width: b.w, height: b.h, rx: 3 }, `b${b.i}`)) }),
          m.maxEq > 0 ? jsx('path', { className: 'pu-area', d: m.area }) : null,
          m.maxEq > 0 ? jsx('path', { className: 'pu-line', d: m.line, vectorEffect: 'non-scaling-stroke' }) : null,
          jsx('g', { children: m.bars.map(b => jsx('rect', { className: 'pu-hit', x: r1((b.i * m.w) / m.n), y: 0, width: r1(m.w / m.n), height: m.h,
            tabIndex: 0, role: 'img', 'aria-label': dayTip(daily[b.i]),
            onMouseEnter: () => setHover(b.i), onFocus: () => setHover(b.i), onBlur: () => setHover(null) }, `h${b.i}`)) }),
        ] }),
      m.maxEq > 0 ? jsx('span', { className: 'pu-dot', style: { left: `${(last[0] / m.w) * 100}%`, top: `${last[1]}px` } }) : null,
      hover !== null ? jsx('div', { className: cn('pu-tip', align === 'start' && 'pu-tip-start', align === 'end' && 'pu-tip-end'), 'aria-hidden': 'true',
        style: { left: `${((hover + (align === 'start' ? 0 : align === 'end' ? 1 : 0.5)) / m.n) * 100}%` }, children: dayTip(daily[hover]) }) : null,
    ] }),
    jsx('div', { className: 'pu-days', style: { gridTemplateColumns: `repeat(${m.n}, minmax(0, 1fr))` },
      children: dayLabels(daily.map(d => d.day)).map((l, i) => jsx('span', { children: l }, i)) }),
    jsx('p', { className: 'pu-caption', children: `${CAVEAT} Days in ${tz || 'local time'}.` }),
  ] })
}

function Breakdown({ rows, view }) {
  const b = breakdown(rows, view)
  return jsxs('div', { children: [
    jsx('h2', { className: 'pu-h2', children: view === 'provider' ? 'By profile and model' : 'By provider and model' }),
    jsxs('div', { className: 'pu-panel', children: [
      ...b.top.map(g => jsxs('div', { className: 'pu-row', children: [
        jsx('span', { className: 'pu-code', title: g.name, children: g.name }),
        jsx('span', { className: 'pu-row-meta', children: `${fmtTok(g.tokens)} tok · ${plural(g.calls, 'call')} · ${costView(g).value}` }),
        jsx('div', { className: 'pu-track', children: jsx('b', { style: { width: `${b.max ? Math.min(100, (g.tokens / b.max) * 100) : 0}%` } }) }),
      ] }, g.name)),
      b.more ? jsx('div', { className: 'pu-empty', children: `+ ${plural(b.more, 'smaller row')}` }) : null,
    ] }),
  ] })
}

function LivePanel({ slug, status, options, config }) {
  const groups = liveGroups(slug, { status, options, config })
  return jsxs('div', { children: [
    jsx('h2', { className: 'pu-h2', children: 'Live plan data' }),
    jsx('div', { className: 'pu-panel', children: groups.length ? groups.map(g => jsxs('div', { className: 'pu-row', children: [
      jsx('b', { children: g.title }),
      jsx('span', { className: 'pu-row-meta', children: g.label }),
      ...(g.off ? [LIVE_OFF] : g.items.length ? g.items : ['No live data yet'])
        .map((t, i) => jsx('span', { className: 'pu-row-note', children: t }, i)),
    ] }, g.title)) : jsx('div', { className: 'pu-empty', children: NO_LIVE }) }),
  ] })
}

function UsageSection({ config }) {
  const profile = useProfile()
  const key = scoped(USAGE_TRENDS_KEY, profile)
  const q = useQuery({ queryKey: key, queryFn: () => _rest('/usage', { timeoutMs: 30_000 }), staleTime: 300_000, refetchOnWindowFocus: false })
  // The chips' own cache entries (no fetch from here): live gauges for the Provider view.
  const { data: status } = useQuery({ queryKey: scoped(STATUS_KEY, profile), queryFn: () => _rest('/status'), enabled: false })
  const { data: options } = useQuery({ queryKey: scoped(USAGE_KEY, profile), queryFn: () => fetchOptions(profile), enabled: false })
  const [view, setView] = useState('profile')
  const [picks, setPicks] = useState({})
  const [busy, setBusy] = useState(false)
  const data = q.data
  const opts = data && data.supported !== false ? chipOptions(data, view) : []
  const pick = opts.includes(picks[view]) ? picks[view] : defaultPick(data, view)
  const st = usageState({ data, error: q.error, view, pick })
  const rows = st.kind === 'ok' ? viewRows(data, view, pick) : []
  const t = sumRows(rows)
  const cost = costView(t)

  async function refresh() {
    setBusy(true)
    try { queryClient.setQueryData(key, await _rest('/usage?force=1', { timeoutMs: 30_000 })) }
    catch (e) { host.notify({ kind: 'error', message: `Could not refresh usage: ${e?.message || e}` }) }
    finally { setBusy(false) }
  }

  const label = view === 'provider' ? 'Provider' : 'Profile'
  return jsxs(Fragment, { children: [
    jsxs('section', { className: 'pu-hero', 'aria-label': 'Usage, last 30 days', children: [
      jsxs('div', { className: 'pu-hero-top', children: [
        jsx('div', { className: 'pu-eyebrow', children: 'Usage · last 30 days' }),
        jsxs('div', { className: 'pu-toolbar', children: [
          jsx('div', { className: 'pu-chips', role: 'group', 'aria-label': 'Group usage by', children: ['profile', 'provider'].map(v => jsx('button', {
            type: 'button', className: 'pu-chip', 'aria-pressed': v === view ? 'true' : 'false', onClick: () => setView(v),
            children: v === 'provider' ? 'Provider' : 'Profile' }, v)) }),
          jsx(Button, { variant: 'ghost', size: 'sm', 'aria-label': 'Refresh usage', title: 'Refresh usage', disabled: busy, onClick: refresh, children: jsx(Codicon, { name: 'refresh' }) }),
        ] }),
      ] }),
      opts.length ? jsx('div', { className: 'pu-chips pu-chips-wrap', role: 'group', 'aria-label': label, children: opts.map(o => jsx('button', {
        type: 'button', className: 'pu-chip', title: o, 'aria-pressed': o === pick ? 'true' : 'false',
        onClick: () => setPicks(p => ({ ...p, [view]: o })), children: o }, o)) }) : null,
      ...st.notes.map(n => jsx('p', { className: 'pu-note', children: n }, n)),
      st.kind === 'ok' ? jsxs('div', { className: 'pu-statgrid', children: [
        stat('Tokens in', fmtTok(t.input)),
        stat('Tokens out', fmtTok(t.output), t.reasoning ? `${fmtTok(t.reasoning)} reasoning` : null),
        stat('Cache', fmtTok(t.cache_read + t.cache_write), `read ${fmtTok(t.cache_read)} · write ${fmtTok(t.cache_write)}`),
        stat('Calls', fmtCount(t.calls)),
        stat(cost.label, cost.value, cost.sub || null),
      ] }) : jsx('div', { className: 'pu-empty', role: 'status', children: st.text }),
      st.kind === 'ok' ? jsx(UsageChart, { daily: dailyTotals(rows, data.days), tz: data.tz }) : null,
    ] }),
    view === 'provider' && pick
      ? jsxs('div', { className: 'pu-two', children: [st.kind === 'ok' ? jsx(Breakdown, { rows, view }) : jsx('div', {}),
        jsx(LivePanel, { slug: pick, status, options, config })] })
      : st.kind === 'ok' ? jsx(Breakdown, { rows, view }) : null,
  ] })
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
function ItemRow({ on, onToggle, value, placeholder, onName, caption, extra, alert }) {
  return jsxs('div', {
    className: cn('flex items-start gap-3', !on && 'opacity-60'),
    children: [
      jsx('div', { className: 'pt-2', children: onToggle
        ? jsx(Switch, { size: 'xs', checked: on, onCheckedChange: v => onToggle(!!v), 'aria-label': `Show ${placeholder}` })
        : jsx('span', { className: 'inline-block w-7' }) }),
      jsxs('div', {
        className: 'grid min-w-0 flex-1 gap-1',
        children: [
          jsx(Input, { className: 'pu-input', value, placeholder, maxLength: 40, onChange: e => onName(e.target.value), 'aria-label': `Display name for ${placeholder}` }),
          jsx('div', { className: cn('truncate', CAPTION), children: caption }),
          alert || null
        ]
      }),
      extra ? jsx('div', { className: 'pt-1.5', children: extra }) : null
    ]
  })
}

/** One card's "Push alerts" switch; on -> the threshold field slides open with its hint and status line.
 *  Off keeps the last value (prefilled next time). Every change is saved at once with POST /alerts.
 *  Switching on with no valid value (a budget has no default) opens and focuses the field without saving
 *  ('pending'); the alert is saved on blur/Enter once the value is valid, and switching off cancels. */
function AlertControl({ alertKey, kind, name, resp, onSaved }) {
  const [draft, setDraft] = useState(null)  // null = show the stored value / default
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(null)
  const inputId = `plan-usage-alert-${String(alertKey).replace(/[^A-Za-z0-9_-]/g, '_')}`
  useEffect(() => {
    if (!pending) return undefined
    const timer = setTimeout(() => { try { document.getElementById(inputId)?.focus?.() } catch { /* focus is a nicety */ } }, 0)
    return () => clearTimeout(timer)
  }, [pending])
  const m = alertModel(resp, alertKey, kind, { pending, error })
  if (m.hidden) return null
  const f = m.field
  const raw = draft ?? m.prefill

  async function commit(on, value) {
    setBusy(true)
    const r = await saveAlert(_rest, { key: alertKey, kind, on, raw: value, fallback: m.stored })
    setBusy(false)
    if (!r.ok) {
      if (m.pending && r.error === 'invalid') { setError(r.message); return }  // keep the field open
      host.notify({ kind: r.error === 'no_phone' ? 'warning' : 'error', title: `Push alerts: ${name}`, message: r.message })
      setDraft(null)
      setPending(false)
      setError(null)
      return
    }
    setDraft(null)
    setPending(false)
    setError(null)
    onSaved(r.resp)
  }

  function onSwitch(checked) {
    const a = alertSwitchAction(m, checked, raw)
    if (a.type === 'pending') { setError(null); setPending(true) }
    else if (a.type === 'cancel') { setPending(false); setError(null); setDraft(null) }
    else commit(a.on, a.raw)
  }

  function onLeave() {
    const a = alertFieldAction(m, m.pending, draft)
    if (a.type === 'save') commit(true, a.raw)
    else if (a.type === 'invalid') setError(a.message)
  }

  async function onRearm() {
    setBusy(true)
    const r = await rearmAlert(_rest, alertKey)
    setBusy(false)
    if (!r.ok) { host.notify({ kind: 'error', title: `Push alerts: ${name}`, message: r.message }); return }
    onSaved(r.resp)
  }

  const statusRow = m.status
    ? jsxs('div', { className: 'pu-alert-statusrow', children: [
        jsx('span', { className: cn('pu-alert-status', m.warn && 'pu-alert-warn'), role: 'status', children: m.status }),
        m.canRearm ? jsx(Tip, { label: REARM_TIP,
          children: jsx(Button, { size: 'sm', variant: 'ghost', className: 'pu-alert-rearm', disabled: busy, 'aria-label': `Re-arm push alerts for ${name}`,
            onClick: onRearm, children: [jsx(Codicon, { name: 'refresh' }), 'Re-arm'] }) }) : null,
      ] })
    : null

  return jsxs('div', { className: 'pu-alert', children: [
    jsxs('div', { className: 'pu-alert-head', children: [
      jsx(Switch, { size: 'xs', checked: m.checked, disabled: m.disabled || busy, 'aria-label': `Push alerts for ${name}`,
        onCheckedChange: v => onSwitch(!!v) }),
      jsx('span', { children: 'Push alerts' }),
      m.pairHint && !m.on ? jsx('span', { className: 'pu-alert-hint', children: m.pairHint }) : null,
    ] }),
    jsx('div', { className: cn('pu-alert-body', m.showField && 'pu-alert-open'), 'aria-hidden': m.showField ? undefined : 'true',
      children: jsxs('div', { className: 'pu-alert-inner', children: [
        jsxs('label', { className: 'pu-alert-field', children: [
          jsx('span', { className: 'pu-alert-unit', children: f.label }),
          jsx(Input, { id: inputId, className: 'pu-numbox', type: 'number', min: f.min, max: f.max, step: f.step, value: raw, disabled: busy,
            'aria-label': `${f.label}${f.unit} for ${name}`,
            onChange: e => { setDraft(e.target.value); if (error) setError(null) },
            onKeyDown: e => { if (e.key === 'Enter') e.currentTarget?.blur?.() },
            onBlur: onLeave }),
          f.unit ? jsx('span', { className: 'pu-alert-unit', children: f.unit }) : null,
        ] }),
        jsx('div', { className: 'pu-alert-hint', children: f.hint }),
        statusRow,
      ] }) }),
  ] })
}

function Tile({ title, desc, action, children }) {
  return jsxs('section', { className: 'pu-tile', children: [
    jsxs('div', { className: 'pu-tile-h', children: [
      jsxs('div', { children: [jsx('h3', { className: 'pu-tile-title', children: title }), jsx('p', { className: 'pu-tile-desc', children: desc })] }),
      action || null,
    ] }),
    children,
  ] })
}

/** Nearest scrolling ancestor's bottom padding: sticky stops above it (Settings' scroller has pb-20). */
function scrollPadBottom(el) {
  for (let p = el?.parentElement; p; p = p.parentElement) {
    const s = getComputedStyle(p)
    if (/(auto|scroll)/.test(s.overflowY)) return parseFloat(s.paddingBottom) || 0
  }
  return 0
}

function fitSaveBar(el) { if (el) el.style.bottom = `${16 - scrollPadBottom(el)}px` }

function SaveBar({ saving, onDiscard, onSave }) {
  return jsx('div', { ref: fitSaveBar, className: 'pu-savebar pu-savebar-dirty', role: 'region', 'aria-label': 'Unsaved changes', children: jsxs('div', {
    className: 'pu-savebar-row', children: [
      jsx('span', { className: 'pu-savebar-dot', 'aria-hidden': 'true' }),
      jsxs('div', { className: 'pu-savebar-text', children: [jsx('b', { children: 'Unsaved changes' }), jsx('span', { children: 'Settings apply to every Hermes profile.' })] }),
      jsx(Button, { variant: 'outline', size: 'sm', disabled: saving, onClick: onDiscard, children: 'Discard' }),
      jsx(Button, { size: 'sm', disabled: saving, onClick: onSave, children: saving ? 'Saving…' : 'Save' }),
    ] }) })
}

function SettingsPage() {
  const [draft, setDraft] = useState(null)
  const [saving, setSaving] = useState(false)
  const [busyDefault, setBusyDefault] = useState(null)
  const profile = useProfile()
  const { data, error } = useQuery({ queryKey: scoped(CONFIG_KEY, profile), queryFn: () => _rest('/config'), staleTime: 0, refetchOnWindowFocus: false })
  // Push alerts: saved per card at once (own route, own file), never through the Save bar below.
  const alertsKey = scoped(ALERTS_KEY, profile)
  const alertsQ = useAlertsQuery(profile, { staleTime: 0 })
  const alertsResp = alertsQ.error ? null : alertsQ.data
  // The chips' own cache entries (no fetch from here): does Nous report usage windows or credits?
  const { data: chipStatus } = useQuery({ queryKey: scoped(STATUS_KEY, profile), queryFn: () => _rest('/status'), enabled: false })
  const { data: chipOpts } = useQuery({ queryKey: scoped(USAGE_KEY, profile), queryFn: () => fetchOptions(profile), enabled: false })
  const alertSaved = resp => { try { queryClient.setQueryData(alertsKey, resp) } catch { queryClient.invalidateQueries({ queryKey: ALERTS_KEY }) } }
  const alertEl = (key, kind, name) => alertModel(alertsResp, key, kind).hidden ? null
    : jsx(AlertControl, { key: `alert-${key}`, alertKey: key, kind, name, resp: alertsResp, onSaved: alertSaved })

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
    const { kind, message } = await setDefaultAccount(acc, draft.names[acc.key] || acc.name, FAMILY[acc.section])
    host.notify({ kind, message })
    setBusyDefault(null)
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
      alert: acc.api_key ? null : alertEl(acc.key, alertKindFor(acc.key), draft.names[acc.key] || acc.name),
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
        slot.present ? 'set' : 'not set — add it on the Agent settings sub-page'].join(' · '),
      alert: alertEl(slot.env, 'budget', draft.key_names[slot.env] || slot.name || slot.env)
    }))
  }

  function pickTile(key, title, desc, choices) {
    if (!(key in (data?.config || {}))) return null  // an older backend (gateway not restarted) would drop it on save
    const value = draft[key] || choices[0][0]
    return jsx(Tile, { key, title, desc, children: jsx('div', { className: 'pu-chips pu-chips-wrap', role: 'group', 'aria-label': title,
      children: choices.map(([v, label]) => jsx('button', { type: 'button', className: 'pu-chip', 'aria-pressed': value === v,
        onClick: () => set(d => { d[key] = v }), children: label }, v)) }) })
  }

  function section(id, children) {
    const meta = SECTION_META[id]
    const on = !!draft.sections[id]
    return jsx(Tile, {
      key: id, title: meta.title,
      desc: SECTION_HELP[id] ? `${meta.sub}. ${SECTION_HELP[id]}` : meta.sub,
      action: jsx(Switch, { checked: on, onCheckedChange: v => set(d => { d.sections[id] = !!v }), 'aria-label': `Show ${meta.title}` }),
      children: children && on ? jsx('div', { className: 'mt-3 grid gap-3', children }) : null
    })
  }

  if (error && !data) {
    return jsx(ListRow, { title: 'Plan Usage backend not reachable',
      description: 'Enable it with: hermes plugins enable plan-usage, then restart Hermes.' })
  }
  if (!draft) return jsx('div', { className: 'py-6 text-sm text-(--ui-text-tertiary)', children: 'Loading…' })

  return jsxs('div', {
    className: 'pu-root',
    children: [
      jsxs('header', { className: 'pu-head', children: [
        jsx('div', { className: 'pu-eyebrow', children: 'Plan Usage' }),
        jsx('h1', { className: 'pu-title', children: 'Usage and plans' }),
        jsx('div', { className: 'pu-caption', children: 'Tokens and calls from every profile’s session records, then what shows in the status bar.' }),
      ] }),
      jsx(UsageSection, { config: data }),
      jsx('h2', { className: 'pu-h2', children: 'Status bar' }),
      jsx('p', { className: 'pu-intro', children: 'Choose what shows in the status bar. These settings are shared by every Hermes profile; no secrets are stored here.' }),
      jsxs('div', { className: 'pu-tiles', children: [
        pickTile('layout', 'Layout', 'How many chips show. In the two compact layouts, a click opens every account with its reset times and the default star.',
          [['all', 'All accounts'], ['provider', 'One per provider'], ['chat', 'Current chat']]),
        pickTile('numbers', 'Numbers', 'Show how much of each limit is used, or how much remains. Colours, warnings and phone alerts always go by the used figure.',
          [['used', 'Used'], ['remaining', 'Remaining']]),
        section('nous', alertEl('nous', nousAlertKind(chipStatus, chipOpts, alertsResp), 'Nous Portal')),
        section('codex', accountRows('codex')),
        section('claude', accountRows('claude')),
        section('claude_code', accountRows('claude_code')),
        section('api', keyRows()),
        jsx(Tile, {
          title: 'Almost-out warnings',
          desc: `Pop up a warning when the default account passes ${WARN_AT}% of a limit. Off by default: the chips already show it. Account-switch and all-out warnings always show.`,
          action: jsx(Switch, { checked: !!draft.warn_near_limit, onCheckedChange: v => set(d => { d.warn_near_limit = !!v }), 'aria-label': 'Almost-out warnings' })
        }),
        jsx(Tile, {
          title: 'Refresh', desc: 'How often the status bar asks for new numbers (60–600 seconds; Hermes hides usage older than 15 minutes).',
          action: jsx(Input, { className: 'pu-numbox', type: 'number', min: 60, max: 600, value: draft.poll_seconds, 'aria-label': 'Poll interval in seconds',
            onChange: e => { const v = parseInt(e.target.value, 10); set(d => { d.poll_seconds = Number.isFinite(v) ? v : 120 }) } })
        }),
      ] }),
      dirty ? jsx(SaveBar, { saving, onSave: save, onDiscard: () => setDraft(JSON.parse(JSON.stringify(data.config))) }) : null,
    ]
  })
}

// Pure helpers, for the offline tests (tests/js/*.test.mjs).
export const _test = {
  warnMark, alreadyWarned, fallbackWarnings, joinUsage, currentProfile, scoped, openSettings, shortLabel, nousWindows,
  nousChipModel, fixWindow, poolOrder, sectionView, windowScope, isLimited, fmtPct, fmtWhen, msToIso, anyLoading, pollMs,
  pace, paceMark, rowsWaiting, limitText, fmtRetry, accountModel, providerForModel, chatRoute, hearChat, heardFor, _heard, _monthlyResets, loadMonthly, fetchOptions, setStorage: s => { _storage = s }, CHAT_EVENTS, fmtReset, providerChipModel, chatChipModel, panelModel,
  setDefaultAccount, numbersMode, liveAccount, StatusGroup, AccountsPanel, SettingsPage, setRest: r => { _rest = r }, guardClaudeWindow, guardClaudeRow, winPct, SUSPECT_NOTE, _claudeLast,
  ALERTS_KEY, ALERT_FIELD, PAIR_HINT, anyAlertOn, alertKindFor, nousAlertKind, validateAlertValue, alertModel, alertWindowLabel,
  alertSwitchAction, alertFieldAction,
  alertWindows, alertRows, evaluateAlerts, saveAlert, rearmAlert, REARM_TIP,
  CSS, STYLE_ID, injectStyles, USAGE_TRENDS_KEY, USAGE_COPY, USAGE_NOTES, CAVEAT, NO_LIVE, LIVE_OFF, ACCOUNTS_LABEL, ORG_LABEL,
  fmtTok, fmtCount, usd, sumRows, viewRows, dailyTotals, breakdown, chipOptions, defaultPick, costView, usageState,
  chartModel, dayLabels, dayTip, tipAlign, liveGroups
}

export default {
  id: ID,
  name: 'Plan Usage',
  description: 'Claude / ChatGPT / Claude Code plan windows per account, Nous plan limits or credits and Admin-key API spend in the status bar.',
  register(ctx) {
    _rest = ctx.rest
    _storage = ctx.storage
    loadMonthly()
    const removeStyles = injectStyles()
    if (typeof ctx.onDispose === 'function') ctx.onDispose(removeStyles)
    if (typeof ctx.onEvent === 'function') for (const type of CHAT_EVENTS) ctx.onEvent(type, e => { if (_hearing) hearChat(e) })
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
