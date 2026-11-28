import test from 'node:test'
import assert from 'node:assert/strict'
import { failureClock, failureTimeline } from '../dist/faults.js'
import { study } from '../dist/plan.js'

test('W7 failure observations respect half-open intervals and one-shot reorgs', () => {
  const scenario = study().availability,
    clock = failureClock(scenario)
  assert.equal(failureTimeline(scenario).length, 7)
  assert(clock(239999).rpcAvailable)
  assert(!clock(240000).rpcAvailable)
  assert(!clock(299999).rpcAvailable)
  assert(clock(300000).rpcAvailable)
  const lost = clock(480000)
  assert(lost.rpcAvailable && lost.dropRpcReply)
  assert(!clock(510000).dropRpcReply)
  assert(!clock(720000).archiveAvailable)
  assert(clock(840000).archiveAvailable)
  assert.deepEqual(clock(959999).reorgDepths, [])
  assert.deepEqual(clock(960000).reorgDepths, [1])
  assert.deepEqual(clock(960000).reorgDepths, [])
  assert.throws(() => clock(720000), /INVALID_DECISION_TIME/)
})

test('future outage substitutions cannot change earlier observations; overlapping intervals remain active', () => {
  const first = { atMs: 2000, durationMs: 300, kind: 'rpc-unavailable' }
  const s = {
    id: 'test',
    base: 'test',
    faults: [first, { ...first, atMs: 2200 }],
  }
  const a = failureClock(s),
    b = failureClock({
      ...s,
      faults: [...s.faults, { atMs: 10000, depth: 2, kind: 'pre-final-reorg' }],
    })
  for (const t of [0, 2000, 2200, 2300, 2400, 2500]) {
    const observed = a(t)
    assert.deepEqual(observed, b(t))
    assert.equal(observed.rpcAvailable, t < 2000 || t >= 2500)
  }
})

test('W6 delivers the withheld bytes after a descendant and creates an independently authorized conflict at the same position', async () => {
  const { cohort } = await import('../dist/cohort.js'),
    { loadApplicationManifest, verifyEnvelope } = await import(
      '@blobbus/config'
    ),
    { Buffer } = await import('node:buffer')
  const plan = study(),
    s = plan.offeredScenario('W6-duplicates-10')
  const [header, ...rows] = await Array.fromAsync(
    cohort(s.row, 1, 'pseudorandom', plan.version, 260000, s),
  )
  const manifest = loadApplicationManifest(
    Buffer.from(JSON.stringify(header.application) + '\n'),
    header.manifestSha256,
    new Map([
      [header.application.schemas[0].file, Buffer.from(header.schemaFileUtf8)],
    ]),
  )
  const offered = rows.slice(0, -1)
  assert(
    offered.every(
      (v, i) => i === 0 || v.offeredAtMs >= offered[i - 1].offeredAtMs,
    ),
  )
  const special = (name) => offered.find((v) => v.injection === name)
  const released = special('RELEASE_WITHHELD')
  assert.equal(released.offeredAtMs - released.generatedAtMs, 60000)
  assert(
    offered.some(
      (v) =>
        v.offeredAtMs < released.offeredAtMs &&
        v.envelope.previousEventId === released.envelope.expectedEventId,
    ),
  )
  const conflict = special('AUTHORIZED_CONFLICT'),
    original = offered.find(
      (r) => r.ordinal === conflict.ordinal && !r.injection,
    )
  assert.equal(original.envelope.sequence, conflict.envelope.sequence)
  assert.equal(
    original.envelope.previousEventId,
    conflict.envelope.previousEventId,
  )
  assert.equal(original.envelope.producer, conflict.envelope.producer)
  assert.notEqual(
    original.envelope.expectedEventId,
    conflict.envelope.expectedEventId,
  )
  for (const r of [original, conflict])
    assert((await verifyEnvelope(r.envelope, manifest)).valid)
  assert.equal(
    (await verifyEnvelope(special('INVALID_SIGNATURE').envelope, manifest))
      .reason,
    'INVALID_SIGNATURE',
  )
  assert.equal((special('MAX_PAYLOAD').envelope.payload.length - 2) / 2, 8192)
  const copy = special('DUPLICATE')
  assert.deepEqual(
    copy.envelope,
    offered.find((r) => r.ordinal === copy.ordinal && !r.injection).envelope,
  )
  assert.equal(rows.at(-1).offered, offered.length)
})

test('W8 preloads exactly 5000 scores per producer and enforces bounds without counting admission', async () => {
  const { preloadedPoints } = await import('../dist/workload.js'),
    { BoundaryCheck } = await import('../dist/boundary.js')
  const plan = study(),
    selected = plan.offeredScenario('W8-preloaded'),
    b = selected.boundary
  const counts = Array(b.producers).fill(0),
    sizes = new Set()
  for (const pt of preloadedPoints(b)) {
    counts[pt.producerIndex]++
    sizes.add(pt.payloadBytes)
  }
  assert.deepEqual(counts, Array(20).fill(5000))
  assert.deepEqual(sizes, new Set([31, 32, 33, 8191, 8192]))
  const { cohort } = await import('../dist/cohort.js')
  const small = { ...b, preloadedEvents: 400, perProducer: 20 }
  const check = new BoundaryCheck()
  let header, footer
  for await (const r of cohort(
    selected.row,
    1,
    'pseudorandom',
    plan.version,
    1,
    { ...selected, boundary: small },
  )) {
    if (r.kind === 'manifest') header = r
    else if (r.kind === 'preloaded') check.append(r.envelope)
    else footer = r
  }
  assert.equal(header.source, 'SYNTHETIC_PRELOADED')
  assert.equal(header.admission, 'bypassed')
  assert.equal(footer.kind, 'preload-complete')
  assert.equal(footer.preloaded, 400)
  assert.equal(footer.offered, undefined)
  assert.throws(
    () => check.finish(b, plan.presets),
    /BOUNDARY_PRELOAD_SHAPE_MISMATCH/,
  )
  const result = check.finish(small, plan.presets)
  assert.equal(result.byPreset.length, 8)
  assert(
    result.byPreset.every(
      (p) => p.budget === 'BUDGET_EXHAUSTED' && p.stale === 'STALE_QUOTE',
    ),
  )
  assert.equal(result.countRejected, true)
  assert.equal(result.minimumBytesAtCountCap, 139488)
})
