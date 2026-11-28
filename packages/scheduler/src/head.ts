import {
  BATCH_OVERHEAD_BYTES,
  MAX_PAYLOAD_BYTES,
  encodedBatchSize,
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
export const minimumMarginal = encodedBatchSize([0]) - batchOverhead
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

export function checkInitial(
  initial: readonly QueueHead[],
  nowMs: number,
  guardMs: number,
) {
  if (
    initial.length > 256 ||
    new Set(initial.map((h) => h.laneId)).size !== initial.length ||
    !Number.isSafeInteger(nowMs) ||
    !Number.isSafeInteger(guardMs) ||
    guardMs < 0 ||
    !Number.isSafeInteger(nowMs + guardMs)
  )
    throw new Error('INVALID_QUEUE_SNAPSHOT')
  for (const head of initial) checkHead(head)
}

export function checkSuccessor(head: QueueHead, next: QueueHead) {
  checkHead(next)
  if (
    next.laneId !== head.laneId ||
    next.producer !== head.producer ||
    next.sequence !== head.sequence + 1n ||
    next.previousEventId !== head.eventId ||
    next.effectiveDeadlineMs < head.effectiveDeadlineMs
  )
    throw new Error('INVALID_QUEUE_PREFIX')
}
