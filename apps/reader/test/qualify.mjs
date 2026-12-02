// Run under packages/db/test/postgres.sh in a fresh cluster, using only manifest pins and EL/CL endpoints.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import pg from 'pg'
import { testDatabaseUrl } from '../../../packages/db/test/connection.mjs'
import { sha256Hex } from '@blobbus/config'
const exec = promisify(execFile)
test('Recover canonical verified occurrences from an empty independent reader database', async (t) => {
  const tmp = process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST,
    dir = process.env.BB_DEVNET_DIR
  const temp = (name, contents) => {
    const target = join(tmp, name)
    writeFileSync(target, contents, { mode: 0o600 })
    return target
  }
  const secret = (role) => temp(role, testDatabaseUrl(role))
  const app = join(dir, 'dispatch-app.json'),
    deployment = join(dir, 'manifest.json')
  const env = {
    PATH: process.env.PATH,
    BB_APP_MANIFEST_FILE: app,
    BB_APP_MANIFEST_SHA256: sha256Hex(readFileSync(app)),
    BB_SCHEMA_DIR: fileURLToPath(
      new URL('../../../packages/config/schemas/', import.meta.url),
    ),
    BB_DEPLOYMENT_MANIFEST_FILE: deployment,
    BB_DEPLOYMENT_MANIFEST_SHA256: sha256Hex(readFileSync(deployment)),
    BB_RPC_SOURCE_ID: 'independent-el-cl',
    BB_EL_URL_FILE: temp('el-url', process.env.M0_EL),
    BB_CL_URL_FILE: temp('cl-url', process.env.M0_CL),
  }
  const cmd = fileURLToPath(new URL('../dist/cli.js', import.meta.url))
  const { stdout } = await exec(process.execPath, [cmd, 'provision'], {
    env: { ...env, BB_MIGRATION_DB_URL_FILE: secret('bb_test_migrator') },
  })
  const contextId = JSON.parse(stdout).contextId
  const runtime = {
    ...env,
    BB_READER_CONTEXT_ID: contextId,
    BB_READER_DB_URL_FILE: secret('bb_test_reader'),
  }
  const db = new pg.Pool({ user: 'bb_test_reader' })
  t.after(() => db.end())
  await assert.rejects(
    db.query('SELECT * FROM publisher.schema_migrations'),
    (err) => ['42501', '42P01'].includes(err.code),
  )
  const end = Date.now() + 18 * 60000
  while (Date.now() < end) {
    let tick
    try {
      tick = JSON.parse(
        (await exec(process.execPath, [cmd, 'tick'], { env: runtime })).stdout,
      )
    } catch (err) {
      if (err.stderr?.trim() === 'HEAD_CHANGED') continue
      throw err
    }
    assert.notEqual(tick.scan.state, 'HALT')
    const result = await db.query(
      `SELECT p.id,encode(p.tx_hash,'hex') tx_hash,p.transport,b.number,encode(b.block_hash,'hex') block_hash,b.finalized,
      x.availability,x.structure_status,encode(x.batch_hash,'hex') batch_hash,octet_length(x.retained_blob) blob_bytes,x.verification_evidence,
      encode(e.event_id,'hex') event_id,e.sequence,v.verification,o.record_index FROM reader.publications p JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
      JOIN reader.publication_contents x ON x.publication_id=p.id JOIN reader.event_occurrences o ON o.publication_id=p.id
      JOIN reader.event_contents e ON e.context_id=o.context_id AND e.event_id=o.event_id JOIN reader.event_validation v ON v.context_id=e.context_id AND v.event_id=e.event_id
      WHERE p.context_id=$1 AND b.canonical AND b.finalized ORDER BY b.number,o.record_index`,
      [contextId],
    )
    if (result.rows.length) {
      const r = result.rows[0]
      assert.equal(r.transport, 'BLOB')
      assert.equal(r.blob_bytes, 131072)
      assert.equal(r.verification, 'VALID')
      assert.equal(r.structure_status, 'VALID')
      assert.equal(r.availability, 'AVAILABLE')
      const s = (
        await db.query(
          'SELECT last_number,finalized_number FROM reader.scan_cursors WHERE context_id=$1',
          [contextId],
        )
      ).rows[0]
      const projection = (
        await db.query(
          "SELECT finalized_sequence,encode(finalized_tip,'hex') AS tip FROM reader.lane_projections",
        )
      ).rows[0]
      assert.equal(projection?.finalized_sequence, '1')
      assert.equal(projection?.tip, r.event_id)
      const { id: localId, ...evidence } = r
      assert(localId)
      writeFileSync(
        join(dir, 'reader-recovery.json'),
        JSON.stringify(
          {
            firstScanBlock: JSON.parse(readFileSync(deployment)).firstScanBlock,
            scanner: s,
            projection,
            source: 'independent-el-cl',
            genesis: JSON.parse(readFileSync(deployment)).genesisHash,
            ...evidence,
          },
          null,
          2,
        ) + '\n',
      )
      return
    }
    if (
      tick.retrieval.state === 'UNAVAILABLE' ||
      tick.retrieval.state === 'CORRUPT'
    ) {
      const why = await db.query(
        'SELECT last_reason FROM reader.retrieval_jobs WHERE publication_id=$1',
        [tick.retrieval.publicationId],
      )
      throw Error('Retrieval failed: ' + why.rows[0].last_reason)
    }
    if (tick.scan.state === 'IDLE') await delay(4000)
  }
  throw Error('FINALITY_TIMEOUT')
})
