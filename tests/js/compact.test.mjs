// Offline tests for used/remaining, the compact layouts and the accounts popover:
// node --import ./tests/js/register.mjs --test tests/js/compact.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

const { _test: t } = await import('../../desktop/plugin.js')

const H = 3_600_000, D = 24 * H
const iso = ms => new Date(Date.now() + ms).toISOString()
const CC = 'claude-subscription-directsdk-experimental'
const win = (label, used, ms) => ({ label, used_percent: used, resets_at: iso(ms) })
const ws = (h, w) => [win('5h', h, 2 * H), win('Weekly', w, 3 * D)]
const row = (key, name, extra = {}) => ({ key, name, pool_label: name, enabled: true, ...extra })
const codexRow = { slug: 'openai-codex', name: 'OpenAI Codex', models: ['gpt-x', 'shared'] }

/** A codex view from [name, usage account] pairs, joined the way the status bar does it. */
function view(accounts, { strategy = 'fill_first', rows = {} } = {}) {
  const section = { ok: true, strategy, accounts: accounts.map(([name], i) => row(`openai-codex:${name}`, name, { is_default: i === 0, ...rows[name] })) }
  const usage = { accounts: accounts.map(([label, a]) => ({ label, state: 'ready', windows: [], ...a })) }
  const options = { provider: 'openai-codex', providers: [{ ...codexRow, usage }] }
  return { views: { codex: t.sectionView({ codex: section }, options, 'codex') }, options }
}
const WORK = ['Work', { windows: ws(41, 90) }], HOME = ['Home', { windows: ws(8, 22) }]
const OUT = ['Work', { windows: ws(100, 60), state: 'limited', resets_at: iso(2 * H) }]
const PAUSED = ['Home', { state: 'limited', resets_at: iso(H) }]
const chat = (route, ctx) => t.chatChipModel(route, ctx)
const CODEX = { slug: 'openai-codex', name: 'OpenAI Codex' }

test('remaining: floor, 0% only when used up, never 100% once anything is used, guarded Claude stays marked', () => {
  const r = used => t.winPct({ used_percent: used }, 'remaining')
  assert.deepEqual([0, 0.2, 10, 41, 90, 99.6, 100, 140].map(r), ['100%', '99%', '90%', '59%', '10%', '<1%', '0%', '0%'])
  assert.equal(t.winPct({ used_percent: 1, suspect: true }, 'remaining'), '99%?')
  assert.equal(r(undefined), '—')
  assert.equal(t.winPct({ used_percent: 41 }), '41%')
})

test('numbers mode changes the text only: tone, state and warnings are the same', () => {
  const { views } = view([WORK, HOME])
  const [acc] = views.codex.accounts
  const used = t.accountModel(acc, 'ChatGPT / Codex', 'openai-codex'), rem = t.accountModel(acc, 'ChatGPT / Codex', 'openai-codex', 'remaining')
  assert.equal(used.text, 'Work 5h 41% · wk 90%')
  assert.equal(rem.text, 'Work 5h 59% · wk 10% remaining')
  assert.equal(used.tone, 'bad')
  assert.equal(rem.tone, 'bad')
  assert.ok(rem.lines.some(l => /^Weekly: 10% remaining · resets in 3d · Runs out in ~11h$/.test(l)), rem.lines.join('\n'))
  assert.equal(t.numbersMode({ numbers: 'junk' }), 'used')
  assert.equal(t.numbersMode(null), 'used')
  assert.match(t.liveAccount(acc, 'openai-codex', 'remaining'), /wk 10% remaining$/)
})

