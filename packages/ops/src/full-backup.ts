import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { cp, lstat, open, rename, rm, statfs } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import pg from 'pg'
import { z } from 'zod'
import { parseExactJson } from '@blobbus/config'
import { readApplication, readBounded } from '@blobbus/config/files'
import { pinnedDeployment } from '@blobbus/chain'
import { verifyStoreClient } from '@blobbus/db/migrations'
import { recordVerifiedRecovery } from '@blobbus/observability/recovery'
import { profileSchema } from './profile.ts'
import { backupKey, sha256, staging, writeManifest, publishDirectory } from './backup-files.ts'
import { createPostgresBackup, recoverPostgresBackup } from './postgres-recovery.ts'
import { createSqliteBackup, recoverSqliteBackup } from './sqlite-recovery.ts'
import { createConfigSnapshot, verifyConfigSnapshot } from './config-snapshot.ts'
import { archiveSummary, captureFullArchive, verifyFullArchive } from './full-archive.ts'

const schema = z.strictObject({
  format: z.literal('blobbus-full-backup-v1'), id: z.uuid(), cutoff: z.iso.datetime(),
  applicationSha256: sha256, scope: z.literal('LOCAL_INSTALLATION'),
  writerBarrier: z.literal('PG_SHARE_ALL_TABLES_AND_SQLITE_ONLINE_SNAPSHOTS'),
  postgres: z.strictObject({ directory: z.literal('postgres'), sha256, cutoff: z.iso.datetime(), logicalSha256: sha256 }),
  sqlite: z.strictObject({ directory: z.literal('sqlite'), sha256, cutoff: z.iso.datetime() }),
  configuration: z.strictObject({ directory: z.literal('configuration'), sha256 }),
  archive: archiveSummary,
  contexts: z.strictObject({ publisher: z.array(z.uuid()).max(1000), reader: z.array(z.uuid()).max(1000) }),
})
async function privateDirectory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Error('UNSAFE_BACKUP_DIRECTORY')
}
function readManifest(bundle: string, expected: string) {
  const bytes = readBounded(join(bundle, 'manifest.json'), 262144)
  if (createHash('sha256').update(bytes).digest('hex') !== sha256.parse(expected)) throw new Error('BACKUP_MANIFEST_MISMATCH')
  const info = schema.parse(parseExactJson(bytes, 262144))
  if (Date.parse(info.cutoff) > Date.now() || Date.parse(info.postgres.cutoff) > Date.parse(info.cutoff) || info.sqlite.cutoff !== info.cutoff) throw new Error('INCONSISTENT_BACKUP_CUTOFF')
  return info
}
function sourcePool() {
  const host = process.env.PGHOST
  if (!host || (!host.startsWith('/') && host !== '127.0.0.1') || !process.env.PGDATABASE || !process.env.PGUSER) throw new Error('LOCAL_BACKUP_DATABASE_REQUIRED')
  if (host === '127.0.0.1' && !process.env.PGPASSFILE) throw new Error('BACKUP_SCRAM_CREDENTIAL_REQUIRED')
  return new pg.Pool({ max: 2, connectionTimeoutMillis: 5000, application_name: 'blobbus-full-backup' })
}

