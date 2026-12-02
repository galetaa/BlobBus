import { performance } from 'node:perf_hooks'
import { telemetryFromEnvironment, workerMetrics } from '@blobbus/observability/telemetry'
import { readerCollector } from '@blobbus/observability/collectors'
import { observeRpc } from '@blobbus/observability/rpc'
import { retrievalSource } from '@blobbus/config/reader-view'
import { readerContext, readerReadiness } from './health.js'
import { runArchive } from '@blobbus/archive/worker'
import { exportArchiveRange } from './archive-export.js'
import { readerBlob } from './archive.js'
import { readerArchives } from './archive.js'
import pg from 'pg'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { waitForHttpShutdown } from '@blobbus/config/http-lifecycle'
import { parseExactJson } from '@blobbus/config'
import { deliveryServer } from './delivery-api.js'
import { createSubscription } from './subscriptions.js'
import { readApplication, readBounded } from '@blobbus/config/files'
import { qualifiedSources } from '@blobbus/chain'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { HeaderScanner, provisionReader } from './scanner.js'
import { runRecovery } from './recovery-operations.js'
import { evaluateCheckpoints } from './checkpoints.js'
import { projectNext } from './projections.js'
import { verifyNext } from './verifier-store.js'

function env(name: string) {
  const value = process.env[name]
  if (!value) throw new Error('MISSING_CONFIGURATION')
  return value
}
async function run() {
  const action = process.argv[2]
  if (
    ![
      'provision',
      'tick',
      'worker',
      'archive-tick',
      'archive-worker',
      'archive-export',
      'serve',
      'provision-subscription',
    ].includes(action ?? '')
  )
    throw new Error('INVALID_ARGUMENTS')
  const manifest = readApplication(
    env('BB_APP_MANIFEST_FILE'),
    env('BB_APP_MANIFEST_SHA256'),
    env('BB_SCHEMA_DIR'),
  )
  const pool = new pg.Pool({
    connectionString: readBounded(
      env(
        action === 'provision' || action === 'provision-subscription'
          ? 'BB_MIGRATION_DB_URL_FILE'
          : 'BB_READER_DB_URL_FILE',
      ),
      16384,
    )
      .toString('utf8')
      .trim(),
    max: 6,
    connectionTimeoutMillis: 5000,
  })
  try {
    if (action === 'serve' || action === 'provision-subscription') {
      const ctx = z.uuid().parse(env('BB_READER_CONTEXT_ID'))
      await verifyStore(pool, 'reader')
      if ((await readerContext(pool, ctx, manifest)) === 'CONTEXT_MISMATCH')
        throw new Error('CONTEXT_MISMATCH')
      if (action === 'provision-subscription') {
        const spec = parseExactJson(
          readBounded(env('BB_SUBSCRIPTION_FILE'), 32768),
          32768,
        )
        console.log(
          JSON.stringify({
            subscriptionId: await createSubscription(pool, ctx, spec),
          }),
        )
        return
      }
      const auth = new pg.Pool({
        connectionString: readBounded(
          env('BB_DELIVERY_AUTH_DB_URL_FILE'),
          16384,
        )
          .toString('utf8')
          .trim(),
        max: 4,
        connectionTimeoutMillis: 5000,
      })
      const ready = readerReadiness(pool, auth, ctx, manifest, async () => {
        await qualifiedSources(manifest, env).checkDeployment()
      })
      const recoveryFile = process.env.BB_READER_CONTROL_KEY_FILE
      const recovery = recoveryFile
        ? {
            key: readBounded(recoveryFile, 128).toString('utf8').trim(),
            sources: z
              .array(retrievalSource)
              .min(1)
              .max(3)
              .parse(
                (process.env.BB_RETRIEVAL_ALLOWED_SOURCES ?? 'network').split(
                  ',',
                ),
              ),
          }
        : undefined
      const app = deliveryServer(
        pool,
        auth,
        ctx,
        manifest.appId,
        ready,
        recovery,
        telemetryFromEnvironment('reader', readerCollector(pool, ctx)),
      )
      try {
        await app.listen({
          host: env('BB_BIND_HOST'),
          port: z.coerce
            .number()
            .int()
            .min(process.send ? 0 : 1)
            .max(65535)
            .parse(env('BB_PORT')),
        })
        await waitForHttpShutdown(app.server, () => app.close())
      } finally {
        await app.close()
        await auth.end()
      }
      return
    }
    if (action === 'archive-export') {
      await verifyStore(pool, 'reader')
      const ctx = z.uuid().parse(env('BB_READER_CONTEXT_ID'))
      console.log(
        JSON.stringify(await exportArchiveRange(pool, manifest, ctx, env)),
      )
      return
    }
    if (action === 'archive-tick' || action === 'archive-worker') {
      await verifyStore(pool, 'reader')
      const ctx = z.uuid().parse(env('BB_READER_CONTEXT_ID'))
      await runArchive(
        pool,
        'reader',
        ctx,
        manifest,
        env,
        action === 'archive-worker',
        (id) => readerBlob(pool, ctx, id),
      )
      return
    }
    const source = qualifiedSources(manifest, env)
    await source.checkDeployment()
    if (action === 'provision') {
      await migrateStore(pool, 'reader')
      console.log(
        JSON.stringify({
          contextId: await provisionReader(
            pool,
            manifest,
            source.firstScanBlock,
          ),
        }),
      )
      return
    }
    await verifyStore(pool, 'reader')
    const ctx = z.uuid().parse(env('BB_READER_CONTEXT_ID'))
    const telemetry = telemetryFromEnvironment('reader', readerCollector(pool, ctx, () => observed.head()))
    const observed = observeRpc(telemetry, source.rpc)
    const closeMetrics = await workerMetrics(telemetry)
    const scanner = new HeaderScanner(
      pool,
      ctx,
      manifest,
      observed.rpc,
      source.sourceId,
    )
    const archives = readerArchives(
      {
        genesisHash: source.genesisHash,
        registry: manifest.domain.verifyingContract,
        appId: manifest.appId,
      },
      process.env,
    )
    let notified = false
    let stopping = process.env.BB_SUPERVISED === '1' && !process.connected
    const stop = () => {
      stopping = true
    }
    process.once('disconnect', stop)
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    try {
      do {
        if (stopping) break
        try {
          await source.checkDeployment()
          const scan = await telemetry.span('reader.scan', { app_id: manifest.appId }, () => scanner.scan())
          if (scan.state === 'HALT') {
            telemetry.alerts.update({ finalityConflict: true })
            console.log(JSON.stringify(scan))
            break
          }
          const checkpointRescan = await scanner.recoverCheckpointRange()
          const retrievalStarted = performance.now()
          const retrieval = await telemetry.span('publication.retrieve', { app_id: manifest.appId }, () => verifyNext(
            pool,
            ctx,
            manifest,
            observed.rpc,
            source.beacon,
            source.sourceId,
            archives.sources,
          ))
          if (retrieval.state !== 'IDLE') telemetry.registry.observe('archive_fetch_seconds', Math.max(0, performance.now() - retrievalStarted) / 1000)
          if (retrieval.state === 'CORRUPT') telemetry.alerts.update({ corruptPublications: 1 })
          const projection = await projectNext(pool, ctx)
          const checkpointChanges = await evaluateCheckpoints(pool, ctx)
          const operatorRecovery = await runRecovery(pool, ctx, scanner)
          if (telemetry.enabled) await telemetry.collect()
          // REWOUND only removed the abandoned suffix. A subsequent scan must
          // check the surviving prefix and index the replacement before startup completes.
          if (
            scan.state !== 'REWOUND' &&
            !notified &&
            process.send &&
            process.connected
          ) {
            notified = true
            process.send({ state: 'RUNNING' }, (error: Error | null) => {
              if (error) stop()
            })
          }
          console.log(
            JSON.stringify({
              scan,
              retrieval,
              projection,
              checkpointRescan,
              checkpointChanges,
              operatorRecovery,
            }),
          )
        } catch (error) {
          if (action !== 'worker') throw error
          console.error(
            error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message)
              ? error.message
              : 'READER_UNAVAILABLE',
          )
        }
        if (action === 'worker' && !stopping) await delay(1000)
      } while (action === 'worker' && !stopping)
    } finally {
      archives.close()
      await closeMetrics()
      process.removeListener('disconnect', stop)
      process.removeListener('SIGINT', stop)
      process.removeListener('SIGTERM', stop)
    }
  } finally {
    await pool.end()
  }
}
run().catch((error) => {
  console.error(
    error instanceof Error && /^[A-Z_]{1,80}$/.test(error.message)
      ? error.message
      : 'READER_STARTUP_FAILED',
  )
  process.exitCode = 1
})
