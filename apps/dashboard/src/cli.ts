import { once } from 'node:events'
import { z } from 'zod'
import pg from 'pg'
import { ReaderEventClient } from '@blobbus/sdk/reader-event'
import { OwnerUsers } from './users.js'
import { readApplication, readBounded } from '@blobbus/config/files'
import { parseExactJson } from '@blobbus/config'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { DashboardAuth } from './auth.js'
import { Passwords } from './password.js'
import { browserOrigin, dashboardServer } from './server.js'

const env = (name: string) => z.string().min(1).parse(process.env[name])
const file = (name: string) =>
  readBounded(env(name), 16384).toString('utf8').trim()
async function main() {
  const pool = new pg.Pool({
    connectionString: file('BB_CONTROL_DB_URL_FILE'),
    max: 5,
    connectionTimeoutMillis: 5000,
  })
  try {
    const key = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(file('BB_SESSION_KEY_FILE'))
    const auth = new DashboardAuth(
      pool,
      await Passwords.create(),
      Buffer.from(key, 'hex'),
      readApplication(
        env('BB_APP_MANIFEST_FILE'),
        env('BB_APP_MANIFEST_SHA256'),
        env('BB_SCHEMA_DIR'),
      ),
    )
    const action = process.argv[2]
    if (action === 'bootstrap-owner') {
      const profile = parseExactJson(
        readBounded(env('BB_OWNER_PROFILE_FILE'), 32768),
        32768,
      )
      const secret = readBounded(env('BB_OWNER_PASSWORD_FILE'), 1024).toString(
        'utf8',
      )
      console.log(
        JSON.stringify({ ownerId: await auth.bootstrap(profile, secret) }),
      )
      return
    }
    if (action !== 'serve' && action !== 'serve-ui')
      throw new Error('INVALID_COMMAND')
    const origin = env('BB_PUBLIC_ORIGIN'),
      profile = z
        .enum(['local-demo', 'prod-like', 'course-demo'])
        .parse(env('BB_PROFILE')),
      local = profile === 'local-demo'
    const cfg = browserOrigin(origin, local),
      host = env('BB_BIND_HOST')
    if (cfg.cookie === 'bb_local_session') {
      if (!['127.0.0.1', '::1', 'localhost'].includes(host))
        throw new Error('LOOPBACK_REQUIRED')
      console.warn('Local-demo HTTP session cookie enabled on loopback.')
    }
    const receiptKey = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(file('BB_CONTROL_DIGEST_KEY_FILE'))
    if (receiptKey === key)
      throw new Error('SEPARATE_CONTROL_DIGEST_KEY_REQUIRED')
    const users = new OwnerUsers(auth, Buffer.from(receiptKey, 'hex'))
    const reader = process.env.BB_READER_ORIGIN
      ? new ReaderEventClient(
          env('BB_READER_ORIGIN'),
          file('BB_READER_API_KEY_FILE'),
          auth.manifest,
        )
      : undefined
    const api = dashboardServer(
      auth,
      new JobDraftClient(env('BB_JOB_ORIGIN'), file('BB_JOB_SERVICE_KEY_FILE')),
      origin,
      users,
      local,
      reader,
    )
    if (action === 'serve-ui')
      await (
        await import('./web.js')
      ).mountWeb(api, profile, process.env.BB_DEPLOYMENT_NAME ?? 'BlobBus')
    await api.listen({
      host,
      port: z.coerce.number().int().min(1).max(65535).parse(env('BB_PORT')),
    })
    const stop = () => {
      void api.close()
    }
    try {
      process.once('SIGTERM', stop)
      process.once('SIGINT', stop)
      await once(api.server, 'close')
    } finally {
      process.off('SIGTERM', stop)
      process.off('SIGINT', stop)
      await api.close()
    }
  } finally {
    await pool.end()
  }
}
main().catch(() => {
  console.error('DASHBOARD_COMMAND_FAILED')
  process.exitCode = 1
})