test('pace: spare, just enough or runs out, from the average since the window started', () => {
  const now = Date.now(), p = (label, used, ms, extra) => t.pace({ label, used_percent: used, resets_at: new Date(now + ms).toISOString(), ...extra }, now)
  assert.deepEqual([p('Weekly', 90, 3 * D).kind, p('Weekly', 90, 3 * D).text], ['out', 'Runs out in ~11h'])
  assert.equal(p('Weekly', 22, 5 * D).text, '~23% spare at reset')
  assert.equal(p('5h', 41, 2 * H).text, '~32% spare at reset')
  assert.equal(p('5h', 90, H).text, 'Runs out in ~27m')
  assert.equal(p('Current week', 40, 5 * D).text, 'Runs out in ~3d')
  assert.equal(p('Monthly', 50, 15 * D).text, 'Just enough until reset')
  assert.equal(p('Weekly', 0, 3 * D).text, '~100% spare at reset')
  // nothing sound to say
  assert.equal(p('Weekly', 5, 6.5 * D), null)                       // too early
  assert.equal(p('5h', 3, 4.5 * H), null)
  assert.equal(p('Weekly', 100, D), null)                           // used up: the row says so
  assert.equal(p('Weekly', 40, -H), null)                           // reset passed
  assert.equal(p('5h', 40, 9 * H), null)                            // longer than the window
  assert.equal(p('Current session', 1, H, { suspect: true }), null)
  assert.equal(p('Something', 40, H), null)
  assert.equal(p('Weekly', null, D), null)
  assert.equal(p('Weekly', undefined, D), null)
  assert.equal(t.pace({ label: 'Weekly', used_percent: 40, resets_at: null }), null)
  assert.equal(t.pace(null), null)
})

test('pace: same verdict in both number modes, the mark follows the bar', () => {
  const { views } = view([WORK, HOME])
  const [u, r] = ['used', 'remaining'].map(m => t.panelModel(views, m)[0].rows[0].windows[1])
  assert.equal(u.pace.text, r.pace.text)
  assert.deepEqual([t.paceMark(u.pace, 'used'), t.paceMark(r.pace, 'remaining')], [57, 43])
  assert.deepEqual([u.width, r.width], [90, 10])  // past the line when used, short of it when remaining
  assert.equal(u.tone, r.tone)
})

test('Nous gauges follow the numbers mode, dollars do not', () => {
  const options = { providers: [{ slug: 'nous', plan_usage: { gauges: [{ label: 'day', left_fraction: 0.95 }, { label: 'week', left_fraction: 0.1 }] } }] }
  const n = { ok: true, topup_usd: 5, lines: [] }
  const used = t.nousChipModel(n, options), rem = t.nousChipModel(n, options, 'remaining')
  assert.equal(used.text, 'Nous day 5% · wk 90% · $5.00')
  assert.equal(rem.text, 'Nous day 95% · wk 10% remaining · $5.00')
  assert.equal(used.tone, rem.tone)
})

test('chat route: an existing chat shows only its own answer, never a guess', () => {
  const options = { provider: 'anthropic', providers: [codexRow, { slug: 'anthropic', name: 'Anthropic', models: ['claude-x', 'shared'] }] }
  assert.deepEqual(t.chatRoute({ sessionId: 's1', options, model: 'gpt-x' }), { loading: true })
  assert.deepEqual(t.chatRoute({ sessionId: 's1', options, model: 'gpt-x', failed: true }), { unknown: true })
  assert.deepEqual(t.chatRoute({ sessionId: 's1', options, model: 'claude-x', answer: { provider: 'openai-codex' } }), CODEX)
  // a saved chat still opening has no live id, and the model is still the last chat's
  assert.deepEqual(t.chatRoute({ storedId: 'saved', options, model: 'claude-x' }), { loading: true })
  // a chat with no session yet: matched by its model
  assert.equal(t.chatRoute({ options, model: 'gpt-x' }).slug, 'openai-codex')
  const both = t.chatRoute({ options, model: 'shared' })                      // two could: name neither
  assert.deepEqual(both, { unknown: true, draft: true })
  assert.match(chat(both, {}).lines[0], /Several providers/)
  assert.equal(t.chatRoute({ options, model: '' }).slug, 'anthropic')
  assert.deepEqual(t.chatRoute({}), { loading: true })
})

