import { useEffect, useRef } from 'react'

// Visibility-aware metadata polling. Callers retain their previous snapshot on
// transient errors; useRead additionally prevents overlapping background reads.
export function useActivePolling(refresh: () => void, identity: string, failed: boolean, enabled = true) {
  const latest = useRef({ refresh, failed, enabled })
  latest.current = { refresh, failed, enabled }
  useEffect(() => {
    let timer: number, delay = 5000
    const poll = () => {
      const state = latest.current
      if (state.enabled && document.visibilityState === 'visible') {
        state.refresh()
        delay = state.failed ? Math.min(60000, delay * 2) : 5000
      }
      timer = window.setTimeout(poll, delay)
    }
    timer = window.setTimeout(poll, delay)
    return () => window.clearTimeout(timer)
  }, [identity])
}
