import {
  retrievalControl,
  type ReaderRecoveryAccess,
} from './retrieval-control.js'
import { publicationReadRoute } from './publication-read.js'
import { NotificationHub } from '@blobbus/db/notifications'
import { notificationRoute } from '@blobbus/observability/notifications'
import { laneReadRoute } from './lane-read.js'
import { healthRoutes, type Unready } from '@blobbus/observability/health'
import { checkpointReadRoute } from './checkpoint-read.js'
import { eventPageRoutes } from './event-pages.js'
import { readerEventRoutes } from './event-read.js'
import { parseApiBearer } from '@blobbus/config/api-key'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import Fastify from 'fastify'
import { z } from 'zod'
import type { Pool } from 'pg'
import { parseExactJson } from '@blobbus/config'
import { dbBytes } from '@blobbus/db/transaction'
import { claimHeads, pollSchema } from './delivery-claims.js'
import {
  acknowledge,
  rejectDelivery,
  ackSchema,
  nackSchema,
} from './delivery-outcomes.js'

async function authorize(
  pool: Pool,
  bearer: string | undefined,
  appId: string,
  sub: string,
) {
  if (!bearer) throw new Error('AUTHENTICATION_REQUIRED')
  const key = parseApiBearer(bearer)
  if (!key) throw new Error('INVALID_API_KEY')
  const { id, digest } = key
  const {
    rows: [row],
  } = await pool.query(
    `SELECT k.secret_digest,(SELECT count(*)=2 FROM control.delivery_grants g
    WHERE g.principal_id=k.key_id AND g.app_id=$2 AND g.subscription_id=$3 AND g.action IN ('deliveries:consume','payload:read')) allowed
    FROM control.active_intake_keys k WHERE k.key_id=$1`,
    [id, dbBytes(appId), sub],
  )
  if (!timingSafeEqual(digest, row?.secret_digest ?? Buffer.alloc(32)) || !row)
    throw new Error('INVALID_API_KEY')
  if (!row.allowed) throw new Error('SCOPE_DENIED')
}
const statusCodes: Record<string, number> = {
  NOT_FOUND: 404,
  READER_CONTROL_UNAVAILABLE: 503,
  INVALID_SERVICE_CREDENTIAL: 401,
  SESSION_INVALID: 401,
  IDEMPOTENCY_KEY_REUSED: 409,
  RETRIEVAL_NOT_ELIGIBLE: 409,
  RETRIEVAL_RETRY_PENDING: 409,
  SOURCE_NOT_CONFIGURED: 422,
  UNSUPPORTED_FILTER: 400,
  INVALID_CURSOR: 400,
  CURSOR_CONTEXT_MISMATCH: 409,
  CURSOR_EXPIRED: 410,
  FILTER_TOO_BROAD: 422,
  SNAPSHOT_LIMIT: 429,
  SNAPSHOT_BUILD_BUSY: 503,
  AUTHENTICATION_REQUIRED: 401,
  INVALID_API_KEY: 401,
  SCOPE_DENIED: 403,
  LEASE_STALE: 409,
  DELIVERY_BLOCKED: 409,
  READER_HALTED: 503,
  SUBSCRIPTION_NOT_FOUND: 404,
  DELIVERY_NOT_FOUND: 404,
  INVALID_REQUEST: 400,
  UNSUPPORTED_MEDIA_TYPE: 415,
  REQUEST_TOO_LARGE: 413,
  COMMIT_OUTCOME_UNKNOWN: 503,
}
export function deliveryServer(
  db: Pool,
  auth: Pool,
  ctx: string,
  appId: string,
  readiness: () => Promise<Unready | undefined> = async () =>
    'CHAIN_SOURCE_UNAVAILABLE',
  recovery?: ReaderRecoveryAccess,
) {
  const app = Fastify({
    logger: false,
    bodyLimit: 16384,
    genReqId(req) {
      const supplied = req.headers['x-request-id']
      return typeof supplied === 'string' &&
        /^[\x21-\x7e]{1,128}$/.test(supplied)
        ? supplied
        : randomUUID()
    },
  })
  healthRoutes(app, 'reader', readiness)
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id).header('Cache-Control', 'no-store')
    if (
      req.method === 'POST' &&
      (req.headers['content-encoding'] !== undefined ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
          req.headers['content-type'] ?? '',
        ))
    )
      throw new Error('UNSUPPORTED_MEDIA_TYPE')
  })
  app.removeAllContentTypeParsers()
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_req, buf, done) => {
      try {
        done(null, parseExactJson(buf as Buffer, 16384))
      } catch {
        done(new Error('INVALID_REQUEST'))
      }
    },
  )
  app.setErrorHandler((err, req, reply) => {
    let code =
      err instanceof Error && Object.hasOwn(statusCodes, err.message)
        ? err.message
        : 'DEPENDENCY_UNAVAILABLE'
    if (err instanceof z.ZodError) code = 'INVALID_REQUEST'
    if (
      err &&
      typeof err === 'object' &&
      'code' in err &&
      err.code === 'FST_ERR_CTP_BODY_TOO_LARGE'
    )
      code = 'REQUEST_TOO_LARGE'
    const status = statusCodes[code] ?? 503
    if (status === 503 || status === 429) reply.header('Retry-After', '1')
    return reply.code(status).send({
      error: {
        code,
        message: code,
        requestId: req.id,
        retryable: status === 503 || status === 429,
        details: {},
      },
    })
  })
  const path = '/v1/subscriptions/:subscriptionId/deliveries'
  const subscription = z.strictObject({ subscriptionId: z.uuid() })
  const identity = subscription.extend({ deliveryId: z.uuid() })
  app.post(path + '/poll', async (req) => {
    const { subscriptionId: sub } = subscription.parse(req.params)
    const spec = pollSchema.parse(req.body)
    const deadline = performance.now() + spec.waitMs
    for (;;) {
      await authorize(auth, req.headers.authorization, appId, sub)
      const deliveries = await claimHeads(
        db,
        ctx,
        sub,
        spec.consumerId,
        spec.limit,
      )
      const remaining = deadline - performance.now()
      if (deliveries.length || remaining <= 0 || req.raw.socket.destroyed)
        return {
          deliveries,
          requestId: req.id,
          serverTime: new Date().toISOString(),
        }
      await delay(Math.min(remaining, 200))
    }
  })
  for (const action of ['ack', 'nack'] as const) {
    app.post(path + '/:deliveryId/' + action, async (req) => {
      const { subscriptionId: sub, deliveryId: id } = identity.parse(req.params)
      await authorize(auth, req.headers.authorization, appId, sub)
      const outcome =
        action === 'ack'
          ? await acknowledge(db, ctx, sub, id, ackSchema.parse(req.body))
          : await rejectDelivery(db, ctx, sub, id, nackSchema.parse(req.body))
      return { ...outcome, requestId: req.id }
    })
  }
  laneReadRoute(app, db, auth, ctx, appId)
  notificationRoute(app, new NotificationHub(db, auth, 'reader', ctx, appId))
  checkpointReadRoute(app, db, auth, ctx, appId)
  retrievalControl(app, db, auth, ctx, appId, recovery)
  publicationReadRoute(app, db, auth, ctx, appId, recovery?.sources ?? [])
  readerEventRoutes(app, db, auth, ctx, appId)
  eventPageRoutes(app, db, auth, ctx, appId)
  return app
}
