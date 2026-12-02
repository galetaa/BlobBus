import { backup } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID, randomBytes } from 'node:crypto'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, URL } from 'node:url'
import { execFile, spawnSync } from 'node:child_process'
import { promisify } from 'node:util'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { localStore } from '@blobbus/db/sqlite'
import { DraftPages, migrateProducer, ProducerStore } from '../dist/index.js'
import { actor, fields, catalog } from './draft-support.mjs'
import { command, manifest, signer } from './support.mjs'
const child = fileURLToPath(new URL('draft-process.mjs', import.meta.url)),
  run = promisify(execFile)
function pathFor(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bb-drafts-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  return join(dir, 'jobs.sqlite')
}

test('Version 1 upgrades existing GPU jobs and signed identities; a conflicting reservation rolls back the entire migration', (t) => {
  const v1 = localStore(
    0x42425031,
    'producer_migrations',
    readFileSync(new URL('../migrations/001_producer.sql', import.meta.url)),
    'MIGRATION_REQUIRED',
  )
  for (const conflict of [false, true]) {
    const file = pathFor(t)
    v1.migrate(file)
    const db = v1.open(file),
      p = new ProducerStore(db, manifest, {
        pendingSignatureLimit: 64,
        requestedUnitsLimit: 1000n,
      }),
      id = p.append(command)
    if (conflict)
      db.prepare("UPDATE job_identity_reservations SET job_id='other'").run()
    else db.exec('DELETE FROM job_identity_reservations')
    db.close()
    if (conflict) {
      assert.throws(() => migrateProducer(file))
      const old = v1.open(file)
      assert.equal(old.prepare('PRAGMA user_version').get().user_version, 1)
      assert.equal(
        old
          .prepare("SELECT 1 FROM sqlite_schema WHERE name='job_drafts'")
          .get(),
        undefined,
      )
      old.close()
    } else {
      migrateProducer(file)
      migrateProducer(file)
      const c = catalog(file)
      assert.equal(
        c.db.prepare('SELECT job_id FROM job_identity_reservations').get()
          .job_id,
        command.payload.jobId,
      )
      assert.equal(
        c.db.prepare('SELECT lower(hex(event_id)) id FROM outbox').get().id,
        id.slice(2),
      )
      assert.throws(
        () =>
          c.mutate(actor, 'CREATE', null, randomUUID(), {
            ...fields(),
            jobId: command.payload.jobId,
          }),
        /JOB_ID_EXISTS/,
      )
      assert.equal(c.db.prepare('SELECT count(*) n FROM job_drafts').get().n, 0)
      c.db.close()
    }
  }
})

