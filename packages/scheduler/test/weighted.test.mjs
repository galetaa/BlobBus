import test from 'node:test'
import assert from 'node:assert/strict'
import { selectWeighted } from '../dist/index.js'
import { encodedBatchSize } from '@blobbus/protocol'
const hex = (n, k) =>
  '0x' +
  BigInt(n)
    .toString(16)
    .padStart(2 * k, '0')
const empty = () => ({ round: 0n, cursor: null, accounts: [] })
function source(p, l, payload, deadline, from = 1) {
  const head = (i) => ({
    producer: hex(p, 20),
    laneId: hex(l, 32),
    sequence: BigInt(i),
    eventId: hex(l * 1000000 + i, 32),
    previousEventId: hex(i === 1 ? 0 : l * 1000000 + i - 1, 32),
    acceptedAtMs: 100,
    effectiveDeadlineMs: typeof deadline === 'number' ? deadline : deadline(i),
    marginalBytes: encodedBatchSize([payload]) - 224,
  })
  return { initial: head(from), head }
}
function run(
  lanes,
  state = empty(),
  options = {},
  stop = Number.MAX_SAFE_INTEGER,
) {
  const byLane = new Map(lanes.map((l) => [l.initial.laneId, l]))
  const iterator = selectWeighted(
    lanes.map((l) => l.initial),
    state,
    { nowMs: 100, ...options },
  )
  let step = iterator.next()
  while (!step.done) {
    const h = step.value
    step = iterator.next(
      h.sequence < BigInt(stop)
        ? byLane.get(h.laneId).head(Number(h.sequence) + 1)
        : undefined,
    )
  }
  return step.value
}
test('normal reserve is in marginal whole records and urgent service earns and debits no DRR credit', () => {
  const urgent = source(1, 1, 512, 1500),
    normal = source(2, 2, 512, 9000)
  const plan = run([urgent, normal])
  assert.deepEqual(plan, run([normal, urgent]))
  const firstUrgent = plan.service.findIndex((s) => s.source === 'EDF')
  assert(firstUrgent > 0)
  assert(
    plan.service
      .slice(0, firstUrgent)
      .every((s) => s.selectionMode === 'DRR_RESERVED'),
  )
  assert(
    plan.service
      .filter((s) => s.source === 'EDF')
      .every((s) => s.selectionMode === 'EDF'),
  )
  const ordinary = run([normal])
  assert(ordinary.service.some((s) => s.selectionMode === 'DRR_REMAINDER'))
  assert.equal(
    ordinary.service
      .filter((s) => s.selectionMode === 'DRR_RESERVED')
      .reduce((n, s) => n + s.bytes, 0),
    ordinary.reserveUsed,
  )
  assert.equal(plan.reserveUsed, firstUrgent * normal.initial.marginalBytes)
  assert(
    plan.reserveUsed >= plan.reserveTarget &&
      plan.reserveUsed - plan.reserveTarget < normal.initial.marginalBytes,
  )
  assert.equal(
    plan.state.accounts.find((a) => a.producer === urgent.initial.producer)
      .lastCreditedRound,
    -1n,
  )
  assert.equal(plan.service.length, 120)
  const changing = run(
    [source(1, 1, 0, (i) => (i === 1 ? 1500 : 9000))],
    empty(),
    {},
    3,
  )
  assert.deepEqual(
    changing.service.map((s) => s.source),
    ['EDF', 'DRR', 'DRR'],
  )
})
test('eight bounded progress ticks accumulate credit and a ninth serves a max record once', () => {
  const lanes = [source(1, 1, 8192, 10000)]
  let state = empty()
  for (let visit = 1; visit <= 8; visit++) {
    const plan = run(lanes, state, { visitLimit: 1 }, 1)
    assert.equal(plan.encodedBytes, 0)
    assert(plan.visitLimitReached)
    assert.equal(plan.state.accounts[0].deficit, 1024 * visit)
    assert.deepEqual(plan, run(lanes, state, { visitLimit: 1 }, 1))
    state = plan.state
  }
  const first = run(lanes, state, { visitLimit: 1 }, 1)
  assert.equal(first.service.length, 1)
  assert.equal(
    first.state.accounts[0].deficit,
    1024 * 9 - lanes[0].initial.marginalBytes,
  )
})
test('one and one hundred streams get the same byte share at equal producer weight', () => {
  function share(streams, weight) {
    let lanes = [
      source(1, 1, 0, 9000),
      ...Array.from({ length: streams }, (_, i) => source(2, 2 + i, 0, 9000)),
    ]
    let state = {
      ...empty(),
      accounts: [
        {
          producer: hex(1, 20),
          weight,
          deficit: 0,
          lastCreditedRound: -1n,
          lastLane: null,
        },
      ],
    }
    const totals = [0, 0]
    const touched = new Set()
    for (let batch = 0; batch < 12; batch++) {
      const plan = run(lanes, state)
      state = plan.state
      const count = new Map()
      for (const s of plan.service) {
        totals[Number(BigInt(s.producer)) - 1] += s.bytes
        const lane = Math.floor(Number(BigInt(s.eventId)) / 1000000)
        count.set(lane, (count.get(lane) ?? 0) + 1)
        touched.add(lane)
      }
      lanes = lanes.map((l) => {
        const n = Number(BigInt(l.initial.laneId))
        return {
          ...l,
          initial: l.head(Number(l.initial.sequence) + (count.get(n) ?? 0)),
        }
      })
    }
    assert.equal(touched.size, streams + 1)
    return totals
  }
  const single = share(1, 1),
    many = share(100, 1)
  assert.deepEqual(single, many)
  assert(Math.abs(single[0] - single[1]) < 2048)
  const weighted = share(100, 3)
  assert(Math.abs(weighted[0] - 3 * weighted[1]) < 8192)
})
