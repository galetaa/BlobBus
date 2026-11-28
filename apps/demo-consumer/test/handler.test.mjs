import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { URL } from 'node:url'
import { localStore } from '@blobbus/db/sqlite'
import { ConsumerRunner } from '@blobbus/sdk'
import { ConsumerStore, migrateConsumer, openConsumer } from '../dist/index.js'
import { delivery, events, manifest, sub } from './support.mjs'

function files(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bb-handler-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'consumer.sqlite')
}

test('T-REL-008 application handler suspends after business DML, rolls back, retries and commits once across fresh leases', async (t) => {
  const path = files(t)
  migrateConsumer(path)
  const db = openConsumer(path)
  const observer = new DatabaseSync(path, { readOnly: true })
  t.after(() => {
    db.close()
    observer.close()
  })
  db.exec('CREATE TABLE applied(event_id TEXT PRIMARY KEY) STRICT')
  let saved,
    fail = true,
    calls = 0,
    polls = 0
  const paused = Promise.withResolvers(),
    proceed = Promise.withResolvers()
  const statements = {
    record: 'INSERT INTO applied VALUES(?)',
    count: 'SELECT count(*) n FROM applied',
  }
  const projection = {
    version: 'local-app-v3',
    statements,
    async handler(event, tx) {
      saved = tx
      calls++
      tx.business.run('record', event.eventId)
      assert.equal(tx.business.get('count').n, 1)
      for (const kind of ['notify', 'index'])
        await tx.enqueueExternalEffect({
          kind,
          body: JSON.stringify({ eventId: event.eventId }),
        })
      if (fail) {
        paused.resolve()
        await proceed.promise
        throw new Error('synthetic local failure')
      }
    },
  }
  const store = new ConsumerStore(db, sub, manifest, projection)
  const counts = () =>
    ['inbox', 'applied', 'effect_outbox', 'local_cursors', 'ack_outbox'].map(
      (table) => observer.prepare('SELECT count(*) n FROM ' + table).get().n,
    )
  let item = await delivery(events[0])
  const acks = [],
    nacks = []
  const runner = new ConsumerRunner({
    subscriptionId: sub,
    consumerId: randomUUID(),
    manifest,
    store,
    handler: projection.handler,
    handlerVersion: projection.version,
    maxParallelLanes: 1,
    reader: {
      subscriptionId: sub,
      async poll(_consumer, limit) {
        polls++
        assert.equal(limit, 1)
        return [item]
      },
      async acknowledge(intent) {
        const row = observer
          .prepare(
            'SELECT event_id,handler_version FROM inbox WHERE local_commit_id=?',
          )
          .get(intent.localCommitId)
        assert.deepEqual(
          Buffer.from(row.event_id),
          Buffer.from(item.eventId.slice(2), 'hex'),
        )
        assert.equal(row.handler_version, projection.version)
        acks.push(intent.localCommitId)
      },
      async nack(_ref, reason) {
        nacks.push(reason)
        assert.deepEqual(counts(), [0, 0, 0, 0, 0])
      },
    },
  })
  const first = runner.tick()
  await paused.promise
  assert.equal(runner.tick(), first)
  assert.equal(polls, 1)
  assert.deepEqual(counts(), [0, 0, 0, 0, 0])
  assert.deepEqual(store.pending(5), [])
  assert.deepEqual(acks, [])
  proceed.resolve()
  assert.equal((await first).rejected, 1)
  assert.deepEqual(nacks, ['TRANSIENT_HANDLER_ERROR'])
  assert.throws(
    () => saved.business.run('record', 'escaped'),
    /CONSUMER_TRANSACTION_CLOSED/,
  )
  assert.throws(
    () => saved.enqueueExternalEffect({ kind: 'escaped', body: 'x' }),
    /CONSUMER_TRANSACTION_CLOSED/,
  )
  fail = false
  assert.equal((await runner.tick()).applied, 1)
  assert.deepEqual(counts(), [1, 1, 2, 1, 1])
  const old = saved
  item = await delivery(events[0])
  assert.equal((await runner.tick()).duplicates, 1)
  assert.equal(calls, 2)
  assert.equal(acks.length, 2)
  assert.equal(acks[1], acks[0])
  assert.deepEqual(counts(), [1, 1, 2, 1, 2])
  assert.throws(() => old.business.get('count'), /CONSUMER_TRANSACTION_CLOSED/)
  assert.throws(
    () =>
      new ConsumerStore(db, sub, manifest, {
        ...projection,
        statements: { finish: 'COMMIT' },
      }),
    /BUSINESS_QUERY_REQUIRED/,
  )
})

