// Offline tests for profile-scoped caching and the right-click settings shortcut:
// node --import ./tests/js/register.mjs --test tests/js/profile.test.mjs
import test from 'node:test'
import assert from 'node:assert/strict'

const { host } = await import('@hermes/plugin-sdk')
const { _test: { currentProfile, scoped, openSettings } } = await import('../../desktop/plugin.js')

function atom(value) {
  const subs = new Set()
  return {
    get: () => value,
    listen: cb => { subs.add(cb); return () => subs.delete(cb) },
    set(v) { value = v; for (const cb of subs) cb(v) }
  }
}

test('without host.state.profile (older Desktop) every cache shares one scope', () => {
  delete host.state
  assert.equal(currentProfile(), '')
  host.state = { profile: { get: () => 'work' } }  // no listen(): not a usable atom
  assert.equal(currentProfile(), '')
  delete host.state
})

test('caches are keyed by the active profile, so a switch never shows the old profile', () => {
  const profile = atom('default')
  host.state = { profile }
  const before = scoped(['plan-usage-status'], currentProfile())
  profile.set('work')
  const after = scoped(['plan-usage-status'], currentProfile())
  assert.deepEqual(before, ['plan-usage-status', 'default'])
  assert.deepEqual(after, ['plan-usage-status', 'work'])
  assert.notDeepEqual(before, after)
  // invalidateQueries({ queryKey: ['plan-usage-status'] }) still matches both by prefix.
  assert.deepEqual(after.slice(0, 1), ['plan-usage-status'])
  delete host.state
})

test('right-click on a chip opens the Plan Usage settings page instead of the browser menu', () => {
  const seen = []
  const navigate = host.navigate
  host.navigate = href => seen.push(href)
  let prevented = false
  openSettings({ preventDefault: () => { prevented = true } })
  host.navigate = navigate
  assert.equal(prevented, true)
  assert.deepEqual(seen, ['plan-usage'])  // the stub's pluginSettingsHref returns the plugin id
})