test('a model picked in the open chat shows at once, whatever an older agent still answers', () => {
  const S = 's-pick', options = { provider: 'anthropic', providers: [codexRow, { slug: 'anthropic', name: 'Anthropic', models: [] }] }
  const slug = answer => t.chatRoute({ sessionId: S, options, answer, heard: t._heard.get(S) || null }).slug
  const say = (type, payload, at) => t.hearChat({ type, session_id: S, payload }, at)
  assert.equal(slug({ provider: 'anthropic', at: 100 }), 'anthropic')
  say('session.updated', { operation: 'model', model: 'gpt-x', provider: 'openai-codex' }, 200)
  assert.equal(slug({ provider: 'anthropic', at: 100 }), 'openai-codex')
  assert.equal(slug({ provider: 'anthropic', at: 300 }), 'openai-codex')   // asked after the pick, before the turn: the old agent
  say('session.info', { provider: 'anthropic' }, 310)                      // an idle publish from the old agent
  assert.equal(slug({ provider: 'anthropic', at: 300 }), 'openai-codex')
  say('message.complete', {}, 400)
  assert.equal(slug(null), 'openai-codex')
  assert.equal(slug({ provider: 'nous', at: 500 }), 'nous')                // the turn fell back: the newer answer wins
  say('session.info', { provider: 'openai-codex' }, 600)
  assert.equal(slug({ provider: 'nous', at: 500 }), 'openai-codex')
  assert.equal(t.chatRoute({ sessionId: 'other', options }).loading, true)  // never leaks into another chat
})

test('the first answer asked after a finished turn beats the pick, an older one never does', () => {
  const S = 's-late', options = { providers: [] }
  t.hearChat({ type: 'session.updated', session_id: S, payload: { operation: 'model', provider: 'openai-codex' } }, 200)
  t.hearChat({ type: 'message.complete', session_id: S, payload: {} }, 400)
  const slug = at => t.chatRoute({ sessionId: S, options, answer: { provider: 'anthropic', at }, heard: t.heardFor(S) }).slug
  assert.equal(slug(300), 'openai-codex')
  assert.equal(slug(401), 'anthropic')
})

test('an announcement from another profile or connection with the same chat id is ignored', () => {
  t._heard.clear()
  t.hearChat({ type: 'session.updated', session_id: 'x', profile: 'a', connectionId: 'c1', payload: { operation: 'model', provider: 'nous' } })
  assert.equal(t.heardFor('x', 'a', 'c1').provider, 'nous')
  assert.equal(t.heardFor('x', 'b', 'c1'), null)
  assert.equal(t.heardFor('x', 'a', 'c2'), null)
  assert.equal(t.heardFor('x', 'a').provider, 'nous')
  t._heard.clear()
})

test('usage is asked for the profile the account names come from, never for another connection', async () => {
  const sdk = await import('@hermes/plugin-sdk'), asked = [], { request, state } = sdk.host
  const atom = v => ({ get: () => v, listen: () => () => {} })
  try {
    sdk.host.request = async (m, p) => { asked.push([m, p]); return {} }
    sdk.host.state = { profile: atom('team') }
    await t.fetchOptions()
    sdk.host.state = {}
    await t.fetchOptions()
    assert.deepEqual(asked, [['model.options', { profile: 'team' }], ['model.options', {}]])
    sdk.host.state = { profile: atom('team'), connectionId: atom('local'), focusedSessionOwner: atom({ connectionId: 'remote', profile: 'team' }) }
    await assert.rejects(t.fetchOptions(), /another Hermes connection/)
    assert.equal(asked.length, 2)
  } finally { sdk.host.request = request; sdk.host.state = state }
})

test('a 30-day window keeps its name after a restart; a guessed weekly one has no pace', () => {
  const store = {}, session = ms => ({ label: 'Session', used_percent: 60, resets_at: iso(ms) })
  t.setStorage({ get: (k, d) => store[k] ?? d, set: (k, v) => { store[k] = JSON.parse(JSON.stringify(v)) } })
  t._monthlyResets.clear()
  assert.equal(t.fixWindow(session(3 * D), 'openai-codex:free').label, 'Weekly')
  assert.equal(t.pace(t.fixWindow(session(3 * D), 'openai-codex:free')), null)
  assert.equal(t.fixWindow(session(20 * D), 'openai-codex:free').label, 'Monthly')
  t._monthlyResets.clear()          // restart: only storage is left
  t.loadMonthly()
  assert.equal(t.fixWindow(session(20 * D), 'openai-codex:free').label, 'Monthly')
  const at = [...t._monthlyResets.values()][0]
  assert.ok(Math.abs(at - (Date.now() + 20 * D)) < 5000)
  t._monthlyResets.set('openai-codex:free|session', Date.now() + 3 * D)
  assert.equal(t.pace(t.fixWindow(session(3 * D), 'openai-codex:free')).text, '~33% spare at reset')
  store['monthly.v1'] = [null, 'x', ['k', 'bad']]
  t.loadMonthly()
  t._monthlyResets.clear()
  t.setStorage(null)
})

