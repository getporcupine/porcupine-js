# Porcupine browser SDK

Track events, evaluate feature flags, and capture exceptions from the browser
with Porcupine. The SDK bundles its collectors, including web-vitals.

Use a public `pc_ci_` key from a Porcupine project with mixed ingestion enabled.
If the server restricts capture origins, include your app's origin in its
allowlist.

## Install

```sh
npm install @getporcupine/browser
```

You can also install the tarball for a specific [GitHub release](https://github.com/getporcupine/porcupine-js/releases).

```sh
npm install https://github.com/getporcupine/porcupine-js/releases/download/v0.51.0/porcupine-browser-0.51.0.tgz
```

If you installed an earlier tarball from the Porcupine server repository, remove
`@porcupine/browser` from your app and update your imports to `@getporcupine/browser`.

## Choose what to capture

```ts
import { createClient } from '@getporcupine/browser'

const analytics = createClient('pc_ci_YOUR_KEY', { builtInEvents: 'all' })
analytics.capture('signup_completed', { plan: 'starter' })
```

The client starts immediately. Initialize it when your app allows collection.
The default endpoint is `https://api.getporcupine.eu`. Pass
`api_host: 'https://analytics.example.com'` to self-host.

| Required selection | What is sent in addition to your custom events |
| --- | --- |
| `builtInEvents: 'all'` | Every built-in in the installed version, including automatic errors and console errors |
| `builtInEvents: ['$pageview', '$exception']` | Only these built-ins, including when called manually |
| `builtInEvents: []` | No built-in events |

The list is case-sensitive. Invalid selections throw before collection.
Custom event names must stay outside the reserved `$` namespace. The selection
applies to event names. By default custom events also carry browser context.
Use `context: false` to omit shared browser context. Event-specific fields
such as the page path on automatic pageviews still apply.

`all` follows SDK updates. A release can add or remove events, triggers or
fields. Review changes before upgrading. Pin an exact version to freeze
behavior. Automatic collectors include:

- `$pageview`, `$bot_pageview` and `$pageleave` for loads, history pathname
  changes, restored pages and exits, including duration and scroll depth.
  Bot detection is heuristic. `$screen` is manual.
- `$autocapture` for clicks, changes and submissions with element metadata,
  `$rageclick` for repeated nearby clicks, `$dead_click` for apparently
  unresponsive clicks and `$copy_autocapture` for clipboard gestures.
- `$web_vitals` for browser-supported CLS, FCP, INP and LCP.
- `$exception` for uncaught errors, rejected promises, console errors and
  `captureException(error)`. Set `capture_console_errors: false` to skip
  console errors. Set `capture_exceptions: false` for manual reporting only.
- `$feature_flag_called` on evaluated flag reads and `$experiment_exposure`
  only for a matching version 2 experiment split with rule and variant
  attribution. Remote evaluation requires `feature_flags`.
- `$feature_enrollment_update` from explicit
  `updateEarlyAccessFeatureEnrollment(key, enrolled, stage?)` with profiles
  enabled. This queues a trait change. Configure targeting against the
  `$feature_enrollment/<key>` trait on the server and reload flags after
  projection. Enqueueing alone does not grant access.

Shared context includes sanitized page and referrer paths, title, campaign
tags, click IDs, browser, OS, device, language, timezone, screen, viewport,
session and active flag context. URLs omit query strings and fragments.
Filtering is heuristic. Review paths, text and element attributes for personal
data. Add `data-porcupine-ignore` to skip a subtree or `data-porcupine-mask`
to suppress its text and attributes. Configure `dom.maskText`,
`dom.maskAttributes`, `dom.ignoreSelector` and `dom.maskSelector` as needed.
Selected text and form values require `dom.selectedText: true` or explicit
CSS selectors in `dom.formValues`. Paste contents are never read.
Use `beforeSend(event, properties)` to return filtered properties or
`null` to discard an event, including automatic reports.

### Minimal manual pageviews

```ts
const analytics = createClient('pc_ci_YOUR_KEY', {
  builtInEvents: ['$pageview'],
  capture_pageview: false,
  context: false,
  identity: 'daily',
})
analytics.capture('$pageview', { page: 'pricing' })
```

The SDK uses memory, sends fetch requests without credentials or an HTTP
referrer and writes no browser storage. The new client uses a random ID per
instance by default. Sessions rotate after 30 minutes idle or 24 hours total.
`identity: 'daily'` requests server-side daily pseudonyms based on project,
IP and User-Agent. This disables profile linking and automatic flag exposure
events. Delay initialization as needed. This release has no consent manager.

### Identity and delivery

Use `register`, `registerOnce` and `unregister` for shared event properties.
Enable `profiles: true` to use `identify(id, traits, { linkAnonymous: true })`,
`alias`, `set`, `setOnce`, `unset` and `group(type, key, traits)`.
Linking is optional. Profile commands are explicit operations independent
of the event list. Call `reset()` before switching accounts. Queued records
keep their original identity. Successful local enqueue cannot confirm a
server-side link. Use a server supporting the corresponding PostHog controls
and ordinary reserved event names. Older servers may reject entire batches.

`flush()` starts delivery on idle queues. `disable()` stops listeners,
discards pending events and tries to abort outstanding requests. A server
may already have received them. Each event carries `$lib` and `$lib_version`.

`capture` returns `true` when it queues the event locally. The SDK sends
batches of at most 20 events and 48 KiB, normally starting within a second.
Analytics and exceptions have separate queues that together hold up to 200 events
and 256 KiB. When the page hides, the SDK tries to send from either queue if it is
idle. An event expires after waiting two minutes. The SDK stops retrying a batch
after three retries. A visible `Retry-After` delays the affected queue and drops
the active batch if the wait exceeds 30 seconds. A quota or suspension response
drops the affected batch and pauses its queue for at least one minute. Permanent
client errors drop the active batch.

A standalone server acknowledges after committing to its journal. A hosted
server in durable mode acknowledges after committing to the worker journal.
Hosted buffered mode acknowledges admission to memory. Events can take
additional time to appear in SQL.

## Load a classic script

Download `porcupine-browser-0.51.0.js` from the [release](https://github.com/getporcupine/porcupine-js/releases/tag/v0.51.0)
and serve it from your site. Paste the value from the matching `.js.sri` file
into the script's `integrity` attribute.

```html
<script src="/assets/porcupine-browser-0.51.0.js" integrity="PASTE_VALUE_FROM_SRI_FILE"></script>
<script>
  const analytics = Porcupine.createClient('pc_ci_YOUR_KEY', { builtInEvents: 'all' })
  analytics.capture('signup_completed', { plan: 'starter' })
</script>
```

## Evaluate feature flags

Use `feature_flags: true` to evaluate flags at startup, or pass a context
with optional `distinct_id`, `person_properties`, `groups`, `group_properties`
and `flag_keys`. Subscribe with `onFeatureFlags(success => ...)` and call
the returned function to unsubscribe. Supply initial values in `bootstrap`
or use `overrideFeatureFlags({ checkout: 'new' })` for local tests. Clear
overrides with `overrideFeatureFlags({})`. Local values never emit exposures.

```js
const analytics = createClient('pc_ci_YOUR_KEY', {
  builtInEvents: ['$feature_flag_called'],
  feature_flags: {
    distinct_id: account.id,
    person_properties: { plan: account.plan },
  },
})

await analytics.ready()
const variant = analytics.getFeatureFlag('checkout')
if (variant === 'new') {
  showNewCheckout(analytics.getFeatureFlagPayload('checkout'))
}
```

Clients send flag requests to `/flags/?v=2` on the capture host
using the same public key. Pass only the person properties needed for targeting.
`getFeatureFlag` returns a variant string for a multivariate flag and a boolean
for a boolean flag. Use `isFeatureEnabled` for a boolean check and
`getFeatureFlagPayload` for its decoded JSON payload. Reads return `undefined`
while evaluation is unavailable. After a complete evaluation, a missing flag
returns `false` and a missing payload returns `undefined`.

When the user or their properties change, call
`setFeatureFlagContext({ distinct_id, person_properties })` and await the
result before making decisions. Calling it with no arguments switches to a new
anonymous ID. Call `reloadFeatureFlags()` to re-evaluate the current context.
An invalid distinct ID or person properties that cannot be serialized as JSON
cause `init`, `initCloud`, or `setFeatureFlagContext` to throw synchronously.
The evaluation promises resolve to `true` when a response is available,
including a partial response, or `false` when the evaluation fails or is
superseded. A failed reload keeps the last result for the current context.

When selected, reading an evaluated flag with `getFeatureFlag` or `isFeatureEnabled` queues
one `$feature_flag_called` event per identity, key, and returned value for the
lifetime of the client. `getFeatureFlagPayload` reads the payload without
tracking an exposure. Pass `{ send_event: false }` for a silent value read. Each accepted exposure counts toward live analytics usage.

## Capture exceptions

Select `$exception` to capture uncaught errors and unhandled promise
rejections. Use `captureException(error)`
to report an error from your own handler. Set `build_id` to match the ID used to
upload your source maps. [Porcupine error tracking guide](https://github.com/olup/porcupine/blob/main/docs/error-tracking.md)

## Upgrading from 0.50

Existing `initCloud(key)` and `init(key, { api_host })` calls retain the
legacy bare pageview, daily identity and opt-in errors and flags. Migrate
to `createClient` to require an explicit event selection. Version 0.51.0 also
recognizes hosted durable acknowledgments with an exact `received` count.

## Build from source

With Node.js 24 and npm, run the following in a checkout of this repository.

```sh
npm ci
npm test
npx playwright install --with-deps chromium --only-shell
npm run test:parity
npm pack
```

Install the resulting tarball in your app or serve `dist/porcupine.js` as a
classic script. See the [release instructions](https://github.com/getporcupine/porcupine-js/blob/main/RELEASING.md) to build the
standalone script and its integrity file together.
