import { useEffect, useRef, useState } from 'react'
import { notificationFrames } from '@blobbus/config/notification'

// Refetch from the scoped read API. A hint is never a status transition.
export function useReaderNotifications(
  id: string,
  refresh: () => void,
  failed: boolean,
) {
  const latest = useRef(refresh),
    failure = useRef(failed)
  latest.current = refresh
  failure.current = failed
  const [recovering, setRecovering] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    let cursor: string | undefined,
      reconnect: ReturnType<typeof setTimeout> | undefined
    let timer: ReturnType<typeof setTimeout> | undefined,
      due = 0,
      lastRead = performance.now(),
      backoff = 5000,
      polling = false
    setRecovering(false)
    const schedule = () => {
      if (controller.signal.aborted) return
      const interval = document.hidden
        ? 60000
        : failure.current
          ? Math.min(60000, backoff)
          : 5000
      const when = Math.max(lastRead + interval, performance.now())
      if (timer && Math.abs(due - when) < 1) return
      clearTimeout(timer)
      due = when
      timer = setTimeout(
        () => {
          timer = undefined
          lastRead = performance.now()
          latest.current()
          backoff = failure.current ? Math.min(60000, backoff * 2) : 5000
          if (polling) schedule()
        },
        Math.max(0, when - performance.now()),
      )
    }
    const visibility = () => {
      if (polling || timer) schedule()
    }
    document.addEventListener('visibilitychange', visibility)
    let attempts = 0
    async function connect() {
      try {
        const headers: Record<string, string> = { accept: 'text/event-stream' }
        if (cursor) headers['Last-Event-ID'] = cursor
        const response = await fetch('/bff/v1/notifications', {
          headers,
          signal: controller.signal,
          cache: 'no-store',
        })
        if (!response.ok || !response.body) {
          await response.body?.cancel()
          if (response.status === 409) cursor = undefined
          if (response.status === 401 || response.status === 403) {
            latest.current()
            return
          }
          throw new Error('DISCONNECTED')
        }
        polling = false
        // Cover changes committed between the initial GET and stream admission.
        schedule()
        attempts = 0
        setRecovering(false)
        for await (const hint of notificationFrames(response.body)) {
          if (!hint) continue
          cursor = hint.id
          if (
            hint.kind === 'system_halted' ||
            hint.kind === 'lane_blocked' ||
            hint.kind === 'delivery_ready' ||
            Object.values(hint.data).includes(id)
          )
            schedule()
        }
      } catch {
        /* Reconnect using the last completely decoded frame. */
      }
      if (controller.signal.aborted) return
      polling = true
      setRecovering(true)
      schedule()
      attempts++
      reconnect = setTimeout(
        () => void connect(),
        Math.min(60000, 5000 * 2 ** Math.min(attempts - 1, 4)),
      )
    }
    void connect()
    return () => {
      controller.abort()
      clearTimeout(timer)
      clearTimeout(reconnect)
      document.removeEventListener('visibilitychange', visibility)
    }
  }, [id])
  return recovering
}
