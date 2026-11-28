import {
  address,
  bytes32,
  BATCH_OVERHEAD_BYTES,
  encodedBatchSize,
  MAX_RECORDS,
  type Bytes32,
  type VerifiedRecord,
} from '@blobbus/protocol'
import type { QueueHead } from '@blobbus/scheduler'
import type { SimEvent, Study } from './core-model.js'

interface Lane {
  tip: Bytes32
  sequence: bigint
  waiting: SimEvent[]
}
interface Bucket {
  value: number
  at: number
}
const zero = bytes32('0x' + '00'.repeat(32))
export class CoreQueue {
  readonly events = new Map<string, SimEvent>()
  readonly material = new Map<Bytes32, VerifiedRecord>()
  private readonly lanes = new Map<Bytes32, Lane>()
  private readonly actors = new Map<string, { used: number; tokens: Bucket }>()
  private readonly global: Bucket
  used = 0
  constructor(private readonly plan: Study) {
    this.global = { value: plan.resources.globalUrgentBurstBytes * 1000, at: 0 }
  }
  offer(record: VerifiedRecord, at: number) {
    const r = record.record,
      payloadBytes = (r.payload.length - 2) / 2
    if (this.events.has(record.eventId)) throw Error('DUPLICATE_CORE_OFFER')
    const event: SimEvent = {
      id: record.eventId,
      producer: address(r.producer),
      lane: record.laneId,
      sequence: r.sequence,
      parent: bytes32(r.previousEventId),
      serviceClass: r.serviceClass,
      payloadBytes,
      marginalBytes: encodedBatchSize([payloadBytes]) - BATCH_OVERHEAD_BYTES,
      offered: at,
      cohort: at < this.plan.timeline.warmup ? 'warmup' : 'steady',
      accepted: null,
      deadline: null,
      rpc: null,
      included: null,
      finalized: null,
      retries: 0,
      lastRefusal: null,
    }
    this.events.set(event.id, event)
    this.material.set(event.id, record)
    return event
  }
  admit(e: SimEvent, at: number) {
    const r = this.plan.resources
    let lane = this.lanes.get(e.lane)
    if (!lane) {
      lane = { tip: zero, sequence: 0n, waiting: [] }
      this.lanes.set(e.lane, lane)
    }
    let actor = this.actors.get(e.producer)
    if (!actor) {
      actor = {
        used: 0,
        tokens: { value: r.producerUrgentBurstBytes * 1000, at },
      }
      this.actors.set(e.producer, actor)
    }
    if (e.sequence !== lane.sequence + 1n || e.parent !== lane.tip)
      return 'PREDECESSOR_UNKNOWN'
    if (this.used >= r.queueCap) return 'GLOBAL_BACKLOG_FULL'
    if (actor.used >= r.producerCap) return 'PRODUCER_BACKLOG_FULL'
    if (e.serviceClass === 1) {
      function refill(bucket: Bucket, rate: number, burst: number) {
        bucket.value = Math.min(
          burst * 1000,
          bucket.value + (at - bucket.at) * rate,
        )
        bucket.at = at
      }
      refill(this.global, r.globalUrgentRateBytesPerS, r.globalUrgentBurstBytes)
      refill(
        actor.tokens,
        r.producerUrgentRateBytesPerS,
        r.producerUrgentBurstBytes,
      )
      const cost = e.marginalBytes * 1000
      if (cost > this.global.value || cost > actor.tokens.value)
        return 'URGENT_QUOTA_EXCEEDED'
      this.global.value -= cost
      actor.tokens.value -= cost
    }
    lane.tip = e.id
    lane.sequence = e.sequence
    lane.waiting.push(e)
    actor.used++
    this.used++
    e.accepted = at
    e.deadline = at + r.deadlineMs[e.serviceClass - 1]!
    return null
  }
  prefixes(): QueueHead[][] {
    const result: QueueHead[][] = []
    for (const lane of this.lanes.values()) {
      if (!lane.waiting.length) continue
      const prefix: QueueHead[] = []
      let deadline = Infinity
      for (let i = lane.waiting.length - 1; i >= 0; i--) {
        const e = lane.waiting[i]!
        deadline = Math.min(deadline, e.deadline!)
        if (i < MAX_RECORDS)
          prefix[i] = {
            producer: address(e.producer),
            eventId: e.id,
            previousEventId: bytes32(e.parent),
            sequence: e.sequence,
            laneId: e.lane,
            effectiveDeadlineMs: deadline,
            acceptedAtMs: e.accepted!,
            marginalBytes: e.marginalBytes,
          }
      }
      result.push(prefix)
    }
    return result
  }
  reserve(records: readonly QueueHead[]) {
    const counts = new Map<Bytes32, number>()
    for (const h of records) {
      const offset = counts.get(h.laneId) ?? 0
      if (this.lanes.get(h.laneId)?.waiting[offset]?.id !== h.eventId)
        throw Error('INELIGIBLE_PREFIX')
      counts.set(h.laneId, offset + 1)
      this.material.delete(h.eventId)
    }
    for (const [lane, n] of counts) this.lanes.get(lane)!.waiting.splice(0, n)
  }
  settle(e: SimEvent, at: number) {
    if (e.finalized !== null) throw Error('DOUBLE_FINALITY')
    e.finalized = at
    this.used--
    this.actors.get(e.producer)!.used--
  }
}
