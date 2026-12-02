import { verifyExecutions } from './benchmark-executions.mjs'
import { verifyPreflight } from './benchmark-preflight.mjs'
import { verifyDashboardContext } from './dashboard-context.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { verifyBenchmarks } from './benchmark-reads.mjs'
import test from 'node:test'
import { verifyKeys } from './managed-keys.mjs'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import process from 'node:process'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import {
  DraftPages,
  JobServiceAuth,
  draftServer,
  migrateProducer,
} from '../../demo-producer/dist/index.js'
import {
  actor,
  fields,
  catalog,
} from '../../demo-producer/test/draft-support.mjs'
import { manifest } from '../../demo-producer/test/support.mjs'
import { OwnerUsers } from '../dist/users.js'
import { DashboardAuth } from '../dist/auth.js'
import { Passwords } from '../dist/password.js'
import {
  browserOrigin,
  dashboardServer,
  gatewayTransport,
} from '../dist/server.js'

test('Bootstrap, cookie login, persistent expiry, mutation CSRF, roles, logout and password rotation through the BFF and real producer', async (t) => {
  process.env.BB_BENCHMARK_RUN_DIR = join(process.env.PGHOST, 'research-runs')
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    control = new pg.Pool({ user: 'bb_test_control' }),
    producerAuth = new pg.Pool({ user: 'bb_test_job_auth' })
  t.after(() => Promise.all([owner.end(), control.end(), producerAuth.end()]))
  await migrateStore(owner, 'control')
  const passwords = await Passwords.create(),
    key = randomBytes(32),
    auth = new DashboardAuth(control, passwords, key, manifest)
  const secret = '  ' + randomBytes(16).toString('hex') + '  ',
    next = randomBytes(20).toString('hex')
  const profile = {
    login: 'Test.Owner',
    displayName: 'Владелец',
    scopes: [
      ...actor.scopes,
      'events:publish',
      'benchmarks:read',
      'benchmarks:import',
      'payload:read',
    ],
    appIds: actor.appIds,
    jobGrants: actor.jobGrants,
  }
  const id = await auth.bootstrap(profile, secret)
  await assert.rejects(
    auth.bootstrap({ ...profile, login: 'second.owner' }, secret),
    { code: 'OWNER_EXISTS' },
  )
  const path = join(process.env.PGHOST, 'producer.sqlite')
  migrateProducer(path)
  const store = catalog(path),
    service = randomBytes(32).toString('hex')
  const producer = draftServer(
    store,
    new DraftPages(store.db, randomBytes(32)),
    new JobServiceAuth(producerAuth, service, actor.appIds[0], actor.scopes),
  )
  const origin = await producer.listen({ host: '127.0.0.1', port: 0 })
  t.after(async () => {
    await producer.close()
    store.db.close()
  })
  const publicOrigin = 'https://dashboard.example.test',
    client = new JobDraftClient(origin, service)
  const users = new OwnerUsers(auth, randomBytes(32))
  let api = dashboardServer(auth, client, publicOrigin, users),
    base = await api.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => api.close())
  let cookie, csrf
  const route = '/bff/v1'
  async function request(method, path, body, headers = {}) {
    const r = await globalThis.fetch(base + route + path, {
      method,
      headers: {
        origin: publicOrigin,
        ...(cookie ? { cookie } : {}),
        ...(csrf ? { 'x-csrf-token': csrf } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    assert.equal(r.headers.get('cache-control'), 'no-store')
    return {
      status: r.status,
      body: r.status === 204 ? null : await r.json(),
      cookie: r.headers.get('set-cookie'),
    }
  }
  assert.equal((await api.inject('/health/live')).json().state, 'LIVE')
  assert.equal((await producer.inject('/health/ready')).statusCode, 200)
  assert.equal((await api.inject('/health/ready')).statusCode, 200)
  assert.equal(
    await new JobDraftClient(origin, randomBytes(32).toString('hex')).ready(
      manifest.digest,
    ),
    false,
  )
  assert.equal(await client.ready('0'.repeat(64)), false)
  const version = store.db.prepare('PRAGMA user_version').get().user_version
  try {
    store.db.exec('PRAGMA user_version=0')
    const failed = await producer.inject('/health/ready')
    assert.equal(failed.statusCode, 503)
    assert.equal(failed.json().reason, 'LOCAL_STORE_UNAVAILABLE')
    assert.equal((await producer.inject('/health/live')).statusCode, 200)
    const gateway = await api.inject('/health/ready')
    assert.equal(gateway.statusCode, 503)
    assert.equal(gateway.headers['retry-after'], '1')
    assert.equal(gateway.json().reason, 'PRODUCER_UNAVAILABLE')
    assert.equal((await api.inject('/health/live')).statusCode, 200)
  } finally {
    store.db.exec('PRAGMA user_version=' + version)
  }
  assert.equal((await api.inject('/health/ready')).statusCode, 200)
  const loopback = 'http://127.0.0.1'
  assert.throws(
    () => gatewayTransport('local-demo', loopback, '127.0.0.1'),
    /HTTPS_ORIGIN_REQUIRED/,
  )
  assert.equal(
    gatewayTransport('local-demo', loopback, '127.0.0.1', 'true'),
    true,
  )
  assert.equal(
    gatewayTransport('course-demo', 'https://example.test', '127.0.0.1'),
    false,
  )
  assert.throws(
    () => gatewayTransport('local-demo', loopback, '0.0.0.0', 'true'),
    /LOOPBACK_REQUIRED/,
  )
  for (const profile of ['prod-like', 'course-demo']) {
    assert.throws(
      () =>
        gatewayTransport(profile, 'https://example.test', '127.0.0.1', 'true'),
      /LOCAL_HTTP_REQUIRES_LOCAL_DEMO/,
    )
  }
  assert.throws(
    () => gatewayTransport('local-demo', loopback, '127.0.0.1', 'yes'),
    /INVALID_LOCAL_HTTP_FLAG/,
  )
  assert.throws(() => browserOrigin('http://example.test', true))
  assert.throws(() => browserOrigin('http://127.0.0.1', false))
  assert.equal(
    browserOrigin('http://127.0.0.1', true).cookie,
    'bb_local_session',
  )
  const login = { login: 'TEST.Owner', password: secret }
  assert.equal(
    (
      await request('POST', '/auth/login', login, {
        origin: 'https://other.example',
      })
    ).status,
    403,
  )
  const unknown = await request('POST', '/auth/login', {
      ...login,
      login: 'unknown',
    }),
    wrong = await request('POST', '/auth/login', {
      ...login,
      password: secret.trim(),
    })
  for (const r of [unknown, wrong])
    assert.deepEqual(
      [r.status, r.body.error.code],
      [401, 'INVALID_CREDENTIALS'],
    )
  let r = await request('POST', '/auth/login', login)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.match(
    r.cookie,
    /^__Host-bb_session=[A-Za-z0-9_-]{43}; Secure; HttpOnly; SameSite=Strict; Path=\/$/,
  )
  cookie = r.cookie.split(';')[0]
  csrf = r.body.csrfToken
  assert(!JSON.stringify(r.body).includes(cookie.split('=')[1]))
  assert.equal(r.body.userId, id)
  await verifyDashboardContext({ api, cookie, csrf, publicOrigin, manifest })
  const {
    downloadUrl,
    privateUrl,
    privateOperation,
    defaultUrl,
    exportsUrl,
    exportBody,
  } = await verifyBenchmarks({
    api,
    cookie,
    csrf,
    publicOrigin,
    manifest,
    control,
    owner,
  })
  const review = await verifyPreflight({ api, cookie, csrf, publicOrigin })
  await assert.rejects(
    control.query(
      'UPDATE control.benchmark_reviews SET finished_at=now() WHERE id=$1',
      [review.reviewId],
    ),
    { code: '23514' },
  )
  const completedRun = await verifyExecutions({
    owner,
    restart: async () => {
      await api.close()
      api = dashboardServer(auth, client, publicOrigin, users)
      base = await api.listen({ host: '127.0.0.1', port: 0 })
      return api
    },
    api,
    cookie,
    csrf,
    publicOrigin,
    review,
    manifest,
  })
  const managedArtifacts =
    '/v1/control/benchmark-runs/' + completedRun + '/artifacts'
  const managedPayload = (
    await api.inject({ url: managedArtifacts, headers: { cookie } })
  )
    .json()
    .find((a) => a.requiresPayloadScope).downloadUrl
  const oldCookie = cookie
  r = await request('POST', '/auth/login', login)
  cookie = r.cookie.split(';')[0]
  csrf = r.body.csrfToken
  assert.notEqual(cookie, oldCookie)
  assert.equal(
    (await api.inject({ url: downloadUrl, headers: { cookie: oldCookie } }))
      .statusCode,
    401,
  )
  assert.equal(
    (await request('GET', '/auth/session', undefined, { cookie: oldCookie }))
      .status,
    401,
  )
  await api.close()
  const abandoned = (
    await owner.query(`INSERT INTO control.benchmark_exports(actor_id,run_id,idempotency_key,request_digest,reason,includes_payload,status,started_at)
    SELECT actor_id,run_id,gen_random_uuid(),request_digest,reason,false,'RUNNING',now() FROM control.benchmark_exports WHERE NOT includes_payload LIMIT 1 RETURNING id`)
  ).rows[0].id
  const pendingReview = (
    await owner.query(
      `INSERT INTO control.benchmark_reviews(actor_id,app_id,stand_digest,idempotency_key,request_digest,selection,status,started_at)
  SELECT actor_id,app_id,stand_digest,gen_random_uuid(),request_digest,selection,'RUNNING',now() FROM control.benchmark_reviews WHERE id=$1 RETURNING id`,
      [review.reviewId],
    )
  ).rows[0].id
  api = dashboardServer(
    new DashboardAuth(control, passwords, key, manifest),
    client,
    publicOrigin,
    users,
  )
  base = await api.listen({ host: '127.0.0.1', port: 0 })
  assert.equal((await request('GET', '/auth/session')).body.csrfToken, csrf)
  let recovered
  for (let i = 0; i < 100; i++) {
    recovered = (
      await api.inject({
        url: '/v1/control/operations/' + abandoned,
        headers: { cookie },
      })
    ).json()
    if (recovered.status === 'SUCCEEDED') break
    await delay(50)
  }
  assert.equal(recovered.status, 'SUCCEEDED')
  assert.ok(defaultUrl.includes(recovered.result.artifactId))
  for (let i = 0; i < 200; i++) {
    const status = (
      await api.inject({
        url: '/v1/control/operations/' + pendingReview,
        headers: { cookie },
      })
    ).json().status
    if (status === 'SUCCEEDED') break
    await delay(50)
  }
  const resumed = await api.inject({
    url: '/v1/control/benchmark-reviews/' + pendingReview,
    headers: { cookie },
  })
  assert.equal(resumed.statusCode, 200, resumed.body)
  assert.deepEqual(
    resumed.json(),
    (await api.inject({ url: review.path, headers: { cookie } })).json(),
  )
  await verifyKeys(request, id, manifest, control)
  const memberPass = randomBytes(16).toString('hex'),
    newUser = {
      login: 'new.operator',
      displayName: 'Оператор',
      initialPassword: memberPass,
      role: 'operator',
      appIds: actor.appIds,
      scopes: actor.scopes,
      reason: 'demo onboarding',
    }
  const opHeaders = { 'idempotency-key': randomUUID() }
  const created = await request('POST', '/control/users', newUser, opHeaders)
  assert.equal(created.status, 201, JSON.stringify(created.body))
  assert.deepEqual(created.body.user.jobGrants, [])
  assert.equal(
    (await request('POST', '/control/users', newUser, opHeaders)).body
      .operationId,
    created.body.operationId,
  )
  assert.equal(
    (
      await request(
        'POST',
        '/control/users',
        { ...newUser, displayName: 'another' },
        opHeaders,
      )
    ).status,
    409,
  )
  assert(!JSON.stringify(created.body).includes(memberPass))
  const member = '/control/users/' + created.body.user.id
  const deny = await request(
    'PATCH',
    '/control/users/' + id,
    { expectedRevision: '1', status: 'DISABLED', reason: 'test' },
    { 'idempotency-key': randomUUID() },
  )
  assert.equal(deny.body.error.code, 'LAST_OWNER_REQUIRED')
  const page = await request('GET', '/control/users?limit=1')
  assert.equal(page.status, 200, JSON.stringify(page.body))
  assert(page.body.nextCursor)
  const policyChange = {
    expectedRevision: '1',
    jobGrants: actor.jobGrants,
    reason: 'allow selected lane',
  }
  const oldMember = await request(
    'POST',
    '/auth/login',
    { login: newUser.login, password: memberPass },
    { cookie: '' },
  )
  assert.equal(oldMember.status, 200)
  const memberCookie = oldMember.cookie.split(';')[0]
  assert.equal(
    (await api.inject({ url: review.path, headers: { cookie: memberCookie } }))
      .statusCode,
    403,
  )

  assert.equal(
    (await api.inject({ url: downloadUrl, headers: { cookie: memberCookie } }))
      .statusCode,
    403,
  )
  assert.equal(
    (
      await api.inject({
        url: '/v1/control/benchmark-runs',
        headers: { cookie: memberCookie },
      })
    ).statusCode,
    403,
  )
  assert.equal(
    (
      await request('GET', '/control/api-keys', undefined, {
        cookie: memberCookie,
      })
    ).status,
    403,
  )
  assert.equal(
    (
      await request(
        'POST',
        '/control/api-keys/' + randomUUID() + '/revoke',
        { expectedRevision: '1', reason: 'Проверка роли' },
        {
          cookie: memberCookie,
          'x-csrf-token': oldMember.body.csrfToken,
          'idempotency-key': randomUUID(),
        },
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await request('GET', '/control/users', undefined, {
        cookie: memberCookie,
      })
    ).status,
    403,
  )
  const invalid = {
    ...policyChange,
    jobGrants: actor.jobGrants.map((g) => ({ ...g, producerEpoch: '12345' })),
  }
  assert.equal(
    (
      await request('PATCH', member, invalid, {
        'idempotency-key': randomUUID(),
      })
    ).status,
    422,
  )
  assert.equal(
    (
      await request('PATCH', member, policyChange, {
        'idempotency-key': randomUUID(),
      })
    ).body.revision,
    '2',
  )
  assert.equal(
    (
      await request('PATCH', member, policyChange, {
        'idempotency-key': randomUUID(),
      })
    ).body.error.code,
    'REVISION_CONFLICT',
  )
  assert.equal(
    (await request('GET', '/auth/session', undefined, { cookie: memberCookie }))
      .status,
    401,
  )
  assert.equal(
    (await request('GET', '/control/users?cursor=' + page.body.nextCursor)).body
      .items.length,
    1,
  )
  assert.equal((await request('POST', member + '/password',
    { expectedRevision: '2', newPassword: '', reason: 'short member password' },
    { 'idempotency-key': randomUUID() })).status, 400)
  const reset = await request(
    'POST',
    member + '/password',
    { expectedRevision: '2', newPassword: next, reason: 'owner reset' },
    { 'idempotency-key': randomUUID() },
  )
  assert.equal(reset.body.revision, '3', JSON.stringify(reset.body))
  const draft = fields(),
    headers = { 'idempotency-key': randomUUID() }
  for (const bad of [
    { 'x-csrf-token': '' },
    { 'x-csrf-token': randomBytes(32).toString('base64url') },
    { origin: 'null' },
    { origin: '' },
  ]) {
    assert.equal(
      (await request('POST', '/jobs/drafts', draft, { ...headers, ...bad }))
        .status,
      403,
    )
  }
  assert.equal(store.db.prepare('SELECT count(*) n FROM job_drafts').get().n, 0)
  r = await request('POST', '/jobs/drafts', draft, headers)
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const draftRoute = '/jobs/drafts/' + r.body.draftId
  assert.equal(
    (await request('POST', '/jobs/drafts', draft, headers)).body.replayed,
    true,
  )
  assert.equal((await request('GET', draftRoute)).body.draft.createdBy, id)
  r = await request(
    'PATCH',
    draftRoute,
    { expectedRevision: '1', changes: { title: 'Через BFF' }, reason: 'edit' },
    { 'idempotency-key': randomUUID() },
  )
  assert.equal(r.body.revision, '2')
  r = await request(
    'POST',
    draftRoute + '/publish',
    { expectedRevision: '2', reason: 'publish' },
    { 'idempotency-key': randomUUID() },
  )
  assert.equal(r.status, 202, JSON.stringify(r.body))
  assert.equal(
    (await request('GET', '/jobs/commands/' + r.body.operationId)).body.eventId,
    r.body.eventId,
  )
  const deletion = await request('POST', '/jobs/drafts', fields(), {
    'idempotency-key': randomUUID(),
  })
  r = await request(
    'DELETE',
    '/jobs/drafts/' + deletion.body.draftId + '?expectedRevision=1',
    undefined,
    {
      'idempotency-key': randomUUID(),
      'x-operation-reason': "UTF-8''" + encodeURIComponent('Удаление'),
    },
  )
  assert.equal(r.body.deleted, true)
  assert.equal(
    (
      await request('POST', '/auth/password', {
        currentPassword: secret,
        newPassword: next,
      })
    ).status,
    204,
  )
  assert.equal((await request('GET', '/auth/session')).status, 401)
  assert.equal((await request('POST', '/auth/login', login)).status, 401)
  const relogin = async () => {
    r = await request('POST', '/auth/login', { ...login, password: next })
    assert.equal(r.status, 200)
    cookie = r.cookie.split(';')[0]
    csrf = r.body.csrfToken
  }
  await relogin()
  await control.query(
    "UPDATE control.users SET role='viewer',scopes=array_remove(scopes,'payload:read') WHERE id=$1",
    [id],
  )
  assert.equal((await request('GET', '/auth/session')).status, 401)
  await relogin()
  const scopedGet = (url) => api.inject({ url, headers: { cookie } })
  assert.equal((await scopedGet(defaultUrl)).statusCode, 200)
  assert.equal((await scopedGet(privateUrl)).statusCode, 403)
  assert.equal((await scopedGet(privateOperation)).statusCode, 404)
  const visible = (
    await scopedGet(exportsUrl.replace(/exports$/, 'artifacts'))
  ).json()
  assert.equal(
    visible.some((x) => x.requiresPayloadScope),
    false,
  )
  const scopedExport = (body) =>
    api.inject({
      method: 'POST',
      url: exportsUrl,
      headers: {
        cookie,
        origin: publicOrigin,
        'x-csrf-token': csrf,
        'idempotency-key': randomUUID(),
      },
      payload: body,
    })
  assert.equal(
    (
      await request('POST', '/benchmark-runs', review.body, {
        'idempotency-key': randomUUID(),
      })
    ).status,
    403,
  )
  assert.equal((await scopedGet(review.path)).statusCode, 200)
  assert.equal(
    (
      await request(
        'POST',
        '/benchmark-runs/' + completedRun + '/stop',
        { reason: 'Viewer' },
        { 'idempotency-key': randomUUID() },
      )
    ).status,
    403,
  )
  assert.equal(
    (await scopedGet(managedArtifacts))
      .json()
      .some((a) => a.requiresPayloadScope),
    false,
  )
  assert.equal((await scopedGet(managedPayload)).statusCode, 403)
  assert.equal((await scopedExport(exportBody)).statusCode, 403)

  assert.equal(
    (await api.inject({ url: downloadUrl, headers: { cookie } })).statusCode,
    200,
  )
  assert.equal(
    (
      await request(
        'POST',
        '/benchmark-runs/reference-imports',
        {},
        { 'idempotency-key': randomUUID() },
      )
    ).status,
    403,
  )
  await control.query(
    "UPDATE control.users SET role='benchmark_runner' WHERE id=$1",
    [id],
  )
  assert.equal(
    (await api.inject({ url: downloadUrl, headers: { cookie } })).statusCode,
    401,
  )
  await relogin()
  assert.equal(
    (await scopedExport({ ...exportBody, includePayload: true })).statusCode,
    403,
  )
  assert.equal((await scopedExport(exportBody)).statusCode, 202)
  assert.equal((await request('GET', '/benchmark-runs')).body.items.length, 9)
  assert.equal(
    (
      await request(
        'POST',
        '/benchmark-runs/reference-imports',
        {},
        { 'idempotency-key': randomUUID() },
      )
    ).status,
    403,
  )
  assert.equal(
    (
      await request('POST', '/jobs/drafts', fields(), {
        'idempotency-key': randomUUID(),
      })
    ).status,
    403,
  )
  assert.equal((await request('GET', draftRoute)).status, 200)
  // Expire an active session and verify the same opaque cookie fails on both stores.
  await control.query(
    "UPDATE control.sessions SET idle_expires_at=statement_timestamp()-interval '1 second' WHERE revoked_at IS NULL",
  )
  assert.equal((await request('GET', '/auth/session')).status, 401)
  await relogin()
  r = await request('POST', '/auth/logout', {})
  assert.equal(r.status, 204)
  assert.match(r.cookie, /Max-Age=0/)
  assert.equal((await request('GET', '/auth/session')).status, 401)
  assert.equal((await request('POST', '/auth/logout', {})).status, 204)
  for (let i = 0; i < 10; i++)
    assert.equal(
      (
        await request('POST', '/auth/login', {
          login: 'missing.user',
          password: next,
        })
      ).status,
      401,
    )
  assert.equal(
    (
      await request('POST', '/auth/login', {
        login: 'missing.user',
        password: next,
      })
    ).status,
    429,
  )
  const audit = await owner.query(
    'SELECT action,actor_id FROM control.auth_audit ORDER BY created_at',
  )
  assert(audit.rows.some((x) => x.action === 'PASSWORD_CHANGED'))
  assert.equal(audit.rows.at(-1).action, 'LOGOUT')
  assert(
    audit.rows.every((x) => [id, created.body.user.id].includes(x.actor_id)),
  )
  await assert.rejects(control.query('DELETE FROM control.auth_audit'), {
    code: '42501',
  })
})
