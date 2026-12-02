import { tracedFetch as fetch } from '@blobbus/observability/tracing'
import { clientApiKey } from '@blobbus/config/api-key'
import { z } from 'zod'
import { address, bytes32, uint64, hashPayload } from '@blobbus/protocol'
import {
  publishEventSchema,
  verifyEnvelope,
  type ApplicationManifest,
} from '@blobbus/config'
import { readJson, serviceOrigin } from './transport.js'

const hash = z.string().transform(bytes32),
  decimal = z.string().transform(uint64),
  time = z.iso.datetime()
export const leaseRef = z.object({
  subscriptionId: z.uuid(),
  deliveryId: z.uuid(),
  leaseToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
})
const occurrence = z.object({
  publicationId: z.uuid(),
  recordIndex: z.number().int().min(0).max(255),
  transport: z.enum(['BLOB', 'CALLDATA']),
  transactionHash: hash,
  blockHash: hash,
  blockNumber: decimal,
  logIndex: z.number().int().nonnegative(),
  chainState: z.literal('FINALIZED'),
  availability: z.literal('AVAILABLE'),
  publisher: z.string().transform(address),
  observedAt: time,
  finalizedAt: time.optional(),
  finalityAnchor: z
    .object({
      blockHash: hash,
      blockNumber: decimal,
      sourceId: z.string().min(1).max(256),
    })
    .optional(),
})
const delivery = leaseRef.extend({
  eventId: hash,
  laneId: hash,
  payloadHash: hash,
  event: publishEventSchema,
  replayGeneration: z.number().int().nonnegative(),
  attemptNumber: z.number().int().min(1).max(10),
  leaseExpiresAt: time,
  eligibility: z.object({
    verifiedAt: time,
    validationRevision: decimal,
    manifestVersion: z.number().int().positive(),
    occurrence,
  }),
})

export async function verifyDelivery(
  input: unknown,
  subscriptionId: string,
  manifest: ApplicationManifest,
) {
  const item = delivery.parse(input)
  const verified = await verifyEnvelope(item.event, manifest)
  if (
    !verified.valid ||
    item.subscriptionId !== subscriptionId ||
    item.eventId !== verified.event.eventId ||
    item.laneId !== verified.event.laneId ||
    item.eligibility.manifestVersion !== manifest.manifestVersion ||
    item.eligibility.validationRevision === '0' ||
    item.payloadHash !==
      hashPayload(Buffer.from(item.event.payload.slice(2), 'hex'))
  )
    throw new Error('DELIVERY_VALIDATION_FAILED')
  return { item, verified: verified.event }
}
export type CheckedDelivery = Awaited<ReturnType<typeof verifyDelivery>>
export type AckIntent = {
  deliveryId: string
  leaseToken: string
  localCommitId: string
  laneId: string
  sequence: string
  eventId: string
}
export class ReaderFailure extends Error {
  constructor(
    readonly code: string,
    readonly retryable: boolean,
    readonly requestId?: string,
  ) {
    super(code)
  }
}
export class ReaderClient {
  readonly #origin: string
  readonly #bearer: string
  constructor(
    origin: string,
    bearer: string,
    readonly subscriptionId: string,
    readonly timeoutMs = 10000,
    readonly transport: typeof fetch = fetch,
  ) {
    this.#origin = serviceOrigin(origin, bearer, timeoutMs)
    this.#bearer = clientApiKey(bearer)
    z.uuid().parse(subscriptionId)
  }
  private async post(
    path: string,
    body: unknown,
    limit: number,
    waitMs: number,
    signal?: AbortSignal,
  ) {
    const timeout = AbortSignal.timeout(this.timeoutMs + waitMs)
    let response: Response
    try {
      response = await this.transport(
        this.#origin +
          '/v1/subscriptions/' +
          this.subscriptionId +
          '/deliveries/' +
          path,
        {
          method: 'POST',
          headers: {
            authorization: 'Bearer ' + this.#bearer,
            'content-type': 'application/json',
          },
          redirect: 'manual',
          body: JSON.stringify(body),
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        },
      )
    } catch {
      signal?.throwIfAborted()
      throw new ReaderFailure('OUTCOME_UNKNOWN', true)
    }
    if (response.status >= 300 && response.status < 400)
      throw new ReaderFailure('READER_REDIRECT_REJECTED', false)
    let payload
    try {
      payload = await readJson(response, response.ok ? limit : 16384)
    } catch {
      throw new ReaderFailure('READER_RESPONSE_UNREADABLE', true)
    }
    if (response.status !== 200) {
      const result = z
        .object({
          error: z.object({
            code: z.string().regex(/^[A-Z_]{1,64}$/),
            requestId: z.string().max(128),
            retryable: z.boolean(),
          }),
        })
        .safeParse(payload)
      throw new ReaderFailure(
        result.data?.error.code ?? 'READER_HTTP_ERROR',
        [429, 500, 503].includes(response.status) &&
          result.data?.error.retryable !== false,
        result.data?.error.requestId,
      )
    }
    return payload
  }
  async poll(
    consumerId: string,
    limit: number,
    waitMs = 0,
    signal?: AbortSignal,
  ) {
    z.uuid().parse(consumerId)
    z.number().int().min(1).max(500).parse(limit)
    z.number().int().min(0).max(25000).parse(waitMs)
    const result = await this.post(
      'poll',
      { consumerId, limit, waitMs },
      4096 + limit * 24576,
      waitMs,
      signal,
    )
    return z
      .object({
        deliveries: z.array(z.unknown()).max(limit),
        serverTime: time,
        requestId: z.string().min(1).max(128),
      })
      .parse(result).deliveries
  }
  async acknowledge(intent: AckIntent, signal?: AbortSignal) {
    const result = await this.post(
      z.uuid().parse(intent.deliveryId) + '/ack',
      { leaseToken: intent.leaseToken, localCommitId: intent.localCommitId },
      8192,
      0,
      signal,
    )
    const ack = z
      .object({
        result: z.enum(['ACKNOWLEDGED', 'ALREADY_ACKNOWLEDGED']),
        deliveryId: z.uuid(),
        acknowledgedAt: time,
        laneCursor: z.object({
          laneId: hash,
          sequence: decimal,
          eventId: hash,
        }),
        requestId: z.string().max(128),
      })
      .parse(result)
    if (
      ack.deliveryId !== intent.deliveryId ||
      ack.laneCursor.laneId !== intent.laneId ||
      ack.laneCursor.sequence !== intent.sequence ||
      ack.laneCursor.eventId !== intent.eventId
    )
      throw new ReaderFailure('INVALID_ACK_RECEIPT', false)
    return ack
  }
  async nack(
    ref: z.infer<typeof leaseRef>,
    reasonCode:
      | 'VALIDATION_FAILED'
      | 'LOCAL_STORAGE_ERROR'
      | 'TRANSIENT_HANDLER_ERROR',
    signal?: AbortSignal,
  ) {
    if (ref.subscriptionId !== this.subscriptionId)
      throw new ReaderFailure('SUBSCRIPTION_MISMATCH', false)
    return z
      .object({
        state: z.enum(['RETRY', 'DLQ']),
        attemptNumber: z.number().int().min(1).max(10),
        nextAttemptAt: time.optional(),
        requestId: z.string().max(128),
      })
      .parse(
        await this.post(
          z.uuid().parse(ref.deliveryId) + '/nack',
          { leaseToken: ref.leaseToken, reasonCode },
          8192,
          0,
          signal,
        ),
      )
  }
}
