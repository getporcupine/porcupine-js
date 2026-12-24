import assert from 'node:assert/strict'
import { test } from 'node:test'
import { build } from 'esbuild'

const bundle = await build({ entryPoints: ['src/dom.ts'], bundle: true, format: 'esm', write: false })
const { installDom } = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].contents).toString('base64'))

function element(tagName, attrs = {}, parentElement = null, label = '') {
  return {
    tagName, parentElement, isConnected: true, type: attrs.type,
    getAttribute: name => attrs[name] ?? null,
    matches: selector => selector.split(',').some(s => s === tagName || s === '.' + attrs.class),
    childNodes: [{ nodeType: 3, nodeValue: label }],
  }
}

function page(t, events, fields) {
  const win = Object.assign(new EventTarget(), { location: new URL('https://app.test/') })
  const doc = new EventTarget()
  const calls = []
  const stop = installDom(win, doc, name => events.includes(name), (name, props) => !!calls.push({ name, props }), fields)
  t.after(stop)
  function fire(type, target, clientX = 0) {
    const event = Object.assign(new Event(type), { composedPath: () => [target], clientX, clientY: 0 })
    doc.dispatchEvent(event)
  }
  return { calls, fire, win, stop }
}

test('click recovery preserves ancestry, outbound link and rapid nearby clicks', t => {
  const { calls, fire } = page(t, ['$autocapture', '$rageclick'])
  const link = element('a', { href: 'https://other.test/docs?token=private#hash', target: '_blank' })
  const span = element('span', {}, link, 'Docs')
  fire('mousedown', span)
  span.isConnected = false
  span.parentElement = null
  fire('click', link)
  fire('click', link, 10)
  fire('click', link, 20)
  assert.deepEqual(calls.map(c => c.name), ['$autocapture', '$autocapture', '$rageclick', '$autocapture'])
  const { props } = calls[0]
  assert.equal(props.$el_text, 'Docs')
  assert.equal(props.$elements[1].attr__target, '_blank')
  assert.equal(props.$external_click_url, 'https://other.test/docs')
  assert.doesNotMatch(JSON.stringify(calls), /private|hash/)
})

test('ignored and masked ancestors, secret fields and explicitly allowed values', t => {
  const { calls, fire } = page(t, ['$autocapture'], { formValues: ['input'], maskSelector: '.masked' })
  fire('submit', element('form', {}, element('div', { class: 'ph-no-capture' })))
  fire('click', element('button', { id: 'private' }, element('div', { class: 'masked' }), 'private'))
  fire('change', { ...element('input', { type: 'password' }), value: 'private' })
  fire('change', { ...element('input', { type: 'text' }), value: 'blue' })
  assert.equal(calls.length, 3)
  assert.doesNotMatch(JSON.stringify(calls), /private/)
  assert.equal(calls[2].props.$input_value, 'blue')
})

test('clipboard metadata is separate from selected text and never reads paste data', t => {
  for (const selectedText of [false, true]) {
    const { calls, fire, win } = page(t, ['$copy_autocapture'], { selectedText })
    const target = element('span', {}, null, 'sample')
    const node = { nodeType: 3, parentElement: target }
    win.getSelection = () => ({ anchorNode: node, focusNode: node, anchorOffset: 0, focusOffset: 6, toString: () => 'sample' })
    fire('copy', target)
    fire('cut', target)
    win.getSelection = () => { throw Error('paste must not inspect selection') }
    fire('paste', target)
    assert.deepEqual(calls.map(c => c.props.$copy_type), ['copy', 'cut', 'paste'])
    assert.equal(calls[0].props.$clipboard_text_length, 6)
    assert.equal(calls[1].props.$selected_content, selectedText ? 'sample' : undefined)
    if (!selectedText) assert.doesNotMatch(JSON.stringify(calls), /sample/)
    assert.doesNotMatch(JSON.stringify(calls[2]), /sample/)
  }
})

test('dead clicks require an uninterrupted response window and stop on teardown', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let mutate
  globalThis.MutationObserver = class {
    constructor(callback) { mutate = callback }
    observe() {}
    disconnect() {}
  }
  t.after(() => { delete globalThis.MutationObserver })
  const { calls, fire, win, stop } = page(t, ['$dead_click'])
  const target = element('button')
  for (const action of [() => fire('scroll'), () => fire('selectionchange'), () => win.location.pathname = '/next', mutate]) {
    fire('click', target)
    action()
    t.mock.timers.tick(1001)
  }
  assert.equal(calls.length, 0)
  fire('click', target)
  t.mock.timers.tick(1001)
  assert.equal(calls[0].name, '$dead_click')
  fire('click', target)
  stop()
  t.mock.timers.tick(1001)
  assert.equal(calls.length, 1, 'teardown cancels the pending click')
  fire('click', target)
  t.mock.timers.tick(1001)
  assert.equal(calls.length, 1, 'teardown detaches the click listener')
})