test('Publish rollback, restart replay and competing publish/delete serialize business, reservation, lane, outbox and draft receipt', async (t) => {
  const path = pathFor(t)
  migrateProducer(path)
  const c = catalog(path)
  t.after(() => c.db.close())
  const first = fields(),
    id = c.mutate(actor, 'CREATE', null, randomUUID(), first).body.draftId,
    key = randomUUID()
  function kill(mode) {
    const r = spawnSync(process.execPath, [child, path, id, mode, key], {
      timeout: 10000,
    })
    assert.equal(r.signal, 'SIGKILL', r.stderr.toString())
  }
  function counts() {
    return [
      'business_entities',
      'producer_lanes',
      'outbox',
      'job_command_receipts',
      'job_draft_audit',
    ].map((n) => c.db.prepare('SELECT count(*) n FROM ' + n).get().n)
  }
  for (const cutpoint of [
    'lane',
    'outbox',
    'business',
    'reservation',
    'producerReceipt',
    'freeze',
    'before',
    'audit',
  ]) {
    kill(cutpoint)
    assert.deepEqual(counts(), [0, 0, 0, 1, 1])
    assert.equal(c.get(actor, id).draft.state, 'DRAFT')
    assert.equal(
      c.db.prepare('SELECT draft_id FROM job_identity_reservations').get()
        .draft_id,
      id,
    )
    assert.equal(
      c.db.prepare('SELECT count(*) n FROM producer_commands').get().n,
      0,
    )
  }
  kill('after')
  assert.deepEqual(counts(), [1, 1, 1, 2, 2])
  const retry = c.mutate(actor, 'PUBLISH', id, key, {
    expectedRevision: '1',
    reason: 'publish-race',
  })
  assert.equal(retry.status, 202)
  assert.equal(retry.body.replayed, true)
  const frozen = c.get(actor, id)
  assert.equal(frozen.draft.publishedEventId, retry.body.eventId)
  assert.equal(frozen.publicationStatus.outboxState, 'PENDING_SIGNATURE')
  const bytes = Buffer.from(
    c.db.prepare('SELECT payload FROM outbox').get().payload,
  ).toString()
  assert.deepEqual(JSON.parse(bytes), {
    executorId: first.executorId,
    jobId: first.jobId,
    requestedUnits: first.requestedUnits,
    taskDigest: first.taskDigest,
  })
  assert.throws(
    () =>
      c.mutate({ ...actor, jobGrants: [] }, 'PUBLISH', id, key, {
        expectedRevision: '1',
        reason: 'publish-race',
      }),
    /JOB_GRANT_DENIED/,
  )
  assert.throws(
    () =>
      c.mutate(actor, 'DELETE', id, randomUUID(), {
        expectedRevision: '2',
        reason: 'frozen',
      }),
    /DRAFT_ALREADY_PUBLISHED/,
  )
  assert.throws(
    () => c.db.prepare('DELETE FROM job_drafts WHERE draft_id=?').run(id),
    /DRAFT_ALREADY_PUBLISHED/,
  )
  const other = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
    .draftId
  const results = await Promise.all(
    ['delete', 'publish'].map(async (mode) =>
      JSON.parse(
        (await run(process.execPath, [child, path, other, mode])).stdout,
      ),
    ),
  )
  if (results[0].status === 200) {
    assert.equal(results[1].code, 'DRAFT_NOT_FOUND')
    assert.deepEqual(counts(), [1, 1, 1, 4, 4])
  } else {
    assert.equal(results[0].code, 'DRAFT_ALREADY_PUBLISHED')
    assert.equal(results[1].status, 202)
    assert.deepEqual(counts(), [2, 1, 2, 4, 4])
  }
})

test('Snapshot caps, invalid filters, revision bounds and publication replay retain independent current state', async (t) => {
  const path = pathFor(t)
  migrateProducer(path)
  const c = catalog(path)
  t.after(() => c.db.close())
  const pages = new DraftPages(c.db, randomBytes(32)),
    input = { appId: actor.appIds[0], limit: '1' }
  const id = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
    .draftId
  const second = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
    .draftId
  const page = pages.page(actor, input)
  const colleague = { ...actor, id: randomUUID() }
  assert.equal(pages.page(colleague, { ...input, mine: '1' }).totalMatched, '0')
  assert.equal(pages.page(colleague, input).totalMatched, '2')
  assert.throws(() => pages.page(actor, { cursor: page.nextCursor, mine: '1' }), /CURSOR_CONTEXT_MISMATCH/)
  assert.throws(
    () => pages.page(actor, { ...input, limit: '201' }),
    /INVALID_FILTER/,
  )
  assert.throws(
    () => pages.page(actor, { cursor: 'changed' }),
    /INVALID_CURSOR/,
  )
  for (let i = 1; i < 4; i++) pages.page(actor, input)
  assert.throws(() => pages.page(actor, input), /SNAPSHOT_QUOTA_EXCEEDED/)
  c.db
    .prepare(
      "UPDATE job_list_snapshots SET expires_at='1970-01-01T00:00:00.000Z'",
    )
    .run()
  assert.throws(
    () => pages.page(actor, { cursor: page.nextCursor }),
    /CURSOR_EXPIRED/,
  )
  assert.equal(pages.page(actor, input).totalMatched, '2')
  c.db
    .prepare('UPDATE job_drafts SET revision=2147483647 WHERE draft_id=?')
    .run(id)
  assert.throws(
    () =>
      c.mutate(actor, 'UPDATE', id, randomUUID(), {
        expectedRevision: '2147483647',
        changes: { title: 'maximum revision' },
        reason: 'bounds',
      }),
    /REVISION_EXHAUSTED/,
  )
  const key = randomUUID(),
    args = [
      actor,
      'PUBLISH',
      second,
      key,
      { expectedRevision: '1', reason: 'publish test' },
    ]
  const original = c.mutate(...args)
  await c.producer.signPending(command.producer, (hash) =>
    signer.sign({ hash }),
  )
  const repeated = c.mutate(...args)
  assert.equal(repeated.body.eventId, original.body.eventId)
  assert.equal(repeated.body.outboxState, 'PENDING_SIGNATURE')
  assert.equal(repeated.body.currentOutboxState, 'READY_TO_SEND')
  for (const requestedUnits of [
    '00',
    '9007199254740993',
    '18446744073709551616',
  ]) {
    assert.throws(() =>
      c.mutate(actor, 'CREATE', null, randomUUID(), {
        ...fields(),
        requestedUnits,
      }),
    )
  }
  for (const table of ['job_draft_audit', 'job_command_receipts'])
    assert.throws(() => c.db.exec('DELETE FROM ' + table), /IMMUTABLE/)
})

