import { telemetryFromEnvironment } from '@blobbus/observability/telemetry'
import { PublisherPolicyClient } from '@blobbus/sdk/publisher-policy'
import { CloudMembers } from './cloud-members.js'
import { WorkspaceCloud } from './cloud.js'
import { cloudPool } from '@blobbus/db/cloud'
import { waitForHttpShutdown } from '@blobbus/config/http-lifecycle'
import { verifyStore } from '@blobbus/db/migrations'
import { z } from 'zod'
import pg from 'pg'
import { ReaderEventClient } from '@blobbus/sdk/reader-event'
import { OwnerUsers } from './users.js'
import { readApplication, readBounded } from '@blobbus/config/files'
import { parseExactJson } from '@blobbus/config'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { DashboardAuth } from './auth.js'
import { Passwords } from './password.js'
import { readSetupKey } from './initial-setup.js'
import { listenDashboard } from './listen.js'
import { gatewayTransport, dashboardServer } from './server.js'

const env = (name: string) => z.string().min(1).parse(process.env[name])
const file = (name: string) =>
  readBounded(env(name), 16384).toString('utf8').trim()
let startupStage = 'CONFIGURATION'
async function main() {
  const pool = new pg.Pool({
    connectionString: file('BB_CONTROL_DB_URL_FILE'),
    max: 5,
    connectionTimeoutMillis: 5000,
  })
  try {
    startupStage = 'DATABASE'
    await verifyStore(pool, 'control')
    startupStage = 'AUTHENTICATION'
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
    if (action === 'setup-status') {
      console.log(JSON.stringify({ setupRequired: !(await auth.hasOwner()) }))
      return
    }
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
    const enabled =
      z.enum(['true', 'false']).parse(process.env.CLOUD_ENABLED ?? 'false') ===
      'true'
    const installation = enabled
      ? {
          id: z.uuid().parse(env('CLOUD_INSTALLATION_ID')),
          chainId: String(auth.manifest.domain.chainId),
          registry: auth.manifest.domain.verifyingContract,
          appIds: [auth.manifest.appId],
          moderationWorkspaceIds: z
            .array(z.uuid())
            .max(100)
            .parse(
              process.env.CLOUD_MODERATION_WORKSPACES_FILE
                ? parseExactJson(
                    readBounded(
                      process.env.CLOUD_MODERATION_WORKSPACES_FILE,
                      8192,
                    ),
                    8192,
                  )
                : [],
            ),
        }
      : undefined
    if (action === 'cloud-provision' || action === 'cloud-reconcile') {
      if (!installation) throw new Error('CLOUD_DISABLED')
      const identity = await auth.session(
        file('CLOUD_OWNER_SESSION_FILE'),
        file('CLOUD_OWNER_CSRF_FILE'),
      )
      const provision = cloudPool('provision')
      try {
        if (action === 'cloud-reconcile') {
          const { workspaceId } = z
            .strictObject({ workspaceId: z.uuid() })
            .parse(
              parseExactJson(
                readBounded(env('CLOUD_WORKSPACE_COMMAND_FILE'), 8192),
                8192,
              ),
            )
          const service = new CloudMembers(
            pool,
            provision,
            installation,
            Buffer.from(
              z
                .string()
                .regex(/^[0-9a-f]{64}$/)
                .parse(file('BB_CONTROL_DIGEST_KEY_FILE')),
              'hex',
            ),
          )
          let after: string | null = null,
            disabled = 0
          do {
            const current = await auth.session(
              file('CLOUD_OWNER_SESSION_FILE'),
              file('CLOUD_OWNER_CSRF_FILE'),
            )
            const page = await service.cleanupPage(current, workspaceId, after)
            disabled += page.changed
            after = page.next
          } while (after)
          console.log(JSON.stringify({ workspaceId, disabled }))
          return
        }
        const { bootstrapWorkspace } = await import('./cloud-bootstrap.js')
        console.log(
          JSON.stringify(
            await bootstrapWorkspace(
              provision,
              installation,
              identity,
              parseExactJson(
                readBounded(env('CLOUD_WORKSPACE_COMMAND_FILE'), 8192),
                8192,
              ),
              Buffer.from(
                z
                  .string()
                  .regex(/^[0-9a-f]{64}$/)
                  .parse(file('BB_CONTROL_DIGEST_KEY_FILE')),
                'hex',
              ),
            ),
          ),
        )
      } finally {
        await provision.end()
      }
      return
    }
    if (action !== 'serve' && action !== 'serve-ui')
      throw new Error('INVALID_COMMAND')
    startupStage = 'GATEWAY'
    const origin = env('BB_PUBLIC_ORIGIN'),
      profile = z
        .enum(['local-demo', 'local-full', 'prod-like', 'course-demo'])
        .parse(env('BB_PROFILE')),
      host = env('BB_BIND_HOST'),
      local = gatewayTransport(
        profile,
        origin,
        host,
        process.env.BB_ALLOW_LOCAL_HTTP,
        process.env.BB_TAILSCALE_ORIGIN,
      )
    if (local)
      console.warn('Local-demo HTTP session cookie enabled on the configured private address.')
    const receiptKey = z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .parse(file('BB_CONTROL_DIGEST_KEY_FILE'))
    if (receiptKey === key)
      throw new Error('SEPARATE_CONTROL_DIGEST_KEY_REQUIRED')
    const users = new OwnerUsers(
      auth,
      Buffer.from(receiptKey, 'hex'),
      profile === 'local-demo' ? 'local-demo' : 'prod-like',
    )
    const reader = process.env.BB_READER_ORIGIN
      ? new ReaderEventClient(
          env('BB_READER_ORIGIN'),
          file('BB_READER_API_KEY_FILE'),
          auth.manifest,
          process.env.BB_READER_CONTROL_KEY_FILE
            ? file('BB_READER_CONTROL_KEY_FILE')
            : undefined,
        )
      : undefined
    startupStage = 'CLOUD'
    const remote = installation
      ? new WorkspaceCloud(
          cloudPool('runtime'),
          installation,
          Buffer.from(receiptKey, 'hex'),
        )
      : undefined
    const members =
      installation && installation.moderationWorkspaceIds.length
        ? new CloudMembers(
            pool,
            cloudPool('provision'),
            installation,
            Buffer.from(receiptKey, 'hex'),
          )
        : undefined
    startupStage = 'HTTP_API'
    const api = dashboardServer(
      auth,
      new JobDraftClient(env('BB_JOB_ORIGIN'), file('BB_JOB_SERVICE_KEY_FILE')),
      origin,
      users,
      local,
      reader,
      remote,
      members,
      process.env.BB_POLICY_ORIGIN
        ? new PublisherPolicyClient(
            env('BB_POLICY_ORIGIN'),
            file('BB_POLICY_SERVICE_KEY_FILE'),
            auth.manifest.appId,
          )
        : undefined,
      process.env.BB_CONSUMER_RECEIPT_ORIGIN ? {
        origin: env('BB_CONSUMER_RECEIPT_ORIGIN'),
        key: file('BB_CONSUMER_RECEIPT_KEY_FILE'),
      } : undefined,
      await readSetupKey(process.env.BB_SETUP_KEY_FILE),
      telemetryFromEnvironment('dashboard'),
      process.env.BB_TAILSCALE_ORIGIN,
      process.env.BB_TAILSCALE_DNS_NAME,
    )
    if (members) api.addHook('onClose', async () => members.remote.end())
    if (remote) api.addHook('onClose', async () => remote.db.end())
    startupStage = 'WEB_ASSETS'
    if (action === 'serve-ui')
      await (
        await import('./web.js')
      ).mountWeb(
        api,
        profile,
        process.env.BB_DEPLOYMENT_NAME ?? 'BlobBus',
        local,
      )
    try {
      startupStage = 'LISTEN'
      const port = z.coerce.number().int().min(1).max(65535).parse(env('BB_PORT'))
      await listenDashboard(api, host, port, !!process.env.BB_TAILSCALE_ORIGIN)
      startupStage = 'RUNNING'
      await waitForHttpShutdown(api.server, () => api.close())
    } finally {
      await api.close()
    }
  } finally {
    await pool.end()
  }
}
main().catch((error: unknown) => {
  // Only fixed stage names and explicitly allowed codes may leave the child.
  // A raw exception can contain DSNs, file paths or other secrets.
  const candidate = (error as NodeJS.ErrnoException | undefined)?.code
  const message = error instanceof Error ? error.message : ''
  const allowed = ['EADDRINUSE', 'EADDRNOTAVAIL', 'EACCES', 'ECONNREFUSED', 'ENOENT', 'ETIMEDOUT', '28P01', '42501', 'MIGRATION_INCOMPATIBLE', 'MIGRATION_DOWNGRADE_UNSUPPORTED', 'HTTPS_ORIGIN_REQUIRED', 'LOOPBACK_REQUIRED', 'TAILSCALE_HTTP_BIND_REQUIRED', 'INVALID_SETUP_KEY_FILE', 'INVALID_BFF_ORIGIN']
  const code = allowed.find((value) => value === candidate || value === message) ?? 'FAILED'
  console.error('DASHBOARD_START_FAILED_' + startupStage + '_' + code)
  process.exitCode = 1
})
