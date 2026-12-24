// Offline tests for the Settings page stylesheet and registration:
// node --import ./tests/js/register.mjs --test tests/js/styles.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const sdk = await import('@hermes/plugin-sdk')
const mod = await import('../../desktop/plugin.js')
const t = mod._test
const SRC = readFileSync(new URL('../../desktop/plugin.js', import.meta.url), 'utf8')
const JS = SRC.replace(t.CSS, '')                           // the source without the stylesheet text
const ID_NAMES = new Set(['pu-styles', 'pu-grad-area', 'pu-grad-bar'])

const cssClasses = () => new Set([...t.CSS.matchAll(/\.(-?[a-zA-Z_][\w-]*)/g)].map(m => m[1]).filter(c => c !== 'dark'))
const jsClasses = () => new Set([...JS.matchAll(/(?<![-\w])pu-[a-z0-9-]+/g)].map(m => m[0]).filter(c => !ID_NAMES.has(c)))

test('stylesheet: every class, var, keyframes, container and url(#id) is pu- prefixed', () => {
  assert.equal(t.STYLE_ID, 'pu-styles')
  const classes = cssClasses()
  assert.ok(classes.size > 40)
  assert.deepEqual([...classes].filter(c => !c.startsWith('pu-')), [])
  assert.deepEqual([...t.CSS.matchAll(/--([\w-]+)\s*:/g)].map(m => m[1]).filter(v => !v.startsWith('pu-')), [])
  assert.deepEqual([...t.CSS.matchAll(/var\(--([\w-]+)/g)].map(m => m[1]).filter(v => !v.startsWith('pu-') && !v.startsWith('ui-') && !v.startsWith('font-')), [])
  assert.deepEqual([...t.CSS.matchAll(/@keyframes\s+([\w-]+)/g)].map(m => m[1]).filter(k => !k.startsWith('pu-')), [])
  assert.deepEqual([...t.CSS.matchAll(/animation(?:-name)?:\s*([\w-]+)/g)].map(m => m[1]).filter(a => a !== 'none' && !a.startsWith('pu-')), [])
  assert.deepEqual([...t.CSS.matchAll(/url\(#([\w-]+)\)/g)].map(m => m[1]).sort(), ['pu-grad-area', 'pu-grad-bar'])
  for (const id of ['pu-grad-area', 'pu-grad-bar']) assert.ok(JS.includes(`id: '${id}'`), id)
  assert.match(t.CSS, /container:pu\/inline-size/)
  assert.deepEqual([...t.CSS.matchAll(/@container\s+([\w-]+)/g)].map(m => m[1]), ['pu'])
  assert.match(t.CSS, /:root:not\(\.dark\) \.pu-root\{/)
  assert.match(t.CSS, /--pu-warn:var\(--ui-status-warning,var\(--ui-yellow\)\)/)
})

test('stylesheet: theme tokens only, no endless animation, no backdrop blur, reduced motion honoured', () => {
  assert.doesNotMatch(t.CSS, /#[0-9a-f]{3,8}\b|\brgba?\(|\bhsla?\(|\b(white|black)\b(?!-)/i)
  assert.doesNotMatch(t.CSS, /infinite|backdrop-filter/)
  assert.doesNotMatch(t.CSS, /grid-cols-\[/)
  assert.match(t.CSS, /@media \(prefers-reduced-motion:reduce\)\{[^}]*animation:none!important;transition:none!important/)
  assert.doesNotMatch(t.CSS, /\.pu-head\{[^}]*padding-right/)
  assert.doesNotMatch(t.CSS, /@container pu \(min-width/)   // RTU's head right padding is not copied
})

test('push alerts: the threshold field opens with a short transition and is hidden when closed', () => {
  assert.match(t.CSS, /\.pu-alert-body\{[^}]*grid-template-rows:0fr;[^}]*visibility:hidden;[^}]*transition:grid-template-rows \.22s/)
  assert.match(t.CSS, /\.pu-alert-open\{grid-template-rows:1fr;opacity:1;transform:none;visibility:visible/)
  assert.match(t.CSS, /\.pu-alert-inner\{[^}]*min-height:0;overflow:hidden/)
  assert.match(t.CSS, /\.pu-alert-warn\{color:var\(--pu-warn\)\}/)
  assert.match(t.CSS, /\.pu-root,\.pu-root \*\{animation:none!important;transition:none!important\}/)  // reduced motion covers it
})

test('every pu- class in the CSS is used in the JS, and vice versa', () => {
  const css = cssClasses()
  const js = jsClasses()
  assert.deepEqual([...css].filter(c => !js.has(c)), [], 'CSS classes never used')
  assert.deepEqual([...js].filter(c => !css.has(c)), [], 'JS classes without a style')
})

function fakeDoc() {
  const nodes = []
  const head = { appendChild(el) { nodes.push(el); el.parentNode = head } }
  return {
    nodes, head,
    createElement: () => ({ id: '', textContent: '', parentNode: null, remove() { const i = nodes.indexOf(this); if (i >= 0) nodes.splice(i, 1); this.parentNode = null } }),
    getElementById: id => nodes.find(n => n.id === id) || null,
  }
}

test('styles: injected once, a hot reload replaces the old copy, dispose removes only its own', () => {
  const doc = fakeDoc()
  const off1 = t.injectStyles(doc)
  assert.equal(doc.nodes.length, 1)
  assert.equal(doc.nodes[0].id, 'pu-styles')
  assert.equal(doc.nodes[0].textContent, t.CSS)
  const off2 = t.injectStyles(doc)
  assert.equal(doc.nodes.length, 1)
  off1()
  assert.equal(doc.nodes.length, 1)
  off2()
  assert.equal(doc.nodes.length, 0)
  assert.equal(typeof t.injectStyles(null), 'function')
})

function fakeCtx({ settingsPage = true } = {}) {
  const ctx = { regs: [], pages: [], events: [], disposers: [], rest: async () => ({}), storage: { get: () => [], set() {} },
    register(c) { this.regs.push(c) }, onEvent(name, fn) { this.events.push([name, fn]) }, onDispose(fn) { this.disposers.push(fn) } }
  if (settingsPage) ctx.registerSettingsPage = function (p) { this.pages.push(p) }
  return ctx
}

test('register(): same areas as before, stylesheet removed through ctx.onDispose', () => {
  const ctx = fakeCtx()
  mod.default.register(ctx)
  assert.deepEqual(ctx.regs.map(r => [r.id, r.area]), [['chips', 'right'], ['open-settings', 'palette'], ['refresh', 'palette']])
  assert.deepEqual(ctx.pages.map(p => [p.id, p.title, p.icon]), [['settings', 'Plan Usage', 'pulse']])
  assert.deepEqual(ctx.events.map(e => e[0]), [...t.CHAT_EVENTS, 'plugin.plan-usage.settings.changed'])
  assert.equal(ctx.disposers.length, 1)
  assert.equal(typeof ctx.disposers[0], 'function')
  const old = fakeCtx({ settingsPage: false })
  mod.default.register(old)
  assert.deepEqual(old.regs.map(r => [r.id, r.area]), [['chips', 'right'], ['settings', 'settings'], ['open-settings', 'palette'], ['refresh', 'palette']])
})

test('settings.changed does not invalidate the usage trends query', async () => {
  const ctx = fakeCtx()
  mod.default.register(ctx)
  const keys = []
  const orig = sdk.queryClient.invalidateQueries
  sdk.queryClient.invalidateQueries = async ({ queryKey }) => { keys.push(queryKey[0]) }
  try { ctx.events.find(e => e[0] === 'plugin.plan-usage.settings.changed')[1]() } finally { sdk.queryClient.invalidateQueries = orig }
  assert.deepEqual(keys, ['plan-usage-status', 'plan-usage-config'])
  assert.ok(!keys.includes(t.USAGE_TRENDS_KEY[0]))
  assert.deepEqual(t.USAGE_TRENDS_KEY, ['plan-usage-trends'])
})

test('usage request: profile-scoped key, 5 min stale, no focus refetch, no interval; refresh forces', () => {
  assert.match(JS, /queryKey: key, queryFn: \(\) => _rest\('\/usage', \{ timeoutMs: 30_000 \}\), staleTime: 300_000, refetchOnWindowFocus: false \}/)
  assert.match(JS, /const key = scoped\(USAGE_TRENDS_KEY, profile\)/)
  assert.match(JS, /_rest\('\/usage\?force=1'/)
  assert.doesNotMatch(JS, /new Date\(\s*['"`]?\d{4}-|new Date\(d(ay)?\b/)   // day strings are never parsed
  assert.doesNotMatch(JS.slice(JS.indexOf('function UsageSection'), JS.indexOf('// ── settings page (Settings')), /refetchInterval/)
})
