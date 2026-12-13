// Offline tests for the Nous chip (usage-window plans vs credit plans):
// node --import ./tests/js/register.mjs --test tests/js/nous.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

const { _test: { nousChipModel, nousWindows, shortLabel } } = await import('../../desktop/plugin.js')

const H = 3_600_000
const gauge = (label, used, scope = 'all') => ({ label, left_fraction: 1 - used / 100, scope, resets_at_ms: Date.now() + 5 * H })
const options = (gauges, extra = {}) => ({ providers: [{ slug: 'nous', plan_usage: { kind: 'usage_window', plan: 'Plus', gauges, ...extra } }] })
const WINDOW = { ok: true, usage_window: true, topup_usd: 0, total_usd: 0, depleted: false,
  lines: ['Top-up credits: $0.00', 'Renews: Jan 3, 2027'] }

test('usage-window plan with $0 top-up is not a warning; gauges use short ids', () => {
  const m = nousChipModel(WINDOW, options([gauge('day', 40), gauge('week', 10), gauge('month', 20)]))
  assert.equal(m.tone, 'good')
  assert.equal(m.text, 'Nous day 40% · wk 10% · mo 20%')  // no "$0.00": a zero top-up is normal here
  assert.match(m.lines[0], /Plus\) · included usage/)
  assert.ok(m.lines.some(l => l.startsWith('Daily: 40% used')))
})

test('top-up balance is shown when there is one', () => {
  const m = nousChipModel({ ...WINDOW, topup_usd: 7.5 }, options([gauge('day', 5)]))
  assert.equal(m.text, 'Nous day 5% · $7.50')
})

test('tone follows the all-model limits; a full large-model limit only warns', () => {
  assert.equal(nousChipModel(WINDOW, options([gauge('day', 85)])).tone, 'warn')
  assert.equal(nousChipModel(WINDOW, options([gauge('day', 95)])).tone, 'bad')
  const top = nousChipModel(WINDOW, options([gauge('day', 10), gauge('top_tier', 100, 'top_tier')]))
  assert.equal(top.tone, 'warn')
  assert.match(top.text, /large 100%/)
})

test('all limits used with keep-going off is bad; paused included usage warns', () => {
  assert.equal(nousChipModel(WINDOW, options([gauge('day', 100)], { credits_pay: false })).tone, 'bad')
  assert.equal(nousChipModel(WINDOW, options([gauge('day', 10)], { paused_reason: 'payment_failed' })).tone, 'warn')
  assert.equal(nousChipModel({ ...WINDOW, depleted: true }, options([gauge('day', 10)])).tone, 'bad')
})

test('window plan before model.options arrives: no dollar figure pretending to be the plan', () => {
  const m = nousChipModel(WINDOW, null)
  assert.equal(m.text, 'Nous')
  assert.equal(m.tone, 'good')
})

test('without plan_usage the chip uses the backend-parsed gauges', () => {
  const n = { ...WINDOW, windows: [
    { label: 'Today', used_percent: 40, reset_text: 'resets in 4h', scope: 'all' },
    { label: 'Large models (monthly)', used_percent: 100, reset_text: null, scope: 'top_tier' }] }
  const m = nousChipModel(n, { providers: [{ slug: 'nous' }] })
  assert.equal(m.text, 'Nous day 40% · large 100%')
  assert.equal(m.tone, 'warn')
  assert.ok(m.lines.includes('Today: 40% used · resets in 4h'))
})

test('never signed in to Nous: no chip; paused with nothing to pay: bad', () => {
  assert.equal(nousChipModel({ ok: false, signed_out: true, error: 'x' }, null), null)
  assert.equal(nousChipModel(WINDOW, options([gauge('day', 10)], { paused_reason: 'payment_failed', credits_pay: false })).tone, 'bad')
})

test('percent text floors like core', () => {
  assert.equal(nousChipModel(WINDOW, options([gauge('day', 99.6)])).text, 'Nous day 99%')
})

test('credit plan keeps the dollar balance and the under-$1 warning', () => {
  const credit = { ok: true, usage_window: false, total_usd: 0.4, depleted: false, lines: ['Total usable: $0.40'] }
  const m = nousChipModel(credit, { providers: [{ slug: 'nous' }] })
  assert.equal(m.text, 'Nous $0.40')
  assert.equal(m.tone, 'warn')
  assert.equal(nousChipModel({ ...credit, total_usd: 15.5 }, null).tone, 'good')
})

test('depleted line is not duplicated when Hermes already printed a status line', () => {
  const dep = { ok: true, total_usd: 0, depleted: true, lines: ['Status: access depleted — top up to restore'] }
  const m = nousChipModel(dep, null)
  assert.equal(m.tone, 'bad')
  assert.equal(m.lines.filter(l => /depleted|paused/i.test(l || '')).length, 1)
})

test('loading and error states', () => {
  assert.equal(nousChipModel(null, null).tone, 'muted')
  assert.deepEqual(nousChipModel({ ok: false, error: 'x' }, null).lines, ['Nous Portal', 'x'])
})

test('short labels: large-model monthly is not the month gauge; daily is day', () => {
  assert.equal(shortLabel('Large models (monthly)'), 'large')
  assert.equal(shortLabel('Daily'), 'day')
  assert.equal(shortLabel('Weekly'), 'wk')
  assert.equal(shortLabel('Session (5h)'), '5h')
  assert.deepEqual(nousWindows(options([gauge('mystery', 50)])).windows[0].short, 'myst')
})
