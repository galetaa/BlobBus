import assert from 'node:assert/strict'
import test from 'node:test'
import { packBaseline, quoteBaseline } from '../dist/baselines.js'
import { encodedBatchSize, BATCH_OVERHEAD_BYTES } from '@blobbus/protocol'

const hex = (n, bytes = 32) => '0x' + n.toString(16).padStart(bytes * 2, '0')
function lane(index, count, payloadLength, at = 0, deadline = 60000) {
  return Array.from({ length: count }, (_, n) => ({
    eventId: hex(index * 300 + n + 1),
    producer: hex(index, 20),
    laneId: hex(index),
    sequence: BigInt(n + 1),
    previousEventId: n ? hex(index * 300 + n) : hex(0),
    acceptedAtMs: at,
    effectiveDeadlineMs: deadline,
    marginalBytes: encodedBatchSize([payloadLength]) - BATCH_OVERHEAD_BYTES,
  }))
}
test('FIFO baselines respect durable admission order, prefix, timeout and ABI framing', () => {
  const a = lane(2, 2, 256, 0, 60000),
    b = lane(1, 1, 8192, 1, 2)
  const early = packBaseline('calldata_immediate_v1', [b, a], { nowMs: 1 })
  assert.deepEqual(early.records, [a[0]])
  assert.equal(early.requiredTransport, 'CALLDATA')
  for (const preset of [
    'calldata_batched_v1',
    'blob_full_timeout_v1',
    'auto_current_v1',
  ]) {
    assert.equal(packBaseline(preset, [b, a], { nowMs: 59999 }).reason, 'WAIT')
    const batch = packBaseline(preset, [b, a], { nowMs: 60000 })
    assert.equal(batch.reason, 'TIMEOUT')
    assert.deepEqual(batch.records, [...a, ...b])
    assert.equal(batch.bytes, encodedBatchSize([256, 256, 8192]))
  }
  const padded = packBaseline(
    'calldata_batched_v1',
    [lane(1, 20, 8192), lane(2, 2, 32, 1)],
    { nowMs: 1 },
  )
  assert.equal(padded.reason, 'CAPACITY')
  assert.equal(padded.deferred, 1)
  assert.deepEqual(
    padded.records.slice(-2).map((e) => e.sequence),
    [1n, 2n],
  )
  assert.equal(
    padded.bytes,
    encodedBatchSize([...Array(14).fill(8192), 32, 32]),
  )
  const gap = lane(1, 2, 256)
  assert.throws(
    () =>
      packBaseline(
        'blob_full_timeout_v1',
        [[gap[0], { ...gap[1], previousEventId: hex(99) }]],
        { nowMs: 1 },
      ),
    /INVALID_QUEUE_PREFIX/,
  )
  assert.throws(
    () => packBaseline('calldata_immediate_v1', [a, b], { nowMs: 0 }),
    /FUTURE_ADMISSION/,
  )
})
test('B3 packs ready whole lane prefixes oldest first and skips a whole prefix that exceeds remaining space', () => {
  const a = lane(1, 8, 8192, 0),
    b = lane(2, 8, 8192, 1),
    c = lane(3, 8, 32, 2)
  const batch = packBaseline('bam_like_v1', [c, b, a], { nowMs: 2 })
  assert.equal(batch.reason, 'READY_GROUP')
  assert.deepEqual(batch.records, [...a, ...c])
  assert.equal(batch.deferred, 1)
  assert.equal(
    batch.bytes,
    encodedBatchSize([...Array(8).fill(8192), ...Array(8).fill(32)]),
  )
  assert.equal(
    packBaseline('bam_like_v1', [a.slice(0, 7)], { nowMs: 59999 }).reason,
    'WAIT',
  )
  assert.equal(
    packBaseline('bam_like_v1', [a.slice(0, 7)], { nowMs: 60000 }).reason,
    'READY_GROUP',
  )
  assert.equal(
    packBaseline('bam_like_v1', [a.slice(0, 7)], {
      nowMs: 0,
      fillBasisPoints: 4000,
    }).reason,
    'READY_GROUP',
  )
})
test('current-price baseline shares feasible integer-wei accounting and forced transports cannot borrow another path', () => {
  const quote = {
    executionPrice: 2n,
    maxFeePerGas: 3n,
    blobBaseFee: 1n,
    maxFeePerBlobGas: 2n,
    networkGasCap: 1000000n,
    blobGasPerBlob: 131072n,
  }
  const funds = {
    totalBudget: 9999999n,
    balance: 9999999n,
    finalizedDebits: 0n,
    activeUpperReservations: 0n,
  }
  const calldata = { gasEstimate: 200000n, gasLimit: 205000n },
    blob = { gasEstimate: 25000n, gasLimit: 26000n }
  const candidate = (preset) =>
    packBaseline(preset, [lane(1, 1, 256)], { nowMs: 60000 })
  const p = quoteBaseline(
    candidate('auto_current_v1'),
    quote,
    funds,
    calldata,
    blob,
  )
  assert.equal(p.selected.transport, 'BLOB')
  assert.equal(p.selected.estimatedWei, 181072n)
  assert.equal(
    quoteBaseline(candidate('calldata_batched_v1'), quote, funds, null, blob)
      .selected,
    null,
  )
  assert.equal(
    quoteBaseline(
      candidate('auto_current_v1'),
      quote,
      { ...funds, totalBudget: 1n },
      calldata,
      blob,
    ).selected,
    null,
  )
  assert.equal(
    quoteBaseline(
      { ...candidate('auto_current_v1'), reason: 'WAIT' },
      quote,
      funds,
      calldata,
      blob,
    ),
    null,
  )
})

