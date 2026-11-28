import { readFileSync } from 'node:fs'
import { localStore } from '@blobbus/db/sqlite'
export { transaction } from '@blobbus/db/sqlite'
const migration = readFileSync(
  new URL('../migrations/001_producer.sql', import.meta.url),
)
export const {
  migrate: migrateProducer,
  open: openProducer,
  verify: verifyProducer,
} = localStore(
  0x42425031,
  'producer_migrations',
  [
    migration,
    readFileSync(new URL('../migrations/002_drafts.sql', import.meta.url)),
    readFileSync(new URL('../migrations/003_checkpoints.sql', import.meta.url)),
  ],
  'PRODUCER_MIGRATION_REQUIRED',
)