test('announcements that name no committed provider change nothing', () => {
  t._heard.clear()
  for (const e of [null, {}, { type: 'session.info', session_id: 'x' }, { type: 'session.info', session_id: 'x', payload: { provider: '' } },
    { type: 'session.info', payload: { provider: 'nous' } }, { type: 'message.complete', session_id: 'x' },
    { type: 'session.updated', session_id: 'x', payload: { operation: 'reasoning', provider: 'nous' } },
    { type: 'session.updated', session_id: 'x', payload: { operation: 'model', status: 'confirmation_required', committed_provider: 'nous' } }]) t.hearChat(e)
  assert.equal(t._heard.size, 0)
  for (let i = 0; i < 250; i++) t.hearChat({ type: 'session.info', session_id: `s${i}`, payload: { provider: 'nous' } })
  assert.equal(t._heard.size, 200)
  assert.ok(t._heard.has('s249') && !t._heard.has('s0'))
  t._heard.clear()
})

test('reset text between one and two days stays short', () => {
  assert.equal(t.fmtReset(iso(47 * H + 39 * 60_000)), 'resets in 1d 23h')
  assert.equal(t.fmtReset(iso(23 * H + 5 * 60_000)), 'resets in 23h 5m')
  assert.equal(t.fmtReset(iso(3 * D)), 'resets in 3d')
})

test('current chat: the account Hermes uses next, and it follows the pool', () => {
  assert.equal(chat(CODEX, view([WORK, HOME])).text, 'Work 5h 41% · wk 90%')
  assert.equal(chat(CODEX, view([HOME, WORK])).text, 'Home 5h 8% · wk 22%')          // after a star click
  const fell = chat(CODEX, view([OUT, HOME]))
  assert.equal(fell.text, 'Home 5h 8% · wk 22%')                                     // fallback
  assert.ok(fell.lines.includes('In use as fallback'))
  assert.equal(chat(CODEX, view([OUT, PAUSED])).text, 'ChatGPT · none available')
  assert.equal(chat(CODEX, view([OUT, ['Home', OUT[1]]])).text, 'ChatGPT · all out')
  assert.equal(chat(CODEX, view([OUT])).text, 'Work 5h 100% · wk 60%')               // one account keeps its figures
})

test('current chat: no account is claimed when Hermes rotates', () => {
  const m = chat(CODEX, view([WORK, HOME], { strategy: 'round_robin' }))
  assert.equal(m.text, 'ChatGPT · 2 accounts')
  assert.equal(chat(CODEX, view([WORK], { strategy: 'round_robin' })).text, 'Work 5h 41% · wk 90%')
  const [g] = t.panelModel(view([WORK, HOME], { strategy: 'round_robin' }).views, 'used')
  assert.match(g.note, /round_robin/)
  assert.deepEqual(g.rows.map(r => [r.star, r.in_use]), [[null, false], [null, false]])
})

test('current chat: hidden account in use is still named; other providers and states say what they are', () => {
  assert.equal(chat(CODEX, view([WORK, HOME], { rows: { Work: { enabled: false } } })).text, 'Work 5h 41% · wk 90%')
  assert.equal(chat({ slug: 'openrouter', name: 'OpenRouter' }, {}).text, 'OpenRouter · no plan limits')
  assert.equal(chat(CODEX, {}).text, 'ChatGPT · hidden')
  assert.equal(chat({ loading: true }, {}).text, 'Plan …')
  assert.equal(chat({ unknown: true }, {}).text, 'Plan usage')
  assert.equal(chat({ slug: 'nous', name: 'Nous' }, { data: { nous: { ok: false, signed_out: true } } }).text, 'Nous · no plan data')
  assert.equal(chat(CODEX, view([['Key', {}]], { rows: { Key: { api_key: true } } })).text, 'Key · API key')
  assert.equal(chat(CODEX, { views: { codex: { ok: false, error: 'x', accounts: [], order: null } } }).text, 'ChatGPT !')
  assert.equal(chat(CODEX, { views: { codex: { ok: true, accounts: [], order: t.poolOrder([], 'fill_first') } } }).text, 'ChatGPT · no account')
})

