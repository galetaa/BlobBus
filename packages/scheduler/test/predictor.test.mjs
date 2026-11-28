import test from 'node:test'
import assert from 'node:assert/strict'
import {
  coldPredictor,
  observeBin,
  observeHead,
  decideWait,
} from '../dist/index.js'
const head = (n) => ({
  number: BigInt(n),
  hash: '0x' + n.toString(16).padStart(64, '0'),
})
const quote = {
  executionPrice: 100n,
  blobBaseFee: 10n,
  maxFeePerGas: 120n,
  maxFeePerBlobGas: 15n,
  networkGasCap: 1000000n,
  blobGasPerBlob: 131072n,
}
const input = {
  nowMs: 15000,
  guardMs: 2000,
  globalMinimumDeadlineMs: 30000,
  marginalBytes: 10000,
  recordLimitReached: false,
  quoteFresh: true,
  flush: false,
  highWatermark: false,
  quote,
  funds: {
    totalBudget: 10n ** 30n,
    balance: 10n ** 30n,
    activeUpperReservations: 0n,
    finalizedDebits: 0n,
  },
  calldata: { gasEstimate: 100000n, gasLimit: 120000n },
  blob: { gasEstimate: 30000n, gasLimit: 35000n },
}
function sampled(bins, heads) {
  let s = coldPredictor()
  for (let n = 1; n <= bins; n++) s = observeBin(s, BigInt(n), 1000n)
  for (let n = 1; n <= heads; n++) s = observeHead(s, head(n), 100n, 10n, true)
  return s
}
test('five complete bins and three different canonical heads gate the rational forecast', () => {
  for (const [bins, heads] of [
    [4, 3],
    [5, 2],
    [4, 2],
  ])
    assert.equal(decideWait(sampled(bins, heads), input).action, 'PUBLISH')
  const p = sampled(5, 3),
    d = decideWait(p, input)
  assert.equal(d.action, 'WAIT')
  assert.equal(d.wakeAtMs, 16000)
  assert.deepEqual(d.forecast, {
    horizonMs: 5000,
    marginalBytes: 15000n,
    estimatedWei: 4310720n,
    transport: 'BLOB',
  })
  assert.deepEqual(d, decideWait(p, input))
  assert.equal(observeHead(p, head(3), 500n, 50n, true), p)
  assert.equal(observeBin(p, 5n, 9999n), p)
  const reset = observeHead(p, head(2), 200n, 2n, false)
  assert.equal(reset.feeSamples, 1)
  assert.equal(reset.bins, 0)
  assert.equal(observeBin(p, 7n, 250n).bins, 1)
  assert.equal(observeBin(p, 6n, 3n).rate, 800n)
})
test('deadline and operational gates dominate savings; budgets and canonical freshness preclude hopeful sends', () => {
  const p = sampled(5, 3)
  for (const [change, reason] of [
    [{ globalMinimumDeadlineMs: 17000 }, 'DEADLINE_GUARD'],
    [{ globalMinimumDeadlineMs: null }, 'SCAN_BUDGET_EXHAUSTED'],
    [{ globalMinimumDeadlineMs: 18000 }, 'NO_SAVINGS'],
    [{ flush: true }, 'OPERATOR_FLUSH'],
    [{ highWatermark: true }, 'QUEUE_HIGH_WATERMARK'],
    [{ recordLimitReached: true }, 'FULL_BATCH'],
  ]) {
    const d = decideWait(p, { ...input, ...change })
    assert.equal(d.action, 'PUBLISH')
    assert.equal(d.reason, reason)
  }
  assert.equal(decideWait(p, { ...input, quoteFresh: false }).action, 'BLOCKED')
  assert.equal(
    decideWait(p, { ...input, funds: { ...input.funds, totalBudget: 1n } })
      .action,
    'BLOCKED',
  )
  assert.equal(decideWait(p, { ...input, marginalBytes: 0 }).action, 'EMPTY')
})
test('five percent equality, horizon ties and large wei are compared exactly', () => {
  const v = {
    ...input,
    requiredTransport: 'CALLDATA',
    blob: null,
    calldata: { gasEstimate: 1n, gasLimit: 1n },
    quote: { ...quote, executionPrice: 10n ** 20n, maxFeePerGas: 10n ** 20n },
  }
  const p = { ...sampled(5, 3), rate: 0n, executionLevel: 95n * 10n ** 18n }
  const exact = decideWait(p, v)
  assert.equal(exact.action, 'WAIT')
  assert.equal(exact.forecast.horizonMs, 1000)
  assert.equal(
    decideWait({ ...p, executionLevel: p.executionLevel + 1n }, v).action,
    'PUBLISH',
  )
})
