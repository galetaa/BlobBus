import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import {
  mkdtemp,
  mkdir,
  readFile,
  readdir,
  rm,
  writeFile,
  chmod,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, URL } from 'node:url'
import { migrateProducer } from '../../../apps/demo-producer/src/database.ts'
import { migrateConsumer } from '../../../apps/demo-consumer/src/database.ts'
import {
  actor,
  catalog,
  fields,
} from '../../../apps/demo-producer/test/draft-support.mjs'
import { command, signer } from '../../../apps/demo-producer/test/support.mjs'
import {
  delivery,
  events,
  open as openConsumer,
} from '../../../apps/demo-consumer/test/support.mjs'

const cli = fileURLToPath(new URL('../src/recovery-cli.ts', import.meta.url))
const exec = promisify(execFile)
async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'bb-dr-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const src = join(dir, 'live'),
    out = join(dir, 'backup'),
    restore = join(dir, 'restore'),
    scratch = join(dir, 'scratch')
  for (const p of [src, out, restore, scratch]) await mkdir(p)
  const key = join(dir, 'recovery.key')
  await writeFile(key, randomBytes(32).toString('hex') + '\n', { mode: 0o600 })
  migrateProducer(join(src, 'producer.sqlite'))
  migrateConsumer(join(src, 'consumer.sqlite'))
  const run = async (...args) =>
    JSON.parse(
      (
        await exec(process.execPath, [cli, 'sqlite', ...args], {
          env: { ...process.env, TMPDIR: scratch },
        })
      ).stdout,
    )
  const create = () =>
    run('create', '--source', src, '--output', out, '--key-file', key)
  return { src, out, restore, scratch, key, run, create }
}
test('A verified encrypted pair restores the signed publication, deleted receipt and committed business effect before redelivery', async (t) => {
  const { src, restore, key, run, create } = await setup(t)
  const live = catalog(join(src, 'producer.sqlite'))
  const inbox = openConsumer(join(src, 'consumer.sqlite'))
  t.after(() => {
    live.db.close()
    inbox.db.close()
  })
  const marker = 'synthetic-private-draft-' + randomUUID()
  const initial = { ...fields(), title: marker }
  const deletedKey = randomUUID(),
    gone = live.mutate(actor, 'CREATE', null, deletedKey, initial).body
  live.mutate(actor, 'DELETE', gone.draftId, randomUUID(), {
    expectedRevision: '1',
    reason: 'discard',
  })
  const published = live.mutate(actor, 'CREATE', null, randomUUID(), {
    ...fields(),
    title: marker,
  }).body
  const receipt = live.mutate(
    actor,
    'PUBLISH',
    published.draftId,
    randomUUID(),
    { expectedRevision: '1', reason: 'drill' },
  ).body
  await live.producer.signPending(command.producer, (hash) =>
    signer.sign({ hash }),
  )
  const first = await delivery(events[0])
  assert.equal(await inbox.apply(first), 'APPLIED')
  const [pending] = inbox.pending(5)
  const select = 'SELECT event_id,payload,signature,state FROM outbox'
  const signed = live.db.prepare(select).get()
  assert.equal(signed.state, 'READY_TO_SEND')
  assert.equal(signed.signature.length, 65)
  const copy = await create()
  const raw = await readFile(join(copy.path, 'manifest.json'))
  assert.equal(createHash('sha256').update(raw).digest('hex'), copy.sha256)
  assert.deepEqual((await readdir(copy.path)).sort(), [
    'consumer.gcm',
    'manifest.json',
    'producer.gcm',
  ])
  for (const name of await readdir(copy.path)) {
    const file = await readFile(join(copy.path, name))
    for (const secret of [marker, pending.leaseToken, 'SQLite format 3'])
      assert.equal(file.includes(Buffer.from(secret)), false)
  }
  const common = [
    '--key-file',
    key,
    '--bundle',
    copy.path,
    '--sha256',
    copy.sha256,
  ]
  const verified = await run('verify', ...common)
  assert.equal(verified.producer.rows.outbox, '1')
  assert.equal(verified.consumer.rows.inbox, '1')
  const late = live.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
  assert.equal(await inbox.apply(await delivery(events[1])), 'APPLIED')
  const restored = await run('restore', ...common, '--output', restore)
  assert.deepEqual(restored.consumer, verified.consumer)
  const producer = catalog(join(restored.path, 'producer.sqlite')),
    consumer = openConsumer(join(restored.path, 'consumer.sqlite'))
  t.after(() => {
    producer.db.close()
    consumer.db.close()
  })
  assert.deepEqual(producer.db.prepare(select).get(), signed)
  assert.equal(
    producer.operation(actor, receipt.operationId).eventId,
    receipt.eventId,
  )
  assert.equal(
    producer.mutate(actor, 'CREATE', null, deletedKey, initial).body
      .resourceDeleted,
    true,
  )
  assert.deepEqual(
    producer.get(actor, published.draftId),
    live.get(actor, published.draftId),
  )
  assert.throws(() => producer.get(actor, late.draftId), /DRAFT_NOT_FOUND/)
  assert.deepEqual(consumer.pending(5), [pending])
  assert.equal(await consumer.apply(await delivery(events[0])), 'DUPLICATE')
  assert.equal(consumer.db.prepare('SELECT count(*) AS n FROM jobs').get().n, 1)
  assert.equal(
    consumer.db.prepare('SELECT count(*) AS n FROM inbox').get().n,
    1,
  )
  assert.equal(
    consumer.db.prepare('SELECT last_sequence FROM local_cursors').get()
      .last_sequence,
    '1',
  )
  assert.equal(consumer.pending(5)[1].localCommitId, pending.localCommitId)
})
test('Broken members, wrong keys and changed manifest pins never expose an offline restore', async (t) => {
  const { src, out, restore, scratch, key, create, run } = await setup(t)
  await chmod(key, 0o644)
  await assert.rejects(create, /INVALID_BACKUP_KEY_FILE/)
  assert.deepEqual(await readdir(out), [])
  await chmod(key, 0o600)
  const copy = await create()
  const runRestore = (pin = copy.sha256) =>
    run(
      'restore',
      '--bundle',
      copy.path,
      '--sha256',
      pin,
      '--key-file',
      key,
      '--output',
      restore,
    )
  await assert.rejects(runRestore('0'.repeat(64)), /BACKUP_MANIFEST_MISMATCH/)
  const secret = await readFile(key)
  await writeFile(key, randomBytes(32).toString('hex'))
  await assert.rejects(runRestore, /SQLITE_BACKUP_FAILED/)
  await writeFile(key, secret)
  const member = join(copy.path, 'consumer.gcm'),
    data = await readFile(member)
  data[0] ^= 1
  await writeFile(member, data)
  await assert.rejects(runRestore, /SQLITE_BACKUP_FAILED/)
  await rm(member)
  await assert.rejects(runRestore, /SQLITE_BACKUP_FAILED/)
  assert.deepEqual(await readdir(restore), [])
  await rm(join(src, 'consumer.sqlite'))
  await assert.rejects(create, /SQLITE_BACKUP_FAILED/)
  assert.equal((await readdir(out)).length, 1)
  assert.deepEqual(await readdir(scratch), [])
})

