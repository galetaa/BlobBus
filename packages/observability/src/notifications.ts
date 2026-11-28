import { performance } from 'node:perf_hooks'
import type { FastifyInstance } from 'fastify'
import {
  NotificationHub,
  notificationLimits as limits,
} from '@blobbus/db/notifications'

const errors: Record<string, number> = {
  AUTHENTICATION_REQUIRED: 401,
  INVALID_API_KEY: 401,
  SCOPE_DENIED: 403,
  INVALID_REQUEST: 400,
  NOT_ACCEPTABLE: 406,
  SSE_RESYNC_REQUIRED: 409,
  RATE_LIMITED: 429,
  DEPENDENCY_UNAVAILABLE: 503,
}
export function notificationRoute(app: FastifyInstance, hub: NotificationHub) {
  const active = new Map<string, number>()
  const connections = new Set<() => void>()
  app.addHook('preClose', async () => {
    for (const stop of connections) stop()
    hub.close()
  })
  app.get('/v1/notifications', async (req, reply) => {
    let release: (() => void) | undefined
    try {
      const query = req.query as Record<string, unknown>
      if (Object.keys(query).length !== 1 || typeof query.appId !== 'string')
        throw new Error('INVALID_REQUEST')
      if (query.appId !== hub.appId) throw new Error('SCOPE_DENIED')
      if (
        !req.headers.accept
          ?.split(',')
          .some((v) => v.trim() === 'text/event-stream')
      )
        throw new Error('NOT_ACCEPTABLE')
      const auth = (recordUsage = false) =>
        hub.scope(req.headers.authorization, recordUsage)
      const initial = await auth(true)
      const count = active.get(initial.id) ?? 0
      if (count >= limits.perPrincipal) throw new Error('RATE_LIMITED')
      active.set(initial.id, count + 1)
      release = () => {
        const n = active.get(initial.id)! - 1
        if (n) active.set(initial.id, n)
        else active.delete(initial.id)
      }
      await hub.start()
      const last = req.headers['last-event-id']
      if (Array.isArray(last)) throw new Error('SSE_RESYNC_REQUIRED')
      let position =
        last === undefined ? hub.position : hub.resume(last, initial.binding)
      const socket = reply.raw
      if (socket.destroyed) {
        release()
        return
      }
      reply.hijack()
      let busy = false,
        scheduled = false,
        blocked = false,
        closed = false,
        nextAuth = performance.now() + limits.authCheckMs
      let lastBeat = performance.now()
      const stop = () => {
        if (!closed) socket.destroy()
      }
      function write(text: string) {
        if (!socket.write(text)) blocked = true
      }
      function wake() {
        if (closed) return
        if (!hub.available || !hub.retained(position)) {
          stop()
          return
        }
        if (!busy && !scheduled) {
          scheduled = true
          setImmediate(() => {
            scheduled = false
            void pump()
          })
        }
      }
      async function pump() {
        if (busy || closed) return
        busy = true
        try {
          const due = performance.now() >= nextAuth
          if (due || (!blocked && position < hub.position)) {
            const scope = await auth()
            if (closed || scope.binding !== initial.binding) {
              stop()
              return
            }
            nextAuth = performance.now() + limits.authCheckMs
            if (!blocked && position < hub.position) {
              // Advance only past frames accepted by the socket. Hidden references are skipped
              // inside the authorized batch, not exposed in cursor values.
              const page = await hub.batch(position, scope)
              if (closed || !hub.retained(position)) {
                stop()
                return
              }
              const frames = page.events
                .map(
                  (e) =>
                    'id: ' +
                    e.id +
                    '\nevent: ' +
                    e.kind +
                    '\ndata: ' +
                    JSON.stringify(e.data) +
                    '\n\n',
                )
                .join('')
              if (frames) write(frames)
              position = page.end
            }
          }
          if (!blocked && performance.now() - lastBeat >= limits.heartbeatMs) {
            write(': heartbeat\n\n')
            lastBeat = performance.now()
          }
        } catch {
          stop()
        } finally {
          busy = false
          if (!closed && !blocked && position < hub.position) wake()
        }
      }
      const unsubscribe = hub.subscribe(wake)
      const timer = setInterval(wake, limits.authCheckMs)
      timer.unref()
      connections.add(stop)
      socket.on('drain', () => {
        blocked = false
        wake()
      })
      socket.once('close', () => {
        closed = true
        clearInterval(timer)
        unsubscribe()
        connections.delete(stop)
        release?.()
      })
      socket.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': req.id,
      })
      write(': connected\n\n')
      wake()
    } catch (e) {
      if (reply.sent) {
        reply.raw.destroy()
        return
      }
      release?.()
      const msg = e instanceof Error ? e.message : ''
      const code = Object.hasOwn(errors, msg) ? msg : 'DEPENDENCY_UNAVAILABLE'
      const status = errors[code]!
      const retryable = status === 429 || status === 503
      if (retryable) reply.header('Retry-After', '1')
      return reply
        .code(status)
        .send({
          error: {
            code,
            message: code,
            requestId: req.id,
            retryable,
            details: {},
          },
        })
    }
  })
}
