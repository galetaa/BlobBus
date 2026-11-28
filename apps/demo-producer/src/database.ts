import { readFileSync } from 'node:fs'
import { localStore } from '@blobbus/db/sqlite'
export { transaction } from '@blobbus/db/sqlite'
const migration = readFileSync(
  new URL('../migrations/001_producer.sql', import.meta.url),
)
export const { migrate: migrateProducer, open: openProducer } = localStore(
  0x42425031,
  'producer_migrations',
  migration,
  'PRODUCER_MIGRATION_REQUIRED',
)
