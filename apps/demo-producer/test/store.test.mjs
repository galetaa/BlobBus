import test from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import process from 'node:process'
import { URL, fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { verifyEnvelope } from '@blobbus/config'
import { actor, fields } from './draft-support.mjs'
import {
  migrateProducer,
  transaction,
  DraftCatalog,
  ProducerCheckpoints,
} from '../dist/index.js'
import { openStore, manifest, command, envelope, signer } from './support.mjs'

const harness = fileURLToPath(new URL('./process.mjs', import.meta.url))
function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bb-outbox-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'producer.sqlite')
  migrateProducer(path)
  migrateProducer(path)
  return path
}
function kill(path, mode) {
  const r = spawnSync(process.execPath, [harness, path, mode], {
    encoding: 'utf8',
    timeout: 15000,
  })
  assert.equal(r.signal, 'SIGKILL', r.stderr)
}

test('T-REL-001 crash before commit, after commit, and between signature and CAS', async (t) => {
  const path = database(t)
  kill(path, 'precommit')
  let store = openStore(path)
  for (const table of [
    'outbox',
    'business_entities',
    'producer_lanes',
    'producer_commands',
    'job_identity_reservations',
  ]) {
    assert.equal(
      store.db.prepare('SELECT count(*) AS n FROM ' + table).get().n,
      0,
    )
  }
  store.db.close()
  kill(path, 'postcommit')
  kill(path, 'signed')
  store = openStore(path)
  t.after(() => store.db.close())
  assert.equal(
    store.append(command, () => {
      throw Error('clock used on replay')
    }),
    envelope.expectedEventId,
  )
  assert.equal(
    store.db.prepare('SELECT signature FROM outbox').get().signature,
    null,
  )
  await assert.rejects(
    store.signPending(command.producer, async () => '0x' + '00'.repeat(65)),
    /INVALID_SIGNER/,
  )
  await Promise.all(
    [1, 2].map(() =>
      store.signPending(command.producer, (hash) => signer.sign({ hash })),
    ),
  )
  assert.deepEqual(store.signedEnvelope(envelope.expectedEventId), envelope)
  assert.equal((await verifyEnvelope(envelope, manifest)).valid, true)
  assert.equal(
    await store.signPending(command.producer, () => {
      throw Error('unexpected sign')
    }),
    null,
  )
  assert.equal(
    store.db.prepare('SELECT count(*) AS n FROM business_entities').get().n,
    1,
  )
  assert.throws(
    () => store.db.exec("UPDATE outbox SET payload=X'AA'"),
    /immutable/,
  )
  assert.throws(
    () => store.db.exec('UPDATE outbox SET signature=NULL'),
    /immutable/,
  )
})

test('Independent concurrent writers allocate contiguous positions and preserve command outcomes', async (t) => {
  const path = database(t)
  const keys = Array.from({ length: 5 }, () => randomUUID())
  await Promise.all(
    [...keys, keys[0]].map((key) =>
      promisify(execFile)(process.execPath, [harness, path, 'race', key], {
        timeout: 20000,
      }),
    ),
  )
  const store = openStore(path)
  t.after(() => store.db.close())
  const rows = store.db
    .prepare(
      'SELECT sequence,event_id,previous_event_id FROM outbox ORDER BY length(sequence),sequence',
    )
    .all()
  assert.equal(rows.length, keys.length)
  for (let i = 0; i < rows.length; i++) {
    assert.equal(rows[i].sequence, String(i + 1))
    assert.deepEqual(
      Buffer.from(rows[i].previous_event_id),
      i ? Buffer.from(rows[i - 1].event_id) : Buffer.alloc(32),
    )
  }
  assert.throws(
    () => store.append({ ...command, commandKey: keys[0] }),
    /IDEMPOTENCY_CONFLICT/,
  )
})

