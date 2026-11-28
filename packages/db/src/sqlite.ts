import { closeSync, existsSync, openSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
export function transaction<T>(db: DatabaseSync, work: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = work()
    try {
      db.exec('COMMIT')
    } catch (error) {
      if (!db.isTransaction)
        throw new Error('COMMIT_OUTCOME_UNKNOWN', { cause: error })
      throw error
    }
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

export function localStore(
  owner: number,
  table: 'producer_migrations' | 'consumer_migrations' | 'direct_migrations',
  migration: Buffer | readonly Buffer[],
  missing: string,
) {
  const files = Buffer.isBuffer(migration) ? [migration] : migration
  if (!files.length) throw new Error('Empty SQLite migration set')
  const checksums = files.map((file) =>
    createHash('sha256').update(file).digest('hex'),
  )
  function version(db: DatabaseSync) {
    return Number(db.prepare('PRAGMA user_version').get()?.user_version)
  }
  function verify(db: DatabaseSync, expected = files.length) {
    if (
      db.prepare('PRAGMA application_id').get()?.application_id !== owner ||
      version(db) !== expected ||
      expected < 1 ||
      expected > files.length
    )
      throw new Error('Unsupported SQLite database or migration checksum')
    const rows = db
      .prepare(`SELECT version,digest FROM ${table} ORDER BY version`)
      .all()
    if (
      rows.length !== expected ||
      rows.some(
        (row, i) => row.version !== i + 1 || row.digest !== checksums[i],
      )
    )
      throw new Error('Unsupported SQLite database or migration checksum')
  }
  function migrate(path: string) {
    // Create a private file before SQLite opens it. The SQLite WAL inherits its permissions.
    try {
      closeSync(openSync(path, 'wx', 0o600))
    } catch (error) {
      if (
        !(error instanceof Error && 'code' in error && error.code === 'EEXIST')
      )
        throw error
    }
    const db = connect(path)
    try {
      transaction(db, () => {
        const current = version(db)
        if (current === 0) {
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
            `CREATE TABLE ${table}(version INTEGER PRIMARY KEY,digest TEXT NOT NULL) STRICT`,
          )
          db.exec('PRAGMA application_id=' + owner)
        } else verify(db, current)
        for (let i = current; i < files.length; i++) {
          db.exec(files[i]!.toString('utf8'))
          db.prepare(`INSERT INTO ${table} VALUES(?,?)`).run(
            i + 1,
            checksums[i]!,
          )
          db.exec('PRAGMA user_version=' + String(i + 1))
        }
        verify(db)
      })
    } finally {
      db.close()
    }
  }
  function open(path: string) {
    if (!existsSync(path)) throw new Error(missing)
    const db = connect(path)
    try {
      verify(db)
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }
  return {
    open,
    migrate,
    verify: (db: DatabaseSync) => verify(db),
    verifySupported: (db: DatabaseSync) => verify(db, version(db)),
  }
}