test('B5 and B7 share exact EDF/DRR service; fair and predictor state stay tentative when a quote cannot publish', async () => {
  const { initialScore } = await import('../dist/amfs.js')
  const { selectPreset, decidePreset } = await import('../dist/presets.js')
  const { coldPredictor } = await import('@blobbus/scheduler')
  const s = {
    nowMs: 10,
    guardMs: 2000,
    normalReservePercent: 20,
    prefixes: [lane(1, 15, 256), lane(2, 9, 1024)],
    fair: { round: 0n, cursor: null, accounts: [] },
    score: initialScore(),
  }
  const a = selectPreset('edf_drr_auto_v1', s),
    b = selectPreset('blobbus_v1', s)
  assert.deepEqual(a.fair, b.fair)
  assert.equal(a.candidate.reason, 'WAIT')
  assert.equal(b.candidate.reason, 'COST_DECISION')
  const inputs = {
    nowMs: 10,
    guardMs: 2000,
    highWatermark: false,
    quoteFresh: true,
    quote: {
      executionPrice: 2n,
      maxFeePerGas: 4n,
      blobBaseFee: 1n,
      maxFeePerBlobGas: 2n,
      networkGasCap: 1000000n,
      blobGasPerBlob: 131072n,
    },
    funds: {
      totalBudget: 9999999n,
      balance: 9999999n,
      finalizedDebits: 0n,
      activeUpperReservations: 0n,
    },
    calldata: { gasEstimate: 200000n, gasLimit: 205000n },
    blob: { gasEstimate: 26000n, gasLimit: 27000n },
  }
  assert.equal(decidePreset(a, coldPredictor(), inputs).action, 'WAIT')
  assert.equal(decidePreset(b, coldPredictor(), inputs).action, 'PUBLISH')
  for (const p of [a, b])
    assert.equal(
      decidePreset(p, coldPredictor(), { ...inputs, quoteFresh: false }).action,
      'BLOCKED',
    )
  const due = selectPreset('edf_drr_auto_v1', { ...s, nowMs: 58000 })
  assert.equal(due.candidate.reason, 'DEADLINE_GUARD')
  assert.equal(
    decidePreset(due, coldPredictor(), { ...inputs, nowMs: 58000 }).action,
    'PUBLISH',
  )
  assert.deepEqual(s.fair, { round: 0n, cursor: null, accounts: [] })
})

test('B6 ranks bounded whole lane prefixes and updates weights only on subsequent observed rounds', async () => {
  const { initialScore, scorePrefixes } = await import('../dist/amfs.js')
  const prefixes = [lane(1, 6, 8192, 0), lane(2, 7, 256, 1000)]
  const first = scorePrefixes(prefixes, { nowMs: 61000 }, initialScore())
  assert.equal(first.candidate.reason, 'TIMEOUT')
  assert.equal(first.candidate.requiredTransport, 'BLOB')
  assert.equal(first.scores[0].laneId, prefixes[0][0].laneId)
  assert.equal(first.scores[0].last, prefixes[0][2].eventId)
  assert.equal(first.scores[0].waitRounds, 61n)
  const repeated = scorePrefixes(prefixes, { nowMs: 61999 }, first.state)
  assert.deepEqual(repeated.state.weights, first.state.weights)
  const next = scorePrefixes(prefixes, { nowMs: 62000 }, first.state, 8192)
  assert.notDeepEqual(next.state.weights, first.state.weights)
  assert.equal(
    next.state.weights.reduce((a, b) => a + b),
    1000000000n,
  )
  assert.equal(
    next.scores.find((s) => s.laneId === prefixes[0][0].laneId).last,
    prefixes[0][0].eventId,
  )
  assert.equal(
    scorePrefixes([], { nowMs: 63000 }, next.state).candidate.reason,
    'EMPTY',
  )
})

test('eight selectors replay the signed manifest against the exact common ABI', async () => {
  const { fixtureReplay } = await import('../dist/fixture.js')
  const { readFileSync } = await import('node:fs')
  const { URL } = await import('node:url')
  const expected = JSON.parse(
    readFileSync(
      new URL(
        '../../../infra/evidence/benchmark-selection.json',
        import.meta.url,
      ),
    ),
  )
  assert.deepEqual(await fixtureReplay(), expected)
})

