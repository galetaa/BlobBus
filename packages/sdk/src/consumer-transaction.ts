import type { ApplicationManifest } from '@blobbus/config'
import {
  ApplyFailure,
  consumeOnce,
  type ConsumerAckStore,
  type DeliveryReader,
} from './consumer.js'
import { verifyDelivery, type CheckedDelivery } from './deliveries.js'

export type ConsumerEvent = Readonly<
  CheckedDelivery['item']['event'] & {
    eventId: string
    laneId: string
  }
>
export interface HandlerTransaction<Business> {
  readonly business: Business
  readonly subscriptionId: string
  enqueueExternalEffect(effect: {
    kind: string
    body: string
  }): void | Promise<void>
}
export type BusinessHandler<Business> = (
  event: ConsumerEvent,
  tx: HandlerTransaction<Business>,
) => void | Promise<void>

export type InboxDecision =
  | { state: 'BLOCKED_CONFLICT' | 'BLOCKED_GAP' }
  | { state: 'NEW' | 'DUPLICATE'; commitId: string }

type Awaitable<T> = T | Promise<T>

export interface ConsumerTransaction<Business>
  extends HandlerTransaction<Business> {
  stage(handlerVersion: string): Awaitable<InboxDecision>
  advanceCursor(): Awaitable<void>
  enqueueAck(commitId: string): Awaitable<void>
}

export interface TransactionalInbox<Business> {
  readonly subscriptionId: string
  withTransaction<T>(
    delivery: CheckedDelivery,
    fn: (tx: ConsumerTransaction<Business>) => Promise<T>,
  ): Promise<T>
}

export async function applyDelivery<Business>(
  input: unknown,
  manifest: ApplicationManifest,
  store: TransactionalInbox<Business>,
  handlerVersion: string,
  handler: BusinessHandler<Business>,
): Promise<'APPLIED' | 'DUPLICATE'> {
  if (
    typeof handlerVersion !== 'string' ||
    !handlerVersion.length ||
    handlerVersion.length > 128
  )
    throw new Error('INVALID_HANDLER_VERSION')
  let delivery: CheckedDelivery
  try {
    delivery = await verifyDelivery(input, store.subscriptionId, manifest)
  } catch {
    throw new ApplyFailure('VALIDATION_FAILED', 'DELIVERY_VALIDATION_FAILED')
  }
  const { item } = delivery
  const result = await store.withTransaction(delivery, async (tx) => {
    const decision = await tx.stage(handlerVersion)
    if (!('commitId' in decision)) return decision.state
    if (decision.state === 'NEW') {
      const event = Object.freeze({
        ...item.event,
        eventId: item.eventId,
        laneId: item.laneId,
      })
      try {
        await handler(event, {
          business: tx.business,
          subscriptionId: store.subscriptionId,
          enqueueExternalEffect: (effect) => tx.enqueueExternalEffect(effect),
        })
      } catch (cause) {
        if (cause instanceof ApplyFailure) throw cause
        throw new ApplyFailure(
          'TRANSIENT_HANDLER_ERROR',
          'BUSINESS_HANDLER_FAILED',
          { cause },
        )
      }
      await tx.advanceCursor()
    }
    await tx.enqueueAck(decision.commitId)
    return decision.state === 'NEW' ? 'APPLIED' : 'DUPLICATE'
  })
  // Blocking evidence must survive commit before the caller sends NACK.
  if (result === 'BLOCKED_CONFLICT' || result === 'BLOCKED_GAP')
    throw new ApplyFailure('VALIDATION_FAILED', result)
  return result
}

export interface ConsumerRunnerOptions<Business> {
  subscriptionId: string
  consumerId: string
  store: TransactionalInbox<Business> & ConsumerAckStore
  manifest: ApplicationManifest
  reader: DeliveryReader
  handlerVersion: string
  handler: BusinessHandler<Business>
  maxParallelLanes: number
  signal?: AbortSignal
}

export class ConsumerRunner<Business> {
  readonly #options: Readonly<ConsumerRunnerOptions<Business>>
  #tick?: ReturnType<typeof consumeOnce> | undefined

  constructor(options: ConsumerRunnerOptions<Business>) {
    if (
      options.subscriptionId !== options.store.subscriptionId ||
      options.subscriptionId !== options.reader.subscriptionId
    )
      throw new Error('SUBSCRIPTION_MISMATCH')
    this.#options = Object.freeze({ ...options })
  }

  tick(waitMs = 0): ReturnType<typeof consumeOnce> {
    if (this.#tick) return this.#tick
    const {
      store,
      manifest,
      handler,
      handlerVersion,
      reader,
      consumerId,
      maxParallelLanes,
      signal,
    } = this.#options
    const adapter = {
      subscriptionId: store.subscriptionId,
      pending: store.pending.bind(store),
      settle: store.settle.bind(store),
      defer: store.defer.bind(store),
      apply: (input: unknown) =>
        applyDelivery(input, manifest, store, handlerVersion, handler),
    }
    this.#tick = consumeOnce(
      adapter,
      reader,
      consumerId,
      maxParallelLanes,
      waitMs,
      signal,
    ).finally(() => {
      this.#tick = undefined
    })
    return this.#tick
  }
}