export async function createFullBackup(input: { profileFile: string; sourceDirectory: string; output: string; keyFile: string }) {
  const profileFile = resolve(input.profileFile), output = resolve(input.output)
  await privateDirectory(output); await privateDirectory(resolve(input.sourceDirectory))
  const profile = profileSchema.parse(parseExactJson(readBounded(profileFile, 65536), 65536)), base = dirname(profileFile)
  const app = readApplication(resolve(base, profile.application.manifest), profile.application.sha256, resolve(base, profile.application.schemas))
  const deployment = profile.chain.mode === 'fixture' ? undefined : pinnedDeployment(app, name => {
    if (profile.chain.mode === 'fixture') throw new Error('LIVE_ARCHIVE_IDENTITY_REQUIRED')
    if (name === 'BB_DEPLOYMENT_MANIFEST_FILE') return resolve(base, profile.chain.deployment)
    if (name === 'BB_DEPLOYMENT_MANIFEST_SHA256') return profile.chain.sha256
    throw new Error('UNEXPECTED_DEPLOYMENT_SETTING')
  })
  const identity = deployment ? { genesisHash: deployment.genesisHash, registry: app.domain.verifyingContract, appId: app.appId } : undefined
  const pool = sourcePool()
  const id = randomUUID()
  let key: Buffer | undefined, stage: string | undefined, client: pg.PoolClient | undefined, archiveClient: pg.PoolClient | undefined, barrier = false
  try {
    key = await backupKey(input.keyFile); stage = await staging(output)
    const configuration = await createConfigSnapshot(profileFile, stage)
    await rename(configuration.path, join(stage, 'configuration'))
    client = await pool.connect()
    await client.query('BEGIN')
    barrier = true
    await client.query("SET LOCAL lock_timeout='5000ms'")
    await client.query("SET LOCAL idle_in_transaction_session_timeout='120000ms'")
    await client.query('SET LOCAL ROLE bb_migrator')
    const single = await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended('blobbus-full-backup-v1',0)) AS acquired")
    if (!single.rows[0].acquired) throw new Error('FULL_BACKUP_BUSY')
    for (const store of ['publisher', 'reader', 'control'] as const) await verifyStoreClient(client, store)
    const tables = await client.query(`SELECT format('%I.%I',n.nspname,c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname IN ('publisher','reader','control') AND c.relkind IN ('r','p') ORDER BY n.nspname,c.relname`)
    if (!tables.rows.length) throw new Error('FULL_BACKUP_EMPTY_DATABASE')
    await client.query('LOCK TABLE ' + tables.rows.map(row => row.name).join(',') + ' IN SHARE MODE')
    const contexts = { publisher: [] as string[], reader: [] as string[] }
    for (const store of ['publisher', 'reader'] as const) {
      const result = await client.query(`SELECT id,chain_id,'0x'||encode(registry,'hex') AS registry,'0x'||encode(app_id,'hex') AS app_id FROM ${store}.contexts ORDER BY id`)
      if (result.rows.length > 1000 || result.rows.some(row => row.chain_id !== String(app.domain.chainId) || row.registry !== app.domain.verifyingContract || row.app_id !== app.appId)) throw new Error('FULL_BACKUP_CONTEXT_MISMATCH')
      contexts[store] = result.rows.map(row => String(row.id))
    }
    const estimate = await client.query(`SELECT coalesce(sum(pg_total_relation_size(c.oid)),0)::text AS bytes FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname IN ('publisher','reader','control') AND c.relkind='r'`)
    const protectedBlobs = await client.query(`SELECT count(*)::text AS objects FROM (
      SELECT '0x'||encode(f.blob_versioned_hash,'hex') AS hash FROM publisher.nonce_families f JOIN publisher.batches b ON b.id=f.batch_id
      WHERE b.context_id=ANY($1::uuid[]) AND b.transport='BLOB'
      UNION SELECT advertised->>'versionedHash' FROM reader.publications WHERE context_id=ANY($2::uuid[]) AND transport='BLOB'
    ) protected`, [contexts.publisher, contexts.reader])
    const archiveObjects = BigInt(protectedBlobs.rows[0].objects)
    if (archiveObjects > 100000n) throw new Error('BACKUP_ARCHIVE_OBJECT_LIMIT')
    const files = await Promise.all(['producer', 'consumer'].map(role => lstat(join(input.sourceDirectory, role + '.sqlite'))))
    const space = await statfs(output, { bigint: true })
    // A mostly empty blob still occupies 131072 raw bytes. PostgreSQL's compact
    // batch size alone cannot estimate the space needed by protected sidecars.
    const minimum = 4n * (BigInt(estimate.rows[0].bytes) + files.reduce((sum, file) => sum + BigInt(file.size), 0n)) + archiveObjects * 133000n + 268435456n
    if (space.bavail * space.bsize < minimum) throw new Error('INSUFFICIENT_BACKUP_SPACE')
    // Tables stay immutable while the PostgreSQL export and the two SQLite read
    // snapshots are captured. SQLite effects preceding a delayed ACK remain safe
    // because inbox, local cursor and ACK outbox are in the same snapshot.
    const postgres = await createPostgresBackup(stage, input.keyFile)
    await rename(postgres.path, join(stage, 'postgres'))
    const sqlite = await createSqliteBackup(input.sourceDirectory, stage, input.keyFile)
    await rename(sqlite.path, join(stage, 'sqlite'))
    // Import a snapshot before releasing the writer barrier, so the potentially
    // long immutable archive copy does not keep the installation's writers paused.
    const exported = await client.query('SELECT pg_export_snapshot() AS snapshot')
    const snapshotId = String(exported.rows[0].snapshot)
    if (!/^[0-9A-Fa-f]+-[0-9A-Fa-f]+-[0-9]+$/.test(snapshotId)) throw new Error('INVALID_BACKUP_SNAPSHOT')
    archiveClient = await pool.connect()
    await archiveClient.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await archiveClient.query("SET TRANSACTION SNAPSHOT '" + snapshotId + "'")
    await archiveClient.query('SET LOCAL ROLE bb_migrator')
    await client.query('ROLLBACK'); barrier = false
    client.release(); client = undefined
    const archive = await captureFullArchive(archiveClient, contexts, identity, join(stage, 'archive'), key, 'blobbus-full-backup-v1/' + id)
    await archiveClient.query('ROLLBACK'); archiveClient.release(); archiveClient = undefined
    const info = schema.parse({
      format: 'blobbus-full-backup-v1', id, cutoff: sqlite.cutoff, applicationSha256: app.digest,
      scope: 'LOCAL_INSTALLATION', writerBarrier: 'PG_SHARE_ALL_TABLES_AND_SQLITE_ONLINE_SNAPSHOTS', contexts,
      postgres: { directory: 'postgres', sha256: postgres.sha256, cutoff: postgres.cutoff, logicalSha256: postgres.logicalSha256 },
      sqlite: { directory: 'sqlite', sha256: sqlite.sha256, cutoff: sqlite.cutoff },
      configuration: { directory: 'configuration', sha256: configuration.sha256 }, archive,
    })
    const pin = await writeManifest(stage, info)
    await verifyFullBackup(stage, pin, input.keyFile)
    const path = await publishDirectory(stage, output, 'full-' + id)
    const result = { path, sha256: pin, cutoff: info.cutoff, objects: info.archive.objects, applicationSha256: info.applicationSha256 }
    await recordVerifiedRecovery({ store: 'full', action: 'create', result })
    return result
  } finally {
    if (barrier && client) await client.query('ROLLBACK').catch(() => {})
    client?.release()
    if (archiveClient) { await archiveClient.query('ROLLBACK').catch(() => {}); archiveClient.release() }
    await pool.end(); key?.fill(0); if (stage) await rm(stage, { recursive: true, force: true })
  }
}

