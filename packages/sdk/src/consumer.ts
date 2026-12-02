import { childSpan } from '@blobbus/observability/tracing'
import {
  leaseRef,
  type ReaderClient,
  ReaderFailure,
  type AckIntent,
} from './deliveries.js'
import { z } from 'zod'
export class ApplyFailure extends Error {
  constructor(
    readonly reason:
      | 'VALIDATION_FAILED'
      | 'LOCAL_STORAGE_ERROR'
      | 'TRANSIENT_HANDLER_ERROR',
    code: string,
    options?: ErrorOptions,
  ) {
    super(code, options)
  }
}

export type DeliveryReader = Pick<
  ReaderClient,
  'subscriptionId' | 'poll' | 'acknowledge' | 'nack'
>

export interface ConsumerAckStore {
  readonly subscriptionId: string
  pending(limit: number): (AckIntent & { id: number })[]
  settle(id: number, state: 'ACKNOWLEDGED' | 'STALE'): void | Promise<void>
  defer(id: number): void | Promise<void>
}

export interface ConsumerStoreAdapter extends ConsumerAckStore {
  apply(input: unknown): Promise<'APPLIED' | 'DUPLICATE'>
}

export async function flushAcks(
  store: ConsumerAckStore,
  reader: DeliveryReader,
  limit: number,
  signal?: AbortSignal,
) {
  if (reader.subscriptionId !== store.subscriptionId)
    throw new Error('SUBSCRIPTION_MISMATCH')
  let acknowledged = 0,
    stale = 0,
    pending = 0
  for (const intent of store.pending(limit)) {
    try {
      await childSpan('delivery.ack', { delivery_id: intent.deliveryId, event_id: intent.eventId }, async () => {
        await reader.acknowledge(intent, signal)
        await store.settle(intent.id, 'ACKNOWLEDGED')
      })
      acknowledged++
    } catch (error) {
      if (error instanceof ReaderFailure && error.code === 'LEASE_STALE') {
        await store.settle(intent.id, 'STALE')
        stale++
      } else if (
        error instanceof ReaderFailure &&
        (error.retryable || error.code === 'DELIVERY_BLOCKED')
      ) {
        await store.defer(intent.id)
        pending++
      } else throw error
    }
  }
  return { acknowledged, stale, pending }
}

export async function consumeOnce(
  store: ConsumerStoreAdapter,
  reader: DeliveryReader,
  consumerId: string,
  capacity: number,
  waitMs = 0,
  signal?: AbortSignal,
) {
  z.number().int().min(1).max(500).parse(capacity)
  const recovered = await flushAcks(store, reader, capacity, signal)
  const items = await reader.poll(consumerId, capacity, waitMs, signal)
  let applied = 0,
    duplicates = 0,
    rejected = 0
  const results = await Promise.allSettled(
    items.map(async (input) => {
      try {
        const identity = z.object({ deliveryId: z.uuid(), eventId: z.string().regex(/^0x[0-9a-f]{64}$/) }).safeParse(input)
        const outcome = await childSpan('delivery.commit', identity.success ? { delivery_id: identity.data.deliveryId, event_id: identity.data.eventId } : {}, () => store.apply(input))
        if (outcome === 'APPLIED') applied++
        else duplicates++
      } catch (error) {
        const ref = leaseRef.safeParse(input)
        if (!ref.success || ref.data.subscriptionId !== store.subscriptionId)
          throw new Error('INVALID_DELIVERY_IDENTITY')
        try {
          await reader.nack(
            ref.data,
            error instanceof ApplyFailure
              ? error.reason
              : 'LOCAL_STORAGE_ERROR',
            signal,
          )
        } catch (nackError) {
          if (
            !(
              nackError instanceof ReaderFailure &&
              nackError.code === 'LEASE_STALE'
            )
          )
            throw nackError
        }
        rejected++
      }
    }),
  )
  const sent = await flushAcks(store, reader, capacity, signal)
  for (const outcome of results)
    if (outcome.status === 'rejected') throw outcome.reason
  return {
    received: items.length,
    applied,
    duplicates,
    rejected,
    recovered,
    sent,
  }
}
