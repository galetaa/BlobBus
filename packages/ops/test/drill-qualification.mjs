import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import assert from 'node:assert/strict'
import {
  createConfigSnapshot,
  verifyConfigSnapshot,
} from '../src/config-snapshot.ts'
import { root } from '../src/profile.ts'
import {
  createSqliteBackup,
  recoverSqliteBackup,
} from '../src/sqlite-recovery.ts'
import process from 'node:process'

const exec = promisify(execFile)
export async function drillAfterStop(state, base, publication) {
  const key = join(base, 'drill.key'),
    pass = join(base, 'drill.pgpass')
  await writeFile(key, randomBytes(32).toString('hex'), {
    mode: 0o600,
    flag: 'wx',
  })
  const password = await readFile(
    join(state.credentials, 'roles', 'migrator'),
    'utf8',
  )
  assert.match(password, /^[a-f0-9]{64}$/)
  await writeFile(
    pass,
    '*:5432:blobbus:bb_install_migrator:' + password + '\n',
    { mode: 0o600, flag: 'wx' },
  )
  const config = await createConfigSnapshot(join(base, 'config.json'), base)
  const configProof = verifyConfigSnapshot(config.path, config.sha256)
  const copy = await createSqliteBackup(
    join(state.directory, 'apps'),
    base,
    key,
  )
  const started = Date.now()
  const restored = await recoverSqliteBackup(copy.path, copy.sha256, key, base)
  const producer = new DatabaseSync(join(restored.path, 'producer.sqlite'), {
    readOnly: true,
  })
  const consumer = new DatabaseSync(join(restored.path, 'consumer.sqlite'), {
    readOnly: true,
  })
  try {
    const event = Buffer.from(publication.eventId.slice(2), 'hex')
    const row = producer
      .prepare(
        'SELECT d.state,length(o.signature) AS bytes FROM job_drafts d JOIN outbox o ON d.published_event_id=o.event_id WHERE o.event_id=?',
      )
      .get(event)
    assert.equal(row.state, 'PUBLISHED')
    assert.equal(row.bytes, 65)
    const applied = consumer
      .prepare(
        `SELECT i.local_commit_id,j.state AS job,a.state AS ack,c.last_sequence FROM inbox i JOIN jobs j ON j.subscription_id=i.subscription_id AND j.last_event_id=i.event_id
      JOIN ack_outbox a ON a.subscription_id=i.subscription_id AND a.event_id=i.event_id JOIN local_cursors c ON c.subscription_id=i.subscription_id AND c.last_event_id=i.event_id WHERE i.event_id=?`,
      )
      .all(event)
    assert.equal(applied.length, 1)
    assert.equal(applied[0].local_commit_id, publication.consumer.localCommitId)
    assert.equal(applied[0].job, 'CREATED')
    assert.equal(applied[0].ack, 'ACKNOWLEDGED')
    assert.equal(applied[0].last_sequence, '1')
  } finally {
    producer.close()
    consumer.close()
  }
  const sqliteMs = Date.now() - started
  const pgCli = join(root, 'packages/ops/src/recovery-cli.ts')
  const captureStarted = Date.now()
  const pgCopy = JSON.parse(
    (
      await exec(
        process.execPath,
        [pgCli, 'postgres', 'create', '--key-file', key, '--output', base],
        {
          env: {
            PATH: process.env.PATH,
            PGHOST: state.socket,
            PGUSER: 'bb_install_migrator',
            PGDATABASE: 'blobbus',
            PGPASSFILE: pass,
          },
          timeout: 120000,
        },
      )
    ).stdout,
  )
  const captured = Date.now()
  const pgRestore = JSON.parse(
    (
      await exec(
        process.execPath,
        [
          pgCli,
          'postgres',
          'restore',
          '--key-file',
          key,
          '--sha256',
          pgCopy.sha256,
          '--bundle',
          pgCopy.path,
          '--output',
          base,
        ],
        {
          env: { PATH: process.env.PATH },
          timeout: 120000,
        },
      )
    ).stdout,
  )
  assert.equal(pgRestore.logicalSha256, pgCopy.logicalSha256)
  const pg = {
    cutoff: pgCopy.cutoff,
    manifestSha256: pgCopy.sha256,
    logicalSha256: pgRestore.logicalSha256,
    createAndVerifyMs: captured - captureStarted,
    restoreAndVerifyMs: Date.now() - captured,
  }
  return {
    applicationWritersStopped: true,
    configuration: { ...configProof, manifestSha256: config.sha256 },
    eventId: publication.eventId,
    localCommitId: publication.consumer.localCommitId,
    sqlite: {
      manifestSha256: copy.sha256,
      cutoff: copy.cutoff,
      restoreAndVerifyMs: sqliteMs,
      producer: restored.producer,
      consumer: restored.consumer,
    },
    postgres: pg,
  }
}
