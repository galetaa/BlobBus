import { cloudPool } from './cloud.js'
import { migrateStore } from './migrations.js'
async function main() {
  const pool = cloudPool('migration')
  try {
    await migrateStore(pool, 'bb_cloud')
    console.log(JSON.stringify({ store: 'bb_cloud', state: 'MIGRATED' }))
  } finally {
    await pool.end()
  }
}
main().catch(() => {
  console.error('CLOUD_MIGRATION_FAILED')
  process.exitCode = 1
})
