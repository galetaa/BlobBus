// Only used by with-minio.mjs against its disposable loopback bucket.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { URL } from 'node:url'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
} from '@aws-sdk/client-s3'
export async function damageFixture(t, baseline) {
  const configPath = process.env.BB_ARCHIVE_CONFIG_FILE
  const keyPath = process.env.BB_TEST_ARCHIVE_ADMIN_KEY_FILE
  assert.equal(dirname(configPath), dirname(keyPath))
  const cfg = JSON.parse(readFileSync(configPath))
  assert.equal(new URL(cfg.endpoint).hostname, '127.0.0.1')
  assert.equal(cfg.bucket, 'blobbus-test')
  const client = new S3Client({
    endpoint: cfg.endpoint,
    region: cfg.region,
    forcePathStyle: true,
    credentials: JSON.parse(readFileSync(keyPath)),
  })
  t.after(() => client.destroy())
  const p = baseline.publications[0],
    identity =
      [
        cfg.prefix,
        'v1',
        baseline.genesis,
        baseline.registry.toLowerCase(),
        baseline.appId,
      ].join('/') + '/'
  const get = async (Key) =>
    await (
      await client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key }))
    ).Body.transformToByteArray()
  const put = (Key, Body) =>
    client.send(new PutObjectCommand({ Bucket: cfg.bucket, Key, Body }))
  const manifest = JSON.parse(
    Buffer.from(
      await get(identity + 'manifests/' + p.proof.versionedHash + '.json'),
    ).toString(),
  )
  const key = identity + 'objects/' + manifest.sha256
  const original = await get(key)
  assert.equal(original.length, 131072)
  const damaged = Buffer.from(original)
  damaged[2] ^= 4
  await put(key, damaged)
  return { txHash: p.tx_hash, restore: () => put(key, original) }
}
