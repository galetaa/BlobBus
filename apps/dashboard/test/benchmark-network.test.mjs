import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { Buffer } from 'node:buffer'
import { setTimeout as sleep } from 'node:timers/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { readApplication } from '@blobbus/config/files'
import { verifyEnvelope } from '@blobbus/config'
import { formatApiKey } from '@blobbus/config/api-key'
import { SubmissionFailure } from '@blobbus/sdk'
import { HttpNetworkAdapter } from '../dist/benchmark-network-adapter.js'
import { NetworkBenchmarkRunner, networkSelection, networkConfiguration, enforceNetworkBudget } from '../dist/benchmark-network.js'

// These tests exercise the durable runner against controlled adapter responses.
// They do not claim to be a paid EL/CL qualification or a testnet measurement.
const fixtures = new URL('../../../fixtures/gpu-v1/', import.meta.url)
export const envelope = JSON.parse(readFileSync(new URL('event.json', fixtures)))
export const manifest = readApplication(fileURLToPath(new URL('application.json', fixtures)), readFileSync(new URL('application.sha256', fixtures), 'utf8').trim(), fileURLToPath(new URL('../../../packages/config/schemas/', import.meta.url)))
const verified = await verifyEnvelope(envelope, manifest)
assert(verified.valid)
export const eventId = verified.event.eventId
const hash = (c) => '0x' + c.repeat(64)
export const payer = '0x' + '2'.repeat(40)
export const policyDigest = 'a'.repeat(64)
const actor = { userId: randomUUID(), session: 's'.repeat(43) }
const AbortController = globalThis.AbortController
export function inspection() {
  const limits = { totalBudgetWei: '1000', maxFeePerGas: '2', maxPriorityFeePerGas: '1', maxFeePerBlobGas: '1', maxGasLimit: '1000000' }
  return {
    genesisHash: hash('1'), headNumber: '1', headHash: hash('2'), nonce: '0', latestNonce: '0',
    budget: { reservedWei: '0', finalizedWei: '0', remainingWei: '1000', overcommitted: false, payer, limits, deployment: { ...limits }, ledgerRevision: '1', appId: manifest.appId, version: 1 },
    runtime: { appId: manifest.appId, chainId: String(manifest.domain.chainId), registry: manifest.domain.verifyingContract, revision: '1', intakePaused: false, dispatchPaused: false, queueSize: 0, signedAttempts: '0', unknownAttempts: '0', halt: null },
    policy: { appId: manifest.appId, version: 1, baseVersion: null, revision: '1', state: 'ACTIVE', configDigest: policyDigest, activatedBy: null, document: { version: 1, scheduler: { algorithm: 'blobbus_v1', weights: {} }, globalCap: 100000, producerCap: 5000, urgentMs: 30001, standardMs: 60001, bulkMs: 300001, producerRate: 100000, producerBurst: 100000, globalRate: 100000, globalBurst: 100000 } },
  }
}
export function fixture(t, patch = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'bb-network-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const write = (name, value) => { const path = join(dir, name); writeFileSync(path, value, { mode: 0o600 }); return path }
  const workload = { version: 'network-workload-v1', seed: '1', durationMs: 5000, warmupMs: 0, events: [{ offerAtMs: 0, envelope }], ...patch }
  const raw = JSON.stringify(workload), workloadFile = write('workload.json', raw)
  const env = { id: 'network-local', label: 'Isolated network fixture', source: 'LOCAL_EL_CL', enabled: true, allowSpend: true, publisherOrigin: 'http://127.0.0.1:10001', readerOrigin: 'http://127.0.0.1:10002', publisherCredentialFile: join(dir, 'publisher.key'), readerCredentialFile: join(dir, 'reader.key'), publisherControlCredentialFile: join(dir, 'control.key'), deploymentManifestFile: join(dir, 'deployment.json'), deploymentManifestSha256: 'b'.repeat(64), elUrlFile: join(dir, 'el'), clUrlFile: join(dir, 'cl'), rpcSourceId: 'local-fixture', consensusGenesisValidatorsRoot: hash('3'), policyDigest, payer, maxBudgetWei: '1000', releaseCommit: 'c'.repeat(40), dedicatedPayer: true, pollIntervalMs: 1000, drainTimeoutMs: 1000, maxScanBlocks: 10, workloads: [{ id: 'one', label: 'One signed event', file: workloadFile, sha256: createHash('sha256').update(raw).digest('hex') }] }
  const configPath = write('config.json', JSON.stringify({ version: 1, environments: [env] }))
  const selection = { configId: env.id, workloadId: 'one', source: env.source, preset: 'blobbus_v1', budgetLimitWei: '1000', allowSpend: true }
  return { dir, write, env, selection, configPath, workload }
}
function fakeAdapter() {
  const accepted = new Set(), calls = []
  let paid = false
  const live = inspection()
  return {
    accepted, calls, live,
    async inspect() { return JSON.parse(JSON.stringify(live)) },
    async estimate() { return { eventIds: [eventId], upperEstimateWei: '200', possibleTransports: ['CALLDATA'] } },
    async isKnown(id) { return accepted.has(id) },
    async admission(id) { return accepted.has(id) },
    async submit(input) { calls.push(JSON.parse(JSON.stringify(input))); const duplicate = accepted.has(eventId); accepted.add(eventId); paid = true; return { result: duplicate ? 'DUPLICATE' : 'ACCEPTED', acceptedAt: new Date().toISOString() } },
    async observe() {
      const receipt = (tx, success, actualWei) => ({ transactionHash: hash(tx), blockHash: hash('4'), blockNumber: '2', success, transport: 'CALLDATA', gasUsed: actualWei, effectiveGasPrice: '1', blobGasUsed: '0', blobGasPrice: '0', actualWei, state: 'FINALIZED' })
      return { observations: paid ? [{ eventId, found: true, verified: true, available: true, included: true, finalized: true, transactionHashes: [hash('5')] }] : [], receipts: paid ? [receipt('5', true, '100'), receipt('6', false, '20')] : [], reservedWei: '0', senderFinalizedDeltaWei: paid ? '120' : '0', pendingNonce: paid ? '2' : '0', latestNonce: paid ? '2' : '0', finalityAvailable: true, contamination: false }
    },
  }
}
function runner(t, f, adapter) {
  const r = new NetworkBenchmarkRunner({ manifest, directory: join(f.dir, 'journal'), configPath: f.configPath, adapterFactory: () => adapter })
  t.after(() => r.close())
  return r
}
async function finish(r, id) {
  const until = Date.now() + 10000
  while (Date.now() < until) {
    const v = r.get(id, actor)
    if (['COMPLETED', 'STOPPED', 'FAILED'].includes(v.lifecycle)) return v
    await sleep(20)
  }
  assert.fail('network runner did not finish')
}
async function start(r, selection, key = randomUUID()) {
  const review = await r.preflight(selection, actor)
  assert.equal(review.startAllowed, true, JSON.stringify(review))
  const body = { selection, reviewId: review.reviewId, reviewSha256: review.reviewSha256, reason: 'Controlled adapter regression' }
  const run = await r.start(body, key, actor)
  return { run, body, key, review }
}

