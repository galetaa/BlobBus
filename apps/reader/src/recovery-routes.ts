import type { Pool } from 'pg'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { recoveryState, submitRecovery } from './recovery-operations.js'

type Actor = <T>(request: FastifyRequest, write: boolean, work: (id: string, inspect: boolean) => Promise<T>) => Promise<T>
export function recoveryRoutes(api: FastifyInstance, db: Pool, ctx: string, appId: string, withActor: Actor) {
  const empty = z.strictObject({})
  api.get('/v1/control/recovery-state', async request => {
    empty.parse(request.query)
    return withActor(request, false, () => recoveryState(db, ctx, appId))
  })
  api.post('/v1/control/recoveries', async (request, reply) => {
    empty.parse(request.query)
    const key = z.uuid().parse(request.headers['idempotency-key']).toLowerCase()
    const operation = await withActor(request, true, actor => submitRecovery(db, ctx, appId, actor, key, request.body, request.id))
    return reply.code(operation.finishedAt ? 200 : 202).header('Location', operation.statusUrl).send(operation)
  })
}
