import { cleanTitle, cleanUrl } from './context.js'

export function eventUUID(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

type Method = 'pushState' | 'replaceState'
type Observer = (method?: Method) => void
const histories = new WeakMap<History, { observers: Set<Observer>; restore: (() => void)[] }>()

// Share patches across clients. A router may install its own wrapper after ours.
function watchHistory(history: History, observer: Observer) {
  if (!history) return () => {}
  let shared = histories.get(history)
  if (!shared) {
    const observers = new Set<Observer>()
    const restore: (() => void)[] = []
    shared = { observers, restore }
    histories.set(history, shared)
    function notify(method?: Method) {
      for (const listener of observers) {
        try { listener(method) } catch { /* Analytics must not interrupt a navigation. */ }
      }
    }
    for (const method of ['pushState', 'replaceState'] as const) {
      const original = history[method]
      if (typeof original !== 'function') continue
      const descriptor = Object.getOwnPropertyDescriptor(history, method)
      function wrapped(this: History, ...args: Parameters<History[Method]>) {
        if (args[2] != null) notify()
        const result = original.apply(this, args)
        notify(method)
        return result
      }
      try {
        history[method] = wrapped
        restore.push(() => {
          if (history[method] !== wrapped) return
          if (descriptor) Object.defineProperty(history, method, descriptor)
          else Reflect.deleteProperty(history, method)
        })
      } catch { /* A hardened history object still supports popstate. */ }
    }
  }
  shared.observers.add(observer)
  return () => {
    if (!shared.observers.delete(observer) || shared.observers.size) return
    histories.delete(history)
    for (const undo of shared.restore) undo()
  }
}

function percentage(y: number, height: number) {
  return height <= 1 ? 1 : Math.min(1, y / height)
}

export function installNavigation(
  win: Window,
  doc: Document,
  enabled: (name: string) => boolean,
  capture: (name: string, props: Record<string, unknown>) => boolean,
): () => void {
  if (!enabled('$pageview') && !enabled('$bot_pageview') && !enabled('$pageleave')) return () => {}
  const bot = /bot\b|crawler|spider|slurp|bingpreview|facebookexternalhit|headlesschrome|phantomjs|chatgpt-user|lightpanda|cypress|googleother|mediapartners-google/i.test(win.navigator?.userAgent ?? '')
  const name = bot ? '$bot_pageview' : '$pageview'
  if (!enabled(name) && !enabled('$pageleave')) return () => {}

  let active = true
  let pending: Method | undefined
  let pathname: string
  let view: { id: string; path: string; start: number } | undefined
  let scroll: { last: number; max: number; height: number; content: number; maxContent: number; contentHeight: number } | undefined

  function measure() {
    const root = doc.scrollingElement ?? doc.documentElement
    if (!view || !root) return
    const viewport = root.clientHeight || win.innerHeight
    const height = root.scrollHeight
    if (!(height > 0 && viewport > 0)) return
    const last = Math.max(0, Math.ceil(win.scrollY ?? root.scrollTop ?? 0))
    const content = last + viewport
    scroll = {
      last, content,
      max: Math.max(last, scroll?.max ?? 0),
      height: Math.max(height - viewport, scroll?.height ?? 0),
      maxContent: Math.max(content, scroll?.maxContent ?? 0),
      contentHeight: Math.max(height, scroll?.contentHeight ?? 0),
    }
  }

  function previous(now: number) {
    if (!view) return {}
    if (!scroll) measure()
    return {
      $prev_pageview_id: view.id,
      $prev_pageview_pathname: view.path,
      $prev_pageview_duration: Math.max(0, now - view.start) / 1000,
      ...(scroll && {
        $prev_pageview_last_scroll: scroll.last,
        $prev_pageview_last_scroll_percentage: percentage(scroll.last, scroll.height),
        $prev_pageview_max_scroll: scroll.max,
        $prev_pageview_max_scroll_percentage: percentage(scroll.max, scroll.height),
        $prev_pageview_last_content: scroll.content,
        $prev_pageview_last_content_percentage: percentage(scroll.content, scroll.contentHeight),
        $prev_pageview_max_content: scroll.maxContent,
        $prev_pageview_max_content_percentage: percentage(scroll.maxContent, scroll.contentHeight),
      }),
    }
  }

  function start(navigation_type?: string) {
    if (!active) return
    const now = Date.now()
    const prior = previous(now)
    pathname = win.location?.pathname ?? ''
    const url = cleanUrl(win.location?.href ?? '')
    const path = url ? new URL(url).pathname : ''
    view = { id: eventUUID(), path, start: now }
    scroll = undefined
    if (enabled(name)) {
      capture(name, {
        ...prior, $pageview_id: view.id, $pathname: path, title: cleanTitle(doc.title ?? ''),
        ...(navigation_type && { navigation_type }),
        ...(bot && { $browser_type: 'bot' }),
      })
    }
  }

  function flush() {
    const method = pending
    pending = undefined
    if (method) start(method)
  }

  function historyChange(method?: Method) {
    // Flush the preceding change before history updates location again. Wait until
    // synchronous router code finishes setting the title for this navigation.
    if (!method) return flush()
    if (!view || win.location.pathname === pathname) return
    pending = method
    queueMicrotask(flush)
  }

  function pop() {
    flush()
    if (view && win.location.pathname !== pathname) start('popstate')
  }

  function hide() {
    flush()
    if (!view) return
    measure()
    const props = { $pageview_id: view.id, $pathname: view.path, ...previous(Date.now()) }
    view = undefined
    if (enabled('$pageleave')) capture('$pageleave', props)
  }

  function show(event: PageTransitionEvent) {
    if (event.persisted && !view) start('back_forward')
  }

  const unwatch = watchHistory(win.history, historyChange)
  win.addEventListener('popstate', pop)
  win.addEventListener('pagehide', hide)
  win.addEventListener('pageshow', show)
  win.addEventListener('scroll', measure, { capture: true })
  win.addEventListener('scrollend', measure, { capture: true })
  win.addEventListener('resize', measure)
  start()
  return () => {
    active = false
    pending = undefined
    unwatch()
    win.removeEventListener('popstate', pop)
    win.removeEventListener('pagehide', hide)
    win.removeEventListener('pageshow', show)
    win.removeEventListener('scroll', measure, { capture: true })
    win.removeEventListener('scrollend', measure, { capture: true })
    win.removeEventListener('resize', measure)
  }
}
