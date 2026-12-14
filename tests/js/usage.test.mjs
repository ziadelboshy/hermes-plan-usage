// Offline tests for the Settings page usage trends (pure helpers):
// node --import ./tests/js/register.mjs --test tests/js/usage.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

const { _test: t } = await import('../../desktop/plugin.js')
const CC = 'claude-subscription-directsdk-experimental'

const dd = n => String(n).padStart(2, '0')
const DAYS = [...Array.from({ length: 16 }, (_, i) => `2026-11-${dd(15 + i)}`), ...Array.from({ length: 14 }, (_, i) => `2026-12-${dd(1 + i)}`)]
const status = (actual = 0, estimated = 0, included = 0, unknown = 0) => ({ actual, estimated, included, unknown })
function row(d, profile, provider, model, n, extra = {}) {
  return { d, profile, provider, model, calls: n, input: 100 * n, output: 10 * n, cache_read: 50 * n, cache_write: 5 * n, reasoning: n,
    est_cost: 0.01 * n, actual_cost: 0, tok_by_status: status(0, 165 * n), ...extra }
}
const ROWS = [
  row(0, 'default', 'anthropic', 'claude-x', 2),
  row(3, 'default', 'openai-codex', 'gpt-y', 1),
  row(29, 'default', 'anthropic', 'claude-x', 4),
  row(29, 'work', 'anthropic', 'claude-z', 3),
  row(10, 'work', 'other', 'other', 5),          // second fold stage
  row(12, 'side', 'nous', 'other', 1),           // first fold stage
  row(12, 'side', 'unknown', 'mystery', 2),
]
const DATA = {
  supported: true, generated_at: 1765700000, tz: 'UTC+02:00', days: DAYS, partial: false, truncated: false, note: null,
  profiles: [{ name: 'default', active: false, status: 'ok' }, { name: 'work', active: true, status: 'ok' }, { name: 'side', active: false, status: 'ok' }],
  rows: ROWS,
}
const tokOf = r => r.input + r.output + r.cache_read + r.cache_write + r.reasoning

test('days fixture: 30 strings, oldest first, printed as given', () => {
  assert.equal(DAYS.length, 30)
  assert.equal(DAYS[0], '2026-11-15')
  assert.equal(DAYS[29], '2026-12-14')
  const daily = t.dailyTotals(ROWS, DAYS)
  assert.deepEqual(daily.map(d => d.day), DAYS)
  assert.match(t.dayTip(daily[0]), /^2026-11-15 · /)
  assert.equal(t.dayTip(daily[1]), '2026-11-16 · no usage')
  assert.deepEqual(t.dayLabels(DAYS).filter(Boolean).at(-1), '12-14')
})

test('chart model: 30 points, scaled to the max, zero days on the baseline', () => {
  const daily = t.dailyTotals(t.viewRows(DATA, 'profile', 'default'), DAYS)
  const m = t.chartModel(daily)
  assert.equal(m.n, 30)
  assert.equal(m.points.length, 30)
  assert.equal(m.bars.length, 30)
  assert.equal(m.maxBar, 4)
  assert.equal(m.maxEq, tokOf(ROWS[2]))
  assert.equal(m.points[29][1], 12)            // the max sits at the top padding
  assert.equal(m.points[1][1], 148)            // a zero day sits on the baseline (h - pb)
  assert.equal(m.bars[1].h, 0)
  assert.equal(t.chartModel([]).n, 0)
  const flat = t.chartModel(t.dailyTotals([], DAYS))
  assert.equal(flat.n, 30)
  assert.equal(flat.maxEq, 0)
  assert.ok(flat.points.every(p => p[1] === 148))
  assert.equal(t.tipAlign(0, 30), 'start')
  assert.equal(t.tipAlign(29, 30), 'end')
  assert.equal(t.tipAlign(15, 30), 'center')
})

