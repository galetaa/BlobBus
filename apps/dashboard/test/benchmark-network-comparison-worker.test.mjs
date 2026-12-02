import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as immediate, setTimeout as sleep } from 'node:timers/promises'
import { SubmissionFailure } from '@blobbus/sdk'
import { ResearchNetworkComparisonWorker } from '../dist/benchmark-network-comparison-worker.js'
import { ComparisonJournal } from '../dist/benchmark-network-comparison-journal.js'
import { fixture, prepared, manifest, inspection, actor, sample, id } from './benchmark-network-comparison-support.mjs'
const structuredClone = globalThis.structuredClone

function clock() {
  let now = Date.now()
  return { now: () => now, sleep: async (ms, signal) => { signal.throwIfAborted(); now += ms; await immediate(); signal.throwIfAborted() } }
}
function adapter() {
  const accepted = new Set(), calls = [], preparation = [], sentReceipts = new Set()
  return { accepted, calls, preparation,
    async inspect() { return inspection() }, async estimate() { throw Error('unbounded estimate must not run') },
    async prepareEvent(e) { preparation.push(e.expectedEventId); return prepared(e) },
    async isKnown(eventId) { return accepted.has(eventId) }, async admission(eventId) { return accepted.has(eventId) },
    async assertResearchAdmission() {},
    async submit(e) { calls.push(structuredClone(e)); const duplicate = accepted.has(e.expectedEventId); accepted.add(e.expectedEventId); return { result: duplicate ? 'DUPLICATE' : 'ACCEPTED', acceptedAt: new Date().toISOString() } },
    async observe() { throw Error('full-history observation must not run') },
    async observeIncremental(_session, baseline, ids, checkpoint) {
      assert(ids.length <= 256)
      const receiptsDelta = []
      for (const eventId of accepted) if (!sentReceipts.has(eventId)) {
        receiptsDelta.push({ transactionHash: id(10000 + Number(BigInt(eventId))), blockHash: id(100), blockNumber: '2', success: true, transport: 'CALLDATA',
          gasUsed: '1', effectiveGasPrice: '1', blobGasUsed: '0', blobGasPrice: '0', actualWei: '1', state: 'FINALIZED' })
        sentReceipts.add(eventId)
      }
      return sample({ baseline }, { receiptsDelta, observations: ids.map(eventId => ({ eventId, found: accepted.has(eventId), verified: accepted.has(eventId), available: accepted.has(eventId),
        included: accepted.has(eventId), finalized: accepted.has(eventId), transactionHashes: accepted.has(eventId) ? [id(10000 + Number(BigInt(eventId)))] : [] })),
        ...(checkpoint ? { checkpoint } : {}), finalizedThrough: { number: '2', hash: id(100) }, senderFinalizedDeltaWei: String(accepted.size), pendingNonce: String(accepted.size), latestNonce: String(accepted.size) })
    },
  }
}
function worker(t, f, a, extra = {}) {
  const options = { manifest, directory: f.directory, configPath: f.configPath, adapterFactory: () => a,
    researchComparison: { preset: 'blobbus_v1', profileSha256: 'f'.repeat(64), scenario: f.workload.research.scenario, validate: async () => {} }, ...extra }
  const w = new ResearchNetworkComparisonWorker(options); t.after(() => w.close()); return w
}
async function launch(w, selection, key = randomUUID()) {
  const review = await w.preflight(selection, actor); assert.equal(review.startAllowed, true, JSON.stringify(review))
  const body = { selection, reviewId: review.reviewId, reviewSha256: review.reviewSha256, reason: 'Private durable-worker controlled regression' }
  const run = await w.start(body, key, actor)
  return { run, body, key, review }
}
async function finish(w, runId) {
  const deadline = Date.now() + 15000
  for (;;) {
    const view = w.get(runId, actor)
    if (['COMPLETED', 'FAILED', 'STOPPED'].includes(view.lifecycle)) return view
    assert(Date.now() < deadline, 'controlled-clock worker did not finish')
    await immediate()
  }
}

test('long preflight and start cursors resume after timeout without re-preparing or re-checking completed inputs', async t => {
  const f = fixture(t, 8), a = adapter(), regularPrepare = a.prepareEvent.bind(a)
  a.prepareEvent = async e => { if (e.expectedEventId === id(3)) return new Promise(() => {}); return regularPrepare(e) }
  const first = worker(t, f, a, { preflightTimeoutMs: 100 })
  const interrupted = await first.preflight(f.selection, actor)
  assert.equal(interrupted.startAllowed, false); assert.deepEqual(interrupted.reasonCodes, ['NETWORK_PREFLIGHT_TIMEOUT'])
  assert.deepEqual(first.preparationProgress(interrupted.reviewId, actor), { reviewId: interrupted.reviewId, phase: 'PREPARING', prepared: 2, checked: 2, startChecked: 0, total: 8 })
  assert.equal(a.calls.length, 0)
  await first.close()
  a.prepareEvent = regularPrepare
  const second = worker(t, f, a, { startTimeoutMs: 100 })
  const review = await second.preflight(f.selection, actor)
  assert.equal(review.startAllowed, true); assert.equal(review.reviewId, interrupted.reviewId)
  assert.equal(new Set(a.preparation).size, 8); assert.equal(a.preparation.length, 8)
  const checked = [], known = a.isKnown.bind(a)
  a.isKnown = async eventId => { checked.push(eventId); return eventId === id(4) ? new Promise(() => {}) : known(eventId) }
  const body = { selection: f.selection, reviewId: review.reviewId, reviewSha256: review.reviewSha256, reason: 'Resume the same start command' }, key = randomUUID()
  await assert.rejects(second.start(body, key, actor), { code: 'NETWORK_START_TIMEOUT' })
  assert.equal(second.preparationProgress(review.reviewId, actor).startChecked, 3)
  assert.equal(second.list(actor).length, 0); assert.equal(a.calls.length, 0)
  await second.close()
  const resumedChecks = []
  a.isKnown = async eventId => { resumedChecks.push(eventId); return known(eventId) }
  const third = worker(t, f, a)
  const run = await third.start(body, key, actor)
  assert.deepEqual(resumedChecks, [id(4), id(5), id(6), id(7), id(8)])
  assert.equal((await third.start(body, key, actor)).runId, run.runId)
  await assert.rejects(third.start({ ...body, reason: 'Changed command' }, key, actor), { code: 'IDEMPOTENCY_KEY_REUSED' })
  assert.throws(() => third.get(run.runId, { ...actor, userId: randomUUID() }), { code: 'NETWORK_RUN_NOT_FOUND' })
  await third.close()
})

