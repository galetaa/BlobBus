import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { manifest } from '../../demo-producer/test/support.mjs'
import { provisionReader } from '../dist/scanner.js'
import { submitRetrievalRetry } from '../dist/retrieval-retries.js'

test('Archive retry binds the inspected generation under a real row lock and preserves its idempotent receipt', async t => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), db = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => Promise.all([owner.end(), db.end()]))
  await migrateStore(owner, 'reader', 22)
  const historical = (await owner.query('SELECT version,name,digest FROM reader.schema_migrations ORDER BY version')).rows
  assert.equal(historical.at(-1).name, 'common/005_record_position.sql')
  await migrateStore(owner, 'reader')
  assert.deepEqual((await owner.query('SELECT version,name,digest FROM reader.schema_migrations WHERE version<=22 ORDER BY version')).rows, historical)
  const ctx = await provisionReader(owner, manifest, '1'), publication = randomUUID(), actor = randomUUID(), key = randomUUID()
  const block = Buffer.alloc(32, 41), tx = Buffer.alloc(32, 42)
  await db.query("INSERT INTO reader.chain_blocks(chain_id,block_hash,number,parent_hash,timestamp,source_id,canonical,finalized) VALUES($1,$2,1,$3,6,'precondition-test',true,false)",
    [String(manifest.domain.chainId), block, Buffer.alloc(32)])
  await db.query(`INSERT INTO reader.publications(id,context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
    VALUES($1,$2,$3,$4,$5,0,0,'CALLDATA',$6,'{}','','{}',true,true)`,
    [publication, ctx, String(manifest.domain.chainId), block, tx, Buffer.alloc(20, 3)])
  await db.query("INSERT INTO reader.publication_contents(publication_id,availability) VALUES($1,'UNAVAILABLE')", [publication])
  await db.query("INSERT INTO reader.retrieval_jobs(publication_id,state) VALUES($1,'RETRY')", [publication])
  const submit = (command, expectedGeneration) => submitRetrievalRetry(db, ctx, manifest.appId, actor, publication, command,
    { reason: 'RB-05 recover immutable bytes', source: 'network', expectedGeneration }, randomUUID(), ['network'])
  await assert.rejects(submit(key, '1'), /REVISION_CONFLICT/)
  assert.equal((await db.query('SELECT count(*) FROM reader.retrieval_retries')).rows[0].count, '0')
  const accepted = await submit(key, '0')
  assert.equal(accepted.expectedGeneration, '0')
  assert.equal(accepted.status, 'PENDING')
  assert.equal((await submit(key, '0')).operationId, accepted.operationId)
  await assert.rejects(submit(key, '1'), /IDEMPOTENCY_KEY_REUSED/)
  await db.query('UPDATE reader.retrieval_jobs SET generation=1 WHERE publication_id=$1', [publication])
  await assert.rejects(submit(randomUUID(), '0'), /REVISION_CONFLICT/)
  assert.equal((await db.query('SELECT count(*) FROM reader.retrieval_retries')).rows[0].count, '1')
  assert.equal((await submit(key, '0')).operationId, accepted.operationId)
})
