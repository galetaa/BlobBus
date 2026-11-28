import { URL } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'
import { study } from '../dist/plan.js'
import { observationClock } from '../dist/observations.js'

test('each core and fault cohort gets eight presets and disjoint training and held-out seeds', () => {
  const plan = study()
  const expectedSize = { smoke: 1, training: 5, 'held-out': 20 }
  const partitions = []
  for (const [split, count] of Object.entries(expectedSize)) {
    const seeds = new Set(),
      core = new Set(),
      fault = new Set(),
      cohorts = new Map()
    for (const row of plan.runs(split)) {
      seeds.add(row.seed)
      const key = JSON.stringify([
        row.scenario,
        row.content,
        row.traceSha256,
        row.seed,
      ])
      const presets = cohorts.get(key) ?? new Set()
      assert(!presets.has(row.preset))
      presets.add(row.preset)
      cohorts.set(key, presets)
      ;(row.series === 'core' ? core : fault).add(key)
    }
    assert.equal(core.size, 25 * 2 * 3 * count)
    assert.equal(fault.size, 4 * count)
    assert.equal(seeds.size, count)
    assert.ok([...cohorts.values()].every((presets) => presets.size === 8))
    for (const earlier of partitions)
      assert.ok([...seeds].every((n) => !earlier.has(n)))
    partitions.push(seeds)
  }
})

test('future substitution is invisible across the inclusive observed-at boundary', () => {
  const early = [
    { observedAtMs: 100, quote: { wei: '17' } },
    { observedAtMs: 100, quote: { wei: '20' } },
  ]
  const a = observationClock([
    ...early,
    { observedAtMs: 250, quote: { wei: '10' } },
  ])
  const b = observationClock([
    ...early,
    { observedAtMs: 250, quote: { wei: '3000' } },
  ])
  for (const time of [0, 99, 100, 200, 249]) assert.deepEqual(a(time), b(time))
  assert.notDeepEqual(a(250), b(250))
  assert.throws(() => a(200), /INVALID_DECISION_TIME/)
  assert.throws(
    () => observationClock([...early, { observedAtMs: 50 }]),
    /INVALID_OBSERVATION_ORDER/,
  )
  const copy = observationClock(early)(100)
  copy[0].quote.wei = 'changed'
  assert.equal(early[0].quote.wei, '17')
})

test('synthetic header chain preserves observation lag, gas bounds and parent-based fee changes', async () => {
  const { readFileSync } = await import('node:fs')
  for (const name of ['low', 'medium', 'high']) {
    const rows = readFileSync(
      new URL('../protocol/' + name + '.jsonl', import.meta.url),
      'utf8',
    )
      .trimEnd()
      .split('\n')
      .map((v) => JSON.parse(v))
    assert.equal(rows.length, 211)
    assert.equal(rows[0].genesis, rows[0].blockHash)
    for (const [i, point] of rows.entries()) {
      assert.equal(point.source, 'SIMULATED_EXOGENOUS')
      assert.equal(point.genesis, rows[0].genesis)
      assert.equal(point.observedAtMs, i * 12000 + 120)
      assert(BigInt(point.blobGasUsed) <= 9n * 131072n)
      assert(BigInt(point.gasUsed) <= BigInt(point.gasLimit))
      if (!i) continue
      const previous = rows[i - 1]
      assert.equal(point.parentHash, previous.blockHash)
      const expected =
        BigInt(previous.excessBlobGas) + BigInt(previous.blobGasUsed) - 786432n
      assert.equal(BigInt(point.excessBlobGas), expected > 0n ? expected : 0n)
      const previousFee = BigInt(previous.baseFeePerGas),
        nextFee = BigInt(point.baseFeePerGas)
      if (BigInt(previous.gasUsed) === 15000000n)
        assert.equal(previousFee, nextFee)
      if (BigInt(previous.gasUsed) > 15000000n) assert(previousFee < nextFee)
      if (BigInt(previous.gasUsed) < 15000000n) assert(previousFee >= nextFee)
    }
  }
})

test('training grid respects applicability and equal twelve-configuration budget for each preset', () => {
  const byPreset = new Map()
  let count = 0
  for (const row of study().trainingGrid()) {
    assert.equal(row.split, 'training')
    assert.equal(row.series, 'core')
    assert(row.seed >= 1001 && row.seed <= 1005)
    const configs = byPreset.get(row.preset) ?? new Set()
    configs.add(JSON.stringify([row.timeoutMs, row.fillBasisPoints]))
    byPreset.set(row.preset, configs)
    count++
  }
  assert.equal(byPreset.size, 8)
  assert.equal(byPreset.get('bam_like_v1').size, 9)
  assert.equal(byPreset.get('blobbus_v1').size, 1)
  assert([...byPreset.values()].every((v) => v.size <= 12))
  assert.equal(count, 19500)
})