test('missing/invalid configuration is explicitly disabled; browser cannot supply an RPC, signer or unknown field', async (t) => {
  const f = fixture(t), r = new NetworkBenchmarkRunner({ manifest, directory: join(f.dir, 'none') })
  t.after(() => r.close())
  assert.deepEqual(r.capabilities().map((e) => [e.source, e.state, e.reasonCodes]), [['LOCAL_EL_CL', 'DISABLED', ['NETWORK_NOT_CONFIGURED']], ['TESTNET', 'DISABLED', ['NETWORK_NOT_CONFIGURED']]])
  const p = await r.preflight(f.selection, actor)
  assert.equal(p.startAllowed, false); assert.deepEqual(p.reasonCodes, ['NETWORK_NOT_CONFIGURED'])
  assert.throws(() => networkSelection.parse({ ...f.selection, rpc: 'https://untrusted.example' }))
  assert.throws(() => networkConfiguration.parse({ version: 1, environments: [{ ...f.env, publisherOrigin: 'http://external.example' }] }))
  assert.throws(() => networkConfiguration.parse({ version: 1, environments: [f.env, { ...f.env, id: 'second' }] }))
  const path = f.write('invalid.json', JSON.stringify({ version: 1, environments: [{ privateKey: 'never accepted' }] }))
  const bad = new NetworkBenchmarkRunner({ manifest, directory: join(f.dir, 'bad'), configPath: path })
  t.after(() => bad.close())
  assert(bad.capabilities().every((v) => v.reasonCodes[0] === 'NETWORK_CONFIGURATION_INVALID'))
})

