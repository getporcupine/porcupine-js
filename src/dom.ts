import { cleanUrl } from './context.js'

export interface DomFields {
  ignoreSelector?: string
  maskSelector?: string
  maskText?: boolean
  maskAttributes?: boolean
  attributes?: readonly string[]
  formValues?: readonly string[]
  selectedText?: boolean
}

type Props = Record<string, unknown>
const attributes = ['id', 'class', 'role', 'type', 'aria-label', 'title', 'target', 'href']
const sensitive = /password|passcode|secret|token|api[-_ ]?key|authorization|credit[-_ ]?card|cc-|cvv|ssn|one-time-code|pc_[a-z]+_|bearer\s|@|(?:\d[ -]?){9}|[a-z0-9_-]{32}/i
const controls = 'input,textarea,select,option,[contenteditable]'

function safe(value: string | null) {
  if (!value || sensitive.test(value)) return ''
  return value.trim().replace(/\s+/g, ' ').slice(0, 256)
}

function ancestry(target: Element) {
  const elements: Element[] = []
  for (let el: Element | null = target; el; el = el.parentElement || (el.getRootNode?.() as ShadowRoot)?.host) {
    elements.push(el)
  }
  return elements
}

function ignored(el: Element, fields: DomFields) {
  return el.matches('.ph-no-capture,[data-porcupine-ignore],script,style') ||
    !!fields.ignoreSelector && el.matches(fields.ignoreSelector)
}

function masked(el: Element, fields: DomFields) {
  return el.matches('.ph-sensitive,.ph-mask,[data-porcupine-mask],[contenteditable]') ||
    !!fields.maskSelector && el.matches(fields.maskSelector) ||
    ['type', 'name', 'id', 'autocomplete'].some(key => sensitive.test(el.getAttribute(key) || ''))
}

function describe(path: Element[], action: string, win: Window, fields: DomFields): Props {
  const target = path[0]
  const redact = path.some(el => masked(el, fields))
  const clipboard = action === 'copy' || action === 'cut' || action === 'paste'
  const text = !redact && !fields.maskText
  const allowed = (key: string) => !redact && !fields.maskAttributes && (!fields.attributes || fields.attributes.includes(key))
  const props: Props = { $event_type: action, $ce_version: 1 }
  const selectors: string[] = []
  const chain: string[] = []
  const elements = path.slice(0, 16).map(el => {
    const tag = el.tagName.toLowerCase()
    let nth = 1, same = 1
    for (let prev = el.previousElementSibling; prev; prev = prev.previousElementSibling) {
      nth++
      if (prev.tagName === el.tagName) same++
    }
    const item: Props = { tag_name: tag, nth_child: nth, nth_of_type: same }
    selectors.push(`${tag}:nth-of-type(${same})`)
    for (const key of attributes) {
      if (!allowed(key)) continue
      let value = el.getAttribute(key)
      if (key === 'href' && value && tag === 'a') {
        try {
          const url = new URL(value, el.baseURI || win.location.href)
          value = /^https?:$/.test(url.protocol) ? cleanUrl(url.href) : ''
          if (value && action === 'click' && url.host !== win.location.host) props.$external_click_url = value
        } catch { continue }
      } else {
        value = key === 'href' ? '' : safe(value)
      }
      if (!value) continue
      item['attr__' + key] = value
      if (key === 'class') item.classes = value.split(' ')
    }
    if (text && !clipboard && el === target && !path.some(node => node.matches(controls)) && !el.matches('html,body,form')) {
      // Read direct text only. Descendants can have their own masking policies.
      const label = safe(Array.from(el.childNodes).filter(node => node.nodeType === 3).map(node => node.nodeValue).join(' '))
      if (label) item.$el_text = props.$el_text = label
    }
    const attrs: Props = { 'nth-child': nth, 'nth-of-type': same }
    for (const key in item) if (key.startsWith('attr__')) attrs[key] = item[key]
    if (item.$el_text) attrs.text = item.$el_text
    chain.push(tag + ':' + Object.keys(attrs).sort().map(key => key + '=' + JSON.stringify(attrs[key])).join(''))
    return item
  })
  props.$elements = elements
  props.$elements_chain = chain.join(';')
  props.$element_selectors = [selectors.reverse().join(' > ')]
  if (text && action === 'change' && fields.formValues?.some(selector => target.matches(selector))) {
    const input = target as HTMLInputElement
    if (target.matches('select,textarea') || target.matches('input') && /^(text|search|number|range|radio|checkbox)$/.test(input.type)) {
      const value = safe(input.value)
      if (value) props.$input_value = value
    }
  }
  if (clipboard) {
    props.$copy_type = action
    if (action !== 'paste' && text && !path.some(el => el.matches(controls))) {
      const selection = win.getSelection?.()
      // A multi-node range may include hidden or masked descendants.
      const node = selection?.anchorNode
      if (selection && node?.nodeType === 3 && node === selection.focusNode && node.parentElement &&
        ancestry(node.parentElement).every(el => !ignored(el, fields) && !masked(el, fields) && !el.matches(controls))) {
        props.$clipboard_text_length = Math.abs(selection.focusOffset - selection.anchorOffset)
        if (fields.selectedText) {
          const content = safe(selection.toString())
          if (content) props.$selected_content = content
        }
      }
    }
  }
  return props
}