test('The all-state snapshot limit includes published rows; the active cap counts only drafts and a failed snapshot leaves no rows', (t) => {
  const path = pathFor(t)
  migrateProducer(path)
  const c = catalog(path)
  t.after(() => c.db.close())
  const d = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body.draftId
  c.mutate(actor, 'PUBLISH', d, randomUUID(), {
    expectedRevision: '1',
    reason: 'count published rows',
  })
  const source = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
    .draftId
  // Load the rest of the catalog with valid ownership and unique IDs in one test setup transaction.
  c.db.function('test_uuid', () => randomUUID())
  c.db.exec('BEGIN IMMEDIATE')
  c.db
    .prepare(
      `WITH RECURSIVE series(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM series WHERE n<9999)
    INSERT INTO job_drafts SELECT test_uuid(),app_id,producer,producer_epoch,stream_id,'bulk-'||n,title,executor_id,task_digest,
    requested_units,service_class,state,revision,created_by,updated_by,created_at,updated_at,published_event_id,published_at
    FROM job_drafts,series WHERE draft_id=?`,
    )
    .run(source)
  c.db.exec(
    "INSERT INTO job_identity_reservations(app_id,job_id,draft_id) SELECT app_id,job_id,draft_id FROM job_drafts WHERE job_id LIKE 'bulk-%'",
  )
  c.db.exec('COMMIT')
  const pages = new DraftPages(c.db, randomBytes(32))
  assert.throws(
    () => pages.page(actor, { appId: actor.appIds[0] }),
    /SNAPSHOT_TOO_LARGE/,
  )
  assert.equal(
    c.db.prepare('SELECT count(*) n FROM job_list_snapshot_rows').get().n,
    0,
  )
  assert.equal(
    c.db.prepare('SELECT count(*) n FROM job_list_snapshots').get().n,
    0,
  )
  assert.throws(
    () => c.mutate(actor, 'CREATE', null, randomUUID(), fields()),
    /DRAFT_QUOTA_EXCEEDED/,
  )
  assert.equal(
    pages.page(actor, { appId: actor.appIds[0], state: 'PUBLISHED' }).items[0]
      .draftId,
    d,
  )
})

