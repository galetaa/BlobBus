import { instrumentHttp, type ServiceTelemetry } from '@blobbus/observability/telemetry'
import { instrumentCloudMetrics } from './cloud-telemetry.js'
import {
  runtimeRequest,
  flushRequest,
  policyRequests,
  type PolicyAction,
} from '@blobbus/config/policy-view'
import { PolicyServiceFailure, type PublisherPolicyClient } from '@blobbus/sdk/publisher-policy'
import { consumerReceipt } from '@blobbus/config/publication'
import { replacementRequest } from '@blobbus/config/publisher-replacement'
import { dashboardNotifications } from './notifications.js'
import {
  deliveryReplayRequest,
  dlqFilters,
  evidenceFilters,
  eventSearchFilters,
  laneSearchFilters,
  unsupportedReaderFilter,
  retrievalRetryRequest,
} from '@blobbus/config/reader-view'
import { benchmarkRoutes } from './benchmark-routes.js'
import { networkBenchmarkRoutes } from './benchmark-network-routes.js'
import { researchBenchmarkRoutes } from './benchmark-research.js'
import { healthRoutes } from '@blobbus/observability/health'
import { verifyStore } from '@blobbus/db/migrations'
import { CloudDocuments } from './cloud-documents.js'
import { CloudMembers, newMember } from './cloud-members.js'
import { WorkspaceCloud, profilePatch, CloudRevisionConflict } from './cloud.js'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { randomUUID, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import {
  confirm,
  fields,
  patch,
  reason,
  revision,
} from '@blobbus/config/job-drafts'
import { JobDraftClient, JobRequestError } from '@blobbus/sdk/job-drafts'
import {
  ReaderEventClient,
  ReaderEventFailure,
} from '@blobbus/sdk/reader-event'
import { OwnerUsers } from './users.js'
import { DashboardAuth } from './auth.js'
import { AuthError, password, newPassword } from './password.js'
import { InitialSetup } from './initial-setup.js'
import { readerRecoveryRoutes } from './reader-recovery-routes.js'

import { browserOrigin, isTailscaleIPv4 } from '@blobbus/config/gateway'
export { browserOrigin, gatewayTransport } from '@blobbus/config/gateway'

const empty = z.strictObject({})
const login = z.strictObject({ login: z.string().max(128), password })
const change = z.strictObject({ currentPassword: password, newPassword })
const filters = z.strictObject({
  appId: fields.shape.appId.optional(),
  state: z.enum(['DRAFT', 'PUBLISHED']).optional(),
  search: z.string().max(480).optional(),
  mine: z.literal('1').optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]{0,2}$/)
    .optional(),
  cursor: z.string().min(1).max(1024).optional(),
})
function header(r: FastifyRequest, key: string) {
  const s = r.headers[key]
  return typeof s === 'string' ? s : undefined
}
function csrf(r: FastifyRequest) {
  return header(r, 'x-csrf-token') ?? ''
}
function operationReason(r: FastifyRequest) {
  let text = header(r, 'x-operation-reason')
  if (text?.startsWith("UTF-8''")) {
    try {
      text = decodeURIComponent(text.slice(7))
    } catch {
      throw new AuthError(400, 'INVALID_REQUEST')
    }
  }
  return text
}
export function dashboardServer(
  auth: DashboardAuth,
  jobs: JobDraftClient,
  origin: string,
  users: OwnerUsers,
  local = false,
  reader?: ReaderEventClient,
  cloud?: WorkspaceCloud,
  members?: CloudMembers,
  policy?: PublisherPolicyClient,
  consumer?: { origin: string; key: string },
  setupKey?: Buffer,
  telemetry?: ServiceTelemetry,
  tailscaleOrigin?: string,
  tailscaleDnsName?: string,
) {
  const profile = browserOrigin(origin, local, tailscaleOrigin)
  const publicUrl = new URL(origin)
  const localPort = publicUrl.port
  const portSuffix = localPort ? ':' + localPort : ''
  const localHosts = new Set(['localhost', '127.0.0.1', '[::1]'].map(host => host + portSuffix))
  const tailHosts = new Set([publicUrl.host])
  if (tailscaleOrigin && tailscaleDnsName) {
    tailHosts.add(tailscaleDnsName + portSuffix)
    tailHosts.add(tailscaleDnsName.split('.')[0] + portSuffix)
  }
  function acceptsOrigin(r: FastifyRequest) {
    if (profile.cookie !== 'bb_local_session') return r.headers.origin === profile.origin
    // A single configured local origin also serves direct API clients.
    // Extra browser aliases require a matching Host and bound interface.
    if (!tailscaleOrigin && r.headers.origin === profile.origin) return true
    const host = r.headers.host
    if (!host || r.headers.origin !== 'http://' + host) return false
    const address = r.raw.socket.localAddress
    if (address === '127.0.0.1' || address === '::1') return localHosts.has(host)
    return !!tailscaleOrigin && !!address && isTailscaleIPv4(address) && (tailHosts.has(host) || host === address + portSuffix)
  }
  const api = Fastify({
    logger: false,
    bodyLimit: 16384,
    genReqId: () => randomUUID(),
  })
  if (telemetry) instrumentHttp(api, telemetry)
  const cloudMetrics = telemetry
    ? instrumentCloudMetrics(api, telemetry.registry, cloud?.db, members?.remote)
    : undefined
  function token(r: FastifyRequest) {
    const parts = (r.headers.cookie ?? '')
      .split(';')
      .map((v) => v.trim())
      .filter((v) => v.startsWith(profile.cookie + '='))
    if (parts.length > 1) throw new AuthError(401, 'SESSION_INVALID')
    return parts[0]?.slice(profile.cookie.length + 1)
  }
  function cookies(reply: FastifyReply, value: string) {
    reply.header(
      'Set-Cookie',
      profile.cookie +
        '=' +
        value +
        profile.flags +
        (value ? '' : '; Max-Age=0'),
    )
  }
  healthRoutes(api, 'dashboard', async () => {
    try {
      await verifyStore(auth.pool, 'control')
    } catch {
      return 'CONTROL_STORE_UNAVAILABLE'
    }
    try {
      if (!(await jobs.ready(auth.manifest.digest)))
        return 'PRODUCER_UNAVAILABLE'
    } catch {
      return 'PRODUCER_UNAVAILABLE'
    }
  })
  api.addHook('onRequest', async (r, reply) => {
    reply
      .header('Cache-Control', 'no-store')
      .header('X-Request-ID', r.id)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer')
    if (
      !['GET', 'HEAD'].includes(r.method) &&
      !acceptsOrigin(r)
    )
      throw new AuthError(403, 'ORIGIN_DENIED')
    if (r.headers['content-encoding'] !== undefined)
      throw new AuthError(415, 'UNSUPPORTED_CONTENT_ENCODING')
  })
  api.removeAllContentTypeParsers()
  api.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (_r, b, done) => {
      try {
        done(
          null,
          parseExactJson(b as Buffer, _r.routeOptions.bodyLimit ?? 16384),
        )
      } catch {
        done(new AuthError(400, 'INVALID_REQUEST'))
      }
    },
  )
  api.setErrorHandler((e, r, reply) => {
    let status = 503,
      code = 'BFF_UNAVAILABLE',
      details = {}
    if (
      e instanceof AuthError ||
      e instanceof JobRequestError ||
      e instanceof ReaderEventFailure || e instanceof PolicyServiceFailure
    ) {
      status = e.status
      code = e.code
      if (e instanceof CloudRevisionConflict)
        details = { currentRevision: e.currentRevision }
      if (e instanceof JobRequestError || e instanceof PolicyServiceFailure) details = e.details ?? {}
    } else if (e instanceof z.ZodError) {
      status = 400
      code = 'INVALID_REQUEST'
      // Report schema locations, never user values, arbitrary record keys or
      // upstream validation messages (which may contain private input).
      const fields = new Set(['login', 'password', 'currentPassword', 'newPassword',
        'displayName', 'locale', 'timezone', 'expectedRevision', 'expectedActiveVersion',
        'reason', 'appId', 'chainId', 'registry', 'eventId', 'name', 'body', 'filters',
        'schemaVersion', 'viewKind', 'visibility', 'limit', 'cursor', 'seed', 'profileId',
        'budgetLimitWei', 'changes', 'scheduler', 'algorithm', 'weights', 'money',
        'urgentMs', 'standardMs', 'bulkMs', 'globalCap', 'producerCap'])
      details = { fieldErrors: e.issues.slice(0, 12).map(issue => ({
        field: issue.path.length && issue.path.every(v => typeof v === 'string' && fields.has(v))
          ? issue.path.join('.') : 'request',
        code: issue.code,
      })) }
    } else if (e instanceof Error && e.message === 'COMMIT_OUTCOME_UNKNOWN') {
      code = 'OUTCOME_UNKNOWN'
    } else if (e && typeof e === 'object' && 'code' in e) {
      if (e.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        status = 413
        code = 'REQUEST_TOO_LARGE'
      }
      if (e.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
        status = 415
        code = 'UNSUPPORTED_MEDIA_TYPE'
      }
    }
    if (code === 'SNAPSHOT_LIMIT' || code === 'SNAPSHOT_BUILD_BUSY')
      reply.header('Retry-After', '1')
    return reply.code(status).send({
      error: {
        code,
        message: code,
        requestId: r.id,
        retryable: status === 429 || status === 503,
        details,
      },
    })
  })
  benchmarkRoutes(api, auth, token)
  networkBenchmarkRoutes(api, auth, token)
  researchBenchmarkRoutes(api, auth, token)
  const authPath = '/bff/v1/auth'
  const setup = new InitialSetup(auth, setupKey)
  api.get(authPath + '/setup', async (r) => {
    empty.parse(r.query)
    return { ...(await setup.status()), requestId: r.id }
  })
  api.post(authPath + '/setup', async (r, reply) => {
    empty.parse(r.query)
    return reply.code(201).send({
      ...(await setup.create(r.body, r.ip)), requestId: r.id,
    })
  })
  api.post(authPath + '/login', async (r, reply) => {
    empty.parse(r.query)
    const f = login.parse(r.body),
      result = await auth.login(f.login, f.password, r.ip, token(r))
    cookies(reply, result.token)
    return { ...result.view, requestId: r.id }
  })
  api.get(authPath + '/session', async (r) => {
    empty.parse(r.query)
    return { ...(await auth.session(token(r))), requestId: r.id }
  })
  api.get('/bff/v1/deployment-context', async (r) => {
    empty.parse(r.query)
    const identity = await auth.session(token(r), undefined, false),
      manifest = auth.manifest
    if (!identity.appIds.includes(manifest.appId)) throw new AuthError(403, 'APP_SCOPE_DENIED')
    const source = process.env.BB_READER_RPC_SOURCE_ID
    return {
      appId: manifest.appId,
      chainId: String(manifest.domain.chainId),
      registry: manifest.domain.verifyingContract,
      manifestSha256: manifest.digest,
      source: 'APPLICATION_MANIFEST',
      // Configuration metadata is not a liveness/finality assertion. No RPC
      // URL, credentials or guessed chain head are exposed to the browser.
      canonicalitySource: reader ? 'CONFIGURED_READER_RPC' : 'NOT_CONFIGURED',
      rpcSourceId: reader && source && /^[a-zA-Z0-9_.-]{1,96}$/.test(source) ? source : null,
      observedAt: new Date().toISOString(),
      readerConfigured: Boolean(reader),
      publisherConfigured: Boolean(policy),
      requestId: r.id,
    }
  })
  api.post(authPath + '/logout', async (r, reply) => {
    empty.parse(r.query)
    empty.parse(r.body)
    await auth.logout(token(r), csrf(r))
    cookies(reply, '')
    return reply.code(204).send()
  })
  api.post(authPath + '/password', async (r, reply) => {
    empty.parse(r.query)
    const f = change.parse(r.body)
    await auth.changePassword(
      token(r),
      csrf(r),
      f.currentPassword,
      f.newPassword,
    )
    cookies(reply, '')
    return reply.code(204).send()
  })
  async function policyAccess(
    r: FastifyRequest,
    mode: 'read' | 'history' | 'edit' | 'runtime' | 'operate' = 'read',
  ) {
    const mutation = mode === 'edit' || mode === 'operate'
    const schedulerOnly = mode === 'runtime' || mode === 'operate'
    if (mode !== 'history') empty.parse(r.query)
    const session = token(r)
    if (!session) throw new AuthError(401, 'SESSION_INVALID')
    const actor = await auth.session(session, mutation ? csrf(r) : undefined)
    if (
      (!schedulerOnly && !actor.scopes.includes('config:read')) ||
      !actor.appIds.includes(auth.manifest.appId) ||
      actor.role === 'benchmark_runner' ||
      ((mutation || schedulerOnly) &&
        (!['owner', 'operator'].includes(actor.role) ||
          !actor.scopes.includes('scheduler:operate')))
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    if (!policy) throw new AuthError(503, 'POLICY_SERVICE_UNAVAILABLE')
    return { session, client: policy }
  }
  async function attemptAccess(
    r: FastifyRequest,
    mode: 'inspect' | 'reconcile' | 'status',
  ) {
    empty.parse(r.query)
    const session = token(r)
    if (!session) throw new AuthError(401, 'SESSION_INVALID')
    const actor = await auth.session(
      session,
      mode === 'reconcile' ? csrf(r) : undefined,
    )
    const inspect =
      actor.scopes.includes('operations:read') &&
      ['owner', 'operator', 'viewer'].includes(actor.role)
    const reconcile = ['owner', 'operator'].includes(actor.role)
    if (
      !actor.appIds.includes(auth.manifest.appId) ||
      !(mode === 'status'
        ? inspect || reconcile
        : mode === 'inspect'
          ? inspect
          : reconcile)
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    if (!policy) throw new AuthError(503, 'POLICY_SERVICE_UNAVAILABLE')
    return { session, client: policy }
  }
  const attemptId = (r: FastifyRequest) =>
    z.strictObject({ id: z.uuid() }).parse(r.params).id.toLowerCase()
  api.get('/bff/v1/batches/:id', async (r, reply) => {
    const { session, client } = await attemptAccess(r, 'inspect')
    reply.header('Cache-Control', 'no-store')
    return client.batch(session, attemptId(r))
  })
  api.get('/bff/v1/attempts', async (r, reply) => {
    const { session, client } = await attemptAccess(r, 'inspect')
    reply.header('Cache-Control', 'no-store')
    return client.recoverable(session)
  })
  api.get('/bff/v1/senders/:payer/nonce', async (r, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { session, client } = await attemptAccess(r, 'inspect')
    const { payer } = z.strictObject({ payer: z.string().regex(/^0x[0-9a-f]{40}$/) }).parse(r.params)
    return client.nonce(session, payer)
  })
  api.post('/bff/v1/attempts/:id/replacements', async (r, reply) => {
    const { session, client } = await attemptAccess(r, 'reconcile'), body = replacementRequest.parse(r.body)
    if (body.appId !== auth.manifest.appId) throw new AuthError(403, 'SCOPE_DENIED')
    const op = await client.replaceAttempt(session, attemptId(r), body, z.uuid().parse(header(r, 'idempotency-key')))
    const statusUrl = '/bff/v1/attempts/replacements/' + op.operationId
    return reply.code(op.status === 'PENDING' ? 202 : 200).header('Location', statusUrl).send({ ...op, statusUrl })
  })
  api.get('/bff/v1/attempts/replacements/:id', async (r, reply) => {
    reply.header('Cache-Control', 'no-store')
    const { session, client } = await attemptAccess(r, 'status')
    const op = await client.replacementStatus(session, attemptId(r))
    return { ...op, statusUrl: '/bff/v1/attempts/replacements/' + op.operationId }
  })
  api.get('/bff/v1/attempts/:id', async (r, reply) => {
    const { session, client } = await attemptAccess(r, 'inspect')
    reply.header('Cache-Control', 'no-store')
    return client.attempt(session, attemptId(r))
  })
  api.post('/bff/v1/attempts/:id/reconcile', async (r, reply) => {
    const { session, client } = await attemptAccess(r, 'reconcile')
    const body = flushRequest.parse(r.body)
    if (body.appId !== auth.manifest.appId)
      throw new AuthError(403, 'SCOPE_DENIED')
    const op = await client.reconcile(
      session,
      attemptId(r),
      body,
      z.uuid().parse(header(r, 'idempotency-key')),
    )
    const statusUrl = '/bff/v1/attempts/operations/' + op.operationId
    return reply
      .header('Location', statusUrl)
      .code(op.status === 'PENDING' ? 202 : 200)
      .send({ ...op, statusUrl })
  })
  api.get('/bff/v1/attempts/operations/:id', async (r, reply) => {
    const { session, client } = await attemptAccess(r, 'status')
    reply.header('Cache-Control', 'no-store')
    const op = await client.reconcileStatus(session, attemptId(r))
    return { ...op, statusUrl: '/bff/v1/attempts/operations/' + op.operationId }
  })
  api.get('/bff/v1/sender-budget', async (r, reply) => {
    const { session, client } = await policyAccess(r)
    reply.header('Cache-Control', 'no-store')
    return client.senderBudget(session)
  })
  api.get('/bff/v1/scheduler/runtime', async (r, reply) => {
    const { session, client } = await policyAccess(r, 'runtime')
    reply.header('Cache-Control', 'no-store')
    return client.runtime(session)
  })
  api.get('/bff/v1/runtime', async (r, reply) => {
    const { session, client } = await policyAccess(r, 'runtime')
    reply.header('Cache-Control', 'no-store')
    return client.runtimeDetails(session)
  })
  for (const action of ['pause', 'resume'] as const)
    api.post('/bff/v1/runtime/' + action, async (r, reply) => {
      const { session, client } = await policyAccess(r, 'operate')
      const body = runtimeRequest.parse(r.body)
      if (body.appId !== auth.manifest.appId)
        throw new AuthError(403, 'SCOPE_DENIED')
      const op = await client.runtimeCommand(
        session,
        action,
        body,
        z.uuid().parse(header(r, 'idempotency-key')),
      )
      const statusUrl = '/bff/v1/runtime/operations/' + op.operationId
      return reply
        .header('Location', statusUrl)
        .code(op.status === 'PENDING' ? 202 : 200)
        .send({ ...op, statusUrl })
    })
  api.get('/bff/v1/runtime/operations/:id', async (r, reply) => {
    const { session, client } = await policyAccess(r, 'runtime')
    reply.header('Cache-Control', 'no-store')
    const id = z.strictObject({ id: z.uuid() }).parse(r.params).id
    const op = await client.runtimeStatus(session, id)
    return { ...op, statusUrl: '/bff/v1/runtime/operations/' + id }
  })
  api.post('/bff/v1/scheduler/flush', async (r, reply) => {
    const { session, client } = await policyAccess(r, 'operate')
    const body = flushRequest.parse(r.body)
    if (body.appId !== auth.manifest.appId)
      throw new AuthError(403, 'SCOPE_DENIED')
    const op = await client.flushScheduler(
      session,
      body,
      z.uuid().parse(header(r, 'idempotency-key')),
    )
    return reply
      .header('Location', '/bff/v1/scheduler/operations/' + op.operationId)
      .code(op.status === 'PENDING' ? 202 : 200)
      .send(op)
  })
  api.get('/bff/v1/scheduler/operations/:id', async (r, reply) => {
    const { session, client } = await policyAccess(r, 'runtime')
    reply.header('Cache-Control', 'no-store')
    return client.flushStatus(
      session,
      z.strictObject({ id: z.uuid() }).parse(r.params).id,
    )
  })
  const policyPath = '/bff/v1/policy-versions'
  const versionParam = (r: FastifyRequest) =>
    z
      .strictObject({
        version: z
          .string()
          .regex(/^[1-9][0-9]{0,9}$/)
          .transform(Number)
          .pipe(z.number().max(2147483647)),
      })
      .parse(r.params).version
  api.get(policyPath, async (r, reply) => {
    const q = z
      .strictObject({
        limit: z.string().optional(),
        cursor: z.string().max(240).optional(),
      })
      .parse(r.query)
    const { session, client } = await policyAccess(r, 'history')
    reply.header('Cache-Control', 'no-store')
    return client.history(session, q.limit, q.cursor)
  })
  api.get(policyPath + '/current', async (r, reply) => {
    const { session, client } = await policyAccess(r)
    reply.header('Cache-Control', 'no-store')
    return client.current(session)
  })
  api.get(policyPath + '/:version', async (r, reply) => {
    const { session, client } = await policyAccess(r)
    reply.header('Cache-Control', 'no-store')
    return client.detail(session, versionParam(r))
  })
  api.get('/bff/v1/policy-operations/:id', async (r, reply) => {
    const { session, client } = await policyAccess(r)
    reply.header('Cache-Control', 'no-store')
    return client.operation(
      session,
      z.strictObject({ id: z.uuid() }).parse(r.params).id,
    )
  })
  const policyMutation = (action: PolicyAction, suffix: string) =>
    api.route({
      method: action === 'edit' ? 'PATCH' : 'POST',
      url: policyPath + suffix,
      handler: async (r, reply) => {
        const { session, client } = await policyAccess(r, 'edit')
        const body = policyRequests[action].parse(r.body)
        if (body.appId !== auth.manifest.appId)
          throw new AuthError(403, 'SCOPE_DENIED')
        const op = await client.command(
          session,
          action,
          action === 'create' ? undefined : versionParam(r),
          z.uuid().parse(header(r, 'idempotency-key')),
          body,
        )
        return reply
          .header('Location', '/bff/v1/policy-operations/' + op.operationId)
          .code(op.status === 'PENDING' ? 202 : 200)
          .send(op)
      },
    })
  policyMutation('create', '')
  policyMutation('edit', '/:version')
  policyMutation('validate', '/:version/validate')
  policyMutation('activate', '/:version/activate')
  const drafts = '/bff/v1/jobs/drafts'
  async function authorize(
    r: FastifyRequest,
    scope: 'jobs:read' | 'jobs:write' | 'jobs:publish' | null,
    app?: string,
  ) {
    const session = token(r)
    if (!session) throw new AuthError(401, 'SESSION_INVALID')
    const principal = await auth.session(
      session,
      r.method === 'GET' ? undefined : csrf(r),
    )
    if (
      scope &&
      (!principal.scopes.includes(scope) ||
        (scope !== 'jobs:read' &&
          !['owner', 'operator'].includes(principal.role)))
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    if (app && !principal.appIds.includes(app))
      throw new AuthError(403, 'SCOPE_DENIED')
    return session
  }
  const id = (r: FastifyRequest) =>
    z.strictObject({ id: z.uuid() }).parse(r.params).id
  const key = (r: FastifyRequest) =>
    z.uuid().parse(header(r, 'idempotency-key'))
  const workspace = (r: FastifyRequest) =>
    z.strictObject({ workspaceId: z.uuid() }).parse(r.params).workspaceId
  const workspaceStore = () => {
    if (!cloud) throw new AuthError(503, 'CLOUD_DISABLED')
    return cloud
  }
  const documents = cloud ? new CloudDocuments(cloud, reader) : undefined
  for (const kind of ['notes', 'views'] as const) {
    const collection = '/bff/v1/workspaces/:workspaceId/' + kind
    for (const [method, url] of [
      ['GET', collection],
      ['POST', collection],
      ['GET', collection + '/:id'],
      ['PATCH', collection + '/:id'],
      ['DELETE', collection + '/:id'],
    ] as const) {
      api.route({
        method,
        url,
        bodyLimit: 32768,
        async handler(r, reply) {
          const actor = await auth.session(
            token(r),
            method === 'GET' ? undefined : csrf(r),
          )
          if (!documents) throw new AuthError(503, 'CLOUD_DISABLED')
          const params = z
            .strictObject({ workspaceId: z.uuid(), id: z.uuid().optional() })
            .parse(r.params)
          if (method === 'GET') {
            if (!params.id)
              return {
                ...(await documents.list(
                  actor,
                  params.workspaceId,
                  kind,
                  r.query,
                )),
                requestId: r.id,
              }
            empty.parse(r.query)
            return {
              ...(await documents.get(
                actor,
                params.workspaceId,
                kind,
                params.id,
              )),
              requestId: r.id,
            }
          }
          await auth.allowCloudWrite(actor.userId, params.workspaceId)
          let body = r.body
          if (method === 'DELETE') {
            if (body !== undefined) throw new AuthError(400, 'INVALID_REQUEST')
            body = {
              ...z.strictObject({ expectedRevision: revision }).parse(r.query),
              reason: operationReason(r),
            }
          } else empty.parse(r.query)
          const result = await documents.mutate(
            actor,
            params.workspaceId,
            kind,
            params.id ?? null,
            method,
            key(r),
            body,
          )
          return reply
            .code(method === 'POST' ? 201 : 200)
            .send({ ...result, requestId: r.id })
        },
      })
    }
  }
  api.get('/bff/v1/cloud-health', async (r) => {
    empty.parse(r.query)
    const identity = await auth.session(token(r))
    const observedAt = new Date().toISOString()
    if (!cloud) return { state: 'DISABLED', observedAt, requestId: r.id }
    try {
      await cloud.health(identity)
      return { state: 'AVAILABLE', observedAt, requestId: r.id }
    } catch (error) {
      return { state: 'UNAVAILABLE', observedAt,
        code: error instanceof AuthError && error.code === 'CLOUD_SCHEMA_INCOMPATIBLE'
          ? error.code : 'CLOUD_UNAVAILABLE', requestId: r.id }
    }
  })
  api.get('/bff/v1/workspaces', async (r) => {
    const identity = await auth.session(token(r))
    return {
      ...(await workspaceStore().workspaces(identity, r.query)),
      requestId: r.id,
    }
  })
  api.get('/bff/v1/workspaces/:workspaceId/profile', async (r) => {
    empty.parse(r.query)
    const identity = await auth.session(token(r))
    return {
      ...(await workspaceStore().profile(identity, workspace(r))),
      requestId: r.id,
    }
  })
  api.patch('/bff/v1/workspaces/:workspaceId/profile', async (r) => {
    empty.parse(r.query)
    const identity = await auth.session(token(r), csrf(r))
    workspaceStore()
    await auth.allowCloudWrite(identity.userId, workspace(r))
    return {
      ...(await workspaceStore().updateProfile(
        identity,
        workspace(r),
        key(r),
        profilePatch.parse(r.body),
      )),
      requestId: r.id,
    }
  })
  api.post('/bff/v1/workspaces/:workspaceId/memberships', async (r) => {
    empty.parse(r.query)
    const actor = await auth.session(token(r), csrf(r))
    if (actor.role !== 'owner') throw new AuthError(403, 'SCOPE_DENIED')
    workspaceStore()
    if (!members) throw new AuthError(403, 'SCOPE_DENIED')
    await auth.allowCloudWrite(actor.userId, workspace(r))
    const commandKey = key(r), command = newMember.parse(r.body)
    try {
      return {
        ...(await members.add(actor, workspace(r), commandKey, command)),
        requestId: r.id,
      }
    } catch (error) {
      cloudMetrics?.provisioningFailed(error instanceof AuthError ? error.status : 503)
      throw error
    }
  })
  api.get('/bff/v1/cloud-operations/:id', async (r) => {
    empty.parse(r.query)
    const identity = await auth.session(token(r))
    return {
      ...(await workspaceStore().operation(identity, id(r))),
      requestId: r.id,
    }
  })
  api.get('/bff/v1/jobs/catalog', async (r) => {
    empty.parse(r.query)
    const identity = await auth.session(token(r)),
      m = auth.manifest
    if (!identity.appIds.includes(m.appId))
      throw new AuthError(403, 'APP_SCOPE_DENIED')
    return {
      appId: m.appId,
      chainId: String(m.domain.chainId),
      registry: m.domain.verifyingContract,
      lanes: m.lanes,
      requestId: r.id,
    }
  })
  async function staffNames(items: { createdBy: string; updatedBy: string }[]) {
    const ids = [
      ...new Set(items.flatMap((item) => [item.createdBy, item.updatedBy])),
    ]
    if (!ids.length) return {}
    const rows = await auth.pool.query<{ id: string; display_name: string }>(
      'SELECT id,display_name FROM control.users WHERE id=ANY($1::uuid[]) AND $2::bytea=ANY(app_ids)',
      [ids, Buffer.from(auth.manifest.appId.slice(2), 'hex')],
    )
    return Object.fromEntries(
      rows.rows.map((user) => [user.id, user.display_name]),
    )
  }
  api.get('/bff/v1/jobs/queue', async (r) => {
    const filter = filters.parse(r.query)
    const session = token(r)
    if (!session) throw new AuthError(401, 'SESSION_INVALID')
    const actor = await auth.session(session, undefined, false)
    if (
      !actor.scopes.includes('jobs:read') ||
      !actor.appIds.includes(auth.manifest.appId)
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    if (filter.appId && filter.appId !== auth.manifest.appId)
      throw new AuthError(403, 'SCOPE_DENIED')
    const page = await jobs.list(session, {
      ...filter,
      appId: auth.manifest.appId,
    })
    const people = await staffNames(page.items)
    const base = { ...page, people, requestId: r.id }
    if (
      !['owner', 'operator', 'viewer'].includes(actor.role) ||
      !actor.scopes.includes('deliveries:read') ||
      !actor.scopes.includes('events:read')
    )
      return { ...base, receiptSource: 'RESTRICTED', states: {} }
    if (!consumer)
      return { ...base, receiptSource: 'NOT_CONFIGURED', states: {} }
    const eventIds = page.items.flatMap((item) =>
      item.publishedEventId ? [item.publishedEventId] : [],
    )
    if (!eventIds.length)
      return { ...base, receiptSource: 'AVAILABLE', states: {} }
    try {
      const response = await fetch(consumer.origin + '/v1/receipts/summary', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + consumer.key,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ eventIds }),
        redirect: 'error',
        signal: AbortSignal.timeout(3000),
      })
      if (!response.ok) throw new Error('CONSUMER_READ_FAILED')
      const { states } = z
        .strictObject({
          states: z.record(
            z.string(),
            z.enum(['WAITING', 'APPLIED', 'ACKNOWLEDGED']),
          ),
        })
        .parse(await response.json())
      if (
        Object.keys(states).length !== new Set(eventIds).size ||
        eventIds.some((id) => !Object.hasOwn(states, id))
      )
        throw new Error('CONSUMER_EVENT_MISMATCH')
      return { ...base, receiptSource: 'AVAILABLE', states }
    } catch {
      return { ...base, receiptSource: 'UNAVAILABLE', states: {} }
    }
  })
  api.get(drafts, async (r) => {
    const f = filters.parse(r.query)
    return {
      ...(await jobs.list(await authorize(r, 'jobs:read', f.appId), f)),
      requestId: r.id,
    }
  })
  api.get(drafts + '/:id', async (r) => {
    empty.parse(r.query)
    const item = await jobs.get(await authorize(r, 'jobs:read'), id(r))
    return { ...item, people: await staffNames([item.draft]), requestId: r.id }
  })
  api.get(drafts + '/:id/consumer', async (r) => {
    empty.parse(r.query)
    const session = await authorize(r, 'jobs:read', auth.manifest.appId)
    const actor = await auth.session(session)
    if (!['owner', 'operator', 'viewer'].includes(actor.role) ||
      !actor.scopes.includes('deliveries:read') || !actor.scopes.includes('events:read'))
      throw new AuthError(403, 'SCOPE_DENIED')
    const { draft } = await jobs.get(session, id(r))
    if (!consumer) return { state: 'NOT_CONFIGURED' }
    if (!draft.publishedEventId) return { state: 'WAITING' }
    try {
      const res = await fetch(consumer.origin + '/v1/receipts/' + draft.publishedEventId, {
        headers: { authorization: 'Bearer ' + consumer.key }, redirect: 'error',
        signal: AbortSignal.timeout(3000),
      })
      if (!res.ok) throw new Error('CONSUMER_READ_FAILED')
      const receipt = consumerReceipt.parse(await res.json())
      if (receipt.state === 'APPLIED' && receipt.eventId !== draft.publishedEventId)
        throw new Error('CONSUMER_EVENT_MISMATCH')
      return receipt
    } catch {
      throw new AuthError(503, 'CONSUMER_UNAVAILABLE')
    }
  })
  api.get('/bff/v1/jobs/commands/:id', async (r) => {
    empty.parse(r.query)
    return {
      ...(await jobs.operation(await authorize(r, null), id(r))),
      requestId: r.id,
    }
  })
  api.post(drafts, async (r, reply) => {
    empty.parse(r.query)
    const f = fields.parse(r.body)
    const receipt = await jobs.create(
      await authorize(r, 'jobs:write', f.appId),
      key(r),
      f,
    )
    return reply.code(201).send({ ...receipt, requestId: r.id })
  })
  api.patch(drafts + '/:id', async (r) => {
    empty.parse(r.query)
    return {
      ...(await jobs.update(
        await authorize(r, 'jobs:write'),
        id(r),
        key(r),
        patch.parse(r.body),
      )),
      requestId: r.id,
    }
  })
  api.delete(drafts + '/:id', async (r) => {
    if (r.body !== undefined) throw new AuthError(400, 'INVALID_REQUEST')
    const q = z.strictObject({ expectedRevision: revision }).parse(r.query)
    const text = operationReason(r)
    return {
      ...(await jobs.delete(await authorize(r, 'jobs:write'), id(r), key(r), {
        ...q,
        reason: reason.parse(text),
      })),
      requestId: r.id,
    }
  })
  api.post(drafts + '/:id/publish', async (r, reply) => {
    empty.parse(r.query)
    const receipt = await jobs.publish(
      await authorize(r, 'jobs:publish'),
      id(r),
      key(r),
      confirm.parse(r.body),
    )
    return reply.code(202).send({ ...receipt, requestId: r.id })
  })
  async function eventReader(r: FastifyRequest, content = false, refreshIdle = true) {
    const u = await auth.session(token(r), undefined, refreshIdle)
    if (
      !u.scopes.includes('events:read') ||
      (content && !u.scopes.includes('payload:read')) ||
      !u.appIds.includes(auth.manifest.appId)
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    if (!reader) throw new AuthError(503, 'READER_UNAVAILABLE')
    return { client: reader, actor: u }
  }
  dashboardNotifications(api, auth, r => eventReader(r, false, false))
  async function deliveryReader(r: FastifyRequest) {
    const actor = await auth.session(token(r))
    if (
      !actor.scopes.includes('deliveries:read') ||
      !actor.appIds.includes(auth.manifest.appId) ||
      !['owner', 'operator', 'viewer'].includes(actor.role)
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    if (!reader) throw new AuthError(503, 'READER_UNAVAILABLE')
    return { client: reader, actor }
  }
  for (const resource of [
    'events',
    'lanes',
    'signatures',
    'occurrences',
    'dlq',
  ] as const)
    api.get(
      resource === 'dlq'
        ? '/bff/v1/subscriptions/:id/dlq'
        : resource === 'events' || resource === 'lanes'
          ? '/bff/v1/' + resource
          : '/bff/v1/events/:id/' + resource,
      async (r) => {
        const { client, actor } =
          resource === 'dlq' ? await deliveryReader(r) : await eventReader(r)
        const parsed = (
          resource === 'dlq'
            ? dlqFilters
            : resource === 'events'
              ? eventSearchFilters
              : resource === 'lanes'
                ? laneSearchFilters
                : evidenceFilters[resource]
        )
          .extend({
            limit: z
              .string()
              .regex(/^[1-9][0-9]{0,2}$/)
              .transform(Number)
              .pipe(z.number().max(500))
              .optional(),
            cursor: z.string().min(1).max(256).optional(),
          })
          .safeParse(r.query)
        if (!parsed.success) {
          if (unsupportedReaderFilter(parsed.error))
            throw new AuthError(400, 'UNSUPPORTED_FILTER')
          throw parsed.error
        }
        const { cursor: wrapped, limit, ...filters } = parsed.data
        const scope = auth.evidencePageScope(actor.userId, actor.authRevision)
        let cursor: string | undefined
        if (wrapped) {
          const parts =
            /^([^~]{1,180})~([A-Za-z0-9_-]{43})~([A-Za-z0-9_-]{43})$/.exec(
              wrapped,
            )
          if (!parts) throw new AuthError(400, 'INVALID_CURSOR')
          cursor = parts[1]!
          const expected = auth.evidencePageTag(parts[2]!, cursor)
          if (!timingSafeEqual(Buffer.from(expected), Buffer.from(parts[3]!)))
            throw new AuthError(400, 'INVALID_CURSOR')
          if (scope !== parts[2])
            throw new AuthError(409, 'CURSOR_CONTEXT_MISMATCH')
        }
        const result =
          resource === 'dlq'
            ? await client.listDlq(
                z.strictObject({ id: z.uuid() }).parse(r.params).id,
                limit,
                cursor,
                filters,
              )
            : resource === 'events'
              ? await client.listEvents(limit, cursor, filters)
              : resource === 'lanes'
                ? await client.listLanes(limit, cursor, filters)
                : await client.getEvidencePage(
                    z.strictObject({ id: fields.shape.appId }).parse(r.params)
                      .id,
                    resource,
                    limit,
                    cursor,
                    filters,
                  )
        return {
          ...result,
          ...(result.nextCursor
            ? {
                nextCursor: [
                  result.nextCursor,
                  scope,
                  auth.evidencePageTag(scope, result.nextCursor),
                ].join('~'),
              }
            : {}),
          requestId: r.id,
        }
      },
    )
  api.get('/bff/v1/events/:id/content', async (r) => {
    const { client } = await eventReader(r, true)
    const params = z.strictObject({ id: fields.shape.appId }).parse(r.params)
    const q = z
      .strictObject({ signatureHash: fields.shape.appId.optional() })
      .parse(r.query)
    const content = await client.getContent(params.id, q.signatureHash)
    return { ...content, requestId: r.id }
  })
  async function recoveryActor(r: FastifyRequest, write: boolean) {
    empty.parse(r.query)
    const session = token(r)
    if (!session) throw new AuthError(401, 'SESSION_INVALID')
    const actor = await auth.session(session, write ? csrf(r) : undefined)
    const operate = ['owner', 'operator'].includes(actor.role)
    const inspect =
      actor.role === 'viewer' && actor.scopes.includes('operations:read')
    if (
      !actor.appIds.includes(auth.manifest.appId) ||
      !(operate || (!write && inspect))
    )
      throw new AuthError(403, 'SCOPE_DENIED')
    if (!reader) throw new AuthError(503, 'READER_CONTROL_UNAVAILABLE')
    return { session, reader }
  }
  readerRecoveryRoutes(api, recoveryActor)
  api.get('/bff/v1/subscriptions/:subscription/dlq/:delivery/replay-preview', async r => {
    const { actor, client } = await deliveryReader(r)
    if (actor.role !== 'owner' && actor.role !== 'operator') throw new AuthError(403, 'SCOPE_DENIED')
    empty.parse(r.query)
    const { subscription, delivery } = z.strictObject({subscription:z.uuid(), delivery:z.uuid()}).parse(r.params)
    return client.previewReplay(token(r)!, subscription, delivery)
  })
  api.post(
    '/bff/v1/subscriptions/:subscription/dlq/:delivery/replays',
    async (r, reply) => {
      const access = await recoveryActor(r, true)
      const { subscription, delivery } = z
        .strictObject({ subscription: z.uuid(), delivery: z.uuid() })
        .parse(r.params)
      const operation = await access.reader.replayDelivery(
        access.session,
        subscription,
        delivery,
        z.uuid().parse(header(r, 'idempotency-key')),
        deliveryReplayRequest.parse(r.body),
      )
      const statusUrl = '/bff/v1/delivery-operations/' + operation.operationId
      return reply
        .header('Location', statusUrl)
        .header('Cache-Control', 'no-store')
        .code(operation.finishedAt ? 200 : 202)
        .send({ ...operation, statusUrl })
    },
  )
  api.get('/bff/v1/delivery-operations/:id', async (r, reply) => {
    const access = await recoveryActor(r, false)
    const operation = await access.reader.deliveryOperation(
      access.session,
      attemptId(r),
    )
    reply.header('Cache-Control', 'no-store')
    return {
      ...operation,
      statusUrl: '/bff/v1/delivery-operations/' + operation.operationId,
    }
  })
  api.post('/bff/v1/publications/:id/retrieval-retries', async (r, reply) => {
    const access = await recoveryActor(r, true)
    const op = await access.reader.retryRetrieval(
      access.session,
      attemptId(r),
      z.uuid().parse(header(r, 'idempotency-key')),
      retrievalRetryRequest.parse(r.body),
    )
    const statusUrl = '/bff/v1/retrieval-operations/' + op.operationId
    return reply
      .header('Location', statusUrl)
      .header('Cache-Control', 'no-store')
      .code(op.finishedAt ? 200 : 202)
      .send({ ...op, statusUrl })
  })
  api.get('/bff/v1/retrieval-operations/:id', async (r, reply) => {
    const access = await recoveryActor(r, false)
    const op = await access.reader.retrievalOperation(
      access.session,
      attemptId(r),
    )
    reply.header('Cache-Control', 'no-store')
    return {
      ...op,
      statusUrl: '/bff/v1/retrieval-operations/' + op.operationId,
    }
  })
  api.get('/bff/v1/retrieval-issues', async (r, reply) => {
    empty.parse(r.query)
    const { client } = await eventReader(r)
    reply.header('Cache-Control', 'no-store')
    return { ...(await client.retrievalIssues()), requestId: r.id }
  })
  api.get('/bff/v1/publications/:id', async (r, reply) => {
    empty.parse(r.query)
    const { client } = await eventReader(r)
    const { id } = z.strictObject({ id: z.uuid() }).parse(r.params)
    reply.header('Cache-Control', 'no-store')
    return { ...(await client.getPublication(id)), requestId: r.id }
  })
  for (const resource of ['events', 'checkpoints', 'lanes'] as const)
    api.get('/bff/v1/' + resource + '/:id', async (r) => {
      empty.parse(r.query)
      const { client, actor } = await eventReader(r)
      const params = z.strictObject({ id: fields.shape.appId }).parse(r.params)
      if (resource === 'lanes') {
        const lane = await client.getLane(params.id)
        if (!actor.scopes.includes('deliveries:read')) {
          return { ...lane, subscriptionCursors: [], subscriptionCursorsTruncated: false, requestId: r.id }
        }
        return { ...lane, requestId: r.id }
      }
      const detail =
        resource === 'events'
          ? await client.get(params.id)
          : await client.getCheckpoint(params.id)
      return { ...detail, requestId: r.id }
    })
  const credentials = '/bff/v1/control/api-keys'
  api.get(credentials, async (r) => ({
    ...(await users.keys.list(token(r), r.query)),
    requestId: r.id,
  }))
  for (const route of [credentials, credentials + '/:id/revoke']) {
    api.post(route, async (r, reply) => {
      empty.parse(r.query)
      const outcome = await users.keys.mutate(
        token(r),
        csrf(r),
        route === credentials ? null : id(r),
        key(r),
        r.body,
      )
      return reply
        .code(outcome.status)
        .send({ ...outcome.body, requestId: r.id })
    })
  }
  const accounts = '/bff/v1/control/users'
  api.get(accounts, async (r) => ({
    ...(await users.list(token(r), r.query)),
    requestId: r.id,
  }))
  for (const [method, url, action] of [
    ['POST', accounts, 'CREATE'],
    ['PATCH', accounts + '/:id', 'UPDATE'],
    ['POST', accounts + '/:id/password', 'RESET_PASSWORD'],
  ] as const) {
    api.route({
      method,
      url,
      async handler(r, reply) {
        empty.parse(r.query)
        const result = await users.mutate(
          token(r),
          csrf(r),
          action,
          action === 'CREATE' ? null : id(r),
          key(r),
          r.body,
        )
        return reply
          .code(action === 'CREATE' ? 201 : 200)
          .send({ ...result, requestId: r.id })
      },
    })
  }
  return api
}
