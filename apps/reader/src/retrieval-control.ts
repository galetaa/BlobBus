import { authorizeSubscription } from './subscription-access.js'
import { recoveryRoutes } from './recovery-routes.js'
import { readRecovery } from './recovery-operations.js'
import { inspectReplayHead } from './delivery-outcomes.js'
import {
  readDeliveryReplay,
  runDeliveryReplay,
  submitDeliveryReplay,
} from './delivery-replays.js'
import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'
import {
  deliveryReplayPreview,
  retrievalSource,
} from '@blobbus/config/reader-view'
import { dbBytes, inTransaction } from '@blobbus/db/transaction'
import {
  readRetrievalRetry,
  settleRetrievalRetries,
  submitRetrievalRetry,
} from './retrieval-retries.js'

export interface ReaderRecoveryAccess {
  key: string
  sources: readonly z.infer<typeof retrievalSource>[]
}
export function retrievalControl(
  api: FastifyInstance,
  db: Pool,
  auth: Pool,
  ctx: string,
  appId: string,
  settings?: ReaderRecoveryAccess,
) {
  const secret =
    settings &&
    Buffer.from(
      z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(settings.key),
      'hex',
    )
  if (settings) {
    let pending: Promise<void> | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    api.addHook('onReady', async () => {
      timer = setInterval(() => {
        pending ??= Promise.allSettled([
          settleRetrievalRetries(db, ctx),
          (async () => {
            for (let n = 0; n < 25; n++)
              if (!(await runDeliveryReplay(db, ctx))) break
          })(),
        ])
          .then((results) => {
            if (results.some((r) => r.status === 'rejected'))
              api.log.warn('Reader recovery worker unavailable')
          })
          .finally(() => {
            pending = undefined
          })
      }, 5000)
      timer.unref()
    })
    api.addHook('onClose', async () => {
      clearInterval(timer)
      await pending
    })
  }
  async function withActor<T>(
    r: FastifyRequest,
    write: boolean,
    work: (id: string, inspect: boolean) => Promise<T>,
  ) {
    if (!secret) throw new Error('READER_CONTROL_UNAVAILABLE')
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(r.headers.authorization ?? '')
    if (!bearer || !timingSafeEqual(secret, Buffer.from(bearer[1]!, 'hex')))
      throw new Error('INVALID_SERVICE_CREDENTIAL')
    const token = r.headers['x-bb-session']
    if (
      typeof token !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      Buffer.from(token, 'base64url').toString('base64url') !== token
    )
      throw new Error('SESSION_INVALID')
    const digest = createHash('sha256')
      .update(Buffer.from(token, 'base64url'))
      .digest()
    return inTransaction(auth, async (c) => {
      const {
        rows: [actor],
      } = await c.query('SELECT * FROM control.reader_recovery_actor($1,$2)', [
        digest,
        dbBytes(appId),
      ])
      if (!actor) throw new Error('SESSION_INVALID')
      if (!actor.can_operate && (write || !actor.can_inspect))
        throw new Error('SCOPE_DENIED')
      return work(actor.actor_id, actor.can_inspect)
    })
  }
  recoveryRoutes(api, db, ctx, appId, withActor)
  const id = z.strictObject({ id: z.uuid().transform((v) => v.toLowerCase()) }),
    empty = z.strictObject({})
  api.post(
    '/v1/control/publications/:id/retrieval-retries',
    async (r, reply) => {
      const { id: publication } = id.parse(r.params)
      empty.parse(r.query)
      const key = z.uuid().parse(r.headers['idempotency-key']).toLowerCase()
      const op = await withActor(r, true, async (actor) => {
        await settleRetrievalRetries(db, ctx)
        return submitRetrievalRetry(
          db,
          ctx,
          appId,
          actor,
          publication,
          key,
          r.body,
          r.id,
          settings!.sources,
        )
      })
      return reply
        .code(op.finishedAt ? 200 : 202)
        .header('Location', op.statusUrl)
        .send(op)
    },
  )
  const deliveryParams = z.strictObject({
    subscription: id.shape.id,
    delivery: id.shape.id,
  })
  api.get(
    '/v1/control/subscriptions/:subscription/dlq/:delivery/replay-preview',
    async (r) => {
      const { subscription, delivery } = deliveryParams.parse(r.params)
      empty.parse(r.query)
      const credential = r.headers['x-bb-subscription-authorization']
      await authorizeSubscription(
        auth,
        typeof credential === 'string' ? credential : undefined,
        appId,
        subscription,
        'read',
      )
      return withActor(r, true, () =>
        inTransaction(db, async (c) =>
          deliveryReplayPreview.parse({
            appId,
            subscriptionId: subscription,
            ...(await inspectReplayHead(c, ctx, subscription, delivery)),
          }),
        ),
      )
    },
  )
  api.post(
    '/v1/control/subscriptions/:subscription/dlq/:delivery/replays',
    async (r, reply) => {
      const { subscription, delivery } = deliveryParams.parse(r.params)
      empty.parse(r.query)
      const key = z.uuid().parse(r.headers['idempotency-key']).toLowerCase()
      const op = await withActor(r, true, (actor) =>
        submitDeliveryReplay(
          db,
          ctx,
          appId,
          actor,
          subscription,
          delivery,
          key,
          r.body,
          r.id,
        ),
      )
      return reply
        .code(op.finishedAt ? 200 : 202)
        .header('Location', op.statusUrl)
        .send(op)
    },
  )
  api.get('/v1/control/operations/:id', async (r) => {
    const { id: operation } = id.parse(r.params)
    empty.parse(r.query)
    return withActor(r, false, async (actor, inspect) => {
      const recovery = await readRecovery(db, ctx, appId, operation, actor, inspect)
      if (recovery) return recovery
      const replay = await readDeliveryReplay(
        db,
        ctx,
        appId,
        operation,
        actor,
        inspect,
      )
      if (replay) return replay
      await settleRetrievalRetries(db, ctx)
      return readRetrievalRetry(db, ctx, appId, operation, actor, inspect)
    })
  })
}