test('hard requested cap bounds the sender deployment ceiling and cannot subtract unresolved reservations', async (t) => {
  const f = fixture(t), a = fakeAdapter(), r = runner(t, f, a)
  const refused = await r.preflight({ ...f.selection, budgetLimitWei: '999' }, actor)
  assert.deepEqual(refused.reasonCodes, ['NETWORK_BUDGET_NOT_ENFORCEABLE'])
  assert.equal(a.calls.length, 0)
  const sample = inspection(); sample.budget.reservedWei = '100'; sample.budget.remainingWei = '900'
  assert.throws(() => enforceNetworkBudget(sample, { ...f.selection, budgetLimitWei: '900' }, f.env, false), { code: 'NETWORK_BUDGET_NOT_ENFORCEABLE' })
  assert.throws(() => enforceNetworkBudget(sample, f.selection, f.env, true), { code: 'NETWORK_ENVIRONMENT_BUSY' })
  assert.equal(enforceNetworkBudget(sample, f.selection, f.env, false), '1000')
  for (const state of [{ intakePaused: true }, { dispatchPaused: true }, { unknownAttempts: '1' }, { halt: 'RECONCILE_REQUIRED' }]) {
    const frozen = inspection(); Object.assign(frozen.runtime, state)
    assert.throws(() => enforceNetworkBudget(frozen, f.selection, f.env, true), { code: 'NETWORK_RUNTIME_BLOCKED' })
  }
  const valid = await r.preflight(f.selection, actor)
  a.live.budget.deployment.totalBudgetWei = '1001'
  await assert.rejects(r.start({ selection: f.selection, reviewId: valid.reviewId, reviewSha256: valid.reviewSha256, reason: 'Ceiling changed after review' }, randomUUID(), actor), { code: 'NETWORK_BUDGET_NOT_ENFORCEABLE' })
  assert.equal(a.calls.length, 0)
})

test('durable network start/replay observes paid reverted cost, preserves provenance and never exposes signatures or session', async (t) => {
  const f = fixture(t), a = fakeAdapter(), r = runner(t, f, a)
  const { run, body, key } = await start(r, f.selection)
  const result = await finish(r, run.runId)
  assert.equal(result.lifecycle, 'COMPLETED'); assert.equal(result.completeness, 'COMPLETE')
  assert.equal(result.source, 'LOCAL_EL_CL'); assert.equal(result.provenance, 'OBSERVED_NETWORK')
  assert.equal(result.progress.finalizedWei, '120'); assert.equal(result.progress.provisionalWei, '0')
  assert.equal(result.progress.paidTransactions, 2); assert.equal(result.progress.paidRevertedTransactions, 1)
  assert.equal(result.progress.finalized, 1); assert.equal(result.progress.applied, null)
  assert.match(result.resultSha256, /^[a-f0-9]{64}$/)
  assert.equal((await r.start(body, key, actor)).runId, run.runId)
  await assert.rejects(r.start({ ...body, reason: 'Changed idempotent command' }, key, actor), { code: 'IDEMPOTENCY_KEY_REUSED' })
  assert.equal((await r.resume(run.runId, randomUUID(), actor)).runId, run.runId)
  assert.equal(a.calls.length, 1)
  const repeat = await r.preflight(f.selection, actor)
  assert.deepEqual(repeat.reasonCodes, ['NETWORK_WORKLOAD_ALREADY_USED'])
  assert.throws(() => r.get(run.runId, { ...actor, userId: randomUUID() }), { code: 'NETWORK_RUN_NOT_FOUND' })
  assert(!JSON.stringify(result).includes(envelope.payload)); assert(!JSON.stringify(result).includes(envelope.signature)); assert(!JSON.stringify(result).includes(actor.session))
  assert(!readFileSync(join(f.dir, 'journal', 'network-benchmarks.sqlite')).includes(actor.session))
})

test('unknown admission survives restart and retries the same immutable envelope, without a new logical event', async (t) => {
  const f = fixture(t), a = fakeAdapter()
  let announce; const accepted = new Promise((r) => { announce = r })
  const submit = a.submit.bind(a)
  a.submit = async (e) => {
    const response = await submit(e)
    if (a.calls.length === 1) { announce(); throw new SubmissionFailure('OUTCOME_UNKNOWN', true) }
    return response
  }
  const first = runner(t, f, a), launched = await start(first, f.selection)
  await accepted
  await first.close()
  const second = runner(t, f, a)
  assert.equal(second.get(launched.run.runId, actor).needsResume, true)
  assert.equal((await second.start(launched.body, launched.key, actor)).runId, launched.run.runId)
  await second.resume(launched.run.runId, randomUUID(), actor)
  const result = await finish(second, launched.run.runId)
  assert.equal(result.completeness, 'COMPLETE')
  assert.equal(a.accepted.size, 1); assert(a.calls.length >= 1 && a.calls.length <= 2)
  for (const saved of a.calls) assert.deepEqual(saved, envelope)
})

