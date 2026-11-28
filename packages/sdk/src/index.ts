import {
  checkpointReceipt,
  signedCheckpoint,
  verifyCheckpoint,
} from '@blobbus/config/checkpoint'
import { clientApiKey } from '@blobbus/config/api-key'
import { readJson, BodyReadFailure, serviceOrigin } from './transport.js'
import { z } from 'zod'
import {
  verifyEnvelope,
  publishEventSchema,
  type ApplicationManifest,
  type PublishEventRequest,
} from '@blobbus/config'
import { bytes32, uint64, hashEvent, deriveLaneId } from '@blobbus/protocol'

const receipt = z.object({
  eventId: z.string().transform(bytes32),
  laneId: z.string().transform(bytes32),
  sequence: z.string().transform(uint64),
  result: z.enum(['ACCEPTED', 'DUPLICATE']),
  acceptedAt: z.iso.datetime(),
  deadlineAt: z.iso.datetime(),
  policyVersion: z.number().int().positive(),
  admissionState: z.enum([
    'QUEUED',
    'RESERVED',
    'DISPATCHED',
    'SETTLED',
    'BLOCKED',
  ]),
  statusUrl: z.string(),
  conflictId: z.uuid().optional(),
  requestId: z.string().min(1).max(128),
})
// The producer reads publisher observations without elevating them to local confirmation.
const publisherStatus = z.object({
  eventId: z.string().transform(bytes32),
  laneId: z.string().transform(bytes32),
  metadata: publishEventSchema.omit({
    payload: true,
    signature: true,
    expectedEventId: true,
  }),
  payloadHash: z.string().transform(bytes32),
  verification: z.enum(['UNVERIFIED', 'VALID', 'INVALID', 'CONFLICT']),
  validationRevision: z.string().transform(uint64),
  admissionState: receipt.shape.admissionState.optional(),
  acceptedAt: z.iso.datetime().optional(),
  deadlineAt: z.iso.datetime().optional(),
  deadlineExceeded: z.boolean().optional(),
  blockingReasons: z.array(z.string().max(64)).max(32),
  conflictId: z.uuid().optional(),
})
const remoteError = z.object({
  error: z.object({
    code: z.string().regex(/^[A-Z_]{1,64}$/),
    requestId: z.string().max(128),
    retryable: z.boolean(),
  }),
})
export class SubmissionFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly retryAfterMs = 0,
    readonly requestId?: string,
  ) {
    super(code)
  }
}
export function retryDelay(
  failures: number,
  retryAfterMs: number,
  random: () => number = Math.random,
): number {
  const bound = Math.min(60000, 1000 * 2 ** Math.max(0, Math.min(6, failures)))
  return Math.max(retryAfterMs, Math.floor(random() * bound))
}
export class PublisherClient {
  readonly #origin: string
  readonly #bearer: string
  #halted = false
  constructor(
    origin: string,
    bearer: string,
    readonly manifest: ApplicationManifest,
    readonly timeoutMs = 10000,
    readonly transport: typeof fetch = fetch,
  ) {
    this.#origin = serviceOrigin(origin, bearer, timeoutMs)
    this.#bearer = clientApiKey(bearer)
  }
  private async request(path: string, init: RequestInit, signal?: AbortSignal) {
    if (this.#halted)
      throw new SubmissionFailure('PUBLISHER_ROUTE_HALTED', false)
    signal?.throwIfAborted()
    const timeout = AbortSignal.timeout(this.timeoutMs)
    let response: Response, body: unknown
    try {
      response = await this.transport(this.#origin + path, {
        ...init,
        headers: { ...init.headers, authorization: 'Bearer ' + this.#bearer },
        redirect: 'manual',
        signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
      })
      if (response.status >= 300 && response.status < 400)
        throw new SubmissionFailure('PUBLISHER_REDIRECT_REJECTED', false)
      try {
        body = await readJson(response, 131072)
      } catch (error) {
        if (error instanceof BodyReadFailure)
          throw new SubmissionFailure('OUTCOME_UNKNOWN', true)
        if (response.ok)
          throw new SubmissionFailure('INVALID_PUBLISHER_RESPONSE', false)
        body = null
      }
    } catch (error) {
      if (error instanceof SubmissionFailure) throw error
      signal?.throwIfAborted()
      throw new SubmissionFailure('OUTCOME_UNKNOWN', true)
    }
    if (!response.ok) {
      const error = remoteError.safeParse(body)
      const retryable =
        ([429, 500, 503].includes(response.status) &&
          error.data?.error.retryable !== false) ||
        (response.status === 409 &&
          error.data?.error.code === 'PREDECESSOR_UNKNOWN')
      const header = response.headers.get('retry-after')
      const retry =
        header && /^[0-9]+$/.test(header) ? Number(header) * 1000 : 0
      if (!Number.isSafeInteger(retry))
        throw new SubmissionFailure('INVALID_RETRY_AFTER', false)
      throw new SubmissionFailure(
        error.data?.error.code ?? 'PUBLISHER_HTTP_ERROR',
        retryable,
        retry,
        error.data?.error.requestId,
      )
    }
    return { status: response.status, body }
  }
  async submitCheckpoint(input: unknown, signal?: AbortSignal) {
    const cp = signedCheckpoint.parse(input),
      id = await verifyCheckpoint(cp, this.manifest)
    await this.preflight(signal)
    const reply = await this.request(
      '/v1/checkpoints',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': id },
        body: JSON.stringify(cp),
      },
      signal,
    )
    const result = checkpointReceipt.safeParse(reply.body)
    if (
      !result.success ||
      result.data.checkpointId !== id ||
      result.data.statusUrl !== '/v1/checkpoints/' + id ||
      reply.status !== (result.data.result === 'ACCEPTED' ? 202 : 200)
    )
      throw new SubmissionFailure('INVALID_PUBLISHER_RESPONSE', false)
    return result.data
  }
  async preflight(signal?: AbortSignal) {
    const { body } = await this.request(
      '/v1/protocol',
      { method: 'GET' },
      signal,
    )
    const info = z
      .object({
        chainId: z.string(),
        registry: z.string(),
        protocolVersion: z.literal(1),
        codecVersion: z.literal(1),
        supportedPublicationShape: z.literal('DIRECT_REGISTRY_CALL'),
        apps: z.array(
          z.object({ appId: z.string(), manifestDigest: z.string() }),
        ),
      })
      .safeParse(body)
    if (
      !info.success ||
      info.data.chainId !== String(this.manifest.domain.chainId) ||
      info.data.registry !== this.manifest.domain.verifyingContract ||
      !info.data.apps.some(
        (a) =>
          a.appId === this.manifest.appId &&
          a.manifestDigest === this.manifest.digest,
      )
    ) {
      this.#halted = true
      throw new SubmissionFailure('DOMAIN_MISMATCH', false)
    }
  }
  async getStatus(eventId: string, signal?: AbortSignal) {
    const id = bytes32(eventId)
    await this.preflight(signal)
    const { body, status } = await this.request(
      '/v1/events/' + id,
      { method: 'GET' },
      signal,
    )
    try {
      const view = publisherStatus.parse(body)
      const m = view.metadata
      const fields = {
        ...m,
        producerEpoch: BigInt(m.producerEpoch),
        sequence: BigInt(m.sequence),
        createdAtMs: BigInt(m.createdAtMs),
        payloadHash: view.payloadHash,
      }
      if (
        status !== 200 ||
        m.chainId !== String(this.manifest.domain.chainId) ||
        m.registry !== this.manifest.domain.verifyingContract ||
        m.appId !== this.manifest.appId ||
        view.eventId !== id ||
        hashEvent(this.manifest.domain, fields) !== id ||
        deriveLaneId(this.manifest.domain, fields) !== view.laneId
      )
        throw new Error('Status identity mismatch')
      return view
    } catch {
      this.#halted = true
      throw new SubmissionFailure('INVALID_PUBLISHER_STATUS', false)
    }
  }
  async submit(envelope: PublishEventRequest, signal?: AbortSignal) {
    const snapshot = Object.freeze({ ...envelope })
    const verified = await verifyEnvelope(snapshot, this.manifest)
    if (!verified.valid) throw new SubmissionFailure(verified.reason, false)
    // Snapshot before the first network operation so caller mutations cannot alter the body after validation.
    const id = verified.event.eventId
    await this.preflight(signal)
    const { status, body } = await this.request(
      '/v1/events',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'idempotency-key': id },
        body: JSON.stringify({ ...snapshot, expectedEventId: id }),
      },
      signal,
    )
    let parsed
    try {
      parsed = receipt.safeParse(body)
    } catch {
      this.#halted = true
      throw new SubmissionFailure('INVALID_ADMISSION_RECEIPT', false)
    }
    if (
      !parsed.success ||
      !(
        (status === 202 && parsed.data.result === 'ACCEPTED') ||
        (status === 200 && parsed.data.result === 'DUPLICATE')
      ) ||
      parsed.data.eventId !== id ||
      parsed.data.laneId !== verified.event.laneId ||
      parsed.data.sequence !== snapshot.sequence ||
      parsed.data.statusUrl !== '/v1/events/' + id ||
      Date.parse(parsed.data.deadlineAt) < Date.parse(parsed.data.acceptedAt)
    ) {
      this.#halted = true
      throw new SubmissionFailure('INVALID_ADMISSION_RECEIPT', false)
    }
    return parsed.data
  }
}

export * from './deliveries.js'
export * from './consumer.js'
