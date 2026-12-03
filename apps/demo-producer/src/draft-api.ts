import { instrumentHttp, type ServiceTelemetry } from '@blobbus/observability/telemetry'
import { healthRoutes } from '@blobbus/observability/health'
import { verifyProducer } from './database.js'
import Fastify, { type FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { DraftError, revision, reason, type JobActor } from './draft-types.js'
import type { DraftCatalog } from './drafts.js'
import type { DraftPages } from './draft-list.js'
import type { JobServiceAuth } from './draft-auth.js'
import { observeDraftCommandFailure } from './draft-metrics.js'

export function draftServer(
  catalog: DraftCatalog,
  pages: DraftPages,
  auth: JobServiceAuth,
  telemetry?: ServiceTelemetry,
) {
  const api = Fastify({
    logger: false,
    bodyLimit: 16384,
    genReqId: (req) => {
      const supplied = req.headers['x-request-id']
      return typeof supplied === 'string' &&
        /^[\x21-\x7e]{1,128}$/.test(supplied)
        ? supplied
        : randomUUID()
    },
  })
  if (telemetry) {
    instrumentHttp(api, telemetry)
    api.addHook('onResponse', async (request, reply) => {
      observeDraftCommandFailure(
        telemetry.registry,
        request.method,
        request.routeOptions.url,
        reply.statusCode,
      )
    })
  }
  healthRoutes(
    api,
    'demo-producer',
    async () => {
      try {
        verifyProducer(catalog.db)
      } catch {
        return 'LOCAL_STORE_UNAVAILABLE'
      }
      try {
        await auth.control.query('SELECT id FROM control.lock_job_actor(NULL::bytea)')
      } catch {
        return 'AUTH_STORE_UNAVAILABLE'
      }
    },
    (r) => {
      if (
        r.headers.authorization === undefined &&
        r.headers['x-bb-manifest-sha256'] === undefined
      )
        return true
      return (
        auth.acceptsBearer(r.headers.authorization) &&
        r.headers['x-bb-manifest-sha256'] === catalog.producer.manifest.digest
      )
    },
  )
  api.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-ID', req.id).header('Cache-Control', 'no-store')
    if (req.headers['content-encoding'] !== undefined)
      throw new DraftError(415, 'CONTENT_ENCODING_UNSUPPORTED')
  })
  api.removeAllContentTypeParsers()
  api.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_req, buffer, done) => {
      try {
        done(null, parseExactJson(buffer as Buffer, 16384))
      } catch {
        done(new DraftError(400, 'INVALID_REQUEST'))
      }
    },
  )
  function publicError(error: unknown) {
    if (error instanceof DraftError) return error
    if (error instanceof Error && error.message === 'COMMIT_OUTCOME_UNKNOWN')
      return new DraftError(503, 'OUTCOME_UNKNOWN', {
        recovery: 'REPLAY_SAME_KEY_OR_READ_OPERATION',
      })
    const code =
      error && typeof error === 'object' && 'code' in error
        ? error.code
        : undefined
    if (code === 'FST_ERR_CTP_BODY_TOO_LARGE')
      return new DraftError(413, 'REQUEST_TOO_LARGE')
    if (code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE')
      return new DraftError(415, 'UNSUPPORTED_MEDIA_TYPE')
    return new DraftError(503, 'LOCAL_PRODUCER_UNAVAILABLE')
  }
  api.setErrorHandler((error, req, reply) => {
    const failure = publicError(error)
    return reply.code(failure.status).send({
      error: {
        code: failure.code,
        message: failure.code,
        details: failure.details,
        requestId: req.id,
        retryable: failure.status === 503 || failure.status === 429,
      },
    })
  })
  function run<T>(r: FastifyRequest, fn: (actor: JobActor) => T) {
    return auth.withActor(
      r.headers.authorization,
      r.headers['x-bb-session'],
      fn,
    )
  }
  function id(r: FastifyRequest) {
    const params = z.object({ id: z.uuid() }).safeParse(r.params)
    if (!params.success) throw new DraftError(400, 'INVALID_REQUEST')
    return params.data.id
  }
  function noQuery(input: unknown) {
    if (!z.strictObject({}).safeParse(input).success)
      throw new DraftError(400, 'INVALID_FILTER')
  }
  function deletionReason(value: unknown) {
    if (typeof value !== 'string') throw new DraftError(400, 'INVALID_REQUEST')
    // UTF-8 extended-value syntax carries non-ASCII reasons in an HTTP field.
    if (value.startsWith("UTF-8''")) {
      try {
        value = decodeURIComponent(value.slice(7))
      } catch {
        throw new DraftError(400, 'INVALID_REQUEST')
      }
    }
    const parsed = reason.safeParse(value)
    if (!parsed.success) throw new DraftError(422, 'INVALID_DRAFT')
    return parsed.data
  }
  const path = '/v1/job-drafts'
  api.get(path, async (r) => ({
    ...(await run(r, (a) => pages.page(a, r.query))),
    requestId: r.id,
  }))
  api.get(path + '/:id', async (r) => ({
    ...(await run(r, (a) => {
      noQuery(r.query)
      return catalog.get(a, id(r))
    })),
    requestId: r.id,
  }))
  api.get('/v1/job-commands/:id', async (r) => ({
    ...(await run(r, (a) => {
      noQuery(r.query)
      return catalog.operation(a, id(r))
    })),
    requestId: r.id,
  }))
  for (const [method, url, action] of [
    ['POST', path, 'CREATE'],
    ['PATCH', path + '/:id', 'UPDATE'],
    ['DELETE', path + '/:id', 'DELETE'],
    ['POST', path + '/:id/publish', 'PUBLISH'],
  ] as const) {
    api.route({
      method,
      url,
      async handler(r, reply) {
        const result = await run(r, (a) => {
          const key = z.uuid().safeParse(r.headers['idempotency-key'])
          if (!key.success) throw new DraftError(400, 'INVALID_IDEMPOTENCY_KEY')
          let body = r.body
          if (action === 'DELETE') {
            if (body !== undefined) throw new DraftError(400, 'INVALID_REQUEST')
            const q = z
              .strictObject({ expectedRevision: revision })
              .safeParse(r.query)
            if (!q.success) throw new DraftError(400, 'INVALID_REVISION')
            body = {
              expectedRevision: q.data.expectedRevision,
              reason: deletionReason(r.headers['x-operation-reason']),
            }
          } else {
            noQuery(r.query)
            if (
              action !== 'CREATE' &&
              !revision.safeParse(
                (body as { expectedRevision?: unknown } | null)
                  ?.expectedRevision,
              ).success
            )
              throw new DraftError(400, 'INVALID_REVISION')
          }
          return catalog.mutate(
            a,
            action,
            action === 'CREATE' ? null : id(r),
            key.data,
            body,
          )
        })
        return reply
          .code(result.status)
          .send({ ...result.body, requestId: r.id })
      },
    })
  }
  return api
}
