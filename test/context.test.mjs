import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanUrl, createContext } from '../src/context.ts'

test('context snapshots entry attribution, refreshes the current page and rotates session attribution', () => {
  const win = {
    location: { href: 'https://app.test/start?utm_source=news&utm_campaign=summer&gclid=ad123' },
    navigator: { userAgent: 'Mozilla/5.0 (Linux; Android 13) Chrome/119.0.10 Mobile Safari/537.36', language: 'fr-FR' },
    screen: { width: 400, height: 900 }, innerWidth: 360, innerHeight: 800,
  }
  const doc = { title: 'Start', referrer: 'https://www.google.fr/search?q=private' }
  const context = createContext(win, doc)
  const first = context('one')
  assert.equal(first.$search_engine, 'google')
  assert.equal(first.$referring_domain, 'www.google.fr')
  assert.equal(first.$referrer, 'https://www.google.fr/search')
  assert.equal(first.$browser, 'Chrome')
  assert.equal(first.$browser_version, 119)
  assert.equal(first.$os, 'Android')
  assert.equal(first.$device_type, 'Mobile')
  assert.equal(first.$browser_language_prefix, 'fr')
  assert.equal(first.$screen_height, 900)
  assert.equal(first.$viewport_width, 360)
  assert.equal(first.gclid, 'ad123')
  assert.equal(first.utm_campaign, 'summer')
  win.location.href = 'https://app.test/checkout?utm_source=promo'
  doc.title = 'Checkout'
  win.innerWidth = 800
  const next = context('one')
  assert.equal(next.$title, 'Checkout')
  assert.equal(next.$current_url, 'https://app.test/checkout')
  assert.equal(next.$session_entry_url, 'https://app.test/start')
  assert.equal(next.$viewport_width, 800)
  assert.equal(next.utm_source, 'promo')
  assert.equal(next.$session_entry_utm_source, 'news')
  const rotated = context('two')
  assert.equal(rotated.$session_entry_utm_source, 'promo')
  assert.equal(rotated.$initial_utm_source, 'news')
  assert.equal(rotated.$session_entry_gclid, undefined)
})

test('context keeps credentials, fragments, sensitive query fields and path identifiers out of every attribution copy', () => {
  const win = { location: { href: 'https://user:private@app.test/reset/private?token=private&utm_source=private%40example.org#private' } }
  const doc = { title: 'private@example.org', referrer: 'https://site.test/private%40example.org?token=private' }
  const props = createContext(win, doc)()
  assert.doesNotMatch(JSON.stringify(props), /private/)
  assert.equal(props.$pathname, '/reset/:redacted')
  assert.equal(cleanUrl('https://app.test/users/123?email=private'), 'https://app.test/users/:redacted')
  assert.equal(cleanUrl('javascript:alert(1)'), '')
  assert.equal(cleanUrl('invalid'), '')
})
