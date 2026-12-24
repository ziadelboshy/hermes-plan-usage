// Offline tests for account chips, pool joins and polling helpers:
// node --import ./tests/js/register.mjs --test tests/js/chips.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

const { _test: t } = await import('../../desktop/plugin.js')

const H = 3_600_000, D = 24 * H
const iso = ms => new Date(Date.now() + ms).toISOString()
const CC = 'claude-subscription-directsdk-experimental'
const row = (key, pool_label, extra = {}) => ({ key, name: pool_label, pool_label, enabled: true, ...extra })

test('fmtPct floors like Hermes core: 99.6% is not "100%", slivers are "<1%"', () => {
  assert.equal(t.fmtPct(99.6), '99%')
  assert.equal(t.fmtPct(100), '100%')
  assert.equal(t.fmtPct(0.2), '<1%')
  assert.equal(t.fmtPct(0), '0%')
  assert.equal(t.fmtPct(NaN), '0%')
})

test('fmtWhen and msToIso never produce NaN text or throw', () => {
  assert.equal(t.fmtWhen('not a date'), '')
  assert.equal(t.msToIso(1e20), null)
  assert.match(t.msToIso(Date.now()), /^\d{4}-/)
})

test('Claude Code: only the session and all-model week stop the login', () => {
  assert.equal(t.windowScope({ label: 'Current session' }, CC), 'account')
  assert.equal(t.windowScope({ label: 'Current week' }, CC), 'account')
  assert.equal(t.windowScope({ label: 'Fable week', scope: 'account' }, CC), 'model')
  assert.equal(t.windowScope({ label: 'Opus week', scope: 'model' }, 'anthropic'), 'model')
  assert.equal(t.windowScope({ label: 'Session' }, 'openai-codex'), 'account')
  const ws = [{ label: 'Current session', used_percent: 10 }, { label: 'Fable week', used_percent: 100, scope: 'account' }]
  assert.equal(t.isLimited(ws, CC), false)
  // single login path
  const [r] = t.joinUsage({ accounts: [row('cc:login', '', { login: true })] }, { providers: [{ slug: CC, usage: { windows: ws } }] }, CC)
  assert.equal(r.state, 'ready')
  // pooled path: core says limited because of the model cap; the plugin corrects it
  const pooled = t.joinUsage({ accounts: [row('cc:a', 'A')] },
    { providers: [{ slug: CC, usage: { accounts: [{ label: 'A', windows: ws, state: 'limited', resets_at: iso(D) }] } }] }, CC)
  assert.equal(pooled[0].state, 'ready')
})

test('one Codex account under two labels: the leftover row is a duplicate, no false switch warning', () => {
  const section = { ok: true, strategy: 'fill_first', accounts: [row('c:1', 'Work', { is_default: true }), row('c:2', 'me@example.com')] }
  const options = { providers: [{ slug: 'openai-codex', usage: { accounts: [{ label: 'Work', state: 'limited', windows: [{ label: 'Session', used_percent: 100, resets_at: iso(H) }], resets_at: iso(H) }] } }] }
  const rows = t.joinUsage(section, options, 'openai-codex')
  assert.equal(rows[1].duplicate, true)
  const view = t.sectionView({ codex: section }, options, 'codex')
  const warns = t.fallbackWarnings({ codex: view })
  assert.ok(!warns.some(w => /moves to me@example.com/.test(w.message)))
})

test('an API-key row is never turned into a duplicate', () => {
  const section = { accounts: [row('a:1', 'Main'), row('a:env', 'env:ANTHROPIC_API_KEY', { api_key: true })] }
  const options = { providers: [{ slug: 'anthropic', usage: { accounts: [{ label: 'Main', state: 'ready', windows: [] }] } }] }
  assert.equal(t.joinUsage(section, options, 'anthropic')[1].duplicate, undefined)
})

test('single account: a pool cooldown (row.limit) marks it limited with its reset time', () => {
  const reset = iso(3 * H)
  const [r] = t.joinUsage({ accounts: [row('a:1', 'Main')] },
    { providers: [{ slug: 'anthropic', limit: { scope: 'account', resets_at: reset }, usage: { windows: [{ label: 'Current week', used_percent: 40 }] } }] }, 'anthropic')
  assert.equal(r.state, 'limited')
  assert.equal(r.resets_at, reset)
  assert.equal(r.paused, true)  // week at 40%: not a quota limit
  // A Claude 100% is trusted after a climb (97 first), so the account reads limited.
  const opts = used => ({ providers: [{ slug: 'anthropic', usage: { windows: [{ label: 'Current session', used_percent: used, resets_at: reset }] } }] })
  t.joinUsage({ accounts: [row('a:climb', 'Main')] }, opts(97), 'anthropic')
  const [r2] = t.joinUsage({ accounts: [row('a:climb', 'Main')] }, opts(100), 'anthropic')
  assert.equal(r2.state, 'limited')
  assert.equal(r2.resets_at, reset)
})

