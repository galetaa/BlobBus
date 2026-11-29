import { readFileSync } from 'node:fs'
import { localStore } from '@blobbus/db/sqlite'
export { transaction } from '@blobbus/db/sqlite'
const migrations = [
  '001_consumer.sql',
  '002_effect_outbox.sql',
  '003_ack_receipt_index.sql',
].map((name) => readFileSync(new URL('../migrations/' + name, import.meta.url)))
export const {
  migrate: migrateConsumer,
  open: openConsumer,
  verify: verifyConsumer,
  verifySupported: verifyConsumerSnapshot,
} = localStore(
  0x42424331,
  'consumer_migrations',
  migrations,
  'CONSUMER_MIGRATION_REQUIRED',
)
