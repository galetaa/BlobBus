// Real PostgreSQL, current BFF sessions, SDK, durable worker and transaction
// signing. Execution-layer observations below are fixtures, not a live EL/CL run.
import { operatorCommandReport } from '../../../packages/ops/test/operator-command-report.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomBytes, randomUUID } from 'node:crypto'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { promisify } from 'node:util'
import process from 'node:process'
import fastify from 'fastify'
import { keccak256, parseTransaction } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import pg from 'pg'
import { sha256Hex } from '@blobbus/config'
import { browserOrigin } from '@blobbus/config/gateway'
import { priceTransports } from '@blobbus/chain'
import { migrateStore } from '@blobbus/db/migrations'
import { JobDraftClient } from '@blobbus/sdk/job-drafts'
import { PublisherPolicyClient } from '@blobbus/sdk/publisher-policy'
import { manifest, envelope } from '../../demo-producer/test/support.mjs'
import { DashboardAuth } from '../../dashboard/dist/auth.js'
import { OwnerUsers } from '../../dashboard/dist/users.js'
import { Passwords } from '../../dashboard/dist/password.js'
import { dashboardServer } from '../../dashboard/dist/server.js'
import { AdmissionStore } from '../dist/admission.js'
import { admissionPolicy, defaultPolicy, provisionContext } from '../dist/policy.js'
import { ApiKeyAuth } from '../dist/auth.js'
import { publisherServer } from '../dist/server.js'
import { claimSender, provisionSender } from '../dist/sender-account.js'
import { DispatchStore } from '../dist/dispatch-store.js'
import { dispatchTick } from '../dist/dispatch-worker.js'
import { discoverFifoPlan, loadQueuePlan } from '../dist/queue-plan.js'
import { broadcast } from '../dist/broadcast.js'
import { reconcileFamily } from '../dist/reconciliation.js'

