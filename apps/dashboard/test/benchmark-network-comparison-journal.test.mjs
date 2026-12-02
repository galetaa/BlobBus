import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { statSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ComparisonJournal } from '../dist/benchmark-network-comparison-journal.js'
import { journalFixture, sample, id, actor } from './benchmark-network-comparison-support.mjs'

test('38,400 immutable inputs have bounded per-offer writes, indexed due queues and bounded observation pages', t => {
  const f = journalFixture(t, 38400), { journal: j, run, lease, now } = f, runId = run.view.runId
  j.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE);')
  const first = j.beginAttempt(runId, j.nextDue(runId, now), lease, now)
  j.finishAttempt(runId, first, { admission: 'UNKNOWN', acceptedAt: null, errorCode: 'OUTCOME_UNKNOWN' }, lease, now)
  const second = j.nextDue(runId, now + 1001)
  assert.equal(second.ordinal, 1, 'the unknown first request cannot block a first-ever due offer')
  const offered = j.beginAttempt(runId, second, lease, now + 1001)
  j.finishAttempt(runId, offered, { admission: 'ACCEPTED', acceptedAt: new Date(now).toISOString(), errorCode: null, lastResult: 'ACCEPTED' }, lease, now + 1001)
  const walBytes = statSync(join(f.directory, 'network-comparison.sqlite-wal')).size
  assert(walBytes < 262144, `two offers wrote ${walBytes} bytes after a 38,400-input seed`)
  const view = j.view(runId, false)
  assert.equal(view.progress.planned, 38400); assert.equal(view.progress.offered, 2); assert.equal(view.progress.uniqueOffered, 2)
  assert.equal(view.progress.unknownAdmissions, 1); assert.equal(view.progress.accepted, 1)
  assert.equal(view.eventOutcomes, undefined); assert.equal(view.eventObservations, undefined); assert.deepEqual(view.receipts, [])
  const queries = [
    ["SELECT * FROM requests WHERE run_id=? AND attempts=0 AND admission='PENDING' AND due_at<=? ORDER BY due_at,ordinal LIMIT 1", [runId, now]],
    ["SELECT * FROM requests WHERE run_id=? AND attempts>0 AND admission IN('PENDING','UNKNOWN') AND next_attempt_at<=? ORDER BY next_attempt_at,ordinal LIMIT 1", [runId, now]],
    ['SELECT event_id FROM logical_events WHERE run_id=? AND offered_count>0 AND complete=0 ORDER BY observed_at,first_ordinal LIMIT ?', [runId, 256]],
  ]
  for (const [sql, args] of queries) {
    const plan = j.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...args).map(r => r.detail).join('\n')
    assert.match(plan, /SEARCH/); assert.doesNotMatch(plan, /SCAN (requests|logical_events)|TEMP B-TREE/)
  }
  j.db.prepare('UPDATE logical_events SET offered_count=1 WHERE run_id=?').run(runId)
  const state = j.read(runId); state.view.progress.offered = 38400; state.view.progress.uniqueOffered = 38400; j.save(state, lease, now + 1002)
  const page = j.observationPage(runId); assert.equal(page.length, 256)
  assert.deepEqual(page, Array.from({ length: 256 }, (_, i) => id(i + 1)))
  const observations = page.map(eventId => ({ eventId, found: false, verified: false, available: false, included: false, finalized: false, transactionHashes: [] }))
  j.applySample(runId, sample(run, { observations }), page, lease, now + 1002)
  assert.deepEqual(j.observationPage(runId), Array.from({ length: 256 }, (_, i) => id(i + 257)))
  assert(!readFileSync(join(f.directory, 'network-comparison.sqlite')).includes(actor.session))
  t.diagnostic(JSON.stringify({ inputs: 38400, twoOfferWalBytes: walBytes, observationPage: page.length, liveViewBytes: JSON.stringify(view).length }))
})

