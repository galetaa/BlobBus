import assert from 'node:assert/strict'
import test from 'node:test'
import { testDatabaseUrl } from '../../../../packages/db/test/connection.mjs'
import { readFile, mkdtemp, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { URL, fileURLToPath } from 'node:url'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import pg from 'pg'
import { verifyEnvelope, sha256Hex } from '@blobbus/config'
import { readApplication } from '@blobbus/config/files'
import { migrateStore } from '@blobbus/db/migrations'
import { openArchive } from '@blobbus/archive'
import { registryBatch, createElectraSidecar } from '@blobbus/chain'
import { provisionReader } from '../../dist/scanner.js'

const exec = promisify(execFile)
test('A complete finalized range can be recovered from a second MinIO server with read-only credentials', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'bb-range-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const sql = new pg.Pool({ user: 'bb_test_migrator' })
  t.after(() => sql.end())
  await migrateStore(sql, 'reader')
  const fixtures = fileURLToPath(
    new URL('../../../../fixtures/gpu-v1/', import.meta.url),
  )
  const schemas = fileURLToPath(
    new URL('../../../../packages/config/schemas/', import.meta.url),
  )
  const appPath = join(fixtures, 'application.json'),
    digest = sha256Hex(await readFile(appPath))
  const app = readApplication(appPath, digest, schemas)
  const verified = await verifyEnvelope(
    JSON.parse(await readFile(join(fixtures, 'event.json'))),
    app,
  )
  assert(verified.valid)
  const { sidecar, versionedHash } = createElectraSidecar(
    registryBatch(verified.event.context, [verified.event]),
    'electra',
  )
  const identity = {
    genesisHash: '0x' + '01'.repeat(32),
    registry: app.domain.verifyingContract,
    appId: app.appId,
  }
  const writer = openArchive(
    process.env.BB_ARCHIVE_CONFIG_FILE,
    process.env.BB_ARCHIVE_WRITER_KEY_FILE,
    identity,
  )
  const saved = openArchive(
    process.env.BB_ARCHIVE_SECONDARY_CONFIG_FILE,
    process.env.BB_TEST_BACKUP_READER_KEY_FILE,
    identity,
  )
  t.after(() => {
    writer.close()
    saved.close()
  })
  const bytes = Buffer.from(sidecar.blob.slice(2), 'hex')
  await writer.put(versionedHash, bytes, sidecar.commitment, sidecar.proof)
  const hash = '0x' + 'cc'.repeat(32)
  const ctx = await provisionReader(sql, app, '1'),
    chain = String(app.domain.chainId)
  await sql.query(
    `INSERT INTO reader.chain_blocks(chain_id,block_hash,number,parent_hash,timestamp,source_id,canonical,finalized) VALUES($1,$2,1,$3,1,'fixture',true,true)`,
    [chain, Buffer.from(hash.slice(2), 'hex'), Buffer.alloc(32)],
  )
  const id = (
    await sql.query(
      `INSERT INTO reader.publications(context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
    VALUES($1,$2,$3,$4,0,0,'BLOB',$5,'{}','',$6,true,true) RETURNING id`,
      [
        ctx,
        chain,
        Buffer.from(hash.slice(2), 'hex'),
        Buffer.alloc(32, 80),
        Buffer.alloc(20, 17),
        { versionedHash },
      ],
    )
  ).rows[0].id
  await sql.query(
    `INSERT INTO reader.publication_contents(publication_id,availability,verification_evidence) VALUES($1,'AVAILABLE',$2)`,
    [id, { versionedHash }],
  )
  await sql.query(
    'UPDATE reader.scan_cursors SET last_hash=$1,last_number=1,finalized_hash=$1,finalized_number=1 WHERE context_id=$2',
    [Buffer.from(hash.slice(2), 'hex'), ctx],
  )
  const deployment = {
    genesisHash: identity.genesisHash,
    chainId: chain,
    registryAddress: identity.registry,
    firstScanBlock: '1',
    deploymentBlockNumber: '1',
    deploymentBlockHash: hash,
    runtimeBytecodeHash: '0x' + 'ad'.repeat(32),
    activeFork: 'electra',
    wrapper: 'EIP-4844 v0',
  }
  const deploymentPath = join(dir, 'deployment.json'),
    dsn = join(dir, 'reader.url')
  await writeFile(deploymentPath, JSON.stringify(deployment))
  await writeFile(
    dsn,
    testDatabaseUrl('bb_test_reader'),
    { mode: 0o600 },
  )
  const env = {
    ...process.env,
    BB_APP_MANIFEST_FILE: appPath,
    BB_APP_MANIFEST_SHA256: digest,
    BB_SCHEMA_DIR: schemas,
    BB_READER_CONTEXT_ID: ctx,
    BB_READER_DB_URL_FILE: dsn,
    BB_DEPLOYMENT_MANIFEST_FILE: deploymentPath,
    BB_DEPLOYMENT_MANIFEST_SHA256: sha256Hex(await readFile(deploymentPath)),
    BB_ARCHIVE_EXPORT_DIR: dir,
    BB_ARCHIVE_FIRST_BLOCK: '1',
    BB_ARCHIVE_LAST_BLOCK: '1',
  }
  const run = async (extra = {}) =>
    JSON.parse(
      (
        await exec(
          process.execPath,
          [
            fileURLToPath(new URL('../../dist/cli.js', import.meta.url)),
            'archive-export',
          ],
          { env: { ...env, ...extra } },
        )
      ).stdout,
    )
  const proof = await run()
  assert.equal(proof.occurrences, '1')
  const record = await readFile(join(proof.path, 'inventory.jsonl'))
  assert.equal(proof.sha256, sha256Hex(record))
  const [header, item] = record
    .toString()
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(header.lastHash, hash)
  assert.equal(item.versionedHash, versionedHash)
  assert.equal(item.sha256, sha256Hex(bytes))
  assert.deepEqual((await saved.getBlob(versionedHash)).bytes, bytes)
  t.diagnostic(
    JSON.stringify({
      occurrences: proof.occurrences,
      inventorySha256: proof.sha256,
      versionedHash,
      rawSha256: item.sha256,
      bytes: item.byteLength,
    }),
  )
  const repeat = await run()
  assert.equal(repeat.sha256, proof.sha256)
  const before = (await readdir(dir)).sort()
  await assert.rejects(
    run({ BB_ARCHIVE_LAST_BLOCK: '2' }),
    /FINALIZED_RANGE_UNAVAILABLE/,
  )
  await assert.rejects(
    run({ BB_ARCHIVE_SECONDARY_CONFIG_FILE: env.BB_ARCHIVE_CONFIG_FILE }),
    /DISTINCT_BACKUP_BUCKET_REQUIRED/,
  )
  const missing = '0x01' + 'ef'.repeat(31)
  const extra = (
    await sql.query(
      `INSERT INTO reader.publications(context_id,chain_id,block_hash,tx_hash,transaction_index,log_index,transport,publisher,topics,log_data,advertised,receipt_status,direct_call)
    SELECT context_id,chain_id,block_hash,tx_hash,transaction_index,1,transport,publisher,topics,log_data,$2,receipt_status,direct_call
    FROM reader.publications WHERE id=$1 RETURNING id`,
      [id, { versionedHash: missing }],
    )
  ).rows[0]
  await sql.query(
    "INSERT INTO reader.publication_contents(publication_id,availability,verification_evidence) VALUES($1,'AVAILABLE',$2)",
    [extra.id, { versionedHash: missing }],
  )
  await assert.rejects(run(), /ARCHIVE_MISSING/)
  assert.deepEqual((await readdir(dir)).sort(), before)
  await sql.query(
    "UPDATE reader.publication_contents SET verification_evidence='{}' WHERE publication_id=$1",
    [id],
  )
  await assert.rejects(run(), /PROTECTED_BLOB_UNVERIFIED/)
  assert.deepEqual((await readdir(dir)).sort(), before)
})