test('SQLite online backup restores mutable drafts, a deleted receipt, a frozen publication and their reservations together', async (t) => {
  const path = pathFor(t)
  migrateProducer(path)
  const c = catalog(path)
  t.after(() => c.db.close())
  const initial = fields(),
    key = randomUUID(),
    gone = c.mutate(actor, 'CREATE', null, key, initial)
  c.mutate(actor, 'DELETE', gone.body.draftId, randomUUID(), {
    expectedRevision: '1',
    reason: 'discard',
  })
  const mutable = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
    .draftId
  const pub = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
    .draftId
  const submitted = c.mutate(actor, 'PUBLISH', pub, randomUUID(), {
    expectedRevision: '1',
    reason: 'restore test',
  })
  await backup(c.db, path + '.backup')
  const restored = catalog(path + '.backup')
  t.after(() => restored.db.close())
  assert.equal(
    restored.db.prepare('PRAGMA integrity_check').get().integrity_check,
    'ok',
  )
  assert.deepEqual(restored.db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(
    restored.mutate(actor, 'CREATE', null, key, initial).body.resourceDeleted,
    true,
  )
  for (const id of [pub, mutable])
    assert.deepEqual(restored.get(actor, id), c.get(actor, id))
  assert.equal(
    restored.operation(actor, submitted.body.operationId).eventId,
    submitted.body.eventId,
  )
  assert.equal(
    restored.db
      .prepare('SELECT count(*) n FROM job_identity_reservations')
      .get().n,
    2,
  )
})

test('Competing processes with the same revision serialize update/update, update/delete and update/publish', async (t) => {
  const file = pathFor(t)
  migrateProducer(file)
  const c = catalog(file)
  t.after(() => c.db.close())
  for (const other of ['update', 'delete', 'publish']) {
    const id = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
      .draftId
    const outcomes = await Promise.all(
      ['update', other].map(async (mode) =>
        JSON.parse(
          (await run(process.execPath, [child, file, id, mode])).stdout,
        ),
      ),
    )
    const winners = outcomes.filter((r) => [200, 202].includes(r.status))
    assert.equal(winners.length, 1)
    assert(
      [
        'DRAFT_NOT_FOUND',
        'DRAFT_ALREADY_PUBLISHED',
        'REVISION_CONFLICT',
      ].includes(outcomes.find((r) => r.code)?.code),
    )
    if (winners[0].body.deleted)
      assert.throws(() => c.get(actor, id), /DRAFT_NOT_FOUND/)
    else {
      const row = c.get(actor, id).draft
      assert.equal(row.revision, '2')
      if (winners[0].body.eventId)
        assert.equal(row.publishedEventId, winners[0].body.eventId)
      else assert.equal(row.state, 'DRAFT')
    }
    assert.equal(
      c.db
        .prepare('SELECT count(*) n FROM job_command_receipts WHERE draft_id=?')
        .get(id).n,
      2,
    )
  }
})

test('draft detail projects the admission receipt only for the matching published event', (t) => {
  const path = pathFor(t)
  migrateProducer(path)
  const c = catalog(path)
  t.after(() => c.db.close())
  const id = c.mutate(actor, 'CREATE', null, randomUUID(), fields()).body
    .draftId
  const { eventId } = c.mutate(actor, 'PUBLISH', id, randomUUID(), {
    expectedRevision: '1',
    reason: 'Выпуск',
  }).body
  assert.deepEqual(c.get(actor, id).publicationStatus, {
    outboxState: 'PENDING_SIGNATURE',
  })
  const safe = {
    result: 'ACCEPTED',
    acceptedAt: '2026-11-28T10:00:00.000Z',
    deadlineAt: '2026-11-28T10:01:00.000Z',
    policyVersion: 1,
    admissionState: 'QUEUED',
  }
  const update = c.db.prepare(
    'UPDATE outbox SET publisher_receipt=? WHERE event_id=?',
  )
  const event = Buffer.from(eventId.slice(2), 'hex')
  update.run(
    JSON.stringify({
      ...safe,
      eventId,
      requestId: 'private-upstream-request',
      statusUrl: '/internal',
    }),
    event,
  )
  assert.deepEqual(c.get(actor, id).publicationStatus.admission, safe)
  update.run(JSON.stringify({ ...safe, eventId: '0x' + 'f'.repeat(64) }), event)
  assert.throws(() => c.get(actor, id), /PUBLISHER_RECEIPT_MISMATCH/)
})
