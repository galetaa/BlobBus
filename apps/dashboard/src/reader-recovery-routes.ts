import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { ReaderEventClient } from '@blobbus/sdk/reader-event'
import { readerRecoveryRequest } from '@blobbus/config/reader-recovery'
import { z } from 'zod'

export function readerRecoveryRoutes(api: FastifyInstance,
  authorize: (request: FastifyRequest, write: boolean) => Promise<{ session: string; reader: ReaderEventClient }>) {
  api.get('/bff/v1/reader/recovery-state', async request => {
    const access = await authorize(request, false)
    return access.reader.recoveryState(access.session)
  })
  api.post('/bff/v1/reader/recoveries', async (request, reply) => {
    const access = await authorize(request, true)
    const operation = await access.reader.submitRecovery(access.session,
      z.uuid().parse(request.headers['idempotency-key']), readerRecoveryRequest.parse(request.body))
    const statusUrl = '/bff/v1/reader/operations/' + operation.operationId
    return reply.code(operation.finishedAt ? 200 : 202).header('Location', statusUrl).send({ ...operation, statusUrl })
  })
  api.get('/bff/v1/reader/operations/:id', async request => {
    const access = await authorize(request, false), { id } = z.strictObject({ id: z.uuid() }).parse(request.params)
    const operation = await access.reader.recoveryOperation(access.session, id)
    return { ...operation, statusUrl: '/bff/v1/reader/operations/' + operation.operationId }
  })
}
