import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createClient } from '../dist/index.js'

function page(t) {
  const events = []
  const original = t.mock.fn()
  const win = Object.assign(new EventTarget(), { console: { error: original } })
  globalThis.window = win
  t.after(() => { delete globalThis.window })
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { batch = [] } = JSON.parse(options.body)
    for (const event of batch) if (event.event === '$exception') events.push(event.properties)
    return Response.json({ status: 1, durability: 'buffered', received: batch.length })
  })
  function connect(builtInEvents = ['$exception']) {
    const client = createClient('pc_ci_test', { api_host: 'https://analytics.example.test', builtInEvents })
    t.after(() => client.disable())
    return client
  }
  return { events, original, win, connect }
}

test('redacts bounded cause chains, handles cycles and deduplicates Error objects across sources', async t => {
  const { win, events, connect } = page(t)
  const client = connect()
  const cause = new TypeError('user@example.test password=private')
  cause.stack = 'render@https://private:secret@cdn.example.test/assets/private/app.js?secret:1:2'
  const error = new Error('failed /users/private', { cause })
  cause.cause = error
  assert.equal(client.captureException(error), true)
  assert.equal(client.captureException(error), false)
  win.dispatchEvent(Object.assign(new Event('error'), { error }))
  let reason = new Error('unreachable')
  for (let n = 0; n < 4; n++) reason = new Error(String(n), { cause: reason })
  win.dispatchEvent(Object.assign(new Event('unhandledrejection'), { reason }))
  win.dispatchEvent(Object.assign(new Event('error'), { message: 'another failure' }))
  await client.flush()
  await setImmediate()
  assert.deepEqual(events.map(e => [e.$exception_source, e.$exception_handled]), [
    ['manual', true], ['onunhandledrejection', false], ['onerror', false],
  ])
  const chain = events[0].$exception_list
  assert.deepEqual(chain.map(e => e.type), ['Error', 'TypeError'])
  assert.deepEqual(chain[0].mechanism, { type: 'manual', handled: true })
  assert.equal(chain[1].stacktrace.frames[0].filename, 'https://cdn.example.test/assets/_/app.js')
  assert.deepEqual(events[1].$exception_list.map(e => e.value), ['3', '2', '1', '0'])
  assert.doesNotMatch(JSON.stringify(events), /private|secret|user@|unreachable/)
})

test('console errors preserve the original call and detach across clients without serializing arguments', async t => {
  const { win, events, connect, original } = page(t)
  const first = connect('all')
  const second = connect('all')
  first.disable()
  const arg = { toJSON() { throw new Error('private') } }
  win.console.error('private %o', arg)
  const error = new TypeError('failure')
  win.console.error(error, 'private')
  assert.equal(second.captureException(error), false)
  assert.deepEqual(original.mock.calls.map(call => call.arguments), [['private %o', arg], [error, 'private']])
  await second.flush()
  await setImmediate()
  assert.deepEqual(events.map(e => [e.$exception_source, e.$exception_handled, e.$exception_list[0].value]), [
    ['console.error', true, 'Console error'], ['console.error', true, 'failure'],
  ])
  assert.doesNotMatch(JSON.stringify(events), /private/)
  second.disable()
  assert.equal(win.console.error, original)
})