test('Claude 100% with no climb (core bug #145660) shows "1%?", is not limited and warns nothing', () => {
  const reset = iso(4 * H)
  const options = used => ({ providers: [{ slug: 'anthropic', usage: { windows: [
    { label: 'Current session', used_percent: used, resets_at: reset }, { label: 'Current week', used_percent: 30, resets_at: iso(5 * D) }] } }] })
  const section = { accounts: [row('a:bug', 'Main', { is_default: true })] }
  for (let i = 0; i < 3; i++) {  // core keeps reporting 100 until 2%: every repeat stays suspect
    const [r] = t.joinUsage(section, options(100), 'anthropic')
    assert.equal(r.state, 'ready')
    assert.equal(r.resets_at, null)
    assert.equal(r.windows[0].suspect, true)
    assert.equal(r.windows[0].used_percent, 1)
    assert.equal(r.windows[0].raw_used, 100)
    assert.equal(t.winPct(r.windows[0]), '1%?')
  }
  const [two] = t.joinUsage(section, options(2), 'anthropic')
  assert.equal(two.windows[0].suspect, undefined)
  assert.equal(t.winPct(two.windows[0]), '2%')
})

test('Claude guard: pooled rows, a real cooldown is kept, ChatGPT is never guarded', () => {
  const reset = iso(4 * H)
  const win = { label: 'Current session', used_percent: 100, resets_at: reset }
  // core marked the pooled account limited from the false 100: undone
  const pooled = t.joinUsage({ accounts: [row('a:p1', 'P1')] },
    { providers: [{ slug: 'anthropic', usage: { accounts: [{ label: 'P1', windows: [win], state: 'limited', resets_at: reset }] } }] }, 'anthropic')
  assert.equal(pooled[0].state, 'ready')
  // a pool cooldown with its own reset time stays limited
  const cool = iso(20 * 60_000)
  const kept = t.joinUsage({ accounts: [row('a:p2', 'P2')] },
    { providers: [{ slug: 'anthropic', usage: { accounts: [{ label: 'P2', windows: [win], state: 'limited', resets_at: cool }] } }] }, 'anthropic')
  assert.equal(kept[0].state, 'limited')
  // Codex 100 is real
  const [cx] = t.joinUsage({ accounts: [row('c:g', 'G')] },
    { providers: [{ slug: 'openai-codex', usage: { windows: [{ label: 'Session', used_percent: 100, resets_at: reset }] } }] }, 'openai-codex')
  assert.equal(cx.state, 'limited')
  assert.equal(cx.windows[0].suspect, undefined)
  // a new window (different reset) does not inherit trust
  t.guardClaudeWindow({ label: 'Current week', used_percent: 90, resets_at: iso(2 * D) }, 'a:w', 'anthropic')
  assert.equal(t.guardClaudeWindow({ label: 'Current week', used_percent: 100, resets_at: iso(2 * D) }, 'a:w', 'anthropic').suspect, undefined)
  assert.equal(t.guardClaudeWindow({ label: 'Current week', used_percent: 100, resets_at: iso(9 * D) }, 'a:w', 'anthropic').suspect, true)
})

test('alert rows carry core\'s raw value, so the backend guard decides', () => {
  const ws = t.alertWindows([{ label: 'Current session', used_percent: 1, raw_used: 100, suspect: true, resets_at: iso(H) }], 'anthropic', 'a:r', null)
  assert.equal(ws[0].used_pct, 100)
})

test('a Free-plan 30-day "Session" window keeps the name Monthly in its last week and last hours', () => {
  const resetMs = Date.now() + 20 * D
  const w = { label: 'Session', used_percent: 30, resets_at: new Date(resetMs).toISOString() }
  assert.equal(t.fixWindow(w, 'codex:free').label, 'Monthly')
  // same reset seen later (a few seconds of drift), now under 5 hours away: still Monthly
  const later = { ...w, resets_at: new Date(resetMs + 5000).toISOString() }
  const realNow = Date.now
  Date.now = () => resetMs - 2 * H
  try {
    assert.equal(t.fixWindow(later, 'codex:free').label, 'Monthly')
    assert.equal(t.fixWindow(later, 'codex:other').label, 'Session')  // another account: a real 5h window
  } finally { Date.now = realNow }
})

