// BB-059 and one concrete BB-055 chain. Native PG and actual old/new publisher
// processes are real; Ethereum observations are explicit loopback fixtures.
// Nothing here promotes a release on a live deployment or downgrades SQL.
import { operatorCommandReport } from './operator-command-report.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import console from 'node:console'
import { execFile, fork } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createServer as reservePort } from 'node:net'
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { setTimeout, clearTimeout } from 'node:timers'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'
import { promisify } from 'node:util'
import process from 'node:process'
import pg from 'pg'
import { hashPayload } from '@blobbus/protocol'
import { sha256Hex } from '@blobbus/config'
import { migrateStore, verifyStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { PublisherPolicyClient } from '@blobbus/sdk/publisher-policy'
import { manifest, envelope, signer } from '../../../apps/demo-producer/test/support.mjs'
import { DashboardAuth } from '../../../apps/dashboard/dist/auth.js'
import { OwnerUsers } from '../../../apps/dashboard/dist/users.js'
import { Passwords } from '../../../apps/dashboard/dist/password.js'
import { dashboardServer } from '../../../apps/dashboard/dist/server.js'
import { testDatabaseUrl } from '../../db/test/connection.mjs'
import { createPostgresBackup, recoverPostgresBackup } from '../src/postgres-recovery.ts'
import { historicalReleaseRuntime } from './release-baseline.mjs'

const execute = promisify(execFile), root = fileURLToPath(new URL('../../../', import.meta.url))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const hash = n => '0x' + BigInt(n).toString(16).padStart(64, '0')

test('native release promotion retains signed history; incompatible binary rollback is blocked and current runtime reconciles before resume', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'bb-release-transition-')), began = performance.now()
  const children = []
  t.after(async () => { for (const child of children) await child.close(); await rm(directory, { recursive: true, force: true }) })
  const runtime = join(directory, 'historical'); await mkdir(runtime, { mode: 0o700 })
  const baseline = await historicalReleaseRuntime(runtime)
  const historical = name => import(pathToFileURL(join(runtime, name)).href)
  const oldMigration = await historical('packages/db/dist/migrations.js')
  const oldPolicy = await historical('apps/publisher/dist/policy.js')
  const oldAdmission = await historical('apps/publisher/dist/admission.js')
  const oldSender = await historical('apps/publisher/dist/sender-account.js')
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), publisher = new pg.Pool({ user: 'bb_test_publisher' }), control = new pg.Pool({ user: 'bb_test_control' })
  t.after(() => Promise.all([owner.end(), publisher.end(), control.end()]))
  for (const store of ['publisher', 'reader', 'control']) await oldMigration.migrateStore(owner, store)
  const ledger = async () => Object.fromEntries(await Promise.all(['publisher', 'reader', 'control'].map(async store => [store,
    (await owner.query(`SELECT version,name,digest FROM ${store}.schema_migrations ORDER BY version`)).rows])))
  const previousLedger = await ledger()
  assert.deepEqual(Object.fromEntries(Object.entries(previousLedger).map(([name, rows]) => [name, rows.length])), { publisher: 20, reader: 22, control: 22 })
  const policy = oldPolicy.admissionPolicy(manifest, oldPolicy.defaultPolicy)
  const context = await oldPolicy.provisionContext(owner, manifest, policy, '1')
  const admission = new oldAdmission.AdmissionStore(publisher, context, manifest, policy)
  const admitted = await admission.admit(envelope)
  const payer = signer.address.toLowerCase(), account = await oldSender.provisionSender(owner, context, payer, '0', '1000000000')
  const privateFile = async (name, value) => { const path = join(directory, name); await writeFile(path, value, { flag: 'wx', mode: 0o600 }); return path }
  let wire, transactionHash, finalized = false, sends = 0
  const code = '0x6000', genesis = hash(10), creation = hash(11), headHash = hash(12)
  const block = number => ({ number, hash: number === '0x0' ? genesis : number === '0x1' ? creation : headHash,
    baseFeePerGas: '0x2', gasLimit: '0x1c9c380', transactions: number === '0x2' && finalized ? [transactionHash] : [] })
  const rpc = createServer(async (request, response) => {
    response.setHeader('content-type', 'application/json')
    if (request.method === 'GET' && request.url === '/eth/v2/beacon/blocks/head') {
      response.end(JSON.stringify({ version: 'electra', execution_optimistic: false, data: { message: { body: { execution_payload: { block_number: '2', block_hash: headHash } } } } })); return
    }
    const chunks = []; for await (const bytes of request) chunks.push(bytes)
    try {
      const { id, method, params } = JSON.parse(Buffer.concat(chunks)); let result
      switch (method) {
        case 'eth_chainId': result = '0x' + manifest.domain.chainId.toString(16); break
        case 'eth_blockNumber': result = '0x2'; break
        case 'eth_getCode': result = code; break
        case 'eth_getBlockByNumber': result = block(['latest', 'pending', 'finalized'].includes(params[0]) ? '0x2' : params[0]); break
        case 'eth_estimateGas': result = '0x5208'; break
        case 'eth_getBalance': result = '0x1000000000'; break
        case 'eth_feeHistory': result = { oldestBlock: '0x2', baseFeePerBlobGas: ['0x1', '0x1'] }; break
        case 'eth_getTransactionCount': result = finalized ? '0x1' : '0x0'; break
        case 'eth_sendRawTransaction':
          wire = params[0]; transactionHash = hashPayload(Buffer.from(wire.slice(2), 'hex')); sends++
          response.destroy(); return // real ambiguous HTTP outcome after receipt of signed bytes
        case 'eth_getTransactionByHash': result = null; break
        case 'eth_getTransactionReceipt': result = finalized && params[0] === transactionHash ? { transactionHash, blockHash: headHash, blockNumber: '0x2',
          from: payer, to: manifest.domain.verifyingContract, status: '0x1', gasUsed: '0x5208', effectiveGasPrice: '0x3' } : null; break
        default: throw Error('UNEXPECTED_FIXTURE_RPC_' + method)
      }
      response.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    } catch { response.statusCode = 500; response.end(JSON.stringify({ error: 'FIXTURE_REQUEST_FAILED' })) }
  })
  await new Promise(resolve => rpc.listen(0, '127.0.0.1', resolve))
  t.after(async () => { rpc.closeAllConnections(); await new Promise(resolve => rpc.close(resolve)) })
  const endpoint = await privateFile('rpc.url', 'http://127.0.0.1:' + rpc.address().port)
  const deployment = Buffer.from(JSON.stringify({ chainId: String(manifest.domain.chainId), genesisHash: genesis, registryAddress: manifest.domain.verifyingContract,
    firstScanBlock: '1', deploymentBlockNumber: '1', deploymentBlockHash: creation, runtimeBytecodeHash: hashPayload(Buffer.from(code.slice(2), 'hex')), activeFork: 'electra', wrapper: 'EIP-4844 v0' }))
  const serviceSecret = randomBytes(32).toString('hex'), metricsSecret = randomBytes(32).toString('base64url')
  const childEnvironment = {
    PATH: process.env.PATH, BB_APP_MANIFEST_FILE: join(root, 'fixtures/gpu-v1/application.json'), BB_APP_MANIFEST_SHA256: manifest.digest,
    BB_SCHEMA_DIR: join(root, 'packages/config/schemas'), BB_ADMISSION_POLICY_FILE: join(root, 'fixtures/gpu-v1/admission-policy.json'),
    BB_CONTEXT_ID: context, BB_BIND_HOST: '127.0.0.1', BB_PORT: '0', BB_REQUESTS_PER_SECOND: '100',
    BB_PUBLISHER_DB_URL_FILE: await privateFile('publisher.url', testDatabaseUrl('bb_test_publisher')),
    BB_INTAKE_AUTH_DB_URL_FILE: await privateFile('intake.url', testDatabaseUrl('bb_test_intake_auth')),
    BB_POLICY_SERVICE_KEY_FILE: await privateFile('service.key', serviceSecret),
    BB_DEPLOYMENT_MANIFEST_FILE: await privateFile('deployment.json', deployment), BB_DEPLOYMENT_MANIFEST_SHA256: sha256Hex(deployment),
    BB_EL_URL_FILE: endpoint, BB_CL_URL_FILE: endpoint, BB_RPC_SOURCE_ID: 'native-release-loopback-fixture',
    BB_SIGNER_ACCOUNT_ID: account, BB_PAYER_KEY_FILE: await privateFile('public-fixture.key', '0x' + '1'.padStart(64, '0')),
    BB_DISPATCH_FEES_FILE: await privateFile('fees.json', JSON.stringify({ requiredTransport: 'CALLDATA', maxFeePerGas: '10', maxPriorityFeePerGas: '1',
      maxFeePerBlobGas: '10', maxGasLimit: '30000000', gasMarginBps: '11000' })), BB_STRUCTURED_LOGS: '0',
  }
  const oldEntry = join(runtime, 'apps/publisher/dist/cli.js'), currentEntry = join(root, 'apps/publisher/dist/cli.js')
  async function start(entry, listen = true) {
    const child = fork(entry, ['serve'], { env: { ...childEnvironment, BB_SUPERVISED: '1' }, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
    let stdout = '', stderr = ''; const messages = []
    child.stdout.on('data', part => { stdout = (stdout + part).slice(-16384) })
    child.stderr.on('data', part => { stderr = (stderr + part).slice(-16384) })
    child.on('message', message => messages.push(message))
    const exit = once(child, 'exit'), result = { child, exit, messages, output: () => stdout + stderr, async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
      const deadline = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }, 10000)
      deadline.unref()
      try { await exit } finally { clearTimeout(deadline) }
    } }
    children.push(result)
    if (listen) {
      const [message] = await Promise.race([once(child, 'message', { signal: globalThis.AbortSignal.timeout(15000) }), exit.then(() => { throw Error('PUBLISHER_STARTUP_FAILED: ' + stderr) })])
      assert.equal(message.state, 'LISTENING'); result.port = message.port
    }
    return result
  }
  const tick = async entry => {
    const { stdout } = await execute(process.execPath, [entry, 'dispatch-tick'], { env: childEnvironment, timeout: 15000, maxBuffer: 131072 })
    return JSON.parse(stdout.trim().split('\n').at(-1))
  }
  const initialServer = await start(oldEntry); childEnvironment.BB_PORT = String(initialServer.port)
  const upstream = 'http://127.0.0.1:' + initialServer.port
  assert.equal((await (await globalThis.fetch(upstream + '/health/ready')).json()).state, 'READY')
  assert.equal((await tick(oldEntry)).state, 'PREPARED')
  assert.equal((await tick(oldEntry)).state, 'SIGNED')
  assert.equal((await tick(oldEntry)).state, 'UNKNOWN'); assert.equal(sends, 1)
  const retained = async () => (await publisher.query(`SELECT f.id AS family,t.id AS attempt,f.account_nonce::text,t.state,t.raw_transaction,t.network_bytes,t.tx_hash,
    f.batch_id,b.batch_hash,b.batch_bytes,a.initial_nonce::text,a.next_nonce::text,bm.event_id,q.accepted_at,q.deadline_at
    FROM publisher.nonce_families f JOIN publisher.tx_attempts t ON t.family_id=f.id JOIN publisher.signer_accounts a ON a.id=f.signer_account_id
    JOIN publisher.batches b ON b.id=f.batch_id JOIN publisher.batch_members bm ON bm.batch_id=b.id
    JOIN publisher.queue_items q ON q.context_id=f.context_id AND q.event_id=bm.event_id WHERE f.context_id=$1`, [context])).rows
  const [before] = await retained(); assert.equal(before.state, 'UNKNOWN'); assert.equal(before.account_nonce, '0'); assert.equal(before.next_nonce, '1')
  assert.equal('0x' + before.network_bytes.toString('hex'), wire); assert.equal('0x' + before.tx_hash.toString('hex'), transactionHash)
  // The age is an explicit isolated-fixture injection, not a claim that this
  // test waited 130 seconds or that wall-clock time moved backwards in service.
  await owner.query("UPDATE publisher.tx_send_observations SET started_at=clock_timestamp()-interval '130 seconds' WHERE attempt_id=$1", [before.attempt])
  const auth = new DashboardAuth(control, await Passwords.create(), randomBytes(32), manifest), password = randomBytes(24).toString('hex')
  const actorId = await auth.bootstrap({ login: 'release.owner', displayName: 'Native release operator', appIds: [manifest.appId], scopes: ['config:read', 'scheduler:operate', 'operations:read'] }, password)
  const actor = await auth.login('release.owner', password, '127.0.0.1', undefined)
  const reserved = reservePort().listen(0, '127.0.0.1'); await once(reserved, 'listening'); const port = reserved.address().port; await new Promise(resolve => reserved.close(resolve))
  const base = 'http://127.0.0.1:' + port
  const gateway = dashboardServer(auth, new JobDraftClient('http://127.0.0.1:1', randomBytes(32).toString('hex')), base,
    new OwnerUsers(auth, randomBytes(32)), true, undefined, undefined, undefined, new PublisherPolicyClient(upstream, serviceSecret, manifest.appId))
  await gateway.listen({ host: '127.0.0.1', port }); t.after(() => gateway.close())
  const sessionFile = await privateFile('operator-session.json', JSON.stringify({ origin: base, session: actor.token }))
  async function cli(args, codes = [0]) {
    let stdout, stderr, code = 0
    try { ({ stdout, stderr } = await execute(process.execPath, ['packages/ops/src/operations-cli.ts', ...args], { cwd: root, timeout: 30000,
      env: { ...process.env, BB_ENV: 'local-demo', BB_PUBLIC_ORIGIN: base, BB_OPS_SESSION_FILE: sessionFile } })) }
    catch (error) { ({ stdout, stderr, code } = error) }
    assert(codes.includes(code), args.join(' ') + ': ' + stderr)
    for (const secret of [actor.token, serviceSecret, metricsSecret, password, await readFile(childEnvironment.BB_PUBLISHER_DB_URL_FILE, 'utf8')]) assert(!(stdout + stderr).includes(secret))
    return operatorCommandReport({ stdout, stderr })
  }
  assert.equal((await cli(['attempts', 'inspect', '--id', before.attempt])).state, 'UNKNOWN')
  const pause = await cli(['runtime', 'pause', '--target', 'both', '--dry-run', '--reason', 'Native release transition'])
  const pauseArgs = ['runtime', 'pause', '--target', 'both', '--apply', '--expected-revision', pause.body.expectedRevision, '--reason', 'Native release transition']
  const paused = await cli(pauseArgs); assert.equal(paused.status, 'SUCCEEDED'); assert.equal(paused.result.intakePaused, true); assert.equal(paused.result.dispatchPaused, true)
  const reservationsBefore = (await publisher.query('SELECT * FROM publisher.budget_ledger WHERE family_id=$1 ORDER BY id', [before.family])).rows
  await initialServer.close()
  const backupDirectory = join(directory, 'backups'); await mkdir(backupDirectory, { mode: 0o700 })
  const backupKey = await privateFile('backup.key', randomBytes(32).toString('hex')), priorUser = process.env.PGUSER
  process.env.PGUSER = 'bb_test_migrator'; let backup, restored
  try { backup = await createPostgresBackup(backupDirectory, backupKey); restored = await recoverPostgresBackup(backup.path, backup.sha256, backupKey, directory) }
  finally { if (priorUser === undefined) delete process.env.PGUSER; else process.env.PGUSER = priorUser }
  assert.equal(restored.logicalSha256, backup.logicalSha256); assert.deepEqual(restored.migrationRequirements, { publisher: true, reader: true, control: false })
  await assert.rejects(readFile(join(restored.path, 'data/postmaster.pid')), { code: 'ENOENT' })
  assert.match(await readFile(join(restored.path, 'data/pg_hba.conf'), 'utf8'), /^local all all reject/m)
  const upgrade = {}
  for (const store of ['publisher', 'reader', 'control']) { upgrade[store] = await migrateStore(owner, store); await verifyStore(owner, store) }
  const upgradedLedger = await ledger()
  for (const store of Object.keys(previousLedger)) assert.deepEqual(upgradedLedger[store].slice(0, previousLedger[store].length), previousLedger[store])
  assert.deepEqual(await retained(), [before]); assert.deepEqual((await publisher.query('SELECT * FROM publisher.budget_ledger WHERE family_id=$1 ORDER BY id', [before.family])).rows, reservationsBefore)
  await assert.rejects(oldMigration.verifyStore(publisher, 'publisher'), /MIGRATION_INCOMPATIBLE/)
  await assert.rejects(migrateStore(owner, 'publisher', 20), /MIGRATION_DOWNGRADE_UNSUPPORTED/)
  const rejectedOld = await start(oldEntry, false); assert.deepEqual(await rejectedOld.exit, [1, null])
  assert.equal(rejectedOld.messages.length, 0); assert.match(rejectedOld.output(), /MIGRATION_INCOMPATIBLE/)
  assert.deepEqual(await retained(), [before]); assert.deepEqual(await ledger(), upgradedLedger)
  childEnvironment.BB_METRICS_TOKEN_FILE = await privateFile('metrics.key', metricsSecret); childEnvironment.BB_METRICS_ENVIRONMENT = 'ci'
  const newServer = await start(currentEntry); assert.equal(newServer.port, initialServer.port)
  assert.equal((await (await globalThis.fetch(upstream + '/health/ready')).json()).intakePaused, true)
  assert.equal((await cli(pauseArgs)).operationId, paused.operationId)
  assert.equal((await globalThis.fetch(upstream + '/metrics')).status, 401)
  const metrics = async () => { const response = await globalThis.fetch(upstream + '/metrics', { headers: { authorization: 'Bearer ' + metricsSecret } }); assert.equal(response.status, 200); return response.text() }
  const firing = await metrics(); assert.match(firing, /blobbus_alert_state\{[^\n]*reason_code="UNKNOWN_NONCE"[^\n]*\} 1/)
  assert.equal((await cli(['attempts', 'inspect', '--id', before.attempt])).state, 'UNKNOWN')
  const reconcile = await cli(['attempts', 'reconcile', '--id', before.attempt, '--dry-run', '--reason', 'Resolve retained signed family'])
  const reconcileArgs = ['attempts', 'reconcile', '--id', before.attempt, '--apply', '--expected-revision', reconcile.body.expectedRevision, '--reason', 'Resolve retained signed family', '--no-wait']
  const pending = await cli(reconcileArgs, [7]); assert.equal(pending.status, 'PENDING')
  finalized = true
  assert.equal((await tick(currentEntry)).state, 'ATTEMPT_CHECKED')
  const reconciled = await cli(['operation', 'get', '--kind', 'attempt', '--id', pending.operationId]); assert.equal(reconciled.status, 'SUCCEEDED'); assert.equal(reconciled.result.familyState, 'FINAL_SUCCESS')
  assert.equal((await cli(reconcileArgs)).operationId, pending.operationId)
  const resume = await cli(['runtime', 'resume', '--target', 'both', '--dry-run', '--reason', 'Native forward repair after reconciliation'])
  const resumeArgs = ['runtime', 'resume', '--target', 'both', '--apply', '--expected-revision', resume.body.expectedRevision, '--reason', 'Native forward repair after reconciliation', '--no-wait']
  const resuming = await cli(resumeArgs, [7]); assert.equal(resuming.status, 'PENDING')
  assert.equal((await tick(currentEntry)).state, 'RESUME_CHECKED')
  const resumed = await cli(['operation', 'get', '--kind', 'runtime', '--id', resuming.operationId]); assert.equal(resumed.status, 'SUCCEEDED')
  assert.equal(resumed.result.intakePaused, false); assert.equal(resumed.result.dispatchPaused, false)
  assert.equal((await cli(resumeArgs)).operationId, resuming.operationId)
  const [after] = await retained(); assert.equal(after.state, 'FINALIZED')
  const immutable = value => Object.fromEntries(Object.entries(value).filter(([name]) => name !== 'state'))
  assert.deepEqual(immutable(after), immutable(before)); assert.equal(sends, 1)
  const reservationsAfter = (await publisher.query('SELECT * FROM publisher.budget_ledger WHERE family_id=$1 ORDER BY id', [before.family])).rows
  for (const row of reservationsBefore) assert.deepEqual(reservationsAfter.find(value => value.id === row.id), row)
  assert.deepEqual(reservationsAfter.map(row => row.kind).sort(), ['ACTUAL', 'RELEASE', 'RESERVE'])
  assert.equal(reservationsAfter.find(row => row.kind === 'ACTUAL').amount_wei, '63000')
  let resolved
  for (let i = 0; i < 14; i++) { resolved = await metrics(); if (/blobbus_alert_state\{[^\n]*reason_code="UNKNOWN_NONCE"[^\n]*\} 0/.test(resolved)) break; await delay(500) }
  assert.match(resolved, /blobbus_alert_state\{[^\n]*reason_code="UNKNOWN_NONCE"[^\n]*\} 0/)
  const report = { format: 'blobbus-native-release-transition-v1', state: 'PASSED', observedAt: new Date().toISOString(), elapsedMs: Math.round(performance.now() - began),
    scope: 'Native historical-module promotion, incompatible binary rollback refusal, forward repair and UNKNOWN_NONCE alert/operator chain', baseline,
    migration: { before: previousLedger, after: upgradedLedger, upgrade, downgrade: 'MIGRATION_DOWNGRADE_UNSUPPORTED', oldBinaryStartup: 'MIGRATION_INCOMPATIBLE' },
    backup: { sha256: backup.sha256, logicalSha256: backup.logicalSha256, restoredLogicalSha256: restored.logicalSha256, migrationRequirements: restored.migrationRequirements,
      retention: 'Retained encrypted bundle and independently verified stopped restore in disposable fixture; fixture removed after test' },
    history: { eventId: admitted.eventId, transactionHash, familyId: before.family, nonce: before.account_nonce, nextNonce: after.next_nonce,
      networkBytesSha256: digest(before.network_bytes), immutableBytesAndIdsPreserved: true, sendCalls: sends, priorLedgerRowsPreserved: reservationsBefore.length,
      finalLedgerKinds: reservationsAfter.map(row => row.kind).sort(), actualWei: '63000' },
    operations: { actorId, pause: paused.operationId, reconcile: pending.operationId, resume: resuming.operationId, idempotenceVerified: true },
    alert: { code: 'UNKNOWN_NONCE', route: 'Authenticated production publisher /metrics', injection: 'Ambiguous HTTP send plus isolated recorded age 130s',
      fired: true, resolved: true, beforeSha256: digest(firing), afterSha256: digest(resolved) },
    limitations: ['Loopback EL/CL observations are deterministic fixtures, not live Ethereum.', 'Historical module bytes are pinned, external packages use current patched versions.',
      'No live cutover, reference-host RPO/RTO, full fault-alert campaign or independent G8 acceptance is asserted.'] }
  if (process.env.BB_RELEASE_TRANSITION_EVIDENCE) await writeFile(process.env.BB_RELEASE_TRANSITION_EVIDENCE, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  console.log(JSON.stringify({ state: report.state, scope: report.scope, elapsedMs: report.elapsedMs, oldBinaryStartup: report.migration.oldBinaryStartup,
    alert: { fired: true, resolved: true }, sendCalls: sends, nonce: before.account_nonce, nextNonce: after.next_nonce }))
})
