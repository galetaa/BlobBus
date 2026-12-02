import { tracedFetch as fetch } from '@blobbus/observability/tracing'
import { nonceView, replacementOperation, replacementRequest } from '@blobbus/config/publisher-replacement'
import {
  publisherBatch,
  recoveryAttempts,
  attemptView,
  reconcileOperation,
  runtimeDetails,
  runtimeRequest,
  runtimeOperation,
  type runtimeAction,
  senderBudgetResponse,
  flushOperation,
  flushRequest,
  runtimeView,
  activePolicyView,
  policyHistoryPage,
  policyOperation,
  policyView,
  type PolicyAction,
} from '@blobbus/config/policy-view'
import { readJson, serviceOrigin } from './transport.js'
import { z } from 'zod'

const flushOperationWithRequest = z.discriminatedUnion('status', [
  flushOperation.options[0].strip(),
  flushOperation.options[1].strip(),
])
export class PolicyServiceFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly details: Record<string, string> = {},
  ) {
    super(code)
  }
}
export class PublisherPolicyClient {
  readonly #origin: string
  readonly #secret: string
  constructor(
    origin: string,
    credential: string,
    readonly appId: string,
  ) {
    this.#secret = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(credential)
    this.#origin = serviceOrigin(origin, credential, 10000)
  }
  private async request<T>(
    session: string,
    path: string,
    schema: z.ZodType<T>,
    method = 'GET',
    body?: unknown,
    key?: string,
    root: '/v1/' | '/v1/control/' = '/v1/control/',
  ) {
    const headers = {
      authorization: 'Bearer ' + this.#secret,
      'x-bb-session': session,
      ...(key
        ? { 'idempotency-key': key, 'content-type': 'application/json' }
        : {}),
    }
    try {
      const response = await fetch(this.#origin + root + path, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(10000),
      })
      const data = await readJson(
        response,
        path.startsWith('policy-versions?')
          ? 16 * 1024 * 1024
          : root === '/v1/'
            ? 256 * 1024
            : 65536,
      )
      if (!response.ok) {
        const err = z
          .object({
            error: z.object({
              code: z.string(),
              details: z
                .object({
                  currentRevision: z.string().optional(),
                  activeVersion: z.string().optional(),
                })
                .optional(),
            }),
          })
          .safeParse(data)
        const code = err.data?.error.code
        if (
          code &&
          [
            'SCOPE_DENIED',
            'SESSION_INVALID',
            'REVISION_CONFLICT',
            'POLICY_IMMUTABLE',
            'IDEMPOTENCY_KEY_REUSED',
            'POLICY_INVALID',
            'SENDER_POLICY_UNAVAILABLE',
            'BATCH_INDEX_INCONSISTENT',
            'BATCH_NOT_FOUND',
            'ATTEMPT_NOT_FOUND',
            'ATTEMPT_NOT_RECOVERABLE',
            'RECONCILE_PENDING',
            'REPLACEMENT_PENDING',
            'REPLACEMENT_STALE',
            'PLAN_EXPIRED',
            'SENDER_NOT_FOUND',
            'FLUSH_PENDING',
            'RESUME_PENDING',
            'RECONCILE_REQUIRED',
            'UNEXPECTED_NONCE_CONSUMED',
            'FINALIZED_HISTORY_CONFLICT',
            'DEPLOYMENT_MISMATCH',
            'SENDER_NOT_CONFIGURED',
            'SENDER_CONFIGURATION_MISMATCH',
            'INVALID_REQUEST',
            'POLICY_NOT_FOUND',
            'OPERATION_NOT_FOUND',
            'POLICY_NOT_VALIDATED',
            'CURSOR_EXPIRED',
            'CURSOR_CONTEXT_MISMATCH',
            'SNAPSHOT_LIMIT',
            'FILTER_TOO_BROAD',
          ].includes(code)
        )
          throw new PolicyServiceFailure(
            response.status,
            code,
            Object.fromEntries(
              Object.entries(err.data?.error.details ?? {}).filter(
                (p): p is [string, string] => typeof p[1] === 'string',
              ),
            ),
          )
        throw new Error('UPSTREAM_UNAVAILABLE')
      }
      return schema.parse(data)
    } catch (e) {
      if (e instanceof PolicyServiceFailure) throw e
      throw new PolicyServiceFailure(
        503,
        method === 'GET' ? 'POLICY_SERVICE_UNAVAILABLE' : 'OUTCOME_UNKNOWN',
      )
    }
  }
  async nonce(session: string, payer: string) {
    const address = z.string().regex(/^0x[0-9a-f]{40}$/).parse(payer)
    const value = await this.request(session, 'nonce?appId=' + this.appId + '&payer=' + address, nonceView)
    if (value.appId !== this.appId || value.payer !== address) throw new PolicyServiceFailure(503, 'UPSTREAM_UNAVAILABLE')
    return value
  }
  async replaceAttempt(session: string, id: string, body: z.infer<typeof replacementRequest>, key: string) {
    const value = await this.request(session, 'attempts/' + z.uuid().parse(id) + '/replacements', replacementOperation, 'POST', replacementRequest.parse(body), z.uuid().parse(key))
    if (value.appId !== this.appId || value.sourceAttemptId !== id || value.expectedRevision !== body.expectedRevision || value.planSha256 !== body.planSha256 || value.reason !== body.reason) throw new PolicyServiceFailure(503, 'OUTCOME_UNKNOWN')
    return value
  }
  async replacementStatus(session: string, id: string) {
    const value = await this.request(session, 'replacements/' + z.uuid().parse(id), replacementOperation)
    if (value.appId !== this.appId || value.operationId !== id) throw new PolicyServiceFailure(503, 'UPSTREAM_UNAVAILABLE')
    return value
  }
  async recoverable(session: string) {
    const v = await this.request(
      session,
      'recoverable-attempts?appId=' + this.appId,
      recoveryAttempts,
    )
    if (v.appId !== this.appId)
      throw new PolicyServiceFailure(503, 'UPSTREAM_UNAVAILABLE')
    return v
  }
  async batch(session: string, id: string) {
    const v = await this.request(
      session,
      'batches/' + z.uuid().parse(id) + '?appId=' + this.appId,
      publisherBatch,
      'GET',
      undefined,
      undefined,
      '/v1/',
    )
    if (v.appId !== this.appId || v.batchId !== id)
      throw new PolicyServiceFailure(503, 'UPSTREAM_UNAVAILABLE')
    return v
  }
  async attempt(session: string, id: string) {
    const v = await this.request(
      session,
      'attempts/' + z.uuid().parse(id) + '?appId=' + this.appId,
      attemptView,
      'GET',
      undefined,
      undefined,
      '/v1/',
    )
    if (v.appId !== this.appId || v.attemptId !== id)
      throw new PolicyServiceFailure(503, 'UPSTREAM_UNAVAILABLE')
    return v
  }
  async reconcile(
    session: string,
    id: string,
    body: z.infer<typeof flushRequest>,
    key: string,
  ) {
    const v = await this.request(
      session,
      'attempts/' + z.uuid().parse(id) + '/reconcile',
      reconcileOperation,
      'POST',
      flushRequest.parse(body),
      z.uuid().parse(key),
    )
    if (
      v.appId !== this.appId ||
      v.attemptId !== id ||
      v.expectedRevision !== body.expectedRevision ||
      v.reason !== body.reason
    )
      throw new PolicyServiceFailure(503, 'OUTCOME_UNKNOWN')
    return v
  }
  async reconcileStatus(session: string, id: string) {
    const v = await this.request(
      session,
      'operations/' + z.uuid().parse(id),
      reconcileOperation,
    )
    if (v.appId !== this.appId || v.operationId !== id)
      throw new PolicyServiceFailure(503, 'UPSTREAM_UNAVAILABLE')
    return v
  }
  async current(session: string) {
    const v = await this.request(
      session,
      'policy-versions/current?appId=' + this.appId,
      activePolicyView,
    )
    if (v.appId !== this.appId)
      throw new PolicyServiceFailure(503, 'POLICY_SERVICE_UNAVAILABLE')
    return v
  }
  history(session: string, limit?: string, cursor?: string) {
    const q = new URLSearchParams({
      appId: this.appId,
      ...(limit ? { limit } : {}),
      ...(cursor ? { cursor } : {}),
    })
    return this.request(session, 'policy-versions?' + q, policyHistoryPage)
  }
  async detail(session: string, version: number) {
    const v = await this.request(
      session,
      'policy-versions/' + version + '?appId=' + this.appId,
      policyView,
    )
    if (v.appId !== this.appId || v.version !== version)
      throw new PolicyServiceFailure(503, 'POLICY_SERVICE_UNAVAILABLE')
    return v
  }
  async senderBudget(session: string) {
    const result = await this.request(
      session,
      'sender-budget?appId=' + this.appId,
      senderBudgetResponse,
    )
    if (
      result.appId !== this.appId ||
      (result.budget && result.budget.appId !== this.appId)
    )
      throw new PolicyServiceFailure(503, 'POLICY_SERVICE_UNAVAILABLE')
    return result
  }
  async runtime(session: string) {
    const r = await this.request(
      session,
      'runtime?appId=' + this.appId,
      runtimeView,
    )
    if (r.appId !== this.appId)
      throw new PolicyServiceFailure(503, 'POLICY_SERVICE_UNAVAILABLE')
    return r
  }
  async runtimeDetails(session: string) {
    const snapshot = await this.request(
      session,
      'runtime/details?appId=' + this.appId,
      runtimeDetails,
    )
    if (snapshot.appId !== this.appId)
      throw new PolicyServiceFailure(503, 'POLICY_SERVICE_UNAVAILABLE')
    return snapshot
  }
  async runtimeCommand(
    session: string,
    action: z.infer<typeof runtimeAction>,
    body: z.infer<typeof runtimeRequest>,
    key: string,
  ) {
    const op = await this.request(
      session,
      'runtime/' + action,
      runtimeOperation,
      'POST',
      runtimeRequest.parse(body),
      z.uuid().parse(key),
    )
    if (
      op.appId !== this.appId ||
      op.action !== action ||
      op.target !== body.target ||
      op.expectedRevision !== body.expectedRevision
    )
      throw new PolicyServiceFailure(503, 'OUTCOME_UNKNOWN')
    return op
  }
  async runtimeStatus(session: string, id: string) {
    const op = await this.request(
      session,
      'operations/' + z.uuid().parse(id),
      runtimeOperation,
    )
    if (
      op.operationId !== id ||
      op.appId !== this.appId ||
      (op.status === 'SUCCEEDED' && op.result.appId !== this.appId)
    )
      throw new PolicyServiceFailure(503, 'POLICY_SERVICE_UNAVAILABLE')
    return op
  }
  flushScheduler(
    session: string,
    body: z.infer<typeof flushRequest>,
    key: string,
  ) {
    return this.request(
      session,
      'scheduler/flush',
      flushOperationWithRequest,
      'POST',
      flushRequest.parse(body),
      z.uuid().parse(key),
    )
  }
  flushStatus(session: string, id: string) {
    return this.request(
      session,
      'operations/' + z.uuid().parse(id),
      flushOperation,
    )
  }
  operation(session: string, id: string) {
    return this.request(
      session,
      'operations/' + z.uuid().parse(id),
      policyOperation,
    )
  }
  command(
    session: string,
    action: PolicyAction,
    version: number | undefined,
    key: string,
    body: unknown,
  ) {
    const path =
      action === 'create'
        ? ''
        : action === 'edit'
          ? '/' + version
          : '/' + version + '/' + action
    return this.request(
      session,
      'policy-versions' + path,
      policyOperation.strip(),
      action === 'edit' ? 'PATCH' : 'POST',
      body,
      key,
    )
  }
}
