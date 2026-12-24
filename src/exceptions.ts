const maxMessageLength = 1024
const maxFrames = 12
const maxFrameLength = 512

type Frame = { filename: string; lineno: number; colno: number; function?: string }
type Location = { filename: unknown; lineno: unknown; colno: unknown }

function message(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.slice(0, maxMessageLength)
    .replace(/[a-z][a-z\d+.-]*:\/\/\S+|(?:data|blob|javascript):\S+/gi, '[url]')
    .replace(/[^\s]*[?#][^\s]*/g, '[redacted]')
    .replace(/\b(?:authorization|bearer|password|passwd|secret|(?:access[_ -]?)?token|api[_ -]?key|cookie)["']?\s*(?:[:=]\s*|\s+)(?:(?:bearer|basic)\s+)?(?:"[^"]*"?|'[^']*'?|[^\s,;]+)/gi, '[redacted]')
    .replace(/\S*[@/]\S+|\b(?:pc_|sk_|eyJ)[\w.-]{6,}|(?:\d[ -]?){13,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim() || undefined
}

export function buildMetadata(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128 || !/^[\w.-]+$/.test(value)) return undefined
  return value
}

// Retain common asset paths for source maps without sending arbitrary route parameters.
function assetPath(path: string): string {
  const parts = path.split('/')
  return parts.map((part, index) => {
    if (!part || /^(?:assets|static|dist|build|js|chunks|_next|scripts|bundle|public|vendor|src|lib|\.)$/i.test(part)) return part
    if (index === parts.length - 1 && /^[\w.-]+\.(?:[cm]?js|jsx|tsx?|vue|wasm)$/i.test(part)) return part
    return '_'
  }).join('/')
}

function frame(location: Location): Frame | undefined {
  const { filename, lineno, colno } = location
  if (typeof filename !== 'string' || filename.length > maxFrameLength) return undefined
  if (typeof lineno !== 'number' || !Number.isSafeInteger(lineno) || lineno < 1) return undefined
  if (typeof colno !== 'number' || !Number.isSafeInteger(colno) || colno < 0) return undefined

  const path = filename.split(/[?#]/, 1)[0]
  if (/^https?:\/\//i.test(path)) {
    try {
      const url = new URL(path)
      return { filename: url.origin + assetPath(url.pathname), lineno, colno }
    } catch {
      return undefined
    }
  }
  if (path.startsWith('//') || !/^[\w./@%+~$-]+$/.test(path)) return undefined
  return { filename: assetPath(path), lineno, colno }
}

function stackFrames(stack: unknown): Frame[] {
  if (typeof stack !== 'string') return []
  const frames: Frame[] = []
  for (const line of stack.slice(0, 16_384).split('\n')) {
    if (frames.length === maxFrames) break
    const entry = line.trim()
    const chrome = /^at (?:(.*?) \((.*)\)|(.*))$/.exec(entry)
    const firefox = chrome ? null : /^(.*?)@((?:(?:https?:)?\/\/|\.?\/|[\w-]+\/).*)$/i.exec(entry)
    const location = chrome ? chrome[2] ?? chrome[3] : firefox?.[2]
    if (!location) continue
    const parts = /^(.+):(\d+):(\d+)$/.exec(location)
    if (!parts) continue
    const parsed = frame({ filename: parts[1], lineno: Number(parts[2]), colno: Number(parts[3]) })
    if (!parsed) continue
    const name = chrome?.[1] ?? firefox?.[1]
    if (name && name.length <= 128 && /^[\w.<> $-]+$/.test(name)) parsed.function = name
    frames.push(parsed)
  }
  return frames.reverse()
}

function errorProperty(error: Error, field: 'name' | 'message' | 'stack' | 'cause'): unknown {
  try {
    return (error as Error & { cause?: unknown })[field]
  } catch {
    return undefined
  }
}

function exception(error: unknown, location?: Location) {
  let type = 'Error'
  let value = message(error)
  let frames: Frame[] = []
  const isError = error instanceof Error
  if (isError) {
    type = buildMetadata(errorProperty(error, 'name')) ?? type
    value = message(errorProperty(error, 'message'))
    frames = stackFrames(errorProperty(error, 'stack'))
  }
  if (frames.length === 0 && location) {
    const source = frame(location)
    if (source) frames.push(source)
  }

  const entry = { type, value: value ?? (isError ? type : 'Non-Error thrown') }
  return frames.length === 0 ? entry : { ...entry, stacktrace: { type: 'raw', frames } }
}

type Source = 'manual' | 'onerror' | 'onunhandledrejection' | 'console.error'
type Reporter = (error: unknown, source: Source, location?: Location) => boolean

// One wrapper per console allows clients to detach in either order.
const consoles = new WeakMap<Console, { reports: Set<Reporter>; restore: () => void }>()

function observeConsole(target: Console, report: Reporter) {
  let shared = consoles.get(target)
  if (!shared) {
    const original = target.error
    const reports = new Set<Reporter>()
    function wrapped(this: Console, ...args: unknown[]) {
      original.apply(this, args)
      for (const listener of [...reports]) listener(args[0], 'console.error')
    }
    target.error = wrapped
    shared = { reports, restore() {
      consoles.delete(target)
      try {
        if (target.error === wrapped) target.error = original
      } catch { /* The console was frozen after installation. */ }
    } }
    consoles.set(target, shared)
  }
  shared.reports.add(report)
  return () => {
    shared.reports.delete(report)
    if (!shared.reports.size) shared.restore()
  }
}

export function createExceptions(
  win: Window | undefined,
  auto: boolean,
  consoleErrors: boolean,
  capture: (props: Record<string, unknown>) => boolean,
  metadata = true,
) {
  const seen = new WeakSet<Error>()
  let busy = false
  let stopped = false

  const submit: Reporter = (error, source, location) => {
    if (busy || stopped) return false
    busy = true
    try {
      if (error instanceof Error && seen.has(error)) return false
      const handled = source === 'manual' || source === 'console.error'
      const list = []
      const chain = new Set<Error>()
      // Keep the reported error first. The server accepts at most four entries.
      let current = source === 'console.error' && !(error instanceof Error) ? 'Console error' : error
      while (list.length < 4) {
        if (current instanceof Error && chain.has(current)) break
        const entry = exception(current, list.length === 0 ? location : undefined)
        list.push(metadata ? { ...entry, mechanism: { handled, type: source } } : entry)
        if (!(current instanceof Error) || list.length === 4) break
        chain.add(current)
        current = errorProperty(current, 'cause')
        if (current == null) break
      }
      const queued = capture({
        $exception_list: list,
        ...(metadata && { $exception_handled: handled, $exception_source: source }),
      })
      if (queued && error instanceof Error) seen.add(error)
      return queued
    } catch {
      return false
    } finally {
      busy = false
    }
  }

  function onError(event: ErrorEvent) {
    if (event.error == null && !event.message) return
    submit(event.error ?? event.message, 'onerror', event)
  }
  function onRejection(event: PromiseRejectionEvent) {
    submit(event.reason, 'onunhandledrejection')
  }
  if (auto) {
    win?.addEventListener('error', onError)
    win?.addEventListener('unhandledrejection', onRejection)
  }
  let detach: (() => void) | undefined
  if (consoleErrors && win) {
    try {
      const target = (win as Window & { console?: Console }).console
      if (typeof target?.error === 'function') detach = observeConsole(target, submit)
    } catch { /* A frozen console cannot be instrumented. */ }
  }
  return {
    report: (error: unknown) => submit(error, 'manual'),
    stop() {
      if (stopped) return
      stopped = true
      if (auto) {
        win?.removeEventListener('error', onError)
        win?.removeEventListener('unhandledrejection', onRejection)
      }
      detach?.()
    },
  }
}
