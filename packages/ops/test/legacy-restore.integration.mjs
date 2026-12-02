import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import process from 'node:process'
import pg from 'pg'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { createPostgresBackup, recoverPostgresBackup } from '../src/postgres-recovery.ts'

test('the immutable coursework publisher20/reader22 ledger restores and explicitly requires additive migrations', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-legacy-restore-')), output = join(directory, 'backups'), key = join(directory, 'key')
  t.after(() => rm(directory, { recursive: true, force: true }))
  await mkdir(output, { mode: 0o700 }); await writeFile(key, randomBytes(32).toString('hex'), { mode: 0o600 })
  const owner = new pg.Pool({ user: 'bb_test_migrator' }); t.after(() => owner.end())
  await migrateStore(owner, 'publisher', 20); await migrateStore(owner, 'reader', 22); await migrateStore(owner, 'control')
  const before = (await owner.query('SELECT version,name,digest FROM reader.schema_migrations ORDER BY version')).rows
  const previous = process.env.PGUSER; process.env.PGUSER = 'bb_test_migrator'
  t.after(() => { if (previous === undefined) delete process.env.PGUSER; else process.env.PGUSER = previous })
  const bundle = await createPostgresBackup(output, key)
  const restored = await recoverPostgresBackup(bundle.path, bundle.sha256, key, directory)
  assert.equal(restored.logicalSha256, bundle.logicalSha256)
  assert.equal(restored.publisherMigrationRequired, true)
  assert.deepEqual(restored.migrationRequirements, { publisher: true, reader: true, control: false })
  await migrateStore(owner, 'reader'); await migrateStore(owner, 'publisher')
  await verifyStore(owner, 'reader'); await verifyStore(owner, 'publisher')
  assert.deepEqual((await owner.query('SELECT version,name,digest FROM reader.schema_migrations WHERE version<=22 ORDER BY version')).rows, before)
})
