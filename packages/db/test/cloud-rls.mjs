import process from 'node:process'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
// Exercise PostgreSQL policy evaluation using separate LOGINs, including reuse of one connection.
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { Buffer } from 'node:buffer'
import pg from 'pg'
import { migrateStore, verifyStore } from '../dist/migrations.js'
import { cloudPool, cloudTransaction } from '../dist/cloud.js'
import { createTestLogin, fixturePassword } from './connection.mjs'

test('Cloud roles isolate installations, memberships, apps, private views and append-only receipts across pooled transactions', async (t) => {
  function pool(user) {
    const p = new pg.Pool({ user, max: 1 })
    t.after(() => p.end())
    return p
  }
  const admin = pool('bb_test_admin')
  await admin.query(
    readFileSync(
      new URL('../../../infra/postgres/cloud-roles.sql', import.meta.url),
      'utf8',
    ),
  )
  for (const [login, role] of [
    ['runtime', 'app'],
    ['provision', 'provision'],
    ['migration', 'migrator'],
  ])
    await createTestLogin(admin, 'bb_cloud_test_' + login, 'bb_cloud_' + role)
  const migrator = pool('bb_cloud_test_migration'),
    app = pool('bb_cloud_test_runtime'),
    provision = pool('bb_cloud_test_provision')
  await migrateStore(migrator, 'bb_cloud')
  await migrateStore(migrator, 'bb_cloud')
  await verifyStore(app, 'bb_cloud')
  if (process.env.BB_TEST_CLOUD_TLS === '1') {
    const password = fixturePassword() ?? randomBytes(32).toString('hex')
    await admin.query(
      "ALTER ROLE bb_cloud_test_runtime PASSWORD '" + password + "'",
    )
    const conf = {
      CLOUD_DATABASE_URL:
        'postgresql://bb_cloud_test_runtime:' +
        password +
        '@localhost:' +
        process.env.PGPORT +
        '/postgres',
      CLOUD_TLS_CA_FILE: join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'ca.pem'),
    }
    const client = cloudPool('runtime', conf)
    try {
      assert.equal(
        (
          await client.query(
            'SELECT ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()',
          )
        ).rows[0].ssl,
        true,
      )
    } finally {
      await client.end()
    }
    for (const negative of [
      {
        ...conf,
        CLOUD_DATABASE_URL: conf.CLOUD_DATABASE_URL.replace(
          '@localhost:',
          '@127.0.0.1:',
        ),
      },
      {
        ...conf,
        CLOUD_TLS_CA_FILE: join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'data/server.crt'),
      },
    ]) {
      const wrong = cloudPool('runtime', negative)
      try {
        await assert.rejects(wrong.query('SELECT 1'), (err) =>
          [
            'ERR_TLS_CERT_ALTNAME_INVALID',
            'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
            'SELF_SIGNED_CERT_IN_CHAIN',
            'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
          ].includes(err.code),
        )
      } finally {
        await wrong.end()
      }
    }
    assert.throws(
      () =>
        cloudPool('runtime', {
          ...conf,
          CLOUD_DATABASE_URL: conf.CLOUD_DATABASE_URL + '?sslmode=disable',
        }),
      /INVALID_CLOUD_CONFIGURATION/,
    )
  }
  const w = randomUUID(),
    other = randomUUID(),
    installation = randomUUID(),
    otherInstallation = randomUUID(),
    alice = randomUUID(),
    bob = randomUUID(),
    outsider = randomUUID()
  const appId = '0x' + '12'.repeat(32),
    deniedApp = '0x' + '23'.repeat(32),
    bytes = (h) => Buffer.from(h.slice(2), 'hex')
  const deployment = {
    id: installation,
    chainId: '1',
    registry: '0x' + '01'.repeat(20),
    appIds: [appId],
    moderationWorkspaceIds: [w],
  }
  const run = (actor, work, workspace = w, db = app, settings = deployment) =>
    cloudTransaction(
      db,
      settings,
      {
        userId: actor,
        appIds: [appId, deniedApp],
        role: actor === alice ? 'owner' : 'viewer',
      },
      workspace,
      work,
      db === provision ? 'provision' : 'runtime',
    )
  for (const [workspace, inst] of [
    [w, installation],
    [other, otherInstallation],
  ]) {
    await admin.query(
      "INSERT INTO bb_cloud.workspaces(id,installation_id,name) VALUES($1,$2,'workspace')",
      [workspace, inst],
    )
    for (const id of [appId, deniedApp])
      await admin.query(
        'INSERT INTO bb_cloud.workspace_apps VALUES($1,$2,$3)',
        [inst, workspace, bytes(id)],
      )
    for (const user of [alice, bob])
      await admin.query(
        "INSERT INTO bb_cloud.memberships(installation_id,workspace_id,local_user_id,status) VALUES($1,$2,$3,'ACTIVE')",
        [inst, workspace, user],
      )
  }
  await assert.rejects(
    run(alice, async () => {}, null, admin),
    /CLOUD_ROLE_MISMATCH/,
  )
  const show = async (c) =>
    (await c.query('SELECT id FROM bb_cloud.saved_views ORDER BY id')).rows.map(
      (x) => x.id,
    )
  const insert =
    (owner, vis, id = randomUUID(), chosenApp = appId) =>
    (c) =>
      c.query(
        `INSERT INTO bb_cloud.saved_views(id,workspace_id,owner_user_id,chain_id,registry,app_id,name,view_kind,filters,visibility)
    VALUES($1,$2,$3,1,$4,$5,'scope','EVENTS','{"schemaVersion":1}',$6)`,
        [id, w, owner, Buffer.alloc(20, 1), bytes(chosenApp), vis],
      )
  const privateId = randomUUID(),
    sharedId = randomUUID()
  await run(bob, insert(bob, 'PRIVATE', privateId))
  await run(bob, insert(bob, 'WORKSPACE', sharedId))
  assert.deepEqual(await run(alice, show), [sharedId])
  assert.deepEqual(await run(bob, show), [privateId, sharedId].sort())
  assert.deepEqual(await show(app), [])
  await assert.rejects(run(outsider, show), /WORKSPACE_NOT_FOUND/)
  await assert.rejects(run(bob, show, other), /WORKSPACE_NOT_FOUND/)
  await assert.rejects(run(bob, insert(alice, 'WORKSPACE')), { code: '42501' })
  await assert.rejects(
    run(bob, insert(bob, 'WORKSPACE', randomUUID(), deniedApp)),
    { code: '42501' },
  )
  await assert.rejects(
    run(bob, (c) =>
      c.query('UPDATE bb_cloud.saved_views SET owner_user_id=$1 WHERE id=$2', [
        alice,
        privateId,
      ]),
    ),
    { code: '42501' },
  )
  assert.equal(
    (
      await run(alice, (c) =>
        c.query(
          "UPDATE bb_cloud.saved_views SET name='moderated' WHERE id=$1",
          [privateId],
        ),
      )
    ).rowCount,
    0,
  )
  assert.equal(
    (
      await run(alice, (c) =>
        c.query(
          "UPDATE bb_cloud.saved_views SET name='moderated' WHERE id=$1",
          [sharedId],
        ),
      )
    ).rowCount,
    1,
  )
  assert.equal(
    (
      await run(
        alice,
        (c) =>
          c.query(
            "UPDATE bb_cloud.saved_views SET name='moderated' WHERE id=$1",
            [sharedId],
          ),
        w,
        app,
        { ...deployment, moderationWorkspaceIds: [] },
      )
    ).rowCount,
    0,
  )
  await assert.rejects(
    run(alice, (c) =>
      c.query(
        "UPDATE bb_cloud.saved_views SET visibility='PRIVATE' WHERE id=$1",
        [sharedId],
      ),
    ),
    { code: '42501' },
  )
  for (const sql of [
    'SET ROLE bb_cloud_provision',
    'SET ROLE bb_cloud_migrator',
    'TRUNCATE bb_cloud.event_notes',
    'DELETE FROM bb_cloud.audit',
    'UPDATE bb_cloud.operation_receipts SET outcome=outcome',
    'UPDATE bb_cloud.memberships SET status=status',
  ])
    await assert.rejects(app.query(sql), { code: '42501' })
  await assert.rejects(app.query('SELECT * FROM bb_cloud.document_counts'), {
    code: '42501',
  })
  await assert.rejects(app.query('SELECT bb_cloud.count_document_change()'), {
    code: '42501',
  })
  const sameRole = pool('bb_cloud_test_runtime')
  await admin.query(
    `INSERT INTO bb_cloud.saved_views(id,workspace_id,owner_user_id,chain_id,registry,app_id,name,view_kind,filters,visibility)
    SELECT gen_random_uuid(),$1,$2,1,$3,$4,'hidden','EVENTS','{"schemaVersion":1}','PRIVATE' FROM generate_series(1,97)`,
    [w, bob, Buffer.alloc(20, 1), bytes(deniedApp)],
  )
  const attempts = await Promise.allSettled(
    [app, sameRole].map((db) => run(bob, insert(bob, 'PRIVATE'), w, db)),
  )
  assert.equal(attempts.filter((x) => x.status === 'fulfilled').length, 1)
  assert.match(
    attempts.find((x) => x.status === 'rejected').reason.message,
    /CLOUD_QUOTA_EXCEEDED/,
  )
  await run(bob, (c) =>
    c.query('DELETE FROM bb_cloud.saved_views WHERE id=$1', [privateId]),
  )
  await run(bob, insert(bob, 'PRIVATE'))
  assert.deepEqual(
    await run(bob, show, w, app, { ...deployment, chainId: '2' }),
    [],
  )
  await assert.rejects(
    run(bob, insert(bob, 'PRIVATE'), w, app, { ...deployment, chainId: '2' }),
    { code: '42501' },
  )
  await admin.query(
    `INSERT INTO bb_cloud.event_notes(id,workspace_id,author_user_id,chain_id,registry,app_id,event_id,body)
  SELECT gen_random_uuid(),$1,$2,1,$3,$4,$5,'hidden' FROM generate_series(1,9999)`,
    [w, bob, Buffer.alloc(20, 1), bytes(deniedApp), Buffer.alloc(32, 1)],
  )
  const addNote = (c) =>
    c.query(
      "INSERT INTO bb_cloud.event_notes(id,workspace_id,author_user_id,chain_id,registry,app_id,event_id,body) VALUES(gen_random_uuid(),$1,$2,1,$3,$4,$5,'note')",
      [w, bob, Buffer.alloc(20, 1), bytes(appId), Buffer.alloc(32, 1)],
    )
  await run(bob, addNote)
  await assert.rejects(run(bob, addNote), /CLOUD_QUOTA_EXCEEDED/)
  assert.equal(
    (await run(bob, (c) => c.query('SELECT * FROM bb_cloud.event_notes')))
      .rowCount,
    1,
  )
  const updateMember = (user) => (c) =>
    c.query(
      "UPDATE bb_cloud.memberships SET status='DISABLED' WHERE workspace_id=$1 AND local_user_id=$2",
      [w, user],
    )
  assert.equal(
    (
      await run(bob, updateMember(alice), w, provision).catch((e) => {
        assert.match(e.message, /WORKSPACE_NOT_FOUND/)
        return { rowCount: 0 }
      })
    ).rowCount,
    0,
  )
  await run(alice, updateMember(bob), w, provision)
  await assert.rejects(run(bob, show), /WORKSPACE_NOT_FOUND/)
  assert.equal(
    (
      await app.query(
        "SELECT nullif(current_setting('bb.actor',true),'') AS actor",
      )
    ).rows[0].actor,
    null,
  )
  assert.equal(
    (await provision.query('SELECT * FROM bb_cloud.memberships')).rowCount,
    0,
  )
})
