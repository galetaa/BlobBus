import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { DraftPages, JobServiceAuth, draftServer, migrateProducer } from '../../demo-producer/dist/index.js'
import { actor, catalog } from '../../demo-producer/test/draft-support.mjs'
import { manifest } from '../../demo-producer/test/support.mjs'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { Passwords } from '../dist/password.js'
import { dashboardServer } from '../dist/server.js'

test('first administrator setup is code-protected, origin-bound, rate-limited and durable across concurrent attempts and restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-initial-setup-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const owner = new pg.Pool({ user: 'bb_test_migrator' }),
    control = new pg.Pool({ user: 'bb_test_control' }),
    producerAuth = new pg.Pool({ user: 'bb_test_job_auth' })
  t.after(() => Promise.all([owner.end(), control.end(), producerAuth.end()]))
  await migrateStore(owner, 'control')
  const auth = new DashboardAuth(control, await Passwords.create(), randomBytes(32), manifest)
  const users = new OwnerUsers(auth, randomBytes(32)), key = randomBytes(32)
  const file = join(directory, 'drafts.sqlite'); migrateProducer(file)
  const store = catalog(file), service = randomBytes(32).toString('hex')
  const producer = draftServer(store, new DraftPages(store.db, randomBytes(32)),
    new JobServiceAuth(producerAuth, service, manifest.appId, actor.scopes))
  const producerOrigin = await producer.listen({ host: '127.0.0.1', port: 0 })
  t.after(async () => { await producer.close(); store.db.close() })
  const origin = 'https://setup.example.test', client = new JobDraftClient(producerOrigin, service)
  let api = dashboardServer(auth, client, origin, users)
  t.after(() => api.close())
  const input = { setupCode: key.toString('hex'), login: 'first.owner', displayName: 'Администратор',
    password: ' Я ', allowPublishing: false }
  const post = (body, requestOrigin = origin) => api.inject({ method: 'POST', url: '/bff/v1/auth/setup', headers: { origin: requestOrigin }, payload: body })
  assert.equal((await api.inject('/bff/v1/auth/setup')).json().state, 'DISABLED')
  const disabled = await post(input)
  assert.equal(disabled.statusCode, 503)
  assert.equal(disabled.json().error.code, 'SETUP_DISABLED')
  assert.equal(await auth.hasOwner(), false)
  await api.close()
  api = dashboardServer(auth, client, origin, users, false, undefined, undefined, undefined, undefined, undefined, key)
  const initial = await api.inject('/bff/v1/auth/setup')
  assert.equal(initial.statusCode, 200)
  assert.equal(initial.json().state, 'REQUIRED')
  assert.equal(initial.headers['cache-control'], 'no-store')
  assert.equal(initial.body.includes(input.setupCode), false)
  assert.equal((await post(input, 'https://other.example.test')).statusCode, 403)
  assert.equal((await post({ ...input, scopes: ['arbitrary:write'] })).statusCode, 400)
  for (let i = 0; i < 9; i++) {
    const wrong = await post({ ...input, setupCode: '0'.repeat(64) })
    assert.equal(wrong.statusCode, 403)
    assert.equal(wrong.body.includes(input.password), false)
  }
  assert.equal((await post(input)).statusCode, 429)
  assert.equal(await auth.hasOwner(), false)
  await owner.query('DELETE FROM control.login_limits')
  const simultaneous = await Promise.all([post(input), post({ ...input, login: 'second.owner' })])
  assert.deepEqual(simultaneous.map((r) => r.statusCode).sort(), [201, 409])
  const created = simultaneous.find((r) => r.statusCode === 201).json()
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM control.users WHERE role='owner'")).rows[0].n, 1)
  assert.equal(JSON.stringify(simultaneous.map((r) => r.json())).includes(input.setupCode), false)
  assert.equal((await api.inject('/bff/v1/auth/setup')).json().state, 'COMPLETE')
  const signedIn = await api.inject({ method: 'POST', url: '/bff/v1/auth/login', headers: { origin }, payload: { login: created.login, password: input.password } })
  assert.equal(signedIn.statusCode, 200)
  assert.equal(signedIn.json().role, 'owner')
  assert.deepEqual(signedIn.json().appIds, [manifest.appId])
  assert.deepEqual(signedIn.json().jobGrants, [])
  assert.match(signedIn.headers['set-cookie'], /Secure; HttpOnly; SameSite=Strict/)
  const changeHeaders = { origin, cookie: signedIn.headers['set-cookie'].split(';')[0], 'x-csrf-token': signedIn.json().csrfToken }
  const longPassword = 'ю'.repeat(700)
  assert.equal((await api.inject({method: 'POST', url: '/bff/v1/auth/password', headers: changeHeaders,
    payload: {currentPassword: input.password, newPassword: longPassword}})).statusCode, 204)
  assert.equal((await api.inject({method: 'POST', url: '/bff/v1/auth/login', headers: {origin},
    payload: {login: created.login, password: longPassword}})).statusCode, 200)
  await api.close()
  api = dashboardServer(auth, client, origin, users)
  assert.equal((await api.inject('/bff/v1/auth/setup')).json().state, 'COMPLETE')
  assert.equal((await post({ ...input, login: 'third.owner' })).statusCode, 409)
  assert.equal((await owner.query("SELECT count(*)::int AS n FROM control.auth_audit WHERE action='BOOTSTRAP_OWNER'")).rows[0].n, 1)
})