test('graceful stop prevents later admissions, has idempotent metadata and does not reopen workload on resume', async (t) => {
  const f = fixture(t, { durationMs: 3000, events: [{ offerAtMs: 2000, envelope }] }), a = fakeAdapter(), r = runner(t, f, a)
  const { run } = await start(r, f.selection), stopKey = randomUUID()
  r.stop(run.runId, stopKey, 'Stop before arrival', actor)
  r.stop(run.runId, stopKey, 'Stop before arrival', actor)
  assert.throws(() => r.stop(run.runId, stopKey, 'Different stop reason', actor), { code: 'IDEMPOTENCY_KEY_REUSED' })
  const result = await finish(r, run.runId)
  assert.equal(result.lifecycle, 'STOPPED'); assert.equal(result.completeness, 'CENSORED')
  assert.equal(result.progress.offered, 0); assert.equal(result.progress.censored, 1)
  await r.resume(run.runId, randomUUID(), actor)
  assert.equal(a.calls.length, 0)
  const review = await r.preflight(f.selection, actor)
  await assert.rejects(r.start({ selection: f.selection, reviewId: review.reviewId, reviewSha256: review.reviewSha256, reason: 'Must not reuse stopped fixture' }, randomUUID(), actor), { code: 'NETWORK_WORKLOAD_ALREADY_USED' })
})

test('durable STOP replay returns an unresolved result without reopening its observation window', async (t) => {
  const f = fixture(t, { durationMs: 3000, events: [{ offerAtMs: 2000, envelope }] }), a = fakeAdapter()
  let observations = 0
  a.observe = async () => { observations++; throw new Error('Controlled source outage') }
  const first = runner(t, f, a), { run } = await start(first, f.selection), key = randomUUID()
  first.stop(run.runId, key, 'Stop during source outage', actor)
  const stopped = await finish(first, run.runId)
  assert.equal(stopped.lifecycle, 'STOPPED')
  assert.equal(stopped.completeness, 'UNRESOLVED')
  const observed = observations
  assert.equal(first.stop(run.runId, key, 'Stop during source outage', actor).resultSha256, stopped.resultSha256)
  await sleep(40)
  assert.equal(observations, observed)
  assert.equal(first.resultHistory(run.runId, actor).length, 1)
  await first.close()
  const second = runner(t, f, a)
  assert.equal(second.stop(run.runId, key, 'Stop during source outage', actor).needsResume, true)
  await sleep(40)
  assert.equal(observations, observed)
  assert.equal(a.calls.length, 0)
})

test('snapshot hash and explicit spend permission gate every network start', async (t) => {
  const f = fixture(t), a = fakeAdapter(), r = runner(t, f, a)
  const denied = await r.preflight({ ...f.selection, allowSpend: false }, actor)
  assert.deepEqual(denied.reasonCodes, ['NETWORK_SPEND_NOT_AUTHORIZED'])
  const review = await r.preflight(f.selection, actor)
  await assert.rejects(r.start({ selection: f.selection, reviewId: review.reviewId, reviewSha256: '0'.repeat(64), reason: 'Stale review digest' }, randomUUID(), actor), { code: 'STALE_DRY_RUN' })
  writeFileSync(f.env.workloads[0].file, JSON.stringify({ ...f.workload, seed: '2' }))
  const stale = await r.preflight(f.selection, actor)
  assert.deepEqual(stale.reasonCodes, ['NETWORK_WORKLOAD_CHANGED'])
  assert.equal(a.calls.length, 0)
})

test('preflight has a server deadline and never returns an allowed stale result or publishes after it', async (t) => {
  const f = fixture(t), a = fakeAdapter()
  a.inspect = async () => new Promise(() => {})
  const r = new NetworkBenchmarkRunner({ manifest, directory: join(f.dir, 'journal'), configPath: f.configPath, adapterFactory: () => a, preflightTimeoutMs: 30 })
  t.after(() => r.close())
  const before = Date.now()
  const review = await r.preflight(f.selection, actor)
  assert.equal(review.startAllowed, false)
  assert.deepEqual(review.reasonCodes, ['NETWORK_PREFLIGHT_TIMEOUT'])
  assert(Date.now() - before < 1000)
  assert.equal(a.calls.length, 0)
})

