// Invoked by the isolated drill, using only its freshly created socket.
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
  for (const store of ['control', 'publisher', 'reader'])
    await verifyStore(
      pool,
      store,
      store === 'publisher' && previous ? 11 : undefined,
    )
  if (!previous && !schema.evidence_table)
    throw new Error('MIGRATION_INCOMPATIBLE')
  process.stdout.write(JSON.stringify(previous))
} finally {
  await pool.end()
}
