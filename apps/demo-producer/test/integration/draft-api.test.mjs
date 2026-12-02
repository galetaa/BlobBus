import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID, createHash } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { join } from 'node:path'
import process from 'node:process'
import pg from 'pg'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { migrateStore } from '@blobbus/db/migrations'
import {
  DraftPages,
  JobServiceAuth,
  draftServer,
  migrateProducer,
} from '../../dist/index.js'
import { actor, catalog, fields } from '../draft-support.mjs'

test('Private HTTP CRUD checks live session, scope and job grants; CAS, snapshots, receipts and actor revocation persist', async (t) => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    rw = new pg.Pool({ user: 'bb_test_control' }),
    auth = new pg.Pool({ user: 'bb_test_job_auth' })
  t.after(() => Promise.all([owner.end(), rw.end(), auth.end()]))
  await migrateStore(owner, 'control')
  const app = actor.appIds[0],
    service = randomBytes(32).toString('hex')
  async function user(role, scopes) {
    const id = randomUUID()
    await rw.query(
      "INSERT INTO control.users(id,login,normalized_login,display_name,password_hash,password_parameters,role,status,app_ids,scopes) VALUES($1,$1::uuid::text,$1::uuid::text,'test','disabled-test-login','{}',$2,'ACTIVE',$3,$4)",
      [id, role, [Buffer.from(app.slice(2), 'hex')], scopes],
    )
    return id
  }
  async function login(id) {
    const token = randomBytes(32)
    await rw.query(
      `INSERT INTO control.sessions(token_digest,user_id,auth_revision,csrf_digest,idle_expires_at,absolute_expires_at)
      SELECT $2,id,auth_revision,$3,statement_timestamp()+interval '30 minutes',statement_timestamp()+interval '8 hours' FROM control.users WHERE id=$1`,
      [id, createHash('sha256').update(token).digest(), randomBytes(32)],
    )
    return token.toString('base64url')
  }
  const writer = await user('operator', actor.scopes),
    viewer = await user('viewer', ['jobs:read'])
  let session = await login(writer)
  const viewSession = await login(viewer)
  const path = join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'draft-http.sqlite')
  migrateProducer(path)
  const store = catalog(path),
    pages = new DraftPages(store.db, randomBytes(32))
  const api = draftServer(
      store,
      pages,
      new JobServiceAuth(auth, service, app, actor.scopes),
    ),
    base = await api.listen({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    await api.close()
    store.db.close()
  })
  async function request(
    method,
    path,
    body,
    key = randomUUID(),
    token = session,
    extra = {},
  ) {
    const r = await globalThis.fetch(base + '/v1/' + path, {
      method,
      headers: {
        authorization: 'Bearer ' + service,
        'x-bb-session': token,
        'idempotency-key': key,
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...extra,
      },
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: r.status, body: await r.json() }
  }
  const f = fields(),
    createKey = randomUUID(),
    created = await request('POST', 'job-drafts', f, createKey)
  assert.equal(created.status, 201, JSON.stringify(created.body))
  const id = created.body.draftId,
    route = 'job-drafts/' + id
  const g = fields(),
    otherKey = randomUUID(),
    other = await request('POST', 'job-drafts', g, otherKey)
  assert.equal(other.status, 201)
  assert.equal(
    (await request('POST', 'job-drafts', f)).body.error.code,
    'JOB_ID_EXISTS',
  )
  assert.equal(
    (await request('POST', 'job-drafts', { ...f, actorId: writer })).status,
    422,
  )
  assert.equal(
    (await request('GET', route, null, randomUUID(), viewSession)).body.draft
      .createdBy,
    writer,
  )
  assert.equal(
    (await request('POST', 'job-drafts', fields(), randomUUID(), viewSession))
      .status,
    403,
  )
  assert.equal(
    (
      await request('GET', route, null, randomUUID(), session, {
        authorization: 'Bearer bad',
        'x-actor-id': writer,
      })
    ).status,
    401,
  )
  const snap = await request('GET', 'job-drafts?appId=' + app + '&limit=1')
  assert.equal(snap.body.totalMatched, '2')
  assert(snap.body.nextCursor)
  const filterRoute =
    'job-drafts?cursor=' + encodeURIComponent(snap.body.nextCursor)
  assert.equal(
    (await request('GET', filterRoute + '&state=PUBLISHED')).body.error.code,
    'CURSOR_CONTEXT_MISMATCH',
  )
  assert.equal(
    (await request('GET', filterRoute, null, randomUUID(), viewSession)).status,
    409,
  )
  const rename = await request('PATCH', route, {
    expectedRevision: '1',
    changes: { jobId: 'renamed', title: 'Только локальный текст' },
    reason: 'Изменение',
  })
  assert.equal(rename.body.revision, '2')
  assert.equal(
    (
      await request('PATCH', route, {
        expectedRevision: '1',
        changes: { title: 'stale' },
        reason: 'Тест',
      })
    ).body.error.code,
    'REVISION_CONFLICT',
  )
  assert.equal((await request('GET', route)).body.draft.jobId, 'renamed')
  const pubKey = randomUUID(),
    publish = { expectedRevision: '2', reason: 'Публикация' }
  assert.equal(
    (await request('POST', route + '/publish', publish, pubKey)).body.error
      .code,
    'JOB_GRANT_DENIED',
  )
  const deleteRoute =
      'job-drafts/' + other.body.draftId + '?expectedRevision=1',
    deleteKey = randomUUID(),
    reason = { 'x-operation-reason': 'Unused job draft' }
  const removed = await request(
    'DELETE',
    deleteRoute,
    null,
    deleteKey,
    session,
    reason,
  )
  assert.equal(removed.status, 200)
  assert.equal(
    (await request('DELETE', deleteRoute, null, deleteKey, session, reason))
      .body.replayed,
    true,
  )
  assert.equal(
    (await request('GET', 'job-drafts/' + other.body.draftId)).status,
    404,
  )
  const deletedReplay = await request('POST', 'job-drafts', g, otherKey)
  assert.equal(deletedReplay.status, 201)
  assert.equal(deletedReplay.body.resourceDeleted, true)
  assert.equal(deletedReplay.body.operationId, other.body.operationId)
  assert.equal(
    (await request('GET', 'job-drafts/' + other.body.draftId)).status,
    404,
  )
  const next = await request('GET', filterRoute)
  assert.equal(next.status, 200)
  assert.deepEqual(
    [snap.body.items[0], next.body.items[0]].map((d) => d.jobId).sort(),
    [f.jobId, g.jobId].sort(),
  )
  await rw.query('UPDATE control.users SET job_grants=$2 WHERE id=$1', [
    writer,
    JSON.stringify(actor.jobGrants),
  ])
  assert.equal(
    (await request('POST', route + '/publish', publish, pubKey)).body.error
      .code,
    'SESSION_INVALID',
  )
  session = await login(writer)
  const pub = await request('POST', route + '/publish', publish, pubKey)
  assert.equal(pub.status, 202, JSON.stringify(pub.body))
  assert.equal(pub.body.outboxState, 'PENDING_SIGNATURE')
  assert.equal(
    (await request('POST', route + '/publish', publish, pubKey)).body.eventId,
    pub.body.eventId,
  )
  assert.equal(
    (await request('GET', 'job-commands/' + pub.body.operationId)).body.eventId,
    pub.body.eventId,
  )
  assert.equal(
    (
      await request(
        'GET',
        'job-commands/' + pub.body.operationId,
        null,
        randomUUID(),
        viewSession,
      )
    ).status,
    404,
  )
  assert.equal(
    (await request('POST', 'job-drafts', fields(), createKey)).body.error.code,
    'IDEMPOTENCY_KEY_MISMATCH',
  )
  const again = await request('POST', 'job-drafts', {
    ...fields(),
    jobId: g.jobId,
  })
  assert.equal(again.status, 201)
  const client = new JobDraftClient(base, service)
  const fromSdk = await client.create(session, randomUUID(), fields())
  assert.equal((await client.get(session, fromSdk.draftId)).draft.revision, '1')
  const updated = await client.update(session, fromSdk.draftId, randomUUID(), {
    expectedRevision: '1',
    changes: { title: 'SDK и текст' },
    reason: 'Изменение',
  })
  await assert.rejects(
    client.publish(session, fromSdk.draftId, randomUUID(), {
      expectedRevision: '1',
      reason: 'stale',
    }),
    { code: 'REVISION_CONFLICT', details: { currentRevision: '2' } },
  )
  const sdkPage = await client.list(session, {
    appId: app,
    search: 'SDK и текст',
  })
  assert.equal(sdkPage.items[0].draftId, fromSdk.draftId)
  const sdkRemoved = await client.delete(
    session,
    fromSdk.draftId,
    randomUUID(),
    { expectedRevision: updated.revision, reason: 'Удаление через SDK' },
  )
  assert.equal(
    (await client.operation(session, sdkRemoved.operationId)).deleted,
    true,
  )
  assert.equal(
    (await client.publish(session, id, pubKey, publish)).eventId,
    pub.body.eventId,
  )
  const invalidRev = await request('PATCH', route, {
    expectedRevision: 'non-numeric',
    changes: { title: 'x' },
    reason: 'invalid',
  })
  assert.equal(invalidRev.status, 400)
  const sensitive =
    JSON.stringify(
      store.db.prepare('SELECT * FROM job_command_receipts').all(),
    ) + JSON.stringify(store.db.prepare('SELECT * FROM job_draft_audit').all())
  for (const text of [
    f.jobId,
    g.jobId,
    g.title,
    'Только локальный текст',
    g.executorId,
  ])
    assert(!sensitive.includes(text))
  const restricted = new JobServiceAuth(auth, service, app, ['jobs:read'])
  await assert.rejects(
    restricted.withActor('Bearer ' + service, session, (a) =>
      store.mutate(a, 'CREATE', null, randomUUID(), fields()),
    ),
    { code: 'SCOPE_DENIED' },
  )
  // Hold the same authorization locks as the producer. A parallel grant change must serialize behind them.
  await restricted.withActor('Bearer ' + service, session, async () => {
    const other = await rw.connect()
    try {
      await other.query('BEGIN')
      await other.query("SET LOCAL lock_timeout='75ms'")
      await assert.rejects(
        other.query("UPDATE control.users SET scopes='{}' WHERE id=$1", [
          writer,
        ]),
        { code: '55P03' },
      )
    } finally {
      await other.query('ROLLBACK')
      other.release()
    }
  })
  await rw.query("UPDATE control.users SET scopes='{}' WHERE id=$1", [writer])
  assert.equal(
    (await request('GET', 'job-commands/' + created.body.operationId)).status,
    401,
  )
  session = await login(writer)
  assert.equal(
    (await request('GET', 'job-commands/' + created.body.operationId)).status,
    403,
  )
  assert.equal((await request('POST', 'job-drafts', f, createKey)).status, 403)
  await assert.rejects(
    auth.query('SELECT token_digest FROM control.sessions'),
    { code: '42501' },
  )
})
