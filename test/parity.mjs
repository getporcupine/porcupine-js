import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gunzipSync } from 'node:zlib'
import { chromium } from 'playwright'

const origin = 'https://shop.example.test'
const landing = origin + '/catalog?utm_source=newsletter&utm_campaign=launch'
const flags = {
  requestId: '00000000-0000-4000-8000-000000000001',
  errorsWhileComputingFlags: false,
  flags: {
    checkout: {
      key: 'checkout', enabled: true, variant: 'compact',
      reason: { code: 'condition_match', description: 'fixture', condition_index: 0 },
      metadata: { id: 1, version: 1, payload: '{"size":2}' },
    },
  },
}

// Keep stock collectors, request unbatched JSON and allow the Playwright browser.
// PostHog checks navigator.webdriver even with a normal Chrome user agent.
// Both PostHog profiles use the full, locally bundled SDK without a CDN loader.
const stock = { api_host: origin, opt_out_useragent_filter: true, request_batching: false, disable_compression: true }
const full = {
  ...stock,
  capture_pageview: 'history_change',
  capture_pageleave: true,
  autocapture: { capture_copied_text: true },
  rageclick: true,
  // PostHog evaluates at 1s intervals, after at least 1.1x this threshold.
  capture_dead_clicks: { mutation_threshold_ms: 800 },
  capture_performance: { web_vitals: true, web_vitals_delayed_flush_ms: 200 },
  capture_exceptions: {
    capture_unhandled_errors: true,
    capture_unhandled_rejections: true,
    capture_console_errors: true,
  },
}

const html = `<!doctype html><title>Catalog</title><style>body { margin: 0; height: 2100px }</style>
  <form onsubmit="event.preventDefault()">
    <select><option>Small</option><option>Large</option></select>
    <button type="button" id="details">Details</button>
    <input type="password" value="secret-password">
  </form>
  <script src="/sdk.js"></script>`

function decode(request, url) {
  const body = request.postDataBuffer()
  if (!body?.length) throw new Error('Empty event body at ' + url.pathname)
  if (body[0] === 0x1f && body[1] === 0x8b) return JSON.parse(gunzipSync(body).toString())
  const raw = body.toString()
  const data = raw.startsWith('data=') ? new URLSearchParams(raw).get('data') : raw
  // PostHog may use bare base64 text for beacons and form-encoded base64 for fetch.
  return JSON.parse(url.searchParams.get('compression') === 'base64' ? Buffer.from(data, 'base64').toString() : data)
}

