import { buildMetadata, createExceptions } from './exceptions.js'
import { createContext } from './context.js'
import { installDom, type DomFields } from './dom.js'
import { installNavigation, eventUUID } from './navigation.js'
import { createProfiles, type ProfileMethods } from './profiles.js'
import { installVitals } from './vitals.js'

const catalog = [
  '$pageview', '$pageleave', '$bot_pageview', '$screen', '$autocapture', '$dead_click',
  '$rageclick', '$copy_autocapture', '$web_vitals', '$exception', '$feature_flag_called',
  '$experiment_exposure', '$feature_enrollment_update',
] as const
export type BuiltInEvent = typeof catalog[number]
type Props = Record<string, unknown>
export interface ClientOptions extends Omit<BrowserOptions, 'api_host'> {
  api_host?: string
  builtInEvents: 'all' | readonly BuiltInEvent[]
  identity?: 'daily' | 'memory'
  context?: boolean
  profiles?: boolean
  bootstrap?: Readonly<Record<string, FeatureFlagValue>>
  dom?: DomFields
  capture_console_errors?: boolean
  beforeSend?: (event: string, properties: Props) => Props | null
}

function selection(value: ClientOptions['builtInEvents']) {
  if (value === 'all') return new Set<string>(catalog)
  if (!Array.isArray(value)) throw new TypeError('builtInEvents must be "all" or a list of built-in names')
  const result = new Set<string>()
  for (const name of value) {
    if (!catalog.includes(name)) throw new TypeError('Unknown built-in event')
    result.add(name)
  }
  return result
}

export function createClient(publicKey: string, options: ClientOptions): BrowserClient {
  const selected = selection(options?.builtInEvents)
  if (options.identity !== undefined && options.identity !== 'memory' && options.identity !== 'daily') {
    throw new TypeError('Unknown identity mode')
  }
  if (options.identity === 'daily' && options.profiles) throw new TypeError('Daily IDs cannot be linked')
  return startClient(publicKey, { ...options, api_host: options.api_host ?? 'https://api.getporcupine.eu' }, selected)
}

// Replaced at build time with the package version.
declare const SDK_VERSION: string

export interface BrowserOptions {
  api_host: string
  /** Queue one $pageview during browser init. Defaults to true. */
  capture_pageview?: boolean
  /** Capture window errors and unhandled promise rejections. Defaults to false. */
  capture_exceptions?: boolean
  /** Load flags at startup. Defaults to false. Pass a context to supply an initial identity. */
  feature_flags?: boolean | FeatureFlagContext
  build_id?: string
  release?: string
}

export type CloudBrowserOptions = Omit<BrowserOptions, 'api_host'>
export type FeatureFlagValue = boolean | string
export type FeatureFlagPayload = null | boolean | number | string | FeatureFlagPayload[] | { [key: string]: FeatureFlagPayload }

export interface FeatureFlagContext {
  /** Omit to generate an anonymous ID for this client. */
  distinct_id?: string
  person_properties?: Readonly<Record<string, unknown>>
  groups?: Readonly<Record<string, string>>
  group_properties?: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  flag_keys?: readonly string[]
}

export interface BrowserClient extends ProfileMethods {
  /** Ask idle queues to start sending now. Delivery continues asynchronously. */
  flush(): void
  /** Values supplied for local testing never record exposures. Clear with {}. */
  overrideFeatureFlags(values: Readonly<Record<string, FeatureFlagValue>>): void
  updateEarlyAccessFeatureEnrollment(key: string, enrolled: boolean, stage?: string): boolean
  onFeatureFlags(listener: (success: boolean) => void): () => void
  /** Return whether the event entered the local queue. */
  capture(event: string, properties?: Readonly<Record<string, unknown>>): boolean
  /** Return whether the exception entered the local queue. */
  captureException(error: unknown): boolean
  getFeatureFlag(key: string, options?: { send_event?: boolean }): FeatureFlagValue | undefined
  isFeatureEnabled(key: string, options?: { send_event?: boolean }): boolean | undefined
  /** Read the decoded payload without tracking an exposure. */
  getFeatureFlagPayload(key: string): FeatureFlagPayload | undefined
  /** Wait for the current evaluation. Resolves false if it fails or is superseded. */
  ready(): Promise<boolean>
  /** Re-evaluate the current context, sharing any active request for it. */
  reloadFeatureFlags(): Promise<boolean>
  /**
   * Replace the evaluation context and reload. Omit the context to switch to a new anonymous ID.
   * Throws synchronously for an invalid ID or properties that cannot be serialized as JSON.
   */
  setFeatureFlagContext(context?: FeatureFlagContext): Promise<boolean>
  /** Drop pending events and stop this client. */
  disable(): void
}

