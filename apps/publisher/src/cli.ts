import pg from 'pg'
import { readApplication, readBounded } from '@blobbus/config/files'
import { parseExactJson } from '@blobbus/config'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { z } from 'zod'
import { admissionPolicy, provisionContext } from './policy.js'
import { AdmissionStore } from './admission.js'
import { ApiKeyAuth } from './auth.js'
import { publisherServer } from './server.js'

function env(name: string): string {
  const v = process.env[name]
  if (!v) throw new Error('MISSING_CONFIGURATION')
  return v
}
function pool(name: string) {
  return new pg.Pool({
    connectionString: readBounded(env(name), 16384).toString('utf8').trim(),
    max: 8,
    connectionTimeoutMillis: 5000,
  })
}
async function main() {
  const action = process.argv[2]
  const manifest = readApplication(
    env('BB_APP_MANIFEST_FILE'),
    env('BB_APP_MANIFEST_SHA256'),
    env('BB_SCHEMA_DIR'),
  )
  const config = admissionPolicy(
    manifest,
    parseExactJson(readBounded(env('BB_ADMISSION_POLICY_FILE'), 8192), 8192),
  )
  if (action === 'provision') {
    const db = pool('BB_MIGRATION_DB_URL_FILE')
    try {
      await migrateStore(db, 'publisher')
      const contextId = await provisionContext(
        db,
        manifest,
        config,
        env('BB_DEPLOYMENT_START_BLOCK'),
      )
      console.log(
        JSON.stringify({ contextId, policyVersion: config.policy.version }),
      )
    } finally {
      await db.end()
    }
    return
  }
  if (action !== 'serve') throw new Error('INVALID_ARGUMENTS')
  const ctx = z.uuid().parse(env('BB_CONTEXT_ID'))
  const db = pool('BB_PUBLISHER_DB_URL_FILE'),
    auth = pool('BB_INTAKE_AUTH_DB_URL_FILE')
  try {
    await verifyStore(db, 'publisher')
    const app = publisherServer(
      new AdmissionStore(db, ctx, manifest, config),
      new ApiKeyAuth(auth),
      Number(env('BB_REQUESTS_PER_SECOND')),
    )
    app.addHook('onClose', async () => {
      await Promise.all([db.end(), auth.end()])
    })
    const port = z.coerce.number().int().min(1).max(65535).parse(env('BB_PORT'))
    await app.listen({ host: env('BB_BIND_HOST'), port })
    for (const signal of ['SIGINT', 'SIGTERM'] as const)
      process.once(signal, () => {
        void app.close()
      })
  } catch (error) {
    await Promise.all([db.end(), auth.end()])
    throw error
  }
}
main().catch(() => {
  console.error('PUBLISHER_STARTUP_FAILED')
  process.exitCode = 1
})
