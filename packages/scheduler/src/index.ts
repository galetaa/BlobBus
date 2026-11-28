import {
  BATCH_OVERHEAD_BYTES,
  MAX_BATCH_BYTES,
  MAX_PAYLOAD_BYTES,
  MAX_RECORDS,
  encodedBatchSize,
  uint64,
  address,
  bytes32,
  type Bytes32,
  type Address,
} from '@blobbus/protocol'

export interface QueueHead {
  readonly eventId: Bytes32
  readonly producer: Address
  readonly laneId: Bytes32
  readonly sequence: bigint
  readonly previousEventId: Bytes32
  readonly effectiveDeadlineMs: number
  readonly acceptedAtMs: number
  readonly marginalBytes: number
}
const batchOverhead = BATCH_OVERHEAD_BYTES
const minimumMarginal = encodedBatchSize([0]) - batchOverhead
const maximumMarginal = encodedBatchSize([MAX_PAYLOAD_BYTES]) - batchOverhead
const compare = <T extends number | string | bigint>(a: T, b: T) =>
  a < b ? -1 : a > b ? 1 : 0

export function compareHeads(a: QueueHead, b: QueueHead, guardUntilMs: number) {
  const deadline = (head: QueueHead) =>
    head.effectiveDeadlineMs <= guardUntilMs
      ? head.effectiveDeadlineMs
      : Infinity
  return (
    compare(deadline(a), deadline(b)) ||
    compare(a.acceptedAtMs, b.acceptedAtMs) ||
    compare(a.producer, b.producer) ||
    compare(a.laneId, b.laneId) ||
    compare(a.sequence, b.sequence) ||
    compare(a.eventId, b.eventId)
  )
}

function checkHead(h: QueueHead) {
  if (
    !Number.isSafeInteger(h.marginalBytes) ||
    h.marginalBytes < minimumMarginal ||
    h.marginalBytes > maximumMarginal ||
    (h.marginalBytes - minimumMarginal) % 32 !== 0 ||
    !Number.isSafeInteger(h.acceptedAtMs) ||
    !Number.isSafeInteger(h.effectiveDeadlineMs) ||
    h.sequence < 1n
  )
    throw new Error('INVALID_QUEUE_HEAD')
}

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
  if (
    initial.length > 256 ||
    new Set(initial.map((h) => h.laneId)).size !== initial.length ||
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(guardMs) ||
    guardMs < 0 ||
    !Number.isSafeInteger(nowMs + guardMs)
  )
    throw new Error('INVALID_QUEUE_SNAPSHOT')
  const pending = [...initial]
  for (const head of pending) checkHead(head)
  const eventIds: Bytes32[] = []
  let bytes = batchOverhead,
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
      checkHead(next)
      if (
        next.laneId !== head.laneId ||
        next.producer !== head.producer ||
        next.sequence !== head.sequence + 1n ||
        next.previousEventId !== head.eventId ||
        next.effectiveDeadlineMs < head.effectiveDeadlineMs
      )
        throw new Error('INVALID_QUEUE_PREFIX')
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
