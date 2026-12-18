// Offline tests for phone push alerts (Settings card switch/field/status + POST /alerts/evaluate rows):
// node --import ./tests/js/register.mjs --test tests/js/alerts.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const { _test: t } = await import('../../desktop/plugin.js')
const SRC = readFileSync(new URL('../../desktop/plugin.js', import.meta.url), 'utf8')

const H = 3_600_000, D = 24 * H
const iso = ms => new Date(Date.now() + ms).toISOString()
const CC = 'claude-subscription-directsdk-experimental'
const NOW = '2026-12-18T14:02:11.000Z'
const R5 = iso(2 * H)  // a 5h window's reset (under 5h away, so it stays "session")

const resp = (alerts = {}, extra = {}) => ({
  supported: true, reason: null, paired: true, pair_hint: null,
  defaults: { window: 80, credit: 5, budget: null }, alerts, ...extra,
})

// ── card model: switch, field show/hide, prefill, disabled, status line ──────

test('Re-arm button: offered only for an alert that is on and has sent; posts {key} to /alerts/rearm', async () => {
  const sent = { on: true, value: 25, kind: 'window', status: { state: 'sent', text: 'Sent 25% at 9:14 PM, re-arms 9:40 PM' } }
  assert.equal(t.alertModel(resp({ 'anthropic:a': sent }), 'anthropic:a', 'window').canRearm, true)
  for (const state of ['armed', 'waiting', 'no_phone', 'unreachable']) {
    assert.equal(t.alertModel(resp({ 'anthropic:a': { ...sent, status: { state, text: 'x' } } }), 'anthropic:a', 'window').canRearm, false)
  }
  assert.equal(t.alertModel(resp({ 'anthropic:a': { ...sent, on: false } }), 'anthropic:a', 'window').canRearm, false)
  const calls = []
  const rest = async (path, opts) => { calls.push([path, opts]); return resp() }
  const r = await t.rearmAlert(rest, 'anthropic:a')
  assert.equal(r.ok, true)
  assert.deepEqual(calls, [['/alerts/rearm', { method: 'POST', body: { key: 'anthropic:a' } }]])
  const busy = await t.rearmAlert(async () => ({ ok: false, error: 'busy', message: 'Alert records are busy; try again.' }), 'nous')
  assert.deepEqual(busy, { ok: false, error: 'busy', message: 'Alert records are busy; try again.' })
  const thrown = await t.rearmAlert(async () => { throw new Error('boom') }, 'nous')
  assert.equal(thrown.ok, false)
  assert.match(thrown.message, /boom/)
  assert.match(SRC, /m\.canRearm \? jsx\(Tip, \{ label: REARM_TIP/)
  assert.match(t.REARM_TIP, /next reading alerts again/)
})

test('hidden when /alerts failed, is missing, or says supported=false', () => {
  assert.equal(t.alertModel(null, 'anthropic:a', 'window').hidden, true)
  assert.equal(t.alertModel(undefined, 'nous', 'credit').hidden, true)
  assert.equal(t.alertModel({ supported: false, reason: 'Hermes < 1.0.7' }, 'anthropic:a', 'window').hidden, true)
  assert.equal(t.alertModel({ ok: false, error: 'x' }, 'anthropic:a', 'window').hidden, true)
  assert.equal(t.alertModel(resp(), 'anthropic:a', 'window').hidden, false)
})

test('absent key: switch off, field hidden, prefilled with the default for its kind', () => {
  const w = t.alertModel(resp(), 'anthropic:a', 'window')
  assert.equal(w.on, false)
  assert.equal(w.showField, false)
  assert.equal(w.prefill, '80')
  assert.equal(w.status, '')
  assert.equal(t.alertModel(resp(), 'nous', 'credit').prefill, '5')
  assert.equal(t.alertModel(resp(), 'ANTHROPIC_ADMIN_KEY', 'budget').prefill, '')  // no default budget
})

test('on: field shown with the stored value; off keeps the last value and prefills it', () => {
  const on = t.alertModel(resp({ 'anthropic:a': { on: true, value: 70, kind: 'window', status: { state: 'armed', text: 'Armed' } } }), 'anthropic:a', 'window')
  assert.equal(on.on, true)
  assert.equal(on.showField, true)
  assert.equal(on.prefill, '70')
  const off = t.alertModel(resp({ 'anthropic:a': { on: false, value: 65, kind: 'window', status: { state: 'off', text: '' } } }), 'anthropic:a', 'window')
  assert.equal(off.showField, false)
  assert.equal(off.prefill, '65')
  assert.equal(off.stored, 65)
  const credit = t.alertModel(resp({ nous: { on: false, value: 2.5 } }), 'nous', 'credit')
  assert.equal(credit.prefill, '2.5')
})

test('unpaired: switch disabled with the pair hint; an alert already on can still be switched off', () => {
  const r = resp({ 'openai-codex:b': { on: true, value: 80, status: { state: 'no_phone', text: 'No phone paired' } } },
    { paired: false, pair_hint: 'Pair the Hermes Mobile app first' })
  const off = t.alertModel(r, 'anthropic:a', 'window')
  assert.equal(off.disabled, true)
  assert.equal(off.pairHint, 'Pair the Hermes Mobile app first')
  const on = t.alertModel(r, 'openai-codex:b', 'window')
  assert.equal(on.disabled, false)
  assert.equal(on.status, 'No phone paired')
  assert.equal(on.warn, true)
  // default hint when the backend sends none
  assert.equal(t.alertModel(resp({}, { paired: false }), 'nous', 'credit').pairHint, t.PAIR_HINT)
  // paired: no hint, enabled
  const ok = t.alertModel(resp(), 'nous', 'credit')
  assert.equal(ok.disabled, false)
  assert.equal(ok.pairHint, null)
})

test('status line comes from status.text; warning look only for no_phone / unreachable', () => {
  const st = (state, text) => t.alertModel(resp({ k: { on: true, value: 80, status: { state, text } } }), 'k', 'window')
  assert.equal(st('armed', 'Armed').status, 'Armed')
  assert.equal(st('armed', 'Armed').warn, false)
  assert.equal(st('sent', 'Sent 80% at 14:02, re-arms 18:00').status, 'Sent 80% at 14:02, re-arms 18:00')
  assert.equal(st('sent', 'x').warn, false)
  assert.equal(st('unreachable', 'Phone not reachable').warn, true)
  assert.equal(st('no_phone', 'No phone paired').warn, true)
  // off: no status line even if the backend sent text
  assert.equal(t.alertModel(resp({ k: { on: false, value: 80, status: { state: 'off', text: 'Off' } } }), 'k', 'window').status, '')
})

test('field meaning and hints per kind (99% and $0 are built in, budget alerts at 90% and 100%)', () => {
  assert.match(t.ALERT_FIELD.window.hint, /99% is built in/)
  assert.equal(t.ALERT_FIELD.window.min, 1)
  assert.equal(t.ALERT_FIELD.window.max, 98)
  assert.match(t.ALERT_FIELD.credit.hint, /\$0 is built in/)
  assert.match(t.ALERT_FIELD.budget.hint, /90% and at 100%/)
  assert.equal(t.alertModel(resp(), 'ANTHROPIC_ADMIN_KEY', 'budget').field, t.ALERT_FIELD.budget)
})

test('alert kinds: pool/login keys are windows, Admin envs budgets, nous window or credit', () => {
  assert.equal(t.alertKindFor('anthropic:abc'), 'window')
  assert.equal(t.alertKindFor(`${CC}:login`), 'window')
  assert.equal(t.alertKindFor('ANTHROPIC_ADMIN_KEY'), 'budget')
  assert.equal(t.alertKindFor('OPENAI_ADMIN_KEY'), 'budget')
  assert.equal(t.alertKindFor('nous'), 'credit')
  assert.equal(t.alertKindFor('nous', { nousWindows: true }), 'window')
  const gauges = { providers: [{ slug: 'nous', plan_usage: { gauges: [{ label: 'day', left_fraction: 0.5 }] } }] }
  assert.equal(t.nousAlertKind({ nous: { ok: true } }, gauges, null), 'window')
  assert.equal(t.nousAlertKind({ nous: { ok: true, total_usd: 3 } }, {}, null), 'credit')
  assert.equal(t.nousAlertKind(null, null, resp({ nous: { kind: 'window' } })), 'window')  // backend's guess
  assert.equal(t.nousAlertKind(null, null, null), 'credit')
})

test('validateAlertValue: window 1-98 whole %, credit >= $0, budget > $0 (cents)', () => {
  assert.deepEqual(t.validateAlertValue('window', '80'), { ok: true, value: 80 })
  assert.deepEqual(t.validateAlertValue('window', ' 85% '), { ok: true, value: 85 })
  for (const bad of ['0', '99', '100', '80.5', '', 'abc', null]) assert.equal(t.validateAlertValue('window', bad).ok, false, String(bad))
  assert.match(t.validateAlertValue('window', '99').error, /99% is built in/)
  assert.deepEqual(t.validateAlertValue('credit', '0'), { ok: true, value: 0 })
  assert.deepEqual(t.validateAlertValue('credit', '$4.256'), { ok: true, value: 4.26 })
  assert.equal(t.validateAlertValue('credit', '-1').ok, false)
  assert.deepEqual(t.validateAlertValue('budget', '50'), { ok: true, value: 50 })
  assert.equal(t.validateAlertValue('budget', '0').ok, false)
  assert.equal(t.validateAlertValue('budget', '').ok, false)
  assert.equal(t.validateAlertValue('nope', '5').ok, false)
})

// ── saving a card: POST /alerts at once ──────────────────────────────────────

test('saveAlert: posts {key,on,value}; ok:false and errors come back as messages for host.notify', async () => {
  const calls = []
  const ok = async (path, opts) => { calls.push([path, opts]); return resp({ [opts.body.key]: { on: opts.body.on, value: opts.body.value } }) }
  const r = await t.saveAlert(ok, { key: 'anthropic:a', kind: 'window', on: true, raw: '75' })
  assert.equal(r.ok, true)
  assert.deepEqual(calls[0], ['/alerts', { method: 'POST', body: { key: 'anthropic:a', on: true, value: 75 } }])
  assert.equal(r.resp.alerts['anthropic:a'].value, 75)

  // invalid while turning on: nothing posted
  calls.length = 0
  const bad = await t.saveAlert(ok, { key: 'anthropic:a', kind: 'window', on: true, raw: '120' })
  assert.equal(bad.ok, false)
  assert.equal(bad.error, 'invalid')
  assert.equal(calls.length, 0)

  // turning off with a bad field keeps the stored value
  await t.saveAlert(ok, { key: 'anthropic:a', kind: 'window', on: false, raw: '', fallback: 70 })
  assert.deepEqual(calls[0][1].body, { key: 'anthropic:a', on: false, value: 70 })

  const noPhone = await t.saveAlert(async () => ({ ok: false, error: 'no_phone', message: 'Pair your phone first' }),
    { key: 'nous', kind: 'credit', on: true, raw: '5' })
  assert.deepEqual(noPhone, { ok: false, error: 'no_phone', message: 'Pair your phone first' })
  const thrown = await t.saveAlert(async () => { throw new Error('boom') }, { key: 'nous', kind: 'credit', on: true, raw: '5' })
  assert.equal(thrown.ok, false)
  assert.match(thrown.message, /boom/)
})

// ── budget alerts (no default): switching on opens the field first ───────────

test('no valid value: switching on opens the field locally (pending), saves once valid, off cancels', () => {
  const r = resp()
  const m = t.alertModel(r, 'ANTHROPIC_ADMIN_KEY', 'budget')
  assert.equal(m.prefill, '')
  assert.deepEqual(t.alertSwitchAction(m, true, m.prefill), { type: 'pending' })  // nothing saved yet
  const p = t.alertModel(r, 'ANTHROPIC_ADMIN_KEY', 'budget', { pending: true })
  assert.equal(p.on, false)
  assert.equal(p.pending, true)
  assert.equal(p.checked, true)
  assert.equal(p.showField, true)
  assert.match(p.status, /monthly budget/)
  assert.equal(p.warn, false)
  assert.deepEqual(t.alertFieldAction(p, true, null), { type: 'none' })  // empty field: keep waiting
  assert.deepEqual(t.alertFieldAction(p, true, '  '), { type: 'none' })
  assert.deepEqual(t.alertFieldAction(p, true, '0'), { type: 'invalid', message: 'Use a budget above $0' })
  assert.deepEqual(t.alertFieldAction(p, true, '50'), { type: 'save', on: true, raw: '50' })
  assert.deepEqual(t.alertSwitchAction(p, false, '50'), { type: 'cancel' })  // off while pending: no save
  const bad = t.alertModel(r, 'ANTHROPIC_ADMIN_KEY', 'budget', { pending: true, error: 'Use a budget above $0' })
  assert.equal(bad.status, 'Use a budget above $0')
  assert.equal(bad.warn, true)
  // Unpaired: the switch is disabled and pending never opens the field.
  const unpaired = t.alertModel(resp({}, { paired: false }), 'ANTHROPIC_ADMIN_KEY', 'budget', { pending: true })
  assert.equal(unpaired.showField, false)
  assert.equal(unpaired.checked, false)
  assert.equal(unpaired.disabled, true)
})

test('valid value: switching on saves at once; an alert that is on saves changes and switches off', () => {
  const w = t.alertModel(resp(), 'anthropic:a', 'window')
  assert.equal(w.checked, false)
  assert.deepEqual(t.alertSwitchAction(w, true, w.prefill), { type: 'save', on: true, raw: '80' })
  assert.deepEqual(t.alertFieldAction(w, false, '70'), { type: 'none' })  // off and not pending: nothing
  const onB = t.alertModel(resp({ ANTHROPIC_ADMIN_KEY: { on: true, value: 40, kind: 'budget' } }), 'ANTHROPIC_ADMIN_KEY', 'budget')
  assert.equal(onB.checked, true)
  assert.equal(onB.pending, false)
  assert.deepEqual(t.alertSwitchAction(onB, false, '40'), { type: 'save', on: false, raw: '40' })
  assert.deepEqual(t.alertFieldAction(onB, false, '45'), { type: 'save', on: true, raw: '45' })
  assert.deepEqual(t.alertFieldAction(onB, false, '40'), { type: 'none' })
  assert.deepEqual(t.alertFieldAction(onB, false, null), { type: 'none' })
  // A stored budget that is off switches on at once.
  const offB = t.alertModel(resp({ ANTHROPIC_ADMIN_KEY: { on: false, value: 40, kind: 'budget' } }), 'ANTHROPIC_ADMIN_KEY', 'budget')
  assert.deepEqual(t.alertSwitchAction(offB, true, offB.prefill), { type: 'save', on: true, raw: '40' })
})

test('alertModel: a stored value of another kind is not reused (the Nous $5 is not 5%)', () => {
  const r = resp({ nous: { on: false, value: 5, kind: 'credit' } })
  const win = t.alertModel(r, 'nous', 'window')
  assert.equal(win.stored, null)
  assert.equal(win.prefill, '80')
  assert.equal(t.alertModel(r, 'nous', 'credit').prefill, '5')
})

test('saveAlert: the Nous card sends the kind it shows; other keys send none', async () => {
  const calls = []
  const ok = async (path, opts) => { calls.push(opts.body); return resp() }
  await t.saveAlert(ok, { key: 'nous', kind: 'window', on: true, raw: '60' })
  await t.saveAlert(ok, { key: 'nous', kind: 'credit', on: false, raw: '2.5' })
  await t.saveAlert(ok, { key: 'anthropic:a', kind: 'window', on: true, raw: '70' })
  await t.saveAlert(ok, { key: 'ANTHROPIC_ADMIN_KEY', kind: 'budget', on: true, raw: '50' })
  assert.deepEqual(calls, [
    { key: 'nous', on: true, value: 60, kind: 'window' },
    { key: 'nous', on: false, value: 2.5, kind: 'credit' },
    { key: 'anthropic:a', on: true, value: 70 },
    { key: 'ANTHROPIC_ADMIN_KEY', on: true, value: 50 },
  ])
})

// ── evaluate rows ─────────────────────────────────────────────────────────────

test('alertWindowLabel: 5h / weekly / monthly / daily, model-scoped weekly keeps the model', () => {
  assert.equal(t.alertWindowLabel({ label: 'Current session' }, 'anthropic'), '5h')
  assert.equal(t.alertWindowLabel({ label: 'Current week' }, 'anthropic'), 'weekly')
  assert.equal(t.alertWindowLabel({ label: 'Opus week', scope: 'model' }, 'anthropic'), 'weekly opus')
  assert.equal(t.alertWindowLabel({ label: 'Fable week', scope: 'account' }, CC), 'weekly fable')
  assert.equal(t.alertWindowLabel({ label: 'Monthly' }, 'openai-codex'), 'monthly')
  assert.equal(t.alertWindowLabel({ label: 'Daily', scope: 'all' }, 'nous'), 'daily')
  assert.equal(t.alertWindowLabel({ label: 'Large models (monthly)', scope: 'top_tier' }, 'nous'), 'monthly large')
  assert.equal(t.alertWindowLabel({ label: 'Something else' }, 'anthropic'), null)
})

const status = () => ({
  nous: { ok: true, total_usd: 4.2, fetched_at: NOW },
  api: { keys: [
    { env: 'ANTHROPIC_ADMIN_KEY', name: 'Anthropic API', ok: true, month_to_date_usd: 41.7, period_start: '2026-12-01T00:00:00Z', fetched_at: NOW },
    { env: 'OPENAI_ADMIN_KEY', name: 'OpenAI API', ok: false, error: 'bad key' },
  ] },
})

const views = () => ({
  claude: { ok: true, accounts: [
    { key: 'anthropic:abc', name: 'Work', enabled: true, windows: [
      { label: 'Current session', used_percent: 83, resets_at: R5 },
      { label: 'Current week', used_percent: 41, resets_at: iso(3 * D) },
      { label: 'Opus week', used_percent: 12, scope: 'model' },
      { label: 'Weird', used_percent: 5 },
    ] },
    { key: 'anthropic:dup', name: 'Dup', duplicate: true, enabled: true, windows: [{ label: 'Current session', used_percent: 1 }] },
    { key: 'anthropic:env', name: 'env', api_key: true, enabled: true, windows: [] },
    { key: 'anthropic:off', name: 'Off', enabled: true, windows: [{ label: 'Current session', used_percent: 99 }] },
  ] },
  codex: { ok: true, accounts: [{ key: 'openai-codex:x', name: 'Codex', enabled: true, windows: [] }] },
})

test('alertRows: contract shapes for window, credit and budget rows; only keys with alerts on', () => {
  const alerts = resp({
    'anthropic:abc': { on: true, value: 80 }, 'anthropic:dup': { on: true, value: 80 }, 'anthropic:env': { on: true },
    'anthropic:off': { on: false, value: 80 }, 'openai-codex:x': { on: true, value: 80 },
    nous: { on: true, value: 5 }, ANTHROPIC_ADMIN_KEY: { on: true, value: 50 }, OPENAI_ADMIN_KEY: { on: true, value: 50 },
  })
  const rows = t.alertRows({ views: views(), status: status(), options: {}, alerts, fetchedAt: NOW })
  assert.deepEqual(rows.map(r => r.key), ['anthropic:abc', 'nous', 'ANTHROPIC_ADMIN_KEY'])
  assert.deepEqual(rows[0], { key: 'anthropic:abc', kind: 'window', name: 'Work', windows: [
    { label: '5h', used_pct: 83, reset_at: R5, fetched_at: NOW },
    { label: 'weekly', used_pct: 41, reset_at: rows[0].windows[1].reset_at, fetched_at: NOW },
    { label: 'weekly opus', used_pct: 12, reset_at: null, fetched_at: NOW },
  ] })
  assert.deepEqual(rows[1], { key: 'nous', kind: 'credit', name: 'Nous Portal', balance_usd: 4.2, fetched_at: NOW })
  assert.deepEqual(rows[2], { key: 'ANTHROPIC_ADMIN_KEY', kind: 'budget', name: 'Anthropic API', spend_usd: 41.7,
    period_start: '2026-12-01T00:00:00Z', fetched_at: NOW })
})

test('alertRows: Nous usage-window plan gives a window row from the gauges', () => {
  const options = { providers: [{ slug: 'nous', plan_usage: { gauges: [
    { label: 'day', left_fraction: 0.25, resets_at_ms: Date.parse('2026-12-19T00:00:00Z') },
    { label: 'top_tier', left_fraction: 0.9, scope: 'top_tier' },
  ] } }] }
  const rows = t.alertRows({ status: status(), options, alerts: resp({ nous: { on: true, value: 80 } }), fetchedAt: NOW })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'window')
  assert.deepEqual(rows[0].windows.map(w => [w.label, Math.round(w.used_pct), w.reset_at, w.fetched_at]), [
    ['daily', 75, '2026-12-19T00:00:00.000Z', NOW], ['monthly large', 10, null, NOW]])
})

test('alertRows: nothing when no alert is on, /alerts missing or unsupported; capped at 200', () => {
  const args = { views: views(), status: status(), options: {}, fetchedAt: NOW }
  assert.deepEqual(t.alertRows({ ...args, alerts: resp({ 'anthropic:abc': { on: false, value: 80 } }) }), [])
  assert.deepEqual(t.alertRows({ ...args, alerts: null }), [])
  assert.deepEqual(t.alertRows({ ...args, alerts: { supported: false, alerts: { 'anthropic:abc': { on: true } } } }), [])
  const many = Array.from({ length: 250 }, (_, i) => ({ key: `anthropic:k${i}`, name: `K${i}`, enabled: true, windows: [{ label: 'Current week', used_percent: 10 }] }))
  const alerts = resp(Object.fromEntries(many.map(a => [a.key, { on: true, value: 80 }])))
  assert.equal(t.alertRows({ views: { claude: { ok: true, accounts: many } }, alerts, fetchedAt: NOW }).length, 200)
})

test('evaluateAlerts: POSTs only when an alert is on and rows exist; never throws or rejects', async () => {
  const calls = []
  const rest = async (path, opts) => { calls.push([path, opts]); return { ok: true } }
  const rows = [{ key: 'nous', kind: 'credit', name: 'Nous Portal', balance_usd: 1, fetched_at: NOW }]
  assert.equal(t.evaluateAlerts(rest, resp({ nous: { on: false } }), rows), null)
  assert.equal(t.evaluateAlerts(rest, null, rows), null)
  assert.equal(t.evaluateAlerts(rest, resp({ nous: { on: true } }), []), null)
  assert.equal(t.evaluateAlerts(null, resp({ nous: { on: true } }), rows), null)
  assert.equal(calls.length, 0)
  await t.evaluateAlerts(rest, resp({ nous: { on: true } }), rows)
  assert.deepEqual(calls, [['/alerts/evaluate', { method: 'POST', body: { rows } }]])
  assert.equal(await t.evaluateAlerts(async () => { throw new Error('down') }, resp({ nous: { on: true } }), rows), null)
  assert.equal(t.evaluateAlerts(() => { throw new Error('sync') }, resp({ nous: { on: true } }), rows), null)
  assert.equal(t.anyAlertOn(resp({ a: { on: true } })), true)
  assert.equal(t.anyAlertOn(resp({ a: { on: false } })), false)
})

// ── wiring (source checks: the SDK stubs render nothing offline) ─────────────

test('wiring: every card gets an alert control, saved through POST /alerts, never the Save bar', () => {
  const page = SRC.slice(SRC.indexOf('function SettingsPage'), SRC.indexOf('// Pure helpers, for the offline tests'))
  assert.match(page, /alert: acc\.api_key \? null : alertEl\(acc\.key, alertKindFor\(acc\.key\)/)
  assert.match(page, /alert: alertEl\(slot\.env, 'budget'/)
  assert.match(page, /section\('nous', alertEl\('nous', nousAlertKind\(/)
  assert.match(page, /alertsQ\.error \? null : alertsQ\.data/)  // /alerts errors hide everything
  assert.doesNotMatch(page.slice(page.indexOf('async function save()'), page.indexOf('async function makeDefault')), /alerts/)
  assert.deepEqual(t.ALERTS_KEY, ['plan-usage-alerts'])
})

test('wiring: StatusGroup evaluates after status polls, fire-and-forget, guarded', () => {
  const group = SRC.slice(SRC.indexOf('function StatusGroup'), SRC.indexOf('// ── settings page styles'))
  assert.match(group, /dataUpdatedAt: statusUpdatedAt/)
  assert.match(group, /usePushAlertEvaluate\(profile, views, data, options, statusUpdatedAt, dataUpdatedAt\)/)
  assert.ok(group.indexOf('usePushAlertEvaluate(') < group.indexOf('if (error && !data)'), 'hook runs before any early return')
  const hook = SRC.slice(SRC.indexOf('function usePushAlertEvaluate'), SRC.indexOf('let _usageRetries'))
  assert.match(hook, /!anyAlertOn\(alerts\)\) return/)
  assert.match(hook, /try \{[\s\S]*evaluateAlerts\(_rest, alerts, alertRows\(/)
  assert.doesNotMatch(hook, /await /)
})

test('alert control: animated field (pu- classes), hint and status line', () => {
  const ctl = SRC.slice(SRC.indexOf('function AlertControl'), SRC.indexOf('function Tile('))
  assert.match(ctl, /cn\('pu-alert-body', m\.showField && 'pu-alert-open'\)/)
  assert.match(ctl, /'Push alerts'/)
  assert.match(ctl, /disabled: m\.disabled \|\| busy/)
  assert.match(ctl, /host\.notify\(/)
  assert.match(ctl, /className: cn\('pu-alert-status', m\.warn && 'pu-alert-warn'\)/)
})

test('alert control: switch and field go through the pure actions; pending focuses the field', () => {
  const ctl = SRC.slice(SRC.indexOf('function AlertControl'), SRC.indexOf('function Tile('))
  assert.match(ctl, /checked: m\.checked/)
  assert.match(ctl, /alertModel\(resp, alertKey, kind, \{ pending, error \}\)/)
  assert.match(ctl, /alertSwitchAction\(m, checked, raw\)/)
  assert.match(ctl, /alertFieldAction\(m, m\.pending, draft\)/)
  assert.match(ctl, /onBlur: onLeave/)
  assert.match(ctl, /getElementById\(inputId\)\?\.focus/)
  assert.match(ctl, /id: inputId/)
  assert.ok(ctl.indexOf('useEffect(') < ctl.indexOf('if (m.hidden) return null'), 'hooks run before the early return')
  assert.match(ctl, /saveAlert\(_rest, \{ key: alertKey, kind, on,/)  // kind reaches POST /alerts for nous
})
