import { existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const migration = readFileSync(
  new URL('../migrations/001_producer.sql', import.meta.url),
)
const checksum = createHash('sha256').update(migration).digest('hex')
const owner = 0x42425031 // BBP1

export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = work()
    db.exec('COMMIT')
    return value
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function connect(path: string) {
  const db = new DatabaseSync(path)
  try {
    db.exec(
      'PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL;',
    )
    if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal')
      throw new Error('WAL required')
    if (
      db.prepare('PRAGMA foreign_keys').get()?.foreign_keys !== 1 ||
      db.prepare('PRAGMA synchronous').get()?.synchronous !== 2
    )
      throw new Error('Invalid SQLite durability settings')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
function verify(db: DatabaseSync) {
  if (
    db.prepare('PRAGMA application_id').get()?.application_id !== owner ||
    db.prepare('PRAGMA user_version').get()?.user_version !== 1 ||
    db.prepare('SELECT digest FROM producer_migrations WHERE version=1').get()
      ?.digest !== checksum
  ) {
    throw new Error('Unsupported producer database or migration checksum')
  }
}
export function migrateProducer(path: string) {
  const db = connect(path)
  try {
    transaction(db, () => {
      if (db.prepare('PRAGMA user_version').get()?.user_version === 0) {
        if (
          db.prepare('PRAGMA application_id').get()?.application_id !== 0 ||
          db
            .prepare(
              "SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'",
            )
            .get()
        )
          throw new Error('Unrecognized database')
        db.exec(
          'CREATE TABLE producer_migrations(version INTEGER PRIMARY KEY,digest TEXT NOT NULL) STRICT',
        )
        db.exec(migration.toString('utf8'))
        db.prepare('INSERT INTO producer_migrations VALUES (1,?)').run(checksum)
        db.exec('PRAGMA application_id=' + owner + '; PRAGMA user_version=1')
      }
      verify(db)
    })
  } finally {
    db.close()
  }
}
export function openProducer(path: string) {
  if (!existsSync(path)) throw new Error('PRODUCER_MIGRATION_REQUIRED')
  const db = connect(path)
  try {
    verify(db)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}
