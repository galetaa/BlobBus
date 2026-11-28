import {
  leaseRef,
  ReaderClient,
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
  ) {
    super(code)
  }
}

export interface ConsumerStoreAdapter {
  readonly subscriptionId: string
  apply(input: unknown): Promise<'APPLIED' | 'DUPLICATE'>
  pending(limit: number): (AckIntent & { id: number })[]
  settle(id: number, state: 'ACKNOWLEDGED' | 'STALE'): void
  defer(id: number): void
}

export async function flushAcks(
  store: ConsumerStoreAdapter,
  reader: ReaderClient,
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
      await reader.acknowledge(intent, signal)
      store.settle(intent.id, 'ACKNOWLEDGED')
      acknowledged++
    } catch (error) {
      if (error instanceof ReaderFailure && error.code === 'LEASE_STALE') {
        store.settle(intent.id, 'STALE')
        stale++
      } else if (
        error instanceof ReaderFailure &&
        (error.retryable || error.code === 'DELIVERY_BLOCKED')
      ) {
        store.defer(intent.id)
        pending++
      } else throw error
    }
  }
  return { acknowledged, stale, pending }
}

export async function consumeOnce(
  store: ConsumerStoreAdapter,
  reader: ReaderClient,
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
        const outcome = await store.apply(input)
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
