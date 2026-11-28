import Fastify, { type FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { DraftError, revision, reason, type JobActor } from './draft-types.js'
import type { DraftCatalog } from './drafts.js'
import type { DraftPages } from './draft-list.js'
import type { JobServiceAuth } from './draft-auth.js'

export function draftServer(
  catalog: DraftCatalog,
  pages: DraftPages,
  auth: JobServiceAuth,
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
  api.setErrorHandler((err, req, reply) => {
    const code =
      err && typeof err === 'object' && 'code' in err ? err.code : null
    const fail =
      err instanceof DraftError
        ? err
        : err instanceof z.ZodError
          ? new DraftError(422, 'INVALID_DRAFT')
          : code === 'FST_ERR_CTP_BODY_TOO_LARGE'
            ? new DraftError(413, 'REQUEST_TOO_LARGE')
            : code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE'
              ? new DraftError(415, 'UNSUPPORTED_MEDIA_TYPE')
              : err instanceof Error && err.message === 'COMMIT_OUTCOME_UNKNOWN'
                ? new DraftError(503, 'OUTCOME_UNKNOWN')
                : new DraftError(503, 'LOCAL_PRODUCER_UNAVAILABLE')
    return reply.code(fail.status).send({
      error: {
        code: fail.code,
        message: fail.code,
        details: fail.details,
        requestId: req.id,
        retryable: fail.status === 503,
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
    return reason.parse(value)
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
