import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Pool, PoolClient } from 'pg'

const versions = {
  bb_cloud: [
    'cloud/001_workspace.sql',
    'cloud/002_document_limits.sql',
    'cloud/003_workspace_page.sql',
    'cloud/004_membership_epoch.sql',
  ],
  publisher: [
    'common/001_types.sql',
    'common/002_events.sql',
    'publisher/003_admission.sql',
    'common/004_validation.sql',
    'publisher/005_validation_grants.sql',
    'publisher/006_dispatch.sql',
    'publisher/007_archive_jobs.sql',
    'publisher/008_checkpoints.sql',
    'publisher/009_scheduler_credit.sql',
    'publisher/010_lane_queue_heads.sql',
    'publisher/011_scheduler_waits.sql',
    'publisher/012_recovery_observations.sql',
    'publisher/013_notifications.sql',
    'publisher/014_policy_versions.sql',
    'publisher/015_scheduler_flush.sql',
    'publisher/016_sender_policy.sql',
    'publisher/017_runtime_commands.sql',
    'publisher/018_attempt_reconciles.sql',
    'common/005_record_position.sql',
    'publisher/020_intake_evidence.sql',
    'publisher/021_producer_discovery.sql',
    'publisher/022_research_comparison.sql',
    'publisher/023_attempt_replacements.sql',
  ],
  reader: [
    'common/001_types.sql',
    'common/002_events.sql',
    'reader/003_evidence.sql',
    'common/004_validation.sql',
    'reader/005_validation_grants.sql',
    'reader/006_scan.sql',
    'reader/007_prefixes.sql',
    'reader/008_deliveries.sql',
    'reader/009_checkpoints.sql',
    'reader/010_archive_sources.sql',
    'reader/011_archive_jobs.sql',
    'reader/012_retrieval_digest.sql',
    'reader/013_api_snapshots.sql',
    'reader/014_event_search.sql',
    'reader/015_lane_catalogue.sql',
    'reader/016_notifications.sql',
    'reader/017_retrieval_retries.sql',
    'reader/018_quarantine.sql',
    'reader/019_dlq_snapshots.sql',
    'reader/020_delivery_replays.sql',
    'reader/021_replay_precondition.sql',
    'common/005_record_position.sql',
    'reader/023_retrieval_precondition.sql',
    'reader/024_recovery_operations.sql',
  ],
  control: [
    'common/001_types.sql',
    'control/002_accounts.sql',
    'control/003_api_keys.sql',
    'control/004_delivery_grants.sql',
    'control/005_job_sessions.sql',
    'control/006_dashboard_auth.sql',
    'control/007_owner_users.sql',
    'control/008_checkpoint_grants.sql',
    'control/009_cloud_provisioning.sql',
    'control/010_cloud_write_limits.sql',
    'control/011_cloud_membership_epoch.sql',
    'control/012_managed_keys.sql',
    'control/013_benchmark_runs.sql',
    'control/014_benchmark_exports.sql',
    'control/015_benchmark_reviews.sql',
    'control/016_benchmark_executions.sql',
    'control/017_benchmark_export_targets.sql',
    'control/018_benchmark_analysis.sql',
    'control/019_benchmark_recovered_analysis.sql',
    'control/020_policy_access.sql',
    'control/021_attempt_access.sql',
    'control/022_reader_recovery_access.sql',
  ],
} as const
export type StoreName = keyof typeof versions
function migrations(store: StoreName) {
  if (!Object.hasOwn(versions, store)) throw new Error('Unknown database owner')
  return versions[store].map((name, i) => {
    const sql = readFileSync(
      new URL('../migrations/' + name, import.meta.url),
      'utf8',
    )
    return {
      version: i + 1,
      name,
      sql,
      digest: createHash('sha256').update(sql).digest('hex'),
    }
  })
}
async function checkedVersion(
  client: PoolClient,
  store: StoreName,
  expected: ReturnType<typeof migrations>,
) {
  const records = await client.query<{
    version: number
    name: string
    digest: string
  }>(
    `SELECT version,name,digest FROM ${store}.schema_migrations ORDER BY version`,
  )
  for (let i = 0; i < records.rows.length; i++) {
    const saved = records.rows[i],
      file = expected[i]
    if (
      !file ||
      saved?.version !== file.version ||
      saved.name !== file.name ||
      saved.digest !== file.digest
    )
      throw new Error('MIGRATION_INCOMPATIBLE')
  }
  return records.rows.length
}

// The same checked-out client holds both the advisory lock and the DDL transaction.
export async function migrateStore(
  pool: Pool,
  store: StoreName,
  through?: number,
) {
  const files = migrations(store)
  const target = through ?? files.length
  if (!Number.isInteger(target) || target < 1 || target > files.length)
    throw new RangeError('Unknown migration version')
  const client = await pool.connect()
  let discard = false
  try {
    await client.query('BEGIN')
    await client.query(
      store === 'bb_cloud'
        ? 'SET LOCAL ROLE bb_cloud_migrator'
        : 'SET LOCAL ROLE bb_migrator',
    )
    await client.query(
      'SELECT pg_advisory_xact_lock(hashtext(current_database()),hashtext($1))',
      ['blobbus/' + store],
    )
    await client.query(`SET LOCAL search_path TO ${store}, pg_catalog, pg_temp`)
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations(
      version integer PRIMARY KEY, name text NOT NULL, digest text NOT NULL, applied_at timestamptz NOT NULL DEFAULT transaction_timestamp())`)
    const current = await checkedVersion(client, store, files)
    if (current > target) throw new Error('MIGRATION_DOWNGRADE_UNSUPPORTED')
    for (const file of files.slice(current, target)) {
      await client.query(file.sql)
      await client.query(
        'INSERT INTO schema_migrations(version,name,digest) VALUES($1,$2,$3)',
        [file.version, file.name, file.digest],
      )
    }
    if ((await checkedVersion(client, store, files)) !== target)
      throw new Error('MIGRATION_INCOMPATIBLE')
    await client.query('COMMIT')
    return {
      previousVersion: current,
      version: target,
      applied: target - current,
    }
  } catch (error) {
    try {
      await client.query('ROLLBACK')
    } catch {
      discard = true
    }
    throw error
  } finally {
    client.release(discard)
  }
}
export async function verifyStore(
  pool: Pool,
  store: StoreName,
  through?: number,
) {
  const client = await pool.connect()
  try {
    await verifyStoreClient(client, store, through)
  } finally {
    client.release()
  }
}

// Runtime callers can check the ledger on their existing transaction connection.
// This performs no DDL and never borrows a second connection from a bounded pool.
export async function verifyStoreClient(
  client: PoolClient,
  store: StoreName,
  through?: number,
) {
  const files = migrations(store)
  const expected = through ?? files.length
  if (!Number.isInteger(expected) || expected < 1 || expected > files.length)
    throw new RangeError('Unknown migration version')
  if ((await checkedVersion(client, store, files)) !== expected)
    throw new Error('MIGRATION_REQUIRED')
}
