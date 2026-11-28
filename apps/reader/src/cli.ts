import pg from 'pg'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { readApplication, readBounded } from '@blobbus/config/files'
import { qualifiedSources } from '@blobbus/chain'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { HeaderScanner, provisionReader } from './scanner.js'
import { projectNext } from './projections.js'
import { verifyNext } from './verifier-store.js'

function env(name: string) {
  const value = process.env[name]
  if (!value) throw new Error('MISSING_CONFIGURATION')
  return value
}
async function run() {
  const action = process.argv[2]
  if (!['provision', 'tick', 'worker'].includes(action ?? ''))
    throw new Error('INVALID_ARGUMENTS')
  const manifest = readApplication(
    env('BB_APP_MANIFEST_FILE'),
    env('BB_APP_MANIFEST_SHA256'),
    env('BB_SCHEMA_DIR'),
  )
  const source = qualifiedSources(manifest, env)
  const pool = new pg.Pool({
    connectionString: readBounded(
      env(
        action === 'provision'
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
          const retrieval = await verifyNext(
            pool,
            ctx,
            manifest,
            source.rpc,
            source.beacon,
            source.sourceId,
          )
          const projection = await projectNext(pool, ctx)
          console.log(JSON.stringify({ scan, retrieval, projection }))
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
