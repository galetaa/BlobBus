import { telemetryFromEnvironment, workerMetrics } from '@blobbus/observability/telemetry'
import { workerLifecycle } from '@blobbus/config/worker-lifecycle'
import { serveReceipts } from './receipts.js'
import { z } from 'zod'
import { setTimeout as delay } from 'node:timers/promises'
import { readApplication, readBounded } from '@blobbus/config/files'
import { ConsumerRunner, ReaderClient, ReaderFailure } from '@blobbus/sdk'
import {
  migrateConsumer,
  openConsumer,
  ConsumerStore,
  gpuProjection,
} from './index.js'

function env(name: string) {
  const v = process.env[name]
  if (!v) throw new Error('MISSING_CONFIGURATION')
  return v
}
async function main() {
  process.umask(0o077)
  const action = z.enum(['migrate', 'tick', 'worker']).parse(process.argv[2]),
    path = env('BB_CONSUMER_SQLITE')
  if (action === 'migrate') {
    migrateConsumer(path)
    return
  }
  const manifest = readApplication(
    env('BB_APP_MANIFEST_FILE'),
    env('BB_APP_MANIFEST_SHA256'),
    env('BB_SCHEMA_DIR'),
  )
  const secret = (name: string) =>
    readBounded(env(name), 16384).toString('utf8').trim()
  const sub = z.uuid().parse(env('BB_SUBSCRIPTION_ID')),
    consumer = z.uuid().parse(env('BB_CONSUMER_ID'))
  const capacity = z.coerce
    .number()
    .int()
    .min(1)
    .max(500)
    .parse(env('BB_CONSUMER_CAPACITY'))
  const reader = new ReaderClient(
    process.env.BB_READER_ORIGIN ?? secret('BB_READER_ORIGIN_FILE'),
    secret('BB_CONSUMER_API_KEY_FILE'),
    sub,
  )
  const db = openConsumer(path),
    abort = new AbortController(),
    lifecycle = workerLifecycle(() => abort.abort())
  let receipts: Awaited<ReturnType<typeof serveReceipts>> | undefined
  const telemetry = telemetryFromEnvironment('demo-consumer')
  let closeMetrics: (() => Promise<void>) | undefined
  try {
    closeMetrics = await workerMetrics(telemetry)
    if (action === 'worker' && process.env.BB_CONSUMER_RECEIPT_KEY_FILE)
      receipts = await serveReceipts(path, sub, manifest.appId, secret('BB_CONSUMER_RECEIPT_KEY_FILE'))
    const store = new ConsumerStore(db, sub, manifest)
    const runner = new ConsumerRunner({
      subscriptionId: sub,
      consumerId: consumer,
      store,
      manifest,
      reader,
      handler: gpuProjection.handler,
      handlerVersion: gpuProjection.version,
      maxParallelLanes: capacity,
      signal: abort.signal,
    })
    do {
      try {
        const out = await telemetry.span('delivery.tick', { app_id: manifest.appId }, () => runner.tick(action === 'worker' ? 1000 : 0))
        lifecycle.ready(receipts?.port)
        if (out.received || out.recovered.acknowledged || action === 'tick')
          console.log(JSON.stringify(out))
      } catch (error) {
        if (abort.signal.aborted) break
        if (
          action !== 'worker' ||
          !(error instanceof ReaderFailure && error.retryable)
        )
          throw error
        console.error(error.code)
        await delay(1000)
      }
    } while (action === 'worker' && !abort.signal.aborted)
  } finally {
    await receipts?.close()
    await closeMetrics?.()
    lifecycle.close()
    db.close()
  }
}
main().catch((error) => {
  console.error(
    error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message)
      ? error.message
      : 'CONSUMER_FAILED',
  )
  process.exitCode = 1
})