async function journey(browser, { posthog, builtInEvents }) {
  // HeadlessChrome triggers bot-specific behavior. Exercise the human route here.
  const page = await browser.newPage({
    userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/' + browser.version() + ' Safari/537.36',
    viewport: { width: 1100, height: 700 },
    locale: 'en-US',
    timezoneId: 'Europe/Paris',
  })
  const events = []
  const unexpected = []
  const all = posthog === full || builtInEvents === 'all'

  async function waitForEvents(counts, requirePaint = false) {
    const expected = Object.entries(counts)
    const paints = () => properties(events, '$web_vitals').filter(p => Number.isFinite(p.$web_vitals_FCP_value))
    const pending = () => expected.some(([name, count]) => properties(events, name).length < count) ||
      (requirePaint && !paints().length)
    const deadline = Date.now() + 5000
    while (pending() && !unexpected.length && Date.now() < deadline) await delay(20)
    assert.deepEqual(unexpected, [])
    for (const [name, count] of expected) assert.equal(properties(events, name).length, count, name)
    if (requirePaint) assert.equal(paints().length, 1, 'FCP')
  }

  try {
    page.setDefaultTimeout(5000)
    await page.context().route('**/*', async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin === origin) {
        if (url.href === landing) return route.fulfill({ contentType: 'text/html', body: html })
        if (url.pathname === '/sdk.js') return route.fulfill({
          contentType: 'text/javascript',
          path: posthog ? 'node_modules/posthog-js/dist/array.full.no-external.js' : 'dist/porcupine.js',
        })
        if (url.pathname === '/array/pc_ci_test/config') {
          return route.fulfill({ json: { autocapture_opt_out: false, hasFeatureFlags: true } })
        }
        if (url.pathname === '/flags/') return route.fulfill({ json: flags })
        if (['/batch/', '/i/v0/e/', '/e/', '/capture/'].includes(url.pathname)) {
          let wire
          try {
            wire = decode(request, url)
          } catch (error) {
            unexpected.push(error.message)
            return route.abort()
          }
          const batch = Array.isArray(wire) ? wire : wire.batch ?? [wire]
          events.push(...batch)
          return route.fulfill({ json: { status: 1, durability: 'buffered', received: batch.length } })
        }
      }
      unexpected.push(request.url())
      return route.abort()
    })
    await page.goto(landing, { referer: 'https://news.example.test/' })
    await page.evaluate(options => {
      window.client = options.builtInEvents !== undefined
        ? Porcupine.createClient('pc_ci_test', options)
        : posthog.init('pc_ci_test', options)
    }, posthog ?? { api_host: origin, builtInEvents, feature_flags: true })
    if (posthog) {
      await page.waitForFunction(() => client.getFeatureFlag('checkout', { send_event: false }) === 'compact')
    } else {
      assert.equal(await page.evaluate(() => client.ready()), true)
    }

    assert.deepEqual(await page.evaluate(() => {
      const variants = [client.getFeatureFlag('checkout'), client.getFeatureFlag('checkout')]
      if (!client.capture('checkout_started', { cart: { quantity: 2 } })) throw new Error('Custom event dropped')
      return variants
    }), ['compact', 'compact'])

    // Give the first click a full detection window without an observable response.
    // The following three clicks are immediately followed by submit and scroll.
    await page.locator('button').click()
    if (all) await waitForEvents({ $dead_click: 1 })
    else await delay(1200) // Allow the same detection window to catch excluded collectors.
    await page.locator('select').selectOption({ label: 'Large' })
    await page.locator('button').click({ clickCount: 3 })
    await page.evaluate(() => {
      document.querySelector('form').requestSubmit()
      const data = new DataTransfer()
      data.setData('text/plain', 'secret-paste')
      document.querySelector('button').dispatchEvent(new ClipboardEvent('paste', { bubbles: true, clipboardData: data }))
    })
    for (const y of [700, 350]) {
      await page.evaluate(y => new Promise(resolve => {
        addEventListener('scroll', () => resolve(), { once: true })
        scrollTo(0, y)
      }), y)
    }
    await page.evaluate(() => history.pushState({}, '', '/cart'))
    await page.evaluate(() => history.replaceState({}, '', '/review'))
    await page.goBack()
    await page.waitForURL(landing)

    await page.evaluate(async () => {
      client.captureException(new TypeError('manual fixture'))
      console.error(new Error('console fixture'))
      const thrown = new Promise(resolve => addEventListener('error', () => resolve(), { once: true }))
      const rejected = new Promise(resolve => addEventListener('unhandledrejection', () => resolve(), { once: true }))
      setTimeout(() => { throw new Error('uncaught fixture') }, 0)
      Promise.reject(new Error('rejection fixture'))
      await Promise.all([thrown, rejected])
    })
    await page.evaluate(() => {
      dispatchEvent(new PageTransitionEvent('pagehide'))
      if (window.Porcupine) client.flush()
    })
    // A pageleave can arrive before a separate exception batch, even when the
    // initial page load has already reached networkidle. Check the decoded bodies.
    const expected = { checkout_started: 1 }
    if (all || posthog) {
      Object.assign(expected, {
        $pageview: all ? 4 : 1, $pageleave: 1, $autocapture: 6,
        $feature_flag_called: 1, $exception: all ? 4 : 1,
      })
      if (all) Object.assign(expected, { $dead_click: 1, $rageclick: 1, $copy_autocapture: 1 })
    } else if (builtInEvents.includes('$pageview')) {
      expected.$pageview = 4
    }
    await waitForEvents(expected, all)
    return events
  } catch (error) {
    const profile = posthog ? (posthog === stock ? 'stock' : 'full') : builtInEvents
    throw new Error(JSON.stringify({ profile, unexpected, failure: error.message, received: events.map(e => e.event) }), { cause: error })
  } finally {
    await page.close()
  }
}

function properties(events, name) {
  return events.filter(e => e.event === name).map(e => e.properties)
}

function summary(events) {
  return {
    routes: properties(events, '$pageview').map(p => p.$pathname),
    actions: properties(events, '$autocapture').map(p => p.$event_type).sort(),
    clipboard: properties(events, '$copy_autocapture').map(p => p.$copy_type),
    dead: properties(events, '$dead_click').length,
    rage: properties(events, '$rageclick').length,
    exceptions: properties(events, '$exception').map(p => p.$exception_list[0].value).sort(),
    exposures: properties(events, '$feature_flag_called').map(p =>
      [p.$feature_flag, p.$feature_flag_response, p.$feature_flag_request_id]),
  }
}

