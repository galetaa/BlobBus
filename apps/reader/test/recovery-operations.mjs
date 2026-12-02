import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { manifest, events } from '../../demo-consumer/test/support.mjs'
import { recoveryPrefixFixture } from './recovery-support.mjs'
import { submitRecovery, readRecovery, recoveryState, runRecovery } from '../dist/recovery-operations.js'
import { verifyNext } from '../dist/verifier-store.js'
import { projectNext } from '../dist/projections.js'
import { evaluateCheckpoints } from '../dist/checkpoints.js'

// REQ-OPS-034/036: real SQL workers, CAS, idempotency and lease fencing; RPC is a fixed fixture.
test('bounded recovery discovers an omitted finalized batch, verifies GAP and retains scan/ACK history across stale workers', async t => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), db = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => Promise.all([owner.end(), db.end()]))
  await migrateStore(owner, 'reader')
  const fixture = await recoveryPrefixFixture(owner, db, manifest, [events[0], events[6], events[12]], true)
  const ctx = fixture.contextId, actor = randomUUID(), key = randomUUID()
  const initial = await recoveryState(db, ctx, manifest.appId)
  const request = { appId: manifest.appId, action: 'RECOVER_GAP', expectedRevision: initial.revision, fromBlock: '1', toBlock: '2', laneId: fixture.laneId, reason: 'Recover omitted canonical predecessor batch' }
  await assert.rejects(submitRecovery(db, ctx, manifest.appId, actor, randomUUID(), { ...request, expectedRevision: '999' }, 'stale'), /REVISION_CONFLICT/)
  await assert.rejects(submitRecovery(db, ctx, manifest.appId, actor, randomUUID(), { ...request, toBlock: '3' }, 'future'), /RECOVERY_RANGE_NOT_FINALIZED/)
  const accepted = await submitRecovery(db, ctx, manifest.appId, actor, key, request, 'gap-one')
  assert.equal(accepted.status, 'PENDING')
  assert.equal((await submitRecovery(db, ctx, manifest.appId, actor, key, request, 'same-key')).operationId, accepted.operationId)
  await assert.rejects(submitRecovery(db, ctx, manifest.appId, actor, key, { ...request, reason: 'changed' }, 'changed'), /IDEMPOTENCY_KEY_REUSED/)
  await assert.rejects(submitRecovery(db, ctx, manifest.appId, randomUUID(), randomUUID(), request, 'parallel'), /RECOVERY_PENDING/)
  assert.equal(await readRecovery(db, ctx, manifest.appId, accepted.operationId, randomUUID(), false), null)
  fixture.includeAllLogs()
  let release, claimed
  const claimedPromise = new Promise(resolve => { claimed = resolve }), barrier = new Promise(resolve => { release = resolve })
  const stale = runRecovery(db, ctx, { async rescanRange(...args) { claimed(); await barrier; return fixture.scanner.rescanRange(...args) } })
  await claimedPromise
  await owner.query("UPDATE reader.recovery_operations SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [accepted.operationId])
  assert.equal(await runRecovery(db, ctx, fixture.scanner), true)
  release(); await stale
  const scanned = await readRecovery(db, ctx, manifest.appId, accepted.operationId, actor, false)
  assert.equal(scanned.phase, 'VERIFY'); assert.equal(scanned.generation, '2')
  assert.equal((await db.query('SELECT count(*) FROM reader.publications WHERE context_id=$1', [ctx])).rows[0].count, '2')
  assert.equal(await runRecovery(db, ctx, fixture.scanner), true)
  assert.equal((await readRecovery(db, ctx, manifest.appId, accepted.operationId, actor, false)).status, 'RUNNING')
  for (let index = 0; index < 8; index++) {
    const result = await verifyNext(db, ctx, manifest, fixture.rpc, async () => { throw new Error('Unexpected beacon') }, 'recovery-fixture')
    if (result.state === 'IDLE') break
    assert(['VALID', 'CHECKPOINT_VERIFIED'].includes(result.state), JSON.stringify(result))
  }
  while (await projectNext(db, ctx)) { /* Actual prefix workers. */ }
  await evaluateCheckpoints(db, ctx)
  assert.equal(await runRecovery(db, ctx, fixture.scanner), true)
  const completed = await readRecovery(db, ctx, manifest.appId, accepted.operationId, actor, false)
  assert.equal(completed.status, 'SUCCEEDED'); assert.equal(completed.result.finalizedSequence, '3')
  assert.equal(completed.result.publicationsObserved, '2')
  assert.equal((await recoveryState(db, ctx, manifest.appId)).revision, initial.revision)
  assert.equal((await recoveryState(db, ctx, manifest.appId)).scannedThrough, initial.scannedThrough)
  assert.equal((await db.query('SELECT count(*) FROM reader.ack_receipts')).rows[0].count, '0')
  assert.equal((await submitRecovery(db, ctx, manifest.appId, actor, key, request, 'retry-after-completion')).status, 'SUCCEEDED')
  await assert.rejects(submitRecovery(db, ctx, manifest.appId, actor, randomUUID(), request, 'no-gap'), /READER_LANE_NOT_GAPPED/)
  const rescan = await submitRecovery(db, ctx, manifest.appId, actor, randomUUID(), { ...request, action: 'RESCAN', laneId: undefined }, 'rescan-again')
  await runRecovery(db, ctx, fixture.scanner)
  await runRecovery(db, ctx, fixture.scanner)
  assert.equal((await readRecovery(db, ctx, manifest.appId, rescan.operationId, actor, false)).status, 'SUCCEEDED')
  assert.equal((await db.query('SELECT count(*) FROM reader.event_contents')).rows[0].count, '3')
  const conflict = await submitRecovery(db, ctx, manifest.appId, actor, randomUUID(), { ...request, action: 'RESCAN', laneId: undefined }, 'conflicting-finality')
  const original = fixture.scanner.rpc
  fixture.scanner.rpc = async (method, parameters) => {
    const result = await original(method, parameters)
    return method === 'eth_getBlockByNumber' && parameters[0] === '0x2' ? { ...result, hash: '0x' + 'ff'.repeat(32) } : result
  }
  await runRecovery(db, ctx, fixture.scanner)
  assert.equal((await readRecovery(db, ctx, manifest.appId, conflict.operationId, actor, false)).error, 'FINALIZED_HISTORY_CONFLICT')
  assert.equal((await recoveryState(db, ctx, manifest.appId)).haltedReason, 'FINALIZED_HISTORY_CONFLICT')
})
