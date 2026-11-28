import { runArchive } from '@blobbus/archive/worker'
import { readerBlob } from './archive.js'
import { openArchive } from '@blobbus/archive'
import pg from 'pg'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { once } from 'node:events'
import { parseExactJson } from '@blobbus/config'
import { deliveryServer } from './delivery-api.js'
import { createSubscription } from './subscriptions.js'
import { readApplication, readBounded } from '@blobbus/config/files'
import { qualifiedSources } from '@blobbus/chain'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { HeaderScanner, provisionReader } from './scanner.js'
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
      const pinned = await pool.query(
        `SELECT 1 FROM reader.contexts c JOIN reader.scan_cursors s ON c.id=s.context_id
        WHERE c.id=$1 AND c.chain_id=$2 AND c.registry=$3 AND c.app_id=$4 AND s.manifest_digest=$5`,
        [
          ctx,
          String(manifest.domain.chainId),
          Buffer.from(manifest.domain.verifyingContract.slice(2), 'hex'),
          Buffer.from(manifest.appId.slice(2), 'hex'),
          Buffer.from(manifest.digest, 'hex'),
        ],
      )
      if (!pinned.rowCount) throw new Error('CONTEXT_MISMATCH')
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
      const app = deliveryServer(pool, auth, ctx, manifest.appId)
      const stop = () => {
        void app.close()
      }
      try {
        await app.listen({
          host: env('BB_BIND_HOST'),
          port: z.coerce.number().int().min(1).max(65535).parse(env('BB_PORT')),
        })
        process.once('SIGTERM', stop)
        process.once('SIGINT', stop)
        await once(app.server, 'close')
      } finally {
        process.removeListener('SIGTERM', stop)
        process.removeListener('SIGINT', stop)
        await app.close()
        await auth.end()
      }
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
    const scanner = new HeaderScanner(
      pool,
      ctx,
      manifest,
      source.rpc,
      source.sourceId,
    )
    const archive =
      process.env.BB_ARCHIVE_CONFIG_FILE ||
      process.env.BB_ARCHIVE_CREDENTIAL_FILE
        ? openArchive(
            env('BB_ARCHIVE_CONFIG_FILE'),
            env('BB_ARCHIVE_CREDENTIAL_FILE'),
            {
              genesisHash: source.genesisHash,
              registry: manifest.domain.verifyingContract,
              appId: manifest.appId,
            },
          )
        : undefined
    let stopping = false
    const stop = () => {
      stopping = true
    }
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    try {
      do {
        try {
          await source.checkDeployment()
          const scan = await scanner.scan()
          if (scan.state === 'HALT') {
            console.log(JSON.stringify(scan))
            break
          }
          const checkpointRescan = await scanner.recoverCheckpointRange()
          const retrieval = await verifyNext(
            pool,
            ctx,
            manifest,
            source.rpc,
            source.beacon,
            source.sourceId,
            archive,
          )
          const projection = await projectNext(pool, ctx)
          const checkpointChanges = await evaluateCheckpoints(pool, ctx)
          console.log(
            JSON.stringify({
              scan,
              retrieval,
              projection,
              checkpointRescan,
              checkpointChanges,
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
      archive?.close()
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