test('schema v1 with installed job trigger upgrades an existing UNKNOWN command and retains its downstream identity', async (t) => {
  const path = files(t)
  const v1 = localStore(
    0x42424331,
    'consumer_migrations',
    readFileSync(new URL('../migrations/001_consumer.sql', import.meta.url)),
    'MIGRATE',
  )
  v1.migrate(path)
  const prior = v1.open(path)
  const id = Buffer.alloc(32, 37),
    commandKey = 'retained-key'
  prior
    .prepare('INSERT INTO subscriptions VALUES(?,?)')
    .run(sub, manifest.digest)
  prior
    .prepare('INSERT INTO inbox VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(
      sub,
      id,
      'old',
      'lane',
      '1',
      '1'.padStart(20, '0'),
      Buffer.alloc(32),
      Buffer.alloc(0),
      Buffer.alloc(65),
      '{}',
      '2026-11-28',
      randomUUID(),
      'gpu-v1',
    )
  prior.exec(`CREATE TABLE effect_outbox(
    subscription_id TEXT,event_id BLOB,command_key TEXT UNIQUE,body TEXT,state TEXT DEFAULT 'PENDING',attempts INTEGER DEFAULT 0,receipt_id TEXT,sink_origin TEXT,sink_deduplicates INTEGER,
    PRIMARY KEY(subscription_id,event_id), FOREIGN KEY(subscription_id,event_id) REFERENCES inbox(subscription_id,event_id)) STRICT;`)
  prior
    .prepare('INSERT INTO effect_outbox VALUES(?,?,?,?,?,?,?,?,?)')
    .run(sub, id, commandKey, '{}', 'UNKNOWN', 1, null, 'http://127.0.0.1', 0)
  prior.exec(
    readFileSync(
      new URL('../examples/job-created-effect.sql', import.meta.url),
      'utf8',
    ),
  )
  prior.close()
  migrateConsumer(path)
  migrateConsumer(path)
  const db = openConsumer(path)
  t.after(() => db.close())
  const store = new ConsumerStore(db, sub, manifest)
  assert.equal(await store.apply(await delivery(events[0])), 'APPLIED')
  const retained = db
    .prepare(
      'SELECT command_key,body,state,attempts,sink_origin,sink_deduplicates FROM effect_outbox WHERE event_id=?',
    )
    .get(id)
  assert.deepEqual(Object.values(retained), [
    commandKey,
    '{}',
    'UNKNOWN',
    1,
    'http://127.0.0.1',
    0,
  ])
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM effect_outbox WHERE state='PENDING'")
      .get().n,
    1,
  )
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
})

test('overlapping SQLite writers preserve a previously committed ACK settlement when another lane rolls back', async (t) => {
  const path = files(t)
  migrateConsumer(path)
  const db = openConsumer(path),
    other = openConsumer(path)
  t.after(() => {
    db.close()
    other.close()
  })
  const normal = new ConsumerStore(other, sub, manifest)
  const paused = Promise.withResolvers(),
    release = Promise.withResolvers()
  const stalled = new ConsumerStore(db, sub, manifest, {
    version: 'test-stalled',
    statements: {},
    async handler() {
      paused.resolve()
      await release.promise
      throw new Error('abort')
    },
  })
  await normal.apply(await delivery(events[0]))
  const applying = stalled.apply(await delivery(events[1]))
  await paused.promise
  const [committed] = stalled.pending(5)
  const ack = normal.settle(committed.id, 'ACKNOWLEDGED')
  const next = normal.apply(await delivery(events[2]))
  release.resolve()
  await assert.rejects(applying, /BUSINESS_HANDLER_FAILED/)
  await ack
  assert.equal(await next, 'APPLIED')
  assert.equal(
    db
      .prepare("SELECT count(*) n FROM ack_outbox WHERE state='ACKNOWLEDGED'")
      .get().n,
    1,
  )
  assert.equal(db.prepare('SELECT count(*) n FROM inbox').get().n, 2)
  assert.equal(normal.pending(5).length, 1)
})
