import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts'
// Isolated S3 service for archive/recovery integration tests. Its caller supplies a pinned binary.
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:net'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { setTimeout as delay } from 'node:timers/promises'
import {
  S3Client,
  CreateBucketCommand,
  PutObjectLockConfigurationCommand,
} from '@aws-sdk/client-s3'
const [entry, ...args] = process.argv.slice(2)
if (!entry || !process.env.BB_MINIO_BIN)
  throw new Error('Set BB_MINIO_BIN and provide the test executable')
const dir = await mkdtemp(join(tmpdir(), 'bb-s3-'))
const credentials = {
  accessKeyId: randomBytes(16).toString('hex'),
  secretAccessKey: randomBytes(32).toString('hex'),
}
const socket = createServer()
socket.listen(0, '127.0.0.1')
await once(socket, 'listening')
const address = '127.0.0.1:' + socket.address().port
await new Promise((done) => socket.close(done))
const endpoint = 'http://' + address
const bucket = 'blobbus-test'
const s3 = new S3Client({
  endpoint,
  region: 'us-east-1',
  forcePathStyle: true,
  credentials,
  maxAttempts: 1,
})
let service
try {
  const config = join(dir, 's3.json'),
    key = join(dir, 'fixture-owner.json')
  await writeFile(key, JSON.stringify(credentials), { mode: 0o600 })
  await writeFile(
    config,
    JSON.stringify({ endpoint, bucket, region: 'us-east-1', prefix: 'bb' }),
    { mode: 0o600 },
  )
  service = spawn(
    process.env.BB_MINIO_BIN,
    [
      'server',
      '--address',
      address,
      '--console-address',
      '127.0.0.1:0',
      join(dir, 'data'),
    ],
    {
      env: {
        PATH: process.env.PATH,
        HOME: dir,
        MINIO_BROWSER: 'off',
        MINIO_ROOT_USER: credentials.accessKeyId,
        MINIO_ROOT_PASSWORD: credentials.secretAccessKey,
      },
      stdio: 'ignore',
    },
  )
  const ended = once(service, 'exit')
  await Promise.race([
    once(service, 'spawn'),
    ended.then(() => {
      throw new Error('MINIO_START_FAILED')
    }),
  ])
  const deadline = Date.now() + 30000
  for (;;) {
    if (service.exitCode !== null || Date.now() > deadline)
      throw new Error('MINIO_NOT_READY')
    const ready = await globalThis.fetch(endpoint + '/minio/health/ready', {
      signal: globalThis.AbortSignal.timeout(1000),
    }).then(response => response.ok, () => false)
    if (ready) {
      try {
        await s3.send(new CreateBucketCommand({
          Bucket: bucket,
          ObjectLockEnabledForBucket: true,
        }))
        break
      } catch (error) {
        // MinIO can serve the health endpoint before the S3 object layer opens.
        if (error?.$metadata?.httpStatusCode !== 503 || error.name !== 'XMinioServerNotInitialized')
          throw error
      }
    }
    await delay(150)
  }
  await s3.send(
    new PutObjectLockConfigurationCommand({
      Bucket: bucket,
      ObjectLockConfiguration: {
        ObjectLockEnabled: 'Enabled',
        Rule: { DefaultRetention: { Mode: 'GOVERNANCE', Days: 90 } },
      },
    }),
  )
  const sts = new STSClient({ endpoint, region: 'us-east-1', credentials })
  async function scoped(name, actions) {
    const result = await sts.send(
      new AssumeRoleCommand({
        RoleArn: 'arn:aws:iam::123456789012:role/' + name,
        RoleSessionName: name,
        DurationSeconds: 3600,
        Policy: JSON.stringify({
          Version: '2012-10-17',
          Statement: [
            {
              Effect: 'Allow',
              Action: actions,
              Resource: 'arn:aws:s3:::' + bucket + '/bb/*',
            },
            {
              Effect: 'Allow',
              Action: ['s3:ListBucket'],
              Resource: 'arn:aws:s3:::' + bucket,
            },
          ],
        }),
      }),
    )
    const c = result.Credentials,
      path = join(dir, name + '.json')
    await writeFile(
      path,
      JSON.stringify({
        accessKeyId: c.AccessKeyId,
        secretAccessKey: c.SecretAccessKey,
        sessionToken: c.SessionToken,
      }),
      { mode: 0o600 },
    )
    return path
  }
  let readerKey, writerKey
  try {
    readerKey = await scoped('archive-reader', ['s3:GetObject'])
    writerKey = await scoped('archive-writer', ['s3:GetObject', 's3:PutObject'])
  } finally {
    sts.destroy()
  }
  const test = spawn(entry, args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      BB_ARCHIVE_CONFIG_FILE: config,
      BB_ARCHIVE_CREDENTIAL_FILE: readerKey,
      BB_ARCHIVE_WRITER_KEY_FILE: writerKey,
      BB_TEST_ARCHIVE_ADMIN_KEY_FILE: key,
    },
  })
  const [code] = await once(test, 'exit')
  process.exitCode = code ?? 1
} finally {
  s3.destroy()
  if (
    service?.pid &&
    service.exitCode === null &&
    service.signalCode === null
  ) {
    const done = once(service, 'exit')
    service.kill('SIGTERM')
    await done
  }
  await rm(dir, { recursive: true, force: true })
}
