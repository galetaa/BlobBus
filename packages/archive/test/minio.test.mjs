import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { fileURLToPath, URL } from 'node:url'
import process from 'node:process'
import { Buffer } from 'node:buffer'
import { BlobArchive } from '../dist/index.js'
import { readApplication } from '@blobbus/config/files'
import { verifyEnvelope, sha256Hex } from '@blobbus/config'
import { createElectraSidecar, registryBatch } from '@blobbus/chain'
import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  HeadObjectCommand,
  GetObjectRetentionCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3'
test('MinIO commit manifest, compare-and-create, incomplete copy, wrong context and corrupt stored blob', async (t) => {
  const fixture = new URL('../../../fixtures/gpu-v1/', import.meta.url)
  const app = readApplication(
    fileURLToPath(new URL('application.json', fixture)),
    readFileSync(new URL('application.sha256', fixture), 'utf8').trim(),
    fileURLToPath(new URL('../../config/schemas/', import.meta.url)),
  )
  const verified = await verifyEnvelope(
    JSON.parse(readFileSync(new URL('event.json', fixture))),
    app,
  )
  assert(verified.valid)
  const { sidecar, versionedHash } = createElectraSidecar(
    registryBatch(verified.event.context, [verified.event]),
    'electra',
  )
  const config = JSON.parse(readFileSync(process.env.BB_ARCHIVE_CONFIG_FILE)),
    credentials = JSON.parse(
      readFileSync(process.env.BB_ARCHIVE_CREDENTIAL_FILE),
    )
  const context = {
    genesisHash: '0x' + '42'.repeat(32),
    registry: app.domain.verifyingContract,
    appId: app.appId,
  }
  const store = new BlobArchive(
      config,
      JSON.parse(readFileSync(process.env.BB_ARCHIVE_WRITER_KEY_FILE)),
      context,
    ),
    reader = new BlobArchive(config, credentials, context)
  const admin = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: JSON.parse(
      readFileSync(process.env.BB_TEST_ARCHIVE_ADMIN_KEY_FILE),
    ),
  })
  t.after(() => {
    store.close()
    reader.close()
    admin.destroy()
  })
  const prefix =
    [
      config.prefix,
      'v1',
      context.genesisHash,
      context.registry,
      app.appId,
    ].join('/') + '/'
  const bytes = Buffer.from(sidecar.blob.slice(2), 'hex')
  const rawKey = 'objects/' + sha256Hex(bytes)
  const put = (key, value) =>
    admin.send(
      new PutObjectCommand({
        Bucket: config.bucket,
        Key: prefix + key,
        Body: value,
      }),
    )
  await assert.rejects(
    reader.put(versionedHash, bytes, sidecar.commitment, sidecar.proof),
    { code: 'ARCHIVE_UNAVAILABLE' },
  )
  const publish = () =>
    store.put(versionedHash, bytes, sidecar.commitment, sidecar.proof)
  // Simulate a crashed uploader with both byte objects committed but no completion record.
  await put('staging/' + sha256Hex(bytes), bytes)
  await put(rawKey, bytes)
  await assert.rejects(reader.getBlob(versionedHash), {
    code: 'ARCHIVE_MISSING',
  })
  const [first, second] = await Promise.all([publish(), publish()])
  assert.deepEqual(first, second)
  const restored = await reader.getBlob(versionedHash)
  assert.deepEqual(restored.bytes, bytes)
  assert.equal(restored.manifest.sha256, sha256Hex(bytes))
  const listing = await admin.send(
    new ListObjectsV2Command({ Bucket: config.bucket, Prefix: prefix }),
  )
  assert.equal(listing.KeyCount, 3)
  const key = { Bucket: config.bucket, Key: prefix + rawKey }
  const header = await admin.send(new HeadObjectCommand(key))
  assert(header.VersionId)
  const locked = await admin.send(
    new GetObjectRetentionCommand({ ...key, VersionId: header.VersionId }),
  )
  assert.equal(locked.Retention.Mode, 'GOVERNANCE')
  assert(
    locked.Retention.RetainUntilDate.getTime() -
      header.LastModified.getTime() >=
      90 * 86400000 - 1000,
  )
  const runtime = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: true,
    credentials: JSON.parse(
      readFileSync(process.env.BB_ARCHIVE_WRITER_KEY_FILE),
    ),
  })
  t.after(() => runtime.destroy())
  await assert.rejects(
    runtime.send(
      new DeleteObjectCommand({ ...key, VersionId: header.VersionId }),
    ),
    (e) => e.$metadata?.httpStatusCode === 403,
  )
  const changed = Buffer.from(bytes)
  changed[3] ^= 1
  await put(rawKey, changed)
  await assert.rejects(reader.getBlob(versionedHash), {
    code: 'ARCHIVE_CORRUPT',
  })
  await assert.rejects(publish(), { code: 'ARCHIVE_CORRUPT' })
  await put(rawKey, bytes)
  await put(
    'manifests/' + versionedHash + '.json',
    JSON.stringify({
      ...first,
      context: { ...context, appId: '0x' + 'ff'.repeat(32) },
    }),
  )
  await assert.rejects(reader.getBlob(versionedHash), {
    code: 'ARCHIVE_CORRUPT',
  })
  await put(
    'manifests/' + versionedHash + '.json',
    JSON.stringify({ ...first, proof: '0x' + 'ff'.repeat(48) }),
  )
  await assert.rejects(reader.getBlob(versionedHash), {
    code: 'ARCHIVE_CORRUPT',
  })
})
