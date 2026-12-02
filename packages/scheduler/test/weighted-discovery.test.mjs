import assert from 'node:assert/strict'
import test from 'node:test'
import { selectWeighted, replayWeighted } from '../dist/index.js'

const hex = (n, bytes) => '0x' + BigInt(n).toString(16).padStart(bytes * 2, '0')
function run(split, seed) {
  const lanes = new Map(), unseen = new Map()
  const accounts = Array.from({ length: 3 }, (_, p) => ({
    producer: hex(p + 1, 20), weight: 1 + (seed * (p + 2)) % 8,
    deficit: (seed * 157 * (p + 1)) % 8192,
    lastCreditedRound: 0n, lastLane: null,
  }))
  function head(lane, sequence) {
    return { producer: lane.producer, laneId: lane.id, sequence: BigInt(sequence),
      eventId: hex(lane.number * 1000000 + sequence, 32),
      previousEventId: hex(sequence === 1 ? 0 : lane.number * 1000000 + sequence - 1, 32),
      acceptedAtMs: 100, effectiveDeadlineMs: 9000, marginalBytes: lane.bytes }
  }
  for (const [p, account] of accounts.entries()) {
    const count = p === seed % 3 ? split : 1, queue = []
    for (let stream = 0; stream < count; stream++) {
      const number = (p + 1) * 1024 + stream
      const lane = { number, id: hex(number, 32), producer: account.producer,
        bytes: 544 + 32 * ((seed * 13 + p * 17) % 257),
        length: Math.floor(512 / count) + Number(stream < 512 % count) }
      lanes.set(lane.id, lane)
      queue.push(head(lane, 1))
    }
    unseen.set(account.producer, queue)
  }
  const initial = [...unseen.values()].map((queue) => queue.shift())
  const snapshot = { initial, successors: [], discovered: [], nowMs: 100,
    guardMs: 2000, visitLimit: seed % 3 === 0 ? 2 + seed : 4096,
    base: { round: 1n, cursor: accounts[seed % 3].producer, accounts } }
  const selection = selectWeighted(initial, snapshot.base, snapshot)
  let step = selection.next()
  while (!step.done) {
    const selected = step.value, lane = lanes.get(selected.laneId)
    const sequence = Number(selected.sequence) + 1
    const successor = sequence <= lane.length ? head(lane, sequence) : undefined
    const discovered = unseen.get(selected.producer).shift()
    if (successor) snapshot.successors.push(successor)
    if (discovered) snapshot.discovered.push({ afterEventId: selected.eventId, head: discovered })
    step = selection.next({ successor, discovered })
  }
  const result = step.value
  assert.deepEqual(replayWeighted(snapshot), result)
  assert(result.headsExamined <= 1024)
  return {
    service: result.service.map(({ producer, bytes, source, selectionMode }) =>
      [producer, bytes, source, selectionMode]), earned: result.earned,
    accounts: result.state.accounts.map(({ producer, weight, deficit, lastCreditedRound }) =>
      ({ producer, weight, deficit, lastCreditedRound })),
    round: result.state.round, cursor: result.state.cursor, encodedBytes: result.encodedBytes,
  }
}

test('bounded lane disclosure preserves producer service and credit conservation under 48 stream splits', () => {
  for (let seed = 0; seed < 8; seed++)
    for (const streams of [2, 3, 17, 129, 256, 512])
      assert.deepEqual(run(streams, seed), run(1, seed), `seed=${seed}, streams=${streams}`)
})

test('discovery rejects duplicate lanes, a foreign producer and a noncontiguous successor', () => {
  const head = { producer: hex(1, 20), laneId: hex(1, 32), sequence: 1n,
    eventId: hex(10, 32), previousEventId: hex(0, 32), acceptedAtMs: 100,
    effectiveDeadlineMs: 9000, marginalBytes: 800 }
  const start = () => {
    const selection = selectWeighted([head], { round: 0n, cursor: null, accounts: [] }, { nowMs: 100 })
    assert.equal(selection.next().value.eventId, head.eventId)
    return selection
  }
  assert.throws(() => start().next({ discovered: head }), /INVALID_QUEUE_DISCOVERY/)
  assert.throws(() => start().next({ discovered: { ...head, laneId: hex(2, 32),
    producer: hex(2, 20) } }), /INVALID_QUEUE_DISCOVERY/)
  assert.throws(() => start().next({ successor: { ...head, sequence: 3n } }), /INVALID_QUEUE_PREFIX/)
})

test('an unfinished producer page cannot create a local DRR round and EDF still progresses', () => {
  const normal = { producer: hex(1, 20), laneId: hex(1, 32), sequence: 1n,
    eventId: hex(10, 32), previousEventId: hex(0, 32), acceptedAtMs: 100,
    effectiveDeadlineMs: 9000, marginalBytes: 8736 }
  const urgent = { ...normal, producer: hex(3, 20), laneId: hex(3, 32),
    eventId: hex(30, 32), effectiveDeadlineMs: 1500, marginalBytes: 544 }
  const selection = selectWeighted([normal, urgent], { round: 0n, cursor: null, accounts: [] },
    { nowMs: 100, producerContinuation: hex(2, 20) })
  const first = selection.next()
  assert.equal(first.done, false)
  assert.equal(first.value.eventId, urgent.eventId)
  const finished = selection.next()
  assert.equal(finished.done, true)
  assert.equal(finished.value.producerPageExhausted, true)
  assert.equal(finished.value.state.round, 0n)
  assert.equal(finished.value.state.cursor, hex(2, 20))
  assert.deepEqual(finished.value.earned, [{ producer: hex(1, 20), bytes: 1024 }])
  assert.equal(finished.value.service[0].source, 'EDF')
  assert.equal(finished.value.service.length, 1)
})
