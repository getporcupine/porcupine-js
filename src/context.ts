const campaignKeys = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'utm_id',
  'gad_source', 'mc_cid', 'gclid', 'gclsrc', 'dclid', 'gbraid', 'wbraid', 'fbclid',
  'msclkid', 'twclid', 'li_fat_id', 'igshid', 'ttclid', 'rdt_cid', 'epik', 'qclid',
  'sccid', 'oppref', 'bfcid', 'irclid',
]

const sensitive = /[@?#=%]|:\/\/|\b(?:bearer|password|token|secret|api[-_ ]?key)\b|(?:pc_|sk_|eyJ)[\w-]{6,}|(?:\d[ -]?){13}/i

export function cleanTitle(value: string): string {
  return typeof value === 'string' && value.length <= 256 && !sensitive.test(value) ? value.trim() : ''
}

function parseUrl(value: string): URL | undefined {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return
    const parts = url.pathname.split('/')
    const decoded = parts.map(decodeURIComponent)
    url.pathname = parts.map((part, i) => {
      if (sensitive.test(decoded[i]) || /[/\\;]|^\d+$|[\w-]{24}/.test(decoded[i]) ||
          /^(?:token|auth|invite|verify|reset(?:-password)?|password-reset|magic-link)$/i.test(decoded[i - 1])) {
        return ':redacted'
      }
      return part
    }).join('/')
    return url
  } catch {
    return
  }
}

export function cleanUrl(value: string): string {
  const url = parseUrl(value)
  return url ? url.origin + url.pathname : ''
}

function attribution(win: Window, doc: Document) {
  const page = parseUrl(win.location?.href)
  const ref = parseUrl(doc.referrer)
  const props: Record<string, string> = {
    $referrer: ref ? ref.origin + ref.pathname : '$direct',
    $referring_domain: ref?.host ?? '$direct',
  }
  const engine = ref?.hostname.match(/^(?:www\.|search\.)?(google|bing|yahoo|duckduckgo)\.(?:com|[a-z]{2}|co\.[a-z]{2}|com\.[a-z]{2})$/)
  if (engine) props.$search_engine = engine[1]
  if (page) {
    props.$current_url = page.origin + page.pathname
    props.$host = page.host
    props.$pathname = page.pathname
    for (const key of campaignKeys) {
      const value = page.searchParams.get(key)
      if (value && value.length <= 200 && !sensitive.test(value)) props[key] = value
    }
  }
  return props
}

function entry(props: Record<string, string>, prefix: 'initial' | 'session_entry') {
  const result: Record<string, string> = {}
  for (const [key, value] of Object.entries(props)) {
    const name = key === '$current_url' && prefix === 'session_entry' ? 'url' : key.replace(/^\$/, '')
    result[`$${prefix}_${name}`] = value
  }
  return result
}

function device(nav: Navigator) {
  const ua = nav?.userAgent
  if (!ua) return {}
  const browsers: [string, RegExp][] = [
    ['Edge', /Edg(?:e|A|iOS)?\/([\d.]+)/], ['Opera', /OPR\/([\d.]+)/],
    ['Firefox', /(?:Firefox|FxiOS)\/([\d.]+)/], ['Chrome', /(?:Chrome|CriOS)\/([\d.]+)/],
    [/Mobile/.test(ua) ? 'Mobile Safari' : 'Safari', /Version\/([\d.]+).*Safari/],
  ]
  const systems: [string, RegExp][] = [
    ['Android', /Android ?([\d.]*)/], ['iOS', /(?:iPhone|CPU) OS ([\d_]+)/],
    ['Mac OS X', /Mac OS X ?([\d_.]*)/], ['Windows', /Windows NT ([\d.]+)/],
    ['Chrome OS', /CrOS/], ['Linux', /Linux/],
  ]
  const browser = browsers.find(([, pattern]) => pattern.test(ua))
  const system = systems.find(([, pattern]) => pattern.test(ua))
  const tablet = /iPad|Tablet/.test(ua) || (/Android/.test(ua) && !/Mobile/.test(ua)) ||
    (/Macintosh/.test(ua) && nav.maxTouchPoints > 1)
  const mobile = /Mobile|iPhone|iPod|Android/.test(ua)
  return {
    $os: system?.[0],
    $os_version: system?.[1].exec(ua)?.[1]?.replace(/_/g, '.') || undefined,
    $browser: browser?.[0],
    $browser_version: browser && parseFloat(browser[1].exec(ua)![1]),
    $device: ua.match(/iPhone|iPad|iPod|Android/)?.[0],
    $device_type: tablet ? 'Tablet' : mobile ? 'Mobile' : 'Desktop',
  }
}

export function createContext(win: Window, doc: Document): (session?: string) => Record<string, unknown> {
  const first = attribution(win, doc)
  const initial = entry(first, 'initial')
  const platform = device(win.navigator)
  let sessionEntry = entry(first, 'session_entry')
  let previousSession: string | undefined
  let timezone: string | undefined
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    // Intl may be unavailable.
  }
  return session => {
    const current = attribution(win, doc)
    if (previousSession !== undefined && session !== previousSession) {
      sessionEntry = entry(current, 'session_entry')
    }
    previousSession = session
    const language = win.navigator?.language
    return {
      ...platform, ...initial, ...sessionEntry, ...current,
      $title: cleanTitle(doc.title) || undefined,
      $browser_language: language,
      $browser_language_prefix: language?.split('-')[0],
      $timezone: timezone,
      $timezone_offset: new Date().getTimezoneOffset(),
      $screen_width: win.screen?.width,
      $screen_height: win.screen?.height,
      $viewport_width: win.innerWidth,
      $viewport_height: win.innerHeight,
    }
  }
}
