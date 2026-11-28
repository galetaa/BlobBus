import process from 'node:process'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { bootstrapWorkspace } from '../dist/cloud-bootstrap.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { randomBytes, randomUUID } from 'node:crypto'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { dashboardServer } from '../dist/server.js'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { Passwords } from '../dist/password.js'
import { WorkspaceCloud } from '../dist/cloud.js'
import { CloudMembers } from '../dist/cloud-members.js'
import { manifest } from '../../demo-producer/test/support.mjs'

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
    await admin.query(
      'CREATE ROLE test_ws_' + login + ' LOGIN IN ROLE bb_cloud_' + role,
    )
  await migrateStore(pool('test_ws_migration', 'cloud_workspace'), 'bb_cloud')
  const w = randomUUID(),
    install = randomUUID(),
    ctx = { id: install, appIds: [manifest.appId], moderationWorkspaceIds: [w] }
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
      scopes: ['jobs:read'],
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
        scopes: ['jobs:read'],
        initialPassword: viewerPass,
        reason: 'Workspace qualification',
      },
    )
  ).user.id
  const remote = pool('test_ws_runtime', 'cloud_workspace'),
    provision = pool('test_ws_member', 'cloud_workspace')
  const cloud = new WorkspaceCloud(remote, ctx, secret),
    members = new CloudMembers(local, provision, ctx, secret)
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise((done) => listener.close(done))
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
      undefined,
      cloud,
      members,
    )
  if (process.env.BB_TEST_CLOUD_BROWSER === '1') {
    await (
      await import('../dist/web.js')
    ).mountWeb(api, 'local-demo', 'Локальная проверка workspace')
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
    return (method, path, body, idempotencyKey = randomUUID()) =>
      api.inject({
        method,
        url: '/bff/v1/' + path,
        headers: { ...headers, 'idempotency-key': idempotencyKey },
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
  assert(!operation.body.includes(winner.displayName))
  if (process.env.BB_TEST_CLOUD_BROWSER === '1')
    await (
      await import('./cloud-browser.mjs')
    ).editProfileInTwoSessions(t, {
      origin,
      password: viewerPass,
      workspace: w,
    })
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
})