test('Business transition, reservation conflict, quota and caller rollback keep lane and outbox consistent', async (t) => {
  const path = database(t),
    store = openStore(path, 1)
  t.after(() => store.db.close())
  const id = store.append(command)
  function transition(eventType, payload) {
    return {
      ...command,
      commandKey: randomUUID(),
      eventType,
      payload: { jobId: 'sample-1', executorId: 'gpu-1', ...payload },
    }
  }
  assert.throws(
    () => store.append(transition(2, { startedAtMs: '100' })),
    /OUTBOX_QUOTA/,
  )
  await store.signPending(command.producer, (hash) => signer.sign({ hash }))
  assert.throws(
    () =>
      store.append(
        transition(3, {
          finishedAtMs: '100',
          resultDigest: command.payload.taskDigest,
          consumedUnits: '2',
        }),
      ),
    /INVALID_JOB_TRANSITION/,
  )
  assert.throws(
    () =>
      transaction(store.db, () => {
        store.appendInTransaction(
          transition(2, { startedAtMs: '100' }),
          () => 100n,
        )
        throw Error('rollback')
      }),
    /rollback/,
  )
  const started = store.append(transition(2, { startedAtMs: '100' }))
  await store.signPending(command.producer, (hash) => signer.sign({ hash }))
  assert.equal(store.signedEnvelope(started).previousEventId, id)
  store.append(transition(4, { finishedAtMs: '101', errorCode: 'TIMEOUT' }))
  await store.signPending(command.producer, (hash) => signer.sign({ hash }))
  assert.equal(
    store.db.prepare('SELECT state FROM business_entities').get().state,
    'FAILED',
  )
  assert.throws(
    () => store.append(transition(2, { startedAtMs: '102' })),
    /INVALID_JOB_TRANSITION/,
  )
  new DraftCatalog(store).mutate(actor, 'CREATE', null, randomUUID(), {
    ...fields(),
    jobId: 'held',
  })
  assert.throws(
    () =>
      store.append({
        ...command,
        commandKey: randomUUID(),
        payload: { ...command.payload, jobId: 'held' },
      }),
    /JOB_ID_EXISTS/,
  )
  assert.equal(
    store.db.prepare('SELECT last_sequence FROM producer_lanes').get()
      .last_sequence,
    '3',
  )
})

test('SQLite backup restores committed outbox, lane and command outcome', async (t) => {
  const { backup } = await import('node:sqlite')
  const path = database(t),
    live = openStore(path)
  t.after(() => live.db.close())
  const id = live.append(command, () => 1700000000000n)
  await live.signPending(command.producer, (hash) => signer.sign({ hash }))
  const restored = path + '.backup'
  await backup(live.db, restored)
  const copy = openStore(restored)
  t.after(() => copy.db.close())
  assert.equal(copy.append(command), id)
  assert.deepEqual(copy.signedEnvelope(id), envelope)
  assert.equal(copy.db.prepare('PRAGMA foreign_key_check').all().length, 0)
  assert.equal(
    copy.db.prepare('PRAGMA integrity_check').get().integrity_check,
    'ok',
  )
})

test('Checkpoint signing and replay pin the original SQLite outbox prefix across restart', async (t) => {
  const path = database(t)
  let store = openStore(path)
  const key = randomUUID(),
    input = {
      commandKey: key,
      producer: command.producer,
      producerEpoch: command.producerEpoch,
      streamId: command.streamId,
    }
  let checkpoints = new ProducerCheckpoints(store)
  const sign = (id) => signer.sign({ hash: id })
  const empty = checkpoints.prepare(input, () => 1n)
  assert.throws(
    () =>
      checkpoints.prepare({
        ...input,
        commandKey: randomUUID(),
        lastSequence: '1',
      }),
    /PREFIX_UNAVAILABLE/,
  )
  await assert.rejects(checkpoints.envelope(key), /PENDING_SIGNATURE/)
  await assert.rejects(
    checkpoints.sign(key, '0x' + '11'.repeat(20), sign),
    /WRONG_CHECKPOINT_SIGNER/,
  )
  const tip = store.append(command)
  store.db.close()
  store = openStore(path)
  t.after(() => store.db.close())
  checkpoints = new ProducerCheckpoints(store)
  assert.equal(
    checkpoints.prepare(input, () => {
      throw Error('clock used on retry')
    }),
    empty,
  )
  const old = await checkpoints.sign(key, command.producer, sign)
  assert.equal(old.lastSequence, '0')
  assert.equal(old.lastEventId, '0x' + '00'.repeat(32))
  assert.throws(
    () => checkpoints.prepare({ ...input, lastSequence: '0' }),
    /IDEMPOTENCY_KEY_REUSED/,
  )
  const current = { ...input, commandKey: randomUUID() }
  checkpoints.prepare(current, () => 2n)
  await assert.rejects(
    checkpoints.sign(
      current.commandKey,
      command.producer,
      async () => old.signature,
    ),
    /INVALID_SIGNATURE/,
  )
  const [one, two] = await Promise.all(
    [0, 1].map(() =>
      checkpoints.sign(current.commandKey, command.producer, sign),
    ),
  )
  assert.deepEqual(one, two)
  assert.equal(one.lastSequence, '1')
  assert.equal(one.lastEventId, tip)
  assert.equal(one.issuedAtMs, '2')
  assert.throws(
    () => store.db.exec("UPDATE producer_checkpoints SET statement='{}'"),
    /immutable/,
  )
  assert.throws(
    () => store.db.exec('DELETE FROM producer_checkpoints'),
    /immutable/,
  )
})
