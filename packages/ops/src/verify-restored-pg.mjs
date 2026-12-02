// Invoked by the isolated drill, using its private socket or loopback/SCRAM listener.
import process from 'node:process'
import pg from 'pg'
import { verifyStore } from '@blobbus/db/migrations'

const pool = new pg.Pool({ max: 1 })
try {
  // Version 11 is the predecessor of the recovery evidence table. Preserve
  // its original rows and fingerprint, then migrate explicitly before startup.
  const {
    rows: [schema],
  } = await pool.query(
    "SELECT max(version) AS version,to_regclass('publisher.recovery_nonce_observations') IS NOT NULL AS evidence_table FROM publisher.schema_migrations",
  )
  const previous = schema.version === 11 && !schema.evidence_table
  const required = { publisher: false, reader: false, control: false }
  const minimum = { publisher: 11, reader: 22, control: 22 }
  for (const store of ['control', 'publisher', 'reader']) {
    const version = Number((await pool.query('SELECT max(version) AS version FROM ' + store + '.schema_migrations')).rows[0].version)
    if (!Number.isInteger(version) || version < minimum[store]) throw new Error('MIGRATION_INCOMPATIBLE')
    // Verify the historical prefix as recorded. Restoring must not renumber or
    // silently apply migrations before comparing the immutable logical digest.
    await verifyStore(pool, store, version)
    try { await verifyStore(pool, store) }
    catch (error) {
      if (!(error instanceof Error) || error.message !== 'MIGRATION_REQUIRED') throw error
      required[store] = true
    }
  }
  if (!previous && !schema.evidence_table)
    throw new Error('MIGRATION_INCOMPATIBLE')
  process.stdout.write(JSON.stringify(required))
} finally {
  await pool.end()
}