test('Profile vs Provider aggregation: sums equal the raw rows, folded "other" rows included', () => {
  const sum = rows => rows.reduce((s, r) => s + tokOf(r), 0)
  for (const p of ['default', 'work', 'side']) {
    const rows = ROWS.filter(r => r.profile === p)
    assert.equal(t.sumRows(t.viewRows(DATA, 'profile', p)).tokens, sum(rows))
    assert.equal(t.sumRows(t.viewRows(DATA, 'profile', p)).calls, rows.reduce((s, r) => s + r.calls, 0))
  }
  const byProfile = ['default', 'work', 'side'].reduce((s, p) => s + t.sumRows(t.viewRows(DATA, 'profile', p)).tokens, 0)
  const providers = t.chipOptions(DATA, 'provider')
  assert.deepEqual([...providers].sort(), ['anthropic', 'nous', 'openai-codex', 'other', 'unknown'])
  assert.equal(providers[0], 'anthropic')     // most tokens first
  const byProvider = providers.reduce((s, p) => s + t.sumRows(t.viewRows(DATA, 'provider', p)).tokens, 0)
  assert.equal(byProfile, sum(ROWS))
  assert.equal(byProvider, sum(ROWS))
  assert.equal(t.sumRows(t.viewRows(DATA, 'provider', 'anthropic')).calls, 9)
  // daily totals add up to the same figure
  assert.equal(t.dailyTotals(ROWS, DAYS).reduce((s, d) => s + d.tokens, 0), sum(ROWS))
  // a row outside the window is ignored, never thrown on
  assert.equal(t.dailyTotals([row(30, 'default', 'x', 'y', 1)], DAYS).reduce((s, d) => s + d.calls, 0), 0)
})

test('breakdown: Profile view by provider · model, Provider view by profile · model, top N', () => {
  const p = t.breakdown(t.viewRows(DATA, 'profile', 'default'), 'profile')
  assert.deepEqual(p.top.map(g => g.name), ['anthropic · claude-x', 'openai-codex · gpt-y'])
  assert.equal(p.top[0].calls, 6)
  assert.equal(p.max, p.top[0].tokens)
  const v = t.breakdown(t.viewRows(DATA, 'provider', 'anthropic'), 'provider')
  assert.deepEqual(v.top.map(g => g.name), ['default · claude-x', 'work · claude-z'])
  const w = t.breakdown(t.viewRows(DATA, 'profile', 'work'), 'profile')
  assert.ok(w.top.some(g => g.name === 'other · other'))
  const many = Array.from({ length: 11 }, (_, i) => row(0, 'default', 'p', `m${i}`, i + 1))
  const b = t.breakdown(many, 'profile', 8)
  assert.equal(b.top.length, 8)
  assert.equal(b.more, 3)
  assert.equal(b.top[0].name, 'p · m10')
})

test('chip options and default pick: active profile preselected, providers by tokens', () => {
  assert.deepEqual(t.chipOptions(DATA, 'profile'), ['default', 'work', 'side'])
  assert.equal(t.defaultPick(DATA, 'profile'), 'work')
  assert.equal(t.defaultPick({ ...DATA, profiles: DATA.profiles.map(p => ({ ...p, active: false })) }, 'profile'), 'default')
  assert.equal(t.defaultPick(DATA, 'provider'), 'anthropic')
  assert.equal(t.defaultPick(undefined, 'profile'), null)
  assert.deepEqual(t.chipOptions({ ...DATA, rows: [] }, 'provider'), [])
})

test('cost label: four statuses, mixed, actual > 0, never Admin spend', () => {
  const tot = (s, est = 0, actual = 0) => ({ tok_by_status: s, est_cost: est, actual_cost: actual })
  assert.equal(t.costView(tot(status(0, 1000), 1.5)).label, 'API-price estimate')
  assert.equal(t.costView(tot(status(0, 1000), 1.5)).value, '$1.50')
  assert.equal(t.costView(tot(status(1000), 2, 2.25)).value, '$2.00')
  assert.equal(t.costView(tot(status(1000), 2, 2.25)).sub, 'actual $2.25')
  assert.equal(t.costView(tot(status(0, 0, 5000))).value, 'included in plan')
  assert.equal(t.costView(tot(status(0, 0, 0, 5000))).value, 'not priced')
  assert.equal(t.costView(tot(status(0, 1000, 0, 25000), 0.42)).value, '$0.42 + 25k tokens not priced')
  assert.equal(t.costView(tot(status(0, 1000, 3000), 0.42)).sub, '3k tokens included in plan')
  assert.equal(t.costView(tot(status(0, 1000), 0.004)).value, '<$0.01')
  assert.equal(t.costView(tot(status())).value, '$0.00')
  assert.equal(t.costView(tot(status(0, 1000), 1, 0)).sub, '')
  // summed rows keep only positive actual cost
  assert.equal(t.sumRows([row(0, 'a', 'b', 'c', 1, { actual_cost: -1 }), row(0, 'a', 'b', 'c', 1, { actual_cost: 0.5 })]).actual_cost, 0.5)
})