export function installDom(win: Window, doc: Document, enabled: (name: string) => boolean,
  capture: (name: string, props: Props) => boolean, fields: DomFields = {}) {
  const cleanup: (() => void)[] = []
  function listen(source: EventTarget, types: string[], handler: EventListener) {
    const options = { capture: true }
    for (const type of types) {
      source.addEventListener(type, handler, options)
      cleanup.push(() => source.removeEventListener(type, handler, options))
    }
  }

  let pending: ReturnType<typeof setTimeout> | undefined
  let observer: MutationObserver | undefined
  function cancel() {
    clearTimeout(pending)
    observer?.disconnect()
  }
  if (enabled('$dead_click')) {
    if (typeof MutationObserver !== 'undefined') observer = new MutationObserver(cancel)
    listen(doc, ['selectionchange', 'scroll', 'submit', 'input', 'visibilitychange'], cancel)
    listen(win, ['scroll', 'popstate', 'hashchange', 'pagehide', 'beforeunload'], cancel)
    cleanup.push(cancel)
  }

  let down: { path: Element[], time: number } | undefined
  let last: { x: number, y: number, time: number, count: number } | undefined
  function handle(event: Event) {
    try {
      const target = (event.composedPath?.()[0] || event.target) as Element
      if (!target?.tagName) return
      let path = ancestry(target)
      const now = Date.now()
      const action = event.type
      if (action === 'mousedown' || action === 'pointerdown') {
        down = { path, time: now }
        return
      }
      if (action === 'click') {
        const previous = down
        down = undefined
        if (previous && now - previous.time < 1000 && !previous.path[0].isConnected && previous.path.includes(target)) {
          path = previous.path
        }
      }
      if (path.some(el => ignored(el, fields))) return
      const props = describe(path, action, win, fields)
      if (props.$copy_type) {
        capture('$copy_autocapture', props)
        return
      }
      if (action === 'click') {
        if (enabled('$dead_click')) {
          cancel()
          const href = win.location?.href
          observer?.observe(doc, { attributes: true, subtree: true, childList: true, characterData: true })
          pending = setTimeout(() => {
            cancel()
            if (href === win.location?.href && enabled('$dead_click')) capture('$dead_click', props)
          }, 1000)
        }
        if (enabled('$rageclick')) {
          const { clientX: x, clientY: y } = event as MouseEvent
          const count = last && now - last.time < 1000 && Math.abs(x - last.x) + Math.abs(y - last.y) < 30 ? last.count + 1 : 1
          last = { x, y, time: now, count }
          if (count === 3) capture('$rageclick', props)
        }
      }
      if (enabled('$autocapture')) capture('$autocapture', props)
    } catch {
      // A malformed selector or a detached DOM must not break the app's event handler.
    }
  }

  if (enabled('$autocapture') || enabled('$rageclick') || enabled('$dead_click')) {
    listen(doc, ['pointerdown', 'mousedown', 'click'], handle)
  }
  if (enabled('$autocapture')) listen(doc, ['change', 'submit'], handle)
  if (enabled('$copy_autocapture')) listen(doc, ['copy', 'cut', 'paste'], handle)
  return () => cleanup.forEach(remove => remove())
}
