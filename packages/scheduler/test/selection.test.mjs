import test from 'node:test'
import assert from 'node:assert/strict'
import { selectFifo } from '../dist/index.js'
import { encodedBatchSize } from '@blobbus/protocol'

const hex = (n, bytes) =>
  '0x' +
  BigInt(n)
    .toString(16)
    .padStart(2 * bytes, '0')
function lane(producer, stream, deadlines, payload = 0) {
  return deadlines.map((deadline, i) => ({
    producer: hex(producer, 20),
    laneId: hex(stream, 32),
    sequence: BigInt(i + 1),
    eventId: hex(stream * 1000 + i + 1, 32),
    previousEventId: hex(i ? stream * 1000 + i : 0, 32),
    acceptedAtMs: 100,
    effectiveDeadlineMs: Math.min(...deadlines.slice(i)),
    marginalBytes: encodedBatchSize([payload]) - 224,
  }))
}
function replay(lanes) {
  const selection = selectFifo(
    lanes.map((l) => l[0]),
    100,
  )
  let step = selection.next()
  while (!step.done) {
    const head = step.value
    step = selection.next(
      lanes.find((l) => l[0].laneId === head.laneId)[Number(head.sequence)],
    )
  }
  return step.value
}
test('eligible prefix inherits urgent deadline and releases its ordinary successor back to FIFO', () => {
  const urgent = lane(2, 10, [9500, 2000, 9500])
  const other = lane(1, 20, [9000])
  const result = replay([urgent, other])
  assert.deepEqual(result, replay([other, urgent]))
  assert.deepEqual(
    result.eventIds,
    [urgent[0], urgent[1], other[0], urgent[2]].map((x) => x.eventId),
  )
  assert.equal(result.encodedBytes, encodedBatchSize([0, 0, 0, 0]))
})
test('a blocked large head leaves remaining capacity for another lane; never bypass it', () => {
  const large = lane(1, 1, Array(25).fill(1500), 8192),
    small = lane(2, 2, [7000], 0)
  const plan = replay([large, small])
  assert.equal(plan.eventIds.length, 15)
  assert.deepEqual(
    plan.eventIds,
    [...large.slice(0, 14), small[0]].map((x) => x.eventId),
  )
  assert.equal(
    plan.encodedBytes,
    encodedBatchSize([...Array(14).fill(8192), 0]),
  )
  assert.equal(plan.capacityDeferred, 1)
})
test('reject broken successor, duplicate head lane and malformed codec size', () => {
  const [one, two] = lane(3, 1, [3000, 4000])
  const iter = selectFifo([one], 100)
  iter.next()
  assert.throws(
    () => iter.next({ ...two, previousEventId: hex(99, 32) }),
    /INVALID_QUEUE_PREFIX/,
  )
  assert.throws(
    () => selectFifo([one, one], 100).next(),
    /INVALID_QUEUE_SNAPSHOT/,
  )
  assert.throws(
    () => selectFifo([{ ...one, marginalBytes: 545 }], 100).next(),
    /INVALID_QUEUE_HEAD/,
  )
  assert.deepEqual(replay([]), {
    eventIds: [],
    encodedBytes: 0,
    headsExamined: 0,
    capacityDeferred: 0,
  })
})
