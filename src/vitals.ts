import { onCLS, onFCP, onINP, onLCP, type Metric } from 'web-vitals'

type Listener = (metric: Metric) => void
const listeners = new Set<Listener>()
let installed = false

// The web-vitals functions register page-lifetime observers. Share one set
// and remove every reference to the client when it is disabled.
export function installVitals(capture: (event: string, props: Record<string, unknown>) => boolean) {
  const receive = ({ name, value, rating, delta, id, navigationType }: Metric) => {
    capture('$web_vitals', {
      ['$web_vitals_' + name + '_value']: value,
      ['$web_vitals_' + name + '_event']: { name, value, rating, delta, id, navigationType },
    })
  }
  listeners.add(receive)
  if (!installed) {
    installed = true
    for (const observe of [onCLS, onFCP, onINP, onLCP]) {
      try {
        observe(metric => {
          for (const listener of listeners) listener(metric)
        })
      } catch { /* Older browsers may lack a required observer. */ }
    }
  }
  return () => listeners.delete(receive)
}
