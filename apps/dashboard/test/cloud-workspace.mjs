import process from 'node:process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { bootstrapWorkspace } from '../dist/cloud-bootstrap.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { join } from 'node:path'
import { cloudPool } from '@blobbus/db/cloud'
import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { ServiceTelemetry } from '@blobbus/observability/telemetry'
import { dashboardServer } from '../dist/server.js'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { Passwords } from '../dist/password.js'
import { WorkspaceCloud } from '../dist/cloud.js'
import { CloudMembers } from '../dist/cloud-members.js'
import { manifest } from '../../demo-producer/test/support.mjs'
import { createTestLogin } from '../../../packages/db/test/connection.mjs'

test('Workspace BFF with separate control/application databases checks current sessions, membership, two concurrent profile revisions and safe command replay', async (t) => {
  function pool(user, database = 'postgres') {
    const p = new pg.Pool({ user, database })
    t.after(() => p.end())
    return p
  }
  const root = pool('bb_test_admin'),
    local = pool('bb_test_control')
  await migrateStore(pool('bb_test_migrator'), 'control')
  await root.query('CREATE DATABASE cloud_workspace')
  const admin = pool('bb_test_admin', 'cloud_workspace')
  await admin.query(
    readFileSync(
      new URL('../../../infra/postgres/cloud-roles.sql', import.meta.url),
      'utf8',
    ),
  )
  for (const [role, login] of [
    ['app', 'runtime'],
    ['provision', 'member'],
    ['migrator', 'migration'],
  ])
    await createTestLogin(admin, 'test_ws_' + login, 'bb_cloud_' + role)
  await migrateStore(pool('test_ws_migration', 'cloud_workspace'), 'bb_cloud')
  const w = randomUUID(),
    install = randomUUID(),
    ctx = {
      chainId: String(manifest.domain.chainId),
      registry: manifest.domain.verifyingContract,
      id: install,
      appIds: [manifest.appId],
      moderationWorkspaceIds: [w],
    }
  const secret = randomBytes(32),
    auth = new DashboardAuth(
      local,
      await Passwords.create(),
      randomBytes(32),
      manifest,
    ),
    users = new OwnerUsers(auth, randomBytes(32))
  const pass = randomBytes(16).toString('hex'),
    viewerPass = randomBytes(16).toString('hex')
  const actor = await auth.bootstrap(
    {
      login: 'owner.ws',
      displayName: 'Владелец',
      appIds: ctx.appIds,
      scopes: ['jobs:read', 'events:read'],
    },
    pass,
  )
  const login = await auth.login('owner.ws', pass, '127.0.0.1', undefined)
  const viewer = (
    await users.mutate(
      login.token,
      login.view.csrfToken,
      'CREATE',
      null,
      randomUUID(),
      {
        login: 'viewer.ws',
        displayName: 'Читатель',
        role: 'viewer',
        appIds: ctx.appIds,
        scopes: ['jobs:read', 'events:read'],
        initialPassword: viewerPass,
        reason: 'Workspace qualification',
      },
    )
  ).user.id
  const tls = process.env.BB_TEST_CLOUD_TLS === '1'
  async function applicationPool(role, user, variable) {
    if (!tls) return pool(user, 'cloud_workspace')
    const password = randomBytes(32).toString('hex')
    await admin.query(`ALTER ROLE ${user} PASSWORD '${password}'`)
    const application = cloudPool(role, {
      [variable]: `postgresql://${user}:${password}@localhost:${process.env.PGPORT}/cloud_workspace`,
      CLOUD_TLS_CA_FILE: join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'ca.pem'),
    })
    t.after(() => application.end())
    await assertTransport(application, user)
    return application
  }
  async function assertTransport(application, user) {
    const { rows } = await application.query(
      'SELECT current_user, ssl FROM pg_stat_ssl WHERE pid=pg_backend_pid()',
    )
    assert.deepEqual(rows, [{ current_user: user, ssl: true }])
  }
  const remote = await applicationPool(
      'runtime',
      'test_ws_runtime',
      'CLOUD_DATABASE_URL',
    ),
    provision = await applicationPool(
      'provision',
      'test_ws_member',
      'CLOUD_PROVISION_DATABASE_URL',
    )
  const telemetry = new ServiceTelemetry('dashboard', { environment: 'ci' })
  const metric = (name, labels = {}) => {
    const line = telemetry.registry.render().split('\n').find((row) =>
      row.startsWith('blobbus_' + name + '{') &&
      Object.entries(labels).every(([key, value]) => row.includes(key + '="' + value + '"')),
    )
    return line ? Number(line.slice(line.lastIndexOf(' ') + 1)) : undefined
  }
  async function withRuntimeOutage(exercise) {
    const lastCommit = metric('cloud_last_successful_commit_timestamp_seconds', { pool_role: 'runtime' })
    await admin.query('ALTER ROLE test_ws_runtime NOLOGIN')
    try {
      await admin.query(
        "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND usename='test_ws_runtime'",
      )
      const key = await exercise()
      const { rows } = await admin.query(
        `SELECT revision::text, display_name,
          (SELECT count(*)::int FROM bb_cloud.operation_receipts WHERE idempotency_key=$3) AS receipts
          FROM bb_cloud.profiles WHERE workspace_id=$1 AND local_user_id=$2`,
        [w, viewer, key],
      )
      assert.deepEqual(rows, [
        { revision: '4', display_name: 'С телефона', receipts: 0 },
      ])
      assert.equal(metric('cloud_last_successful_commit_timestamp_seconds', { pool_role: 'runtime' }), lastCommit)
      assert(metric('cloud_pool_acquire_failures_total', { pool_role: 'runtime' }) > 0)
    } finally {
      await admin.query('ALTER ROLE test_ws_runtime LOGIN')
    }
    await assertTransport(remote, 'test_ws_runtime')
  }
  const cloud = new WorkspaceCloud(remote, ctx, secret),
    members = new CloudMembers(local, provision, ctx, secret)
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise((done) => listener.close(done))
  const eventContext = {
    chainId: String(manifest.domain.chainId),
    registry: manifest.domain.verifyingContract,
    appId: manifest.appId,
  }
  const observed = '0x' + 'a1'.repeat(32)
  const metadata = {
    get: async (id) => {
      assert.equal(id, observed)
      return { eventId: id, metadata: eventContext }
    },
  }
  const origin = 'http://127.0.0.1:' + port,
    api = dashboardServer(
      auth,
      new JobDraftClient(
        'http://127.0.0.1:8001',
        randomBytes(32).toString('hex'),
      ),
      origin,
      users,
      true,
      metadata,
      cloud,
      members,
      undefined,
      undefined,
      undefined,
      telemetry,
    )
  assert.equal(metric('cloud_last_successful_commit_timestamp_seconds', { pool_role: 'runtime' }), undefined)
  assert.equal(metric('cloud_last_successful_commit_timestamp_seconds', { pool_role: 'provision' }), undefined)
  if (process.env.BB_TEST_CLOUD_BROWSER === '1') {
    await (
      await import('../dist/web.js')
    ).mountWeb(api, 'local-demo', 'Локальная проверка workspace', true)
    await api.listen({ host: '127.0.0.1', port })
  }
  t.after(() => api.close())
  async function client(login, password) {
    const r = await api.inject({
      method: 'POST',
      url: '/bff/v1/auth/login',
      headers: { origin },
      payload: { login, password },
    })
    assert.equal(r.statusCode, 200, r.body)
    const headers = {
      origin,
      cookie: r.headers['set-cookie'].split(';')[0],
      'x-csrf-token': r.json().csrfToken,
    }
    return (method, path, body, idempotencyKey = randomUUID(), extra = {}) =>
      api.inject({
        method,
        url: '/bff/v1/' + path,
        headers: { ...headers, 'idempotency-key': idempotencyKey, ...extra },
        ...(body ? { payload: body } : {}),
      })
  }
  const owner = await client('owner.ws', pass),
    a = await client('viewer.ws', viewerPass),
    b = await client('viewer.ws', viewerPass)
  const profile = 'workspaces/' + w + '/profile',
    memberPath = 'workspaces/' + w + '/memberships',
    key = randomUUID(),
    body = { localUserId: viewer, reason: 'Группа практикума' }
  assert.equal((await a('GET', 'cloud-health')).json().state, 'AVAILABLE')
  assert.equal((await a('GET', profile)).statusCode, 404)
  assert.equal((await a('POST', memberPath, body, key)).statusCode, 403)
  assert.equal((await owner('POST', memberPath, body, key)).statusCode, 404)
  assert.equal(metric('cloud_provisioning_failures_total', { state: '4xx' }), 1)
  const increment = telemetry.registry.increment
  telemetry.registry.increment = function (name, ...args) {
    if (name === 'cloud_provisioning_failures_total') throw new RangeError('METRIC_SERIES_BUDGET')
    return increment.call(this, name, ...args)
  }
  try {
    const failedProvision = await owner('POST', memberPath, body)
    assert.equal(failedProvision.statusCode, 404)
    assert.equal(failedProvision.json().error.code, 'WORKSPACE_NOT_FOUND')
    assert(!failedProvision.body.includes('METRIC_SERIES_BUDGET'))
  } finally {
    telemetry.registry.increment = increment
  }
  assert.equal(
    (
      await local.query(
        'SELECT state FROM control.cloud_provisioning WHERE actor_id=$1',
        [actor],
      )
    ).rows[0].state,
    'FAILED',
  )
  const command = {
    workspaceId: w,
    idempotencyKey: randomUUID(),
    name: 'Практикум',
  }
  const self = await auth.session(login.token, login.view.csrfToken)
  const firstWorkspace = await bootstrapWorkspace(
    provision,
    ctx,
    self,
    command,
    secret,
  )
  assert.deepEqual(
    await bootstrapWorkspace(provision, ctx, self, command, secret),
    firstWorkspace,
  )
  const created = await owner('POST', memberPath, body, key)
  assert.equal(created.statusCode, 200, created.body)
  assert.equal(
    (await owner('POST', memberPath, body, key)).json().operationId,
    created.json().operationId,
  )
  assert.equal((await a('GET', 'workspaces')).json().items.length, 1)
  // Runtime checks the actual ledger on every request, even after a successful
  // health probe. Incompatibility closes cloud reads/writes/provisioning only.
  const ledger = (await admin.query('SELECT * FROM bb_cloud.schema_migrations ORDER BY version')).rows
  const latest = ledger.at(-1)
  for (const corrupt of [
    () => admin.query("UPDATE bb_cloud.schema_migrations SET digest=repeat('0',64) WHERE version=1"),
    () => admin.query('DELETE FROM bb_cloud.schema_migrations WHERE version=$1', [latest.version]),
    () => admin.query("INSERT INTO bb_cloud.schema_migrations(version,name,digest) VALUES($1,'future.sql',repeat('1',64))", [latest.version + 1]),
  ]) {
    await corrupt()
    try {
      await assert.rejects(verifyStore(remote, 'bb_cloud'), /MIGRATION_(INCOMPATIBLE|REQUIRED)/)
      assert.equal((await a('GET', 'cloud-health')).json().state, 'UNAVAILABLE')
      for (const response of [
        await a('GET', profile),
        await a('PATCH', profile, { expectedRevision: '1', displayName: 'Must not commit', locale: 'ru', timezone: 'UTC' }),
        await owner('POST', memberPath, body),
      ]) {
        assert.equal(response.statusCode, 503, response.body)
        assert.equal(response.json().error.code, 'CLOUD_SCHEMA_INCOMPATIBLE')
      }
      assert.equal((await a('GET', 'auth/session')).statusCode, 200)
      assert.equal((await owner('GET', 'control/users')).statusCode, 200)
      assert.equal((await admin.query('SELECT revision FROM bb_cloud.profiles WHERE workspace_id=$1 AND local_user_id=$2', [w, viewer])).rows[0].revision, 1)
    } finally {
      await admin.query('DELETE FROM bb_cloud.schema_migrations')
      for (const row of ledger)
        await admin.query('INSERT INTO bb_cloud.schema_migrations(version,name,digest,applied_at) VALUES($1,$2,$3,$4)', [row.version, row.name, row.digest, row.applied_at])
    }
    assert.equal((await a('GET', 'cloud-health')).json().state, 'AVAILABLE')
    assert.equal((await a('GET', profile)).statusCode, 200)
  }
  await local.query('DELETE FROM control.cloud_write_limits WHERE actor_id=ANY($1::uuid[])', [[actor, viewer]])
  const otherWorkspace = randomUUID()
  await admin.query(
    "INSERT INTO bb_cloud.workspaces(id,installation_id,name,updated_at) VALUES($1,$2,'Архивная группа','2000-01-01Z')",
    [otherWorkspace, ctx.id],
  )
  await admin.query(
    "INSERT INTO bb_cloud.memberships(installation_id,workspace_id,local_user_id,status) VALUES($1,$2,$3,'ACTIVE')",
    [ctx.id, otherWorkspace, viewer],
  )
  const firstSpace = (await a('GET', 'workspaces?limit=1')).json()
  assert.equal(firstSpace.consistency, 'LIVE')
  assert.equal(firstSpace.items[0].id, w)
  assert(firstSpace.hasMore && firstSpace.nextCursor)
  const remainingSpaces = (
    await b('GET', 'workspaces?limit=1&cursor=' + firstSpace.nextCursor)
  ).json()
  assert.deepEqual(
    remainingSpaces.items.map((s) => s.id),
    [otherWorkspace],
  )
  assert.equal(remainingSpaces.hasMore, false)
  assert.equal(
    (await owner('GET', 'workspaces?cursor=' + firstSpace.nextCursor))
      .statusCode,
    400,
  )
  assert.equal((await a('GET', 'workspaces?limit=201')).statusCode, 400)

  assert.equal((await b('GET', profile)).json().revision, '1')
  const patch = {
      expectedRevision: '1',
      displayName: 'Первое устройство',
      locale: 'ru',
      timezone: 'Europe/Amsterdam',
    },
    keyA = randomUUID(),
    keyB = randomUUID()
  const alternate = { ...patch, displayName: 'Второе устройство', locale: 'en' }
  const results = await Promise.all([
    a('PATCH', profile, patch, keyA),
    b('PATCH', profile, alternate, keyB),
  ])
  assert.deepEqual(
    results.map((r) => r.statusCode).sort(),
    [200, 409],
    results.map((r) => r.body).join(';'),
  )
  const index = results.findIndex((r) => r.statusCode === 200),
    [winner, winningKey] = index === 0 ? [patch, keyA] : [alternate, keyB]
  const conflict = results[1 - index].json().error
  assert.equal(conflict.details.currentRevision, '2')
  const first = results[index].json()
  const replay = await b('PATCH', profile, winner, winningKey)
  assert.equal(replay.json().operationId, first.operationId)
  for (const value of [winner.displayName, winner.timezone])
    assert(!replay.body.includes(value))
  assert.equal(
    (await a('PATCH', profile, { ...winner, timezone: 'UTC' }, winningKey))
      .statusCode,
    409,
  )
  assert.equal((await b('GET', profile)).json().displayName, winner.displayName)
  const operation = await a('GET', 'cloud-operations/' + first.operationId)
  assert.equal(operation.json().revision, '2')
  const writesBeforeHead = Object.fromEntries(['profile_write', 'views_write', 'notes_write'].map((operation) =>
    [operation, metric('cloud_requests_total', { operation, state: '2xx' })],
  ))
  for (const [path, operation] of [
    ['cloud-health', 'health'],
    ['workspaces', 'workspaces'],
    [profile, 'profile_read'],
    ['workspaces/' + w + '/views', 'views_read'],
    ['workspaces/' + w + '/notes', 'notes_read'],
    ['cloud-operations/' + first.operationId, 'operation_read'],
  ]) {
    const before = metric('cloud_requests_total', { operation, state: '2xx' }) ?? 0
    const head = await a('HEAD', path)
    assert.equal(head.statusCode, 200)
    assert.equal(head.body, '')
    assert.equal(metric('cloud_requests_total', { operation, state: '2xx' }), before + 1)
  }
  for (const [operation, before] of Object.entries(writesBeforeHead))
    assert.equal(metric('cloud_requests_total', { operation, state: '2xx' }), before)
  assert(!operation.body.includes(winner.displayName))
  const views = 'workspaces/' + w + '/views',
    notes = 'workspaces/' + w + '/notes'
  const baseView = {
    ...eventContext,
    viewKind: 'EVENTS',
    visibility: 'PRIVATE',
    name: 'Только мои фильтры',
    filters: {
      schemaVersion: 1,
      appId: manifest.appId,
      sequenceFrom: '10',
      cursor: 'old',
    },
  }
  const viewCreateKey = randomUUID()
  const foreignApp = '0x' + 'ff'.repeat(32)
  const foreignView = await a('POST', views, {
    ...baseView, appId: foreignApp,
    filters: { schemaVersion: 1, appId: foreignApp },
  })
  assert.equal(foreignView.statusCode, 403)
  assert.equal(foreignView.json().error.code, 'APP_SCOPE_DENIED')
  assert.equal((await a('GET', views + '?appId=' + foreignApp)).statusCode, 403)
  const mismatchedFilter = await a('POST', views, {
    ...baseView, filters: { schemaVersion: 1, appId: foreignApp },
  })
  assert.equal(mismatchedFilter.statusCode, 400)
  assert.equal(mismatchedFilter.json().error.code, 'INVALID_SAVED_FILTER')
  const make = await a('POST', views, baseView, viewCreateKey)
  assert.equal(make.statusCode, 201, make.body)
  const viewPath = views + '/' + make.json().resourceId
  assert.equal((await owner('GET', viewPath)).statusCode, 404)
  assert.equal((await b('GET', viewPath)).json().filters.cursor, undefined)
  assert.equal(
    (
      await a('POST', views, {
        ...baseView,
        filters: { schemaVersion: 2, appId: manifest.appId },
      })
    ).statusCode,
    400,
  )
  assert.equal(
    (
      await a('PATCH', viewPath, {
        expectedRevision: '1',
        visibility: 'WORKSPACE',
      })
    ).statusCode,
    200,
  )
  assert.equal((await owner('GET', viewPath)).json().visibility, 'WORKSPACE')
  assert.equal(
    (
      await owner('PATCH', viewPath, {
        expectedRevision: '2',
        name: 'moderated',
      })
    ).statusCode,
    403,
  )
  const moderationKey = randomUUID(),
    moderationBody = {
      expectedRevision: '2',
      name: 'moderated',
      reason: 'Approved for group',
    },
    moderated = await owner('PATCH', viewPath, moderationBody, moderationKey)
  assert.equal(moderated.json().revision, '3')
  const personal = await a('POST', views, baseView)
  assert.equal(personal.statusCode, 201)
  const page = (await a('GET', views + '?limit=1')).json()
  assert(page.hasMore && page.nextCursor)
  const rest = (
    await a('GET', views + '?limit=1&cursor=' + page.nextCursor)
  ).json()
  assert.equal(rest.items.length, 1)
  assert.notEqual(rest.items[0].id, page.items[0].id)
  assert.equal(
    (await owner('GET', views + '?cursor=' + page.nextCursor)).statusCode,
    400,
  )
  const privateKey = randomUUID(),
    privateBody = { expectedRevision: '3', visibility: 'PRIVATE' }
  const privateView = await a('PATCH', viewPath, privateBody, privateKey)
  assert.equal(privateView.json().revision, '4')
  assert.equal((await owner('GET', viewPath)).statusCode, 404)
  const hiddenReplay = await owner('PATCH', viewPath, moderationBody, moderationKey)
  assert.equal(hiddenReplay.statusCode, 200)
  assert.equal(hiddenReplay.json().resourceDeleted, undefined)
  assert.equal(hiddenReplay.json().resourceUnavailable, true)
  const hiddenOperation = await owner('GET', 'cloud-operations/' + moderated.json().operationId)
  assert.equal(hiddenOperation.json().resourceDeleted, undefined)
  assert.equal(hiddenOperation.json().resourceUnavailable, true)
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM bb_cloud.saved_views WHERE id=$1', [make.json().resourceId])).rows[0].n, 1)
  assert.equal((await a('DELETE', viewPath + '?expectedRevision=4', undefined, randomUUID(), { 'x-operation-reason': 'Delete replay fixture' })).statusCode, 200)
  for (const response of [
    await a('POST', views, baseView, viewCreateKey),
    await a('PATCH', viewPath, privateBody, privateKey),
    await owner('PATCH', viewPath, moderationBody, moderationKey),
    await a('GET', 'cloud-operations/' + make.json().operationId),
    await owner('GET', 'cloud-operations/' + moderated.json().operationId),
  ]) {
    assert.equal(response.json().resourceDeleted, true, response.body)
    assert.equal(response.json().deleted, false)
    assert(!response.body.includes(baseView.name))
    assert.equal(response.json().filters, undefined)
  }
  assert.equal((await a('GET', viewPath)).statusCode, 404)
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM bb_cloud.saved_views WHERE id=$1', [make.json().resourceId])).rows[0].n, 0)
  await local.query('DELETE FROM control.cloud_write_limits WHERE actor_id=ANY($1::uuid[])', [[actor, viewer]])
  const noteText = 'Аннотация учебной группы',
    noteKey = randomUUID(),
    noteBody = {
      ...eventContext,
      eventId: observed,
      body: noteText,
    },
    note = await b('POST', notes, noteBody, noteKey)
  assert.equal(note.statusCode, 201, note.body)
  assert(!note.body.includes(noteText))
  const path = notes + '/' + note.json().resourceId,
    noteId = note.json().resourceId
  assert.equal((await owner('GET', path)).json().body, noteText)
  const patchKeys = [randomUUID(), randomUUID()]
  const concurrent = await Promise.all(
    [a, b].map((device, i) =>
      device('PATCH', path, { expectedRevision: '1', body: noteText + i }, patchKeys[i]),
    ),
  )
  assert.deepEqual(concurrent.map((row) => row.statusCode).sort(), [200, 409])
  const deletionKey = randomUUID(),
    del = () =>
      b('DELETE', path + '?expectedRevision=2', undefined, deletionKey, {
        'x-operation-reason': 'Remove test note',
      })
  const deleted = await del()
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.equal(deleted.json().deleted, true)
  assert.equal((await del()).json().operationId, deleted.json().operationId)
  assert.equal((await a('GET', path)).statusCode, 404)
  const receipt = await b(
    'GET',
    'cloud-operations/' + deleted.json().operationId,
  )
  assert.equal(receipt.json().resourceId, noteId)
  assert(!receipt.body.includes(noteText))
  const patchWinner = concurrent.findIndex((response) => response.statusCode === 200)
  for (const response of [
    await a('POST', notes, noteBody, noteKey),
    await b('PATCH', path, { expectedRevision: '1', body: noteText + patchWinner }, patchKeys[patchWinner]),
    await a('GET', 'cloud-operations/' + note.json().operationId),
  ]) {
    assert([200, 201].includes(response.statusCode), response.body)
    assert.equal(response.json().resourceDeleted, true)
    assert.equal(response.json().deleted, false)
    assert(!response.body.includes(noteText))
  }
  assert.equal((await admin.query('SELECT count(*)::int AS n FROM bb_cloud.event_notes WHERE id=$1', [noteId])).rows[0].n, 0)
  assert.equal((await admin.query('SELECT resource_deleted FROM bb_cloud.operation_receipts WHERE operation_id=$1', [note.json().operationId])).rows[0].resource_deleted, false)
  if (process.env.BB_TEST_CLOUD_RESTORE === '1') {
    assert.ok(tls)
    await (
      await import('./cloud-restore.mjs')
    ).verifyCloudRecovery({
      admin,
      ctx,
      workspace: w,
      viewer,
      secret,
      winner,
      winningKey,
      first,
    })
  }
  if (process.env.BB_TEST_CLOUD_BROWSER === '1')
    await (
      await import('./cloud-browser.mjs')
    ).editProfileInTwoSessions(t, {
      origin,
      password: viewerPass,
      workspace: w,
      eventId: observed,
      withRuntimeOutage: tls ? withRuntimeOutage : undefined,
    })
  // Use a fresh window and the same committed key to exercise the HTTP limit
  // without changing the stored profile or the number of operation receipts.
  await local.query(
    'DELETE FROM control.cloud_write_limits WHERE actor_id=$1',
    [viewer],
  )
  for (let request = 0; request < 30; request++)
    assert.equal(
      (await a('PATCH', profile, winner, winningKey)).statusCode,
      200,
    )
  assert.equal((await b('PATCH', profile, winner, winningKey)).statusCode, 429)
  assert.equal((await b('GET', profile)).statusCode, 200)
  await local.query(
    'UPDATE control.cloud_write_limits SET expires_at=statement_timestamp() WHERE actor_id=$1',
    [viewer],
  )
  assert.equal((await b('PATCH', profile, winner, winningKey)).statusCode, 200)
  await admin.query(
    "UPDATE bb_cloud.memberships SET status='DISABLED' WHERE workspace_id=$1 AND local_user_id=$2",
    [w, viewer],
  )
  assert.equal((await a('GET', profile)).statusCode, 404)
  assert.equal(
    (await a('GET', 'cloud-operations/' + first.operationId)).statusCode,
    404,
  )
  assert.equal((await a('PATCH', profile, winner, winningKey)).statusCode, 404)
  // A local disable and re-enable run while the remote membership still says ACTIVE.
  await admin.query(
    "UPDATE bb_cloud.memberships SET status='ACTIVE' WHERE workspace_id=$1 AND local_user_id=$2",
    [w, viewer],
  )
  const ownerIdentity = await auth.session(login.token, login.view.csrfToken)
  const setStatus = async (status) => {
    const {
      rows: [row],
    } = await local.query(
      'SELECT revision::text FROM control.users WHERE id=$1',
      [viewer],
    )
    return users.mutate(
      login.token,
      login.view.csrfToken,
      'UPDATE',
      viewer,
      randomUUID(),
      {
        status,
        expectedRevision: row.revision,
        reason: 'Account lifecycle qualification',
      },
    )
  }
  await setStatus('DISABLED')
  assert.equal((await a('GET', profile)).statusCode, 401)
  await setStatus('ACTIVE')
  const resumed = await client('viewer.ws', viewerPass)
  assert.equal((await resumed('GET', profile)).statusCode, 404)
  assert.equal((await resumed('GET', 'workspaces')).json().items.length, 0)
  assert.equal(
    (await resumed('GET', 'cloud-operations/' + first.operationId)).statusCode,
    404,
  )
  assert.deepEqual(await members.cleanupPage(ownerIdentity, w, null), {
    changed: 1,
    next: null,
  })
  assert.deepEqual(await members.cleanupPage(ownerIdentity, w, null), {
    changed: 0,
    next: null,
  })
  assert.deepEqual(
    (
      await admin.query(
        'SELECT status,local_epoch FROM bb_cloud.memberships WHERE workspace_id=$1 AND local_user_id=$2',
        [w, viewer],
      )
    ).rows[0],
    { status: 'DISABLED', local_epoch: 1 },
  )
  assert.equal((await owner('POST', memberPath, body, key)).statusCode, 409)
  assert.equal((await owner('POST', memberPath, body)).statusCode, 200)
  assert.equal((await resumed('GET', profile)).statusCode, 200)
  // An explicit grant in the new epoch wins even if a previously scheduled cleanup runs later.
  await setStatus('DISABLED')
  await setStatus('ACTIVE')
  assert.equal((await owner('POST', memberPath, body)).statusCode, 200)
  assert.equal((await members.cleanupPage(ownerIdentity, w, null)).changed, 0)
  assert.equal(
    (await (await client('viewer.ws', viewerPass))('GET', profile)).statusCode,
    200,
  )
  for (const pool_role of ['runtime', 'provision']) {
    assert(metric('cloud_pool_acquire_duration_seconds_count', { pool_role }) > 0)
    assert(metric('cloud_last_successful_commit_timestamp_seconds', { pool_role }) > 0)
    assert.equal(metric('cloud_pool_waiting', { pool_role }), 0)
  }
  assert(metric('cloud_requests_total', { operation: 'profile_write', state: '2xx' }) > 0)
  assert(metric('cloud_request_duration_seconds_count', { operation: 'profile_write' }) > 0)
  assert(metric('cloud_errors_total', { operation: 'profile_write', state: '5xx' }) > 0)
  assert(metric('cloud_conflicts_total', { operation: 'profile_write' }) > 0)
  assert(metric('cloud_provisioning_failures_total', { state: '5xx' }) > 0)
  const exposition = telemetry.registry.render()
  for (const privateValue of [pass, viewerPass, w, viewer, observed, noteText, secret.toString('hex')])
    assert(!exposition.includes(privateValue), 'Cloud metrics must not contain credentials, identities, or user content')
})
