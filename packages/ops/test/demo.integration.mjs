import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile, chmod } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Buffer } from 'node:buffer'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { DraftPages, JobServiceAuth, draftServer, migrateProducer } from '../../../apps/demo-producer/dist/index.js'
import { actor, catalog } from '../../../apps/demo-producer/test/draft-support.mjs'
import { manifest } from '../../../apps/demo-producer/test/support.mjs'
import { OwnerUsers } from '../../../apps/dashboard/dist/users.js'
import { DashboardAuth } from '../../../apps/dashboard/dist/auth.js'
import { Passwords } from '../../../apps/dashboard/dist/password.js'
import { dashboardServer } from '../../../apps/dashboard/dist/server.js'
import { runDemo } from '../src/demo.ts'
import { loadProfile } from '../src/profile.ts'

async function port() {
  const server = createServer()
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const number = server.address().port
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return number
}

test('installed demo uses real BFF/session/SQLite, resumes unknown publication and never promotes fixtures to chain proof', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-demo-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), control = new pg.Pool({ user: 'bb_test_control' }), jobAuth = new pg.Pool({ user: 'bb_test_job_auth' })
  t.after(() => Promise.all([owner.end(), control.end(), jobAuth.end()]))
  await migrateStore(owner, 'control')
  const auth = new DashboardAuth(control, await Passwords.create(), randomBytes(32), manifest), password = randomBytes(24).toString('hex')
  await auth.bootstrap({ login: 'demo.owner', displayName: 'Demo owner', scopes: actor.scopes, appIds: actor.appIds, jobGrants: actor.jobGrants }, password)
  const sqlite = join(directory, 'producer.sqlite'); migrateProducer(sqlite)
  const store = catalog(sqlite), key = randomBytes(32).toString('hex')
  const producer = draftServer(store, new DraftPages(store.db, randomBytes(32)), new JobServiceAuth(jobAuth, key, manifest.appId, actor.scopes))
  const privateOrigin = await producer.listen({ host: '127.0.0.1', port: 0 })
  t.after(async () => { await producer.close(); store.db.close() })
  const listenPort = await port(), origin = 'http://127.0.0.1:' + listenPort
  const api = dashboardServer(auth, new JobDraftClient(privateOrigin, key), origin, new OwnerUsers(auth, randomBytes(32)), true)
  await api.listen({ host: '127.0.0.1', port: listenPort }); t.after(() => api.close())
  const response = await globalThis.fetch(origin + '/bff/v1/auth/login', { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ login: 'demo.owner', password }) })
  assert.equal(response.status, 200); await response.arrayBuffer()
  const pair = response.headers.getSetCookie().map(cookie => cookie.split(';')[0]).find(cookie => cookie.startsWith('bb_local_session='))
  const sessionFile = join(directory, 'session.json')
  await writeFile(sessionFile, JSON.stringify({ origin, session: pair.slice('bb_local_session='.length) }), { mode: 0o600 })
  const input = { loaded: loadProfile(['--profile', 'local-demo']), origin, sessionFile, directory: join(directory, 'runs'), runId: randomUUID(), scenario: 'outbox' }
  const count = () => store.db.prepare('SELECT count(*) AS n FROM outbox').get().n
  const preview = await runDemo({ ...input, dryRun: true })
  assert.equal(preview.state, 'PREVIEW'); assert.equal(count(), 0)
  const first = await runDemo(input)
  assert.equal(first.state, 'PASSED'); assert.equal(first.evidenceScope, 'LOCAL_DURABLE_PUBLICATION'); assert.equal(first.idempotentReplayVerified, true)
  assert.equal(count(), 1)
  const second = await runDemo(input)
  assert.equal(second.draftId, first.draftId); assert.equal(second.eventId, first.eventId); assert.deepEqual(second.operations, first.operations); assert.equal(count(), 1)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM job_command_receipts').get().n, 3)
  const crashInput = { ...input, runId: randomUUID() }, realFetch = globalThis.fetch
  let lost = false
  globalThis.fetch = async (url, options) => {
    const actual = await realFetch(url, options)
    if (!lost && String(url).startsWith(origin + '/') && String(url).endsWith('/publish') && options?.method === 'POST') { lost = true; await actual.arrayBuffer(); throw new Error('lost response contains no public diagnostic') }
    return actual
  }
  try { await assert.rejects(runDemo(crashInput), /lost response/) }
  finally { globalThis.fetch = realFetch }
  assert.equal(count(), 2)
  const failureBytes = await readFile(join(input.directory, crashInput.runId + '.failure.json'), 'utf8')
  assert.match(failureBytes, /DEMO_DEPENDENCY_UNAVAILABLE/); assert.doesNotMatch(failureBytes, /lost response|bb_local_session|password/)
  const resumed = await runDemo(crashInput)
  assert.equal(resumed.state, 'PASSED'); assert.equal(count(), 2)
  const durable = JSON.parse(await readFile(join(input.directory, crashInput.runId + '.result.json'), 'utf8'))
  assert.equal(durable.eventId, resumed.eventId)
  await assert.rejects(runDemo({ ...input, scenario: 'happy-path' }), /HAPPY_PATH_REQUIRES_COMPLETE_PRIVATE_CHAIN/)
  await assert.rejects(runDemo({ ...input, origin: origin.replace('127.0.0.1', 'localhost') }), /PROFILE_ORIGIN_MISMATCH/)
  const foreign = JSON.parse(await readFile(join(input.directory, input.runId + '.json'), 'utf8'))
  foreign.actorId = randomUUID()
  await writeFile(join(input.directory, input.runId + '.json'), Buffer.from(JSON.stringify(foreign)))
  await assert.rejects(runDemo(input), /DEMO_RESUME_CONTEXT_MISMATCH/)
  await chmod(sessionFile, 0o644)
  await assert.rejects(runDemo(input), /UNSAFE_DEMO_FILE/)
  assert.equal(count(), 2)
})