test('start revalidation deadline covers both inspection and the event-identity loop without a late admission', async (t) => {
  for (const stage of ['inspect', 'isKnown']) await t.test(stage, async (t) => {
    const f = fixture(t), a = fakeAdapter()
    const r = new NetworkBenchmarkRunner({ manifest, directory: join(f.dir, 'journal'), configPath: f.configPath, adapterFactory: () => a, startTimeoutMs: 30 })
    t.after(() => r.close())
    const review = await r.preflight(f.selection, actor)
    assert.equal(review.startAllowed, true)
    let release, signal
    a[stage] = async (...args) => {
      signal = args.at(-1)
      return new Promise((resolve) => { release = resolve })
    }
    const before = Date.now()
    await assert.rejects(r.start({ selection: f.selection, reviewId: review.reviewId, reviewSha256: review.reviewSha256, reason: 'Bounded start validation' }, randomUUID(), actor), { code: 'NETWORK_START_TIMEOUT' })
    assert(Date.now() - before < 1000)
    assert.equal(signal.aborted, true)
    release(stage === 'inspect' ? inspection() : false)
    await sleep(20)
    assert.deepEqual(r.list(actor), [])
    assert.equal(a.calls.length, 0)
  })
})

test('closing a runner interrupts a stalled observation and leaves a resumable durable run', async (t) => {
  const f = fixture(t), a = fakeAdapter()
  let notify; const observing = new Promise((r) => { notify = r })
  a.observe = async () => { notify(); return new Promise(() => {}) }
  const r = runner(t, f, a), { run } = await start(r, f.selection)
  await observing
  const before = Date.now()
  await r.close()
  assert(Date.now() - before < 1000)
  const reopened = runner(t, f, fakeAdapter())
  const state = reopened.get(run.runId, actor)
  assert.equal(state.needsResume, true)
  assert.equal(state.completeness, 'UNRESOLVED')
  assert.equal(a.calls.length, 1)
})

test('stop interrupts the current scan and reconciles without reopening admissions', async (t) => {
  const f = fixture(t), a = fakeAdapter(), observe = a.observe.bind(a)
  let notify, calls = 0
  const observing = new Promise((r) => { notify = r })
  a.observe = async () => {
    if (++calls === 1) { notify(); return new Promise(() => {}) }
    return observe()
  }
  const r = runner(t, f, a), { run } = await start(r, f.selection)
  await observing
  const before = Date.now()
  assert.equal(r.stop(run.runId, randomUUID(), 'Interrupt scan and drain', actor).lifecycle, 'STOPPING')
  const result = await finish(r, run.runId)
  assert(Date.now() - before < 1000)
  assert.equal(result.lifecycle, 'STOPPED')
  assert.equal(result.completeness, 'COMPLETE')
  assert.equal(a.calls.length, 1)
})

test('provisional cost remains unresolved; later reconciliation preserves the earlier result and never repeats admission', async (t) => {
  const f = fixture(t, { durationMs: 1000 }), a = fakeAdapter(), original = a.observe.bind(a)
  let finalized = false
  a.observe = async (...args) => {
    const sample = await original(...args)
    if (sample.receipts.length && !finalized) {
      sample.receipts = sample.receipts.map((r) => ({ ...r, state: 'PROVISIONAL' }))
      sample.observations = sample.observations.map((o) => ({ ...o, finalized: false }))
      sample.senderFinalizedDeltaWei = '0'; sample.reservedWei = '200'
    }
    return sample
  }
  const r = runner(t, f, a), { run } = await start(r, f.selection)
  const first = await finish(r, run.runId)
  assert.equal(first.completeness, 'UNRESOLVED'); assert.equal(first.progress.finalizedWei, '0')
  assert.equal(first.progress.provisionalWei, '120'); assert.equal(first.progress.upperReservedWei, '200')
  assert.equal(first.progress.finalized, 0); assert.equal(first.needsResume, true)
  assert.equal(r.resultHistory(run.runId, actor).length, 1)
  finalized = true
  await r.resume(run.runId, randomUUID(), actor)
  await sleep(20)
  const final = await finish(r, run.runId)
  assert.equal(final.completeness, 'COMPLETE'); assert.equal(final.progress.finalizedWei, '120')
  assert.equal(final.progress.provisionalWei, '0'); assert.equal(final.progress.upperReservedWei, '0')
  assert.equal(a.calls.length, 1)
  const history = r.resultHistory(run.runId, actor)
  assert.equal(history.length, 2)
  assert.equal(history[0].resultSha256, first.resultSha256)
  assert.equal(history[0].completeness, 'UNRESOLVED')
  assert.equal(history[1].completeness, 'COMPLETE')
  assert.equal(history[1].eventOutcomes[0].eventId, eventId)
  assert(!JSON.stringify(history).includes(envelope.payload))
})