test('polling: fast while the backend is loading, normal otherwise', () => {
  assert.equal(t.pollMs({ state: { data: { nous: { loading: true }, poll_seconds: 300 } } }), 4000)
  assert.equal(t.pollMs({ state: { data: { api: { keys: [{ loading: true }] } } } }), 4000)
  assert.equal(t.pollMs({ state: { data: { poll_seconds: 300 } } }), 300_000)
  assert.equal(t.anyLoading(null), false)
})

test('rowsWaiting: only shown, live rows with no windows yet', () => {
  assert.equal(t.rowsWaiting({ codex: { accounts: [{ enabled: true, state: 'unknown', windows: [] }] } }), true)
  assert.equal(t.rowsWaiting({ codex: { accounts: [{ enabled: true, state: 'ready', windows: [{}] }] } }), false)
  assert.equal(t.rowsWaiting({ codex: { accounts: [{ enabled: true, state: 'unknown', windows: [], api_key: true }] } }), false)
  assert.equal(t.rowsWaiting({ codex: { accounts: [{ enabled: false, state: 'unknown', windows: [] }] } }), false)
})

test('poolOrder: default, in-use and next fallback skip limited and duplicate rows', () => {
  const rows = [
    { key: 'a', name: 'A', state: 'limited', resets_at: iso(H) },
    { key: 'b', name: 'B', state: 'ready', duplicate: true },
    { key: 'c', name: 'C', state: 'ready' }
  ]
  const o = t.poolOrder(rows, 'fill_first')
  assert.equal(o.default_name, 'A')
  assert.equal(o.in_use_name, 'C')
  assert.equal(o.fallback_active, true)
  assert.equal(o.all_out, false)
})

// ── a credential cooldown is not a quota limit (plan-usage issue #2) ──

const pool = [row('c:1', 'A', { is_default: true }), row('c:2', 'B')]
const codexView = (...accounts) => t.sectionView({ codex: { ok: true, strategy: 'fill_first', accounts: pool } },
  { providers: [{ slug: 'openai-codex', usage: { accounts } }] }, 'codex')
const week = (used, ms) => ({ label: 'Weekly', used_percent: used, resets_at: iso(ms) })
const ready = { label: 'B', state: 'ready', windows: [week(5, 5 * D)] }

test('limited with no full window reads as paused by Hermes, never as a quota reset', () => {
  for (const windows of [[], [week(40, 3 * D)]]) {
    const v = codexView({ label: 'A', state: 'limited', windows, resets_at: iso(59 * 60_000) }, ready)
    assert.equal(v.accounts[0].state, 'limited')  // Hermes does skip it
    assert.equal(t.limitText(v.accounts[0]), 'Paused by Hermes · retry in ~59m (quota limit not confirmed)')
    assert.equal(v.order.in_use_name, 'B')
    const [w] = t.fallbackWarnings({ codex: v })
    assert.equal(w.message, 'Hermes paused A for now and moves to B. It can try A again in ~59m.')
  }
})

test('a full window is a confirmed limit and shows its own reset, not a shorter cooldown', () => {
  const v = codexView({ label: 'A', state: 'limited', windows: [week(100, 3 * D)], resets_at: iso(59 * 60_000) }, ready)
  assert.equal(v.accounts[0].paused, undefined)
  assert.equal(t.limitText(v.accounts[0]), 'Limit reached · resets in 3d')
  assert.match(t.fallbackWarnings({ codex: v })[0].message, /^A is out\. .* when its limit resets in 3d\.$/)
})

test('all accounts limited: "no usage left" only when every one is confirmed', () => {
  const full = label => ({ label, state: 'limited', windows: [week(100, 3 * D)], resets_at: iso(3 * D) })
  const [out] = t.fallbackWarnings({ codex: codexView(full('A'), full('B')) })
  assert.match(out.message, /has usage left/)
  const [mixed] = t.fallbackWarnings({ codex: codexView(full('A'), { label: 'B', state: 'limited', windows: [], resets_at: iso(H) }) })
  assert.equal(mixed.title, 'ChatGPT / Codex: no account available')
  assert.doesNotMatch(mixed.message, /usage left|resets/)
})

test('a pause with no retry time, or one already due, shows no countdown', () => {
  for (const resets_at of [null, 'junk', iso(-H)]) {
    assert.equal(t.limitText({ state: 'limited', paused: true, resets_at }), 'Paused by Hermes (quota limit not confirmed)')
  }
})