test('number formatting', () => {
  assert.equal(t.fmtTok(0), '0')
  assert.equal(t.fmtTok(999), '999')
  assert.equal(t.fmtTok(1500), '1.5k')
  assert.equal(t.fmtTok(12_345), '12k')
  assert.equal(t.fmtTok(2_500_000), '2.5M')
  assert.equal(t.fmtTok(250_000_000), '250M')
  assert.equal(t.fmtTok(null), '—')
  assert.equal(t.fmtCount(1234567), '1,234,567')
  assert.equal(t.usd(1234.5), '$1,234.50')
  assert.equal(t.usd(NaN), '$0.00')
})

test('state copy picker: every state', () => {
  const S = args => t.usageState({ view: 'profile', pick: 'default', ...args })
  assert.equal(S({}).kind, 'loading')
  assert.equal(S({}).text, t.USAGE_COPY.loading)
  assert.equal(S({ error: new Error('boom') }).kind, 'error')
  const un = S({ data: { supported: false, reason: 'needs Hermes 0.23.3 or newer' } })
  assert.equal(un.kind, 'unsupported')
  assert.match(un.text, /needs Hermes 0\.23\.3 or newer/)
  assert.equal(S({ data: { ...DATA, note: 'busy', partial: true, profiles: [], rows: [] } }).text, t.USAGE_COPY.note_busy)
  const none = S({ data: { ...DATA, note: 'profiles_unreadable', profiles: [], rows: [] } })
  assert.equal(none.kind, 'none')
  assert.deepEqual(none.notes, [t.USAGE_NOTES.profiles_unreadable])
  const allBad = { ...DATA, profiles: [{ name: 'default', active: true, status: 'unreadable' }] }
  assert.equal(S({ data: allBad }).kind, 'none')
  for (const st of ['missing', 'busy', 'unreadable', 'skipped']) {
    const d = { ...DATA, profiles: [{ name: 'default', active: false, status: st }, { name: 'work', active: true, status: 'ok' }] }
    assert.equal(S({ data: d }).kind, st)
    assert.equal(S({ data: d }).text, t.USAGE_COPY[st])
  }
  const empty = { ...DATA, profiles: [{ name: 'default', active: true, status: 'no_data' }], rows: [] }
  assert.equal(S({ data: empty }).text, t.USAGE_COPY.zero)
  assert.equal(S({ data: empty, view: 'provider', pick: null }).kind, 'zero')
  assert.equal(S({ data: DATA }).kind, 'ok')
  const notes = S({ data: { ...DATA, partial: true, truncated: true, note: 'profiles_capped' } }).notes
  assert.deepEqual(notes, [t.USAGE_NOTES.partial, t.USAGE_NOTES.truncated, t.USAGE_NOTES.profiles_capped])
  const prov = t.usageState({ view: 'provider', pick: 'anthropic', data: { ...DATA, partial: true,
    profiles: [...DATA.profiles, { name: 'spare', active: false, status: 'skipped' }, { name: 'new', active: false, status: 'missing' }] } })
  assert.equal(prov.kind, 'ok')
  assert.equal(prov.notes.at(-1), 'Not included: spare (skipped), new (no database yet).')
})

// ── Provider view: live data beside the database figures (mapping table, M4) ──

const ON = { config: { sections: { claude: true, codex: true, claude_code: true, nous: true, api: true } },
  api_keys: [{ env: 'ANTHROPIC_ADMIN_KEY', provider: 'anthropic', present: true }, { env: 'OPENAI_ADMIN_KEY', provider: 'openai', present: true }] }
