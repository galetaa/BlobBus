import { once } from 'node:events'
import { timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { notificationLimits } from '@blobbus/db/notifications'
import { notificationFrames } from '@blobbus/config/notification'
import type { ReaderEventClient } from '@blobbus/sdk/reader-event'
import { z } from 'zod'
import type { DashboardAuth } from './auth.js'
import { AuthError } from './password.js'

type ReaderAccess = (r: FastifyRequest) => Promise<{
  client: ReaderEventClient
  actor: { userId: string; authRevision: number }
}>
export function dashboardNotifications(
  app: FastifyInstance,
  auth: DashboardAuth,
  access: ReaderAccess,
) {
  const open = new Set<() => void>()
  const active = new Map<string, number>()
  app.addHook('preClose', async () => {
    for (const stop of open) stop()
  })
  app.get('/bff/v1/notifications', async (r, reply) => {
    z.strictObject({}).parse(r.query)
    if (r.headers.accept !== 'text/event-stream')
      throw new AuthError(406, 'NOT_ACCEPTABLE')
    const { client, actor } = await access(r)
    const scope = auth.evidencePageScope(actor.userId, actor.authRevision)
    const last = r.headers['last-event-id']
    let cursor: string | undefined
    if (last !== undefined) {
      const match =
        typeof last === 'string' &&
        /^([a-f0-9-]{36}\.[A-Za-z0-9_-]{43})~([A-Za-z0-9_-]{43})$/.exec(last)
      if (
        !match ||
        !timingSafeEqual(
          Buffer.from(match[2]!),
          Buffer.from(auth.evidencePageTag(scope, match[1]!)),
        )
      )
        throw new AuthError(409, 'SSE_RESYNC_REQUIRED')
      cursor = match[1]
    }
    if (reply.raw.destroyed) return
    const count = active.get(actor.userId) ?? 0
    if (count >= notificationLimits.perPrincipal) {
      reply.header('Retry-After', '1')
      throw new AuthError(429, 'RATE_LIMITED')
    }
    active.set(actor.userId, count + 1)
    const abort = new AbortController()
    const stop = () => {
      abort.abort()
      reply.raw.destroy()
    }
    open.add(stop)
    reply.raw.once('close', stop)
    let timer: ReturnType<typeof setInterval> | undefined
    let recheck: Promise<void> | undefined
    const check = () => {
      if (!recheck)
        recheck = access(r)
          .then(({ actor: current }) => {
            if (
              current.userId !== actor.userId ||
              current.authRevision !== actor.authRevision
            )
              throw new Error('SESSION_REVOKED')
          })
          .finally(() => {
            recheck = undefined
          })
      return recheck
    }
    try {
      const body = await client.notifications(cursor, abort.signal)
      await check()
      if (abort.signal.aborted) return
      reply.hijack()
      reply.raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
        'X-Request-Id': r.id,
      })
      reply.raw.flushHeaders()
      timer = setInterval(() => {
        void check().catch(stop)
      }, notificationLimits.authCheckMs)
      timer.unref()
      for await (const hint of notificationFrames(body)) {
        await check()
        const wire = hint
          ? 'id: ' +
            hint.id +
            '~' +
            auth.evidencePageTag(scope, hint.id) +
            '\nevent: ' +
            hint.kind +
            '\ndata: ' +
            JSON.stringify(hint.data) +
            '\n\n'
          : ': heartbeat\n\n'
        if (!reply.raw.write(wire))
          await once(reply.raw, 'drain', { signal: abort.signal })
      }
    } catch (e) {
      if (reply.sent || abort.signal.aborted) {
        stop()
        return
      }
      throw e
    } finally {
      if (timer) clearInterval(timer)
      const remaining = active.get(actor.userId)! - 1
      if (remaining) active.set(actor.userId, remaining)
      else active.delete(actor.userId)
      open.delete(stop)
      reply.raw.removeListener('close', stop)
      abort.abort()
      if (reply.sent && !reply.raw.destroyed) reply.raw.end()
    }
  })
}
