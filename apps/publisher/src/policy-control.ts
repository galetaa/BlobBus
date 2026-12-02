import { readBatch } from './batch-view.js'
import { readNonce, readReplacement, submitReplacement } from './replacement-control.js'
import {
  listRecoverable,
  lookupReconcile,
  readAttempt,
  submitReconcile,
} from './attempt-control.js'
import {
  contextRuntime,
  confirmRuntimeCommands,
  lookupRuntime,
  submitRuntime,
} from './runtime-control.js'
import { readSenderBudget } from './sender-limits.js'
import { getRuntime, lookupFlush, submitFlush } from './scheduler-flush.js'
import { policyHistory } from './policy-history.js'
import { checkApiGrant } from '@blobbus/db/api-grant'
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { Pool } from 'pg'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  activePolicyView,
  type PolicyAction,
} from '@blobbus/config/policy-view'
import { dbBytes, inTransaction } from '@blobbus/db/transaction'
import { IntakeError, type AdmissionStore } from './admission.js'
import {
  policyDetail,
  policyOperationById,
  processPolicyCommands,
  submitPolicy,
} from './policy-commands.js'

const appQuery = z.strictObject({ appId: activePolicyView.shape.appId })
function parameter(req: FastifyRequest, key: 'id' | 'version') {
  const obj = req.params as Record<string, string>
  const value = obj[key]
  if (
    key === 'id'
      ? !z.uuid().safeParse(value).success
      : !(
          value &&
          /^[1-9][0-9]{0,9}$/.test(value) &&
          Number(value) <= 2147483647
        )
  )
    throw new IntakeError(400, 'INVALID_REQUEST')
  return key === 'id' ? value!.toLowerCase() : value!
}
export function policyRoutes(
  app: FastifyInstance,
  store: AdmissionStore,
  control: Pool,
  serviceKey?: string,
) {
  const secret =
    serviceKey === undefined
      ? undefined
      : Buffer.from(
          z
            .string()
            .regex(/^[a-f0-9]{64}$/)
            .parse(serviceKey),
          'hex',
        )
  const historyKey = secret ?? randomBytes(32)
  async function withActor<T>(
    req: FastifyRequest,
    mode: 'read' | 'edit' | 'scheduler' | 'operation' | 'attempt' | 'reconcile',
    work: (
      id: string,
      apiKey: boolean,
      access: {
        canRead: boolean
        canOperate: boolean
        canInspect: boolean
        canReconcile: boolean
      },
    ) => Promise<T>,
  ) {
    if (req.headers.authorization?.startsWith('Bearer bbk_')) {
      const principal = await checkApiGrant(
        control,
        req.headers.authorization,
        store.manifest.appId,
        undefined,
        'config:read',
      )
      if (principal.error)
        throw new IntakeError(
          principal.error === 'SCOPE_DENIED' ? 403 : 401,
          principal.error,
        )
      if (mode !== 'read' || req.headers['x-bb-session'] !== undefined)
        throw new IntakeError(403, 'SCOPE_DENIED')
      return work(principal.id, true, {
        canRead: true,
        canOperate: false,
        canInspect: false,
        canReconcile: false,
      })
    }
    if (!secret) throw new IntakeError(503, 'POLICY_SERVICE_UNAVAILABLE', true)
    const bearer = /^Bearer ([a-f0-9]{64})$/.exec(
      req.headers.authorization ?? '',
    )
    if (!bearer || !timingSafeEqual(secret, Buffer.from(bearer[1]!, 'hex')))
      throw new IntakeError(401, 'INVALID_SERVICE_CREDENTIAL')
    const token = req.headers['x-bb-session']
    if (
      typeof token !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(token) ||
      Buffer.from(token, 'base64url').toString('base64url') !== token
    )
      throw new IntakeError(401, 'SESSION_INVALID')
    return inTransaction(control, async (c) => {
      const digest = createHash('sha256')
        .update(Buffer.from(token, 'base64url'))
        .digest()
      const {
        rows: [access],
      } = await c.query('SELECT * FROM control.publisher_actor($1,$2)', [
        digest,
        dbBytes(store.manifest.appId),
      ])
      if (!access) throw new IntakeError(401, 'SESSION_INVALID')
      const permitted = {
        attempt: access.can_inspect,
        reconcile: access.can_reconcile,
        scheduler: access.can_operate,
        operation:
          access.can_operate ||
          access.can_read ||
          access.can_inspect ||
          access.can_reconcile,
        read: access.can_read,
        edit: access.can_read && access.can_operate,
      }[mode]
      if (!permitted) throw new IntakeError(403, 'SCOPE_DENIED')
      return work(access.actor_id, false, {
        canInspect: access.can_inspect,
        canReconcile: access.can_reconcile,
        canRead: access.can_read,
        canOperate: access.can_operate,
      })
    })
  }
  const path = '/v1/control/policy-versions'
  app.get(path, async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    return withActor(req, 'read', (actor, apiKey) =>
      policyHistory(store, actor, historyKey, req.query, apiKey),
    )
  })
  for (const current of [true, false]) {
    app.get(path + (current ? '/current' : '/:version'), async (req, reply) => {
      const query = appQuery.safeParse(req.query)
      if (!query.success) throw new IntakeError(400, 'INVALID_REQUEST')
      if (query.data.appId !== store.manifest.appId)
        throw new IntakeError(403, 'SCOPE_DENIED')
      reply.header('Cache-Control', 'no-store')
      return withActor(req, 'read', async (_actor, apiKey) => {
        if (!current) {
          const v = await policyDetail(store, Number(parameter(req, 'version')))
          if (apiKey && v.state !== 'ACTIVE' && v.state !== 'RETIRED')
            throw new IntakeError(404, 'POLICY_NOT_FOUND')
          return v
        }
        const source = await store.activePolicy()
        return activePolicyView.parse({
          appId: query.data.appId,
          version: source.policy.version,
          state: 'ACTIVE',
          document: source.policy,
          configDigest: source.digest,
          baseVersion: source.baseVersion,
          revision: source.revision,
          activatedBy: source.activatedBy,
          activatedAt: source.activatedAt,
          reason: source.reason,
        })
      })
    })
  }
  let running: Promise<void> | undefined
  const tick = () => {
    if (!running)
      running = Promise.all([
        processPolicyCommands(store),
        confirmRuntimeCommands(store),
      ])
        .then(() => {})
        .catch(() => {
          app.log.error('Policy command processing unavailable')
        })
        .finally(() => {
          running = undefined
        })
  }
  let timer: ReturnType<typeof setInterval>
  app.addHook('onReady', async () => {
    timer = setInterval(tick, 1000)
    timer.unref()
  })
  app.addHook('onClose', async () => {
    clearInterval(timer)
    await running
  })
  function mutation(action: PolicyAction, suffix: string) {
    app.route({
      method: action === 'edit' ? 'PATCH' : 'POST',
      url: path + suffix,
      handler: async (req, reply) => {
        if (Object.keys(req.query as object).length)
          throw new IntakeError(400, 'INVALID_REQUEST')
        const key = z.uuid().safeParse(req.headers['idempotency-key'])
        if (!key.success) throw new IntakeError(400, 'INVALID_REQUEST')
        const target =
          action === 'create' ? undefined : Number(parameter(req, 'version'))
        const op = await withActor(req, 'edit', (actor) =>
          submitPolicy(
            store,
            actor,
            action,
            target,
            key.data,
            req.body,
            req.id,
          ),
        )
        if (op.status === 'PENDING') setImmediate(tick)
        return reply
          .header('Location', op.statusUrl)
          .code(op.status === 'PENDING' ? 202 : 200)
          .send({ ...op, requestId: req.id })
      },
    })
  }
  mutation('create', '')
  mutation('edit', '/:version')
  mutation('validate', '/:version/validate')
  mutation('activate', '/:version/activate')
  app.get('/v1/control/sender-budget', async (req, reply) => {
    const q = appQuery.safeParse(req.query)
    if (!q.success) throw new IntakeError(400, 'INVALID_REQUEST')
    if (q.data.appId !== store.manifest.appId)
      throw new IntakeError(403, 'SCOPE_DENIED')
    reply.header('Cache-Control', 'no-store')
    return withActor(req, 'read', async () => ({
      appId: q.data.appId,
      budget: await readSenderBudget(store.pool, store.contextId, q.data.appId),
    }))
  })
  for (const detailed of [false, true])
    app.get(
      detailed ? '/v1/control/runtime/details' : '/v1/control/runtime',
      async (req, reply) => {
        const q = appQuery.safeParse(req.query)
        if (!q.success) throw new IntakeError(400, 'INVALID_REQUEST')
        if (q.data.appId !== store.manifest.appId)
          throw new IntakeError(403, 'SCOPE_DENIED')
        reply.header('Cache-Control', 'no-store')
        return withActor(req, 'scheduler', () =>
          detailed ? contextRuntime(store) : getRuntime(store),
        )
      },
    )
  for (const action of ['pause', 'resume'] as const)
    app.post('/v1/control/runtime/' + action, async (req, reply) => {
      const key = z.uuid().safeParse(req.headers['idempotency-key'])
      if (!key.success || Object.keys(req.query as object).length)
        throw new IntakeError(400, 'INVALID_REQUEST')
      const op = await withActor(req, 'scheduler', (actor) =>
        submitRuntime(store, actor, action, key.data, req.body, req.id),
      )
      if (op.status === 'PENDING') setImmediate(tick)
      return reply
        .header('Location', op.statusUrl)
        .code(op.status === 'PENDING' ? 202 : 200)
        .send({ ...op, requestId: req.id })
    })
  app.post('/v1/control/scheduler/flush', async (req, reply) => {
    const key = z.uuid().safeParse(req.headers['idempotency-key'])
    if (!key.success || Object.keys(req.query as object).length)
      throw new IntakeError(400, 'INVALID_REQUEST')
    const op = await withActor(req, 'scheduler', (actor) =>
      submitFlush(store, actor, key.data, req.body, req.id),
    )
    return reply
      .header('Location', op.statusUrl)
      .code(op.status === 'PENDING' ? 202 : 200)
      .send({ ...op, requestId: req.id })
  })
  const inspectionQuery = appQuery.partial()
  function inspect(req: FastifyRequest) {
    const q = inspectionQuery.safeParse(req.query)
    if (!q.success) throw new IntakeError(400, 'INVALID_REQUEST')
    if (q.data.appId !== undefined && q.data.appId !== store.manifest.appId)
      throw new IntakeError(403, 'SCOPE_DENIED')
  }
  app.get('/v1/control/nonce', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    const query = appQuery.extend({ payer: z.string().regex(/^0x[0-9a-f]{40}$/) }).parse(req.query)
    if (query.appId !== store.manifest.appId) throw new IntakeError(403, 'SCOPE_DENIED')
    return withActor(req, 'attempt', () => readNonce(store, query.payer))
  })
  app.post('/v1/control/attempts/:id/replacements', async (req, reply) => {
    const key = z.uuid().safeParse(req.headers['idempotency-key'])
    if (!key.success || Object.keys(req.query as object).length) throw new IntakeError(400, 'INVALID_REQUEST')
    const op = await withActor(req, 'reconcile', actor => submitReplacement(store, actor, parameter(req, 'id'), key.data, req.body, req.id))
    return reply.code(op.status === 'PENDING' ? 202 : 200).header('Location', op.statusUrl).send(op)
  })
  app.get('/v1/control/replacements/:id', async (req, reply) => {
    reply.header('Cache-Control', 'no-store')
    if (Object.keys(req.query as object).length) throw new IntakeError(400, 'INVALID_REQUEST')
    return withActor(req, 'operation', (actor, apiKey, access) => {
      if (apiKey || (!access.canInspect && !access.canReconcile)) throw new IntakeError(403, 'SCOPE_DENIED')
      return readReplacement(store, actor, access.canInspect, parameter(req, 'id'))
    })
  })
  app.get('/v1/control/recoverable-attempts', async (req, reply) => {
    inspect(req)
    reply.header('Cache-Control', 'no-store')
    return withActor(req, 'attempt', () => listRecoverable(store))
  })
  for (const [path, read] of [
    ['/v1/batches/:id', readBatch],
    ['/v1/attempts/:id', readAttempt],
  ] as const) {
    app.get(path, async (req, reply) => {
      inspect(req)
      reply.header('Cache-Control', 'no-store')
      return withActor(
        req,
        'attempt',
        async () => await read(store, parameter(req, 'id')),
      )
    })
  }
  app.post('/v1/control/attempts/:id/reconcile', async (req, reply) => {
    const key = z.uuid().safeParse(req.headers['idempotency-key'])
    if (!key.success || Object.keys(req.query as object).length)
      throw new IntakeError(400, 'INVALID_REQUEST')
    const op = await withActor(req, 'reconcile', (actor) =>
      submitReconcile(
        store,
        actor,
        parameter(req, 'id'),
        key.data,
        req.body,
        req.id,
      ),
    )
    return reply
      .header('Location', op.statusUrl)
      .code(op.status === 'PENDING' ? 202 : 200)
      .send(op)
  })
  app.get('/v1/control/operations/:id', async (req, reply) => {
    if (Object.keys(req.query as object).length)
      throw new IntakeError(400, 'INVALID_REQUEST')
    reply.header('Cache-Control', 'no-store')
    return withActor(req, 'operation', async (id, apiKey, access) => {
      if (apiKey) throw new IntakeError(403, 'SCOPE_DENIED')
      const operationId = parameter(req, 'id')
      if (access.canInspect || access.canReconcile) {
        const op = await lookupReconcile(
          store,
          id,
          access.canInspect,
          operationId,
        )
        if (op) return op
      }
      if (access.canOperate) {
        const runtime = await lookupRuntime(store, id, operationId)
        if (runtime) return runtime
        const flush = await lookupFlush(store, id, operationId)
        if (flush) return flush
      }
      if (!access.canRead) throw new IntakeError(404, 'OPERATION_NOT_FOUND')
      return policyOperationById(store, id, operationId)
    })
  })
}
