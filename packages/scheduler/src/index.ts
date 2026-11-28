import {
  checkInitial,
  checkSuccessor,
  compareHeads,
  minimumMarginal,
  type QueueHead,
} from './head.js'
export {
  checkInitial,
  checkSuccessor,
  compareHeads,
  minimumMarginal,
  type QueueHead,
} from './head.js'
export * from './weighted.js'
import {
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  MAX_RECORDS,
  uint64,
  address,
  bytes32,
  type Bytes32,
} from '@blobbus/protocol'

export interface PrefixPlan {
  eventIds: Bytes32[]
  encodedBytes: number
  headsExamined: number
  capacityDeferred: number
}

// The caller supplies only the immediate successor of a selected head. A replay
// reads it from the recorded snapshot; the live publisher uses the same SQL snapshot.
export function* selectFifo(
  initial: readonly QueueHead[],
  nowMs: number,
  guardMs = 2000,
): Generator<QueueHead, PrefixPlan, QueueHead | undefined> {
  checkInitial(initial, nowMs, guardMs)
  const pending = [...initial]
  const eventIds: Bytes32[] = []
  let bytes = BATCH_OVERHEAD_BYTES,
    headsExamined = pending.length,
    capacityDeferred = 0
  while (pending.length && eventIds.length < MAX_RECORDS) {
    pending.sort((a, b) => compareHeads(a, b, nowMs + guardMs))
    const head = pending.shift()!
    if (bytes + head.marginalBytes > MAX_BATCH_BYTES) {
      capacityDeferred++
      continue
    }
    eventIds.push(head.eventId)
    bytes += head.marginalBytes
    if (
      eventIds.length === MAX_RECORDS ||
      bytes + minimumMarginal > MAX_BATCH_BYTES
    )
      break
    const next = yield head
    if (next) {
      checkSuccessor(head, next)
      pending.push(next)
      headsExamined++
    }
  }
  return {
    eventIds,
    encodedBytes: eventIds.length ? bytes : 0,
    headsExamined,
    capacityDeferred,
  }
}

type StoredHead = Omit<QueueHead, 'sequence'> & { sequence: string | bigint }
export interface FifoSnapshot {
  nowMs: number
  guardMs: number
  initial: readonly StoredHead[]
  successors: readonly StoredHead[]
}

// Journal entries encode uint64 as decimal strings. No RPC or database read is
// necessary to reproduce the selection at the recorded time.
export function replayFifo(snapshot: FifoSnapshot): PrefixPlan {
  if (snapshot.successors.length > MAX_RECORDS || snapshot.initial.length > 256)
    throw new Error('INVALID_QUEUE_SNAPSHOT')
  const normalize = (r: StoredHead): QueueHead => ({
    ...r,
    sequence: BigInt(uint64(String(r.sequence))),
    laneId: bytes32(r.laneId),
    eventId: bytes32(r.eventId),
    producer: address(r.producer),
    previousEventId: bytes32(r.previousEventId),
  })
  const successors = new Map(
    snapshot.successors.map((row) => [row.previousEventId, normalize(row)]),
  )
  if (successors.size !== snapshot.successors.length)
    throw new Error('INVALID_QUEUE_PREFIX')
  const selection = selectFifo(
    snapshot.initial.map(normalize),
    snapshot.nowMs,
    snapshot.guardMs,
  )
  let step = selection.next()
  while (!step.done) {
    const id = step.value.eventId
    const following = successors.get(id)
    successors.delete(id)
    step = selection.next(following)
  }
  if (successors.size) throw new Error('INVALID_QUEUE_PREFIX')
  return step.value
}
export * from './predictor.js'
