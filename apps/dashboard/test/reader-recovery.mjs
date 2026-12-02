import { operatorCommandReport } from '../../../packages/ops/test/operator-command-report.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer } from 'node:net'
import { once } from 'node:events'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, URL } from 'node:url'
import process from 'node:process'
import pg from 'pg'
import { migrateStore } from '@blobbus/db/migrations'
import { formatApiKey } from '@blobbus/config/api-key'
import { ReaderEventClient } from '@blobbus/sdk/reader-event'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { manifest, events } from '../../demo-consumer/test/support.mjs'
import { recoveryPrefixFixture } from '../../reader/test/recovery-support.mjs'
import { deliveryServer } from '../../reader/dist/delivery-api.js'
import { runRecovery } from '../../reader/dist/recovery-operations.js'
import { DashboardAuth } from '../dist/auth.js'
import { OwnerUsers } from '../dist/users.js'
import { Passwords } from '../dist/password.js'
import { dashboardServer, browserOrigin } from '../dist/server.js'

const execute = promisify(execFile)
test('real operator CLI, BFF and Reader enforce CSRF/current role, deterministic command receipt and scoped operation lookup', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-recovery-cli-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), readerDb = new pg.Pool({ user: 'bb_test_reader' }),
    control = new pg.Pool({ user: 'bb_test_control' }), grants = new pg.Pool({ user: 'bb_test_intake_auth' })
  t.after(() => Promise.all([owner.end(), readerDb.end(), control.end(), grants.end()]))
  await migrateStore(owner, 'reader'); await migrateStore(owner, 'control')
  const fixture = await recoveryPrefixFixture(owner, readerDb, manifest, [events[0], events[6], events[12]])
  const passwords = await Passwords.create(), auth = new DashboardAuth(control, passwords, randomBytes(32), manifest)
  const password = randomBytes(24).toString('hex'), id = await auth.bootstrap({ login: 'recovery.owner', displayName: 'Recovery operator',
    scopes: ['events:read', 'operations:read'], appIds: [manifest.appId] }, password)
  const session = await auth.login('recovery.owner', password, '127.0.0.1', undefined), key = randomBytes(32).toString('hex')
  const reader = deliveryServer(readerDb, grants, fixture.contextId, manifest.appId, undefined, { key, sources: ['network'] })
  const readerOrigin = await reader.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => reader.close())
  const probe = createServer(); probe.listen(0, '127.0.0.1'); await once(probe, 'listening')
  const port = probe.address().port; await new Promise(resolve => probe.close(resolve))
  const origin = 'http://127.0.0.1:' + port
  const api = dashboardServer(auth, new JobDraftClient('http://127.0.0.1:9', randomBytes(32).toString('hex')), origin,
    new OwnerUsers(auth, randomBytes(32)), true,
    new ReaderEventClient(readerOrigin, formatApiKey(randomUUID(), randomBytes(32)), manifest, key))
  await api.listen({ host: '127.0.0.1', port }); t.after(() => api.close())
  const cookie = browserOrigin(origin, true).cookie + '=' + session.token
  const root = fileURLToPath(new URL('../../../', import.meta.url)), profile = join(directory, 'profile.json'), sessionFile = join(directory, 'session.json')
  await writeFile(profile, JSON.stringify({ version: 1, profile: 'local-demo', gatewayPort: port, minimumFreeMiB: 0,
    application: { manifest: join(root, 'fixtures/gpu-acceptance/application.json'), sha256: manifest.digest, schemas: join(root, 'packages/config/schemas') },
    admissionPolicy: join(root, 'fixtures/gpu-v1/admission-policy.json'), chain: { mode: 'fixture' } }), { mode: 0o600 })
  await writeFile(sessionFile, JSON.stringify({ origin, session: session.token }), { mode: 0o600 })
  async function run(args, code = 0) {
    const command = [join(root, 'packages/ops/src/operations-cli.ts'), ...args]
    let result
    try { result = await execute(process.execPath, command, { env: { ...process.env, BB_CONFIG_FILE: profile, BB_ENV: 'local-demo',
      BB_PUBLIC_ORIGIN: origin, BB_OPS_SESSION_FILE: sessionFile }, timeout: 15000 }) }
    catch (error) { result = error }
    assert.equal(Number(result.code ?? 0), code, result.stderr)
    assert(!String(result.stdout).includes(session.token)); assert(!String(result.stderr).includes(session.token))
    return operatorCommandReport(result)
  }
  const plan = await run(['reader', 'rescan', '--from-block', '1', '--to-block', '2', '--dry-run', '--reason', 'Bounded recovery API exercise'])
  assert.equal(plan.blocker, null)
  const rejected = await api.inject({ method: 'POST', url: '/bff/v1/reader/recoveries', headers: { origin, cookie, 'idempotency-key': randomUUID() }, payload: plan.body })
  assert.equal(rejected.statusCode, 403)
  const args = ['reader', 'rescan', '--from-block', '1', '--to-block', '2', '--apply', '--expected-revision', plan.body.expectedRevision,
    '--reason', 'Bounded recovery API exercise', '--no-wait']
  const submitted = await run(args, 7)
  assert.equal(submitted.commandDigest, plan.commandDigest)
  assert.equal(submitted.status, 'PENDING')
  await runRecovery(readerDb, fixture.contextId, fixture.scanner); await runRecovery(readerDb, fixture.contextId, fixture.scanner)
  const finished = await run(['operation', 'get', '--kind', 'reader', '--id', submitted.operationId])
  assert.equal(finished.status, 'SUCCEEDED'); assert.equal(finished.result.throughBlock, '2')
  const repeated = await run(args)
  assert.equal(repeated.operationId, submitted.operationId)
  await owner.query("UPDATE control.users SET role='viewer' WHERE id=$1", [id])
  const revoked = await run(['reader', 'rescan', '--from-block', '1', '--to-block', '2', '--apply', '--expected-revision', plan.body.expectedRevision,
    '--reason', 'Forbidden viewer write', '--no-wait'], 3)
  assert.equal(revoked.code, 'SESSION_INVALID')
  const downgraded = await auth.login('recovery.owner', password, '127.0.0.1', undefined)
  await writeFile(sessionFile, JSON.stringify({ origin, session: downgraded.token }), { mode: 0o600 })
  const forbidden = await run(['reader', 'rescan', '--from-block', '1', '--to-block', '2', '--apply', '--expected-revision', plan.body.expectedRevision,
    '--reason', 'Forbidden fresh viewer session', '--no-wait'], 3)
  assert.equal(forbidden.code, 'SCOPE_DENIED')
  assert.equal((await readerDb.query('SELECT count(*) FROM reader.recovery_operations')).rows[0].count, '1')
})
