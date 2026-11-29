// Metamorphic producer fairness for saturated, ordinary traffic (T-SCH-003).
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import process from 'node:process'
import { parseArgs } from 'node:util'
import { BATCH_OVERHEAD_BYTES, encodedBatchSize } from '@blobbus/protocol'
import { selectWeighted } from '../dist/index.js'
import { campaignBudget, campaignInteger } from '../../../scripts/test/campaign-budget.mjs'

const { values } = parseArgs({
  options: {
    seed: { type: 'string', default: 'bb-stream-split-v1' },
    start: { type: 'string', default: '0' },
    cases: { type: 'string' },
    output: { type: 'string' },
  },
})
assert(values.output && /^[a-z0-9-]{1,64}$/.test(values.seed))
const start = campaignInteger(values.start, 0, Number.MAX_SAFE_INTEGER)
const budget = campaignBudget(values.cases, undefined, 128)
const hex = (n, bytes) => '0x' + n.toString(16).padStart(2 * bytes, '0')
const offeredPerProducer = 512
function workload(index) {
  const random = createHash('sha256').update(values.seed + '/' + index).digest()
  const producers = Array.from({ length: 2 + random[0] % 4 }, (_, i) => ({
    id: hex(i + 1, 20),
    weight: 1 + random[4 + i] % 8,
    deficit: random[9 + i] * 8,
    bytes: encodedBatchSize([random.readUInt16BE(14 + 2 * i) % 8193]) - BATCH_OVERHEAD_BYTES,
  }))
  return {
    producers,
    split: random[1] % producers.length,
    streams: index % 16 === 0 ? 100 : 2 + random[2] % 99,
    cursor: producers[random[3] % producers.length].id,
    visitLimit: index % 4 === 0 ? 1 + random[26] % 16 : 4096,
  }
}
function run(input, splitCount) {
  const lanes = new Map()
  function head(lane, sequence) {
    return {
      producer: lane.producer.id, laneId: lane.id, sequence: BigInt(sequence),
      eventId: hex(lane.number * 1024 + sequence, 32),
      previousEventId: hex(sequence === 1 ? 0 : lane.number * 1024 + sequence - 1, 32),
      acceptedAtMs: 100, effectiveDeadlineMs: 9000, marginalBytes: lane.producer.bytes,
    }
  }
  for (const [i, producer] of input.producers.entries()) {
    const count = i === input.split ? splitCount : 1
    for (let j = 0; j < count; j++) {
      const number = (i + 1) * 128 + j
      const id = hex(number, 32)
      const size = Math.floor(offeredPerProducer / count) + Number(j < offeredPerProducer % count)
      lanes.set(id, { producer, id, number, size })
    }
  }
  const initial = Array.from(lanes.values(), (lane) => head(lane, 1))
  const accounts = input.producers.map(({ id, weight, deficit }) => ({
    producer: id, weight, deficit, lastCreditedRound: -1n, lastLane: null,
  }))
  const iterator = selectWeighted(initial, {
    round: 0n, cursor: input.cursor, accounts,
  }, { nowMs: 100, visitLimit: input.visitLimit })
  let step = iterator.next()
  while (!step.done) {
    const lane = lanes.get(step.value.laneId)
    const next = Number(step.value.sequence) + 1
    step = iterator.next(next <= lane.size ? head(lane, next) : undefined)
  }
  const { service, earned, state, encodedBytes } = step.value
  const used = new Map()
  for (const item of service) {
    assert.equal(item.source, 'DRR')
    used.set(item.producer, (used.get(item.producer) ?? 0) + item.bytes)
  }
  const credits = new Map(earned.map((e) => [e.producer, e.bytes]))
  const balances = state.accounts.map(({ producer, weight, deficit, lastCreditedRound }, i) => {
    assert.equal(producer, accounts[i].producer)
    assert.equal(deficit, accounts[i].deficit + (credits.get(producer) ?? 0) - (used.get(producer) ?? 0))
    return [producer, weight, deficit, String(lastCreditedRound)]
  })
  return {
    service: service.map((x) => [x.producer, x.bytes, x.selectionMode]),
    earned, balances, cursor: state.cursor, round: String(state.round), encodedBytes,
  }
}
const digest = createHash('sha256')
let completed = 0
let selected = 0
let failure
try {
  for (; budget.more(completed); completed++) {
    const input = workload(start + completed)
    const baseline = run(input, 1)
    assert.deepEqual(run(input, input.streams), baseline)
    selected += baseline.service.length
    digest.update(JSON.stringify([start + completed, input, baseline]) + '\n')
  }
} catch (error) {
  const index = start + completed
  const input = workload(index)
  let smallestFailingStreamCount = input.streams
  for (let count = 2; count < input.streams; count++) {
    try {
      assert.deepEqual(run(input, count), run(input, 1))
    } catch (candidate) {
      if (candidate.name !== error.name || candidate.code !== error.code) continue
      smallestFailingStreamCount = count
      break
    }
  }
  failure = { index, input, smallestFailingStreamCount, reason: error.name, code: error.code }
  process.exitCode = 1
}
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
writeFileSync(values.output, JSON.stringify({
  requirement: 'REQ-SCH-004', test: 'T-SCH-003', seed: values.seed,
  start, requested: budget.requested, completed, selectionsPerLayout: selected,
  offeredPerProducer, timing: budget.timing(), traceSha256: digest.digest('hex'),
  node: process.version, commit: git('rev-parse', 'HEAD'),
  trackedChanges: Boolean(git('status', '--porcelain', '--untracked-files=no')), failure,
}, null, 2) + '\n', { flag: 'wx' })
if (failure) throw new Error('STREAM_SHARE_MISMATCH at ' + failure.index)