test('receipt calibration reconstructs exact Registry calldata and tracks held-out gas error by deployment', async () => {
  const { calibration } = await import('../dist/calibration.js'),
    { readFileSync } = await import('node:fs'),
    { URL } = await import('node:url')
  const result = await calibration()
  const artifact = JSON.parse(
    readFileSync(
      new URL(
        '../../../infra/evidence/benchmark-gas-electra.json',
        import.meta.url,
      ),
    ),
  )
  assert.deepEqual(result, artifact)
  assert.equal(result.comparisons.filter((r) => r.role === 'fit').length, 1)
  assert.equal(new Set(result.comparisons.map((r) => r.genesis)).size, 3)
  for (const row of result.comparisons) {
    assert.equal(
      BigInt(row.modeledGas) - BigInt(row.receiptGas),
      BigInt(row.errorGas),
    )
    assert(BigInt(row.modeledGas) >= BigInt(row.floorGas))
  }
})

test('the count trigger makes all registered BAM fill thresholds equivalent under BB-1 record limits', () => {
  const seven = lane(1, 7, 8192)
  assert.equal(encodedBatchSize(seven.map(() => 8192)), 61376)
  for (const fillBasisPoints of [7500, 9000, 10000]) {
    const options = { nowMs: 14999, timeoutMs: 15000, fillBasisPoints }
    assert.equal(packBaseline('bam_like_v1', [seven], options).reason, 'WAIT')
    assert.equal(
      packBaseline('bam_like_v1', [seven], { ...options, nowMs: 15000 }).reason,
      'READY_GROUP',
    )
    assert.equal(
      packBaseline('bam_like_v1', [lane(1, 8, 0)], options).reason,
      'READY_GROUP',
    )
  }
})

test('400-head FIFO and score stress preserves all contenders, global uniqueness and bounds beyond the weighted discovery window', async () => {
  const { initialScore, scorePrefixes } = await import('../dist/amfs.js')
  const prefixes = Array.from({ length: 400 }, (_, i) => lane(i + 1, 1, 0))
  for (const preset of ['calldata_immediate_v1', 'calldata_batched_v1', 'blob_full_timeout_v1', 'bam_like_v1', 'auto_current_v1']) {
    const got = packBaseline(preset, [...prefixes].reverse(), { nowMs: 60000 })
    assert.deepEqual(got.records, prefixes.slice(0, preset === 'calldata_immediate_v1' ? 1 : 232).flat())
    assert.equal(got.bytes, encodedBatchSize(got.records.map(() => 0)))
    assert.throws(() => packBaseline(preset, [...prefixes, prefixes[0]], { nowMs: 60000 }), /INVALID_QUEUE_SNAPSHOT/)
    const bad = prefixes.map(p => [...p]); bad[399] = [{ ...bad[399][0], marginalBytes: -1 }]
    assert.throws(() => packBaseline(preset, bad, { nowMs: 60000 }), /INVALID_QUEUE_HEAD/)
  }
  assert.equal(scorePrefixes(prefixes, { nowMs: 60000 }, initialScore()).scores.length, 400)
})

test('frozen W4-20-100 signed workload exercises all eight presets with its actual119 admitted lane heads', async t => {
  const { Buffer } = await import('node:buffer')
  const { cohort } = await import('../dist/cohort.js')
  const { study } = await import('../dist/plan.js')
  const { CoreQueue } = await import('../dist/core-queue.js')
  const { loadApplicationManifest, verifyEnvelope } = await import('@blobbus/config')
  const { registryBatch } = await import('@blobbus/chain')
  const { initialScore } = await import('../dist/amfs.js')
  const { selectPreset } = await import('../dist/presets.js')
  const plan = study(), row = plan.core.find(r => r.id === 'W4-20-100'), queue = new CoreQueue(plan)
  let manifest, offered = 0
  for await (const item of cohort(row, 2001, 'pseudorandom', plan.version, 120000)) {
    if (item.kind === 'manifest') {
      manifest = loadApplicationManifest(Buffer.from(JSON.stringify(item.application) + '\n'), item.manifestSha256,
        new Map([[item.application.schemas[0].file, Buffer.from(item.schemaFileUtf8)]]))
    } else if (item.kind === 'offered') {
      const verified = await verifyEnvelope(item.envelope, manifest)
      assert(verified.valid)
      const event = queue.offer(verified.event, item.offeredAtMs)
      queue.admit(event, item.offeredAtMs + 1)
      offered++
    }
  }
  const prefixes = queue.prefixes()
  assert.equal(prefixes.length, 119)
  assert.equal(new Set(prefixes.map(p => p[0].producer)).size, 20)
  for (const preset of plan.presets) {
    const selected = selectPreset(preset, { prefixes, nowMs: 120000, guardMs: 2000, normalReservePercent: 20,
      fair: { round: 0n, cursor: null, accounts: [] }, score: initialScore() })
    assert(selected.candidate.records.length > 0, preset)
    const records = selected.candidate.records.map(h => queue.material.get(h.eventId))
    assert.equal(registryBatch(records[0].context, records).byteLength, selected.candidate.bytes)
    if (selected.fair) assert(selected.fair.headsExamined <= 1024)
  }
  t.diagnostic(`Frozen W4 signed warmup: ${offered} offered, ${queue.used} admitted, ${prefixes.length} lane heads; eight selectors exercised. This is a regression, not a full2520s campaign.`)
})