function context(events) {
  const custom = properties(events, 'checkout_started')
  assert.equal(custom.length, 1)
  assert.deepEqual(custom[0].cart, { quantity: 2 })
  assert.doesNotMatch(JSON.stringify(events), /secret-password|secret-paste/)
  const ids = new Set()
  for (const e of events) {
    assert.ok(e.uuid && !ids.has(e.uuid), 'unique event UUID for ' + e.event)
    ids.add(e.uuid)
    assert.ok(Number.isFinite(Date.parse(e.timestamp)))
    assert.ok(e.properties.$lib && e.properties.$lib_version)
  }
  const fields = ['$current_url', '$host', '$pathname', '$browser', '$os', '$browser_language',
    '$timezone', '$screen_width', '$screen_height', '$viewport_width', '$viewport_height', '$referring_domain', 'utm_source', 'utm_campaign']
  return Object.fromEntries(fields.map(key => [key, custom[0][key]]))
}

test('Chromium capture against posthog-js, full collectors and explicit selections', { timeout: 60000 }, async t => {
  const browser = await chromium.launch()
  t.after(() => browser.close())
  const baseline = await journey(browser, { posthog: stock })
  const reference = await journey(browser, { posthog: full })
  const actual = await journey(browser, { builtInEvents: 'all' })
  for (const [name, events] of Object.entries({ baseline, reference, actual })) {
    t.diagnostic(name + ' ' + JSON.stringify(summary(events)))
  }

  await t.test('shared custom event and context', () => {
    const expected = context(reference)
    assert.equal(expected.$current_url, landing)
    assert.equal(expected.utm_source, 'newsletter')
    assert.equal(expected.$referring_domain, 'news.example.test')
    assert.deepEqual(context(baseline), expected)
    // Porcupine emits campaign fields separately and removes the entire query.
    assert.deepEqual(context(actual), { ...expected, $current_url: origin + '/catalog' })
  })

  await t.test('collector triggers, routes and deduplicated flag exposure', () => {
    const expected = summary(reference)
    assert.deepEqual(expected.routes, ['/catalog', '/cart', '/review', '/catalog'])
    assert.deepEqual(expected.actions, ['change', 'click', 'click', 'click', 'click', 'submit'])
    assert.equal(expected.rage, 1)
    assert.equal(expected.dead, 1)
    assert.deepEqual(expected.clipboard, ['paste'])
    assert.equal(expected.exceptions.length, 4)
    assert.deepEqual(expected.exposures, [['checkout', 'compact', flags.requestId]])
    assert.deepEqual(summary(actual), expected)
    assert.deepEqual(summary(baseline).exposures, expected.exposures)
    assert.equal(properties(actual, '$experiment_exposure').length, 0)
  })

  await t.test('button metadata and form ancestry', () => {
    for (const events of [baseline, reference, actual]) {
      const click = properties(events, '$autocapture').find(p => p.$event_type === 'click')
      assert.equal(click.$el_text, 'Details')
      assert.equal(click.$elements[0].attr__id, 'details')
      assert.equal(click.$elements[0].nth_child, 2)
      assert.deepEqual(click.$elements.slice(0, 3).map(e => e.tag_name), ['button', 'form', 'body'])
    }
  })

  await t.test('pageview relationships, scroll and exit', () => {
    for (const events of [reference, actual]) {
      const views = properties(events, '$pageview')
      const leaves = properties(events, '$pageleave')
      assert.equal(leaves.length, 1)
      assert.equal(leaves[0].$pageview_id, views.at(-1).$pageview_id)
      assert.equal(new Set(views.map(p => p.$pageview_id)).size, 4)
      for (const [i, view] of views.slice(1).entries()) {
        assert.ok(view.$prev_pageview_duration >= 0)
        assert.equal(view.$prev_pageview_id, views[i].$pageview_id)
      }
      assert.equal(views[1].$prev_pageview_last_scroll, 350)
      assert.equal(views[1].$prev_pageview_max_scroll, 700)
      assert.equal(views[1].$prev_pageview_last_scroll_percentage, 0.25)
      assert.equal(views[1].$prev_pageview_max_scroll_percentage, 0.5)
    }
  })

  await t.test('Chromium reports first contentful paint', () => {
    for (const events of [reference, actual]) {
      const vitals = properties(events, '$web_vitals')
      assert.ok(vitals.some(p => Number.isFinite(p.$web_vitals_FCP_value)), JSON.stringify(vitals))
    }
  })

  for (const builtInEvents of [[], ['$pageview']]) {
    await t.test('selection ' + JSON.stringify(builtInEvents), async () => {
      const events = await journey(browser, { builtInEvents })
      context(events)
      assert.deepEqual(events.filter(e => e.event !== 'checkout_started').map(e => e.event),
        builtInEvents.length ? Array(4).fill('$pageview') : [])
      assert.deepEqual(summary(events).routes, builtInEvents.length ? summary(reference).routes : [])
    })
  }
})