test('RB-02: current authorization, idempotent intent, guarded same-nonce replacement and conservative failures', async t => {
  const owner = new pg.Pool({ user: 'bb_test_migrator' }), pool = new pg.Pool({ user: 'bb_test_publisher' }),
    control = new pg.Pool({ user: 'bb_test_control' }), intake = new pg.Pool({ user: 'bb_test_intake_auth' })
  t.after(() => Promise.all([owner, pool, control, intake].map(value => value.end())))
  await migrateStore(owner, 'control')
  await migrateStore(owner, 'publisher')
  const config = admissionPolicy(manifest, defaultPolicy), contextId = await provisionContext(owner, manifest, config, '0')
  const admission = new AdmissionStore(pool, contextId, manifest, config)
  await admission.admit(envelope)
  const payer = privateKeyToAccount('0x' + '2'.padStart(64, '0')), address = payer.address.toLowerCase()
  const fees = { maxFeePerGas: 100n, maxPriorityFeePerGas: 40n, maxFeePerBlobGas: 100n, maxGasLimit: 500000n, gasMarginBps: 12000n }
  const accountId = await provisionSender(owner, contextId, address, '0', '100000000', fees)
  const lease = await claimSender(pool, accountId, randomUUID(), 180000)
  assert(lease)
  const store = new DispatchStore(pool, contextId, manifest, config.digest)
  const selected = await discoverFifoPlan(pool, contextId, new Date())
  const plan = await loadQueuePlan(pool, contextId, manifest, selected.plan.eventIds)
  const quote = { executionPrice: 2n, maxFeePerGas: 3n, blobBaseFee: 1n, maxFeePerBlobGas: 2n, networkGasCap: 500000n, blobGasPerBlob: 131072n }
  const calldata = { gasEstimate: 300000n, gasLimit: 350000n }, blob = { gasEstimate: 21000n, gasLimit: 24000n }, balance = 100000000n
  const familyId = await store.prepare(lease, { operationId: randomUUID(), tip: 1n, plan, nonces: { latest: 0n, pending: 0n },
    estimate: { head: { number: 9n, hash: '0x' + 'aa'.repeat(32) }, batchHash: plan.batch.hash, calldata, blob, quote, balance,
      prices: priceTransports(quote, { ...await store.funds(accountId), balance }, calldata, blob) } })
  const first = (await pool.query('SELECT * FROM publisher.tx_attempts WHERE family_id=$1', [familyId])).rows[0]
  const firstHash = await store.sign(lease, familyId, digest => payer.sign({ hash: digest }))
  assert.equal(await broadcast(pool, contextId, lease, first.id, 'replacement-fixture', async () => firstHash), 'SUBMITTED')
  const firstSigned = (await pool.query('SELECT raw_transaction,network_bytes FROM publisher.tx_attempts WHERE id=$1', [first.id])).rows[0]
  const initialUpper = (await store.funds(accountId)).activeUpperReservations
  const head = { number: '0x9', hash: '0x' + 'aa'.repeat(32), baseFeePerGas: '0x1', gasLimit: '0x7a120', transactions: [] }
  const pending = new Set([firstHash])
  let availableBalance = balance, latestNumber = '0x9'
  const network = { payer: address, sourceId: 'replacement-fixture-not-live-chain', fees,
    checkDeployment: async () => {}, sign: digest => payer.sign({ hash: digest }),
    async rpc(method, args) {
      switch (method) {
        case 'eth_chainId': return '0x' + manifest.domain.chainId.toString(16)
        case 'eth_blockNumber': return latestNumber
        case 'eth_getBlockByNumber': return head
        case 'eth_getBalance': return '0x' + availableBalance.toString(16)
        case 'eth_getTransactionCount': return args[1] === 'pending' && pending.size ? '0x1' : '0x0'
        case 'eth_getTransactionReceipt': return null
        case 'eth_getTransactionByHash': return pending.has(args[0]) ? { hash: args[0], from: address, to: manifest.domain.verifyingContract, nonce: '0x0', blockHash: null } : null
        default: assert.fail('Unexpected replacement RPC ' + method)
      }
    },
  }
  const auth = new DashboardAuth(control, await Passwords.create(), randomBytes(32), manifest)
  const password = randomBytes(24).toString('hex')
  const actorId = await auth.bootstrap({ login: 'replacement.owner', displayName: 'Replacement operator', appIds: [manifest.appId], scopes: ['config:read', 'scheduler:operate', 'operations:read'] }, password)
  const actor = await auth.login('replacement.owner', password, '127.0.0.1', undefined)
  const key = randomBytes(32).toString('hex'), publisher = publisherServer(admission, new ApiKeyAuth(intake), 100, key)
  const upstream = await publisher.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => publisher.close())
  const reserved = createServer().listen(0, '127.0.0.1')
  await once(reserved, 'listening')
  const port = reserved.address().port
  await new Promise(done => reserved.close(done))
  const base = 'http://127.0.0.1:' + port
  const gateway = dashboardServer(auth, new JobDraftClient('http://127.0.0.1:1', randomBytes(32).toString('hex')), base,
    new OwnerUsers(auth, randomBytes(32)), true, undefined, undefined, undefined, new PublisherPolicyClient(upstream, key, manifest.appId))
  await gateway.listen({ host: '127.0.0.1', port })
  t.after(() => gateway.close())
  const session = await auth.session(actor.token)
  const headers = { origin: base, cookie: browserOrigin(base, true).cookie + '=' + actor.token, 'x-csrf-token': session.csrfToken }
  const request = async (path, body, command = randomUUID(), overrides = {}) => {
    const response = await globalThis.fetch(base + '/bff/v1/' + path, { method: body ? 'POST' : 'GET',
      headers: { ...headers, ...(body ? { 'content-type': 'application/json', 'idempotency-key': command } : {}), ...overrides }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: response.status, body: await response.json() }
  }
  const read = async path => { const result = await request(path); assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body }
  const bodyFor = async id => {
    const attempt = await read('attempts/' + id), nonce = await read('senders/' + address + '/nonce')
    return { appId: manifest.appId, expectedRevision: attempt.revision, expectedTxHash: attempt.txHash,
      budgetRevision: nonce.budget.ledgerRevision, policyVersion: nonce.budget.version, maximumTotalWei: '10000000',
      quoteHead: { number: '9', hash: head.hash }, validUntil: new Date(Date.now() + 240000).toISOString(), planSha256: 'e'.repeat(64),
      reason: 'RB-02 isolated qualification', maxFeePerGas: String(BigInt(attempt.maxFeePerGas) * 2n),
      maxPriorityFeePerGas: String(BigInt(attempt.maxPriorityFeePerGas) * 2n), maxFeePerBlobGas: String(BigInt(attempt.maxFeePerBlobGas) * 2n) }
  }
  const initialNonce = await read('senders/' + address + '/nonce')
  assert.equal(initialNonce.initialNonce, '0')
  assert.equal(initialNonce.nextNonce, '1')
  assert.equal(initialNonce.activeFamilies.length, 1)
  assert.equal(initialNonce.activeFamilies[0].state, 'SUBMITTED')
  const body = await bodyFor(first.id), path = 'attempts/' + first.id + '/replacements', command = randomUUID()
  assert.equal((await request(path, body, command, { 'x-csrf-token': '' })).status, 403)
  assert.equal((await request(path, body, command, { cookie: '' })).status, 401)
  assert.equal((await request(path, { ...body, appId: '0x' + 'f0'.repeat(32) })).status, 403)
  assert.equal((await request(path, { ...body, expectedRevision: '9999' })).body.error.code, 'REVISION_CONFLICT')
  assert.equal((await request(path, { ...body, validUntil: new Date(Date.now() - 1000).toISOString() })).body.error.code, 'PLAN_EXPIRED')
  const submitted = await Promise.all(Array.from({ length: 8 }, () => request(path, body, command)))
  for (const response of submitted) assert.equal(response.status, 202, JSON.stringify(response.body))
  assert.equal(new Set(submitted.map(value => value.body.operationId)).size, 1)
  const operation = submitted[0].body
  assert.equal(operation.actorId, actorId)
  assert.equal((await request(path, { ...body, reason: 'different intent' }, command)).body.error.code, 'IDEMPOTENCY_KEY_REUSED')
  assert.equal((await request(path, body)).body.error.code, 'REPLACEMENT_PENDING')
  assert.equal((await dispatchTick(store, lease, network)).state, 'REPLACEMENT_PREPARED')
  const result = await read('attempts/replacements/' + operation.operationId)
  assert.equal(result.status, 'SUCCEEDED')
  assert.equal(result.result.state, 'PREPARED')
  assert.equal(result.result.nonce, '0')
  assert.equal(result.result.generation, 1)
  const newUpper = 24000n * 6n + 131072n * 4n
  assert.equal(BigInt(result.result.totalUpperWei), newUpper)
  assert.equal(BigInt(result.result.additionalReservedWei), newUpper - initialUpper)
  assert.equal((await store.funds(accountId)).activeUpperReservations, newUpper)
  assert.deepEqual((await pool.query('SELECT raw_transaction,network_bytes FROM publisher.tx_attempts WHERE id=$1', [first.id])).rows[0], firstSigned)
  assert.equal((await request(path, body, command)).body.operationId, operation.operationId)
  assert.equal((await pool.query('SELECT count(*) AS n FROM publisher.tx_attempts WHERE family_id=$1', [familyId])).rows[0].n, '2')
  assert.equal((await dispatchTick(store, lease, network)).state, 'SIGNED')
  const replacementId = result.result.attemptId
  const replacement = (await pool.query('SELECT tx_hash,network_bytes FROM publisher.tx_attempts WHERE id=$1', [replacementId])).rows[0]
  const originalTx = parseTransaction('0x' + firstSigned.network_bytes.toString('hex')),
    replacementTx = parseTransaction('0x' + replacement.network_bytes.toString('hex'))
  for (const field of ['type', 'chainId', 'nonce', 'to', 'value', 'data', 'gas', 'blobVersionedHashes']) assert.deepEqual(replacementTx[field], originalTx[field], field)
  assert.equal(replacementTx.maxFeePerGas, 6n)
  assert.equal(replacementTx.maxPriorityFeePerGas, 2n)
  assert.equal(replacementTx.maxFeePerBlobGas, 4n)
  assert.equal((await request('attempts/' + replacementId + '/replacements', await bodyFor(replacementId))).body.error.code, 'REPLACEMENT_STALE')
  const replacementHash = '0x' + replacement.tx_hash.toString('hex')
  const observed = await reconcileFamily(pool, contextId, lease, familyId, network.rpc)
  assert.equal(observed.canSend, true)
  assert.equal(await broadcast(pool, contextId, lease, replacementId, network.sourceId, async () => replacementHash, 'SIGNED', observed.revision), 'SUBMITTED')
  pending.add(replacementHash)
  const failure = async (changes, expected, beforeTick = async () => {}, afterTick = async () => {}) => {
    const currentBody = { ...await bodyFor(replacementId), ...changes }
    const submitted = await request('attempts/' + replacementId + '/replacements', currentBody)
    assert.equal(submitted.status, 202, JSON.stringify(submitted.body))
    await beforeTick()
    try { assert.equal((await dispatchTick(store, lease, network)).state, 'REPLACEMENT_REJECTED') }
    finally { await afterTick() }
    const observed = await read('attempts/replacements/' + submitted.body.operationId)
    assert.equal(observed.status, 'FAILED')
    assert.equal(observed.error, expected)
    assert.equal((await pool.query('SELECT count(*) AS n FROM publisher.tx_attempts WHERE family_id=$1', [familyId])).rows[0].n, '2')
    assert.equal((await store.funds(accountId)).activeUpperReservations, newUpper)
  }
  await failure({ budgetRevision: '0' }, 'BUDGET_CHANGED')
  await failure({ policyVersion: 999 }, 'POLICY_CHANGED')
  await failure({ quoteHead: { number: '9', hash: '0x' + 'bb'.repeat(32) } }, 'STALE_QUOTE')
  await failure({}, 'STALE_QUOTE', async () => { latestNumber = '0xc' }, async () => { latestNumber = '0x9' })
  await failure({ maxFeePerGas: '101' }, 'FEE_CAP')
  await failure({}, 'INSUFFICIENT_BALANCE', async () => { availableBalance = 1n }, async () => { availableBalance = balance })
  await failure({ maximumTotalWei: '1' }, 'BUDGET_EXHAUSTED')
  await failure({ validUntil: new Date(Date.now() + 300).toISOString() }, 'PLAN_EXPIRED', async () => { await delay(350) })
  await failure({}, 'DISPATCH_PAUSED', async () => { await owner.query('UPDATE publisher.admission_counters SET dispatch_paused=true WHERE context_id=$1', [contextId]) }, async () => { await owner.query('UPDATE publisher.admission_counters SET dispatch_paused=false WHERE context_id=$1', [contextId]) })
  await failure({}, 'REPLACEMENT_STALE', async () => { pending.delete(replacementHash) }, async () => { pending.add(replacementHash) })
  assert.equal((await read('attempts/' + replacementId)).state, 'UNKNOWN')
  assert.equal((await reconcileFamily(pool, contextId, lease, familyId, network.rpc)).state, 'SUBMITTED')
  // The installed CLI uses the actual HTTP BFF and the pinned EL/CL adapter.
  // Only the provider below is a deterministic fixture, including deployment
  // identity, Electra header, canonical quote, nonce and market observations.
  const rpcService = fastify(), code = '0x60006000', genesis = '0x' + '11'.repeat(32), creation = '0x' + '22'.repeat(32)
  rpcService.get('/eth/v2/beacon/blocks/head', async () => ({ version: 'electra', execution_optimistic: false,
    data: { message: { body: { execution_payload: { block_number: '9', block_hash: head.hash } } } } }))
  rpcService.post('/', async req => {
    const { method, params, id } = req.body
    const result = method === 'web3_clientVersion' ? 'Geth/v1.16.7/qualification-fixture'
      : method === 'eth_getCode' ? code
      : method === 'eth_feeHistory' ? { oldestBlock: '0x9', baseFeePerBlobGas: ['0x1', '0x1'] }
      : method === 'eth_getBlockByNumber' && params[0] === '0x0' ? { ...head, number: '0x0', hash: genesis }
      : method === 'eth_getBlockByNumber' && params[0] === '0x1' ? { ...head, number: '0x1', hash: creation }
      : await network.rpc(method, params)
    return { jsonrpc: '2.0', id, result }
  })
  const rpcOrigin = await rpcService.listen({ host: '127.0.0.1', port: 0 })
  t.after(() => rpcService.close())
  const temporary = await mkdtemp(join(tmpdir(), 'bb-replacement-cli-')), root = fileURLToPath(new URL('../../../', import.meta.url))
  t.after(() => rm(temporary, { recursive: true, force: true }))
  const endpointFile = join(temporary, 'source'), deploymentFile = join(temporary, 'deployment.json'), profileFile = join(temporary, 'profile.json'), sessionFile = join(temporary, 'session.json')
  await writeFile(endpointFile, rpcOrigin, { mode: 0o600 })
  const deploymentBytes = Buffer.from(JSON.stringify({ chainId: String(manifest.domain.chainId), genesisHash: genesis,
    registryAddress: manifest.domain.verifyingContract, firstScanBlock: '1', deploymentBlockNumber: '1', deploymentBlockHash: creation,
    runtimeBytecodeHash: keccak256(code), activeFork: 'electra', wrapper: 'EIP-4844 v0' }))
  await writeFile(deploymentFile, deploymentBytes, { mode: 0o600 })
  const profile = JSON.parse(await readFile(join(root, 'infra/profiles/local-demo.json')))
  profile.application.manifest = join(root, 'fixtures/gpu-v1/application.json')
  profile.application.schemas = join(root, 'packages/config/schemas')
  profile.application.sha256 = manifest.digest
  profile.admissionPolicy = join(root, 'fixtures/gpu-v1/admission-policy.json')
  profile.chain = { mode: 'local-electra', deployment: deploymentFile, sha256: sha256Hex(deploymentBytes), executionUrlFile: endpointFile, beaconUrlFile: endpointFile }
  await writeFile(profileFile, JSON.stringify(profile), { mode: 0o600 })
  await writeFile(sessionFile, JSON.stringify({ origin: base, session: actor.token }), { mode: 0o600 })
  const execute = promisify(execFile)
  const run = async (args, expected = 0) => {
    let stdout, stderr, status = 0
    try { ({ stdout, stderr } = await execute(process.execPath, ['packages/ops/src/operations-cli.ts', '--profile', 'local-demo', '--config', profileFile, ...args],
      { cwd: root, timeout: 30000, env: { ...process.env, BB_OPS_SESSION_FILE: sessionFile, BB_PUBLIC_ORIGIN: base, BB_OPS_STATE_DIR: temporary } })) }
    catch (error) { ({ stdout, stderr, code: status } = error) }
    assert.equal(status, expected, args.join(' ') + ': ' + stderr)
    assert.ok(!(stdout + stderr).includes(actor.token))
    return operatorCommandReport({ stdout, stderr })
  }
  const inspected = await run(['nonce', 'inspect', '--publisher', address, '--json'])
  assert.equal(inspected.state, 'OBSERVED')
  assert.equal(inspected.database.nextNonce, '1')
  assert.equal(inspected.chain.canonicalNonce, '0')
  assert.equal(inspected.chain.pendingNonce, '1')
  const proposal = await run(['attempts', 'replacement-plan', '--id', replacementId, '--dry-run', '--reason', 'RB-02 actual CLI'])
  assert.equal(proposal.blocker, null)
  assert.equal(proposal.body.maxFeePerGas, '12')
  assert.equal(proposal.body.maxPriorityFeePerGas, '4')
  assert.equal(proposal.body.maxFeePerBlobGas, '8')
  const applyArgs = ['attempts', 'replacement-apply', '--plan', proposal.planId, '--apply', '--expected-revision', proposal.body.expectedRevision, '--reason', 'RB-02 actual CLI', '--no-wait']
  assert.equal((await run(applyArgs.map(value => value === proposal.body.expectedRevision ? '9999' : value), 5)).code, 'REVISION_CONFLICT')
  assert.equal((await run(applyArgs.map(value => value === 'RB-02 actual CLI' ? 'Changed reason' : value), 5)).code, 'PLAN_REASON_MISMATCH')
  const planFile = join(temporary, proposal.planId + '.json'), planBytes = await readFile(planFile), changedPlan = JSON.parse(planBytes)
  changedPlan.body.request.maxFeePerGas = '13'
  await writeFile(planFile, JSON.stringify(changedPlan))
  assert.equal((await run(applyArgs, 6)).code, 'OPERATOR_PLAN_INTEGRITY_FAILED')
  await writeFile(planFile, planBytes)
  const queued = await run(applyArgs, 7)
  assert.equal(queued.status, 'PENDING')
  assert.equal(queued.commandDigest, proposal.commandDigest)
  assert.equal((await run(applyArgs, 7)).operationId, queued.operationId)
  assert.equal((await dispatchTick(store, lease, network)).state, 'REPLACEMENT_PREPARED')
  const completed = await run(applyArgs)
  assert.equal(completed.operationId, queued.operationId)
  assert.equal(completed.result.generation, 2)
  assert.equal(completed.result.nonce, '0')
  assert.equal((await run(['operation', 'get', '--id', queued.operationId])).status, 'SUCCEEDED')
  const valid = await bodyFor(replacementId)
  // Current role is checked for every command, even when the session cookie was
  // issued before a role or status change.
  await owner.query("UPDATE control.users SET status='DISABLED' WHERE id=$1", [actorId])
  assert.equal((await request('attempts/' + replacementId + '/replacements', valid)).status, 401)
  assert.equal((await pool.query('SELECT next_nonce FROM publisher.signer_accounts WHERE id=$1', [accountId])).rows[0].next_nonce, '1')
  assert.equal((await pool.query('SELECT count(*) AS n FROM publisher.batches WHERE context_id=$1', [contextId])).rows[0].n, '1')
})
