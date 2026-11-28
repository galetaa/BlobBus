import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { promisify } from 'node:util'
import pg from 'pg'
import { root } from '../src/profile.ts'
const exec = promisify(execFile)
export async function replayMissingBlob(
  connection,
  dir,
  sourceEnv,
  report,
  publication,
  downstream,
) {
  const db = new pg.Pool({ ...connection, user: 'bb_recovered_reader' })
  try {
    const {
      rows: [scope],
    } = await db.query(
      "SELECT id FROM reader.contexts WHERE registry=decode($1,'hex') AND chain_id=$2 AND app_id=decode($3,'hex')",
      [report.registry.slice(2), report.chainId, sourceEnv.appId.slice(2)],
    )
    assert(scope)
    const dsn = join(dir, 'reader.url')
    await writeFile(
      dsn,
      'postgresql://bb_recovered_reader@localhost/bb_drill?host=' +
        encodeURIComponent(dir),
      { mode: 0o600 },
    )
    const state = async () =>
      (
        await db.query(
          `SELECT '0x'||encode(o.event_id,'hex') AS "eventId",'0x'||encode(p.tx_hash,'hex') AS "transactionHash",
      '0x'||encode(b.block_hash,'hex') AS "blockHash",b.number::text AS "blockNumber",b.canonical,b.finalized,pc.availability,pc.structure_status AS structure,
      o.authentic_authorized AS authorized,s.crypto_result AS signature,pc.verification_evidence->>'versionedHash' AS "versionedHash",
      '0x'||encode(e.payload_hash,'hex') AS "payloadHash"
      FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
      JOIN reader.publication_contents pc ON pc.publication_id=p.id JOIN reader.event_occurrences o ON o.publication_id=p.id
      JOIN reader.event_contents e ON e.context_id=o.context_id AND e.event_id=o.event_id
      JOIN reader.event_signatures s ON s.context_id=o.context_id AND s.event_id=o.event_id AND s.id=o.signature_id
      WHERE p.context_id=$1 AND p.tx_hash=decode($2,'hex')`,
          [scope.id, report.evidence.transactionHash.slice(2)],
        )
      ).rows
    assert.deepEqual(await state(), [])
    const cursor = async () =>
      (
        await db.query(
          'SELECT last_number,halted_reason FROM reader.scan_cursors WHERE context_id=$1',
          [scope.id],
        )
      ).rows[0]
    const before = await cursor()
    assert(
      BigInt(before.last_number ?? '0') < BigInt(report.evidence.blockNumber),
    )
    // Supply only this installation's reader access and its pinned network inputs.
    const {
      BB_APP_MANIFEST_FILE,
      BB_APP_MANIFEST_SHA256,
      BB_SCHEMA_DIR,
      BB_EL_URL_FILE,
      BB_CL_URL_FILE,
      BB_DEPLOYMENT_MANIFEST_FILE,
      BB_DEPLOYMENT_MANIFEST_SHA256,
    } = sourceEnv
    const env = {
      PATH: process.env.PATH,
      BB_APP_MANIFEST_FILE,
      BB_APP_MANIFEST_SHA256,
      BB_SCHEMA_DIR,
      BB_EL_URL_FILE,
      BB_CL_URL_FILE,
      BB_DEPLOYMENT_MANIFEST_FILE,
      BB_DEPLOYMENT_MANIFEST_SHA256,
      BB_RPC_SOURCE_ID: 'restored-reader',
      BB_READER_CONTEXT_ID: scope.id,
      BB_READER_DB_URL_FILE: dsn,
    }
    let rows = []
    for (let i = 0; i < 10 && !rows.length; i++) {
      await exec(
        process.execPath,
        [join(root, 'apps/reader/dist/cli.js'), 'tick'],
        { env, timeout: 60000 },
      )
      rows = await state()
    }
    assert.equal(rows.length, 1)
    const [r] = rows
    assert.equal(r.eventId, publication.eventId)
    assert.equal(r.blockHash, report.evidence.blockHash)
    assert.equal(r.versionedHash, report.evidence.blobVersionedHashes[0])
    assert.equal(r.canonical, true)
    assert.equal(r.authorized, true)
    assert.equal(r.signature, 'VALID')
    assert.equal(r.structure, 'VALID')
    assert.equal(r.availability, 'AVAILABLE')
    const after = await cursor()
    assert.equal(after.halted_reason, null)
    assert(BigInt(after.last_number) >= BigInt(r.blockNumber))
    let consumerRedelivery
    if (downstream) {
      const { redeliverToSurvivingConsumer } = await import(
        './stale-consumer-drill.mjs'
      )
      consumerRedelivery = await redeliverToSurvivingConsumer(
        db,
        dir,
        env,
        publication,
        downstream,
      )
    }
    return {
      consumerRedelivery,
      scanBefore: before.last_number,
      scanAfter: after.last_number,
      occurrence: r,
    }
  } finally {
    await db.end()
  }
}
