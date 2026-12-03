import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { study } from '../dist/plan.js'
import { randomStream } from '../dist/random.js'
import { offered } from '../dist/workload.js'

const plan = study()
const scenarios = [
  // SHA-256 of JSONL collected with the pre-checkpoint generator.
  { id: 'W3-burst', seed: 1002, horizon: 135000, count: 3286,
    hash: '66f65db16dc7c1a0f26913f2bb17827f81360cd74c2d7cd1426f4b9d0bed7686' },
  { id: 'W4-20-100', seed: 1, horizon: 2200, count: 24,
    sparseTail: { fromMs: 1000, rateDivisor: 20 },
    hash: '551215143dc27e6f22bc0f3df00452e66e74206bcc3e640442c7ff79a3961681' },
  { id: 'W5-0-124', seed: 1, horizon: 1000, count: 23,
    hash: '9c6da61f1d58d4368b129a99ca6817d91b1d7cc0f09ebb6b3735c065acfa2677' },
]
const roundTrip = value => JSON.parse(JSON.stringify(value))

for (const scenario of scenarios) {
  test('resume the exact offered sequence for ' + scenario.id, () => {
    const row = { ...plan.core.find(r => r.id === scenario.id) }
    if (scenario.sparseTail) row.sparseTail = scenario.sparseTail
    const args = [row, scenario.seed, scenario.horizon, plan.version]
    const reference = [...offered(...args)]
    const bytes = reference.map(x => JSON.stringify(x) + '\n').join('')
    assert.equal(reference.length, scenario.count)
    assert.equal(createHash('sha256').update(bytes).digest('hex'), scenario.hash)
    let it = offered(...args)
    for (let i = 0; i < reference.length; i++) {
      if (i < 9 || i % 29 === 0 || i === reference.length - 1) {
        const saved = roundTrip(it.checkpoint())
        it.return()
        it = offered(...args, saved)
        assert.deepEqual(it.checkpoint(), saved)
      }
      assert.deepEqual(it.next(), { done: false, value: reference[i] })
    }
    assert.equal(it.next().done, true)
    const end = it.checkpoint()
    const exhausted = offered(...args, roundTrip(end))
    assert.equal(exhausted.next().done, true)
    assert.deepEqual(exhausted.checkpoint(), end)
  })
}

test('reconstruct a fractional SHA-256 block and rejection-sampled draws', () => {
  const identity = ['test', 17, 'scenario', 'arrivals']
  const all = randomStream(...identity).fill(new Uint8Array(140))
  for (const cut of [0, 1, 31, 32, 33, 64, 77]) {
    const stream = randomStream(...identity)
    stream.fill(new Uint8Array(cut))
    const saved = stream.position()
    assert.equal(saved, String(cut))
    const resumed = randomStream(...identity, saved)
    assert.deepEqual(resumed.fill(new Uint8Array(39)), all.slice(cut, cut + 39))
    stream.fill(new Uint8Array(39))
    for (let i = 0; i < 10; i++) assert.equal(stream.below(0x80000001), resumed.below(0x80000001))
    assert.equal(stream.position(), resumed.position())
  }
})

test('reject incompatible pins and invalid unsigned stream coordinates', () => {
  const row = plan.core.find(r => r.id === 'W3-burst')
  const args = [row, 1002, 135000, plan.version]
  const it = offered(...args)
  it.next()
  const cursor = it.checkpoint()
  for (const input of [
    [{ ...row, arrivalsPerSecond: '1' }, ...args.slice(1)],
    [row, 1003, 135000, plan.version],
    [row, 1002, 135001, plan.version],
    [row, 1002, 135000, 'different-protocol'],
  ]) assert.throws(() => offered(...input, cursor), /OFFERED_CURSOR_INPUT_MISMATCH/)
  for (const tick of ['-1', '03', '590295810358705651713', 12])
    assert.throws(() => offered(...args, { ...cursor, streams: { ...cursor.streams, lane: tick } }))
  assert.throws(() => offered(...args, { ...cursor, format: 'future' }))
  assert.throws(() => offered(...args, { ...cursor, instant: args[2] + 1 }))
})