test('lost submit survives worker restart, later first offers proceed, and terminal resume never extends the 42-minute horizon', async t => {
  const f = fixture(t, 3, 'W6-duplicates-1'), a = adapter(), time = clock(), submit = a.submit.bind(a)
  let announce
  const began = new Promise(resolve => { announce = resolve })
  a.submit = async e => { const receipt = await submit(e); if (a.calls.length === 1) { announce(); return new Promise(() => {}) } return receipt }
  const first = worker(t, f, a, { clock: time }), launched = await launch(first, f.selection)
  await began
  await first.close()
  const j = new ComparisonJournal(f.directory)
  const initial = j.read(launched.run.runId)
  assert.equal(initial.view.progress.unknownAdmissions, 1)
  assert.equal(initial.observationDeadline - Date.parse(initial.view.createdAt), 2520000)
  j.close()
  a.submit = submit
  const second = worker(t, f, a, { clock: time })
  assert.equal(second.get(launched.run.runId, actor).needsResume, true)
  await second.resume(launched.run.runId, randomUUID(), actor)
  const final = await finish(second, launched.run.runId)
  assert.equal(final.lifecycle, 'COMPLETED', JSON.stringify(final)); assert.equal(final.completeness, 'COMPLETE')
  assert.equal(final.progress.offered, 3); assert.equal(final.progress.accepted, 3); assert.equal(final.progress.finalized, 3)
  assert.equal(final.progress.finalizedWei, '3'); assert.equal(final.progress.paidTransactions, 3)
  assert.equal(a.calls.length, 3, 'an observed durable admission resolves UNKNOWN without another submit')
  assert.equal(final.eventOutcomes.length, 3); assert.equal(final.receipts.length, 3)
  assert.equal(Date.parse(final.finishedAt) - Date.parse(final.createdAt), 2520000)
  assert.equal(final.progress.elapsedMs, 2520000)
  const before = structuredClone(final), calls = a.calls.length
  await second.resume(final.runId, randomUUID(), actor)
  await sleep(5)
  assert.deepEqual(second.get(final.runId, actor), before); assert.equal(a.calls.length, calls)
  assert(!JSON.stringify(final).includes(f.workload.events[0].envelope.signature)); assert(!JSON.stringify(final).includes(actor.session))
})

test('an unresolved first request cannot consume later due first offers; failed attempts remain in the exported outcome', async t => {
  const f = fixture(t, 3, 'W6-duplicates-1'), a = adapter(), submit = a.submit.bind(a)
  let failed = false
  a.submit = async e => {
    if (!failed) { failed = true; a.calls.push(structuredClone(e)); throw new SubmissionFailure('PREDECESSOR_UNKNOWN', true) }
    return submit(e)
  }
  const w = worker(t, f, a, { clock: clock() }), launched = await launch(w, f.selection)
  const final = await finish(w, launched.run.runId)
  assert.equal(final.completeness, 'COMPLETE', JSON.stringify(final))
  assert.deepEqual(a.calls.slice(0, 3).map(e => e.expectedEventId), [id(1), id(2), id(3)])
  assert.equal(final.eventOutcomes[0].attempts, 2)
  assert.equal(final.eventOutcomes[0].failureCounts.PREDECESSOR_UNKNOWN, 1)
  const j = new ComparisonJournal(f.directory)
  const attempts = j.db.prepare('SELECT outcome,error_code FROM attempts WHERE ordinal=0 ORDER BY attempt').all(); j.close()
  assert.deepEqual(attempts.map(v => [v.outcome, v.error_code]), [['PENDING', 'PREDECESSOR_UNKNOWN'], ['ACCEPTED', null]])
})

test('incomplete independent observation stays UNRESOLVED and cannot be repaired by silently adding another drain window', async t => {
  const f = fixture(t), a = adapter(); let observed = 0
  a.observeIncremental = async () => { observed++; throw Error('controlled reader outage') }
  const w = worker(t, f, a, { clock: clock() }), launched = await launch(w, f.selection)
  const final = await finish(w, launched.run.runId)
  assert.equal(final.lifecycle, 'COMPLETED'); assert.equal(final.completeness, 'UNRESOLVED'); assert.equal(final.progress.finalized, 0)
  assert.equal(final.progress.accepted, 1); assert.equal(final.progress.censored, 1)
  const samples = observed
  await w.resume(final.runId, randomUUID(), actor)
  assert.equal(observed, samples); assert.deepEqual(w.get(final.runId, actor), final)
  assert.equal(Date.parse(final.finishedAt) - Date.parse(final.createdAt), 2520000)
})
