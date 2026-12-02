import { tracedFetch as fetch } from '@blobbus/observability/tracing'
// Server-side client used by the BFF over a fixed, private service origin.
import { publicationStatus } from '@blobbus/config/publication'
import { z } from 'zod'
import {
  fields,
  patch,
  confirm,
  draftView,
  revision,
  type DraftFields,
} from '@blobbus/config/job-drafts'
import { readJson, serviceOrigin } from './transport.js'

const requestId = z.string().min(1).max(128)
const receipt = z.strictObject({
  draftId: z.uuid(),
  revision,
  operationId: z.uuid(),
  requestId,
  replayed: z.literal(true).optional(),
  resourceDeleted: z.literal(true).optional(),
})
const deleted = receipt.extend({ deleted: z.literal(true) })
const published = receipt.extend({
  eventId: fields.shape.appId,
  outboxState: z.literal('PENDING_SIGNATURE'),
  currentOutboxState: publicationStatus.shape.outboxState,
})
const outcome = {
  outcome: z.literal('SUCCEEDED'),
  originalHttpStatus: z.union([z.literal(200), z.literal(201), z.literal(202)]),
}
const operation = z.union([
  receipt.extend(outcome),
  deleted.extend(outcome),
  published.extend(outcome),
])
const detail = z.strictObject({
  draft: draftView,
  publicationStatus: publicationStatus.optional(),
  requestId,
})
const page = z.strictObject({
  items: z.array(draftView).max(200),
  snapshotAt: z.iso.datetime(),
  snapshot: z.strictObject({
    id: z.uuid(),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  }),
  hasMore: z.boolean(),
  nextCursor: z.string().max(1024).optional(),
  totalMatched: z.string().regex(/^[0-9]{1,5}$/),
  requestId,
})
const failure = z.object({
  error: z.object({
    code: z.string().regex(/^[A-Z_]{1,64}$/),
    retryable: z.boolean(),
    requestId,
    details: z.object({
      currentRevision: revision.optional(),
      alreadyPublishedEventId: fields.shape.appId.optional(),
    }),
  }),
})
export class JobRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly retryable: boolean,
    readonly requestId?: string,
    readonly details?: z.infer<typeof failure>['error']['details'],
  ) {
    super(code)
  }
}
export class JobDraftClient {
  readonly #origin: string
  readonly #service: string
  constructor(
    origin: string,
    serviceToken: string,
    private readonly timeoutMs = 10000,
  ) {
    this.#service = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(serviceToken)
    this.#origin = serviceOrigin(origin, serviceToken, timeoutMs)
  }
  async ready(manifestSha256: string) {
    const response = await fetch(this.#origin + '/health/ready', {
      headers: {
        authorization: 'Bearer ' + this.#service,
        'x-bb-manifest-sha256': manifestSha256,
      },
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(this.timeoutMs, 4000)),
    })
    try {
      if (response.status !== 200) return false
      return z
        .object({ role: z.literal('demo-producer'), state: z.literal('READY') })
        .safeParse(await readJson(response, 4096)).success
    } finally {
      if (!response.bodyUsed) await response.body?.cancel()
    }
  }
  async #request<T>(
    schema: z.ZodType<T>,
    url: string,
    session: string,
    status: number,
    method = 'GET',
    body?: unknown,
    key?: string,
    extra?: Record<string, string>,
  ) {
    z.string()
      .regex(/^[A-Za-z0-9_-]{43}$/)
      .parse(session)
    const headers: Record<string, string> = {
      authorization: 'Bearer ' + this.#service,
      'x-bb-session': session,
      ...extra,
    }
    if (key !== undefined) headers['idempotency-key'] = z.uuid().parse(key)
    if (body !== undefined) headers['content-type'] = 'application/json'
    let response: Response, raw: unknown
    try {
      response = await fetch(this.#origin + '/v1/' + url, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(this.timeoutMs),
      })
      raw = await readJson(response, 1024 * 1024)
    } catch {
      throw new JobRequestError(
        503,
        method === 'GET' ? 'LOCAL_PRODUCER_UNAVAILABLE' : 'OUTCOME_UNKNOWN',
        true,
      )
    }
    if (!response.ok) {
      const f = failure.safeParse(raw)
      if (f.success) {
        const e = f.data.error
        throw new JobRequestError(
          response.status,
          e.code,
          e.retryable,
          e.requestId,
          e.details,
        )
      }
    }
    const result = schema.safeParse(raw)
    if (response.status !== status || !result.success)
      throw new JobRequestError(
        503,
        method === 'GET' ? 'INVALID_PRODUCER_RESPONSE' : 'OUTCOME_UNKNOWN',
        true,
      )
    return result.data
  }
  list(
    session: string,
    filters: {
      appId?: string | undefined
      state?: 'DRAFT' | 'PUBLISHED' | undefined
      mine?: '1' | undefined
      search?: string | undefined
      limit?: string | undefined
      cursor?: string | undefined
    },
  ) {
    const query = new URLSearchParams()
    for (const [key, value] of Object.entries(filters))
      if (value !== undefined) query.set(key, value)
    return this.#request(page, 'job-drafts?' + query, session, 200)
  }
  get(session: string, id: string) {
    return this.#request(
      detail,
      'job-drafts/' + z.uuid().parse(id),
      session,
      200,
    )
  }
  create(session: string, key: string, body: DraftFields) {
    return this.#request(
      receipt,
      'job-drafts',
      session,
      201,
      'POST',
      fields.parse(body),
      key,
    )
  }
  update(
    session: string,
    id: string,
    key: string,
    body: z.infer<typeof patch>,
  ) {
    return this.#request(
      receipt,
      'job-drafts/' + z.uuid().parse(id),
      session,
      200,
      'PATCH',
      patch.parse(body),
      key,
    )
  }
  delete(
    session: string,
    id: string,
    key: string,
    body: z.infer<typeof confirm>,
  ) {
    const input = confirm.parse(body)
    return this.#request(
      deleted,
      'job-drafts/' +
        z.uuid().parse(id) +
        '?expectedRevision=' +
        input.expectedRevision,
      session,
      200,
      'DELETE',
      undefined,
      key,
      { 'x-operation-reason': "UTF-8''" + encodeURIComponent(input.reason) },
    )
  }
  publish(
    session: string,
    id: string,
    key: string,
    body: z.infer<typeof confirm>,
  ) {
    return this.#request(
      published,
      'job-drafts/' + z.uuid().parse(id) + '/publish',
      session,
      202,
      'POST',
      confirm.parse(body),
      key,
    )
  }
  operation(session: string, id: string) {
    return this.#request(
      operation,
      'job-commands/' + z.uuid().parse(id),
      session,
      200,
    )
  }
}
