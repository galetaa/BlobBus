import { isIP } from 'node:net'
import { isAbsolute } from 'node:path'
import { checkServerIdentity } from 'node:tls'
import pg, { type Pool } from 'pg'
import { readBounded } from '@blobbus/config/files'

// Deployment input selects the target explicitly. Only a Unix socket directory
// may be supplied as a DSN query option. All TCP TLS options are set here.
export function localMigrationPool(
  file: string,
  requireTls: boolean,
  caFile?: string,
) {
  const text = readBounded(file, 8192).toString('utf8').trim()
  const url = new URL(text)
  const socket = url.searchParams.get('host')
  const host = socket ?? url.hostname.replace(/^\[|\]$/g, '')
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !url.username ||
    !/^\/[A-Za-z0-9_-]+$/.test(url.pathname) ||
    !host ||
    url.hash ||
    (url.search && (socket === null || url.searchParams.size !== 1)) ||
    (socket !== null &&
      (!isAbsolute(socket) ||
        url.hostname !== 'localhost' ||
        socket.includes('\0')))
  )
    throw new Error('INVALID_MIGRATION_CONFIGURATION')
  const loopback = ['localhost', '::1', '127.0.0.1'].includes(host)
  if (socket === null && !url.password)
    throw new Error('MIGRATION_PASSWORD_REQUIRED')
  const tls =
    socket === null && (requireTls || !loopback || caFile !== undefined)
  const pool = new pg.Pool({
    host,
    port: Number(url.port || '5432'),
    user: decodeURIComponent(url.username),
    password: async () => decodeURIComponent(url.password),
    database: url.pathname.slice(1),
    ssl: tls
      ? {
          rejectUnauthorized: true,
          ...(caFile
            ? { ca: readBounded(caFile, 131072).toString('utf8') }
            : {}),
          ...(isIP(host) ? {} : { servername: host }),
          checkServerIdentity: (_hostname, cert) =>
            checkServerIdentity(host, cert),
        }
      : false,
    options: '-c search_path=pg_catalog',
    application_name: 'blobbus-migrate',
    max: 1,
    lock_timeout: 30000,
    connectionTimeoutMillis: 5000,
  })
  pool.on('error', () => console.error('MIGRATION_CONNECTION_LOST'))
  return pool
}

export async function checkMigrationOwner(pool: Pool) {
  const { rows } = await pool.query<{ authorized: boolean }>(
    `SELECT session_user = current_user AND NOT (rolsuper OR rolcreaterole OR rolcreatedb OR rolreplication OR rolbypassrls)
       AND pg_has_role(oid, 'bb_migrator', 'SET')
       AND NOT EXISTS (
         SELECT 1 FROM pg_roles extra WHERE extra.rolname IN
           ('bb_publisher','bb_reader','bb_control','bb_job_auth','bb_intake_auth','bb_cloud_migrator','bb_cloud_app','bb_cloud_provision')
           AND pg_has_role(login.oid, extra.oid, 'MEMBER')
       ) AS authorized FROM pg_roles login WHERE rolname = session_user`,
  )
  if (rows[0]?.authorized !== true) throw new Error('MIGRATION_OWNER_REQUIRED')
}
