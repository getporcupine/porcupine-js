import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createProfiles } from '../src/profiles.ts'

function client(options = {}) {
  const events = []
  let id = 'anon'
  const { methods, properties } = createProfiles({
    enabled: true, active: () => true, currentId: () => id, anonymousId: id,
    uuid: () => 'fresh', changeId(next) { id = next },
    send(...event) { events.push(event); return true },
    ...options,
  })
  return { ...methods, properties, events, id: () => id }
}

test('linking requires an explicit request and cannot cross accounts', () => {
  const pc = client()
  assert.equal(pc.identify('account', { plan: 'paid' }, { linkAnonymous: true, setOnce: { source: 'web' } }), true)
  assert.equal(pc.identify('account', {}, { linkAnonymous: true }), true)
  assert.equal(pc.identify('other', {}, { linkAnonymous: true }), false)
  assert.equal(pc.id(), 'account')
  assert.equal(pc.alias('account'), false)
  assert.equal(pc.alias('old-id'), true)
  assert.equal(pc.set({ plan: 'free' }), true)
  assert.equal(pc.setOnce({ source: 'ads' }), true)
  assert.equal(pc.unset('plan'), true)
  assert.deepEqual(pc.events, [
    ['$identify', { $anon_distinct_id: 'anon', $set: { plan: 'paid' }, $set_once: { source: 'web' } }, 'account'],
    ['$identify', {}, 'account'],
    ['$create_alias', { alias: 'old-id' }, 'account'],
    ['$set', { $set: { plan: 'free' } }, 'account'],
    ['$set_once', { $set_once: { source: 'ads' } }, 'account'],
    ['$unset', { $unset: ['plan'] }, 'account'],
  ])
  pc.reset()
  assert.equal(pc.id(), 'fresh')
  assert.equal(pc.identify('other'), true)
  assert.deepEqual(pc.events.at(-1), ['$identify', {}, 'other'])
  assert.equal(client({ anonymousId: undefined }).identify('new', {}, { linkAnonymous: true }), false)
})

test('membership and registered properties are snapshots and reset on logout', () => {
  const pc = client()
  const input = { plan: { tier: 1 } }
  pc.register(input)
  input.plan.tier = 3
  pc.registerOnce({ plan: false, extra: true })
  assert.deepEqual(pc.properties(), { plan: { tier: 1 }, extra: true })
  pc.unregister('extra')
  assert.equal(pc.group('company', 'x', { employees: 4 }), true)
  assert.equal(pc.group('team', 17), true)
  assert.deepEqual(pc.properties(), { plan: { tier: 1 }, $groups: { company: 'x', team: '17' } })
  assert.deepEqual(pc.events, [['$groupidentify', { $group_type: 'company', $group_key: 'x', $group_set: { employees: 4 } }, 'anon']])
  pc.reset()
  assert.deepEqual(pc.properties(), {})
})

test('blocked or rejected commands do not change identity or membership', () => {
  const rejected = client({ send: () => false })
  assert.equal(rejected.identify('account'), false)
  assert.equal(rejected.id(), 'anon')
  assert.equal(rejected.group('team', 'x', { size: 2 }), false)
  assert.deepEqual(rejected.properties(), {})
  for (const pc of [client({ enabled: false }), client({ active: () => false }), client({ currentId: () => '$posthog_cookieless' })]) {
    const traits = { get secret() { assert.fail('inspected blocked traits') } }
    assert.equal(pc.identify('account', traits), false)
    assert.equal(pc.set(traits), false)
    assert.equal(pc.group('team', 'x', traits), false)
    assert.equal(pc.alias('other'), false)
    assert.deepEqual(pc.events, [])
  }
})

test('rejects serialized controls, invalid identifiers and oversized traits', () => {
  const pc = client()
  for (const id of [' ', 'cookieless_123', '$posthog_cookieless', 'é'.repeat(501)]) {
    assert.equal(pc.identify(id), false)
  }
  for (const props of [
    { nested: [{ $set: { x: 1 } }] }, { toJSON: () => ({ $groups: {} }) },
    { distinct_id: 'other' }, { ['é'.repeat(101)]: 'x' }, { field: 'a'.repeat(32768) },
    Object.fromEntries(Array.from({ length: 129 }, (_, i) => [i, true])),
  ]) {
    assert.equal(pc.register(props), false)
    assert.equal(pc.set(props), false)
  }
  assert.equal(pc.unset(['']), false)
  assert.equal(pc.group(' team', 'id'), false)
  assert.deepEqual(pc.events, [])
  assert.deepEqual(pc.properties(), {})
})