const maxBatchEvents = 20
const maxBatchBytes = 48 * 1024
const maxKeepaliveBytes = 64 * 1024
const maxQueueEvents = 200
const maxQueueBytes = 256 * 1024
const maxEventAgeMs = 120_000
const flushDelayMs = 1_000
const requestTimeoutMs = 10_000
const maxRetries = 3
const maxRetryDelayMs = 30_000
const retryJitterMs = 250
const quotaCooldownMs = 60_000
const maxExceptionsPerWindow = 10
const exceptionWindowMs = 60_000
const browserEvents = new Set(['$pageview', '$pageleave', '$autocapture', '$screen', '$exception', '$feature_flag_called'])
const cookieless = '$posthog_cookieless'

type Flag = { value: FeatureFlagValue; payload?: string; metadata?: Props; reason?: Props }
type FlagSnapshot = { flags: Map<string, Flag>; requestId: string; partial: boolean }

type QueuedEvent = { json: string; bytes: number; expiresAt: number }
type RetryBatch = { count: number; retries: number }

type Delivery =
  | { kind: 'idle' }
  | { kind: 'scheduled'; timer: ReturnType<typeof setTimeout> }
  | { kind: 'sending'; controller: AbortController }
  | { kind: 'disabled' }

type Outcome = 'accepted' | 'refused' | 'quota' | 'retry'

