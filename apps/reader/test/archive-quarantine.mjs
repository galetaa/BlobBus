import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { sha256Hex } from '@blobbus/config'
import { provisionReader } from '../dist/scanner.js'
import { verifyNext } from '../dist/verifier-store.js'
import {
  submitRetrievalRetry,
  readRetrievalRetry,
} from '../dist/retrieval-retries.js'

// Supplied archive reads go through MinIO with the restricted reader credential.
export async function checkArchiveQuarantine(
  t,
  { app, batch, event, versionedHash, reader, damaged, restore },
) {
  const migrator = new pg.Pool({ user: 'bb_test_migrator' }),
    db = new pg.Pool({ user: 'bb_test_reader' }),
    admin = new pg.Pool()
  t.after(() => Promise.all([migrator.end(), db.end(), admin.end()]))
  await migrateStore(migrator, 'reader')
  const ctx = await provisionReader(migrator, app, '1'),
    id = randomUUID(),
    actor = randomUUID()
  const block = Buffer.alloc(32, 117),
    hash = Buffer.alloc(32, 118)
  await db.query(
    "INSERT INTO reader.chain_blocks(chain_id,block_hash,number,parent_hash,timestamp,source_id,canonical,finalized) VALUES($1,$2,1,$3,6,'archive-test',true,false)",
    [String(app.domain.chainId), block, Buffer.alloc(32)],
  )
  const advertised = {
    appId: app.appId,
    blobIndex: 0,
    codecVersion: 1,
    messageCount: 1,
    byteLength: batch.byteLength,
    versionedHash,
  }
  await db.query(
    `INSERT INTO reader.publications(id,context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
    VALUES($1,$2,$3,$4,$5,0,0,'BLOB',$6,'{}','',$7,true,true)`,
    [
      id,
      ctx,
      String(app.domain.chainId),
      block,
      hash,
      Buffer.from(event.record.producer.slice(2), 'hex'),
      advertised,
    ],
  )
  await db.query(
    "INSERT INTO reader.publication_contents(publication_id,availability) VALUES($1,'UNKNOWN')",
    [id],
  )
  await db.query(
    "INSERT INTO reader.retrieval_jobs(publication_id,state) VALUES($1,'PENDING')",
    [id],
  )
  const tx = {
    hash: '0x' + hash.toString('hex'),
    blockHash: '0x' + block.toString('hex'),
    blockNumber: '0x1',
    transactionIndex: '0x0',
    to: app.domain.verifyingContract,
    from: event.record.producer,
    input: batch.blobCalldata,
    blobVersionedHashes: [versionedHash],
  }
  const rpc = async (method) => {
    if (method === 'eth_getTransactionByHash') return tx
    assert.equal(method, 'eth_getBlockByHash')
    return {
      hash: tx.blockHash,
      number: '0x1',
      parentHash: '0x' + '00'.repeat(32),
      timestamp: '0x6',
      transactions: [tx],
    }
  }
  const verify = () =>
    verifyNext(
      db,
      ctx,
      app,
      rpc,
      () => assert.fail('Unexpected Beacon request'),
      'archive-test',
      [{ name: 'archive/s3', client: reader }],
    )
  assert.equal((await verify()).state, 'CORRUPT')
  const query = `SELECT q.id,q.raw_bytes,o.reason,o.source_id,o.observed_sha256 FROM reader.quarantine_objects q
    JOIN reader.retrieval_observations o ON o.quarantine_id=q.id WHERE q.publication_id=$1`
  const before = (await admin.query(query, [id])).rows
  assert.equal(before.length, 1)
  assert.deepEqual(before[0].raw_bytes, damaged)
  assert.equal(before[0].observed_sha256.toString('hex'), sha256Hex(damaged))
  assert.equal(before[0].reason, 'ARCHIVE_CORRUPT')
  assert.equal(before[0].source_id, 'archive/s3')
  assert.equal(
    (
      await db.query(
        'SELECT 1 FROM reader.event_occurrences WHERE publication_id=$1',
        [id],
      )
    ).rowCount,
    0,
  )
  await restore()
  const op = await submitRetrievalRetry(
    db,
    ctx,
    app.appId,
    actor,
    id,
    randomUUID(),
    { source: 'archive/s3', reason: 'Проверка восстановленной версии MinIO' },
    randomUUID(),
    ['archive/s3'],
  )
  assert.equal((await verify()).state, 'VALID')
  assert.deepEqual((await admin.query(query, [id])).rows, before)
  const receipt = await readRetrievalRetry(
    db,
    ctx,
    app.appId,
    op.operationId,
    actor,
    false,
  )
  assert.equal(receipt.status, 'SUCCEEDED')
  assert.equal(
    (
      await db.query(
        "SELECT encode(event_id,'hex') AS digest FROM reader.event_occurrences WHERE publication_id=$1",
        [id],
      )
    ).rows[0].digest,
    event.eventId.slice(2),
  )
}
