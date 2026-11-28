import { readFileSync } from 'node:fs'
import { localStore } from '@blobbus/db/sqlite'
export { transaction } from '@blobbus/db/sqlite'
const migration = readFileSync(
  new URL('../migrations/001_consumer.sql', import.meta.url),
)
export const {
  migrate: migrateConsumer,
  open: openConsumer,
  verify: verifyConsumer,
} = localStore(
  0x42424331,
  'consumer_migrations',
  migration,
  'CONSUMER_MIGRATION_REQUIRED',
)