function browserEndpoint(apiHost: string, path: string, search = ''): string {
  const message = 'api_host must be an absolute HTTP(S) base URL without credentials, a query, or a fragment'
  let url: URL
  try {
    url = new URL(apiHost)
  } catch {
    throw new TypeError(message)
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.href.includes('?') || url.href.includes('#')) {
    throw new TypeError(message)
  }
  url.pathname = url.pathname.replace(/\/+$/, '') + path
  url.search = search
  return url.href
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function flagSnapshot(value: unknown): FlagSnapshot | undefined {
  if (!isRecord(value) || !isRecord(value.flags) || typeof value.requestId !== 'string' ||
      typeof value.errorsWhileComputingFlags !== 'boolean') return undefined
  const flags = new Map<string, Flag>()
  for (const [key, flag] of Object.entries(value.flags)) {
    if (!isRecord(flag) || flag.key !== key || typeof flag.enabled !== 'boolean' ||
        (flag.variant !== undefined && typeof flag.variant !== 'string')) return undefined
    const payload = isRecord(flag.metadata) && typeof flag.metadata.payload === 'string'
      ? flag.metadata.payload
      : undefined
    flags.set(key, { value: flag.enabled ? (flag.variant ?? true) : false, payload,
      metadata: isRecord(flag.metadata) ? flag.metadata : undefined,
      reason: isRecord(flag.reason) ? flag.reason : undefined })
  }
  return { flags, requestId: value.requestId, partial: value.errorsWhileComputingFlags }
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined
  if (/^\d+$/.test(value)) return Number(value) * 1_000
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function acknowledgment(value: unknown, count: number): Outcome {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'retry'
  if ('code' in value && (value.code === 'ingestion_budget_exceeded' || value.code === 'exception_ingestion_budget_exceeded' || value.code === 'ingestion_suspended')) {
    return 'quota'
  }
  if ('quota_limited' in value) {
    if (!Array.isArray(value.quota_limited) || !value.quota_limited.every(item => typeof item === 'string' && item.length > 0)) {
      return 'retry'
    }
    if (value.quota_limited.length > 0) return 'quota'
  }
  if (!('status' in value) || value.status !== 1 || !('durability' in value) || 'code' in value || 'error' in value) {
    return 'retry'
  }
  if ((value.durability === 'buffered' || value.durability === 'durable') && 'received' in value && value.received === count) {
    return 'accepted'
  }
  if (
    value.durability === 'durable' &&
    'accepted' in value && isCount(value.accepted) &&
    'duplicates' in value && isCount(value.duplicates) &&
    'identity_ignored' in value && value.identity_ignored === 0 &&
    value.accepted + value.duplicates === count
  ) {
    return 'accepted'
  }
  return 'retry'
}

/** Initialize capture against Porcupine Cloud. */
export function initCloud(publicKey: string, options?: CloudBrowserOptions | Omit<ClientOptions, 'api_host'>): BrowserClient {
  return init(publicKey, { ...options, api_host: 'https://api.getporcupine.eu' })
}

export function init(publicKey: string, options: BrowserOptions | (ClientOptions & { api_host: string })): BrowserClient {
  if (options && 'builtInEvents' in options) {
    browserEndpoint(options.api_host, '/batch/')
    return createClient(publicKey, options)
  }
  return startClient(publicKey, options)
}

function startClient(publicKey: string, options: BrowserOptions & Partial<ClientOptions>, selected?: Set<string>): BrowserClient {
  if (typeof publicKey !== 'string' || !/^pc_ci_[a-zA-Z0-9_-]{1,128}$/.test(publicKey)) {
    throw new TypeError('A public pc_ci_ ingestion key is required')
  }
  const endpoint = browserEndpoint(options?.api_host, '/batch/')
  const flagsEndpoint = options.feature_flags ? browserEndpoint(options.api_host, '/flags/', '?v=2') : undefined
  const encoder = new TextEncoder()
  const keyJson = JSON.stringify(publicKey)
  const envelopeBytes = encoder.encode(batchBody('2000-01-01T00:00:00.000Z', '')).length
  const pageWindow = typeof window === 'undefined' ? undefined : window
  const pageDocument = typeof document === 'undefined' ? undefined : document
  let pendingEvents = 0
  let pendingBytes = 0
  let enabled = true
  const analytics = deliveryQueue({ keepaliveBytes: maxBatchBytes, maxEvents: maxQueueEvents, maxBytes: maxQueueBytes })
  const exceptions = deliveryQueue({
    keepaliveBytes: maxKeepaliveBytes - maxBatchBytes,
    maxEvents: maxQueueEvents / 2,
    maxBytes: maxQueueBytes / 2,
  })
  const buildId = buildMetadata(options.build_id)
  const release = buildMetadata(options.release)
  let exceptionWindowEnds = 0
  let exceptionCount = 0
  const legacy = selected === undefined
  const allowed = (name: string) => enabled && (selected ?? browserEvents).has(name)
  const daily = options.identity === 'daily'
  let distinctId = legacy || daily ? cookieless : eventUUID()
  let session = ''
  let lastActivity = 0
  let sessionStart = 0
  let viewId: string | undefined
  const withContext = !legacy && options.context !== false && !!pageWindow && !!pageDocument
  const windowId = withContext && !daily ? eventUUID() : undefined
  let context = withContext ? createContext(pageWindow, pageDocument) : undefined
  const listeners = new Set<(success: boolean) => void>()
  let lastResult: boolean | undefined
  const cleanup: (() => void)[] = []
  function localValues(values: Readonly<Record<string, FeatureFlagValue>>) {
    if (!isRecord(values)) throw new TypeError('Expected a flag map')
    const result = new Map<string, FeatureFlagValue>()
    for (const [key, value] of Object.entries(values)) {
      if (!key || (typeof value !== 'boolean' && typeof value !== 'string')) throw new TypeError('Invalid local flag')
      result.set(key, value)
    }
    return result
  }
  const bootstrap = localValues(options.bootstrap ?? {})
  let overrides = new Map<string, FeatureFlagValue>()
  function overrideFeatureFlags(values: Readonly<Record<string, FeatureFlagValue>>) {
    if (!enabled) return
    overrides = localValues(values)
    notify(true)
  }
  function notify(success: boolean) {
    for (const listener of listeners) {
      try { listener(success) } catch { /* Isolate subscriber errors. */ }
    }
  }
  let flagIdentity = distinctId
  let flagsBody = ''
  let snapshot: FlagSnapshot | undefined
  let flagGeneration = 0
  let flagRequest: { controller: AbortController; result: Promise<boolean> } | undefined
  let flagResult = Promise.resolve(false)
  const exposures = new Map<string, Map<string, Set<FeatureFlagValue>>>()

  function reloadFeatureFlags(): Promise<boolean> {
    if (!flagsEndpoint || !enabled) return Promise.resolve(false)
    if (flagRequest) return flagRequest.result
    const controller = new AbortController()
    const body = flagsBody
    const generation = ++flagGeneration
    flagResult = Promise.resolve().then(() => loadFlags(flagsEndpoint, controller, body)).then(success => {
      if (generation === flagGeneration && enabled) {
        lastResult = success
        notify(success)
      }
      return success
    })
    flagRequest = { controller, result: flagResult }
    return flagResult
  }

  async function loadFlags(url: string, controller: AbortController, body: string): Promise<boolean> {
    if (controller.signal.aborted) return false
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs)
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body,
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: controller.signal,
      })
      if (!response.ok) {
        void response.body?.cancel().catch(() => {})
        return false
      }
      const next = flagSnapshot(await response.json())
      if (controller.signal.aborted || !next) return false
      snapshot = next
      return true
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
      if (flagRequest?.controller === controller) flagRequest = undefined
    }
  }

  function onFeatureFlags(listener: (success: boolean) => void) {
    if (!enabled) return () => {}
    listeners.add(listener)
    if (lastResult !== undefined || overrides.size || bootstrap.size) listener(lastResult ?? true)
    return () => { listeners.delete(listener) }
  }

  function setFeatureFlagContext(context?: FeatureFlagContext): Promise<boolean> {
    if (!flagsEndpoint || !enabled) return Promise.resolve(false)
    const nextId = context?.distinct_id ?? eventUUID()
    if (typeof nextId !== 'string' || !nextId.trim() || nextId === cookieless || encoder.encode(nextId).length > 255) {
      throw new TypeError('The feature flag distinct ID must be a non-blank identifier up to 255 bytes')
    }
    const properties = context?.person_properties
    if (properties !== undefined && !isRecord(properties)) throw new TypeError('person_properties must be an object')
    const nextBody = JSON.stringify({ api_key: publicKey, distinct_id: nextId, person_properties: properties,
      groups: context?.groups, group_properties: context?.group_properties, flag_keys: context?.flag_keys })
    if (nextBody === flagsBody) return reloadFeatureFlags()
    flagRequest?.controller.abort()
    flagRequest = undefined
    snapshot = undefined
    lastResult = undefined
    if (flagsBody) bootstrap.clear()
    if (flagIdentity !== nextId && !daily) {
      session = ''
      if (flagsBody) overrides.clear()
    }
    flagIdentity = nextId
    if (!daily) distinctId = nextId
    flagsBody = nextBody
    return reloadFeatureFlags()
  }

  function readFlag(key: string, send: boolean): Flag | undefined {
    const flag = snapshot?.flags.get(key)
    if (!flag || !snapshot || !send || daily) return flag
    const metadata = flag.metadata
    const props: Props = {
      $feature_flag: key,
      $feature_flag_response: flag.value,
      $feature_flag_request_id: snapshot.requestId,
    }
    if (!legacy && metadata) {
      props.$feature_flag_id = metadata.id
      props.$feature_flag_version = metadata.version
    }
    function once(event: string, scope: string, value: FeatureFlagValue, properties: Props) {
      if (!allowed(event)) return
      let flags = exposures.get(flagIdentity)
      if (!flags) exposures.set(flagIdentity, flags = new Map())
      let values = flags.get(scope)
      if (!values) flags.set(scope, values = new Set())
      if (!values.has(value) && capture(event, properties)) values.add(value)
    }
    once('$feature_flag_called', key, flag.value, props)
    if (metadata?.config_version === 2 && flag.reason?.code === 'experiment_split' &&
        metadata.rule_type === 'experiment' && typeof metadata.rule_id === 'string' &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(metadata.rule_id) &&
        typeof metadata.variant_key === 'string') {
      once('$experiment_exposure', JSON.stringify([key, metadata.rule_id]), metadata.variant_key, {
        ...props, $feature_flag_variant_key: metadata.variant_key,
        $feature_flag_rule_id: metadata.rule_id, locally_evaluated: false,
      })
    }
    return flag
  }

  function getFeatureFlag(key: string, options?: { send_event?: boolean }): FeatureFlagValue | undefined {
    if (!enabled) return undefined
    if (overrides.has(key)) return overrides.get(key)
    if (!snapshot && bootstrap.has(key)) return bootstrap.get(key)
    return readFlag(key, options?.send_event !== false)?.value ?? (snapshot && !snapshot.partial ? false : undefined)
  }

  function isFeatureEnabled(key: string, options?: { send_event?: boolean }): boolean | undefined {
    const value = getFeatureFlag(key, options)
    return value === undefined ? undefined : value !== false
  }

  function getFeatureFlagPayload(key: string): FeatureFlagPayload | undefined {
    if (overrides.has(key)) return undefined
    const payload = snapshot?.flags.get(key)?.payload
    if (payload === undefined) return undefined
    try {
      return JSON.parse(payload)
    } catch {
      return undefined
    }
  }

  function batchBody(sentAt: string, events: string): string {
    return `{"api_key":${keyJson},"sent_at":"${sentAt}","batch":[${events}]}`
  }

  function deliveryQueue({ keepaliveBytes, maxEvents, maxBytes }: { keepaliveBytes: number; maxEvents: number; maxBytes: number }) {
    const queue: QueuedEvent[] = []
    let queueBytes = 0
    let delivery: Delivery = { kind: 'idle' }
    let retryBatch: RetryBatch | undefined
    let notBefore = 0

    function discard(count: number): void {
      const removed = queue.splice(0, count)
      pendingEvents -= removed.length
      for (const entry of removed) {
        queueBytes -= entry.bytes + 1
        pendingBytes -= entry.bytes + 1
      }
    }

    function discardExpired(now: number): number {
      let count = 0
      for (const entry of queue) {
        if (entry.expiresAt > now) break
        count++
      }
      discard(count)
      return count
    }

    function flush(): void {
      if (delivery.kind === 'scheduled') clearTimeout(delivery.timer)
      else if (delivery.kind !== 'idle') return
      delivery = { kind: 'idle' }
      const now = performance.now()
      const expired = discardExpired(now)
      if (retryBatch) {
        retryBatch.count -= expired
        if (retryBatch.count <= 0) retryBatch = undefined
      }
      if (queue.length === 0) return
      if (now < notBefore) {
        // Wake for expiration even when the server asks for a much longer wait.
        const delay = Math.ceil(Math.min(notBefore, queue[0].expiresAt) - now)
        delivery = { kind: 'scheduled', timer: setTimeout(flush, delay) }
        return
      }
      if (retryBatch) {
        const { count, retries } = retryBatch
        retryBatch = undefined
        void send(count, retries)
        return
      }
      let count = 0
      let bytes = envelopeBytes
      for (const entry of queue) {
        bytes += entry.bytes + (count === 0 ? 0 : 1)
        if (count === maxBatchEvents || bytes > maxBatchBytes) break
        count++
      }
      if (count > 0) void send(count, 0)
    }

    function scheduleFlush(): void {
      if ((delivery.kind !== 'idle' && delivery.kind !== 'scheduled') || queue.length === 0) return
      if (performance.now() < notBefore) {
        if (delivery.kind === 'idle') flush()
      } else if (queue.length >= maxBatchEvents || queueBytes + envelopeBytes >= maxBatchBytes) {
        flush()
      } else if (delivery.kind === 'idle') {
        delivery = { kind: 'scheduled', timer: setTimeout(flush, flushDelayMs) }
      }
    }

    function finish(count: number, retries: number, outcome: Outcome, retryAfterMs: number): void {
      if (delivery.kind === 'disabled') return
      const now = performance.now()
      if (outcome === 'quota') {
        notBefore = now + Math.max(quotaCooldownMs, retryAfterMs)
      } else if (outcome === 'retry') {
        const backoff = 1_000 * 2 ** retries + Math.floor(Math.random() * retryJitterMs)
        const delay = Math.max(backoff, retryAfterMs)
        notBefore = now + delay
        if (retries < maxRetries && delay <= maxRetryDelayMs) {
          retryBatch = { count, retries: retries + 1 }
        }
      }
      if (!retryBatch) discard(count)
      delivery = { kind: 'idle' }
      scheduleFlush()
    }

    async function send(count: number, retries: number): Promise<void> {
      const controller = new AbortController()
      delivery = { kind: 'sending', controller }
      const timeout = setTimeout(() => controller.abort(), requestTimeoutMs)
      let outcome: Outcome
      let retryAfterMs = 0
      try {
        const batch = queue.slice(0, count).map(entry => entry.json).join(',')
        const body = batchBody(new Date().toISOString(), batch)
        const response = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'text/plain' },
          body,
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          keepalive: encoder.encode(body).length <= keepaliveBytes,
          signal: controller.signal,
        })
        retryAfterMs = retryAfter(response.headers.get('Retry-After')) ?? 0
        if (response.status === 200) {
          outcome = acknowledgment(await response.json(), count)
        } else {
          void response.body?.cancel().catch(() => {})
          outcome = response.status === 408 || response.status === 429 || response.status >= 500
            ? 'retry'
            : 'refused'
        }
      } catch {
        outcome = 'retry'
      } finally {
        clearTimeout(timeout)
      }
      finish(count, retries, outcome, retryAfterMs)
    }

    function enqueue(entry: QueuedEvent): boolean {
      if (queue.length >= maxEvents || queueBytes + entry.bytes + 1 > maxBytes) return false
      queue.push(entry)
      queueBytes += entry.bytes + 1
      pendingEvents++
      pendingBytes += entry.bytes + 1
      scheduleFlush()
      return true
    }

    function disable(): void {
      const previous = delivery
      delivery = { kind: 'disabled' }
      retryBatch = undefined
      discard(queue.length)
      if (previous.kind === 'sending') previous.controller.abort()
      if (previous.kind === 'scheduled') clearTimeout(previous.timer)
    }

    return { enqueue, flush, disable }
  }

  function flush(): void {
    analytics.flush()
    exceptions.flush()
  }

  function hasSpace(): boolean {
    return enabled && pendingEvents < maxQueueEvents && pendingBytes < maxQueueBytes
  }

  function updateEarlyAccessFeatureEnrollment(key: string, enrolled: boolean, stage?: string): boolean {
    const field = '$feature_enrollment/' + key
    if (!allowed('$feature_enrollment_update') || !options.profiles ||
        typeof key !== 'string' || !key.trim() || encoder.encode(field).length > 200 ||
        typeof enrolled !== 'boolean' || (stage !== undefined && typeof stage !== 'string')) return false
    return enqueueEvent('$feature_enrollment_update', {
      $feature_flag: key, $feature_enrollment: enrolled, $feature_enrollment_stage: stage,
      $set: { [field]: enrolled },
    }, distinctId, true)
  }

  function capture(event: string, properties: Readonly<Props> = {}): boolean {
    if (typeof event !== 'string' || (event.trimStart().startsWith('$') && !allowed(event))) return false
    return enqueueEvent(event, properties, distinctId)
  }

  function sharedContext() {
    if (!context) return {}
    const now = Date.now()
    if (!daily && (!session || now - lastActivity >= 1800000 || now - sessionStart >= 86400000)) {
      session = eventUUID()
      sessionStart = now
    }
    lastActivity = now
    const props = context(session)
    if (!daily) Object.assign(props, { $session_id: session, $window_id: windowId, $pageview_id: viewId })
    if (snapshot && !daily && allowed('$feature_flag_called')) {
      const active: string[] = []
      for (const [key, { value }] of snapshot.flags) {
        props['$feature/' + key] = value
        if (value !== false) active.push(key)
      }
      props.$active_feature_flags = active
    }
    return props
  }

  function enqueueEvent(event: string, properties: Readonly<Props>, id: string, control = false, uuid?: string): boolean {
    if (!hasSpace() || event.length > 500 || !event.trim() || encoder.encode(event).length > 500 || !isRecord(properties)) return false
    const timestamp = new Date().toISOString()
    let json: string
    try {
      const input = control || event === '$exception' ? { ...properties } :
        { ...sharedContext(), ...profiles.properties(), ...properties }
      const filtered = options.beforeSend ? options.beforeSend(event, input) : input
      if (!isRecord(filtered)) return false
      const props: Props = { __proto__: null, ...filtered, $lib: 'porcupine-browser', $lib_version: SDK_VERSION }
      delete props.token
      delete props.distinct_id
      if (typeof props.toJSON === 'function') delete props.toJSON
      if (!control && !legacy) {
        for (const key of ['$set', '$set_once', '$unset', '$anon_distinct_id', '$process_person_profile']) delete props[key]
      }
      json = JSON.stringify({ event, uuid: uuid ?? eventUUID(), distinct_id: id, timestamp, properties: props })
    } catch {
      return false
    }
    if (json.length + envelopeBytes > maxBatchBytes) return false
    const bytes = encoder.encode(json).length
    if (!hasSpace() || bytes + envelopeBytes > maxBatchBytes || pendingBytes + bytes + 1 > maxQueueBytes) return false
    const destination = event === '$exception' ? exceptions : analytics
    return destination.enqueue({ json, bytes, expiresAt: performance.now() + maxEventAgeMs })
  }

  function queueException(properties: Props): boolean {
    if (!allowed('$exception') || !hasSpace()) return false
    const now = performance.now()
    if (now >= exceptionWindowEnds) {
      exceptionWindowEnds = now + exceptionWindowMs
      exceptionCount = 0
    }
    if (exceptionCount >= maxExceptionsPerWindow) return false
    const queued = enqueueEvent('$exception', {
      ...properties, $exception_build_id: buildId, $exception_release: release,
    }, legacy || daily ? distinctId : eventUUID())
    if (queued) exceptionCount++
    return queued
  }

  function onVisibilityChange(): void {
    if (pageDocument?.visibilityState === 'hidden') flush()
  }

  function disable(): void {
    if (!enabled) return
    enabled = false
    listeners.clear()
    overrides.clear()
    bootstrap.clear()
    flagRequest?.controller.abort()
    flagRequest = undefined
    flagResult = Promise.resolve(false)
    snapshot = undefined
    exposures.clear()
    analytics.disable()
    exceptions.disable()
    for (const stop of cleanup.splice(0)) stop()
    pageWindow?.removeEventListener('pagehide', flush)
    pageDocument?.removeEventListener('visibilitychange', onVisibilityChange)
  }

  const initialFlags = typeof options.feature_flags === 'object' ? options.feature_flags : undefined
  if (flagsEndpoint) setFeatureFlagContext(initialFlags)
  const profiles = createProfiles({
    enabled: options.profiles === true, active: () => enabled, currentId: () => distinctId,
    anonymousId: initialFlags?.distinct_id ? undefined : distinctId,
    uuid: eventUUID,
    send: (event, props, id) => {
      if (flagsEndpoint && encoder.encode(id).length > 255) return false
      return enqueueEvent(event, props, id, true)
    },
    changeId(id) {
      distinctId = id
      session = ''
      bootstrap.clear()
      overrides.clear()
      viewId = undefined
      exposures.clear()
      if (withContext) context = createContext(pageWindow, pageDocument)
      if (flagsEndpoint) void setFeatureFlagContext({ distinct_id: id, flag_keys: initialFlags?.flag_keys })
    },
  })

  const autoErrors = allowed('$exception') && (options.capture_exceptions ?? !legacy)
  const reporter = createExceptions(pageWindow, autoErrors,
    autoErrors && (options.capture_console_errors ?? !legacy), queueException, !legacy)
  cleanup.push(reporter.stop)
  try {
    if (pageWindow && pageDocument) {
      if (legacy) {
        if (options.capture_pageview !== false) capture('$pageview')
      } else {
        const automatic = (name: string) => allowed(name) &&
          (options.capture_pageview !== false || (name !== '$pageview' && name !== '$bot_pageview'))
        cleanup.push(installNavigation(pageWindow, pageDocument, automatic, (name, props) => {
          if (!allowed(name)) return false
          const uuid = name !== '$pageleave' && typeof props.$pageview_id === 'string' ? props.$pageview_id : undefined
          if (uuid) viewId = uuid
          return enqueueEvent(name, props, distinctId, false, uuid)
        }))
        cleanup.push(installDom(pageWindow, pageDocument, allowed, capture, options.dom))
        if (allowed('$web_vitals') && typeof PerformanceObserver !== 'undefined') cleanup.push(installVitals(capture))
      }
    }
    pageWindow?.addEventListener('pagehide', flush)
    pageDocument?.addEventListener('visibilitychange', onVisibilityChange)
  } catch (error) {
    disable()
    throw error
  }

  return {
    ...profiles.methods, capture, flush, disable, onFeatureFlags, overrideFeatureFlags,
    captureException: error => allowed('$exception') && reporter.report(error),
    getFeatureFlag, getFeatureFlagPayload, isFeatureEnabled, updateEarlyAccessFeatureEnrollment,
    ready: () => flagResult, reloadFeatureFlags, setFeatureFlagContext,
  }
}
