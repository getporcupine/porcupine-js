import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { createClient } from '../dist/index.js'

const key = 'pc_ci_test'

function setup(t, options) {
  const events = []
  const requests = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const body = JSON.parse(init.body)
    requests.push(body)
    if (!body.batch) return Response.json({
      requestId: 'ref', errorsWhileComputingFlags: false,
      flags: { demo: { key: 'demo', enabled: true, variant: 'pink',
        reason: { code: 'experiment_split' },
        metadata: { config_version: 2, variant_key: 'pink', rule_type: 'experiment', rule_id: '00000000-0000-4000-8000-000000000001' } } },
    })
    events.push(...body.batch)
    return Response.json({ status: 1, durability: 'durable', received: body.batch.length })
  })
  const client = createClient(key, options)
  t.after(() => client.disable())
  return { client, events, requests }
}

test('invalid selectors fail before loading flags', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('unexpected network') })
  for (const builtInEvents of [undefined, 'custom', 'all:v1', null, ['app'], ['$unknown'], false]) {
    assert.throws(() => createClient(key, { builtInEvents, feature_flags: true }), TypeError)
  }
  await setImmediate()
  assert.equal(fetch.mock.callCount(), 0)
})

test('custom capture remains available, blocked calls skip serialization and daily reports stay minimal', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const selected = ['$pageview']
  const { client, events, requests } = setup(t, {
    builtInEvents: selected, identity: 'daily', context: false, capture_pageview: false,
    beforeSend: (event, props) => event === 'drop' ? null : { ...props, $set: { role: 'owner' } },
  })
  selected.push('$exception')
  let reads = 0
  assert.equal(client.capture('$exception', { get bad() { reads++; return true } }), false)
  assert.equal(client.captureException(new Error()), false)
  assert.equal(client.capture(' $pageview'), false)
  assert.equal(client.capture('drop'), false)
  assert.equal(client.capture('custom', { ok: true }), true)
  assert.equal(client.capture('$pageview'), true)
  client.flush()
  await setImmediate()
  t.mock.timers.tick(10000)
  await setImmediate()
  assert.equal(reads, 0)
  assert.equal(requests.length, 1)
  assert.deepEqual(events.map(e => e.event), ['custom', '$pageview'])
  assert.ok(events.every(e => e.distinct_id === '$posthog_cookieless' && !e.properties.$set))
})

test('flag controls accept groups and selected keys, notify and deduplicate only eligible experiments', async t => {
  const { client, events, requests } = setup(t, {
    builtInEvents: 'all', feature_flags: { flag_keys: ['demo'], groups: { company: 'test' } },
  })
  const notifications = []
  const unsubscribe = client.onFeatureFlags(ok => notifications.push(ok))
  assert.equal(await client.ready(), true)
  assert.equal(client.getFeatureFlag('demo', { send_event: false }), 'pink')
  client.flush()
  assert.equal(events.length, 0)
  assert.deepEqual(requests[0].groups, { company: 'test' })
  assert.deepEqual(requests[0].flag_keys, ['demo'])
  unsubscribe()
  await client.reloadFeatureFlags()
  assert.deepEqual(notifications, [true])
  client.getFeatureFlag('demo')
  client.isFeatureEnabled('demo')
  client.flush()
  assert.deepEqual(events.map(e => e.event), ['$feature_flag_called', '$experiment_exposure'])
})

test('linking and reset keep queued identities stable through a batch', t => {
  const { client, events } = setup(t, { builtInEvents: [], profiles: true })
  client.capture('start')
  assert.equal(client.identify('member', { plan: 'pro' }, { linkAnonymous: true }), true)
  client.capture('purchase')
  client.reset()
  client.capture('after')
  client.flush()
  assert.equal(events[1].properties.$anon_distinct_id, events[0].distinct_id)
  assert.equal(events[2].distinct_id, 'member')
  assert.notEqual(events[3].distinct_id, events[0].distinct_id)
  assert.notEqual(events[3].distinct_id, 'member')
})

test('bootstrap and local overrides never emit exposure events', async t => {
  const { client, events } = setup(t, {
    builtInEvents: 'all', feature_flags: true, bootstrap: { demo: 'blue' },
  })
  assert.equal(client.getFeatureFlag('demo'), 'blue')
  await client.ready()
  client.overrideFeatureFlags({ demo: false })
  assert.equal(client.isFeatureEnabled('demo'), false)
  client.flush()
  assert.equal(events.length, 0)
  client.overrideFeatureFlags({})
  assert.equal(client.getFeatureFlag('demo'), 'pink')
  client.flush()
  assert.equal(events.length, 2)
})

test('enrollment needs both profile permission and a selected event', t => {
  for (const [profiles, builtInEvents, accepted] of [[false, 'all', false], [true, [], false], [true, 'all', true]]) {
    const { client, events } = setup(t, { profiles, builtInEvents })
    assert.equal(client.updateEarlyAccessFeatureEnrollment('beta', true), accepted)
    client.flush()
    assert.equal(events.length, Number(accepted))
    if (accepted) assert.deepEqual(events[0].properties.$set, { '$feature_enrollment/beta': true })
    client.disable()
  }
})