const off = sec => ({ ...ON, config: { sections: { ...ON.config.sections, [sec]: false } } })
const acct = (key, name, label) => ({ key, pool_label: label, name, enabled: true, dead: false, api_key: false, is_default: true })
const reset = new Date(Date.now() + 3 * 3_600_000).toISOString()
const STATUS = {
  claude: { ok: true, strategy: 'fill_first', accounts: [acct('anthropic:1', 'Main', 'one')] },
  codex: { ok: true, strategy: 'fill_first', accounts: [acct('openai-codex:1', 'Plus', 'p')] },
  claude_code: { ok: true, strategy: 'fill_first', accounts: [{ ...acct(`${CC}:login`, 'Seat', ''), login: true }] },
  nous: { ok: true, usage_window: true, windows: [{ label: 'Daily', used_percent: 12 }], lines: [] },
  api: { keys: [{ env: 'ANTHROPIC_ADMIN_KEY', provider: 'anthropic', name: 'Anthropic API', ok: true, month_to_date_usd: 12.5 },
    { env: 'OPENAI_ADMIN_KEY', provider: 'openai', name: 'OpenAI API', ok: true, month_to_date_usd: 3 }] },
}
const win = used => [{ label: 'Current session', used_percent: used, resets_at: reset, scope: 'account' }]
const OPTIONS = { providers: [
  { slug: 'anthropic', usage: { windows: win(40) } },
  { slug: 'openai-codex', usage: { windows: win(7) } },
  { slug: CC, authenticated: true, usage: { windows: win(3) } },
] }
const live = (slug, config = ON) => t.liveGroups(slug, { status: STATUS, options: OPTIONS, config })

test('anthropic: Claude accounts and Anthropic Admin spend, each with its label', () => {
  const g = live('anthropic')
  assert.deepEqual(g.map(x => [x.title, x.label]), [['Claude', t.ACCOUNTS_LABEL], ['API spend', t.ORG_LABEL]])
  assert.deepEqual(g[0].items, ['Main: 5h 40%'])
  assert.deepEqual(g[1].items, ['Anthropic API: $12.50'])
  assert.ok(!g.flatMap(x => x.items).some(s => /tok/.test(s)))   // gauges and spend only, never DB tokens
  // no Admin key set: only the accounts
  assert.deepEqual(t.liveGroups('anthropic', { status: STATUS, options: OPTIONS, config: { ...ON, api_keys: [] } }).map(x => x.title), ['Claude'])
})

test('openai-codex, openai, Claude Code and nous rows', () => {
  assert.deepEqual(live('openai-codex').map(x => [x.title, x.label, x.items]), [['ChatGPT / Codex', t.ACCOUNTS_LABEL, ['Plus: 5h 7%']]])
  assert.deepEqual(live('openai').map(x => [x.title, x.label, x.items]), [['API spend', t.ORG_LABEL, ['OpenAI API: $3.00']]])
  assert.deepEqual(live(CC).map(x => [x.title, x.label, x.items]), [['Claude Code (subscription)', t.ACCOUNTS_LABEL, ['Seat: 5h 3%']]])
  const [n] = live('nous')
  assert.equal(n.title, 'Nous Portal')
  assert.match(n.label, /^Nous Portal/)                 // the chip's own heading
  assert.deepEqual(n.items, ['day 12%'])                 // the chip's own text
})

test('other / unknown providers have no live data', () => {
  for (const slug of ['unknown', 'other', 'openrouter', '']) assert.deepEqual(live(slug), [])
  assert.equal(t.NO_LIVE, 'No live plan data for this provider')
})

test('a section switched off says so instead of showing data', () => {
  for (const [slug, sec] of [['anthropic', 'claude'], ['openai-codex', 'codex'], [CC, 'claude_code'], ['nous', 'nous'], ['openai', 'api']]) {
    const g = live(slug, off(sec)).find(x => x.off)
    assert.ok(g, `${slug} off`)
    assert.deepEqual(g.items, [])
  }
  assert.equal(t.LIVE_OFF, 'Switched off in the settings below')
})
