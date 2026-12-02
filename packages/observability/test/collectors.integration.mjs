import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { publisherCollector, readerCollector } from '../dist/collectors.js'
import { MetricsRegistry } from '../dist/metrics.js'
import { ServiceTelemetry } from '../dist/telemetry.js'

const hex = (n, size = 32) => n.toString(16).padStart(size * 2, '0')
async function context(owner, schema, id) {
  await owner.query(`INSERT INTO ${schema}.contexts(id,chain_id,registry,app_id,deployment_start_block,protocol_version) VALUES($1,77777,decode($2,'hex'),decode($3,'hex'),0,1)`, [id, hex(1, 20), id.replaceAll('-', '').padStart(64, '0')])
  const lane = randomUUID()
  await owner.query(`INSERT INTO ${schema}.lanes(id,lane_id,context_id,producer,producer_epoch,stream_id) VALUES($1,decode($2,'hex'),$3,decode($4,'hex'),1,decode($5,'hex'))`, [lane, lane.replaceAll('-', '').padStart(64, '0'), id, hex(2, 20), hex(3)])
  return lane
}

test('real runtime-role snapshots isolate contexts and count first accepted dispatch once', async t => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), publisher = new pg.Pool({ user: 'bb_test_publisher' }), reader = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => Promise.all([owner.end(), publisher.end(), reader.end()]))
  await migrateStore(owner, 'publisher'); await migrateStore(owner, 'reader')
  const ctx = randomUUID(), other = randomUUID()
  const lane = await context(owner, 'publisher', ctx), foreignLane = await context(owner, 'publisher', other)
  for (const [id, laneId, eid, state, size] of [[ctx, lane, 1, 'QUEUED', 100], [ctx, lane, 2, 'DISPATCHED', 200], [other, foreignLane, 3, 'QUEUED', 900]]) {
    await owner.query(`INSERT INTO publisher.event_contents(context_id,event_id,lane_pk,sequence,previous_event_id,schema_id,event_type,created_at_ms,service_class,payload_hash,payload) VALUES($1,decode($2,'hex'),$3,$4,decode($5,'hex'),decode($5,'hex'),1,1,2,decode($5,'hex'),'x')`, [id, hex(eid), laneId, eid, hex(0)])
    await owner.query(`INSERT INTO publisher.queue_items(context_id,event_id,lane_pk,sequence,accepted_at,deadline_at,policy_version,admission_size,state,not_before) VALUES($1,decode($2,'hex'),$3,$4,'2020-01-01T00:00:00Z','2020-01-01T00:00:20Z',1,$5,$6,'2020-01-01T00:00:00Z')`, [id, hex(eid), laneId, eid, size, state])
  }
  // Synthetic SQL state exercises the exporter; signatures/bytes are deliberately
  // not submitted to a publisher and this test is not network qualification.
  const signer = randomUUID(), batch = randomUUID(), family = randomUUID(), signature = randomUUID(), attempt = randomUUID(), unknown = randomUUID()
  await owner.query(`INSERT INTO publisher.event_signatures(id,context_id,event_id,signature_hash,signature,crypto_result,verifier_version,source_ref) VALUES($1,$2,decode($3,'hex'),decode($4,'hex'),decode(repeat('00',65),'hex'),'VALID','test-only','telemetry-test')`, [signature, ctx, hex(2), hex(4)])
  await owner.query(`INSERT INTO publisher.signer_accounts(id,chain_id,address,initial_nonce,next_nonce) VALUES($1,77777,decode($2,'hex'),0,1)`, [signer, hex(4, 20)])
  await owner.query(`INSERT INTO publisher.sender_budgets(context_id,account_id,chain_id,total_wei) VALUES($1,$2,77777,100)`, [ctx, signer])
  await owner.query(`INSERT INTO publisher.batches(id,context_id,batch_hash,batch_bytes,byte_length,message_count,transport,policy_version,decision) VALUES($1,$2,decode($3,'hex'),'x',1,1,'CALLDATA',1,'{}')`, [batch, ctx, hex(5)])
  await owner.query(`INSERT INTO publisher.batch_members VALUES($1,$2,decode($3,'hex'),$4,0,1,1,'FIFO')`, [batch, ctx, hex(2), signature])
  await owner.query(`INSERT INTO publisher.nonce_families(id,context_id,signer_account_id,account_nonce,batch_id,gas_limit) VALUES($1,$2,$3,0,$4,1)`, [family, ctx, signer, batch])
  for (const [id, generation, state, hash] of [[attempt, 0, 'SUBMITTED', 6], [unknown, 1, 'UNKNOWN', 7]]) await owner.query(`INSERT INTO publisher.tx_attempts(id,family_id,generation,state,max_fee,tip,blob_fee,raw_transaction,network_bytes,tx_hash,fence_at_write) VALUES($1,$2,$3,$4,1,1,0,'x','x',decode($5,'hex'),1)`, [id, family, generation, state, hex(hash)])
  for (const [id, outcome, second] of [[attempt, 'ACCEPTED', 30], [attempt, 'ACCEPTED', 40], [unknown, 'UNKNOWN', 50]]) await owner.query(`INSERT INTO publisher.tx_send_observations(id,attempt_id,source_id,started_at,finished_at,outcome) VALUES($1,$2,'test-only','2020-01-01T00:00:00Z','2020-01-01T00:00:00Z'::timestamptz+$3*interval '1 second',$4)`, [randomUUID(), id, second, outcome])
  const archived = randomUUID()
  await owner.query(`INSERT INTO publisher.batches(id,context_id,batch_hash,batch_bytes,byte_length,message_count,transport,policy_version,decision) VALUES($1,$2,decode($3,'hex'),'x',1,1,'BLOB',1,'{}')`, [archived, ctx, hex(8)])
  await owner.query(`INSERT INTO publisher.archive_jobs(content_id,context_id,state,last_reason) VALUES($1,$2,'RETRY','ARCHIVE_CORRUPT')`, [archived, ctx])
  const registry = new MetricsRegistry('publisher', 'ci'), collect = publisherCollector(publisher, ctx)
  const signal = await collect(registry)
  await collect(registry)
  const output = registry.render()
  assert.match(output, /queue_events\{[^\n]*state="QUEUED"\} 1\n/)
  assert.match(output, /queue_bytes\{[^\n]*state="QUEUED"\} 100\n/)
  assert.match(output, /attempts_total\{[^\n]*outcome="accepted"\} 2\n/)
  assert.match(output, /dispatch_eligible_total\{[^\n]+\} 1\n/)
  assert.match(output, /deadline_miss_total\{[^\n]+\} 1\n/)
  assert.match(output, /dispatch_delay_seconds_sum\{[^\n]+\} 30\n/)
  assert.match(output, /dispatch_delay_seconds_count\{[^\n]+\} 1\n/)
  assert.equal(signal.unknownOldestAgeSeconds > 120, true)
  assert.equal(signal.corruptPublications, 1)
  assert.equal(signal.unavailableArchiveObjects, 1)
  assert.doesNotMatch(output, new RegExp(ctx + '|' + other + '|' + hex(6)))
  await assert.rejects(publisherCollector(publisher, randomUUID())(registry), /MONITORING_CONTEXT_MISSING/)

  const readerCtx = randomUUID(), readerOther = randomUUID(), readerLane = await context(owner, 'reader', readerCtx), readerForeign = await context(owner, 'reader', readerOther)
  await owner.query(`INSERT INTO reader.lane_projections(lane_pk,observed_sequence,observed_tip,finalized_sequence,finalized_tip,first_gap,conflict_at) VALUES($1,0,decode($3,'hex'),0,decode($3,'hex'),1,2),($2,0,decode($3,'hex'),0,decode($3,'hex'),1,2)`, [readerLane, readerForeign, hex(0)])
  await owner.query(`INSERT INTO reader.chain_blocks VALUES(77777,decode($1,'hex'),10,decode($2,'hex'),1000,'test',true,false),(77777,decode($3,'hex'),8,decode($2,'hex'),960,'test',true,true)`, [hex(10), hex(0), hex(8)])
  await owner.query(`INSERT INTO reader.scan_cursors(context_id,chain_id,manifest_digest,last_number,last_hash,finalized_number,finalized_hash,halted_reason) VALUES($1,77777,decode($2,'hex'),10,decode($3,'hex'),8,decode($4,'hex'),'FINALIZED_HISTORY_CONFLICT')`, [readerCtx, hex(1), hex(10), hex(8)])
  const readerMetrics = new MetricsRegistry('reader', 'ci'), read = readerCollector(reader, readerCtx)
  const flags = await read(readerMetrics)
  assert.equal(flags.conflictingLanes, 1); assert.equal(flags.gapLanes, 1); assert.equal(flags.finalityConflict, true)
  assert.doesNotMatch(readerMetrics.render(), /chain_scan_lag_blocks|finality_lag_seconds/)
  await readerCollector(reader, readerCtx, () => ({ number: 12n, timestamp: 1020n }))(readerMetrics)
  assert.match(readerMetrics.render(), /chain_scan_lag_blocks\{[^\n]+\} 2\n/)
  assert.match(readerMetrics.render(), /finality_lag_seconds\{[^\n]+\} 60\n/)
  assert.equal((await owner.query('SELECT halted_reason FROM reader.scan_cursors WHERE context_id=$1', [readerCtx])).rows[0].halted_reason, 'FINALIZED_HISTORY_CONFLICT')
  await assert.rejects(readerCollector(reader, readerOther)(readerMetrics), /MONITORING_SCAN_STATE_MISSING/)
  // A wrong runtime role cannot read the other store, and the failure is observable.
  const unavailable = new ServiceTelemetry('reader', { environment: 'ci', collect: readerCollector(publisher, readerCtx) })
  assert.equal(await unavailable.collect(), false)
  assert.match(unavailable.registry.render(), /collection_success\{[^\n]+\} 0\n/)
})
