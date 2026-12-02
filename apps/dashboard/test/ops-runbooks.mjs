import { operatorCommandReport } from '../../../packages/ops/test/operator-command-report.mjs'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import { browserOrigin } from '@blobbus/config/gateway'
import { testDatabaseUrl } from '../../../packages/db/test/connection.mjs'

// Actual CLI -> BFF -> current control session -> publisher operation ledger.
// The parent fixture owns the temporary PostgreSQL cluster and real services.
export async function qualifyOperatorRunbooks({ base, token, actorId, auth, manifest, attemptId }) {
  const appId = manifest.appId
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const work = await mkdtemp(join(process.env.BB_TEST_PG_RUN_DIR ?? process.env.PGHOST, 'ops-runbooks-'))
  const session = join(work, 'session.json'), database = join(work, 'publisher.url')
  await writeFile(session, JSON.stringify({ origin: base, session: token }), { mode: 0o600 })
  await writeFile(database, testDatabaseUrl('bb_test_publisher'), { mode: 0o600 })
  const env = { ...process.env, BB_ENV: 'local-demo', BB_PUBLIC_ORIGIN: base, BB_OPS_SESSION_FILE: session, BB_PUBLISHER_DB_URL_FILE: database }
  const execute = promisify(execFile)
  const run = async (args, accepted = [0]) => {
    let stdout, stderr, code = 0
    try { ({ stdout, stderr } = await execute(process.execPath, ['packages/ops/src/operations-cli.ts', ...args], { cwd: root, env, timeout: 45000 })) }
    catch (error) { ({ stdout, stderr, code } = error) }
    assert.ok(accepted.includes(code), args.join(' ') + ': ' + stderr)
    assert.ok(!(stdout + stderr).includes(token))
    assert.ok(!(stdout + stderr).includes(await readFile(database, 'utf8')))
    return operatorCommandReport({ stdout, stderr })
  }
  const observed = await run(['status', '--json'], [4])
  assert.equal(observed.state, 'PARTIAL') // this fixture intentionally has no reader service
  assert.equal(observed.deployment.appId, appId)
  assert.equal(observed.runtime.state, 'OBSERVED')
  const evidence = join(work, 'incident.json')
  assert.equal((await run(['diagnostics', 'export', '--incident', 'RB-01-native', '--redacted', '--output', evidence], [4])).state, 'EXPORTED')
  const diagnostic = JSON.parse(await readFile(evidence, 'utf8'))
  assert.equal(diagnostic.redacted, true)
  assert.ok(!JSON.stringify(diagnostic).includes('csrfToken'))
  assert.equal((await run(['diagnostics', 'export', '--incident', 'RB-01-native'], [2])).code, 'REDACTION_REQUIRED')
  const inspected = await run(['attempts', 'inspect', '--id', attemptId])
  assert.equal(inspected.attemptId, attemptId)
  assert.equal(inspected.appId, appId)
  const preview = await run(['runtime', 'pause', '--target', 'dispatch', '--dry-run', '--reason', 'Runbook qualification'])
  assert.equal(preview.actorId, actorId)
  assert.equal(preview.dryRun, true)
  assert.equal(preview.blocker, null)
  assert.match(preview.commandDigest, /^[0-9a-f]{64}$/)
  const executePause = ['runtime', 'pause', '--target', 'dispatch', '--apply', '--reason', 'Runbook qualification', '--expected-revision', preview.body.expectedRevision]
  const first = await run(executePause)
  assert.equal(first.status, 'SUCCEEDED')
  assert.equal(first.result.dispatchPaused, true)
  assert.equal(first.commandDigest, preview.commandDigest)
  const second = await run(executePause)
  assert.equal(second.operationId, first.operationId)
  const lookedUp = await run(['operation', 'get', '--id', first.operationId])
  assert.equal(lookedUp.operationId, first.operationId)
  assert.equal(lookedUp.status, 'SUCCEEDED')
  const wrong = await run(['runtime', 'pause', '--target', 'dispatch', '--apply', '--reason', 'Stale runbook', '--expected-revision', preview.body.expectedRevision], [5])
  assert.equal(wrong.code, 'REVISION_CONFLICT')
  assert.equal((await run(['storage', 'verify', '--component', 'publisher', '--read-only'])).state, 'VERIFIED')
  assert.equal((await run(['storage', 'verify', '--component', 'publisher'], [2])).code, 'READ_ONLY_REQUIRED')
  const actor = await auth.session(token)
  const response = await globalThis.fetch(base + '/bff/v1/control/api-keys', {
    method: 'POST', headers: { origin: base, cookie: browserOrigin(base, true).cookie + '=' + token, 'content-type': 'application/json', 'x-csrf-token': actor.csrfToken, 'idempotency-key': randomUUID() },
    body: JSON.stringify({ label: 'Isolated revocation exercise', ownerId: actorId, scopes: ['config:read'], appIds: [appId],
      producerEpochs: [{ producer: manifest.lanes[0].producer, producerEpoch: manifest.lanes[0].producerEpoch }], serviceClasses: [manifest.lanes[0].serviceClasses[0]],
      expiresAt: new Date(Date.now() + 3600000).toISOString(), reason: 'RB-10 isolated exercise' }),
  })
  const created = await response.json()
  assert.equal(response.status, 201, JSON.stringify(created))
  const plan = await run(['credentials', 'revoke', '--key-id', created.key.keyId, '--dry-run', '--reason', 'RB-10 revoke'])
  const args = ['credentials', 'revoke', '--key-id', created.key.keyId, '--apply', '--expected-revision', plan.body.expectedRevision, '--reason', 'RB-10 revoke']
  const revoked = await run(args)
  assert.equal(revoked.status, 'SUCCEEDED')
  assert.equal((await run(args)).operationId, revoked.operationId)
  return { runtimeOperationId: first.operationId, attemptId, state: 'PASSED' }
}
