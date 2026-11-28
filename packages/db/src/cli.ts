import { readFileSync } from 'node:fs'
import pg from 'pg'
import { migrateStore } from './migrations.js'
async function main() {
  const scope = process.argv[2]
  if (scope !== 'publisher' && scope !== 'reader' && scope !== 'control')
    throw new Error('Unknown store')
  const path = process.env.BB_MIGRATION_DB_URL_FILE
  if (!path) throw new Error('Missing migration URL file')
  const pool = new pg.Pool({
    connectionString: readFileSync(path, 'utf8').trim(),
    max: 1,
  })
  try {
    await migrateStore(pool, scope)
    console.log(JSON.stringify({ store: scope, state: 'MIGRATED' }))
  } finally {
    await pool.end()
  }
}
main().catch(() => {
  console.error('DATABASE_MIGRATION_FAILED')
  process.exitCode = 1
})
