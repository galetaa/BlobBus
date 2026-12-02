import { annotateTrace, childSpan } from '@blobbus/observability/tracing'
import { instrumentHttp, type ServiceTelemetry } from '@blobbus/observability/telemetry'
import { policyRoutes } from './policy-control.js'
import { NotificationHub } from '@blobbus/db/notifications'
import { notificationRoute } from '@blobbus/observability/notifications'
import { checkpointRoutes } from './checkpoints.js'
import { eventRoutes } from './event-view.js'
import Fastify from 'fastify'
import { randomUUID } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { parseExactJson, publishEventSchema } from '@blobbus/config'
import { verifyStore } from '@blobbus/db/migrations'
import { AdmissionStore, IntakeError } from './admission.js'
import { ApiKeyAuth } from './auth.js'

export function publisherServer(
  store: AdmissionStore,
  auth: ApiKeyAuth,
  requestsPerSecond: number,
  policyServiceKey?: string,
  telemetry?: ServiceTelemetry,
) {
  if (!Number.isSafeInteger(requestsPerSecond) || requestsPerSecond < 1)
    throw new RangeError('Invalid request rate')
  const app = Fastify({
    bodyLimit: 131072,
    logger: false,
    genReqId(req) {
      const supplied = req.headers['x-request-id']
      return typeof supplied === 'string' &&
        /^[\x21-\x7e]{1,128}$/.test(supplied)
        ? supplied
        : randomUUID()
    },
  })
  if (telemetry) instrumentHttp(app, telemetry)
  // Per-process request throttling precedes ECDSA. Durable backlog and byte
  // quota accounting is separately serialized in PostgreSQL across replicas.
  const windows = new Map<string, { start: number; count: number }>()
  let cleanupAt = 0
  function rate(id: string) {
    const now = performance.now()
    if (now >= cleanupAt) {
      for (const [key, w] of windows)
        if (now - w.start >= 1000) windows.delete(key)
      cleanupAt = now + 1000
    }
    let w = windows.get(id)
    if (!w || now - w.start >= 1000) {
      w = { start: now, count: 0 }
      windows.set(id, w)
    }
    if (++w.count > requestsPerSecond)
      throw new IntakeError(429, 'RATE_LIMITED', true)
  }
  app.addHook('onRequest', async (req, reply) => {
    reply.header('X-Request-Id', req.id).header('Cache-Control', 'no-store')
    if (req.method === 'POST' && req.headers['content-encoding'] !== undefined)
      throw new IntakeError(415, 'CONTENT_ENCODING_UNSUPPORTED')
    if (
      req.method === 'POST' &&
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(
        req.headers['content-type'] ?? '',
      )
    )
      throw new IntakeError(415, 'UNSUPPORTED_MEDIA_TYPE')
  })
  app.removeAllContentTypeParsers()
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_req, buffer, done) => {
      try {
        done(null, parseExactJson(buffer as Buffer, 131072))
      } catch {
        done(new IntakeError(400, 'INVALID_REQUEST'))
      }
    },
  )
  app.setErrorHandler((err, req, reply) => {
    const code =
      err && typeof err === 'object' && 'code' in err ? err.code : undefined
    const failure =
      err instanceof IntakeError
        ? err
        : code === 'FST_ERR_CTP_BODY_TOO_LARGE'
          ? new IntakeError(413, 'REQUEST_TOO_LARGE')
          : new IntakeError(503, 'DEPENDENCY_UNAVAILABLE', true)
    if (failure.retryable && [429, 503].includes(failure.status))
      reply.header('Retry-After', '1')
    return reply.code(failure.status).send({
      error: {
        code: failure.code,
        message: failure.code,
        requestId: req.id,
        retryable: failure.retryable,
        details: failure.details,
      },
    })
  })
  app.get('/health/live', async () => ({ state: 'LIVE' }))
  app.get('/health/ready', async () => {
    await verifyStore(store.pool, 'publisher')
    await auth.pool.query(
      'SELECT key_id FROM control.active_intake_keys LIMIT 0',
    )
    const current = await store.activePolicy()
    return { state: 'READY', intakePaused: current.paused }
  })
  app.get('/v1/protocol', async (req) => {
    const manifest = store.manifest
    await auth.check(req.headers.authorization, manifest.appId)
    return {
      protocolVersion: 1,
      codecVersion: 1,
      chainId: String(manifest.domain.chainId),
      registry: manifest.domain.verifyingContract,
      apps: [{ appId: manifest.appId, manifestDigest: manifest.digest }],
      policyVersion: (await store.activePolicy()).policy.version,
      limits: {
        maxPayloadBytes: 8192,
        maxRecords: 256,
        maxBatchBytes: 126972,
        maxHttpBodyBytes: 131072,
      },
      supportedPublicationShape: 'DIRECT_REGISTRY_CALL',
      supportedTransport: ['BLOB', 'CALLDATA'],
      finalityTrustMode: 'OWN_EL_CL',
      serviceVersion: '1.0.0',
    }
  })
  app.post('/v1/events', async (req, reply) => {
    const body = req.body
    if (
      body &&
      typeof body === 'object' &&
      'payload' in body &&
      typeof body.payload === 'string' &&
      body.payload.length > 16386
    )
      throw new IntakeError(413, 'PAYLOAD_TOO_LARGE')
    let e
    try {
      e = publishEventSchema.parse(body)
    } catch {
      throw new IntakeError(400, 'INVALID_REQUEST')
    }
    const key = await auth.check(req.headers.authorization, e.appId, e)
    rate(key)
    const idem = req.headers['idempotency-key']
    if (Array.isArray(idem))
      throw new IntakeError(409, 'IDEMPOTENCY_KEY_MISMATCH')
    const result = await childSpan('admission', { app_id: e.appId }, async () => {
      const accepted = await store.admit(e, idem)
      annotateTrace({ event_id: accepted.eventId })
      return accepted
    })
    annotateTrace({ event_id: result.eventId, app_id: e.appId })
    return reply
      .code(result.result === 'ACCEPTED' ? 202 : 200)
      .header('Location', result.statusUrl)
      .send({ ...result, requestId: req.id })
  })
  policyRoutes(app, store, auth.pool, policyServiceKey)
  notificationRoute(
    app,
    new NotificationHub(store.pool, auth.pool, 'publisher', store.contextId, store.manifest.appId),
  )
  checkpointRoutes(app, store, auth, rate)
  eventRoutes(app, store, auth)
  return app
}
