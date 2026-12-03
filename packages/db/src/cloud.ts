import { isIP } from 'node:net'
import { checkServerIdentity } from 'node:tls'
import pg, { type Pool, type PoolClient } from 'pg'
import { readBounded } from '@blobbus/config/files'
import { inTransaction, type TransactionObserver } from './transaction.js'
import { verifyStoreClient } from './migrations.js'

type CloudRole = 'runtime' | 'provision' | 'migration'
const transactionObservers = new WeakMap<Pool, { observer: TransactionObserver }[]>()

/** Latest active registration observes transactions; any detach order is safe. */
export function observeCloudTransactions(pool: Pool, observer: TransactionObserver) {
  const registrations = transactionObservers.get(pool) ?? []
  const registration = { observer }
  registrations.push(registration)
  transactionObservers.set(pool, registrations)
  return () => {
    const active = transactionObservers.get(pool)
    if (!active) return
    const index = active.indexOf(registration)
    if (index < 0) return
    active.splice(index, 1)
    if (!active.length) transactionObservers.delete(pool)
  }
}
const secretNames = {
  runtime: 'CLOUD_DATABASE_URL',
  provision: 'CLOUD_PROVISION_DATABASE_URL',
  migration: 'CLOUD_MIGRATION_DATABASE_URL',
} as const

export function cloudPool(
  role: CloudRole,
  env: Readonly<Record<string, string | undefined>> = process.env,
) {
  const name = secretNames[role],
    path = env[name + '_FILE']
  const secret = path
    ? readBounded(path, 8192).toString('utf8').trim()
    : env[name]
  const caFile = env.CLOUD_TLS_CA_FILE
  if (!secret || !caFile) throw new Error('MISSING_CLOUD_CONFIGURATION')
  // Parse into explicit client fields. DSN options must never override the CA,
  // transport, host, search path or role selected by the server deployment.
  let url: URL
  try {
    url = new URL(secret)
  } catch {
    throw new Error('INVALID_CLOUD_CONFIGURATION')
  }
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.hostname ||
    !url.username ||
    !url.password ||
    url.search ||
    url.hash ||
    !/^\/[A-Za-z0-9_-]+$/.test(url.pathname)
  )
    throw new Error('INVALID_CLOUD_CONFIGURATION')
  // WHATWG URLs retain brackets around IPv6 literals; sockets and certificate
  // identity checks require the address itself. DNS names still use SNI.
  const host = url.hostname.startsWith('[')
    ? url.hostname.slice(1, -1)
    : url.hostname
  const pool = new pg.Pool({
    host,
    port: url.port ? Number(url.port) : 5432,
    database: url.pathname.slice(1),
    user: decodeURIComponent(url.username),
    password: decodeURIComponent(url.password),
    ssl: {
      ca: readBounded(caFile, 1024 * 1024).toString('utf8'),
      rejectUnauthorized: true,
      ...(isIP(host) ? {} : { servername: host }),
      checkServerIdentity: (_name, cert) =>
        checkServerIdentity(host, cert),
    },
    max: role === 'migration' ? 1 : 5,
    connectionTimeoutMillis: 5000,
    statement_timeout: 5000,
    query_timeout: 5000,
  })
  pool.on('error', () => {
    console.error('CLOUD_CONNECTION_LOST')
  })
  return pool
}

export interface CloudIdentity {
  membershipEpoch?: number
  userId: string
  appIds: readonly string[]
  role: 'owner' | 'operator' | 'viewer' | 'benchmark_runner'
}
export interface CloudInstallation {
  chainId: string
  registry: string
  id: string
  appIds: readonly string[]
  moderationWorkspaceIds: readonly string[]
}
export async function cloudTransaction<T>(
  pool: Pool,
  installation: CloudInstallation,
  identity: CloudIdentity,
  workspace: string | null,
  work: (client: PoolClient) => Promise<T>,
  role: 'runtime' | 'provision' | 'bootstrap' = 'runtime',
) {
  const apps = identity.appIds.filter((id) => installation.appIds.includes(id))
  const moderation =
    identity.role === 'owner' &&
    workspace &&
    installation.moderationWorkspaceIds.includes(workspace)
      ? workspace
      : ''
  if (role === 'bootstrap' && (!workspace || !moderation || !apps.length))
    throw new Error('WORKSPACE_SCOPE_DENIED')
  return inTransaction(pool, async (c) => {
    const wanted = role === 'runtime' ? 'bb_cloud_app' : 'bb_cloud_provision',
      other = role === 'runtime' ? 'bb_cloud_provision' : 'bb_cloud_app'
    const granted = await c.query(
      `SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname=current_user AND current_user=session_user
      AND NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole) AND pg_has_role(current_user,$1,'USAGE')
      AND NOT pg_has_role(current_user,$2,'MEMBER') AND NOT pg_has_role(current_user,'bb_cloud_migrator','MEMBER')`,
      [wanted, other],
    )
    if (!granted.rowCount) throw new Error('CLOUD_ROLE_MISMATCH')
    // Check every scoped operation, including provisioning and cleanup. A
    // successful probe must not remain cached across a later schema change.
    // The cloud dependency can fail closed while local application work stays up.
    try {
      await verifyStoreClient(c, 'bb_cloud')
    } catch (error) {
      if (
        (error instanceof Error &&
          ['MIGRATION_REQUIRED', 'MIGRATION_INCOMPATIBLE'].includes(error.message)) ||
        (error !== null && typeof error === 'object' && 'code' in error &&
          ['42P01', '3F000'].includes(String(error.code)))
      )
        throw new Error('CLOUD_SCHEMA_INCOMPATIBLE')
      throw error
    }
    await c.query(
      `SELECT set_config('bb.actor',$1,true),set_config('bb.installation',$2,true),set_config('bb.allowed_apps',$3,true),
      set_config('bb.local_role',$4,true),set_config('bb.moderation_workspace',$5,true),set_config('bb.chain_id',$6,true),set_config('bb.registry',$7,true),set_config('bb.membership_epoch',$8,true)`,
      [
        identity.userId,
        installation.id,
        apps.join(','),
        identity.role,
        moderation,
        installation.chainId,
        installation.registry,
        String(identity.membershipEpoch ?? 0),
      ],
    )
    if (
      role !== 'bootstrap' &&
      workspace &&
      !(
        await c.query(
          "SELECT 1 FROM bb_cloud.memberships WHERE workspace_id=$1 AND local_user_id=$2 AND installation_id=$3 AND status='ACTIVE' AND local_epoch::text=current_setting('bb.membership_epoch',true)",
          [workspace, identity.userId, installation.id],
        )
      ).rowCount
    )
      throw new Error('WORKSPACE_NOT_FOUND')
    return work(c)
  }, transactionObservers.get(pool)?.at(-1)?.observer)
}