test('incremental receipt ledger preserves more than 2048 receipts, exact bigint costs, reorg history and atomic cursors', t => {
  const { journal: j, run, lease, now } = journalFixture(t), runId = run.view.runId
  const request = j.beginAttempt(runId, j.nextDue(runId, now), lease, now)
  j.finishAttempt(runId, request, { admission: 'ACCEPTED', acceptedAt: new Date(now).toISOString(), errorCode: null }, lease, now)
  const base = 10000000000000000n
  const receipts = Array.from({ length: 2400 }, (_, i) => ({ transactionHash: id(10000 + i), blockHash: id(20000 + i), blockNumber: String(i + 2), success: i % 5 !== 0,
    transport: 'CALLDATA', gasUsed: String(base + BigInt(i)), effectiveGasPrice: '3', blobGasUsed: '0', blobGasPrice: '0', actualWei: String((base + BigInt(i)) * 3n), state: 'PROVISIONAL' }))
  const observation = { eventId: id(1), found: true, verified: true, available: true, finalized: false, included: true, transactionHashes: [receipts.at(-1).transactionHash] }
  j.applySample(runId, sample(run, { receiptsDelta: receipts, observations: [observation] }), [id(1)], lease, now)
  let view = j.view(runId, true)
  const sum = values => values.reduce((n, r) => n + BigInt(r.actualWei), 0n)
  assert.equal(view.receipts.length, 2400); assert.equal(view.progress.provisionalWei, String(sum(receipts))); assert.equal(view.progress.paidRevertedTransactions, 480)
  j.applySample(runId, sample(run, { receiptsDelta: receipts.slice(0, 12), observations: [observation] }), [id(1)], lease, now + 1)
  assert.equal(j.read(runId).view.progress.provisionalWei, String(sum(receipts)), 'a repeated delta does not pay twice')
  j.applySample(runId, sample(run, { finalizedThrough: { number: '600', hash: id(600) }, observations: [observation], senderFinalizedDeltaWei: String(sum(receipts.slice(0, 599))) }), [id(1)], lease, now + 2)
  assert.equal(j.read(runId).view.progress.finalizedWei, String(sum(receipts.slice(0, 599))))
  j.applySample(runId, sample(run, { orphanedFromBlock: '1800' }), [], lease, now + 3)
  view = j.view(runId, true)
  assert.equal(view.receipts.filter(r => r.state === 'ORPHANED').length, 602)
  assert.equal(view.progress.paidTransactions, 1798); assert.equal(view.progress.included, 0); assert.equal(view.progress.verifiedAvailable, 0)
  assert.equal(BigInt(view.progress.finalizedWei) + BigInt(view.progress.provisionalWei), sum(receipts.slice(0, 1798)))
  const saved = j.read(runId, true), good = { ...receipts[1900], transactionHash: id(999999), blockHash: id(888888) }, bad = { ...good, transactionHash: id(999998), actualWei: '1' }
  assert.throws(() => j.applySample(runId, sample(run, { receiptsDelta: [good, bad], checkpoint: { ...saved.checkpoint, nextBlock: '2000' } }), [], lease, now + 4), { code: 'NETWORK_OBSERVATION_INVALID' })
  assert.deepEqual(j.read(runId, true), saved, 'receipt rows, counters and checkpoint all roll back together')
  assert.equal(j.view(runId, true).receipts.length, 2400)
  assert.throws(() => j.applySample(runId, sample(run, { orphanedFromBlock: '2' }), [], lease, now + 5), { code: 'NETWORK_FINALIZED_HISTORY_CONFLICT' })
  assert.deepEqual(j.read(runId, true), saved)
})

test('durable UNKNOWN and lease generations survive reopen and reject stale worker commits', t => {
  const f = journalFixture(t, 2), { journal: first, run, lease, now } = f, runId = run.view.runId
  const attempted = first.beginAttempt(runId, first.nextDue(runId, now), lease, now)
  first.close()
  const second = new ComparisonJournal(f.directory); t.after(() => second.close())
  assert.equal(second.read(runId).view.progress.unknownAdmissions, 1)
  assert.equal(second.db.prepare('SELECT outcome,finished_at FROM attempts').get().outcome, 'UNKNOWN')
  assert.equal(second.claim(runId, randomUUID(), now + 1), null)
  const replacement = second.claim(runId, randomUUID(), now + 60001); assert(replacement)
  assert.throws(() => second.finishAttempt(runId, attempted, { admission: 'ACCEPTED', acceptedAt: null, errorCode: null }, lease, now + 60001), { code: 'NETWORK_RUN_LEASE_LOST' })
  second.finishAttempt(runId, attempted, { admission: 'ACCEPTED', acceptedAt: null, errorCode: null, reconciled: true }, replacement, now + 60001)
  assert.equal(second.read(runId).view.progress.accepted, 1); assert.equal(second.read(runId).view.progress.unknownAdmissions, 0)
  assert.equal(second.db.prepare('SELECT count(*) n FROM attempts').get().n, 1)
  assert.equal(second.db.prepare('SELECT outcome FROM attempts').get().outcome, 'ADMISSION_RECONCILED')
})

test('orphaning a paid provisional duplicate preserves a different finalized occurrence of the same logical event', t => {
  const { journal: j, run, lease, now } = journalFixture(t), runId = run.view.runId
  const request = j.beginAttempt(runId, j.nextDue(runId, now), lease, now)
  j.finishAttempt(runId, request, { admission: 'ACCEPTED', acceptedAt: new Date(now).toISOString(), errorCode: null }, lease, now)
  const a = { transactionHash: id(1000), blockHash: id(2000), blockNumber: '2', success: true, transport: 'CALLDATA', gasUsed: '7', effectiveGasPrice: '2', blobGasUsed: '0', blobGasPrice: '0', actualWei: '14', state: 'FINALIZED' }
  const b = { ...a, transactionHash: id(1001), blockHash: id(2001), blockNumber: '3', state: 'PROVISIONAL' }
  const observation = { eventId: id(1), found: true, verified: true, available: true, finalized: true, included: true, transactionHashes: [a.transactionHash, b.transactionHash] }
  j.applySample(runId, sample(run, { receiptsDelta: [a, b], observations: [observation], senderFinalizedDeltaWei: '14' }), [id(1)], lease, now)
  j.applySample(runId, sample(run, { orphanedFromBlock: '3', senderFinalizedDeltaWei: '14' }), [], lease, now + 1)
  const view = j.view(runId, true)
  assert.equal(view.progress.finalized, 1); assert.equal(view.progress.verifiedAvailable, 1); assert.equal(view.progress.included, 1)
  assert.equal(view.progress.finalizedWei, '14'); assert.equal(view.progress.provisionalWei, '0'); assert.equal(view.progress.paidTransactions, 1)
  assert.equal(view.completeness, 'COMPLETE')
  assert.deepEqual(view.eventObservations, [{ ...observation, transactionHashes: [a.transactionHash] }])
  assert.equal(view.receipts.find(r => r.transactionHash === b.transactionHash).state, 'ORPHANED')
})
