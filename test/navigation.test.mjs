import assert from 'node:assert/strict'
import test from 'node:test'
import { build } from 'esbuild'

const { outputFiles } = await build({
  entryPoints: ['src/navigation.ts'], bundle: true, format: 'esm', write: false,
})
const { installNavigation } = await import('data:text/javascript;base64,' + Buffer.from(outputFiles[0].contents).toString('base64'))

function browser(userAgent = 'Mozilla/5.0') {
  const win = Object.assign(new EventTarget(), {
    navigator: { userAgent }, scrollY: 0, location: new URL('https://example.org/start?secret=hidden'),
  })
  const doc = { title: 'Start', documentElement: { scrollHeight: 1000, clientHeight: 200 } }
  function change(_, __, url) {
    if (url != null) win.location = new URL(url, win.location)
  }
  win.history = { pushState: change, replaceState: change }
  const listen = (names = ['$pageview', '$pageleave', '$bot_pageview']) => {
    const events = []
    const stop = installNavigation(win, doc, name => names.includes(name), (name, props) => {
      events.push({ name, ...props })
      return true
    })
    return { events, stop }
  }
  return { win, doc, listen }
}

test('SPA views use the route title and summarize the prior view on traversal and exit', async () => {
  const { win, doc, listen } = browser()
  const { events, stop } = listen()
  assert.equal(events.length, 1)
  for (const y of [600, 200]) {
    win.scrollY = y
    win.dispatchEvent(new Event('scroll'))
  }
  win.history.replaceState({}, '', '?state=hidden')
  win.history.pushState({}, '', '/next')
  doc.title = 'Next'
  win.history.replaceState({}, '', '/invite/hidden')
  doc.title = 'secret=hidden'
  await Promise.resolve()
  assert.equal(events[1].title, 'Next')
  assert.equal(events[1].$prev_pageview_id, events[0].$pageview_id)
  assert.equal(events[1].$prev_pageview_pathname, '/start')
  assert.ok(events[1].$prev_pageview_duration >= 0)
  assert.equal(events[1].$prev_pageview_max_scroll_percentage, 0.75)
  assert.equal(events[1].$prev_pageview_last_scroll_percentage, 0.25)
  assert.equal(events[1].$prev_pageview_max_content_percentage, 0.8)
  assert.equal(events[1].$prev_pageview_last_content_percentage, 0.4)
  assert.equal(events[2].$pathname, '/invite/:redacted')
  win.location.pathname = '/start'
  win.dispatchEvent(new Event('popstate'))
  win.dispatchEvent(new Event('pagehide'))
  win.dispatchEvent(new Event('pagehide'))
  assert.equal(events[4].$prev_pageview_id, events[3].$pageview_id)
  win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
  win.dispatchEvent(new Event('popstate'))
  assert.notEqual(events[5].$pageview_id, events[3].$pageview_id)
  assert.equal(events[5].$prev_pageview_id, undefined)
  assert.deepEqual(events.map(e => e.name), ['$pageview', '$pageview', '$pageview', '$pageview', '$pageleave', '$pageview'])
  assert.doesNotMatch(JSON.stringify(events), /hidden/)
  stop()
})

test('clients release shared history hooks independently, including pending views', async () => {
  const { win, listen } = browser()
  const original = win.history.pushState
  const first = listen()
  const second = listen()
  win.history.pushState({}, '', '/next')
  first.stop()
  await Promise.resolve()
  assert.equal(first.events.length, 1)
  assert.equal(second.events.length, 2)
  second.stop()
  assert.equal(win.history.pushState, original)
  win.dispatchEvent(new Event('pagehide'))
  assert.equal(second.events.length, 2)
})

test('a bot view never falls back to a human pageview', () => {
  const { win, listen } = browser('Googlebot/2.1')
  const original = win.history.pushState
  assert.deepEqual(listen(['$pageview']).events, [])
  assert.equal(win.history.pushState, original)
  const { events, stop } = listen()
  assert.deepEqual(events.map(e => e.name), ['$bot_pageview'])
  assert.equal(events[0].$browser_type, 'bot')
  stop()
})