export async function verifyFullBackup(bundle: string, expectedSha256: string, keyFile: string) {
  const info = readManifest(bundle, expectedSha256)
  const config = verifyConfigSnapshot(join(bundle, 'configuration'), info.configuration.sha256)
  if (config.applicationSha256 !== info.applicationSha256) throw new Error('FULL_BACKUP_CONTEXT_MISMATCH')
  const pgResult = await recoverPostgresBackup(join(bundle, 'postgres'), info.postgres.sha256, keyFile)
  if (pgResult.cutoff !== info.postgres.cutoff || pgResult.logicalSha256 !== info.postgres.logicalSha256) throw new Error('BACKUP_MEMBER_MISMATCH')
  const sqlite = await recoverSqliteBackup(join(bundle, 'sqlite'), info.sqlite.sha256, keyFile)
  if (sqlite.cutoff !== info.sqlite.cutoff) throw new Error('BACKUP_MEMBER_MISMATCH')
  const key = await backupKey(keyFile)
  try { await verifyFullArchive(join(bundle, 'archive'), info.archive, key, 'blobbus-full-backup-v1/' + info.id) } finally { key.fill(0) }
  return { id: info.id, sha256: expectedSha256, cutoff: info.cutoff, applicationSha256: info.applicationSha256, objects: info.archive.objects, scope: info.scope,
    publisherMigrationRequired: pgResult.publisherMigrationRequired, migrationRequirements: pgResult.migrationRequirements }
}

/** output is an exact NEW path. This operation never activates or overwrites a deployment. */
export async function restoreFullBackup(bundle: string, expectedSha256: string, keyFile: string, output: string) {
  const target = resolve(output), parent = dirname(target)
  await privateDirectory(parent)
  const lockName = join(parent, '.restore-' + createHash('sha256').update(target).digest('hex') + '.lock')
  const lock = await open(lockName, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
  let stage: string | undefined
  try {
    try { await lstat(target); throw new Error('RESTORE_TARGET_EXISTS') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const info = readManifest(bundle, expectedSha256)
    await verifyFullBackup(bundle, expectedSha256, keyFile)
    stage = await staging(parent)
    const postgres = await recoverPostgresBackup(join(bundle, 'postgres'), info.postgres.sha256, keyFile, stage)
    if (!('path' in postgres)) throw new Error('RESTORE_OUTPUT_MISSING')
    await rename(postgres.path, join(stage, 'postgres'))
    const sqlite = await recoverSqliteBackup(join(bundle, 'sqlite'), info.sqlite.sha256, keyFile, stage)
    if (!('path' in sqlite)) throw new Error('RESTORE_OUTPUT_MISSING')
    await rename(sqlite.path, join(stage, 'sqlite'))
    await cp(join(bundle, 'configuration'), join(stage, 'configuration'), { recursive: true, errorOnExist: true, force: false, dereference: false })
    verifyConfigSnapshot(join(stage, 'configuration'), info.configuration.sha256)
    const key = await backupKey(keyFile)
    try { await verifyFullArchive(join(bundle, 'archive'), info.archive, key, 'blobbus-full-backup-v1/' + info.id, join(stage, 'archive')) } finally { key.fill(0) }
    const receipt = { format: 'blobbus-full-restore-v1', sourceSha256: expectedSha256, id: info.id, cutoff: info.cutoff, applicationSha256: info.applicationSha256, state: 'STOPPED', networkAccess: 'DENY_ALL', restoredAt: new Date().toISOString(),
      publisherMigrationRequired: postgres.publisherMigrationRequired, migrationRequirements: postgres.migrationRequirements }
    await writeManifest(stage, receipt)
    // The owner-only parent and exclusive lock serialize compliant restore tools.
    try { await lstat(target); throw new Error('RESTORE_TARGET_EXISTS') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const path = await publishDirectory(stage, parent, basename(target))
    const result = { path, sha256: expectedSha256, cutoff: info.cutoff, state: 'STOPPED', networkAccess: 'DENY_ALL',
      publisherMigrationRequired: postgres.publisherMigrationRequired, migrationRequirements: postgres.migrationRequirements }
    await recordVerifiedRecovery({ store: 'full', action: 'restore', result })
    return result
  } finally { await lock.close(); await rm(lockName); if (stage) await rm(stage, { recursive: true, force: true }) }
}
