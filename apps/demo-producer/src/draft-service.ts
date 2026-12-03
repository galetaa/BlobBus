import { telemetryFromEnvironment } from '@blobbus/observability/telemetry'
import { waitForHttpShutdown } from '@blobbus/config/http-lifecycle'
import pg from 'pg'
import { z } from 'zod'
import { readBounded } from '@blobbus/config/files'
import { DraftCatalog } from './drafts.js'
import { DraftPages } from './draft-list.js'
import { JobServiceAuth } from './draft-auth.js'
import { draftServer } from './draft-api.js'
import { collectDraftMetrics } from './draft-metrics.js'
import type { ProducerStore } from './store.js'

export async function serveDrafts(store: ProducerStore) {
  const env = (name: string) => z.string().min(1).parse(process.env[name])
  const file = (name: string) =>
    readBounded(env(name), 16384).toString('utf8').trim()
  const scopes = z
    .array(z.enum(['jobs:read', 'jobs:write', 'jobs:publish']))
    .min(1)
    .max(3)
    .parse(env('BB_JOB_SERVICE_SCOPES').split(','))
  const secret = z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .parse(file('BB_DRAFT_CURSOR_KEY_FILE'))
  const service = file('BB_JOB_SERVICE_KEY_FILE')
  if (service === secret) throw new Error('SEPARATE_CURSOR_KEY_REQUIRED')
  const pool = new pg.Pool({
    connectionString: file('BB_JOB_AUTH_DB_URL_FILE'),
    max: 4,
    connectionTimeoutMillis: 5000,
  })
  const api = draftServer(
    new DraftCatalog(store),
    new DraftPages(store.db, Buffer.from(secret, 'hex')),
    new JobServiceAuth(pool, service, store.manifest.appId, scopes),
    telemetryFromEnvironment('demo-producer', async (registry) => {
      collectDraftMetrics(store, registry)
    }),
  )
  try {
    await api.listen({
      host: env('BB_BIND_HOST'),
      port: z.coerce
        .number()
        .int()
        .min(process.send ? 0 : 1)
        .max(65535)
        .parse(env('BB_PORT')),
    })
    await waitForHttpShutdown(api.server, () => api.close())
  } finally {
    await api.close()
    await pool.end()
  }
}