test('durable RESUME replay does not open another window after UNRESOLVED or a crash before worker wake', async (t) => {
  const f = fixture(t, { durationMs: 1000 }), a = fakeAdapter(), observe = a.observe.bind(a)
  let finalized = false, observations = 0
  a.observe = async (...args) => {
    observations++
    const sample = await observe(...args)
    if (sample.receipts.length && !finalized) {
      sample.receipts = sample.receipts.map((receipt) => ({ ...receipt, state: 'PROVISIONAL' }))
      sample.observations = sample.observations.map((event) => ({ ...event, finalized: false }))
      sample.senderFinalizedDeltaWei = '0'; sample.reservedWei = '200'
    }
    return sample
  }
  const first = runner(t, f, a), { run } = await start(first, f.selection)
  assert.equal((await finish(first, run.runId)).completeness, 'UNRESOLVED')
  const key = randomUUID()
  await first.resume(run.runId, key, actor)
  await sleep(20)
  const unresolved = await finish(first, run.runId)
  assert.equal(unresolved.completeness, 'UNRESOLVED')
  assert.equal(first.resultHistory(run.runId, actor).length, 2)
  const observed = observations
  const replay = await first.resume(run.runId, key, actor)
  assert.equal(replay.needsResume, true)
  assert.equal(replay.resultSha256, unresolved.resultSha256)
  await sleep(40)
  assert.equal(observations, observed)
  assert.equal(first.resultHistory(run.runId, actor).length, 2)
  await first.close()

  const second = runner(t, f, a)
  assert.equal((await second.resume(run.runId, key, actor)).resultSha256, unresolved.resultSha256)
  await assert.rejects(second.resume(randomUUID(), key, actor), { code: 'IDEMPOTENCY_KEY_REUSED' })
  await assert.rejects(second.resume(run.runId, key, { ...actor, userId: randomUUID() }), { code: 'NETWORK_RUN_NOT_FOUND' })
  assert.equal(observations, observed)

  // Fault injection at the durable-command/worker boundary. A restart must
  // recover the committed receipt without reauthorizing its side effects.
  const interruptedKey = randomUUID()
  second.wake = () => { throw new Error('Injected crash before worker wake') }
  await assert.rejects(second.resume(run.runId, interruptedKey, actor), /Injected crash/)
  await second.close()
  const third = runner(t, f, a)
  assert.equal((await third.resume(run.runId, interruptedKey, actor)).needsResume, true)
  await sleep(40)
  assert.equal(observations, observed)
  assert.equal(third.resultHistory(run.runId, actor).length, 2)

  finalized = true
  await third.resume(run.runId, randomUUID(), actor)
  await sleep(20)
  assert.equal((await finish(third, run.runId)).completeness, 'COMPLETE')
  assert.equal(third.resultHistory(run.runId, actor).length, 3)
  assert.equal(a.calls.length, 1)
})