test('popover: pool order, stars, states, bars drain in remaining mode', () => {
  const { views } = view([OUT, HOME, ['Spare', { state: 'unknown' }], ['Old', { state: 'unavailable' }]], { rows: { Old: { dead: true } } })
  const [g] = t.panelModel(views, 'remaining')
  assert.deepEqual(g.rows.map(r => [r.name, r.star, r.in_use]), [['Work', 'on', false], ['Home', 'off', true], ['Spare', 'off', false], ['Old', null, false]])
  assert.match(g.rows[0].state, /^Limit reached/)
  assert.equal(g.rows[1].state, 'In use as fallback')
  assert.equal(g.rows[2].empty, 'No usage data yet')
  assert.equal(g.rows[3].state, 'Signed out')
  assert.deepEqual(g.rows[1].windows.map(w => [w.short, w.pct, w.width, w.tone]), [['5h', '92%', 92, 'good'], ['wk', '78%', 78, 'good']])
  assert.deepEqual(t.panelModel(views, 'used')[0].rows[1].windows.map(w => w.width), [8, 22])
})

test('popover: a lone account and a login outside the pool have no star; per-model caps go under the name', () => {
  assert.equal(t.panelModel(view([WORK]).views, 'used')[0].rows[0].star, null)
  const cc = t.sectionView({ claude_code: { ok: true, strategy: 'fill_first', accounts: [row(`${CC}:login`, 'Team', { login: true, is_default: true })] } },
    { providers: [{ slug: CC, usage: { windows: [win('Current session', 10, H), win('Current week', 20, D), win('Opus week', 30, D)] } }] }, 'claude_code')
  const [g] = t.panelModel({ claude_code: cc }, 'used')
  assert.equal(g.rows[0].star, null)
  assert.equal(g.rows[0].state, 'In use')
  assert.equal(g.rows[0].windows.length, 2)
  assert.deepEqual(g.rows[0].extra, ['Opus week 30% used'])
})

test('popover: hidden, duplicate and API-key rows are left out; a broken section says so', () => {
  const { views } = view([WORK, HOME], { rows: { Home: { enabled: false } } })
  const [g] = t.panelModel(views, 'used')
  assert.deepEqual(g.rows.map(r => r.name), ['Work'])
  assert.equal(g.rows[0].star, 'on')  // the hidden account still counts for the order
  assert.deepEqual(t.panelModel({ claude: { ok: false, error: 'boom', accounts: [], order: null } }, 'used').map(x => x.error), ['boom'])
  assert.deepEqual(t.panelModel({}, 'used'), [])
})

test('star: success, Hermes keeping another account first, and errors', async () => {
  const calls = []
  const reply = r => t.setRest(async (path, opts) => { calls.push([path, opts.body]); if (r instanceof Error) throw r; return r })
  const go = () => t.setDefaultAccount({ key: 'openai-codex:b' }, 'Home', 'ChatGPT / Codex')
  reply({ ok: true }); assert.deepEqual(await go(), { ok: true, kind: 'success', message: 'Home is now the default ChatGPT / Codex account' })
  reply({ ok: false, note: 'kept' }); assert.deepEqual(await go(), { ok: false, kind: 'warning', message: 'kept' })
  reply({ ok: false, error: 'gone' }); assert.deepEqual(await go(), { ok: false, kind: 'error', message: 'gone' })
  reply(new Error('down')); assert.deepEqual(await go(), { ok: false, kind: 'error', message: 'down' })
  reply(null); assert.equal((await go()).ok, false)
  assert.deepEqual(calls[0], ['/default', { key: 'openai-codex:b' }])
  t.setRest(null)
})