test('Writers on opposite sides of the two-store barrier appear on the correct side of one cutoff', async (t) => {
  const { src, key, restore, run, create } = await setup(t)
  const producer = catalog(join(src, 'producer.sqlite')),
    consumer = new DatabaseSync(join(src, 'consumer.sqlite'))
  t.after(() => {
    producer.db.close()
    consumer.close()
  })
  consumer.exec('BEGIN IMMEDIATE')
  const subscription = randomUUID()
  consumer
    .prepare('INSERT INTO subscriptions VALUES (?,?)')
    .run(subscription, 'ab'.repeat(32))
  const copyPromise = create()
  // Wait for the child to hold the first write barrier while we hold the second.
  producer.db.exec('PRAGMA busy_timeout=0')
  let barrier = false
  try {
    for (let tries = 0; tries < 300 && !barrier; tries++) {
      try {
        producer.db.exec('BEGIN IMMEDIATE; ROLLBACK')
      } catch (e) {
        if (e.errcode !== 5) throw e
        barrier = true
      }
      if (!barrier) await delay(5)
    }
  } finally {
    consumer.exec('COMMIT')
  }
  producer.db.exec('PRAGMA busy_timeout=5000')
  const late = producer.mutate(
    actor,
    'CREATE',
    null,
    randomUUID(),
    fields(),
  ).body
  const copy = await copyPromise
  assert.equal(barrier, true)
  const result = await run(
    'restore',
    '--bundle',
    copy.path,
    '--sha256',
    copy.sha256,
    '--key-file',
    key,
    '--output',
    restore,
  )
  const restored = catalog(join(result.path, 'producer.sqlite')),
    other = new DatabaseSync(join(result.path, 'consumer.sqlite'), {
      readOnly: true,
    })
  try {
    assert.throws(() => restored.get(actor, late.draftId), /DRAFT_NOT_FOUND/)
    assert.equal(
      other.prepare('SELECT id FROM subscriptions').get().id,
      subscription,
    )
  } finally {
    restored.db.close()
    other.close()
  }
})

test('restore a schema v1 consumer backup before migrating the offline copy', async (t) => {
  const { src, restore, key, run, create } = await setup(t)
  const legacy = join(src, 'legacy.sqlite')
  const { localStore } = await import('@blobbus/db/sqlite')
  const v1 = localStore(
    0x42424331,
    'consumer_migrations',
    await readFile(
      new URL(
        '../../../apps/demo-consumer/migrations/001_consumer.sql',
        import.meta.url,
      ),
    ),
    'MIGRATE',
  )
  v1.migrate(legacy)
  const db = v1.open(legacy)
  const sub = randomUUID()
  db.prepare('INSERT INTO subscriptions VALUES(?,?)').run(sub, '1'.repeat(64))
  db.close()
  const { rename } = await import('node:fs/promises')
  await rename(legacy, join(src, 'consumer.sqlite'))
  const copy = await create()
  const result = await run(
    'restore',
    '--key-file',
    key,
    '--bundle',
    copy.path,
    '--sha256',
    copy.sha256,
    '--output',
    restore,
  )
  assert.equal(result.consumer.schemaVersion, 1)
  assert.equal(result.consumer.rows.subscriptions, '1')
  const path = join(result.path, 'consumer.sqlite')
  migrateConsumer(path)
  const migrated = new DatabaseSync(path)
  try {
    assert.equal(migrated.prepare('SELECT id FROM subscriptions').get().id, sub)
    assert.equal(
      migrated.prepare('SELECT count(*) n FROM effect_outbox').get().n,
      0,
    )
  } finally {
    migrated.close()
  }
})