test('production HTTP adapter qualifies pinned EL/CL/domain and reads real-shaped receipts without publishing during preflight', async (t) => {
  const f = fixture(t), state = { wrongChain: false, wrongGenesis: false, fulu: false, wrongRoot: false, mined: false, posts: 0, wrongReceipt: false, forensic: false }
  const key = formatApiKey(randomUUID(), Buffer.alloc(32, 7)), controlKey = 'd'.repeat(64)
  const code = '0x60006000f3'
  const { keccak256 } = createRequire(new URL('../../../packages/chain/package.json', import.meta.url))('viem')
  const deployment = { chainId: String(manifest.domain.chainId), genesisHash: hash('1'), registryAddress: manifest.domain.verifyingContract, firstScanBlock: '1', deploymentBlockNumber: '1', deploymentBlockHash: hash('2'), runtimeBytecodeHash: keccak256(code), activeFork: 'electra', wrapper: 'EIP-4844 v0' }
  const rawDeployment = JSON.stringify(deployment)
  const serve = async (handler) => {
    const server = createServer(async (request, response) => {
      try {
        const value = await handler(request)
        response.writeHead(value.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(value.body ?? value))
      } catch (error) { response.writeHead(500).end(JSON.stringify({ testError: error.message })) }
    })
    server.listen(0, '127.0.0.1'); await once(server, 'listening')
    t.after(() => { server.closeAllConnections(); return new Promise((r) => server.close(r)) })
    return 'http://127.0.0.1:' + server.address().port
  }
  const current = () => state.mined ? '0x2' : '0x1'
  const head = (number, transactions = false) => ({ number, hash: number === '0x0' ? hash(state.wrongGenesis ? 'f' : '1') : number === '0x1' ? hash('2') : hash('4'), gasLimit: '0xf4240', baseFeePerGas: '0x1', transactions: number !== '0x2' ? [] : transactions ? [
    { hash: hash('5'), from: payer, to: manifest.domain.verifyingContract, nonce: '0x0', type: '0x2' },
    { hash: hash('6'), from: payer, to: manifest.domain.verifyingContract, nonce: '0x1', type: '0x3' },
  ] : [hash('5'), hash('6')] })
  const el = await serve(async (request) => {
    let bytes = ''; for await (const chunk of request) bytes += chunk
    const q = JSON.parse(bytes), p = q.params
    let result
    switch (q.method) {
      case 'eth_chainId': result = state.wrongChain ? '0x1' : '0x7a69'; break
      case 'eth_blockNumber': result = current(); break
      case 'eth_getBlockByNumber': result = head(['latest', 'finalized'].includes(p[0]) ? current() : p[0], p[1]); break
      case 'eth_getCode': result = code; break
      case 'eth_getTransactionCount': result = state.mined ? '0x2' : '0x0'; break
      case 'eth_getBalance': result = '0x3b9aca00'; break
      case 'eth_estimateGas': result = '0x5208'; break
      case 'eth_feeHistory': result = { oldestBlock: current(), baseFeePerBlobGas: ['0x1', '0x1'] }; break
      case 'eth_getTransactionReceipt': result = { transactionHash: p[0], blockHash: hash(state.wrongReceipt ? 'f' : '4'), blockNumber: '0x2', status: p[0] === hash('5') ? '0x1' : '0x0', gasUsed: '0x64', effectiveGasPrice: '0x2', ...(p[0] === hash('6') ? { blobGasUsed: '0x20000', blobGasPrice: '0x1' } : {}) }; break
      case 'eth_sendRawTransaction': state.posts++; throw Error('Preflight must never send');
      default: throw Error('Unexpected RPC ' + q.method)
    }
    return { jsonrpc: '2.0', id: q.id, result }
  })
  const cl = await serve(async (request) => {
    if (request.url === '/eth/v1/beacon/genesis') return { data: { genesis_validators_root: hash(state.wrongRoot ? 'f' : '3') } }
    if (request.url === '/eth/v1/config/spec') return { data: { DEPOSIT_CHAIN_ID: '31337', SLOTS_PER_EPOCH: '32', ELECTRA_FORK_EPOCH: '0', FULU_FORK_EPOCH: state.fulu ? '0' : '18446744073709551615' } }
    return { version: state.fulu ? 'fulu' : 'electra', execution_optimistic: false, data: { message: { slot: '64', body: { execution_payload: { block_number: state.mined ? '2' : '1', block_hash: hash(state.mined ? '4' : '2') } } } } }
  })
  const live = inspection()
  live.budget.limits.totalBudgetWei = '1000000000'; live.budget.deployment.totalBudgetWei = '1000000000'; live.budget.remainingWei = '1000000000'
  const publisher = await serve(async (request) => {
    if (request.url.startsWith('/v1/control/')) {
      assert.equal(request.headers.authorization, 'Bearer ' + controlKey)
      assert.equal(request.headers['x-bb-session'], actor.session)
    } else assert.equal(request.headers.authorization, 'Bearer ' + key)
    if (request.method === 'POST') { state.posts++; throw Error('No admission allowed in this test') }
    if (request.url === '/v1/protocol') return { protocolVersion: 1, codecVersion: 1, chainId: '31337', registry: manifest.domain.verifyingContract, apps: [{ appId: manifest.appId, manifestDigest: manifest.digest }], supportedPublicationShape: 'DIRECT_REGISTRY_CALL' }
    if (request.url.startsWith('/v1/control/policy-versions/current')) return live.policy
    if (request.url.startsWith('/v1/control/sender-budget')) return { appId: manifest.appId, budget: { ...live.budget, finalizedWei: state.mined ? '131472' : '0', remainingWei: state.mined ? '999868528' : '1000000000' } }
    if (request.url.startsWith('/v1/control/runtime/details')) return live.runtime
    if (state.forensic && request.url.startsWith('/v1/events/')) {
      const { payload, signature, expectedEventId, ...metadata } = envelope
      void signature; void expectedEventId
      return { eventId, laneId: verified.event.laneId, metadata, payloadHash: keccak256(payload), verification: 'VALID', validationRevision: '1', blockingReasons: [] }
    }
    return { status: 404, body: { error: { code: 'NOT_FOUND', requestId: 'test', retryable: false } } }
  })
  const reader = await serve(async (request) => {
    if (request.url === '/health/ready') return { state: 'READY' }
    assert.equal(request.headers.authorization, 'Bearer ' + key)
    if (!state.mined) return { status: 404, body: { error: { code: 'NOT_FOUND' } } }
    const { payload, signature, expectedEventId, ...metadata } = envelope
    void payload; void signature; void expectedEventId
    return { eventId, laneId: verified.event.laneId, metadata, payloadHash: keccak256(envelope.payload), verification: 'VALID', validationRevision: '1', verifierVersion: 'fixture', manifestVersion: 1, reasonCodes: [], occurrences: [{ publicationId: randomUUID(), recordIndex: 0, transport: 'CALLDATA', transactionHash: hash('5'), blockHash: hash('4'), blockNumber: '2', logIndex: 0, chainState: 'FINALIZED', availability: 'AVAILABLE', publisher: payer, observedAt: new Date().toISOString() }], occurrencesTruncated: false, contentAvailable: true, schemaResult: 'VALID', authorizationResult: 'AUTHORIZED', signatureEvidence: [], signatureEvidenceCount: '0', signatureEvidenceTruncated: false, readyForDelivery: true, blockingReasons: [], firstSeenAt: new Date().toISOString(), updatedAt: new Date().toISOString(), requestId: 'test' }
  })
  const env = { ...f.env, publisherOrigin: publisher, readerOrigin: reader, publisherCredentialFile: f.write('publisher.key', key), readerCredentialFile: f.write('reader.key', key), publisherControlCredentialFile: f.write('control.key', controlKey), deploymentManifestFile: f.write('deployment.json', rawDeployment), deploymentManifestSha256: createHash('sha256').update(rawDeployment).digest('hex'), elUrlFile: f.write('el', el), clUrlFile: f.write('cl', cl) }
  for (const source of ['LOCAL_EL_CL', 'TESTNET']) assert.throws(() => new HttpNetworkAdapter({ ...env, source }, { ...manifest, domain: { ...manifest.domain, chainId: 1n } }), { code: 'NETWORK_MAINNET_FORBIDDEN' })
  const adapter = new HttpNetworkAdapter(env, manifest)
  const snapshot = await adapter.inspect(actor.session)
  assert.equal(snapshot.genesisHash, deployment.genesisHash)
  const estimate = await adapter.estimate(f.workload, snapshot)
  assert.deepEqual(estimate.eventIds, [eventId]); assert(BigInt(estimate.upperEstimateWei) > 0n)
  assert.equal(await adapter.isKnown(eventId), false, 'production NOT_FOUND is a valid unused workload')
  state.forensic = true
  assert.equal(await adapter.isKnown(eventId), true)
  assert.equal(await adapter.admission(eventId), false, 'forensic content is not admission')
  state.forensic = false
  for (const flag of ['wrongChain', 'wrongGenesis', 'fulu', 'wrongRoot']) {
    state[flag] = true
    await assert.rejects(adapter.inspect(actor.session), undefined, flag)
    state[flag] = false
  }
  state.mined = true
  const sample = await adapter.observe(actor.session, { firstBlock: '1', firstNonce: '0', finalizedWei: '0', ceilingWei: '1000000000' }, [eventId], [])
  assert.equal(sample.receipts.length, 2)
  assert.equal(sample.receipts[0].actualWei, '200')
  assert.equal(sample.receipts[1].success, false)
  assert.equal(sample.receipts[1].actualWei, '131272')
  assert.equal(sample.observations[0].finalized, true)
  assert.equal(sample.senderFinalizedDeltaWei, '131472')
  state.wrongReceipt = true
  await assert.rejects(adapter.observe(actor.session, { firstBlock: '1', firstNonce: '0', finalizedWei: '0', ceilingWei: '1000000000' }, [eventId], []), { code: 'NETWORK_RPC_CONTRADICTION' })
  const cancellation = new AbortController()
  cancellation.abort(new Error('Fixture cancelled'))
  await assert.rejects(adapter.observe(actor.session, { firstBlock: '1', firstNonce: '0', finalizedWei: '0', ceilingWei: '1000000000' }, [eventId], [], cancellation.signal), /Fixture cancelled/)
  assert.equal(state.posts, 0)
})
