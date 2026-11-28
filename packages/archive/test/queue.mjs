import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { URL, fileURLToPath } from 'node:url'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import pg from 'pg'
import { readApplication } from '@blobbus/config/files'
import { verifyEnvelope } from '@blobbus/config'
import { registryBatch, createElectraSidecar } from '@blobbus/chain'
import { BlobArchive } from '../dist/index.js'
import { archiveTick } from '../dist/worker.js'
import { migrateStore } from '../../db/dist/migrations.js'
test('A writer dying after S3 completion cannot supersede the new PostgreSQL lease', async (t) => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    runtime = new pg.Pool({ user: 'bb_test_publisher' })
  t.after(() => Promise.all([owner.end(), runtime.end()]))
  await migrateStore(owner, 'publisher')
  const fixture = new URL('../../../fixtures/gpu-v1/', import.meta.url)
  const app = readApplication(
    fileURLToPath(new URL('application.json', fixture)),
    readFileSync(new URL('application.sha256', fixture), 'utf8').trim(),
    fileURLToPath(new URL('../../config/schemas/', import.meta.url)),
  )
  const checked = await verifyEnvelope(
    JSON.parse(readFileSync(new URL('event.json', fixture))),
    app,
  )
  assert(checked.valid)
  const batch = registryBatch(checked.event.context, [checked.event]),
    m = createElectraSidecar(batch, 'electra')
  const raw = (v) => Buffer.from(v.slice(2), 'hex')
  const ctx = (
    await owner.query(
      'INSERT INTO publisher.contexts(chain_id,registry,app_id,deployment_start_block,protocol_version) VALUES($1,$2,$3,0,1) RETURNING id',
      [
        String(app.domain.chainId),
        raw(app.domain.verifyingContract),
        raw(app.appId),
      ],
    )
  ).rows[0].id
  const id = randomUUID()
  await runtime.query(
    "INSERT INTO publisher.batches(id,context_id,batch_hash,batch_bytes,byte_length,message_count,transport,policy_version,decision) VALUES($1,$2,$3,$4,$5,1,'BLOB',1,'{}')",
    [id, ctx, raw(batch.hash), raw(batch.bytes), batch.byteLength],
  )
  await runtime.query(
    'INSERT INTO publisher.archive_jobs(content_id,context_id) VALUES($1,$2)',
    [id, ctx],
  )
  const cfg = JSON.parse(readFileSync(process.env.BB_ARCHIVE_CONFIG_FILE))
  const archive = new BlobArchive(
    { ...cfg, prefix: cfg.prefix + '/queue' },
    JSON.parse(readFileSync(process.env.BB_ARCHIVE_WRITER_KEY_FILE)),
    {
      genesisHash: '0x' + '32'.repeat(32),
      appId: app.appId,
      registry: app.domain.verifyingContract,
    },
  )
  t.after(() => archive.close())
  const load = async (contentId) => {
    assert.equal(contentId, id)
    return {
      versionedHash: m.versionedHash,
      bytes: raw(m.sidecar.blob),
      commitment: m.sidecar.commitment,
      proof: m.sidecar.proof,
    }
  }
  const written = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const slow = archiveTick(
    runtime,
    'publisher',
    ctx,
    {
      put: async (...args) => {
        try {
          const result = await archive.put(...args)
          written.resolve()
          await resume.promise
          return result
        } catch (e) {
          written.reject(e)
          throw e
        }
      },
    },
    load,
  )
  // The original worker is stopped exactly between its final read-back and DB acknowledgement.
  try {
    await written.promise
    assert.equal(
      (await archiveTick(runtime, 'publisher', ctx, archive, load)).state,
      'IDLE',
    )
    await owner.query(
      "UPDATE publisher.archive_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE content_id=$1",
      [id],
    )
    assert.equal(
      (await archiveTick(runtime, 'publisher', ctx, archive, load)).state,
      'AVAILABLE',
    )
  } finally {
    resume.resolve()
  }
  await assert.rejects(slow, /ARCHIVE_LEASE_LOST/)
  const state = (
    await runtime.query(
      "SELECT state,attempts,encode(object_sha256,'hex') sha FROM publisher.archive_jobs WHERE content_id=$1",
      [id],
    )
  ).rows[0]
  assert.equal(state.state, 'AVAILABLE')
  assert.equal(state.attempts, '2')
  assert.equal(
    state.sha,
    (await archive.getBlob(m.versionedHash)).manifest.sha256,
  )
})
